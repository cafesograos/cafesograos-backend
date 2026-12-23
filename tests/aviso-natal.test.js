const test = require('node:test');
const assert = require('node:assert/strict');
const { avisoNatal, avisoFimDeAno, faixasFreteSulSudeste } = require('../whatsapp-ia');

test('aviso de Natal vale até o fim do dia 25 em Brasília e depois some', () => {
  assert.match(avisoNatal(new Date('2026-12-22T18:00:00-03:00')), /terça-feira, 22\/12/);
  assert.match(avisoNatal(new Date('2026-12-25T23:59:00-03:00')), /NÃO chega mais até o Natal/);
  assert.equal(avisoNatal(new Date('2026-12-26T00:00:00-03:00')), '');
});

test('aviso de fim de ano vale até 03/01 e depois some', () => {
  assert.match(avisoFimDeAno(new Date('2027-01-03T23:59:00-03:00')), /a gente não para/);
  assert.equal(avisoFimDeAno(new Date('2027-01-04T00:00:00-03:00')), '');
});

test('frete grátis dito pela IA segue a regra do sistema, antes e depois do Natal', () => {
  const natal = (cep) => (cep.startsWith('6') ? 500 : 120);
  assert.match(faixasFreteSulSudeste(natal), /Sul ou Sudeste.*R\$ 120/);
  const depois = (cep) => (cep.startsWith('0') ? 300 : 500);
  assert.match(faixasFreteSulSudeste(depois), /São Paulo.*R\$ 300.*RJ.*R\$ 500/);
  assert.doesNotMatch(faixasFreteSulSudeste(depois), /120/);
});
