// Ciclo do pedido do site: status, aprovação do pagamento, envio ao sistema de vendas, Meta (Purchase), pedidos pendentes.
// (Parte do antigo server.js, dividido em 21/12/2026. O código foi só mudado
// de lugar, sem alteração.)

const Sentry = require('@sentry/node');
const crypto = require('crypto');
const { consultarStatusPagamento } = require('./infinitepay');
const { enviarEmailConfirmacaoCliente, enviarEmailNovoPedido } = require('./email');
const { pool } = require('./db');
const { SITE_URL, telefoneParaE164, ultimosDigitosTelefone, valorPagoBateComTotal } = require('./regras');
const { WHATSAPP_TEMPLATES, automacoesWhatsAppPausadas, clienteDentroDaJanela24h, enviarTemplateWhatsApp, estaDescadastradoWhatsApp } = require('./whatsapp-envio');

// O brinde de boas-vindas (free_gift) tem DOIS efeitos bem diferentes, e esta
// função trata cada um com a chave certa:
//
// 1) O item físico (Drip Coffee grátis) já vai dentro de `items` desde a
//    CRIAÇÃO do pedido — não tem como "tirar" depois. Se dois pedidos
//    concorrentes do mesmo cliente (duas abas, ou site + WhatsApp) nascerem
//    com free_gift e os DOIS forem aprovados, a única trava possível aqui é
//    avisar o humano que prepara o envio (orders.free_gift_duplicado, lido
//    no painel admin) pra não mandar o brinde físico de novo. Esse aviso
//    casa por TELEFONE OU E-MAIL — falso positivo (telefone compartilhado
//    por família) é aceitável porque é só um aviso revisado por humano, e
//    sem o telefone como chave os pedidos do WhatsApp (sem e-mail) ficariam
//    sem proteção nenhuma.
//
// 2) O cupom de 5% é criado de verdade aqui dentro, sem revisão humana —
//    esse sim precisa de uma chave precisa. Usa só e-mail (o que o resto do
//    sistema já usa pra reconhecer o cliente ao aplicar o cupom
//    automaticamente — ver comentário em db.js na criação da tabela
//    discounts): travar o CUPOM por telefone deixaria dois buracos — o
//    mesmo cliente com telefones diferentes ainda duplicaria o cupom, e um
//    telefone compartilhado negaria o cupom legítimo de outra pessoa.
//
// Em ambos os casos, o lock é no momento da APROVAÇÃO (dentro de
// atualizarStatusPedido), não na criação do pedido: na criação não dá pra
// saber se um "pending" concorrente vai ser abandonado ou aprovado depois, e
// qualquer janela de tempo pra adivinhar isso sempre deixa um caso residual
// (já tentado e descartado — ver histórico de commits). Checar
// orders.status também não bastaria pro cupom, porque esse status é escrito
// numa UPDATE separada, fora do lock — duas aprovações quase simultâneas do
// mesmo cliente podiam ver uma a outra como já aprovada e as duas deixarem
// de gerar o cupom; por isso o cupom se verifica contra a própria tabela
// discounts, escrita dentro do mesmo lock que o lê.
async function gerarCupomBrindeSemDuplicar(pool, order) {
  const telDigits = ultimosDigitosTelefone(order.customer_phone);
  const telValido = telDigits.length >= 10 ? telDigits : null;
  const emailNorm = order.customer_email ? order.customer_email.trim().toLowerCase() : null;
  if (!telValido && !emailNorm) {
    console.warn(`[pedido] Pedido #${order.id} com free_gift sem e-mail nem telefone válido — sem como checar duplicidade.`);
    return;
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Pede os dois locks (quando existirem) na mesma ordem sempre — telefone
    // antes de e-mail — pra nunca inverter a ordem entre chamadas
    // concorrentes e assim nunca dar deadlock. Travar pelas duas chaves (e
    // não só uma) é o que garante que um pedido do WhatsApp (sem e-mail, só
    // telefone) serializa corretamente contra um pedido do site (com e-mail
    // e telefone) do mesmo cliente.
    if (telValido) await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`brinde_tel:${telValido}`]);
    if (emailNorm) await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`brinde_email:${emailNorm}`]);

    // Aviso de brinde físico duplicado (item já vai nos `items` do pedido
    // desde a criação, então não tem como "tirar" depois — só avisar o
    // humano que prepara o envio pra não mandar de novo). Aqui vale casar
    // por telefone OU e-mail: é só um aviso pra revisão humana, então pecar
    // pro lado de avisar demais (ex.: telefone compartilhado por família) é
    // preferível a não avisar nunca os pedidos do WhatsApp (sem e-mail).
    const { rows: irmaosAprovadosComBrinde } = await client.query(
      `SELECT id FROM orders WHERE free_gift = true AND status = 'approved' AND id <> $1
       AND (
         ($2::text IS NOT NULL AND RIGHT(regexp_replace(customer_phone, '\\D', '', 'g'), 11) = $2)
         OR ($3::text IS NOT NULL AND lower(trim(customer_email)) = $3)
       )`,
      [order.id, telValido, emailNorm]
    );
    if (irmaosAprovadosComBrinde.length > 0) {
      // Marca os DOIS lados quando isso acontece (não só o pedido atual) —
      // não dá pra saber de forma confiável qual dos pedidos concorrentes é
      // "o original", e o aviso é só pra revisão humana antes de enviar; o
      // painel mostra o aviso em qualquer pedido aprovado que tenha outro
      // irmão aprovado com free_gift=true, pra o dono conferir os dois e
      // decidir enviar o brinde físico uma vez só. Sem isso, o pedido que
      // foi aprovado PRIMEIRO nunca seria revisitado pra ganhar o aviso
      // quando o segundo aparecesse depois.
      const idsIrmaos = irmaosAprovadosComBrinde.map((r) => r.id);
      console.warn(`[pedido] Pedido #${order.id} aprovado — existe(m) outro(s) pedido(s) aprovado(s) deste cliente também com free_gift=true (#${idsIrmaos.join(', #')}). Marcando free_gift_duplicado nos dois lados pra o dono conferir antes de enviar o brinde físico.`);
      await client.query('UPDATE orders SET free_gift_duplicado = true WHERE id = ANY($1::int[])', [[order.id, ...idsIrmaos]]);
    }

    // Cupom de 5%: diferente do aviso acima, isso é automático (sem revisão
    // humana) e some de verdade com dinheiro, então a chave precisa ser
    // precisa — só e-mail (ver comentário no topo desta função sobre por
    // que telefone sozinho deixaria buracos nos dois sentidos).
    if (!emailNorm) {
      console.warn(`[pedido] Pedido #${order.id} com free_gift mas sem e-mail — cupom de boas-vindas não pôde ser gerado.`);
    } else {
      const { rows: jaGerado } = await client.query(
        `SELECT 1 FROM discounts WHERE lower(trim(customer_email)) = $1 LIMIT 1`,
        [emailNorm]
      );
      if (jaGerado.length > 0) {
        console.warn(`[pedido] Cupom de boas-vindas já usado pelo e-mail ${emailNorm} — pedido #${order.id} aprovado sem gerar cupom novo.`);
      } else {
        const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
        await client.query(
          'INSERT INTO discounts (customer_email, percent, expires_at) VALUES ($1, 5, $2)',
          [order.customer_email, expiresAt]
        );
      }
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// Atualiza o status de um pedido a partir da confirmação de pagamento da
// InfinitePay — centralizado aqui pra nunca duplicar a lógica de cupom/e-mail
// (e nunca duplicar o cupom em si).
async function atualizarStatusPedido(preferenceId, novoStatus, paymentId) {
  if (!pool || !preferenceId) return null;

  // UPDATE condicional atômico, igual pra qualquer status novo: nunca REBAIXA
  // um pedido já aprovado. Pro próprio 'approved', isso evita duplicar
  // cupom/e-mail/WhatsApp quando o provedor reenvia a mesma notificação
  // quase ao mesmo tempo (reconciliação automática rodando junto com o
  // webhook, por exemplo) — fazer o SELECT do status antigo numa query
  // separada do UPDATE deixava uma janela onde as duas chamadas liam
  // 'pending' antes de qualquer uma escrever 'approved'. Pra qualquer outro
  // status (ex. 'rejected' chegando por um webhook de payment_failed de uma
  // tentativa antiga, depois que uma tentativa seguinte no mesmo link já foi
  // aprovada), a mesma condição evita apagar essa aprovação de verdade só
  // por causa da ordem de chegada de duas notificações da InfinitePay pro
  // mesmo order_nsu. Uma única query pros dois casos -- antes duplicada,
  // tirando exatamente a duplicação que o comentário desta função promete evitar.
  // rejected_at só reinicia quando o payment_id (a transação) muda de
  // verdade -- "payment_id IS DISTINCT FROM $2" do lado direito do SET
  // sempre lê o valor ANTIGO da coluna (semântica padrão do Postgres pra
  // UPDATE, mesmo quando essa mesma coluna também está sendo escrita na
  // mesma instrução). Sem isso, duas situações bem diferentes ficavam
  // tratadas igual: a InfinitePay reenviando a MESMA notificação de
  // payment_failed (mesmo transaction_nsu) não pode empurrar o prazo de 1h
  // pra frente a cada reenvio (senão o cupom nunca libera de um pedido
  // genuinamente morto); mas uma tentativa NOVA de pagamento no mesmo link
  // (transaction_nsu diferente, cartão diferente) que TAMBÉM falhou merece
  // reiniciar o prazo do zero -- é um fracasso novo, não o mesmo de antes.
  const { rows } = await pool.query(
    `UPDATE orders SET status = $1, payment_id = $2,
       rejected_at = CASE WHEN $1 = 'rejected' THEN
         CASE WHEN payment_id IS DISTINCT FROM $2 THEN now() ELSE COALESCE(rejected_at, now()) END
       ELSE rejected_at END
     WHERE preference_id = $3 AND status IS DISTINCT FROM 'approved'
     RETURNING *`,
    [novoStatus, paymentId != null ? String(paymentId) : null, preferenceId]
  );
  let order;
  let virouApprovedAgora = false;
  if (rows[0]) {
    order = rows[0];
    virouApprovedAgora = novoStatus === 'approved';
  } else {
    const { rows: atual } = await pool.query('SELECT * FROM orders WHERE preference_id = $1', [preferenceId]);
    order = atual[0] || null;
  }

  if (!order) return null;
  if (virouApprovedAgora) {
    // Só cria o cupom/marca como usado quando o pagamento é realmente
    // aprovado — evita gerar cupom pra carrinho abandonado ou queimar
    // o cupom de alguém que desistiu no meio do checkout.
    if (order.free_gift) {
      try {
        await gerarCupomBrindeSemDuplicar(pool, order);
      } catch (err) {
        console.error(`Falha ao gerar cupom de brinde (pedido #${order.id}):`, err);
        Sentry.captureException(err, { extra: { preferenceId, orderId: order.id, etapa: 'cupom_brinde' } });
      }
    }
    if (order.discount_id) {
      await pool.query('UPDATE discounts SET used_at = now() WHERE id = $1', [order.discount_id]);
    }
    // Caso resíduo raro (ver comentário em liberarCupomDePendentesAbandonados):
    // esse pedido ficou pending (mais de 7 dias) ou rejected (mais de
    // PRAZO_LIBERAR_CUPOM_REJECTED_HORAS) tempo suficiente pro cupom ter
    // sido liberado, e MESMO ASSIM acabou aprovado agora — o uso do cupom
    // de boas-vindas (acima) ou a comissão do influenciador (que depende de
    // influencer_coupon_id, já NULL nesse ponto) não vão ser registrados.
    // Precisa de conferência manual, não pode só desaparecer sem rastro.
    if (order.cupom_liberado_por_abandono) {
      // Try/catch isolado (mesmo motivo dos e-mails logo abaixo): isso é só
      // um alerta extra, nunca pode impedir o resto da aprovação (e-mail,
      // WhatsApp) de rodar se o próprio Sentry falhar por algum motivo.
      try {
        const msg = `[cupom] Pedido #${order.id} foi aprovado DEPOIS de ter o cupom liberado por abandono (pending > ${PRAZO_DESISTENCIA_PENDING_DIAS} dias, ou rejected > ${PRAZO_LIBERAR_CUPOM_REJECTED_HORAS}h) — confira na mão se precisa creditar cupom de boas-vindas ou comissão de influenciador perdidos.`;
        console.error(msg);
        Sentry.captureMessage(msg, { level: 'error', extra: { orderId: order.id, preferenceId } });
      } catch (err) {
        console.error(`Falha ao registrar alerta de cupom liberado por abandono (pedido #${order.id}):`, err);
      }
    }

    // O pedido já está aprovado e o cupom já foi gerado/queimado nesse ponto —
    // uma falha ao enviar e-mail (ex.: soluço de rede até o Resend) não pode
    // mais derrubar isso nem fazer o webhook responder erro pra InfinitePay
    // reenviar depois: como o pedido já está "approved", o reenvio não bate
    // mais a condição do UPDATE acima e nunca tentaria o e-mail de novo —
    // ou seja, sem isso, uma falha nessa hora ficava permanente e silenciosa.
    // Cada e-mail é isolado (um falhar não impede o outro) e vai pro Sentry
    // pra aparecer no monitoramento em vez de sumir num console.error perdido.
    // Aviso pro sistema de vendas (ver enviarPedidoAoSistemaVendas) — nunca
    // derruba a aprovação; se falhar, a fila de 10 em 10 min tenta de novo.
    await enviarPedidoAoSistemaVendas(order).catch((err) => console.error('[sistema-vendas]', err.message));
    // Aviso de compra pra Meta pelo servidor (ver enviarPurchaseParaMeta) --
    // mesmo padrão de cima, nunca derruba a aprovação nem reenvia sozinho
    // (diferente do sistema de vendas, não tem fila de retry aqui: se falhar,
    // essa compra específica só fica sem o aviso do servidor, mas o pixel do
    // navegador, quando existir, continua funcionando normal).
    await enviarPurchaseParaMeta(order).catch((err) => {
      console.error('[meta-capi]', err.message);
      Sentry.captureException(err, { extra: { orderId: order.id, etapa: 'meta_capi_purchase' } });
    });
    try {
      await enviarEmailNovoPedido(order);
    } catch (err) {
      console.error(`Falha ao enviar e-mail de novo pedido (pedido #${order.id}):`, err);
      Sentry.captureException(err, { extra: { preferenceId, orderId: order.id, email: 'novo_pedido' } });
    }
    try {
      await enviarEmailConfirmacaoCliente(order);
    } catch (err) {
      console.error(`Falha ao enviar e-mail de confirmação pro cliente (pedido #${order.id}):`, err);
      Sentry.captureException(err, { extra: { preferenceId, orderId: order.id, email: 'confirmacao_cliente' } });
    }
    // WhatsApp é um extra sobre o e-mail (que já confirma o pedido de
    // verdade) — se não estiver conectado ou o envio falhar, só loga e segue,
    // nunca impede o pedido de ser aprovado.
    try {
      if (automacoesWhatsAppPausadas()) {
        console.log(`[WhatsApp] Automações pausadas, pulando confirmação de compra do pedido #${order.id}.`);
      } else {
        const telefoneOrder = telefoneParaE164(order.customer_phone);
        // 08/12/2026: confirmação também é mensagem iniciada pela loja -- só
        // pra pedido do site (aviso de consentimento), cliente que autorizou
        // na conversa ou que escreveu pra gente nas últimas 24h.
        const podeConfirmar = telefoneOrder && !(await estaDescadastradoWhatsApp(telefoneOrder)) && (
          order.canal_venda === 'site'
          || (await pool.query(`SELECT 1 FROM whatsapp_consentimento_pedido WHERE telefone = $1`, [String(order.customer_phone || '').replace(/\D/g, '').slice(-11)])).rows.length > 0
          || await clienteDentroDaJanela24h(telefoneOrder)
        );
        if (telefoneOrder && !podeConfirmar) {
          console.log(`[WhatsApp] Confirmação do pedido #${order.id} não enviada — canal ${order.canal_venda || '?'} sem autorização de WhatsApp.`);
        }
        if (podeConfirmar) {
          const primeiroNomeOrder = order.customer_name ? String(order.customer_name).trim() : '';
          await enviarTemplateWhatsApp(telefoneOrder, WHATSAPP_TEMPLATES.confirmacao_compra, { nome_cliente: primeiroNomeOrder, numero_pedido: order.id });
        }
      }
    } catch (err) {
      console.error(`Falha ao enviar WhatsApp de confirmação (pedido #${order.id}):`, err.message);
    }
  }
  return order;
}

// Notificação de pagamento aprovado da InfinitePay. O payload não é assinado
// (a criação do link também não usa token, só o handle público), então nunca
// confiamos nele sozinho — sempre confirmamos com uma chamada nossa pra
// /payment_check antes de aprovar o pedido, e conferimos se o valor pago bate
// com o total salvo (mesmo cuidado que já temos em /api/create-preference).
// 11/12/2026, combinado com o dono: todo pedido PAGO do site (e da IA do
// WhatsApp) vira venda do cliente "Site" no sistema de vendas, sozinho —
// substitui a caixinha manual "já dei entrada". Contrato no sistema de
// vendas: docs/integracao-site-pedidos.md (POST /api/site/pedidos).
// - Só pedidos criados a partir de INTEGRACAO_SISTEMA_VENDAS_DESDE e que
//   ainda não tinham entrada manual (entrada_sistema), pra nunca lançar em
//   dobro o que o dono já lançou à mão.
// - Pedido de vendedor fica de fora (o vendedor lança do jeito dele).
// - valor_liquido = total pago menos o frete cobrado do cliente (desconto
//   já está dentro do total). Brinde vai com preço 0.
// - Reenviar é seguro: o sistema não cria venda repetida pro mesmo
//   pedido_id. Erro de rede/5xx tenta de novo (fila a cada 10 min, até 10
//   vezes); erro 400 (dado inválido) para e avisa no Sentry.
// - Sem a variável SITE_TOKEN no Railway, não faz nada.
// Movido de 11/12 00:00 pra 10/12 18:15 a pedido do dono, pra cobrir o
// primeiro pedido de teste (Lucineia, 10/12 18:17) -- ver
// cafesograos_integracao_site_pedidos.md.
const INTEGRACAO_SISTEMA_VENDAS_DESDE = '2026-12-10 18:15:00-03';
const SISTEMA_VENDAS_URL = process.env.SISTEMA_VENDAS_URL || 'https://sistema.cafesograos.com.br';

async function enviarPedidoAoSistemaVendas(order) {
  const token = process.env.SITE_TOKEN;
  if (!token || !pool || !order) return;
  if (order.status !== 'approved' || order.entrada_sistema || order.sistema_vendas_enviado_em) return;
  if (!['site', 'whatsapp_ia'].includes(order.canal_venda)) return;
  if (new Date(order.created_at) < new Date(INTEGRACAO_SISTEMA_VENDAS_DESDE)) return;

  const valorLiquido = Math.round((Number(order.total) - Number(order.shipping_cost || 0)) * 100) / 100;
  const itens = (Array.isArray(order.items) ? order.items : [])
    .filter((i) => Number(i.quantity) > 0)
    .map((i) => ({ nome: String(i.title || i.id || 'Produto'), quantidade: Number(i.quantity), preco_unitario: Number(i.unit_price) || 0 }));
  const registrar = (status, sucesso) => pool.query(
    `UPDATE orders SET sistema_vendas_status = $1, sistema_vendas_tentativas = COALESCE(sistema_vendas_tentativas, 0) + 1
       ${sucesso ? ', sistema_vendas_enviado_em = now(), entrada_sistema = true' : ''}
     WHERE id = $2`,
    [String(status).slice(0, 300), order.id]
  );
  if (!(valorLiquido > 0) || itens.length === 0) {
    await pool.query(`UPDATE orders SET sistema_vendas_status = $1, sistema_vendas_tentativas = 99 WHERE id = $2`,
      ['erro: pedido sem valor ou sem itens, não enviado', order.id]);
    return;
  }
  const corpo = {
    pedido_id: String(order.id),
    nome: String(order.customer_name || 'Cliente do site').trim(),
    valor_liquido: valorLiquido,
    itens,
    // Dia da compra de verdade (order.created_at), nunca o momento do envio
    // -- reenvio pela fila de retry pode cair depois da meia-noite pra um
    // pedido aprovado tarde da noite, e "hoje" registraria a venda no dia
    // errado no sistema de vendas.
    data: new Date(order.created_at).toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' })
  };
  try {
    const res = await fetch(`${SISTEMA_VENDAS_URL}/api/site/pedidos`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(corpo),
      signal: AbortSignal.timeout(20000)
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 201 || res.status === 200) {
      const status = data.repetido ? 'repetido (já estava no sistema)' : (data.status || 'ok');
      await registrar(status, true);
      console.log(`Pedido #${order.id} enviado ao sistema de vendas: ${status}.`);
    } else if (res.status === 400) {
      await pool.query(`UPDATE orders SET sistema_vendas_status = $1, sistema_vendas_tentativas = 99 WHERE id = $2`,
        [`erro: ${String(data.erro || 'dado inválido').slice(0, 250)}`, order.id]);
      const msg = `[sistema-vendas] Pedido #${order.id} recusado (400): ${data.erro || ''}`;
      console.error(msg);
      Sentry.captureMessage(msg, { level: 'warning', extra: { corpo } });
    } else {
      await registrar(`falhou (HTTP ${res.status}), vai tentar de novo`, false);
      console.error(`[sistema-vendas] Pedido #${order.id}: HTTP ${res.status}`, data);
    }
  } catch (err) {
    await registrar(`falhou (${err.message}), vai tentar de novo`, false).catch(() => {});
    console.error(`[sistema-vendas] Pedido #${order.id}: ${err.message}`);
  }
}

async function processarFilaSistemaVendas() {
  if (!process.env.SITE_TOKEN || !pool) return;
  try {
    const { rows } = await pool.query(
      `SELECT * FROM orders
       WHERE status = 'approved' AND canal_venda IN ('site', 'whatsapp_ia')
         AND created_at >= $1 AND COALESCE(entrada_sistema, false) = false
         AND sistema_vendas_enviado_em IS NULL AND COALESCE(sistema_vendas_tentativas, 0) < 10
       ORDER BY id ASC LIMIT 5`,
      [INTEGRACAO_SISTEMA_VENDAS_DESDE]
    );
    for (const order of rows) await enviarPedidoAoSistemaVendas(order);
  } catch (err) {
    console.error('Erro na fila do sistema de vendas:', err);
  }
}

// API de Conversões da Meta (Tarefa 2, docs/instrucoes-site-checkout-e-capi.md).
// Mesmo pixel já usado no navegador (fbq('init', ...) em todas as páginas).
const META_PIXEL_ID = '1812177366630929';
const META_GRAPH_VERSION = 'v21.0';

function hashSha256(valor) {
  return crypto.createHash('sha256').update(valor).digest('hex');
}
// Tira acento ("joão" -> "joao") -- mesma ideia de normalizarBusca (js/main.js
// no front), só que aqui pra bater com a normalização que a Meta espera em
// em/fn/ln/ct/st antes do hash (minúsculo, sem espaço, sem acento).
function semAcento(valor) {
  return String(valor || '').normalize('NFD').replace(/[̀-ͯ]/g, '');
}

// Monta o user_data no formato que a API de Conversões espera: em, ph, fn,
// ln, ct, st, zp e country sempre normalizados e com hash SHA-256 (nunca em
// texto puro); fbp, fbc, client_ip_address e client_user_agent vão sem hash
// (não são dado pessoal por si só, e a Meta usa pra casar com o evento do
// pixel). CPF nunca entra aqui -- não faz parte do que a Meta pede.
function montarUserDataMeta(order) {
  const email = String(order.customer_email || '').trim().toLowerCase();
  const telefoneE164 = telefoneParaE164(order.customer_phone);
  const telefoneDigitos = telefoneE164 ? telefoneE164.slice(1) : null; // tira o "+", só dígitos com DDI
  const nomeLimpo = semAcento(String(order.customer_name || '')).trim().toLowerCase().replace(/[^a-z\s]/g, '').replace(/\s+/g, ' ').trim();
  const partesNome = nomeLimpo ? nomeLimpo.split(' ') : [];
  const primeiroNome = partesNome[0] || '';
  const ultimoNome = partesNome.slice(1).join('') || '';
  const cidade = semAcento(String(order.city || '')).toLowerCase().replace(/[^a-z]/g, '');
  const estado = semAcento(String(order.state || '')).toLowerCase().replace(/[^a-z]/g, '');
  const cep = String(order.cep || '').replace(/\D/g, '');

  const userData = { country: [hashSha256('br')] };
  if (email) userData.em = [hashSha256(email)];
  if (telefoneDigitos) userData.ph = [hashSha256(telefoneDigitos)];
  if (primeiroNome) userData.fn = [hashSha256(primeiroNome)];
  if (ultimoNome) userData.ln = [hashSha256(ultimoNome)];
  if (cidade) userData.ct = [hashSha256(cidade)];
  if (estado) userData.st = [hashSha256(estado)];
  if (cep) userData.zp = [hashSha256(cep)];
  if (order.fbp) userData.fbp = order.fbp;
  if (order.fbc) userData.fbc = order.fbc;
  if (order.customer_ip) userData.client_ip_address = order.customer_ip;
  if (order.customer_user_agent) userData.client_user_agent = order.customer_user_agent;
  return userData;
}

// Manda o Purchase pra Meta pelo servidor, além do pixel no navegador
// (sucesso.html) -- cobre quem fecha a aba antes de sucesso.html carregar,
// iPhone com bloqueio de rastreio, ou bloqueador de anúncio. event_id IGUAL
// ao eventID que o pixel manda (String(order.id)) -- é assim que a Meta
// reconhece que os dois avisos são da MESMA compra e não conta em dobro.
// Chamado de atualizarStatusPedido pra todo pedido aprovado, mas só manda de
// verdade pedido do site (ver canal_venda logo abaixo).
async function enviarPurchaseParaMeta(order) {
  if (!process.env.META_CAPI_TOKEN) {
    console.log(`[meta-capi] META_CAPI_TOKEN não configurado, pulando envio do pedido #${order.id}.`);
    return;
  }
  // Só pedido do SITE -- vendedor ('vendedor') e IA do WhatsApp
  // ('whatsapp_ia') não vêm de navegador, não têm fbp/fbc/UTM de verdade
  // nenhum, e contar essas vendas como conversão do site distorceria o
  // resultado dos anúncios (pareceria que o anúncio vendeu o que na
  // verdade um vendedor ou o WhatsApp fechou por fora).
  if (order.canal_venda !== 'site') return;
  const items = Array.isArray(order.items) ? order.items : [];
  const corpo = {
    data: [{
      event_name: 'Purchase',
      event_time: Math.floor(Date.now() / 1000),
      event_id: String(order.id),
      action_source: 'website',
      event_source_url: `${SITE_URL}/sucesso.html`,
      user_data: montarUserDataMeta(order),
      custom_data: {
        currency: 'BRL',
        value: Number(order.total),
        content_ids: items.map((i) => i.id).filter(Boolean),
        content_type: 'product',
        num_items: items.reduce((soma, i) => soma + (Number(i.quantity) || 0), 0)
      }
    }]
  };
  // Só enquanto testa (ver instruções) -- variável deve ser apagada depois.
  if (process.env.META_CAPI_TEST_CODE) corpo.test_event_code = process.env.META_CAPI_TEST_CODE;

  // Limite curto de propósito -- isso roda no meio de atualizarStatusPedido,
  // antes do e-mail e do aviso pro sistema de vendas; se a Meta demorar pra
  // responder, não pode atrasar essas outras duas coisas (o .catch de quem
  // chama cobre tanto timeout quanto qualquer outro erro).
  const res = await fetch(`https://graph.facebook.com/${META_GRAPH_VERSION}/${META_PIXEL_ID}/events?access_token=${process.env.META_CAPI_TOKEN}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(corpo),
    signal: AbortSignal.timeout(5000)
  });
  if (!res.ok) {
    const textoErro = await res.text().catch(() => '');
    throw new Error(`Meta CAPI respondeu ${res.status}: ${textoErro}`);
  }
}

// Tenta aprovar o pedido a partir de uma resposta de payment_check já obtida
// — extraído do handler do webhook pra ser chamado tanto na checagem inicial
// quanto numa reconfirmação atrasada (ver /webhook-infinitepay abaixo), sem
// duplicar a lógica de comparação de valor/aprovação nos dois lugares.
// Devolve true se aprovou (ou se o valor não bateu — nesse caso já loga e
// alerta sozinho), false se o pagamento não está confirmado como pago.
async function tentarAprovarPedidoComStatus(orderNsu, transactionNsu, status) {
  if (!(status.success && status.paid)) return false;
  const { rows } = await pool.query('SELECT total FROM orders WHERE preference_id = $1', [orderNsu]);
  const pedido = rows[0];
  if (pedido && valorPagoBateComTotal(status, pedido.total)) {
    await atualizarStatusPedido(orderNsu, 'approved', transactionNsu);
  } else if (pedido) {
    const msg = `[webhook-infinitepay] Valor cobrado (R$ ${Number(status.amount) / 100}) não bate com o total do pedido ${orderNsu} (R$ ${pedido.total}) — não aprovado automaticamente.`;
    console.error(msg);
    Sentry.captureMessage(msg, { level: 'warning', extra: { orderNsu, transactionNsu, cobrado: status.amount, total: pedido.total } });
  } else {
    // payment_check confirmou pago, mas esse order_nsu não existe em orders
    // nenhuma -- nunca deveria acontecer (webhook de verdade só chega pra
    // link que a gente mesmo criou), então vale alerta em vez de passar
    // batido: tanto pode ser um pagamento de verdade que a gente nunca vai
    // conseguir vincular a nenhum pedido, quanto notificação de outro
    // ambiente/integração testando essa mesma URL.
    const msg = `[webhook-infinitepay] payment_check confirmou pagamento pro order_nsu ${orderNsu}, mas não existe pedido nenhum com esse preference_id.`;
    console.error(msg);
    Sentry.captureMessage(msg, { level: 'error', extra: { orderNsu, transactionNsu } });
  }
  return true;
}

// Prazo que reconciliarPedidosPendentes desiste de tentar confirmar
// pagamento de um pending (dias) -- precisa ser o MESMO número usado por
// liberarCupomDePendentesAbandonados mais abaixo (ver comentário lá): um
// desistir antes do outro reabre a corrida que os dois juntos evitam.
// Compartilhado aqui (não repetido como literal 2x) pra nunca dessincronizar.
const PRAZO_DESISTENCIA_PENDING_DIAS = 7;

// Prazo bem mais curto pra 'rejected' (horas, não dias) -- diferente de um
// 'pending' abandonado (que pode genuinamente nunca ter sido tentado), um
// 'rejected' já passou pelas 2 checagens do webhook (ver
// /webhook-infinitepay): a dúvida real aqui é só dar tempo de
// reconciliarPedidosPendentes (a cada 15 min) corrigir uma recusa por
// engano, não ficar esperando dias. Usado em DOIS lugares que precisam
// desistir JUNTOS, nunca um antes do outro (mesmo raciocínio do
// PRAZO_DESISTENCIA_PENDING_DIAS acima pro par pending): até esse prazo,
// reconciliarPedidosPendentes continua tentando reaprovar um 'rejected';
// só depois desse mesmo prazo é que liberarCupomDePendentesAbandonados
// libera o cupom dele. Se o cupom fosse liberado ANTES da reconciliação
// desistir, uma correção tardia (pedido rejected por engano que na verdade
// foi pago) podia achar o cupom já reaproveitado por outro pedido e travar
// na violação do índice único, ou perder a comissão em silêncio. Contado a
// partir de orders.rejected_at (quando esse pedido específico virou
// 'rejected'), nunca de created_at -- um pedido que ficou pending por dias
// e só recusou agora não pode contar como "velho" só porque created_at já é
// antigo.
const PRAZO_LIBERAR_CUPOM_REJECTED_HORAS = 1;

// Rede de segurança pro caso do webhook acima nunca chegar até nós (soluço de
// rede, InfinitePay fora do ar no momento do aviso, etc.) — sem isso, um
// pedido pago de verdade ficava "pending" pra sempre e ninguém via, só quem
// checasse o painel da InfinitePay na mão. Reconsulta pedidos pending com
// mais de 30 min. ATENÇÃO (varredura 31/12/2026): um 'pending' que NUNCA
// recebeu nenhum webhook (o caso que essa rede de segurança existe pra
// cobrir) também nunca teve chance de ter um payment_slug salvo -- nesse
// caso a consulta ainda sai sem slug, e consultarStatusPagamento
// (infinitepay.js) é documentada como exigindo transaction_nsu E slug pra
// confirmar de verdade. Testado ao vivo (31/12/2026) em pedidos já pagos
// (103 e 114, consultados do mesmo jeito que aqui): voltou "success: false"
// mesmo estando pagos -- ou seja, SEM slug essa rede de segurança pode não
// confirmar um pagamento de verdade. Usa o slug quando o pedido já tiver um
// salvo (ver payment_slug abaixo e /webhook-infinitepay), mas isso só ajuda
// quem já teve pelo menos uma tentativa de webhook antes (ex: 'rejected', ou
// um 'pending' cujo webhook chegou mas falhou antes de salvar o status).
// Limitado a PRAZO_DESISTENCIA_PENDING_DIAS pra não ficar pra sempre
// re-checando carrinho abandonado antigo.
async function reconciliarPedidosPendentes() {
  if (!pool) return;
  let rows;
  try {
    ({ rows } = await pool.query(
      // 'rejected' entra na mesma rede de segurança que 'pending' sempre
      // teve aqui: o webhook marca 'rejected' depois de só 2 checagens
      // (inicial + reconfirmação de 3s, ver /webhook-infinitepay) -- se as
      // duas pegarem a InfinitePay num instante de propagação atrasada
      // (ex. "paid" de verdade que ainda não refletiu no payment_check),
      // sem isso esse pedido pago ficaria preso em 'rejected' pra sempre,
      // já que nenhuma outra rotina reconsulta pedido que não seja
      // 'pending'. Janela de 'rejected' (a partir de rejected_at, não
      // created_at) tem que ser a MESMA PRAZO_LIBERAR_CUPOM_REJECTED_HORAS
      // que liberarCupomDePendentesAbandonados usa pra soltar o cupom desse
      // pedido -- as duas precisam desistir junto: se essa reconciliação
      // continuasse tentando depois que o cupom já foi solto (ex. os 7 dias
      // de 'pending'), uma correção tardia aprovaria um pedido cujo cupom já
      // tinha sido reaproveitado por outro, travando a aprovação de vez
      // (violação do índice único) ou perdendo a comissão em silêncio --
      // exatamente o problema que as duas janelas juntas existem pra evitar.
      `SELECT preference_id, total, status, payment_id, payment_slug FROM orders
       WHERE (status = 'pending' AND created_at < now() - interval '30 minutes' AND created_at > now() - interval '${PRAZO_DESISTENCIA_PENDING_DIAS} days')
          OR (status = 'rejected' AND rejected_at > now() - interval '${PRAZO_LIBERAR_CUPOM_REJECTED_HORAS} hours')`
    ));
  } catch (err) {
    console.error('[reconciliação] Erro ao buscar pedidos pending/rejected:', err.message);
    Sentry.captureException(err, { extra: { origem: 'reconciliacao-pendentes-query' } });
    return;
  }
  if (rows.length === 0) return;

  let aprovados = 0;
  // Conta falhas em vez de mandar um Sentry.captureException por pedido —
  // se a InfinitePay cair (chave inválida, API fora do ar), consultarStatusPagamento
  // agora lança erro pra CADA pedido pending da rodada (antes, a falha
  // passava silenciosa — o bug que motivou essa checagem), e sem esse
  // agrupamento isso viraria uma dezena de alertas idênticos floodando o
  // Sentry a cada 15 min em vez de 1 só avisando a causa raiz.
  let falhasNaConsulta = 0;
  // Agrupado por mensagem de erro (não só "o último"), porque uma rodada pode
  // ter mais de uma causa raiz diferente (ex: chave inválida numa consulta e
  // timeout noutra) — reportar só a última mascararia as outras.
  const falhasPorMensagem = new Map();
  for (const pedido of rows) {
    try {
      // pedido.payment_id guarda o transaction_nsu da última tentativa (só
      // pra 'rejected' -- 'pending' nunca teve nenhuma tentativa de verdade
      // ainda, payment_id fica null, e omitir é o mesmo de sempre pra esse
      // caso). pedido.payment_slug é o invoice_slug salvo no primeiro
      // webhook que chegou pra esse pedido (ver /webhook-infinitepay) -- só
      // existe se algum webhook já chegou alguma vez; 'pending' sem nenhuma
      // tentativa ainda fica sem (mesmo caso do payment_id acima). Passar os
      // dois junto quando existem deixa a consulta mais precisa que só
      // order_nsu, que a própria documentação de consultarStatusPagamento
      // (infinitepay.js) diz exigir transaction_nsu E slug pra confirmar de
      // verdade -- sem isso, essa reconciliação podia voltar "não pago" pra
      // um pedido que na real já tinha sido aprovado (varredura 31/12/2026,
      // reproduzido nos pedidos 103 e 114, que já estavam pagos).
      const status = await consultarStatusPagamento({ orderNsu: pedido.preference_id, transactionNsu: pedido.payment_id || undefined, slug: pedido.payment_slug || undefined });
      if (!status.success || !status.paid) continue;

      // Mesma régua do webhook (valorPagoBateComTotal, acima): compara com
      // "amount" (o que pedimos pra cobrar), não "paid_amount" (o que o
      // cliente pagou de fato, que vem maior em parcelamento com taxa
      // repassada) -- extraída pros dois lugares nunca divergirem.
      const amountReais = Number(status.amount) / 100;
      if (valorPagoBateComTotal(status, pedido.total)) {
        await atualizarStatusPedido(pedido.preference_id, 'approved', 'reconciliacao-automatica');
        aprovados++;
        const msg = `[reconciliação] Pedido ${pedido.preference_id} estava "${pedido.status}" mas já tinha sido pago de verdade (webhook provavelmente falhou, ou tinha sido marcado recusado por engano) — aprovado automaticamente.`;
        console.log(msg);
        Sentry.captureMessage(msg, { level: 'warning' });
      } else {
        const msg = `[reconciliação] Pedido ${pedido.preference_id} está pago (R$ ${amountReais.toFixed(2)}) mas o valor não bate com o total salvo (R$ ${pedido.total}) — não aprovado automaticamente, precisa checar na mão.`;
        console.error(msg);
        Sentry.captureMessage(msg, { level: 'error' });
      }
    } catch (err) {
      console.error(`[reconciliação] Erro ao checar pedido ${pedido.preference_id}:`, err.message);
      falhasNaConsulta++;
      // Agrupa só pelo texto antes do corpo da resposta (que é só JSON
      // variável por pedido — order_nsu, etc.) pra não cair de volta na
      // mesma falha de agrupamento que motivou esse comentário.
      const chaveAgrupamento = String(err?.message ?? err).replace(/:\s*[{[].*$/s, '');
      const existente = falhasPorMensagem.get(chaveAgrupamento);
      if (existente) {
        existente.ocorrencias++;
      } else {
        falhasPorMensagem.set(chaveAgrupamento, { err, ocorrencias: 1, primeiroPedido: pedido.preference_id });
      }
    }
  }
  if (falhasNaConsulta > 0) {
    for (const { err, ocorrencias, primeiroPedido } of falhasPorMensagem.values()) {
      Sentry.captureException(err, {
        extra: { origem: 'reconciliacao-pendentes-item', ocorrenciasDessaFalha: ocorrencias, falhas: falhasNaConsulta, totalPedidos: rows.length, primeiroPedido }
      });
    }
  }
  console.log(`[reconciliação] Rodou: ${rows.length} pedido(s) pending/rejected checado(s), ${aprovados} aprovado(s) automaticamente${falhasNaConsulta > 0 ? `, ${falhasNaConsulta} falha(s) ao consultar` : ''}.`);
}

// Pedido "pending" nunca é limpo do banco (nem reconciliarPedidosPendentes
// acima faz isso — só aprova quem pagou de verdade, nunca cancela quem não
// pagou, de propósito: um "não pago" agora pode muito bem virar pago daqui
// a pouco, ex. Pix ainda confirmando). Isso é inofensivo pro pedido em si,
// mas trava pra sempre a RESERVA do cupom usado nele: o índice único
// idx_orders_discount_reservado_v2/idx_orders_influencer_coupon_cpf_v2 (db.js)
// e a consulta equivalente em /api/create-preference olham
// "status IN ('pending','approved','rejected')" — um carrinho abandonado
// (ou uma tentativa marcada 'rejected' pelo webhook, ver /webhook-infinitepay)
// com cupom aplicado nunca sai dessa lista sozinho. Resultado real sem essa
// função: o cupom automático de 5% de um cliente recorrente "some" sem
// aviso numa compra seguinte (o sistema simplesmente não encontra mais
// cupom disponível pra aplicar, e cobra cheio), e um cupom de influenciador
// aplicado por engano/desistência trava aquele CPF nesse cupom pra sempre,
// com a mensagem (falsa) "já usado".
//
// Em vez de cancelar/alterar mais o PEDIDO (outras rotinas dependem dele
// continuar 'pending' por dias — ex. processarFilaCobrancaPagamentoPendente
// manda WhatsApp de ajuda em +24h/+2d/+5d pra quem ainda está "pending"),
// só libera a RESERVA do cupom — o pedido continua com o mesmo status de
// antes, só os 2 campos de cupom é que somem dele. UPDATE condicional (AND
// status IN ('pending','rejected')) torna a corrida com uma aprovação
// chegando bem nessa hora inofensiva: se o pedido acabou de virar 'approved'
// um instante antes, a condição não bate nenhuma linha.
//
// Prazo de 7 dias -- tem que ser o MESMO prazo que reconciliarPedidosPendentes
// usa pra desistir de checar um pending/rejected (created_at > now() -
// interval '7 days' na SELECT dela, lá em cima). Um prazo mais curto
// arriscava limpar o cupom de um pedido que ainda ia ser confirmado como
// pago DEPOIS (reconciliarPedidosPendentes roda a cada 15 min e segue
// tentando até completar 7 dias) -- aí a aprovação chegava com discount_id/
// influencer_coupon_id já NULL, o cupom de boas-vindas nunca era marcado
// "usado" (podendo ser resgatado de novo por engano) e a venda de um
// influenciador sumia da comissão sem erro nenhum. Esse é exatamente o
// cenário que fazia um pedido 'rejected' por engano (pagamento que só
// demorou mais pra confirmar) ficar travado pra sempre se o cupom fosse
// liberado na hora em vez de esperar esses 7 dias. Só depois que
// reconciliarPedidosPendentes já desistiu de vez (mesmo prazo) é seguro
// dizer que esse pedido nunca mais vai ser aprovado por esse caminho —
// ainda assim nada IMPEDE uma aprovação ainda mais tardia (o webhook da
// InfinitePay não tem checagem de idade nenhuma); pra esse resíduo
// (extremamente raro: pagamento nenhum do catálogo demora dias pra
// confirmar) marca cupom_liberado_por_abandono = true, e
// atualizarStatusPedido avisa alto (Sentry) se isso um dia acontecer de
// verdade, em vez de perder a comissão/uso do cupom em silêncio.
// influencer_coupon_CODE (texto, não é o que trava o índice único) nunca é
// limpo — só o _ID — pra continuar aparecendo no painel qual cupom tinha
// sido usado nesse pedido, mesmo depois da reserva liberada.
async function liberarCupomDePendentesAbandonados() {
  if (!pool) return;
  // allSettled (não Promise.all) -- as duas queries são independentes
  // (colunas disjuntas), então uma falhar não pode esconder o sucesso já
  // comitado da outra atrás de um catch genérico.
  // 'rejected' entra na mesma varredura que 'pending' (02/12/2026) -- um
  // pedido marcado 'rejected' pelo webhook também reserva o cupom até aqui
  // (ver idx_orders_discount_reservado_v2/idx_orders_influencer_coupon_cpf_v2 em
  // db.js), pelo mesmo motivo: dar tempo de reconciliarPedidosPendentes
  // corrigir um 'rejected' por engano (pagamento que só demorou mais pra
  // confirmar) antes de soltar o cupom pra outro pedido pegar. Prazo bem
  // mais curto que 'pending' (PRAZO_LIBERAR_CUPOM_REJECTED_HORAS, contado de
  // rejected_at) -- um cartão genuinamente recusado precisa poder tentar de
  // novo com o MESMO cupom rápido, não esperar os 7 dias do 'pending'
  // abandonado (que é um problema diferente: aquele pode nunca ter sido
  // nem tentado de verdade).
  const [resultado5pct, resultadoInfluencer] = await Promise.allSettled([
    pool.query(
      `UPDATE orders SET discount_id = NULL, cupom_liberado_por_abandono = true
       WHERE discount_id IS NOT NULL AND (
         (status = 'pending' AND created_at < now() - interval '${PRAZO_DESISTENCIA_PENDING_DIAS} days')
         OR (status = 'rejected' AND rejected_at < now() - interval '${PRAZO_LIBERAR_CUPOM_REJECTED_HORAS} hours')
       )
       RETURNING id`
    ),
    pool.query(
      `UPDATE orders SET influencer_coupon_id = NULL, cupom_liberado_por_abandono = true
       WHERE influencer_coupon_id IS NOT NULL AND (
         (status = 'pending' AND created_at < now() - interval '${PRAZO_DESISTENCIA_PENDING_DIAS} days')
         OR (status = 'rejected' AND rejected_at < now() - interval '${PRAZO_LIBERAR_CUPOM_REJECTED_HORAS} hours')
       )
       RETURNING id`
    )
  ]);
  // Normaliza os dois resultados (sucesso -> contagem; falha -> 0 + log
  // próprio) ANTES de logar, pra sempre ter uma única mensagem no mesmo
  // formato ("X de boas-vindas, Y de influenciador"), nunca uma forma
  // diferente por causa de qual das duas queries deu certo.
  let liberados5pct = 0;
  let liberadosInfluencer = 0;
  for (const [nome, resultado, aoSucesso] of [
    ['boas-vindas', resultado5pct, (n) => { liberados5pct = n; }],
    ['influenciador', resultadoInfluencer, (n) => { liberadosInfluencer = n; }]
  ]) {
    if (resultado.status === 'fulfilled') {
      aoSucesso(resultado.value.rows.length);
    } else {
      console.error(`[cupom] Erro ao liberar cupom de ${nome} de pending abandonado:`, resultado.reason?.message);
      Sentry.captureException(resultado.reason, { extra: { origem: 'liberar-cupom-pendente-abandonado', tipo: nome } });
    }
  }
  if (liberados5pct > 0 || liberadosInfluencer > 0) {
    console.log(`[cupom] Liberou reserva de cupom de pedido(s) pending (há mais de ${PRAZO_DESISTENCIA_PENDING_DIAS} dias) ou rejected (há mais de ${PRAZO_LIBERAR_CUPOM_REJECTED_HORAS}h) abandonado(s): ${liberados5pct} de boas-vindas, ${liberadosInfluencer} de influenciador.`);
  }
}

// Trilha de auditoria das ações do admin (excluir pedido, editar rastreio,
// aprovar/rejeitar avaliação) — antes nada disso ficava registrado, então
// não dava pra saber depois quem mudou o quê.
function logAdminAcao(req, acao, detalhe) {
  console.log(`[admin] ${acao} — ${detalhe} — IP ${req.ip}`);
}

module.exports = {
  gerarCupomBrindeSemDuplicar,
  atualizarStatusPedido,
  INTEGRACAO_SISTEMA_VENDAS_DESDE,
  SISTEMA_VENDAS_URL,
  enviarPedidoAoSistemaVendas,
  processarFilaSistemaVendas,
  META_PIXEL_ID,
  META_GRAPH_VERSION,
  hashSha256,
  semAcento,
  montarUserDataMeta,
  enviarPurchaseParaMeta,
  tentarAprovarPedidoComStatus,
  PRAZO_DESISTENCIA_PENDING_DIAS,
  PRAZO_LIBERAR_CUPOM_REJECTED_HORAS,
  reconciliarPedidosPendentes,
  liberarCupomDePendentesAbandonados,
  logAdminAcao,
};
