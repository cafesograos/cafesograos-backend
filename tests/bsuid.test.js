// Cliente que esconde o telefone com o nome de usuário do WhatsApp: a Meta
// manda só o BSUID. Formato das mensagens copiado da documentação dela. Nada é
// enviado: a Meta, o frete e o pagamento são falsos.
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const URL1 = process.env.TESTE_DATABASE_URL;
const pular = !URL1 ? 'sem banco de teste (TESTE_DATABASE_URL)' : false;
if (!pular && /railway|rlwy/i.test(URL1)) throw new Error('banco de teste parece ser do Railway — recusado');
if (pular && process.env.CI) throw new Error('no GitHub os testes de banco precisam rodar, mas TESTE_DATABASE_URL não veio');
process.env.DATABASE_URL = URL1 || 'postgres://ninguem@127.0.0.1:1/nada?sslmode=disable';
process.env.WHATSAPP_TOKEN = 'token-de-mentira';
process.env.WHATSAPP_WABA_ID = '1';

const { ehBsuid, chaveConversa } = require('../telefone');
const { telefoneParaE164, ultimosDigitosTelefone } = require('../regras');
const oficial = require('../whatsapp-oficial');
const identidade = require('../whatsapp-identidade');
const shipping = require('../shipping');
shipping.calcularFrete = async () => ({ valor: 20, prazoDias: 5, origem: 'teste', transportadora: 'Teste', servicoId: 1 });
shipping.enderecoDoCep = async () => null;
require('../infinitepay').criarLinkPagamento = async () => 'https://exemplo.test/pagar';
const envio = require('../whatsapp-envio');
const atend = require('../atendimento');
const { PRODUCTS } = require('../products');

let pool, enviados = [], n = 0;
global.fetch = async (url, opcoes) => {
  if (String(url).endsWith('/messages')) {
    enviados.push(JSON.parse(opcoes.body));
    return { ok: true, json: async () => ({ messages: [{ id: `wamid.saida${++n}` }] }) };
  }
  return { ok: true, json: async () => ({ data: String(url).includes('/phone_numbers') ? [{ id: '99' }] : [] }) };
};

