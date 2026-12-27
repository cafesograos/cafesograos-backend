// Ferramentas que a IA do WhatsApp usa: frete, criar pedido, consultar pedido, clientes conhecidos, resumos do dia.
// (Parte do antigo server.js, dividido em 21/12/2026. O código foi só mudado
// de lugar, sem alteração.)

const crypto = require('crypto');
const { PRODUCTS } = require('./products');
const { calcularFrete, enderecoDoCep } = require('./shipping');
const { criarLinkPagamento } = require('./infinitepay');
const { pool } = require('./db');
const { BACKEND_URL, SITE_URL, blackFridayAtiva, copoBlackFridayParaSubtotal, freteGratisParaCep, limiteFreteGratisParaCep, reais, telefoneParaE164 } = require('./regras');
const { ehBsuid } = require('./telefone');
const { repassarEscolhasAosPedidos } = require('./whatsapp-envio');
const { RETIRADA_MARCADOR } = require('./html');
const { OWNER_WHATSAPP_NUMBER, TELEFONE_TESTE_IA } = require('./whatsapp-envio');

// Quantos Drip Coffee de brinde de boas-vindas esse telefone tem direito
// (0 se já comprou aprovado antes, 1 na primeira compra, 2 se também veio
// do cadastro antecipado no popup) — extraído daqui pra ser a ÚNICA fonte
// dessa regra entre a prévia de frete e a criação real do pedido (ver as
// duas funções logo abaixo): tinha duas cópias quase iguais, e a da prévia
// não checava o cadastro_popup, então um cliente elegível aos 2 Drip Coffee
// via um frete cotado mais leve do que o pedido real ia cobrar depois.
// Telefone vazio/ausente ainda conta como elegível a 1 (igual ao código
// original de criarPedidoViaAtendimento): nunca bate em "já comprou" nem em
// "tel>=10 dígitos", então cai no caso simples de primeira compra.
async function brindeQuantidadeViaAtendimento(telefone, whatsappId) {
  // Mesma pausa do brinde de boas-vindas no site (ver freeGift em
  // /api/create-preference) -- sem isso, quem comprasse pelo WhatsApp ou
  // pelo vendedor durante a Black continuava ganhando o Drip Coffee antigo
  // mesmo com essa promoção pausada no site, inconsistente entre os canais.
  if (blackFridayAtiva()) return 0;
  if (!pool) return 0;
  const telefoneOuVazio = String(telefone || '');
  const { rows: jaComprou } = await pool.query(
    `SELECT 1 FROM orders WHERE status = 'approved'
     AND (RIGHT(regexp_replace(customer_phone, '\\D', '', 'g'), 11) = RIGHT(regexp_replace($1, '\\D', '', 'g'), 11) OR whatsapp_id = $2) LIMIT 1`,
    [telefoneOuVazio, whatsappId || null]
  );
  if (jaComprou.length > 0) return 0;
  const telefoneDigits = telefoneOuVazio.replace(/\D/g, '');
  if (telefoneDigits.length < 10) return 1;
  // RIGHT(...,11) nos dois lados, igual ao resto do arquivo: o telefone que
  // chega aqui vem do WhatsApp (carrega o "55" na frente), mas leads.phone é
  // salvo como a pessoa digitou no popup do site (sem "55") — comparar sem
  // normalizar os dois pros mesmos 11 dígitos nunca batia, e o cliente que
  // se cadastrou no popup ficava preso em 1 Drip Coffee em vez de 2.
  const { rows: cadastroPopup } = await pool.query(
    `SELECT 1 FROM leads WHERE cadastro_popup = true AND RIGHT(regexp_replace(phone, '\\D', '', 'g'), 11) = RIGHT($1, 11) LIMIT 1`,
    [telefoneDigits]
  );
  return cadastroPopup.length > 0 ? 2 : 1;
}

