// Segundo fator do painel (código do app) — contas do padrão RFC 6238.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const t = require('../admin-2fa');

const SEGREDO_RFC = t.base32Encode(Buffer.from('12345678901234567890'));

test('chave em base32 e ida e volta', () => {
  assert.equal(SEGREDO_RFC, 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
  assert.equal(t.base32Decode(SEGREDO_RFC).toString(), '12345678901234567890');
  assert.match(t.gerarSegredo(), /^[A-Z2-7]{32}$/);
});

test('códigos batem com os exemplos oficiais da RFC 6238', () => {
  const casos = { 59: '287082', 1111111109: '081804', 1234567890: '005924', 2000000000: '279037' };
  for (const [segundos, esperado] of Object.entries(casos)) {
    assert.equal(t.codigoDoPasso(SEGREDO_RFC, Math.floor(Number(segundos) / 30)), esperado);
  }
});

test('aceita 30s de folga, recusa código velho e código repetido', () => {
  const agoraMs = 59000; // passo 1
  assert.equal(t.verificarCodigo(SEGREDO_RFC, '287082', { agoraMs }), 1);
  assert.equal(t.verificarCodigo(SEGREDO_RFC, '287 082', { agoraMs }), 1);
  assert.equal(t.verificarCodigo(SEGREDO_RFC, '287082', { agoraMs: agoraMs + 30000 }), 1);
  assert.equal(t.verificarCodigo(SEGREDO_RFC, '287082', { agoraMs: agoraMs + 90000 }), null);
  assert.equal(t.verificarCodigo(SEGREDO_RFC, '287082', { agoraMs, ultimoPassoUsado: 1 }), null);
  assert.equal(t.verificarCodigo(SEGREDO_RFC, '000000', { agoraMs }), null);
  assert.equal(t.verificarCodigo(SEGREDO_RFC, '', { agoraMs }), null);
});

test('códigos de recuperação valem uma vez só', () => {
  const { codigos, hashes } = t.gerarCodigosRecuperacao();
  assert.equal(codigos.length, 8);
  assert.equal(new Set(codigos).size, 8);
  for (const c of codigos) assert.match(c, /^[a-z2-7]{4}-[a-z2-7]{4}$/);
  const depois = t.usarCodigoRecuperacao(hashes, codigos[3].toUpperCase());
  assert.equal(depois.length, 7);
  assert.equal(t.usarCodigoRecuperacao(depois, codigos[3]), null);
  assert.equal(t.usarCodigoRecuperacao(hashes, 'aaaa-bbbb'), null);
});

test('link do app Senhas leva a chave certa', () => {
  const link = t.linkOtpauth(SEGREDO_RFC);
  assert.match(link, /^otpauth:\/\/totp\//);
  assert.equal(new URL(link).searchParams.get('secret'), SEGREDO_RFC);
});
