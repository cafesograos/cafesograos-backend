const test = require('node:test');
const assert = require('node:assert/strict');
const { avisoNatal, avisoFimDeAno } = require('../whatsapp-ia');

test('aviso de Natal vale até o fim do dia 25 em Brasília e depois some', () => {
  assert.match(avisoNatal(new Date('2026-12-22T18:00:00-03:00')), /terça-feira, 22\/12/);
  assert.match(avisoNatal(new Date('2026-12-25T23:59:00-03:00')), /NÃO chega mais até o Natal/);
  assert.equal(avisoNatal(new Date('2026-12-26T00:00:00-03:00')), '');
});

test('aviso de fim de ano vale até 03/01 e depois some', () => {
  assert.match(avisoFimDeAno(new Date('2027-01-03T23:59:00-03:00')), /a gente não para/);
  assert.equal(avisoFimDeAno(new Date('2027-01-04T00:00:00-03:00')), '');
});
