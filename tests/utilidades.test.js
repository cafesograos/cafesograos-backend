// Peças pequenas do backup e do WhatsApp.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { valorParaColuna } = require('../restaurar-backup');
const { separarEmLotes } = require('../backup');
const { descreverTipoIlegivel } = require('../whatsapp-oficial');

test('restauração: json vira texto, o resto passa direto', () => {
  assert.equal(valorParaColuna({ a: 1 }, 'jsonb'), '{"a":1}');
  assert.equal(valorParaColuna([1, 2], 'json'), '[1,2]');
  assert.equal(valorParaColuna('x', 'text'), 'x');
  assert.equal(valorParaColuna(null, 'jsonb'), null);
  assert.equal(valorParaColuna(undefined, 'text'), null);
});

test('mídias de reclamação são divididas em e-mails dentro do limite', () => {
  const lotes = separarEmLotes([{ id: 1, bytes: 6 }, { id: 2, bytes: 5 }, { id: 3, bytes: 4 }, { id: 4, bytes: 20 }], 10);
  assert.deepEqual(lotes, [[1], [2, 3], [4]]);
  assert.deepEqual(separarEmLotes([], 10), []);
});

test('mensagem que não dá pra ler vira texto explicando o tipo', () => {
  assert.equal(descreverTipoIlegivel({ type: 'poll' }), ' — tipo: enquete');
  assert.equal(
    descreverTipoIlegivel({ type: 'unsupported', errors: [{ code: 131051, title: 'Message type unknown', error_data: { details: 'view once\n[x]' } }] }),
    ' — tipo: não suportado pela Meta #131051: view once  x'
  );
  assert.equal(descreverTipoIlegivel({}), '');
});