// Resolve os itens que a IA mandou (produtoId + quantity) contra o catálogo
// real do servidor, descartando produto desconhecido — extraído pelo mesmo motivo das duas funções acima: a
// prévia de frete e a criação real do pedido precisam validar os itens do
// mesmo jeito, senão um item que a prévia aceita mas o pedido real rejeita
// (ou vice-versa) faz os dois discordarem sobre o que está sendo calculado.
// 24/12/2026, decisão do dono: escritório compra quantos pacotes quiser pela
// IA. Antes cortava em 10 sem avisar (quem pedia 20 recebia pedido de 10).
// Número absurdo vira erro, nunca corte calado.
const MAXIMO_POR_ITEM = 500;
function validarItensViaAtendimento(itens) {
  if ((itens || []).some((item) => parseInt(item.quantity) > MAXIMO_POR_ITEM)) {
    throw new Error(`Mais de ${MAXIMO_POR_ITEM} unidades do mesmo item: confirme a quantidade com o cliente. Se for isso mesmo, chame escalar_atendimento.`);
  }
  return (itens || [])
    .map((item) => ({
      produto: PRODUCTS.find((p) => p.id === item.produtoId),
      quantity: Math.max(0, parseInt(item.quantity) || 0)
    }))
    .filter(({ produto, quantity }) => produto && quantity > 0);
}

// Peso total (considerando o brinde) e subtotal de catálogo pra um conjunto
// de itens já validados — extraído pelo mesmo motivo de brindeQuantidadeViaAtendimento
// acima: a prévia de frete e a criação real do pedido precisam concordar
// nesse número, senão o frete cotado na conversa diverge do cobrado depois.
function pesoESubtotalViaAtendimento(itensValidados, brindeQuantidade) {
  const subtotalCatalogo = itensValidados.reduce((sum, { produto, quantity }) => sum + produto.preco * quantity, 0);
  let pesoTotalKg = itensValidados.reduce((sum, { produto, quantity }) => sum + ((produto.pesoGramas || 300) * quantity) / 1000, 0);
  const brindeProduto = brindeQuantidade > 0 ? PRODUCTS.find((p) => p.id === 'drip-coffee-caixa-10') : null;
  if (brindeProduto) pesoTotalKg += ((brindeProduto.pesoGramas || 400) * brindeQuantidade) / 1000;
  return { pesoTotalKg, subtotalCatalogo, brindeProduto };
}

// Rate limit em memória pra calcular_frete via WhatsApp — a ferramenta
// chama a API real da Melhor Envio a cada chamada, mas (diferente do
// endpoint público "/api/calcular-frete") não passa pelo freteLimiter
// (middleware HTTP por IP, que não existe aqui dentro de uma tool call da
// IA) — sem isso, qualquer conversa poderia pedir frete pra dezenas de CEPs
// seguidos sem nenhum freio. Mesmo limite generoso do site: 60 por 15 min,
// mas por telefone em vez de IP. Limpa entradas velhas periodicamente —
// sem isso, cada telefone novo que já perguntou o frete uma vez fica pra
// sempre no Map, crescendo sem limite ao longo de meses de uso.
const chamadasFreteWhatsApp = new Map(); // telefone -> timestamps (ms)
const JANELA_FRETE_WHATSAPP_MS = 15 * 60 * 1000;
function freteWhatsAppDentroDoLimite(telefone) {
  // O número de teste (/admin/whatsapp/testar-ia) não é tráfego de cliente
  // real — é o dono treinando/validando a IA, às vezes em várias rodadas
  // seguidas de propósito. Sem essa isenção, uma sessão de teste intensa
  // esbarraria num throttle pensado pra abuso vindo de fora.
  if (telefone === TELEFONE_TESTE_IA) return true;
  const agora = Date.now();
  const chamadas = (chamadasFreteWhatsApp.get(telefone) || []).filter((t) => agora - t < JANELA_FRETE_WHATSAPP_MS);
  if (chamadas.length >= 60) return false;
  chamadas.push(agora);
  chamadasFreteWhatsApp.set(telefone, chamadas);
  return true;
}
setInterval(() => {
  const agora = Date.now();
  for (const [telefone, chamadas] of chamadasFreteWhatsApp) {
    const restantes = chamadas.filter((t) => agora - t < JANELA_FRETE_WHATSAPP_MS);
    if (restantes.length === 0) chamadasFreteWhatsApp.delete(telefone);
    else chamadasFreteWhatsApp.set(telefone, restantes);
  }
}, 30 * 60 * 1000).unref();

// Prévia de frete pra IA do WhatsApp: só CEP + itens que o cliente está
// considerando, sem nome/CPF/endereço completo e sem criar nada — o mesmo
// cálculo que o site já expõe em "/api/calcular-frete" nas páginas de
// produto, só que aqui a IA pode usar no meio da conversa, antes de pedir
// os dados completos pro fechamento (ver ferramenta calcular_frete e a
// regra FRETE no prompt). Inclui o peso do brinde de boas-vindas e, durante
// a Black, do copo de brinde — pra essa prévia bater com o valor que o
// pedido real vai ter se ele fechar depois.
const CEP_NAO_ENCONTRADO = 'CEP não encontrado. Peça pro cliente conferir o CEP e não chame o Alberto por isso.';
const semAcento = (t) => String(t || '').normalize('NFD').replace(/[^a-zA-Z]/g, '').toLowerCase();

