// 23/12/2026: em boa parte do Brasil o WhatsApp entrega o número do cliente SEM
// o 9 da frente (5534 8xxx-xxxx), e o site guarda COM o 9 (5534 98xxx-xxxx) --
// o sistema achava que eram duas pessoas e a IA dizia "não encontrei seu
// pedido". Só celular ganha o 9 (8 dígitos começando com 6 a 9); telefone
// fixo e número de outro país ficam como vieram.
function comNonoDigito(telefone) {
  return String(telefone || '').replace(/^(\+?55[1-9][0-9])([6-9][0-9]{7})$/, '$19$2');
}

module.exports = { comNonoDigito };
