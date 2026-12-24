const test = require('node:test');
const assert = require('node:assert/strict');
const { economiaDosCombos, custoPorCaneca } = require('../whatsapp-ia');
const { PRODUCTS } = require('../products');

test('a IA só fala em economia nos combos que custam menos que os itens separados', () => {
  const novo = PRODUCTS.map((p) => ({ ...p }));
  const preco = (id, v) => { novo.find((p) => p.id === id).preco = v; };
  preco('cafe-tradicional-500-moido', 32); preco('cafe-especial-500-grao', 55); preco('drip-coffee-caixa-10', 59.99);
  preco('combo-trio-so-graos', 112.99); preco('combo-classicos-so-graos', 124.99);
  const [com, sem] = economiaDosCombos(novo).split('NÃO têm economia')[0].split(/\)\. /);
  assert.match(com, /Trio.*112,99; separado daria R\$ 119,00, economia de R\$ 6,01/);
  assert.doesNotMatch(com, /Clássicos/);
  assert.match(sem, /Clássicos/);
  preco('combo-classicos-so-graos', 110);
  assert.match(economiaDosCombos(novo), /Clássicos.{0,80}economia de R\$ 13,99/);
});

test('todos os combos do catálogo têm a composição conhecida', () => {
  const texto = economiaDosCombos(PRODUCTS);
  PRODUCTS.filter((p) => p.id.startsWith('combo-')).forEach((p) => assert.ok(texto.includes(p.nome), p.nome));
});

test('custo por caneca sai do preço e do peso do catálogo', () => {
  const texto = custoPorCaneca([{ nome: 'X', categorias: ['tradicional'], pesoExibicaoGramas: 500, preco: 32 }]);
  assert.equal(texto, 'X: 20 a 25 canecas, de R$ 1,28 a R$ 1,60 de pó por caneca');
});
