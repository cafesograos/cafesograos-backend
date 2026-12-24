// Relatório semanal da equipe: quando pergunta e pra onde vai a resposta.
// WhatsApp falso: nada é enviado de verdade.
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const URL1 = process.env.TESTE_DATABASE_URL;
const pular = !URL1 ? 'sem banco de teste (TESTE_DATABASE_URL)' : false;
if (!pular && /railway|rlwy/i.test(URL1)) throw new Error('banco de teste parece ser do Railway — recusado');
if (pular && process.env.CI) throw new Error('no GitHub os testes de banco precisam rodar, mas TESTE_DATABASE_URL não veio');
process.env.DATABASE_URL = URL1 || 'postgres://ninguem@127.0.0.1:1/nada?sslmode=disable';

const FONE = '5511900000009';
const SEGUNDA = new Date('2026-12-28T09:05:00-03:00');
let modelos = [], textos = [], aprovados = true, falhar = false;
const { pool, initDb } = require('../db');
const oficial = require('../whatsapp-oficial');
let handler;
oficial.definirHandlerMensagem = (f) => { handler = f; };
oficial.getStatusConexao = () => 'conectado';
oficial.templateAprovadoWhatsApp = async (nome) => aprovados === true || aprovados === nome;
oficial.enviarMensagemWhatsApp = async (telefone, texto) => { textos.push([telefone, texto]); };
const envio = require('../whatsapp-envio');
envio.automacoesWhatsAppPausadas = () => false;
envio.enviarTemplateWhatsApp = async (telefone, modelo, p) => {
  if (falhar) throw new Error('Meta fora do ar');
  modelos.push([telefone, modelo, p]);
};
const ia = require('../whatsapp-ia');
ia.responderMensagem = async () => { throw new Error('a IA não pode responder a equipe'); };
const rel = require('../relatorio-semanal');
require('../whatsapp-atendimento');
const auto = require('../automacoes');

const config = (chave, texto) => envio.upsertMensagemConfig(chave, texto);
before(async () => { if (!pular) await initDb(); });
after(async () => { await pool.end(); });
beforeEach(async () => {
  modelos = []; textos = []; aprovados = true; falhar = false;
  if (pular) return;
  await pool.query('DELETE FROM whatsapp_midias');
  await pool.query('DELETE FROM whatsapp_mensagens');
  await config('relatorio_semanal_telefone', FONE);
  await config('relatorio_semanal_nome', 'Teste');
  await config('relatorio_semanal_ultimo_dia', '2026-12-16');
  await config('relatorio_semanal_pausado', 'false');
});

test('quando perguntar e sobre qual período', () => {
  const p = (quando, ultimo) => rel.periodoDoRelatorio(new Date(`${quando}:00-03:00`), ultimo);
  assert.equal(p('2026-12-24T20:00', '2026-12-16'), null, 'antes do primeiro envio');
  assert.equal(p('2026-12-28T08:59', '2026-12-16'), null, 'antes das 9h');
  assert.deepEqual(p('2026-12-28T09:00', '2026-12-16'), { inicio: '2026-12-17', fim: '2026-12-27' });
  assert.equal(p('2026-12-29T09:00', '2026-12-27'), null, 'já perguntou nesta semana');
  assert.deepEqual(p('2027-01-04T09:00', '2026-12-27'), { inicio: '2026-12-28', fim: '2027-01-03' });
  assert.deepEqual(p('2027-01-06T17:59', '2026-12-27'), { inicio: '2026-12-28', fim: '2027-01-03' }, 'atrasou: tenta na semana');
  assert.equal(p('2027-01-06T18:00', '2026-12-27'), null);
  assert.equal(p('2027-01-09T10:00', '2026-12-27'), null, 'sábado');
  assert.equal(p('2027-01-10T10:00', '2026-12-27'), null, 'domingo');
});

test('pergunta uma vez por semana', { skip: pular }, async () => {
  await Promise.all([rel.processarRelatorioSemanal(SEGUNDA), rel.processarRelatorioSemanal(SEGUNDA)]);
  await rel.processarRelatorioSemanal(SEGUNDA);
  assert.deepEqual(modelos, [[FONE, 'relatorio_semanal_equipe_v1', { nome_cliente: 'Teste', data_inicio: '17/12', data_fim: '27/12' }]]);
});

test('sem aprovação, pausado ou sem telefone não envia; falha tenta de novo', { skip: pular }, async () => {
  aprovados = false;
  await rel.processarRelatorioSemanal(SEGUNDA);
  aprovados = true;
  await config('relatorio_semanal_pausado', 'true');
  await rel.processarRelatorioSemanal(SEGUNDA);
  await config('relatorio_semanal_pausado', 'false');
  await config('relatorio_semanal_telefone', '');
  await rel.processarRelatorioSemanal(SEGUNDA);
  await config('relatorio_semanal_telefone', FONE);
  falhar = true;
  await rel.processarRelatorioSemanal(SEGUNDA);
  assert.equal(modelos.length, 0);
  falhar = false;
  await rel.processarRelatorioSemanal(SEGUNDA);
  assert.equal(modelos.length, 1);
});

test('a resposta vai pro dono, sem IA, com uma confirmação só', { skip: pular }, async () => {
  await handler(FONE, '40 chamaram\n6 compraram', FONE, [{ mediaType: 'image/jpeg', base64: 'YWJj' }]);
  await handler(FONE, 'e 5 sem resposta', FONE, []);
  assert.deepEqual(modelos.map((m) => m.slice(0, 2)), Array(2).fill([envio.OWNER_WHATSAPP_NUMBER, 'relatorio_semanal_resposta_v1']));
  assert.match(modelos[0][2].resposta, /^40 chamaram 6 compraram \| Conversa e fotos: /);
  assert.equal(textos.length, 1);
  assert.equal(textos[0][0], FONE);
  assert.equal((await pool.query('SELECT 1 FROM whatsapp_midias')).rows.length, 1);
  assert.match(await auto.motivoParaNaoRetomarConversa(FONE), /equipe/);
});

test('saudação automática não vira relatório; sem o modelo novo usa o aviso antigo', { skip: pular }, async () => {
  await handler(FONE, 'Esta é uma mensagem automática. Já te atendemos.', FONE, []);
  assert.equal(modelos.length + textos.length, 0);
  aprovados = false;
  await handler(FONE, '10 chamaram', FONE, []);
  assert.equal(modelos[0][1], 'aviso_atendimento_humano_v2');
});

test('outro telefone não é tratado como equipe', { skip: pular }, async () => {
  assert.equal(await rel.membroDaEquipe('5511900000001'), null);
  await config('relatorio_semanal_telefone', '');
  assert.equal(await rel.membroDaEquipe(''), null);
});

test('o que o João escreve vai pro dono, não pra IA', { skip: pular }, async () => {
  await handler(envio.JOAO_FINANCEIRO_WHATSAPP_NUMBER, 'já falei com o cliente', null, []);
  assert.deepEqual(modelos.map((m) => m.slice(0, 2)), [[envio.OWNER_WHATSAPP_NUMBER, 'mensagem_da_equipe_v1']]);
  assert.equal(modelos[0][2].nome_equipe, 'João');
  assert.equal(textos.length, 1);
});
