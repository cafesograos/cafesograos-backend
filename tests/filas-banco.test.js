// Quem entra em cada mensagem automática, com o banco de teste de verdade.
// WhatsApp, Melhor Envio e ViaCEP são falsos: nada é enviado nem consultado.
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const URL1 = process.env.TESTE_DATABASE_URL;
const pular = !URL1 ? 'sem banco de teste (TESTE_DATABASE_URL)' : false;
if (!pular && /railway|rlwy/i.test(URL1)) throw new Error('banco de teste parece ser do Railway — recusado');
if (pular && process.env.CI) throw new Error('no GitHub os testes de banco precisam rodar, mas TESTE_DATABASE_URL não veio');

const FONE = '11900000001';
const CAFE = [{ title: 'Café Tradicional 500g', quantity: 1, unit_price: 32 }];
let pool, auto, atend, enviados = [], envios = {}, aprovados = [];

before(async () => {
  if (pular) return;
  process.env.DATABASE_URL = URL1;
  const db = require('../db');
  pool = db.pool;
  await db.initDb();
  require('../regras').dentroDoHorarioComercial = () => true;
  const oficial = require('../whatsapp-oficial');
  oficial.getStatusConexao = () => 'conectado';
  oficial.templateAprovadoWhatsApp = async (modelo) => aprovados.includes(modelo);
  const envio = require('../whatsapp-envio');
  envio.automacoesWhatsAppPausadas = () => false;
  envio.fluxoPausado = async () => false;
  envio.DATA_CONSENTIMENTO_WHATSAPP_CHECKOUT = '2020-01-01';
  envio.enviarTemplateWhatsApp = async (telefone, modelo) => { enviados.push(modelo); };
  require('../shipping').rastrearEtiquetas = async ([id]) => {
    if (id === 'quebrado') throw new Error('não existe');
    return { [id]: { delivered_at: envios[id] || null } };
  };
  auto = require('../automacoes');
  atend = require('../atendimento');
});
after(async () => { if (!pular) await pool.end(); });
beforeEach(async () => {
  if (pular) return;
  enviados = []; envios = {}; aprovados = [];
  for (const t of ['orders', 'whatsapp_mensagens', 'whatsapp_escalacoes', 'whatsapp_trocas_devolucoes', 'whatsapp_opt_out']) await pool.query(`DELETE FROM ${t}`);
});

async function pedido(campos = {}) {
  const c = { status: 'approved', customer_name: 'Maria', customer_phone: FONE, items: JSON.stringify(CAFE), total: 50, shipping_cost: 18, canal_venda: 'site', ...campos };
  const dias = c.dias || 0; delete c.dias;
  const nomes = Object.keys(c);
  const { rows } = await pool.query(
    `INSERT INTO orders (${nomes.join(',')}, created_at) VALUES (${nomes.map((_, i) => `$${i + 1}`).join(',')}, now() - $${nomes.length + 1} * interval '1 day') RETURNING id`,
    [...Object.values(c), dias]
  );
  return rows[0].id;
}
const rodar = async (fila) => { enviados = []; await auto[fila](); return enviados.length; };
const haDias = (n) => new Date(Date.now() - n * 86400000);

test('opinião: só 3 dias depois da entrega', { skip: pular }, async () => {
  const id = await pedido({ dias: 12, melhorenvio_order_id: 'a', tracking_code: 'X' });
  assert.equal(await rodar('processarFilaFeedbackWhatsApp'), 0, 'ainda não entregue');
  await pool.query('UPDATE orders SET entregue_em = $1 WHERE id = $2', [haDias(1), id]);
  assert.equal(await rodar('processarFilaFeedbackWhatsApp'), 0, 'entregue ontem');
  await pool.query('UPDATE orders SET entregue_em = $1 WHERE id = $2', [haDias(4), id]);
  assert.equal(await rodar('processarFilaFeedbackWhatsApp'), 1);
  assert.equal(await rodar('processarFilaFeedbackWhatsApp'), 0, 'uma vez só');
});

test('opinião: sem etiqueta da Melhor Envio vale 10 dias; retirada não buscada não recebe', { skip: pular }, async () => {
  await pedido({ dias: 9 });
  await pedido({ dias: 12, shipping_origem: 'retirada' });
  assert.equal(await rodar('processarFilaFeedbackWhatsApp'), 0);
  await pedido({ dias: 11 });
  assert.equal(await rodar('processarFilaFeedbackWhatsApp'), 1);
});

