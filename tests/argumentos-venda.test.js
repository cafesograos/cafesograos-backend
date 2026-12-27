const test = require('node:test');
const assert = require('node:assert/strict');
const { produtoParaMensagem, dataDeRetorno, faixaGratisPerto } = require('../atendimento');
const { comparacaoEspecial } = require('../whatsapp-ia');
const { PRODUCTS } = require('../products');

test('retorno automático só leva nome de produto, nunca anotação da IA', () => {
  assert.equal(produtoParaMensagem('Café Especial 500g'), 'Café Especial 500g');
  assert.equal(produtoParaMensagem('Drip Coffee'), 'Drip Coffee');
  assert.equal(produtoParaMensagem('Cafés do pedido que ficou sem pagamento (retomar em janeiro)'), null);
  assert.equal(produtoParaMensagem(''), null);
});

test('retorno respeita a data que o cliente deu', () => {
  const agora = new Date('2026-12-24T18:05:00-03:00');
  assert.equal(dataDeRetorno('', agora), null);
  assert.equal(dataDeRetorno('2027-01-05', agora).toISOString(), '2027-01-05T11:00:00.000Z');
  assert.equal(dataDeRetorno('janeiro', agora).toISOString().slice(0, 10), '2027-01-23');
  assert.equal(dataDeRetorno('2026-01-05', agora).toISOString().slice(0, 10), '2027-01-23');
  assert.equal(dataDeRetorno('2027-12-01', agora), undefined);
});

test('faixa de frete grátis só aparece quando falta pouco', () => {
  assert.deepEqual(faixaGratisPerto(500, 45, 14), {});
  assert.deepEqual(faixaGratisPerto(100, 90, 15), { gratisAPartirDe: 100 });
  assert.deepEqual(faixaGratisPerto(100, 120, 15), { gratisAPartirDe: 100 });
});

test('comparação com outras marcas só enquanto somos os mais baratos e até vencer', () => {
  const agora = new Date('2026-12-27T12:00:00-03:00');
  assert.match(comparacaoEspecial(PRODUCTS, agora), /R\$ 45,00 com 500g/);
  assert.equal(comparacaoEspecial(PRODUCTS, new Date('2027-04-02T12:00:00-03:00')), '');
  assert.equal(comparacaoEspecial([{ id: 'cafe-especial-500-moido', preco: 95 }], agora), '');
});
