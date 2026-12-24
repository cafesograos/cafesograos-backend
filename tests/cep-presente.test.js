// CEP conferido com a cidade e presente no pedido da IA. Banco, frete, ViaCEP e
// pagamento são falsos: nada é criado de verdade.
const { test } = require('node:test');
const assert = require('node:assert/strict');

let local, gravado;
require('../db').pool = { query: async (sql, valores) => {
  if (/INSERT INTO orders/.test(sql)) { gravado = valores; return { rows: [{ id: 7 }] }; }
  return { rows: [] };
} };
const shipping = require('../shipping');
const buscarDeVerdade = shipping.enderecoDoCep;
shipping.enderecoDoCep = async () => local;
shipping.calcularFrete = async () => ({ valor: 20, prazoDias: 3, transportadora: 'Teste', servicoId: 1, origem: 'melhorenvio' });
require('../infinitepay').criarLinkPagamento = async () => 'https://pagar.teste/7';
const { criarPedidoViaAtendimento, calcularFretePreviewViaAtendimento } = require('../atendimento');

const ARARAQUARA = { encontrado: true, rua: 'Rua Padre Duarte', bairro: 'Centro', cidade: 'Araraquara', estado: 'SP' };
const itens = [{ produtoId: 'cafe-tradicional-500-moido', quantity: 1 }];
const criar = (mais = {}) => { gravado = null; return criarPedidoViaAtendimento({ nome: 'Renata Souza', telefone: '5511900000001', cep: '14800-360', endereco: 'Rua Padre Duarte', numero: '10', bairro: 'Centro', cidade: 'araraquara', estado: 'sp', itens, ...mais }); };

test('CEP de outra cidade não vira pedido', async () => {
  local = { ...ARARAQUARA, cidade: 'Campinas' };
  await assert.rejects(criar(), /CEP é de Campinas\/SP/);
  assert.equal(gravado, null);
  local = { encontrado: false };
  await assert.rejects(criar(), /CEP não encontrado/);
  await assert.rejects(calcularFretePreviewViaAtendimento({ cep: '99999999', telefone: '5511900000001', itens }), /CEP não encontrado/);
});

test('CEP certo passa sem ligar pra acento; consulta fora do ar não trava a venda', async () => {
  local = { ...ARARAQUARA, cidade: 'São Carlos' };
  assert.equal((await criar({ cidade: 'Sao Carlos' })).pedido, 7);
  local = null;
  assert.equal((await criar()).pedido, 7);
  assert.equal((await calcularFretePreviewViaAtendimento({ cep: '14800360', telefone: '5511900000001', itens })).endereco_do_cep, null);
  local = ARARAQUARA;
  assert.equal((await calcularFretePreviewViaAtendimento({ cep: '14800360', telefone: '5511900000001', itens })).endereco_do_cep.rua, 'Rua Padre Duarte');
});

test('presente: pedido no nome de quem compra, A/C de quem recebe', async () => {
  local = ARARAQUARA;
  await criar({ complemento: 'Ap 12', destinatario: 'Lúcia Lima' });
  assert.ok(gravado.includes('Renata Souza') && gravado.includes('Ap 12 - A/C Lúcia Lima'));
  await criar({ destinatario: 'Lúcia Lima' });
  assert.ok(gravado.includes('A/C Lúcia Lima'));
  await criar({ complemento: 'Casa', destinatario: 'renata souza' });
  assert.ok(gravado.includes('Casa'));
});

test('ViaCEP: inexistente, encontrado e fora do ar', async () => {
  const original = global.fetch;
  try {
    global.fetch = async () => ({ ok: true, json: async () => ({ erro: 'true' }) });
    assert.deepEqual(await buscarDeVerdade('99999999'), { encontrado: false });
    global.fetch = async () => ({ ok: true, json: async () => ({ localidade: 'Araraquara', uf: 'SP', logradouro: '', bairro: '' }) });
    assert.equal((await buscarDeVerdade('14800-360')).cidade, 'Araraquara');
    global.fetch = async () => { throw new Error('fora do ar'); };
    assert.equal(await buscarDeVerdade('14800360'), null);
    assert.deepEqual(await buscarDeVerdade('123'), { encontrado: false });
  } finally { global.fetch = original; }
});
