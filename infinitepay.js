const IP_BASE = 'https://api.checkout.infinitepay.io';
const HANDLE = process.env.INFINITEPAY_HANDLE;

// A InfinitePay não usa token/chave de API na criação do link — só o handle
// (que é público, aparece na URL do checkout). Por isso o webhook nunca pode
// ser tratado como fonte de verdade sozinho: sempre confirmamos com uma
// chamada nossa a /payment_check antes de considerar um pedido pago de verdade.

function centavos(valorReais) {
  return Math.round(Number(valorReais) * 100);
}

// Cria o link de pagamento pro pedido. "items" já vem filtrado (só itens com
// valor > 0 — a API rejeita item com price 0, então o brinde de boas-vindas
// não entra aqui, mas continua registrado normalmente no pedido/e-mail).
async function criarLinkPagamento({ items, customer, address, orderNsu, redirectUrl, webhookUrl }) {
  if (!HANDLE) throw new Error('INFINITEPAY_HANDLE não está configurado.');

  const body = {
    handle: HANDLE,
    order_nsu: orderNsu,
    items: items.map((i) => ({
      quantity: i.quantity,
      price: centavos(i.unit_price),
      description: i.title
    }))
  };
  if (redirectUrl) body.redirect_url = redirectUrl;
  // "webhook" com array de eventos (não o "webhook_url" simples) -- o
  // simples só avisa quando o pagamento é APROVADO (documentação da
  // InfinitePay), então um cartão recusado nunca chegava até nós: o pedido
  // ficava "pending" pra sempre e sucesso.html acabava mandando o cliente
  // pra pendente.html ("vamos avisar por e-mail quando aprovar"), quando na
  // verdade o pagamento já tinha sido recusado de vez. "paid" continua
  // incluído pra não perder a notificação de aprovação que já funcionava.
  //
  // De propósito SEM "canceled": a documentação não deixa claro se esse
  // evento cobre só cancelamento administrativo ou também o caso comum de
  // cliente simplesmente abandonar o checkout sem nunca tentar pagar -- esse
  // segundo caso precisa continuar "pending" (não virar "rejected"), porque
  // é exatamente o que processarFilaCobrancaPagamentoPendente (lembrete de
  // WhatsApp em +24h/+2d/+5d) e a janela de 7 dias do cupom automático
  // dependem dele ser. "payment_failed" sozinho já cobre o caso que motivou
  // essa mudança (tentativa de pagamento que foi recusada de verdade) sem
  // esse risco.
  //
  // ATENÇÃO (02/12/2026): esse formato "webhook: {url, events}" vem do
  // exemplo da documentação oficial (infinitepay.io/checkout-documentacao),
  // nunca testado ao vivo com um pagamento de verdade aprovado depois dessa
  // mudança. Se, depois do próximo pedido aprovado, o e-mail/WhatsApp de
  // confirmação não sair (sinal de que "paid" parou de chegar no webhook),
  // o primeiro suspeito é esse formato -- reverter pra `body.webhook_url =
  // webhookUrl` (o que já funcionava antes, só sem o "payment_failed") e
  // investigar o formato certo com o suporte da InfinitePay.
  if (webhookUrl) body.webhook = { url: webhookUrl, events: ['paid', 'payment_failed'] };
  if (customer) body.customer = customer;
  if (address) body.address = address;

  const res = await fetch(`${IP_BASE}/links`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  const data = await res.json();
  if (!res.ok || !data.url) {
    throw new Error('InfinitePay recusou a criação do link: ' + JSON.stringify(data));
  }
  return data.url;
}

// Confirma de verdade o status de um pagamento — usado tanto pelo webhook
// (que não é assinado, então não pode ser confiado sozinho) quanto por
// qualquer conferência manual futura. Exige transaction_nsu e slug, que só
// existem depois que o cliente termina o pagamento (não dá pra usar isso
// pra descobrir pedidos abandonados antes de pagar).
async function consultarStatusPagamento({ orderNsu, transactionNsu, slug }) {
  if (!HANDLE) throw new Error('INFINITEPAY_HANDLE não está configurado.');

  const res = await fetch(`${IP_BASE}/payment_check`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      handle: HANDLE,
      order_nsu: orderNsu,
      transaction_nsu: transactionNsu,
      slug
    })
  });
  const data = await res.json();
  // Sem isso, uma falha de verdade da API (chave inválida, API fora do ar,
  // 500) voltava um corpo sem "success"/"paid", e os dois chamadores (o
  // webhook e a reconciliação automática) só checam esses dois campos —
  // tratavam silenciosamente como "ainda não pago" em vez de um erro real,
  // sem nenhum alerta. Os dois já têm try/catch com Sentry em volta da
  // chamada, então lançar aqui já basta pra isso aparecer de verdade.
  if (!res.ok) throw new Error(`InfinitePay retornou erro ao consultar pagamento (${res.status}): ${JSON.stringify(data)}`);
  // NÃO dá pra também exigir que "data.success" seja booleano aqui: a
  // reconciliação automática chama isso sem transaction_nsu/slug pra pedidos
  // "pending" que podem nunca ter sido pagos de verdade, e nesse caso um
  // corpo sem "success"/"paid" é uma resposta válida de "nada encontrado
  // ainda", não um erro — tratar isso como erro geraria alerta repetido pra
  // todo pedido abandonado (o que esse código já evita no outro ponto).
  return data;
}

module.exports = { criarLinkPagamento, consultarStatusPagamento };