// Confere o CEP com a cidade informada antes de criar o pedido: sem isso saía
// pedido com CEP de uma cidade e endereço de outra (teste de 24/12/2026).
// `local` null = não deu pra consultar o CEP, segue sem conferir.
function conferirCepComCidade(local, cidade, estado) {
  if (!local) return;
  if (!local.encontrado) throw new Error(CEP_NAO_ENCONTRADO);
  if (semAcento(local.cidade) !== semAcento(cidade) || semAcento(local.estado) !== semAcento(estado)) {
    throw new Error(`Pedido NÃO criado: esse CEP é de ${local.cidade}/${local.estado}, mas o endereço informado é de ${cidade}/${estado}. Se for só outro jeito de escrever a mesma cidade, use "${local.cidade}" e "${local.estado}". Se não, pergunte ao cliente qual está certo, o CEP ou a cidade, e calcule o frete de novo se o CEP mudar.`);
  }
}

// Faixa de frete grátis distante só desanima quem quer um pacote (26/12/2026):
// a IA só recebe o número quando falta até 1,5x o valor do frete.
function faixaGratisPerto(limite, subtotal, frete) {
  return limite - subtotal <= frete * 1.5 ? { gratisAPartirDe: limite } : {};
}

// Não casa com pedido nenhum. Texto vazio casaria com os pedidos sem telefone.
const SEM_TELEFONE = '00000000000';
async function calcularFretePreviewViaAtendimento({ cep, telefone, itens }) {
  // Falha explícita, igual criarPedidoViaAtendimento — sem isso,
  // brindeQuantidadeViaAtendimento sozinha trataria o pool ausente como "0
  // brinde" (retorno silencioso), e a prévia cotaria um frete mais leve do
  // que o pedido real cobraria quando o pool voltasse a funcionar.
  if (!pool) throw new Error('Banco de dados não configurado.');
  const itensValidados = validarItensViaAtendimento(itens);
  if (itensValidados.length === 0) throw new Error('Nenhum item válido informado.');
  if (!cep) throw new Error('CEP não informado.');
  // telefone sempre vem preenchido aqui (injetado pelo dispatch da IA e
  // pelo endpoint de teste, nunca chamado diretamente sem ele) — sem
  // fallback pro CEP, que juntaria clientes diferentes pedindo o mesmo CEP
  // popular num único balde de limite.
  if (!freteWhatsAppDentroDoLimite(telefone)) {
    throw new Error('Muitos cálculos de frete seguidos — espere um pouco antes de tentar de novo.');
  }

  const brindeQuantidade = await (ehBsuid(telefone) ? brindeQuantidadeViaAtendimento(SEM_TELEFONE, telefone) : brindeQuantidadeViaAtendimento(telefone));
  const { pesoTotalKg: pesoTotalKgSemCopo, subtotalCatalogo } = pesoESubtotalViaAtendimento(itensValidados, brindeQuantidade);
  // Mesma decisão do checkout do site e da criação real do pedido da IA
  // (copoBlackFridayParaSubtotal é compartilhada) — sem somar esse peso
  // aqui, a prévia cotava um frete mais leve do que o pedido real vai pesar
  // se o cliente fechar levando o copo de brinde.
  const { produto: copoBlackProduto, pesoExtraKg: pesoCopoBlackKg } = copoBlackFridayParaSubtotal(subtotalCatalogo);
  const pesoTotalKg = pesoTotalKgSemCopo + pesoCopoBlackKg;

  const local = await enderecoDoCep(cep);
  if (local && !local.encontrado) throw new Error(CEP_NAO_ENCONTRADO);
  const freteCalculado = await calcularFrete(cep, pesoTotalKg, subtotalCatalogo);
  const freteGratis = freteGratisParaCep(cep, subtotalCatalogo);

  // "origem" repassado pra IA de propósito: se o Melhor Envio cair e
  // calcularFrete cair no fallback de estimativa (ver shipping.js), o valor
  // NÃO veio de cotação real de transportadora nenhuma — a IA não pode falar
  // como se tivesse vindo (ver regra RECLAMAÇÃO DE FRETE no prompt).
  // "copo": reflete se o copo de brinde vai mesmo entrar no pedido (já
  // considera o produto existir no catálogo) — repassado pra IA poder
  // confirmar o benefício puxando do resultado da ferramenta em vez de só
  // recitar de memória o texto do prompt.
  return { valor: freteGratis ? 0 : freteCalculado.valor, gratis: freteGratis, ...faixaGratisPerto(limiteFreteGratisParaCep(cep), subtotalCatalogo, freteCalculado.valor), copo: !!copoBlackProduto, prazoDias: freteCalculado.prazoDias, origem: freteCalculado.origem,
    endereco_do_cep: local ? { rua: local.rua, bairro: local.bairro, cidade: local.cidade, estado: local.estado } : null };
}

