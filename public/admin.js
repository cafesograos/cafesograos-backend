// Checkboxes "já dei entrada"/"já entrei em contato" do painel admin: em vez
// de recarregar a página inteira (o que sempre causa um salto visual, mesmo
// voltando pro mesmo card), manda a marcação por baixo dos panos e só troca
// a cor do card na hora — a tela nunca se mexe.
document.addEventListener('change', (e) => {
  const checkbox = e.target;
  if (checkbox.type !== 'checkbox') return;
  const form = checkbox.closest('form.pedido-entrada');
  if (!form) return;

  // Manda o estado de DESTINO explícito (campo .valor-desejado), não mais
  // "inverte o que tiver no banco" -- antes, se a resposta falhasse depois
  // do servidor já ter processado o POST (rede caiu bem na volta), o
  // form.submit() de reenvio abaixo mandava outro POST que invertia de novo,
  // desfazendo a marcação sozinho sem avisar ninguém.
  const desejado = form.querySelector('.valor-desejado');
  if (desejado) desejado.value = checkbox.checked ? '1' : '0';
  const estadoFinal = checkbox.checked;

  checkbox.disabled = true;
  const body = new URLSearchParams(new FormData(form));
  fetch(form.action, { method: 'POST', body })
    .then((res) => {
      if (!res.ok) throw new Error('status ' + res.status);
      form.classList.toggle('marcada', estadoFinal);
    })
    .catch(() => {
      // Rede falhou — volta ao jeito antigo (recarrega a página) pra garantir
      // que a marcação não se perca. Reenvia o mesmo estado de destino já
      // travado acima, então é seguro reenviar quantas vezes precisar.
      form.submit();
    })
    .finally(() => { checkbox.disabled = false; });
});

// Painel do vendedor (montar pedido pro cliente): mostra o subtotal dos
// produtos escolhidos (sem frete, que só o servidor calcula de verdade) e
// pede confirmação antes de gerar o link — pra pegar na hora um "50" que
// devia ser "1" antes de virar um link de pagamento de R$1.600 por engano.
document.addEventListener('submit', (e) => {
  const form = e.target;
  if (form.id !== 'formNovoPedido') return;

  const desconto = Number(form.querySelector('#desconto')?.value) || 0;
  const qtds = form.querySelectorAll('input[type=number][data-preco]');
  let subtotal = 0;
  qtds.forEach((input) => {
    const qty = parseInt(input.value, 10) || 0;
    if (qty <= 0) return;
    const idSufixo = input.id.replace(/^qtd_/, '');
    const precoCustomTexto = (form.querySelector('#preco_' + idSufixo)?.value || '').trim();
    if (precoCustomTexto !== '') {
      // Preço customizado: igual ao server.js, não aplica o desconto em cima.
      subtotal += qty * (Number(precoCustomTexto.replace(',', '.')) || 0);
    } else {
      const precoTabela = Number(input.dataset.preco);
      subtotal += qty * (desconto > 0 ? precoTabela * (1 - desconto / 100) : precoTabela);
    }
  });

  const valorFormatado = 'R$ ' + subtotal.toFixed(2).replace('.', ',');
  if (!confirm(`Confirma o pedido? Subtotal dos produtos (sem frete): ${valorFormatado}`)) {
    e.preventDefault();
  }
});
