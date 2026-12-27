// 23/12/2026: em boa parte do Brasil o WhatsApp entrega o número do cliente SEM
// o 9 da frente (5534 8xxx-xxxx), e o site guarda COM o 9 (5534 98xxx-xxxx) --
// o sistema achava que eram duas pessoas e a IA dizia "não encontrei seu
// pedido". Só celular ganha o 9 (8 dígitos começando com 6 a 9); telefone
// fixo e número de outro país ficam como vieram.
function comNonoDigito(telefone) {
  return String(telefone || '').replace(/^(\+?55[1-9][0-9])([6-9][0-9]{7})$/, '$19$2');
}

// BSUID: código que a Meta manda no lugar do telefone de quem usa nome de
// usuário (ver whatsapp-identidade.js). Nunca tirar as letras dele: o que sobra
// pode virar o número de outra pessoa.
function ehBsuid(valor) {
  return /^[A-Z]{2}\.(ENT\.)?[A-Za-z0-9]{1,128}$/.test(String(valor || ''));
}

// Como a conversa é guardada no banco: só os dígitos do telefone, ou o BSUID.
function chaveConversa(valor) {
  return ehBsuid(valor) ? String(valor) : String(valor || '').replace(/\D/g, '');
}

module.exports = { comNonoDigito, ehBsuid, chaveConversa };