// Cria um pedido de verdade (com link de pagamento InfinitePay) a partir da
// conversa da IA no WhatsApp — mesma ideia do "/vendedor/novo-pedido" (preço
// e peso sempre do catálogo do servidor, nunca do que a IA "disse"), mas com
// duas diferenças: aplica o brinde de boas-vindas automático (igual ao
// checkout do site) e entende a regra especial de frete grátis de Araraquara.
// Sem desconto por enquanto (decisão do dono, Araraquara/CRM ainda em teste).
async function criarPedidoViaAtendimento({ nome, telefone, cep, endereco, numero, complemento, bairro, cidade, estado, itens, araraquaraConfirmado, destinatario, telefone_contato: telefoneContato }) {
  if (!pool) throw new Error('Banco de dados não configurado.');
  // Cliente que não mostra o telefone: a transportadora precisa de um, então
  // vale o que ele informou. O BSUID liga o pedido a esta conversa.
  const whatsappId = ehBsuid(telefone) ? telefone : null;
  if (whatsappId) {
    telefone = telefoneParaE164(telefoneContato)?.slice(1);
    if (!telefone) throw new Error('Este cliente não mostra o telefone no WhatsApp. Peça um telefone com DDD para a entrega e chame de novo com telefone_contato.');
  }

  const itensValidados = validarItensViaAtendimento(itens);
  if (itensValidados.length === 0) throw new Error('Nenhum item válido informado.');

  if (!nome || !cep || !endereco || !numero || !bairro || !cidade || !estado) {
    throw new Error('Faltam dados obrigatórios do cliente ou do endereço.');
  }
  conferirCepComCidade(await enderecoDoCep(cep), cidade, estado);

  // Presente: o pedido fica no nome de quem compra (é o CPF dele que vai na
  // etiqueta) e quem recebe entra no complemento, que sai impresso nela.
  const quemRecebe = String(destinatario || '').trim().slice(0, 60);
  if (quemRecebe && semAcento(quemRecebe) !== semAcento(nome)) {
    complemento = [String(complemento || '').trim(), `A/C ${quemRecebe}`].filter(Boolean).join(' - ');
  }

  // Brinde de boas-vindas (ver brindeQuantidadeViaAtendimento acima — fonte
  // única dessa regra, compartilhada com a prévia de frete).
  const brindeQuantidade = await brindeQuantidadeViaAtendimento(telefone, whatsappId);

  const { subtotalCatalogo, brindeProduto, pesoTotalKg: pesoTotalKgInicial } = pesoESubtotalViaAtendimento(itensValidados, brindeQuantidade);
  let pesoTotalKg = pesoTotalKgInicial;

  const itensParaPedido = itensValidados.map(({ produto, quantity }) => ({
    id: produto.id,
    title: produto.nome, quantity, unit_price: produto.preco
  }));
  if (brindeProduto) {
    const sufixo = brindeQuantidade > 1 ? ' — Brinde de boas-vindas (cadastro antecipado)' : ' — Brinde de boas-vindas';
    itensParaPedido.push({ title: `${brindeProduto.nome}${sufixo}`, quantity: brindeQuantidade, unit_price: 0 });
  }

  // Copo de brinde da Black Friday — mesma decisão do checkout do site
  // (copoBlackFridayParaSubtotal é compartilhada entre os dois):
  // subtotalCatalogo aqui já é só os itens reais (sem brinde de
  // boas-vindas), igual ao site.
  const { produto: copoBlackProduto, pesoExtraKg: pesoCopoBlackKg } = copoBlackFridayParaSubtotal(subtotalCatalogo);
  if (copoBlackProduto) {
    itensParaPedido.push({ title: `${copoBlackProduto.nome} — Brinde Black Friday`, quantity: 1, unit_price: 0 });
  }
  pesoTotalKg += pesoCopoBlackKg;

  const line_items = itensParaPedido.map((i) => ({ ...i, currency_id: 'BRL' }));

  const freteCalculado = await calcularFrete(cep, pesoTotalKg, subtotalCatalogo);
  // Mesma regra do checkout do site agora: decidida pelo CEP real do pedido
  // (não mais só pela confirmação da conversa) — araraquaraConfirmado
  // continua existindo pra IA citar a condição certa antes de fechar, mas
  // quem decide o valor cobrado de verdade é o CEP, igual ao resto do site.
  const freteGratis = freteGratisParaCep(cep, subtotalCatalogo);
  const shippingCost = freteGratis ? 0 : freteCalculado.valor;
  const shippingCarrier = freteCalculado.transportadora || null;
  const shippingServiceId = freteCalculado.servicoId || null;
  if (shippingCost > 0) line_items.push({ title: 'Frete', quantity: 1, unit_price: shippingCost, currency_id: 'BRL' });

  const total = Number(line_items.reduce((sum, i) => sum + i.unit_price * i.quantity, 0).toFixed(2));

  const customer = { name: nome };
  const telefoneE164 = telefoneParaE164(telefone);
  if (telefoneE164) customer.phone_number = telefoneE164;

  const orderNsu = crypto.randomUUID();
  const itensParaPagamento = line_items.filter((i) => i.unit_price > 0);

  const initPoint = await criarLinkPagamento({
    items: itensParaPagamento,
    customer,
    address: { cep: String(cep || '').replace(/\D/g, ''), street: endereco, neighborhood: bairro, number: numero, complement: complemento || undefined },
    orderNsu,
    redirectUrl: `${SITE_URL}/sucesso.html`,
    webhookUrl: `${BACKEND_URL}/webhook-infinitepay`
  });

  // O CPF não é pedido no chat (regra da Meta): o cliente digita em
  // finalizar.html. Código no "#" do endereço, que o navegador não envia pra
  // servidor nenhum (não fica em log nem vai junto pra outro site).
  const finalizarToken = crypto.randomBytes(18).toString('base64url');

  const sqlInsertIA = `INSERT INTO orders
      (preference_id, status, customer_name, customer_email, customer_phone, customer_cpf, cep, address, address_number, address_complement, neighborhood, city, state, items, shipping_cost, shipping_carrier, shipping_service_id, shipping_weight_kg, total, free_gift, discount_id, discount_percent, canal_venda, shipping_origem, finalizar_token, link_pagamento, whatsapp_id)
     VALUES ($1,'pending',$2,NULL,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,NULL,NULL,'whatsapp_ia',$19,$20,$21,$22)
     RETURNING id`;
  const valoresInsertIA = (freeGiftFinal) => [
    orderNsu, nome, telefone || null, null, cep, endereco, numero, complemento || null,
    bairro, cidade, estado, JSON.stringify(itensParaPedido),
    shippingCost, shippingCarrier, shippingServiceId, Number(pesoTotalKg.toFixed(3)), total,
    freeGiftFinal,
    freteCalculado.origem, finalizarToken, initPoint, whatsappId
  ];
  const { rows: [criado] } = await pool.query(sqlInsertIA, valoresInsertIA(brindeQuantidade > 0));
  if (whatsappId) {
    await repassarEscolhasAosPedidos(whatsappId)
      .catch((err) => console.error(`[whatsapp-ia] pedido #${criado.id}: não consegui repassar a autorização de avisos:`, err.message));
  }
  console.log(`[whatsapp-ia] pedido criado — ${orderNsu} (${nome}, ${reais(total)})`);

  return { link: `${SITE_URL}/finalizar.html#${finalizarToken}`, pedido: criado.id, resumo: itensParaPedido, shippingCost, shippingCarrier, gratis: freteGratis, total, origem: freteCalculado.origem };
}

