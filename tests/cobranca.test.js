// Lembrete de pagamento e pedido de opinião: escolhe o modelo certo. Banco e Meta são falsos aqui,
// nada é enviado.
const test = require('node:test');
const assert = require('node:assert/strict');

const db = require('../db');
const regras = require('../regras');
const oficial = require('../whatsapp-oficial');
const envio = require('../whatsapp-envio');

let aprovados = [];
let pedido;
let enviados = [];
db.pool = { query: async (sql) => ({ rows: /SELECT (o\.)?id, (o\.)?customer_name/.test(sql) ? [pedido] : [] }) };
regras.dentroDoHorarioComercial = () => true;
oficial.getStatusConexao = () => 'conectado';
oficial.templateAprovadoWhatsApp = async (nome) => aprovados.includes(nome);
envio.automacoesWhatsAppPausadas = () => false;
envio.fluxoPausado = async () => false;
envio.estaDescadastradoWhatsApp = async () => false;
envio.enviarTemplateWhatsApp = async (telefone, modelo, params) => { enviados.push([modelo, params]); };
const { processarFilaCobrancaPagamentoPendente, processarFilaFeedbackWhatsApp } = require('../automacoes');

async function rodar(nome, contagem, lista, fila = processarFilaCobrancaPagamentoPendente) {
  aprovados = lista;
  enviados = [];
  pedido = { id: 123, customer_name: nome, customer_phone: '11900000001', contagem };
  await fila();
  return enviados;
}

test('com o modelo novo aprovado, o lembrete cita o número do pedido', async () => {
  for (const contagem of [0, 1]) {
    assert.deepEqual(await rodar('Maria Silva', contagem, ['pagamento_pedido_numero_v1']),
      [['pagamento_pedido_numero_v1', { nome_cliente: 'Maria Silva', numero_pedido: 123 }]]);
  }
});

test('enquanto a Meta não aprova, seguem os modelos antigos, sem número', async () => {
  assert.deepEqual(await rodar('Maria Silva', 0, ['lembrete_pagamento_ajuda_v1']),
    [['lembrete_pagamento_ajuda_v1', { nome_cliente: 'Maria Silva' }]]);
  assert.deepEqual(await rodar('Maria Silva', 1, ['lembrete_pagamento_ajuda_v1']),
    [['cobranca_pagamento_pendente_v2', { nome_cliente: 'Maria Silva' }]]);
});

test('cliente sem nome confiável continua no modelo antigo (que tem versão sem nome)', async () => {
  assert.deepEqual(await rodar('', 1, ['pagamento_pedido_numero_v1']),
    [['cobranca_pagamento_pendente_v2', { nome_cliente: '' }]]);
});

test('opinião: cita o pedido só com o modelo novo aprovado e nome confiável', async () => {
  const novo = ['feedback_pedido_numero_v1'];
  assert.deepEqual(await rodar('Maria Silva', 0, novo, processarFilaFeedbackWhatsApp),
    [['feedback_pedido_numero_v1', { nome_cliente: 'Maria Silva', numero_pedido: 123 }]]);
  assert.deepEqual(await rodar('Maria Silva', 0, [], processarFilaFeedbackWhatsApp),
    [['feedback_pedido_cafe_v2', { nome_cliente: 'Maria Silva' }]]);
  assert.deepEqual(await rodar('', 0, novo, processarFilaFeedbackWhatsApp),
    [['feedback_pedido_cafe_v2', { nome_cliente: '' }]]);
});