const novoBsuid = () => `BR.1349120865530274${1000 + ++n}`;
const novoFone = () => `55119${String(80000000 + ++n)}`;
function webhook({ de, bsuid, username, tipo = 'text', texto = 'Oi', id, extra }) {
  const contato = { profile: { name: 'Joana', ...(username ? { username } : {}) }, user_id: bsuid, ...(de ? { wa_id: de } : {}) };
  const msg = { ...(de ? { from: de } : {}), ...(bsuid ? { from_user_id: bsuid } : {}), id: id || `wamid.t${++n}`, timestamp: '1749416383', type: tipo, ...(tipo === 'text' ? { text: { body: texto } } : {}), ...extra };
  return { entry: [{ changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', contacts: [contato], messages: [msg] } }] }] };
}
const chaveDe = (corpo) => corpo.entry[0].changes[0].value.messages[0].from;
const reacao = (dados) => { const w = webhook({ ...dados, tipo: 'reaction' }); oficial.processarWebhookRecebido(w); return chaveDe(w); };
// Espera as filas das conversas terminarem (inclusive a junção das duas).
const filas = async (...chaves) => { for (const c of [...chaves, ...chaves]) await oficial.executarEmFilaPorTelefone(c, async () => {}); };

before(async () => {
  if (pular) return;
  const db = require('../db');
  pool = db.pool;
  await db.initDb();
  await identidade.carregarIdentidades(pool);
});
after(async () => { if (!pular) await pool.end(); });
beforeEach(() => { enviados = []; });

test('BSUID é reconhecido e nunca vira telefone', () => {
  for (const b of ['BR.13491208655302741918', 'US.ENT.11815799212886844830', 'BR.aB3x']) assert.equal(ehBsuid(b), true, b);
  for (const t of ['5516999998888', '+5516999998888', '5511999999999@s.whatsapp.net', '(16) 99999-8888', '', null, 'BR.', 'BR.12/34']) assert.equal(ehBsuid(t), false, String(t));
  // Os dígitos deste BSUID dariam um celular válido.
  assert.equal(telefoneParaE164('BR.a1b1c9d8e7f6g5h4i3j2k1'), null);
  assert.equal(ultimosDigitosTelefone('BR.a16999998888'), 'BR.a16999998888');
  assert.equal(ultimosDigitosTelefone('+55 16 99999-8888'), '16999998888');
  assert.equal(chaveConversa('+55 16 99999-8888'), '5516999998888');
});

test('envio: BSUID vai em "recipient", telefone continua em "to"', async () => {
  await oficial.enviarMensagemWhatsApp('BR.13491208655302741918', 'Oi');
  await oficial.enviarImagemWhatsApp('BR.13491208655302741918', 'https://x.test/a.jpg');
  await oficial.enviarTemplateWhatsApp('BR.13491208655302741918', 'modelo', {});
  for (const e of enviados) {
    assert.equal(e.recipient, 'BR.13491208655302741918');
    assert.equal('to' in e, false);
  }
  enviados = [];
  await oficial.enviarMensagemWhatsApp('5511999999999@s.whatsapp.net', 'Oi');
  assert.equal(enviados[0].to, '5511999999999');
  assert.equal('recipient' in enviados[0], false);
  await assert.rejects(oficial.enviarMensagemWhatsApp('', 'Oi'), /inválido/);
});

test('mensagem só com BSUID chega na IA, e a resposta volta pro BSUID', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const recebidas = [];
  oficial.definirHandlerMensagem(async (chave, texto, jid) => { recebidas.push([chave, texto]); await oficial.enviarMensagemWhatsApp(jid, 'Olá!'); });
  const bsuid = novoBsuid();
  oficial.processarWebhookRecebido(webhook({ bsuid, username: 'joana', texto: 'Oi' }));
  oficial.processarWebhookRecebido(webhook({ bsuid, username: 'joana', texto: 'quanto é o café?' }));
  t.mock.timers.tick(121000);
  await filas(bsuid);
  assert.deepEqual(recebidas, [[bsuid, 'Oi\nquanto é o café?']]);
  assert.equal(enviados[0].recipient, bsuid);
  assert.equal(identidade.rotuloCliente(bsuid), '@joana (sem telefone)');
});

test('quem já mostrou o telefone continua na mesma conversa', () => {
  const bsuid = novoBsuid();
  assert.equal(reacao({ de: '553488887777', bsuid }), '5534988887777');
  assert.equal(reacao({ bsuid, username: 'ana' }), '5534988887777');
});

test('aviso de entrega também ensina o telefone de quem ainda não respondeu', () => {
  const bsuid = novoBsuid(), fone = novoFone();
  oficial.processarWebhookRecebido({ entry: [{ changes: [{ value: {
    contacts: [{ profile: { name: 'Bia' }, wa_id: fone, user_id: bsuid }],
    statuses: [{ id: 'wamid.s1', status: 'sent', recipient_id: fone, recipient_user_id: bsuid }]
  } }] }] });
  assert.equal(reacao({ bsuid }), fone);
});

test('o telefone aparece durante a espera: uma resposta só, na conversa do telefone', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const chaves = [];
  oficial.definirHandlerMensagem(async (chave) => { chaves.push(chave); });
  const bsuid = novoBsuid(), fone = novoFone();
  oficial.processarWebhookRecebido(webhook({ bsuid }));
  reacao({ de: fone, bsuid });
  t.mock.timers.tick(121000);
  await filas(fone, bsuid);
  assert.deepEqual(chaves, [fone]);
});

test('troca de número é aviso da Meta: não vai pra IA, e a conversa segue no BSUID novo', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const chaves = [];
  oficial.definirHandlerMensagem(async (chave) => { chaves.push(chave); });
  const antigo = novoBsuid(), novo = novoBsuid();
  reacao({ bsuid: antigo, username: 'leo' });
  oficial.processarWebhookRecebido(webhook({ bsuid: novo, tipo: 'system', extra: { system: { type: 'user_changed_user_id', user_id: novo, previous_user_id: antigo } } }));
  t.mock.timers.tick(121000);
  await filas(novo, antigo);
  assert.deepEqual(chaves, []);
  assert.equal(identidade.chaveAtual(antigo), novo);
  assert.equal(identidade.rotuloCliente(novo), '@leo (sem telefone)');
});