// ---- Página finalizar.html do site (pedido feito pela IA no WhatsApp) ----
const PADRAO_FINALIZAR_TOKEN = /^[\w-]{24}$/;
// 15 dias: precisa passar do último lembrete de pagamento, que sai uns 8 dias
// depois do pedido (ver processarFilaCobrancaPagamentoPendente).
async function pedidoParaFinalizar(token) {
  if (!pool || !PADRAO_FINALIZAR_TOKEN.test(String(token || ''))) return null;
  const { rows } = await pool.query(
    `SELECT id, status, customer_name, customer_email, customer_cpf, free_gift, items, shipping_cost, total, link_pagamento FROM orders
     WHERE finalizar_token = $1 AND created_at > now() - interval '15 days'`,
    [token]
  );
  return rows[0] || null;
}
const PEDIDO_NAO_ENCONTRADO = 'Este link não vale mais. Chame a gente no WhatsApp que mandamos um novo.';

// Link que ainda serve pra pagar um pedido pendente, ou null. Pedido da IA vai
// pela finalizar.html (falta o CPF); pedido do site já tem CPF e vai direto.
function linkParaPagar(o) {
  if (o.status !== 'pending' || Date.now() - new Date(o.created_at).getTime() > 14 * 24 * 60 * 60 * 1000) return null;
  if (o.finalizar_token) return `${SITE_URL}/finalizar.html#${o.finalizar_token}`;
  return o.link_pagamento || null;
}

