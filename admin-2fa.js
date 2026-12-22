// Segundo fator do login do painel (21/12/2026).
//
// Código de 6 dígitos que muda a cada 30 segundos (TOTP, RFC 6238) — o mesmo
// padrão do app Senhas do iPhone, Google Authenticator, Authy etc. Feito só
// com o crypto do Node, sem biblioteca nova.
//
// O segredo é gerado aqui no servidor e mostrado uma única vez na tela de
// Segurança do painel (enquanto a ativação não é confirmada). Depois de
// ativado, nunca mais aparece. Códigos de recuperação ficam guardados só
// como hash (como senha), cada um vale uma vez.
const crypto = require('crypto');

const ALFABETO_BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const PASSO_SEGUNDOS = 30;
const DIGITOS = 6;

function base32Encode(buf) {
  let bits = 0;
  let valor = 0;
  let saida = '';
  for (const byte of buf) {
    valor = (valor << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      saida += ALFABETO_BASE32[(valor >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) saida += ALFABETO_BASE32[(valor << (5 - bits)) & 31];
  return saida;
}

function base32Decode(texto) {
  const limpo = String(texto || '').toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0;
  let valor = 0;
  const bytes = [];
  for (const ch of limpo) {
    valor = (valor << 5) | ALFABETO_BASE32.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      bytes.push((valor >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

function gerarSegredo() {
  return base32Encode(crypto.randomBytes(20));
}

function passoAtual(agoraMs = Date.now()) {
  return Math.floor(agoraMs / 1000 / PASSO_SEGUNDOS);
}

function codigoDoPasso(segredoBase32, passo) {
  const contador = Buffer.alloc(8);
  contador.writeBigUInt64BE(BigInt(passo));
  const hmac = crypto.createHmac('sha1', base32Decode(segredoBase32)).update(contador).digest();
  const deslocamento = hmac[hmac.length - 1] & 15;
  const numero = (hmac.readUInt32BE(deslocamento) & 0x7fffffff) % 10 ** DIGITOS;
  return String(numero).padStart(DIGITOS, '0');
}

function iguaisTempoConstante(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

// Aceita o código do passo atual e de um passo antes/depois (relógio do
// celular um pouco adiantado/atrasado). Devolve o passo que bateu, ou null.
// Recusa passo <= ultimoPassoUsado: o mesmo código não entra duas vezes.
function verificarCodigo(segredoBase32, codigo, { ultimoPassoUsado = null, agoraMs = Date.now() } = {}) {
  const limpo = String(codigo || '').replace(/\D/g, '');
  if (limpo.length !== DIGITOS || !segredoBase32) return null;
  const agora = passoAtual(agoraMs);
  for (const passo of [agora - 1, agora, agora + 1]) {
    if (ultimoPassoUsado != null && passo <= Number(ultimoPassoUsado)) continue;
    if (iguaisTempoConstante(codigoDoPasso(segredoBase32, passo), limpo)) return passo;
  }
  return null;
}

function normalizarCodigoRecuperacao(codigo) {
  return String(codigo || '').toLowerCase().replace(/[^a-z2-7]/g, '');
}

function hashCodigoRecuperacao(codigo) {
  return crypto.createHash('sha256').update('recuperacao:' + normalizarCodigoRecuperacao(codigo)).digest('hex');
}

// 8 códigos tipo "k3mf-x7qa", mostrados uma vez; guarda só os hashes.
function gerarCodigosRecuperacao(quantidade = 8) {
  const codigos = [];
  for (let i = 0; i < quantidade; i++) {
    const bruto = base32Encode(crypto.randomBytes(5)).toLowerCase().slice(0, 8);
    codigos.push(`${bruto.slice(0, 4)}-${bruto.slice(4)}`);
  }
  return { codigos, hashes: codigos.map(hashCodigoRecuperacao) };
}

// Devolve a lista de hashes sem o código usado, ou null se não bateu.
function usarCodigoRecuperacao(hashes, codigo) {
  const limpo = normalizarCodigoRecuperacao(codigo);
  if (limpo.length !== 8) return null;
  const alvo = hashCodigoRecuperacao(limpo);
  const lista = Array.isArray(hashes) ? hashes : [];
  const indice = lista.findIndex((h) => iguaisTempoConstante(h, alvo));
  if (indice === -1) return null;
  return lista.filter((_, i) => i !== indice);
}

function linkOtpauth(segredoBase32, { emissor = 'Café Só Grãos', conta = 'Painel' } = {}) {
  const rotulo = encodeURIComponent(`${emissor}:${conta}`);
  const params = new URLSearchParams({ secret: segredoBase32, issuer: emissor, algorithm: 'SHA1', digits: String(DIGITOS), period: String(PASSO_SEGUNDOS) });
  return `otpauth://totp/${rotulo}?${params.toString()}`;
}

module.exports = {
  base32Encode,
  base32Decode,
  gerarSegredo,
  passoAtual,
  codigoDoPasso,
  verificarCodigo,
  gerarCodigosRecuperacao,
  usarCodigoRecuperacao,
  hashCodigoRecuperacao,
  linkOtpauth
};