test('troca de número de quem tinha telefone não herda a conversa do número antigo', () => {
  const antigo = novoBsuid(), novo = novoBsuid();
  reacao({ de: novoFone(), bsuid: antigo });
  oficial.processarWebhookRecebido(webhook({ bsuid: novo, tipo: 'system', extra: { system: { type: 'user_changed_user_id', user_id: novo, previous_user_id: antigo } } }));
  assert.equal(reacao({ bsuid: novo }), novo);
});

test('mensagem sem telefone e sem BSUID é ignorada sem quebrar', () => {
  oficial.processarWebhookRecebido({ entry: [{ changes: [{ value: { messages: [{ id: 'wamid.x', type: 'text', text: { body: 'oi' } }] } }] }] });
});

test('aviso pro João só sai com um telefone pra ele chamar', () => {
  const { faltaTelefoneProJoao } = require('../whatsapp-ia');
  const bsuid = novoBsuid();
  for (const m of ['quer trocar', '', undefined, 'pedido 812, CEP 13010000']) assert.equal(faltaTelefoneProJoao(bsuid, m), true, String(m));
  for (const m of ['trocar, fone (16) 99999-8888', 'fone 16999998888', 'fone 16 3333-4444']) assert.equal(faltaTelefoneProJoao(bsuid, m), false, m);
  assert.equal(faltaTelefoneProJoao('5516999998888', 'quer trocar'), false, 'quem mostra o telefone não muda');
});

// ---- Com banco de verdade ----
const ITENS = [{ produtoId: PRODUCTS.find((p) => p.preco > 20).id, quantity: 1 }];
const COMPRA = { nome: 'Joana Lima', cep: '01001-000', endereco: 'Rua A', numero: '1', bairro: 'Centro', cidade: 'São Paulo', estado: 'SP', itens: ITENS };
const um = async (sql, valores) => (await pool.query(sql, valores)).rows[0];

test('banco: a mensagem fica guardada e é retomada se o servidor reiniciar', { skip: pular }, async (t) => {
  // Antes de iniciar: senão o teste espera de verdade os 3 min da retomada.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await oficial.iniciarWhatsApp(pool);
  const bsuid = novoBsuid(), id = `wamid.perdida${n}`;
  await pool.query(`INSERT INTO whatsapp_entrada (msg_id, telefone, corpo, recebida_em) VALUES ($1, $2, $3, now() - interval '10 minutes')`,
    [id, bsuid, JSON.stringify({ from: bsuid, from_user_id: bsuid, id, type: 'text', text: { body: 'tem café?' } })]);
  const recebidas = [];
  oficial.definirHandlerMensagem(async (chave, texto) => { recebidas.push([chave, texto]); });
  await oficial.retomarMensagensPerdidas();
  t.mock.timers.tick(121000);
  await filas(bsuid);
  assert.ok(recebidas.some(([c, x]) => c === bsuid && x === 'tem café?'));
});

test('banco: quem é quem sobrevive a um reinício', { skip: pular }, async () => {
  const bsuid = novoBsuid(), fone = novoFone();
  reacao({ de: fone, bsuid, username: 'rui' });
  await filas(fone, bsuid);
  assert.deepEqual(await um('SELECT telefone, username FROM whatsapp_identidades WHERE bsuid = $1', [bsuid]), { telefone: fone, username: 'rui' });
});

test('banco: quando o telefone aparece, as duas conversas viram uma', { skip: pular }, async () => {
  const bsuid = novoBsuid(), fone = novoFone();
  reacao({ bsuid });
  await pool.query(`INSERT INTO whatsapp_mensagens (phone, role, content) VALUES ($1, 'user', 'antes'), ($2, 'user', 'outra')`, [bsuid, fone]);
  await pool.query(`INSERT INTO whatsapp_escalacoes (telefone_cliente, motivo) VALUES ($1, 'x')`, [bsuid]);
  await pool.query(`INSERT INTO whatsapp_followups (phone) VALUES ($1), ($2)`, [bsuid, fone]);
  await envio.registrarDescadastroWhatsApp(bsuid);
  assert.equal(await envio.estaDescadastradoWhatsApp(bsuid), true);
  assert.equal(await envio.estaDescadastradoWhatsApp(fone), false);
  reacao({ de: fone, bsuid });
  await filas(fone, bsuid);
  assert.equal((await um('SELECT count(*)::int n FROM whatsapp_mensagens WHERE phone = $1', [fone])).n, 2);
  assert.equal((await um('SELECT count(*)::int n FROM whatsapp_mensagens WHERE phone = $1', [bsuid])).n, 0);
  assert.equal((await um('SELECT count(*)::int n FROM whatsapp_escalacoes WHERE telefone_cliente = $1', [fone])).n, 1);
  assert.equal((await um('SELECT count(*)::int n FROM whatsapp_followups WHERE phone = $1', [fone])).n, 1, 'um lembrete só');
  assert.equal(await envio.estaDescadastradoWhatsApp(fone), true, 'o SAIR acompanha');
});