// Usado pela ferramenta "consultar_pedido" da IA do WhatsApp — pega o pedido
// mais recente desse telefone, sem precisar que o cliente informe o número.
async function consultarPedidoPorTelefone(telefone) {
  if (!pool) return { erro: 'Banco de dados não configurado.' };
  // Compara só os últimos 11 dígitos — o checkout do site guarda o telefone
  // como a pessoa digitou (sem "55" na frente), mas o WhatsApp sempre manda
  // com "55"; comparação exata nunca bateria entre os dois canais.
  const { rows } = await pool.query(
    `SELECT id, status, items, total, shipping_cost, tracking_code, shipping_origem, shipping_carrier, canal_venda, created_at, finalizar_token, link_pagamento FROM orders
     WHERE RIGHT(regexp_replace(customer_phone, '\\D', '', 'g'), 11) = RIGHT(regexp_replace($1, '\\D', '', 'g'), 11) OR whatsapp_id = $2
     ORDER BY created_at DESC LIMIT 4`,
    [ehBsuid(telefone) ? SEM_TELEFONE : telefone, telefone]
  );
  // Nunca procurar por um telefone que o cliente digitou: qualquer um poderia
  // ver o pedido de outra pessoa.
  if (!rows[0] && ehBsuid(telefone)) return { encontrado: false, motivo: 'O cliente não mostra o telefone no WhatsApp, então só aparecem pedidos feitos nesta conversa. Pode existir pedido do site: siga a regra CLIENTE SEM TELEFONE.' };
  if (!rows[0]) return { encontrado: false };
  const o = rows[0];
  const retiradaNaLoja = o.shipping_origem === 'retirada';
  const retiradoNaLoja = retiradaNaLoja && o.tracking_code === RETIRADA_MARCADOR;
  return {
    encontrado: true,
    numero: o.id,
    // 18/12/2026: a IA precisa da data e do canal pra conferir se é o pedido
    // de que o cliente está falando (regra PEDIDO CERTO), e dos anteriores.
    data_da_compra: new Date(o.created_at).toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' }),
    comprado_por: { site: 'site', whatsapp_ia: 'WhatsApp', vendedor: 'vendedor' }[o.canal_venda] || null,
    transportadora: o.shipping_carrier || null,
    pedidos_anteriores: rows.slice(1).map((r) => ({
      numero: r.id, status: r.status, total: Number(r.total), itens: r.items,
      data_da_compra: new Date(r.created_at).toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' })
    })),
    status: o.status,
    total_com_frete: Number(o.total),
    frete: Number(o.shipping_cost) || 0,
    itens: o.items,
    link_para_pagar: linkParaPagar(o),
    // Nunca o marcador RETIRADA_MARCADOR aqui — ele não é um código de
    // rastreio de transportadora, e a IA leria literalmente o texto se
    // devolvêssemos ele neste campo. Os dois campos abaixo é que dizem pra
    // IA o que aconteceu com o pedido nesse caso.
    codigo_rastreio: (o.tracking_code && o.tracking_code !== RETIRADA_MARCADOR) ? o.tracking_code : null,
    retirada_na_loja: retiradaNaLoja,
    retirado_na_loja: retiradoNaLoja
  };
}