test('quem teve problema com a compra não recebe opinião nem recompra', { skip: pular }, async () => {
  await pedido({ dias: 31 });
  await pool.query(`INSERT INTO whatsapp_escalacoes (telefone_cliente, motivo) VALUES ('55${FONE}', 'não chegou')`);
  assert.equal(await rodar('processarFilaFeedbackWhatsApp'), 0);
  assert.equal(await rodar('processarFilaRecompraWhatsApp'), 0);
  await pool.query('DELETE FROM whatsapp_escalacoes');
  await pool.query(`INSERT INTO whatsapp_trocas_devolucoes (telefone_cliente, motivo) VALUES ('55${FONE}', 'troca')`);
  assert.equal(await rodar('processarFilaRecompraWhatsApp'), 0);
  await pool.query('DELETE FROM whatsapp_trocas_devolucoes');
  assert.equal(await rodar('processarFilaRecompraWhatsApp'), 1);
});

test('recompra: só quem comprou café', { skip: pular }, async () => {
  const brinde = { title: 'Drip Coffee — Brinde de boas-vindas', quantity: 1, unit_price: 0 };
  await pedido({ dias: 31, items: JSON.stringify([{ title: 'Caixa do Drip Coffee (vazia)', quantity: 2, unit_price: 10 }, brinde]) });
  await pedido({ dias: 31, customer_phone: '11900000002', items: JSON.stringify([{ title: 'Copo Café Só Grãos 350ml', quantity: 1, unit_price: 50 }]) });
  assert.equal(await rodar('processarFilaRecompraWhatsApp'), 0);
  const { PRODUCTS } = require('../products');
  for (const p of PRODUCTS.filter((x) => !['copo-termico-350', 'caixa-drip-coffee-vazia', 'copinho-brinde'].includes(x.id))) {
    await pool.query('DELETE FROM orders');
    await pedido({ dias: 31, items: JSON.stringify([{ title: p.nome, quantity: 1, unit_price: p.preco }]) });
    assert.equal(await rodar('processarFilaRecompraWhatsApp'), 1, p.nome);
  }
});

test('2º lembrete de pagamento não vai pra quem respondeu o 1º', { skip: pular }, async () => {
  const id = await pedido({ status: 'pending', dias: 4, whatsapp_cobranca_contagem: 1, whatsapp_cobranca_enviado_em: haDias(3) });
  await pool.query(`INSERT INTO whatsapp_mensagens (phone, role, content, created_at) VALUES ('55${FONE}', 'user', 'depois compro', $1)`, [haDias(2.9)]);
  assert.equal(await rodar('processarFilaCobrancaPagamentoPendente'), 0);
  await pool.query('UPDATE whatsapp_mensagens SET created_at = $1', [haDias(3.5)]);
  assert.equal(await rodar('processarFilaCobrancaPagamentoPendente'), 1, 'escreveu antes do lembrete: segue');
  const { rows } = await pool.query('SELECT whatsapp_cobranca_contagem AS n FROM orders WHERE id = $1', [id]);
  assert.equal(rows[0].n, 2);
});

test('entrega: guarda a data em horário certo e um pedido com erro não trava os outros', { skip: pular }, async () => {
  await pedido({ dias: 5, melhorenvio_order_id: 'quebrado', tracking_code: 'X' });
  const b = await pedido({ dias: 4, melhorenvio_order_id: 'b', tracking_code: 'Y' });
  const c = await pedido({ dias: 3, melhorenvio_order_id: 'c', tracking_code: 'Z' });
  envios.b = '2026-12-20 23:43:42';
  await auto.atualizarEntregas();
  const { rows } = await pool.query('SELECT id, entregue_em FROM orders WHERE id = ANY($1) ORDER BY id', [[b, c]]);
  assert.equal(rows[0].entregue_em.toISOString(), '2026-12-20T23:43:42.000Z');
  assert.equal(rows[1].entregue_em, null);
});

test('conversa parada não vai pra quem espera a entrega', { skip: pular }, async () => {
  await pool.query(`INSERT INTO whatsapp_mensagens (phone, role, content) VALUES ('55${FONE}', 'user', 'e o meu café?')`);
  const id = await pedido({ dias: 5, melhorenvio_order_id: 'a', tracking_code: 'X' });
  assert.match(await auto.motivoParaNaoRetomarConversa(`55${FONE}`), /esperando um pedido/);
  await pool.query('UPDATE orders SET entregue_em = now() WHERE id = $1', [id]);
  assert.equal(await auto.motivoParaNaoRetomarConversa(`55${FONE}`), null);
});