test('banco: janela de 24h vale pro BSUID', { skip: pular }, async () => {
  const bsuid = novoBsuid();
  assert.equal(await envio.clienteDentroDaJanela24h(bsuid), false);
  await pool.query(`INSERT INTO whatsapp_mensagens (phone, role, content) VALUES ($1, 'user', 'oi')`, [bsuid]);
  assert.equal(await envio.clienteDentroDaJanela24h(bsuid), true);
});

test('banco: BSUID nunca abre pedido de outra pessoa', { skip: pular }, async () => {
  // Um pedido sem telefone e um com telefone igual aos dígitos do BSUID.
  await pool.query(`INSERT INTO orders (status, customer_name, customer_phone, items, total) VALUES ('approved', 'Outra', NULL, '[]', 1), ('approved', 'Outra', '', '[]', 1), ('approved', 'Outra', '16999998888', '[]', 1)`);
  for (const b of ['BR.abcdefgh', 'BR.a16999998888']) assert.equal((await atend.consultarPedidoPorTelefone(b)).encontrado, false, b);
  assert.equal((await atend.consultarPedidoPorTelefone('5516999998888')).encontrado, true, 'pelo telefone continua achando');
});

test('banco: pedido de quem não mostra o telefone', { skip: pular }, async () => {
  const bsuid = novoBsuid(), fone = novoFone();
  await assert.rejects(atend.criarPedidoViaAtendimento({ ...COMPRA, telefone: bsuid }), /telefone_contato/);
  await envio.registrarAutorizacaoPedidoWhatsApp(bsuid);
  const { pedido } = await atend.criarPedidoViaAtendimento({ ...COMPRA, telefone: bsuid, telefone_contato: fone.slice(2) });
  assert.deepEqual(await um('SELECT customer_phone, whatsapp_id FROM orders WHERE id = $1', [pedido]), { customer_phone: fone, whatsapp_id: bsuid });
  assert.equal((await atend.consultarPedidoPorTelefone(bsuid)).numero, pedido);
  assert.ok(await um('SELECT 1 AS ok FROM whatsapp_consentimento_pedido WHERE telefone = $1', [fone.slice(-11)]), 'autorização vale pro telefone do pedido');
  // SAIR na conversa também cala os avisos do pedido.
  await envio.registrarDescadastroWhatsApp(bsuid);
  assert.equal(await envio.estaDescadastradoWhatsApp(fone), true);
});

test('banco: pedido de quem mostra o telefone não muda', { skip: pular }, async () => {
  const fone = novoFone();
  const { pedido } = await atend.criarPedidoViaAtendimento({ ...COMPRA, telefone: fone, telefone_contato: '11911112222' });
  assert.deepEqual(await um('SELECT customer_phone, whatsapp_id FROM orders WHERE id = $1', [pedido]), { customer_phone: fone, whatsapp_id: null });
});

test('banco: aviso pro dono mostra o usuário e o link abre a conversa certa', { skip: pular }, async () => {
  const bsuid = novoBsuid();
  reacao({ bsuid, username: 'joana.lima' });
  await envio.escalarAtendimento(bsuid, 'quer desconto');
  const p = enviados[0].template.components[0].parameters;
  assert.equal(p.find((x) => x.parameter_name === 'telefone_cliente').text, '@joana.lima (sem telefone)');
  assert.ok(p.find((x) => x.parameter_name === 'motivo').text.endsWith(`/admin/whatsapp/conversas/${bsuid}`));
});