// Registra que uma conversa esfriou com interesse real demonstrado, sem
// fechar pedido — ver processarFilaFollowUpInteresse pra quando isso vira
// mensagem de verdade pro cliente (alguns dias depois, perguntando se
// decidiu). Não manda nada na hora, só guarda a fila.
// O cliente lê esse texto na mensagem automática. Em 26/12/2026 saiu "(retomar
// em janeiro)", anotação da IA: agora só passa nome de produto do catálogo.
function produtoParaMensagem(texto) {
  const palavras = (t) => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().match(/[a-z0-9]+/g) || [];
  const ditas = palavras(texto);
  const ok = ditas.length > 0 && PRODUCTS.some((p) => { const nome = palavras(p.nome); return ditas.every((d) => nome.includes(d)); });
  return ok ? String(texto).trim() : null;
}

// Data em que o cliente disse que volta. undefined = longe demais, não chama;
// data que não dá pra entender ou já passou vira 30 dias, nunca "daqui a 2 dias".
function dataDeRetorno(voltarEm, agora = new Date()) {
  if (!voltarEm) return null;
  const dia = 24 * 60 * 60 * 1000;
  const data = /^\d{4}-\d{2}-\d{2}$/.test(voltarEm) ? new Date(`${voltarEm}T08:00:00-03:00`) : null;
  if (!data || Number.isNaN(data.getTime()) || data <= agora) return new Date(agora.getTime() + 30 * dia);
  return data.getTime() - agora.getTime() > 120 * dia ? undefined : data;
}

async function marcarInteresseSemFechamento(telefoneCliente, produtoInteresse, voltarEm) {
  if (!pool) return;
  try {
    produtoInteresse = produtoParaMensagem(produtoInteresse);
    const retorno = dataDeRetorno(voltarEm);
    if (retorno === undefined) {
      await pool.query('DELETE FROM whatsapp_followups WHERE phone = $1 AND enviado_em IS NULL', [telefoneCliente]);
      return;
    }
    // Se já existe um follow-up pendente pra esse telefone (ainda não
    // enviado), só atualiza o produto de interesse em vez de criar outra
    // linha — sem essa checagem, um cliente que conversa e se despede várias
    // vezes sem fechar acumularia um follow-up pra cada conversa, e levaria
    // vários "oi, decidiu?" em sequência quando a fila processasse.
    const { rows } = await pool.query(
      `SELECT id FROM whatsapp_followups WHERE phone = $1 AND enviado_em IS NULL LIMIT 1`,
      [telefoneCliente]
    );
    if (rows.length > 0) {
      // COALESCE($1, produto_interesse): só troca o produto salvo se a nova
      // chamada de fato trouxe um — sem isso, uma despedida sem produto
      // específico apagaria o interesse real já registrado antes.
      await pool.query(
        `UPDATE whatsapp_followups SET produto_interesse = COALESCE($1, produto_interesse), criado_em = now(), voltar_em = $3 WHERE id = $2`,
        [produtoInteresse || null, rows[0].id, retorno]
      );
    } else {
      await pool.query(
        `INSERT INTO whatsapp_followups (phone, produto_interesse, voltar_em) VALUES ($1, $2, $3)`,
        [telefoneCliente, produtoInteresse || null, retorno]
      );
    }
  } catch (err) {
    console.error('[whatsapp-ia] falha ao marcar interesse sem fechamento:', err.message);
  }
}

// Ferramentas do assistente administrativo (ver responderConsultaAdmin em
// whatsapp-ia.js) — só leitura, só usadas quando o próprio dono pergunta
// pelo WhatsApp dele.
// Busca se esse telefone já é um contato conhecido (cadastrado em
// /admin/whatsapp/contatos) — compara só os últimos 11 dígitos, mesmo
// critério usado pro resto do sistema (telefone pode vir com ou sem "55"
// na frente dependendo do canal).
async function buscarClienteConhecido(telefone) {
  if (!pool || ehBsuid(telefone)) return null;
  const { rows } = await pool.query(
    `SELECT nome_contato, empresa, observacao FROM clientes_conhecidos
     WHERE RIGHT(regexp_replace(telefone, '\\D', '', 'g'), 11) = RIGHT(regexp_replace($1, '\\D', '', 'g'), 11)
     LIMIT 1`,
    [telefone || '']
  );
  return rows[0] || null;
}

async function vendasWhatsappHoje() {
  if (!pool) return { erro: 'Banco de dados não configurado.' };
  const { rows } = await pool.query(`
    SELECT customer_name, total, created_at FROM orders
    WHERE canal_venda = 'whatsapp_ia' AND status = 'approved'
      AND created_at >= date_trunc('day', now() AT TIME ZONE 'America/Sao_Paulo') AT TIME ZONE 'America/Sao_Paulo'
    ORDER BY created_at ASC
  `);
  return {
    total_vendas: rows.length,
    total_valor: rows.reduce((s, r) => s + Number(r.total), 0),
    vendas: rows.map((r) => ({
      nome: r.customer_name,
      valor: Number(r.total),
      hora: new Date(r.created_at).toLocaleTimeString('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit' })
    }))
  };
}