test('consultar pedido devolve o link que ainda vale', { skip: pular }, async () => {
  const link = async () => (await atend.consultarPedidoPorTelefone(`55${FONE}`)).link_para_pagar;
  const id = await pedido({ status: 'pending', link_pagamento: 'https://pagar.teste/1' });
  const achado = await atend.consultarPedidoPorTelefone(`55${FONE}`);
  assert.deepEqual([achado.total_com_frete, achado.frete], [50, 18]);
  assert.equal(await link(), 'https://pagar.teste/1');
  await pool.query(`UPDATE orders SET finalizar_token = 'abc' WHERE id = $1`, [id]);
  assert.match(await link(), /\/finalizar\.html#abc$/);
  await pool.query(`UPDATE orders SET created_at = now() - interval '15 days' WHERE id = $1`, [id]);
  assert.equal(await link(), null);
  await pool.query(`UPDATE orders SET created_at = now(), status = 'approved' WHERE id = $1`, [id]);
  assert.equal(await link(), null);
});

test('caso parado há 1h: lembra o dono uma vez só', { skip: pular }, async () => {
  const caso = (fone, horas, campos = '') => pool.query(
    `INSERT INTO whatsapp_escalacoes (telefone_cliente, motivo, created_at${campos && ', respondido_em'}) VALUES ($1, 'quer desconto', now() - $2 * interval '1 hour'${campos && ', now()'})`, [fone, horas]);
  await pool.query('DELETE FROM whatsapp_reclamacoes_resolvidas');
  await caso(`55${FONE}`, 0.5);
  assert.equal(await rodar('lembrarDonoCasosParados'), 0, 'ainda não deu 1h');
  await caso(`55${FONE}`, 2);
  await caso(`55${FONE}`, 1.5);
  await caso('5511900000002', 30);
  await caso('5511900000003', 3);
  await caso('5511900000003', 2, 'x');
  await caso('5511900000004', 2);
  await pool.query(`INSERT INTO whatsapp_reclamacoes_resolvidas (telefone) VALUES ('5511900000004')`);
  assert.equal(await rodar('lembrarDonoCasosParados'), 1, 'um por cliente; velho, respondido e resolvido não');
  assert.equal(await rodar('lembrarDonoCasosParados'), 0);
});

test('quantidade grande não é cortada', () => {
  if (pular) return;
  assert.equal(atend.validarItensViaAtendimento([{ produtoId: 'cafe', quantity: 20 }]).length, 0);
  const { PRODUCTS } = require('../products');
  assert.equal(atend.validarItensViaAtendimento([{ produtoId: PRODUCTS[0].id, quantity: 40 }])[0].quantity, 40);
  assert.throws(() => atend.validarItensViaAtendimento([{ produtoId: PRODUCTS[0].id, quantity: 5000 }]), /confirme a quantidade/);
});

test('retorno de interesse espera a data do cliente e não leva anotação', { skip: pular }, async () => {
  await pool.query('DELETE FROM whatsapp_followups');
  await pedido({ status: 'pending', dias: 5 });
  await atend.marcarInteresseSemFechamento('55' + FONE, 'Cafés do pedido (retomar em janeiro)', new Date(Date.now() + 20 * 86400000).toISOString().slice(0, 10));
  await pool.query("UPDATE whatsapp_followups SET criado_em = now() - interval '3 days'");
  assert.equal((await pool.query('SELECT produto_interesse FROM whatsapp_followups')).rows[0].produto_interesse, null);
  assert.equal(await rodar('processarFilaFollowUpInteresse'), 0, 'antes da data');
  await pool.query("UPDATE whatsapp_followups SET voltar_em = now() - interval '1 hour'");
  assert.equal(await rodar('processarFilaFollowUpInteresse'), 1, 'depois da data');
});

test('2º lembrete de pagamento usa o texto próprio quando a Meta aprovar', { skip: pular }, async () => {
  const segundo = { status: 'pending', dias: 4, whatsapp_cobranca_contagem: 1, whatsapp_cobranca_enviado_em: haDias(3) };
  aprovados = ['pagamento_pedido_numero_v1'];
  await pedido(segundo);
  await rodar('processarFilaCobrancaPagamentoPendente');
  assert.deepEqual(enviados, ['pagamento_pedido_numero_v1']);
  await pool.query('DELETE FROM orders');
  aprovados.push('pagamento_pedido_numero_2_v1');
  await pedido(segundo);
  await rodar('processarFilaCobrancaPagamentoPendente');
  assert.deepEqual(enviados, ['pagamento_pedido_numero_2_v1']);
  await pool.query('DELETE FROM orders');
  await pedido({ status: 'pending', dias: 1 });
  await rodar('processarFilaCobrancaPagamentoPendente');
  assert.deepEqual(enviados, ['pagamento_pedido_numero_v1'], 'o 1º segue com o texto de antes');
});