async function resumoAtendimentosHoje() {
  if (!pool) return { erro: 'Banco de dados não configurado.' };
  const { rows } = await pool.query(`
    SELECT phone, content, created_at FROM whatsapp_mensagens
    WHERE role = 'user' AND phone NOT IN ($1, $2)
      AND created_at >= date_trunc('day', now() AT TIME ZONE 'America/Sao_Paulo') AT TIME ZONE 'America/Sao_Paulo'
    ORDER BY phone, created_at ASC
  `, [TELEFONE_TESTE_IA, OWNER_WHATSAPP_NUMBER]);

  const porTelefone = new Map();
  for (const r of rows) {
    if (!porTelefone.has(r.phone)) porTelefone.set(r.phone, []);
    porTelefone.get(r.phone).push(r.content);
  }
  return {
    total_pessoas_atendidas: porTelefone.size,
    conversas: Array.from(porTelefone.entries()).map(([telefone, mensagens]) => ({ telefone, mensagens }))
  };
}

// Diferente de resumoAtendimentosHoje (só quem CHAMOU a loja), isso é quem a
// LOJA chamou primeiro hoje, sem o cliente ter pedido — lembrete de recompra
// (30 dias após compra) e reengajamento (lead que esfriou). Existe porque o
// dono reparou que só perguntando "como estão os atendimentos" ele só via
// quem contatou a loja, nunca quem a loja contatou.
async function contatosProativosHoje() {
  if (!pool) return { erro: 'Banco de dados não configurado.' };
  const [recompra, reengajamento] = await Promise.all([
    pool.query(`
      SELECT customer_name AS nome, customer_phone AS telefone, whatsapp_recompra_enviado_em AS enviado_em
      FROM orders
      WHERE whatsapp_recompra_enviado_em >= date_trunc('day', now() AT TIME ZONE 'America/Sao_Paulo') AT TIME ZONE 'America/Sao_Paulo'
      ORDER BY whatsapp_recompra_enviado_em ASC
    `),
    pool.query(`
      SELECT name AS nome, phone AS telefone, whatsapp_reengajamento_enviado_em AS enviado_em
      FROM leads
      WHERE whatsapp_reengajamento_enviado_em >= date_trunc('day', now() AT TIME ZONE 'America/Sao_Paulo') AT TIME ZONE 'America/Sao_Paulo'
      ORDER BY whatsapp_reengajamento_enviado_em ASC
    `)
  ]);
  const fmtHora = (d) => new Date(d).toLocaleTimeString('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit' });
  const listaRecompra = recompra.rows.map((r) => ({ nome: r.nome, telefone: r.telefone, hora: fmtHora(r.enviado_em) }));
  const listaReengajamento = reengajamento.rows.map((r) => ({ nome: r.nome, telefone: r.telefone, hora: fmtHora(r.enviado_em) }));
  const telefonesUnicos = new Set([...listaRecompra, ...listaReengajamento].map((r) => r.telefone));
  return {
    total_pessoas_chamadas_pela_loja: telefonesUnicos.size,
    lembrete_recompra: { total: listaRecompra.length, pessoas: listaRecompra },
    reengajamento: { total: listaReengajamento.length, pessoas: listaReengajamento }
  };
}

module.exports = {
  brindeQuantidadeViaAtendimento,
  validarItensViaAtendimento,
  pesoESubtotalViaAtendimento,
  chamadasFreteWhatsApp,
  JANELA_FRETE_WHATSAPP_MS,
  freteWhatsAppDentroDoLimite,
  calcularFretePreviewViaAtendimento,
  criarPedidoViaAtendimento,
  PADRAO_FINALIZAR_TOKEN,
  pedidoParaFinalizar,
  PEDIDO_NAO_ENCONTRADO,
  consultarPedidoPorTelefone,
  conferirCepComCidade,
  linkParaPagar,
  marcarInteresseSemFechamento,
  produtoParaMensagem,
  dataDeRetorno,
  faixaGratisPerto,
  buscarClienteConhecido,
  vendasWhatsappHoje,
  resumoAtendimentosHoje,
  contatosProativosHoje,
};
