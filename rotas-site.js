// Rotas que o site chama: produtos, frete, cupom, checkout, webhooks (InfinitePay e WhatsApp), avaliações, cadastro.
// (Parte do antigo server.js, dividido em 21/12/2026. O código foi só mudado
// de lugar, sem alteração.)

const Sentry = require('@sentry/node');
const crypto = require('crypto');
const { CATEGORIES, PRODUCTS } = require('./products');
const { calcularFrete } = require('./shipping');
const { consultarStatusPagamento, criarLinkPagamento } = require('./infinitepay');
const { enviarEmailBoasVindasLead } = require('./email');
const { pool } = require('./db');
const { processarWebhookRecebido } = require('./whatsapp-oficial');
const { app } = require('./app');
const { BACKEND_URL, BLACK_FRIDAY, COPO_BRINDE, FRETE_GRATIS, SEM_NOME, SITE_URL, blackFridayAtiva, blackFridayFase, bloquearScript, cepEhAraraquara, cnpjValido, copoBlackFridayParaSubtotal, copoBrindeEstoqueRestante, copoBrindeParaSubtotal, documentoNormalizado, documentoValido, freteGratisParaCep, limiteFreteGratisParaCep, nomeParaMensagem, subtotalComDescontoAplicado, telefoneParaE164 } = require('./regras');
const { RETIRADA_MARCADOR, asyncHandler } = require('./html');
const { checkoutLimiter, formularioLimiter, freteLimiter, webhookLimiter } = require('./limites');
const { atualizarStatusPedido, tentarAprovarPedidoComStatus } = require('./pedidos');
const { requireAdmin } = require('./login-admin');
const { PEDIDO_NAO_ENCONTRADO, pedidoParaFinalizar } = require('./atendimento');

// Autorização OAuth do Melhor Envio (rodar uma vez, manualmente, logado como admin).
// Antes essas duas rotas eram públicas, sem checagem nenhuma — qualquer um
// que descobrisse a URL podia completar o fluxo OAuth com a PRÓPRIA conta do
// Melhor Envio e substituir silenciosamente a integração do Alberto pela
// dele. Agora /connect exige a senha do admin, e o /callback só aceita um
// "state" que a gente mesmo gerou nessa sessão (proteção padrão de CSRF em
// OAuth) — nunca aceita um code vindo de fora desse fluxo.
let melhorEnvioOAuthState = null;
app.get('/oauth/melhorenvio/connect', requireAdmin, (req, res) => {
  melhorEnvioOAuthState = crypto.randomBytes(24).toString('hex');
  const redirectUri = `${req.protocol}://${req.get('host')}/oauth/melhorenvio/callback`;
  const url = new URL('https://melhorenvio.com.br/oauth/authorize');
  url.searchParams.set('client_id', process.env.MELHORENVIO_CLIENT_ID);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('response_type', 'code');
  // "shipping-calculate" sozinho só autorizava cotar frete — a automação de
  // etiqueta (carrinho, pagamento, geração, impressão, rastreio) dava "This
  // action is unauthorized" por falta desses escopos extras. Precisa
  // reautorizar (rodar /oauth/melhorenvio/connect de novo) depois desse
  // deploy pra pegar um token com o escopo novo.
  url.searchParams.set('scope', 'shipping-calculate shipping-companies cart-read cart-write shipping-checkout shipping-generate shipping-print shipping-tracking');
  url.searchParams.set('state', melhorEnvioOAuthState);
  res.redirect(url.toString());
});

app.get('/oauth/melhorenvio/callback', async (req, res) => {
  try {
    if (!melhorEnvioOAuthState || req.query.state !== melhorEnvioOAuthState) {
      return res.status(403).send('Autorização inválida ou expirada. Peça pro admin iniciar a conexão de novo.');
    }
    melhorEnvioOAuthState = null; // uso único
    const redirectUri = `${req.protocol}://${req.get('host')}/oauth/melhorenvio/callback`;
    const tokenRes = await fetch('https://melhorenvio.com.br/oauth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        client_id: process.env.MELHORENVIO_CLIENT_ID,
        client_secret: process.env.MELHORENVIO_CLIENT_SECRET,
        redirect_uri: redirectUri,
        code: req.query.code
      })
    });
    if (!tokenRes.ok) throw new Error(await tokenRes.text());
    const data = await tokenRes.json();
    const expires_at = new Date(Date.now() + data.expires_in * 1000);

    if (pool) {
      await pool.query('DELETE FROM melhorenvio_tokens');
      await pool.query(
        'INSERT INTO melhorenvio_tokens (access_token, refresh_token, expires_at) VALUES ($1,$2,$3)',
        [data.access_token, data.refresh_token, expires_at]
      );
    }
    res.send('Melhor Envio conectado com sucesso! Pode fechar esta aba.');
  } catch (err) {
    // O detalhe do erro (pode incluir corpo de resposta interno da API) vai só
    // pro log do servidor — mandar isso cru pro navegador não ajuda o admin a
    // resolver (ele não vai agir diferente vendo o texto bruto) e expõe
    // informação desnecessária de um provedor externo.
    console.error('Erro na autorização do Melhor Envio:', err.message);
    res.status(500).send('Falha ao conectar com o Melhor Envio. Veja os logs do servidor pra mais detalhes.');
  }
});

// Catálogo de produtos (nome, preço, peso) — fonte única de verdade, usada pelo frontend
// para montar a vitrine e pelo próprio backend para validar o preço de cada pedido.
// Produto sem "categorias" (array vazio) é brinde interno, nunca vendido
// avulso (ver "copinho-brinde" em products.js) -- nunca sai daqui pro
// cliente, senão aparecia na vitrine, no schema.org do Google e dava pra
// alguém tentar "comprar" ele direto pelo console do navegador.
app.get('/api/produtos', (req, res) => {
  res.json({ categories: CATEGORIES, products: PRODUCTS.filter((p) => (p.categorias || []).length > 0) });
});

// Configuração pública consumida pelo frontend (barra do topo, popups,
// carrinho) pra nunca ter os valores de frete grátis digitados direto numa
// página — só esse endpoint sabe os números de verdade (FRETE_GRATIS acima).
app.get('/api/config', async (req, res) => {
  const estoqueCopo = await copoBrindeEstoqueRestante().catch(() => COPO_BRINDE.estoqueMax);
  // "pesoGramas" vem daqui (e não de /api/produtos) porque o copo de brinde
  // é um produto escondido (categorias: []), tirado de propósito da
  // resposta de /api/produtos -- sem isso, o carrinho não tinha de onde
  // saber o peso dele pra somar no frete mostrado antes de pagar.
  const produtoCopoBrinde = PRODUCTS.find((p) => p.id === COPO_BRINDE.produtoId);
  res.json({
    freteGratis: FRETE_GRATIS,
    blackFriday: { ...BLACK_FRIDAY, fase: blackFridayFase() },
    // "esgotado" é só sim/não pro site esconder o aviso sozinho -- nunca
    // expõe quantos copos sobram de verdade pro público.
    copoBrinde: {
      ativo: COPO_BRINDE.ativo,
      minimo: COPO_BRINDE.minimo,
      esgotado: estoqueCopo <= 0,
      pesoGramas: produtoCopoBrinde ? (produtoCopoBrinde.pesoGramas || 100) : 100
    }
  });
});

app.post('/api/calcular-frete', bloquearScript, freteLimiter, async (req, res) => {
  try {
    // Express 5: sem corpo JSON, req.body fica undefined (antes era {}).
    const { cep, pesoKg, subtotal } = req.body || {};
    // Esse endpoint é público (só prévia, não gera pedido nem cobra nada),
    // então o "subtotal" vem direto do cliente sem nenhuma validação de
    // servidor por trás — precisa ser um número finito e positivo pra valer
    // como segurado; 0, negativo ou lixo (string vazia, texto) cai no
    // fallback de calcularFrete (R$ 50) em vez de virar um valor absurdo
    // mandado pra Melhor Envio.
    const subtotalNumerico = Number(subtotal);
    const subtotalValido = Number.isFinite(subtotalNumerico) && subtotalNumerico > 0 ? subtotalNumerico : undefined;
    const frete = await calcularFrete(cep, Number(pesoKg), subtotalValido);
    frete.limiteFreteGratis = limiteFreteGratisParaCep(cep);
    if (freteGratisParaCep(cep, subtotal)) {
      frete.valor = 0;
      frete.gratis = true;
    }
    res.json(frete);
  } catch (err) {
    console.error('Erro ao calcular frete:', err.message);
    res.status(400).json({ error: 'Não foi possível calcular o frete. Confira o CEP.' });
  }
});

// Prévia de cupom de influenciador, digitado no carrinho antes de ir pro
// checkout -- só confere se o código existe e está ativo (mesma consulta
// feita de verdade em /api/create-preference), sem reservar nada nem tocar
// em pedido algum, pra poder mostrar "cupom aplicado" na hora, sem esperar
// o redirect de pagamento. NÃO repete aqui a checagem de "já usado nesse
// CPF" (feita só em /api/create-preference): nesse ponto do carrinho a
// pessoa pode nem ter digitado o CPF ainda, e essa checagem reflete reserva
// real de pedido -- fica só pro momento de fechar a compra, que é quem
// decide de verdade. O cupom automático de 5% de boas-vindas (ver
// create-preference) não entra aqui: esse é por e-mail, não por código
// digitado, então não tem o que "prever" nesta tela.
app.get('/api/cupom/:codigo', freteLimiter, async (req, res) => {
  try {
    if (!pool) return res.status(500).json({ error: 'Banco de dados não configurado.' });
    const codigo = String(req.params.codigo || '').trim();
    if (!codigo) return res.json({ valido: false });
    const { rows } = await pool.query(
      `SELECT 1 FROM influencer_coupons WHERE UPPER(code) = UPPER($1) AND active = true LIMIT 1`,
      [codigo]
    );
    res.json(rows.length ? { valido: true, descontoPercent: 5 } : { valido: false });
  } catch (err) {
    console.error('Erro ao validar cupom:', err.message);
    res.status(500).json({ error: 'Não foi possível verificar o cupom agora.' });
  }
});

// Cria um link de pagamento a partir dos itens do carrinho + dados de entrega,
// salva o pedido no banco e devolve o link (init_point) para o checkout da InfinitePay.
app.post('/api/create-preference', checkoutLimiter, async (req, res) => {
  try {
    const { items } = req.body || {}; // Express 5: sem corpo, req.body é undefined

    if (!Array.isArray(items) || items.length === 0 || items.length > 30) {
      return res.status(400).json({ error: 'Carrinho vazio ou inválido.' });
    }
    // Corta e limpa espaço de todo texto vindo do cliente antes de usar em
    // qualquer lugar (banco, e-mail, painel) — sem isso, nome/endereço sem
    // limite de tamanho (diferente do formulário de avaliação/newsletter,
    // que já limitavam) podia sujar o banco e quebrar layout de e-mail/painel
    // com um valor absurdamente grande.
    const cliente = {
      nome: String(req.body?.cliente?.nome || '').trim().slice(0, 100),
      email: String(req.body?.cliente?.email || '').trim().slice(0, 200),
      telefone: String(req.body?.cliente?.telefone || '').trim().slice(0, 30),
      cpf: req.body?.cliente?.cpf,
      cnpj: req.body?.cliente?.cnpj
    };
    const entrega = {
      cep: req.body?.entrega?.cep,
      endereco: String(req.body?.entrega?.endereco || '').trim().slice(0, 200),
      numero: String(req.body?.entrega?.numero || '').trim().slice(0, 20),
      complemento: String(req.body?.entrega?.complemento || '').trim().slice(0, 100),
      bairro: String(req.body?.entrega?.bairro || '').trim().slice(0, 100),
      cidade: String(req.body?.entrega?.cidade || '').trim().slice(0, 100),
      estado: String(req.body?.entrega?.estado || '').trim().slice(0, 2).toUpperCase()
    };
    if (!cliente.nome || !cliente.email || !entrega.cep) {
      return res.status(400).json({ error: 'Dados de entrega incompletos.' });
    }
    // API de Conversões da Meta (docs/instrucoes-site-checkout-e-capi.md):
    // fbp/fbc e UTM vêm do navegador (finalizarCheckout em js/main.js, que lê
    // os cookies e o localStorage da primeira visita) -- IP e user-agent
    // sempre do próprio request, nunca do que o cliente mandar no corpo, são
    // os únicos dois aqui que não fazem sentido vir do lado do cliente.
    const rastreioMeta = {
      fbp: String(req.body?.fbp || '').trim().slice(0, 200) || null,
      fbc: String(req.body?.fbc || '').trim().slice(0, 200) || null,
      utmSource: String(req.body?.utm?.source || '').trim().slice(0, 100) || null,
      utmMedium: String(req.body?.utm?.medium || '').trim().slice(0, 100) || null,
      utmCampaign: String(req.body?.utm?.campaign || '').trim().slice(0, 100) || null,
      utmContent: String(req.body?.utm?.content || '').trim().slice(0, 100) || null,
      ip: req.ip || null,
      userAgent: String(req.get('user-agent') || '').slice(0, 300) || null
    };
    // Retirada no endereço da loja (opção extra pra Araraquara, pedido do
    // dono em 26/11/2026 — a entrega por transportadora continua normal, no
    // próximo dia útil; isso só dá a quem prefere buscar o pedido um jeito de
    // não pagar/esperar frete). Nunca confia no que o cliente manda sem
    // confirmar o CEP de novo aqui — ver nota acima sobre preço/peso sempre
    // vir do servidor, mesma lógica pra não deixar ninguém de fora de
    // Araraquara "escolher" retirada e sumir com o frete.
    const retiradaNaLoja = Boolean(req.body?.entrega?.retirada) && cepEhAraraquara(entrega.cep);
    // Sem coluna própria pra "é retirada" na tabela orders, marca no próprio
    // complemento — é o jeito mais simples de o dono ver isso no e-mail/painel
    // do pedido sem precisar de migração de banco às pressas na véspera da Black.
    if (retiradaNaLoja) {
      entrega.complemento = `[RETIRADA NA LOJA] ${entrega.complemento}`.trim().slice(0, 100);
    }
    // Sem essa checagem, um e-mail sem ponto no domínio (ex.: "nome@gmailcom",
    // digitado errado) passava batido — o pagamento era aprovado normalmente,
    // mas o Resend rejeitava o envio da confirmação/rastreio, e o cliente
    // nunca ficava sabendo de nada sobre o próprio pedido.
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cliente.email)) {
      return res.status(400).json({ error: 'E-mail inválido.' });
    }
    // Aceita CPF válido OU passaporte (cliente estrangeiro) — mesmo critério
    // já usado no painel do vendedor e na IA do WhatsApp (documentoValido);
    // antes só o site rejeitava estrangeiro sem CPF nessa mesma compra.
    if (!documentoValido(cliente.cpf)) {
      return res.status(400).json({ error: 'Documento inválido — informe um CPF válido ou o número do passaporte (pra cliente estrangeiro).' });
    }
    const cpfDigits = documentoNormalizado(cliente.cpf);
    // CNPJ é opcional — só quem quer nota fiscal de empresa preenche. Só
    // validamos se a pessoa preencheu algo; campo vazio passa direto.
    const cnpjDigits = String(cliente.cnpj || '').replace(/\D/g, '');
    if (cnpjDigits && !cnpjValido(cnpjDigits)) {
      // campo/codigo pro site mostrar o aviso no próprio campo CNPJ (mesma
      // ideia do cupom abaixo) -- antes disso a tela só dizia "não foi
      // possível iniciar o pagamento", sem dizer o que estava errado
      // (varredura 31/12/2026).
      return res.status(400).json({ error: 'CNPJ inválido.', campo: 'cnpj', codigo: 'cnpj_invalido' });
    }

    // Cupom de influenciador (campo opcional digitado no carrinho) — diferente
    // do cupom de 5% de boas-vindas mais abaixo, que é automático por e-mail.
    // Esse aqui é manual, criado no painel (/admin/cupons) pra cada
    // influenciador, e serve pra saber quem vendeu o quê e pagar comissão.
    // Validado aqui, antes de criar qualquer link de pagamento, pra nunca
    // cobrar o cliente sem o desconto que ele esperava ver.
    let influencerCoupom = null;
    const cupomDigitado = String(req.body?.cupom || '').trim();
    if (cupomDigitado && pool) {
      const { rows: cuponsEncontrados } = await pool.query(
        `SELECT * FROM influencer_coupons WHERE UPPER(code) = UPPER($1) AND active = true LIMIT 1`,
        [cupomDigitado]
      );
      if (!cuponsEncontrados.length) {
        return res.status(400).json({ error: 'Cupom inválido ou inativo.', campo: 'cupom', codigo: 'cupom_invalido' });
      }
      const cupomEncontrado = cuponsEncontrados[0];
      // Limite de uso do MESMO cupom por pessoa (limite_por_pessoa, default 1
      // — ver db.js). Conta pedido pending/approved/rejected já existente com
      // esse cupom que bata em QUALQUER UM dos dados da pessoa: CPF, nome
      // completo, e-mail ou endereço+número — de propósito mais rígido que o
      // cupom de boas-vindas (NÃO conta nome sozinho, só CPF/telefone/
      // endereço, porque o freeGift é automático e nome comum colidiria entre
      // clientes diferentes); aqui o cupom é uma escolha explícita da pessoa
      // digitando o código, então vale travar mais forte mesmo correndo o
      // risco raro de um nome comum zerar a cota à toa. A trava de verdade
      // contra corrida (duas compras quase simultâneas) era o índice único
      // idx_orders_influencer_coupon_cpf_v2 — virou índice comum (ver db.js)
      // porque unicidade não dá pra expressar "até N", só "até 1"; essa
      // consulta aqui é quem decide agora, mesmo raciocínio de corrida
      // aceitável já usado no cupom de boas-vindas (discounts) acima.
      const { rows: usosContados } = await pool.query(
        `SELECT COUNT(*)::int AS total FROM orders
         WHERE influencer_coupon_id = $1 AND status IN ('pending', 'approved', 'rejected')
           AND (
             customer_cpf = $2
             OR LOWER(TRIM(customer_name)) = LOWER(TRIM($3))
             OR LOWER(TRIM(customer_email)) = LOWER(TRIM($4))
             OR (LOWER(TRIM(address)) = LOWER(TRIM($5)) AND LOWER(TRIM(address_number)) = LOWER(TRIM($6)))
           )`,
        [cupomEncontrado.id, cpfDigits, cliente.nome, cliente.email, entrega.endereco, entrega.numero]
      );
      if ((usosContados[0]?.total || 0) >= cupomEncontrado.limite_por_pessoa) {
        return res.status(400).json({ error: 'Este cupom já atingiu o limite de uso pra esses dados.', campo: 'cupom', codigo: 'cupom_usado' });
      }
      influencerCoupom = cupomEncontrado;
    }

    // Preço, nome e peso sempre vêm do catálogo do servidor — nunca do que o
    // cliente mandou — pra ninguém conseguir pagar um valor diferente do real.
    const itensValidados = items.map((item) => {
      const produto = PRODUCTS.find((p) => p.id === item.id);
      if (!produto) throw new Error(`Produto inválido: ${item.id}`);
      // Produto sem "categorias" é brinde interno (ex.: "copinho-brinde"),
      // nunca vendido avulso -- sem essa checagem, alguém que descobrisse o
      // id pelo console do navegador podia tentar "comprar" ele direto por
      // R$0, já que o backend confia no catálogo pra tudo, menos nisso.
      if ((produto.categorias || []).length === 0) throw new Error(`Produto inválido: ${item.id}`);
      return { produto, quantity: Math.min(50, Math.max(1, parseInt(item.quantity) || 1)) };
    });

    // Detecta se é a primeira compra aprovada dessa pessoa (por e-mail, telefone
    // ou endereço+número — nome sozinho não conta, é fácil demais de repetir e
    // nomes comuns colidem entre clientes diferentes). Se não for a primeira,
    // busca um cupom de 5% ainda válido, ganho na compra anterior.
    let freeGift = false;
    let desconto = null;
    if (pool) {
      const { rows: existentes } = await pool.query(
        `SELECT 1 FROM orders WHERE status = 'approved' AND (
           LOWER(TRIM(customer_email)) = LOWER(TRIM($1))
           OR ($2 <> '' AND RIGHT(regexp_replace(customer_phone, '\\D', '', 'g'), 11) = RIGHT(regexp_replace($2, '\\D', '', 'g'), 11))
           OR (LOWER(TRIM(address)) = LOWER(TRIM($3)) AND LOWER(TRIM(address_number)) = LOWER(TRIM($4)))
         ) LIMIT 1`,
        [cliente.email, cliente.telefone || '', entrega.endereco, entrega.numero]
      );
      // Durante a Black Friday o brinde de boas-vindas (Drip Coffee + cupom de
      // 5%) fica pausado por decisão do dono (26/11/2026) — pra não confundir
      // com o copo/frete grátis da Black. Quem comprar pela primeira vez
      // durante a promoção simplesmente não aciona o freeGift aqui; nada mais
      // precisa mudar, porque o cupom (mais abaixo) só é gerado quando o
      // pedido tem free_gift=true.
      if (existentes.length === 0 && !blackFridayAtiva()) {
        freeGift = true;
      } else if (existentes.length === 0) {
        // Primeira compra de verdade, mas durante a Black — não há cupom
        // antigo pra buscar (nunca comprou), então segue sem desconto.
      } else if (!influencerCoupom) {
        // Só busca o cupom automático de 5% se a pessoa não digitou um cupom
        // de influenciador -- os dois nunca somam (seria 10% de desconto),
        // o de influenciador tem prioridade por ser uma escolha explícita
        // da pessoa nesse pedido.
        // O "NOT EXISTS" evita o cupom ser aplicado em dois pedidos ao mesmo
        // tempo (ex.: duas abas de checkout abertas antes de pagar qualquer
        // uma): um cupom já travado por outro pedido ainda não finalizado
        // (pending/approved/rejected) não aparece de novo aqui. O índice
        // único em orders(discount_id) (ver db.js, inclui 'rejected' pelo
        // mesmo motivo explicado lá) é quem garante isso de verdade mesmo
        // numa corrida bem no limite — essa consulta só evita o caso comum,
        // sem precisar lidar com erro de corrida na maioria das vezes.
        const { rows: cupons } = await pool.query(
          `SELECT d.* FROM discounts d
           WHERE LOWER(TRIM(d.customer_email)) = LOWER(TRIM($1))
             AND d.used_at IS NULL AND d.expires_at > now()
             AND NOT EXISTS (
               SELECT 1 FROM orders o WHERE o.discount_id = d.id AND o.status IN ('pending', 'approved', 'rejected')
             )
           ORDER BY d.created_at DESC LIMIT 1`,
          [cliente.email]
        );
        desconto = cupons[0] || null;
      }
    }

    // Subtotal pelo preço de catálogo (sem desconto) — é o que decide se bateu
    // o valor mínimo do frete grátis/copo da Black, não o valor já com cupom
    // aplicado. Calculado aqui (antes do brinde/copo) porque o copo da Black
    // logo abaixo também depende dele.
    const subtotalCatalogo = itensValidados.reduce((sum, { produto, quantity }) => sum + produto.preco * quantity, 0);

    // Cupom de influenciador é sempre 5% (valor fixo, decisão do dono —
    // não configurável por cupom, só a comissão é). Nunca soma com o
    // desconto automático de boas-vindas (ver acima).
    const descontoPercent = influencerCoupom ? 5 : (desconto ? Number(desconto.percent) : 0);
    const itensParaPedido = itensValidados.map(({ produto, quantity }) => ({
      id: produto.id,
      title: produto.nome,
      quantity,
      unit_price: descontoPercent > 0
        ? Number((produto.preco * (1 - descontoPercent / 100)).toFixed(2))
        : produto.preco
    }));

    // Calculado aqui (cedo, antes de qualquer brinde ser empurrado pra
    // itensParaPedido) porque o copo de brinde de pedido grande (mais
    // abaixo) decide pelo subtotal JÁ COM o cupom aplicado -- dá no mesmo
    // valor de calcular depois de todos os brindes entrarem, já que brinde
    // é sempre unit_price=0 e não muda a soma.
    const subtotalComDesconto = subtotalComDescontoAplicado(itensParaPedido);

    // Brinde de boas-vindas: um Drip Coffee grátis (item de R$0, aparece de
    // verdade no pedido) na primeira compra aprovada de cada pessoa. Quem se
    // cadastrou antes no popup de entrada do site (telefone bate com um
    // cadastro em "leads" marcado cadastro_popup) ganha 2 em vez de 1 — só
    // vale pra primeira compra também, igual ao brinde normal.
    let brindeProduto = null;
    let brindeQuantidade = 0;
    if (freeGift) {
      brindeQuantidade = 1;
      const telefoneDigitsCadastro = String(cliente.telefone || '').replace(/\D/g, '');
      if (pool && telefoneDigitsCadastro.length >= 10) {
        const { rows: cadastroPopup } = await pool.query(
          `SELECT 1 FROM leads WHERE cadastro_popup = true AND RIGHT(regexp_replace(phone, '\\D', '', 'g'), 11) = RIGHT($1, 11) LIMIT 1`,
          [telefoneDigitsCadastro]
        );
        if (cadastroPopup.length > 0) brindeQuantidade = 2;
      }
      brindeProduto = PRODUCTS.find((p) => p.id === 'drip-coffee-caixa-10');
      if (brindeProduto) {
        const sufixoBrinde = brindeQuantidade > 1 ? ` — Brinde de boas-vindas (cadastro antecipado)` : ' — Brinde de boas-vindas';
        itensParaPedido.push({ title: `${brindeProduto.nome}${sufixoBrinde}`, quantity: brindeQuantidade, unit_price: 0 });
      } else {
        // Sem isso, se o id do brinde mudar no catálogo, o brinde de boas-vindas
        // some silenciosamente pro cliente novo, sem erro nenhum aparecer.
        console.warn('[pedido] Produto de brinde "drip-coffee-caixa-10" não encontrado no catálogo — brinde de boas-vindas não foi incluído.');
      }
    }

    // Copo de brinde da Black Friday — regra separada do brinde de
    // boas-vindas acima (pausado durante a Black): copo sozinho de R$150 a
    // R$170, frete grátis sozinho de R$170 a R$300, os dois juntos só a
    // partir de R$300 (de propósito, não é engano). Decisão compartilhada
    // com a IA do WhatsApp em copoBlackFridayParaSubtotal.
    const { produto: copoBlackProduto, pesoExtraKg: pesoCopoBlackKg } = copoBlackFridayParaSubtotal(subtotalCatalogo);
    if (copoBlackProduto) {
      itensParaPedido.push({ title: `${copoBlackProduto.nome} — Brinde Black Friday`, quantity: 1, unit_price: 0 });
    }

    // Copo de brinde de pedido grande (dono, 31/12/2026, ver COPO_BRINDE em
    // regras.js) -- regra independente da Black Friday acima, os dois podem
    // somar no mesmo pedido (pedido explícito do dono: "o copo soma com o
    // brinde que já existe"). Usa subtotalComDesconto (já com cupom), não
    // subtotalCatalogo como o copo da Black -- diferença de propósito.
    // "id" no item (os outros brindes não têm) é só pra
    // copoBrindeEstoqueRestante() conseguir contar quantos já foram dados
    // de verdade; o resto do sistema (painel, sistema de vendas) lê só
    // title/quantity/unit_price, então um campo a mais não quebra nada.
    const { produto: copoBrindeProduto, pesoExtraKg: pesoCopoBrindeKg } = await copoBrindeParaSubtotal(subtotalComDesconto);
    if (copoBrindeProduto) {
      itensParaPedido.push({ id: copoBrindeProduto.id, title: copoBrindeProduto.nome, quantity: 1, unit_price: 0 });
    }

    const line_items = itensParaPedido.map((i) => ({ ...i, currency_id: 'BRL' }));

    let pesoTotalKg = itensValidados.reduce(
      (sum, { produto, quantity }) => sum + ((produto.pesoGramas || 300) * quantity) / 1000,
      0
    );
    // pesoGramasBrindeUnidade (peso de 1 sachê avulso), não pesoGramas (peso
    // da caixa inteira de 8) -- usar pesoGramas aqui somava 300g/600g em vez
    // dos 30g/60g reais, e nem batia com o que o carrinho (js/cart.js) supõe
    // (varredura 31/12/2026).
    if (brindeProduto) pesoTotalKg += ((brindeProduto.pesoGramasBrindeUnidade || 30) * brindeQuantidade) / 1000;
    pesoTotalKg += pesoCopoBlackKg;
    pesoTotalKg += pesoCopoBrindeKg;

    // Sempre cotamos, mesmo quando o frete grátis vai zerar o valor cobrado do
    // cliente — o pacote ainda precisa ser enviado por alguma transportadora
    // de verdade, e sem cotar aqui não sobrava id de serviço nenhum pra
    // comprar a etiqueta desses pedidos depois.
    const freteGratis = freteGratisParaCep(entrega.cep, subtotalCatalogo);
    // Seguro cotado aqui precisa bater com o que a etiqueta de verdade vai
    // usar depois (order.total - shipping_cost, já com cupom aplicado) —
    // diferente do subtotalCatalogo de cima, que é de propósito SEM
    // desconto (decide só a faixa de frete grátis). subtotalComDesconto já
    // foi calculado mais acima (antes dos brindes, ver comentário lá).
    // Pedido de retirada não precisa de cotação de transportadora nenhuma —
    // cotar aqui só ia gerar um id de serviço que nunca vai virar etiqueta.
    const freteCalculado = retiradaNaLoja
      ? { valor: 0, transportadora: null, servicoId: null, origem: 'retirada' }
      : await calcularFrete(entrega.cep, pesoTotalKg, subtotalComDesconto);
    const shippingCost = (freteGratis || retiradaNaLoja) ? 0 : freteCalculado.valor;
    // Guarda qual transportadora/modalidade foi a mais barata pra esse pedido
    // — sem isso, na hora de gerar a etiqueta de verdade era preciso
    // recalcular o frete manualmente só pra descobrir qual usar.
    const shippingCarrier = freteCalculado.transportadora || null;
    const shippingServiceId = freteCalculado.servicoId || null;
    if (retiradaNaLoja) {
      line_items.push({
        title: 'Retirada no endereço da loja (sem frete)',
        quantity: 1,
        unit_price: 0,
        currency_id: 'BRL'
      });
    } else if (shippingCost > 0) {
      line_items.push({
        title: 'Frete',
        quantity: 1,
        unit_price: shippingCost,
        currency_id: 'BRL'
      });
    }

    const total = Number(line_items.reduce((sum, i) => sum + i.unit_price * i.quantity, 0).toFixed(2));

    const customer = { name: cliente.nome, email: cliente.email };
    const telefoneE164 = telefoneParaE164(cliente.telefone);
    if (telefoneE164) customer.phone_number = telefoneE164;

    // Identificador do pedido gerado por nós (a InfinitePay não devolve um id
    // próprio na criação do link) — é com ele que casamos webhook e o pedido
    // salvo no banco, no lugar do preference_id que vinha do Mercado Pago.
    const orderNsu = crypto.randomUUID();

    // A InfinitePay rejeita item com valor 0 — o brinde de boas-vindas (R$0)
    // continua registrado no pedido/e-mail normalmente, só não vai como linha
    // separada no link de pagamento (não muda o valor cobrado de qualquer forma).
    const itensParaPagamento = line_items.filter((i) => i.unit_price > 0);

    // Salva o pedido ANTES de criar o link de pagamento (não depois): assim,
    // se der algum erro entre as duas chamadas, o pior cenário é um pedido
    // "pending" sem link (inofensivo, nunca vira cobrança) — e não, como era
    // antes, um link de pagamento ativo na InfinitePay sem nenhum pedido
    // correspondente no banco pra reconciliar quando o webhook chegasse.
    if (pool) {
      const valoresInsert = (freeGiftFinal) => [
        orderNsu,
        cliente.nome,
        cliente.email,
        cliente.telefone || null,
        cpfDigits,
        cnpjDigits || null,
        entrega.cep,
        entrega.endereco,
        entrega.numero,
        entrega.complemento || null,
        entrega.bairro,
        entrega.cidade,
        entrega.estado,
        JSON.stringify(itensParaPedido),
        shippingCost,
        shippingCarrier,
        shippingServiceId,
        Number(pesoTotalKg.toFixed(3)),
        total,
        freeGiftFinal,
        desconto ? desconto.id : null,
        descontoPercent || null,
        freteCalculado.origem,
        influencerCoupom ? influencerCoupom.id : null,
        influencerCoupom ? influencerCoupom.code : null,
        rastreioMeta.fbp,
        rastreioMeta.fbc,
        rastreioMeta.ip,
        rastreioMeta.userAgent,
        rastreioMeta.utmSource,
        rastreioMeta.utmMedium,
        rastreioMeta.utmCampaign,
        rastreioMeta.utmContent
      ];
      const sqlInsert = `INSERT INTO orders
          (preference_id, status, customer_name, customer_email, customer_phone, customer_cpf, customer_cnpj, cep, address, address_number, address_complement, neighborhood, city, state, items, shipping_cost, shipping_carrier, shipping_service_id, shipping_weight_kg, total, free_gift, discount_id, discount_percent, shipping_origem, influencer_coupon_id, influencer_coupon_code, fbp, fbc, customer_ip, customer_user_agent, utm_source, utm_medium, utm_campaign, utm_content)
         VALUES ($1,'pending',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33)`;
      await pool.query(sqlInsert, valoresInsert(freeGift));
    }

    const initPoint = await criarLinkPagamento({
      items: itensParaPagamento,
      customer,
      address: {
        cep: String(entrega.cep || '').replace(/\D/g, ''),
        street: entrega.endereco,
        neighborhood: entrega.bairro,
        number: entrega.numero,
        complement: entrega.complemento || undefined
      },
      orderNsu,
      redirectUrl: `${SITE_URL}/sucesso.html`,
      webhookUrl: `${BACKEND_URL}/webhook-infinitepay`
    });

    // Guarda o link pra IA do WhatsApp poder mandar de novo a quem parou no
    // pagamento (ver consultarPedidoPorTelefone). Falhar aqui não atrapalha a compra.
    if (pool) {
      await pool.query('UPDATE orders SET link_pagamento = $1 WHERE preference_id = $2', [initPoint, orderNsu])
        .catch((err) => console.error('Link de pagamento não ficou guardado no pedido:', err.message));
    }

    res.json({ init_point: initPoint });
  } catch (err) {
    console.error('Erro ao criar link de pagamento:', err);
    Sentry.captureException(err, { extra: { origem: 'create-preference' } });
    res.status(500).json({ error: 'Erro ao criar pagamento.' });
  }
});

// SEGURANÇA (anotado, não resolvido de vez): esse webhook não tem assinatura
// (a própria InfinitePay não oferece uma -- ver comentário acima da rota),
// então quem souber o order_nsu de um pedido alheio (UUID aleatório, não é
// adivinhável por força bruta, mas pode vazar por print/link compartilhado)
// podia forjar um POST com transaction_nsu inventado -- o payment_check
// genuinamente responde "não pago" pra transação que não existe, igual
// responderia pra uma recusa de verdade (a InfinitePay não documenta um jeito
// de diferenciar os dois casos), e o pedido de outra pessoa seria marcado
// 'rejected' à toa. A rede de segurança que já existe (reconciliarPedidosPendentes
// tentando reaprovar por 1h, e o alerta cupom_liberado_por_abandono em
// atualizarStatusPedido) cobre esse caso também, não só o de atraso de
// propagação: se o pedido forjado na verdade tiver sido/for pago, a
// reconciliação corrige sozinha dentro de 1h e o Sentry avisa se algum
// cupom já tiver sido liberado por engano nesse meio tempo.
app.post('/webhook-infinitepay', webhookLimiter, async (req, res) => {
  const { order_nsu, transaction_nsu, invoice_slug } = req.body || {};
  try {
    if (order_nsu && pool) {
      // Guarda o slug assim que chega, antes de qualquer outra coisa --
      // mesmo que a checagem abaixo falhe, a reconciliação automática (a
      // cada 15 min, ver reconciliarPedidosPendentes em pedidos.js) precisa
      // dele pra conseguir confirmar pagamento depois (varredura 31/12/2026:
      // consultarStatusPagamento exige slug, e a reconciliação nunca tinha
      // nenhum salvo pra usar). Fire-and-forget de propósito -- não pode
      // atrasar nem travar o processamento do webhook.
      if (invoice_slug) {
        pool.query('UPDATE orders SET payment_slug = $1 WHERE preference_id = $2 AND payment_slug IS NULL', [invoice_slug, order_nsu])
          .catch((err) => console.error('Slug do pagamento não ficou guardado no pedido:', err.message));
      }
      const status = await consultarStatusPagamento({ orderNsu: order_nsu, transactionNsu: transaction_nsu, slug: invoice_slug });
      const aprovou = await tentarAprovarPedidoComStatus(order_nsu, transaction_nsu, status);
      if (!aprovou) {
        // Webhook chegou (só pode ser por causa de um dos 2 eventos que
        // assinamos na criação do link -- paid ou payment_failed, ver
        // criarLinkPagamento em infinitepay.js; "canceled" de propósito NÃO
        // está nessa lista, ver comentário lá) mas o payment_check confirma
        // que não foi pago de verdade: só pode ter sido payment_failed,
        // nunca "ainda não tentou" (diferente da reconciliação automática,
        // que poll pending sem gatilho nenhum e por isso NUNCA marca como
        // recusado -- ver liberarCupomDePendentesAbandonados).
        // Sem isso, pagamento recusado (cartão negado etc.) deixava o
        // pedido "pending" pra sempre, e sucesso.html mandava o cliente pra
        // pendente.html ("vamos avisar quando aprovar") em vez de
        // falha.html ("não foi possível, tente de novo") -- mensagem
        // enganosa pra quem teve o cartão recusado de vez.
        //
        // Reconfirma de novo depois de alguns segundos antes de desistir de
        // vez: a documentação da InfinitePay não garante que o payment_check
        // já reflita no mesmo instante um "paid" que acabou de disparar o
        // webhook (ex.: o próprio evento "paid" chegando com o lado de
        // leitura ainda um passo atrás) -- sem essa segunda checagem, uma
        // simples demora de propagação virava uma recusa definitiva e
        // incorreta pra um pagamento que na verdade tinha sido aprovado. Se
        // a reconfirmação confirmar pago, aprova igual à checagem inicial
        // (mesma função, sem duplicar a lógica); nunca rebaixa um pedido já
        // aprovado de qualquer forma (guard dentro de atualizarStatusPedido).
        await new Promise((resolve) => setTimeout(resolve, 3000));
        const statusConfirmacao = await consultarStatusPagamento({ orderNsu: order_nsu, transactionNsu: transaction_nsu, slug: invoice_slug });
        const aprovouNaReconfirmacao = await tentarAprovarPedidoComStatus(order_nsu, transaction_nsu, statusConfirmacao);
        if (!aprovouNaReconfirmacao) {
          await atualizarStatusPedido(order_nsu, 'rejected', transaction_nsu);
        }
      }
    } else {
      console.log('Notificação recebida da InfinitePay sem order_nsu:', req.body);
    }
  } catch (err) {
    console.error('Erro ao processar notificação da InfinitePay:', err);
    Sentry.captureException(err, { extra: { origem: 'webhook-infinitepay', orderNsu: order_nsu, transactionNsu: transaction_nsu } });
    return res.sendStatus(400); // resposta != 2xx faz a InfinitePay reenviar o webhook depois
  }
  res.sendStatus(200);
});

// Handshake de verificação do webhook da API oficial do WhatsApp (Meta) — ela
// chama esse GET uma vez só, na hora de salvar a configuração no painel de
// desenvolvedor, só pra confirmar que o dono desse endpoint é quem configurou
// o token. Sem bater o token, devolve 403 (nunca confirma pra quem não sabe o
// segredo); batendo, ecoa de volta o "challenge" que a Meta mandou.
app.get('/webhook-whatsapp', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  if (mode === 'subscribe' && token === process.env.WHATSAPP_VERIFY_TOKEN) {
    return res.status(200).send(challenge);
  }
  res.sendStatus(403);
});

// Confere a assinatura que a Meta manda em todo POST pro webhook (HMAC-SHA256
// do corpo bruto, usando o App Secret como chave) — sem isso, qualquer um na
// internet que descobrisse essa URL conseguiria forjar "mensagem de cliente"
// pra nossa IA, gastando tokens da Anthropic e crédito de mensagem à vontade,
// ou mandar resposta de verdade pro número de telefone que quisesse (o campo
// "from" do payload forjado), usando nossa conta verificada como disparador.
function assinaturaWebhookValida(req) {
  const appSecret = process.env.WHATSAPP_APP_SECRET;
  if (!appSecret) return false;
  const assinaturaRecebida = req.get('X-Hub-Signature-256') || '';
  const [, hashRecebido] = assinaturaRecebida.split('sha256=');
  if (!hashRecebido || !req.rawBody) return false;
  const hashEsperado = crypto.createHmac('sha256', appSecret).update(req.rawBody).digest('hex');
  const bufRecebido = Buffer.from(hashRecebido, 'hex');
  const bufEsperado = Buffer.from(hashEsperado, 'hex');
  return bufRecebido.length === bufEsperado.length && crypto.timingSafeEqual(bufRecebido, bufEsperado);
}

// Recebe mensagem/atualização de status da API oficial do WhatsApp e
// encaminha pro handler registrado (ver definirHandlerMensagem, ligado à IA
// de atendimento mais abaixo). Sempre responde 200 rápido, antes de esperar
// o processamento terminar: a Meta reenvia (e pode suspender o webhook) se
// não receber confirmação em poucos segundos — o processamento de verdade
// roda em segundo plano dentro de processarWebhookRecebido.
app.post('/webhook-whatsapp', (req, res) => {
  if (!assinaturaWebhookValida(req)) {
    console.error('[whatsapp-oficial] webhook recebido com assinatura inválida ou ausente — ignorado.');
    return res.sendStatus(403);
  }
  res.sendStatus(200);
  try {
    processarWebhookRecebido(req.body);
  } catch (err) {
    console.error('[whatsapp-oficial] erro ao processar webhook:', err.message);
    Sentry.captureException(err, { extra: { origem: 'webhook-whatsapp' } });
  }
});

// Dados mínimos e públicos de um pedido (sem nome/e-mail/endereço do cliente),
// usados pela página de sucesso (registrar compra no Google Analytics) e pela
// página de rastreio (cliente consulta status/código com o número do pedido,
// que é o preference_id — o mesmo enviado no e-mail de confirmação).
app.get('/api/pedido/:preferenceId', asyncHandler(async (req, res) => {
  if (!pool) return res.status(500).json({ error: 'Banco de dados não configurado.' });
  const { rows } = await pool.query(
    'SELECT id, status, total, shipping_cost, items, tracking_code, shipping_origem, created_at FROM orders WHERE preference_id = $1',
    [req.params.preferenceId]
  );
  if (!rows[0]) return res.status(404).json({ error: 'Pedido não encontrado.' });
  const pedido = rows[0];
  // RETIRADA_MARCADOR (definido mais abaixo no arquivo) não é um código de
  // rastreio de verdade — nunca repassar ele pra página de rastreio do
  // cliente como se fosse um. shipping_origem já diz pra página que é
  // retirada; retirado_na_loja diz se já foi buscado.
  if (pedido.tracking_code === RETIRADA_MARCADOR) {
    pedido.tracking_code = null;
    pedido.retirado_na_loja = true;
  }
  res.json(pedido);
}));

// Chamado pela página de sucesso assim que o cliente volta do pagamento --
// a InfinitePay manda transaction_nsu e slug na própria URL de redirect
// (documentação oficial: "o comprador volta pela redirect_url com
// receipt_url, order_nsu, slug, capture_method e transaction_nsu"), os
// mesmos dois dados que consultarStatusPagamento exige e que, até aqui, só
// vinham pelo webhook -- que pode nunca chegar (varredura 31/12/2026, item
// 2: a rede de segurança de reconciliarPedidosPendentes falhava justamente
// nesse caso, por nunca ter slug nenhum pra usar). Guarda o slug e já tenta
// confirmar o pagamento na hora, sem esperar o webhook nem a reconciliação
// de 15 em 15 min.
// Só aprova quando confirmado -- nunca marca 'rejected' aqui: diferente do
// webhook (que só chega pra um evento "paid" ou "payment_failed" já
// definido), chegar nessa página não prova pagamento recusado, só falta de
// confirmação ainda (pode ser Pix aguardando, por exemplo). Deixa a decisão
// de 'rejected' pro webhook/reconciliação, que já cobrem esse caso.
app.post('/api/pedido/:preferenceId/retorno-pagamento', formularioLimiter, asyncHandler(async (req, res) => {
  if (!pool) return res.sendStatus(200);
  const orderNsu = req.params.preferenceId;
  const { transaction_nsu, slug } = req.body || {};
  if (slug) {
    await pool.query('UPDATE orders SET payment_slug = $1 WHERE preference_id = $2 AND payment_slug IS NULL', [slug, orderNsu])
      .catch((err) => console.error('Slug do pagamento não ficou guardado no pedido (retorno-pagamento):', err.message));
  }
  try {
    const status = await consultarStatusPagamento({ orderNsu, transactionNsu: transaction_nsu, slug });
    await tentarAprovarPedidoComStatus(orderNsu, transaction_nsu, status);
  } catch (err) {
    console.error('Erro ao confirmar pagamento na volta do checkout:', err);
    Sentry.captureException(err, { extra: { origem: 'retorno-pagamento', orderNsu } });
  }
  res.sendStatus(200);
}));

app.post('/api/finalizar/consultar', formularioLimiter, asyncHandler(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const pedido = await pedidoParaFinalizar(req.body?.token);
  if (!pedido) return res.status(404).json({ error: PEDIDO_NAO_ENCONTRADO });
  // Só o necessário pra conferir a compra: nada de endereço, telefone ou CPF.
  res.json({
    pedido: pedido.id,
    pago: pedido.status === 'approved',
    // Primeira compra: com o e-mail, o cupom de 5% sai sozinho na aprovação.
    cupom: !!pedido.free_gift && !pedido.customer_email,
    nome: nomeParaMensagem(pedido.customer_name) === SEM_NOME ? '' : nomeParaMensagem(pedido.customer_name),
    itens: (pedido.items || []).map((i) => ({ nome: i.title, quantidade: i.quantity, preco: Number(i.unit_price) })),
    frete: Number(pedido.shipping_cost) || 0,
    total: Number(pedido.total)
  });
}));

app.post('/api/finalizar/documento', formularioLimiter, asyncHandler(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const pedido = await pedidoParaFinalizar(req.body?.token);
  if (!pedido || !pedido.link_pagamento) return res.status(404).json({ error: PEDIDO_NAO_ENCONTRADO });
  if (pedido.status === 'approved') return res.status(409).json({ error: 'Este pedido já foi pago. Obrigado!' });
  if (typeof req.body?.documento !== 'string' || !documentoValido(req.body.documento)) {
    return res.status(400).json({ error: 'Digite um CPF válido.' });
  }
  // E-mail é opcional: serve pro cupom de 5% da primeira compra e a confirmação.
  const email = typeof req.body?.email === 'string' ? req.body.email.trim() : '';
  if (email && (email.length > 120 || !/^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]{2,}$/.test(email))) {
    return res.status(400).json({ error: 'Confira o e-mail, ou deixe em branco.', campo: 'email' });
  }
  await pool.query(`UPDATE orders SET customer_cpf = $1, customer_email = COALESCE($3, customer_email) WHERE id = $2 AND status <> 'approved'`, [documentoNormalizado(req.body.documento), pedido.id, email || null]);
  res.json({ link: pedido.link_pagamento });
}));

// Avaliações de clientes (estilo Google: nome, nota de 1-5, comentário).
// Toda avaliação nova entra como "pending" e só aparece no site depois de
// aprovada manualmente — evita comentário falso de concorrente ou spam.
const LINHAS_PRODUTO = ['Tradicional', 'Especial', 'Drip Coffee'];

app.post('/api/avaliacoes', formularioLimiter, async (req, res) => {
  try {
    if (!pool) return res.status(500).json({ error: 'Banco de dados não configurado.' });
    const nome = String(req.body?.nome || '').trim().slice(0, 100);
    const nota = Math.round(Number(req.body?.nota));
    const comentario = String(req.body?.comentario || '').trim().slice(0, 600);
    const produto = String(req.body?.produto || '').trim();

    if (!nome || !(nota >= 1 && nota <= 5) || !LINHAS_PRODUTO.includes(produto)) {
      return res.status(400).json({ error: 'Preencha nome, nota (1 a 5) e qual produto comprou.' });
    }

    await pool.query(
      'INSERT INTO reviews (customer_name, rating, comment, product_line) VALUES ($1, $2, $3, $4)',
      [nome, nota, comentario || null, produto]
    );
    res.json({ ok: true, message: 'Recebemos sua avaliação! Ela vai aparecer no site assim que for revisada.' });
  } catch (err) {
    console.error('Erro ao salvar avaliação:', err);
    res.status(500).json({ error: 'Não foi possível enviar sua avaliação.' });
  }
});

// Avaliações já aprovadas, públicas — usadas na seção "O que dizem sobre a gente".
app.get('/api/avaliacoes', asyncHandler(async (req, res) => {
  if (!pool) return res.json([]);
  const { rows } = await pool.query(
    `SELECT customer_name, rating, comment, product_line, created_at FROM reviews
     WHERE status = 'approved' ORDER BY created_at DESC LIMIT 30`
  );
  res.json(rows);
}));

// Formulário "avise-me" do site: captura contato de quem visitou mas ainda
// não comprou, pra dar pra reengajar depois (novidade de torra, promoção).
// E-mail é a chave única — reenviar o formulário com o mesmo e-mail não
// duplica linha nem manda o e-mail de boas-vindas de novo.
app.post('/api/newsletter', formularioLimiter, async (req, res) => {
  try {
    if (!pool) return res.status(500).json({ error: 'Banco de dados não configurado.' });
    const nome = String(req.body?.nome || '').trim().slice(0, 100);
    const email = String(req.body?.email || '').trim().toLowerCase().slice(0, 200);
    const telefone = String(req.body?.telefone || '').trim().slice(0, 30);

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: 'Informe um e-mail válido.' });
    }

    const { rows } = await pool.query(
      'INSERT INTO leads (name, email, phone) VALUES ($1, $2, $3) ON CONFLICT (email) DO NOTHING RETURNING id',
      [nome || null, email, telefone || null]
    );
    // O contato já está salvo nesse ponto — se o envio do e-mail falhar (rede
    // instável, Resend fora do ar), isso não pode virar erro pro visitante,
    // que já teve o dado guardado com sucesso. Só loga pra investigar depois.
    if (rows.length > 0) {
      try {
        await enviarEmailBoasVindasLead({
          name: nome,
          email,
          blackFridayAtiva: blackFridayAtiva(),
          minimoCopo: BLACK_FRIDAY.minimoCopo,
          minimoFrete: BLACK_FRIDAY.minimoFrete
        });
      } catch (emailErr) {
        console.error('Contato salvo, mas falhou o e-mail de boas-vindas:', emailErr);
        Sentry.captureException(emailErr, { extra: { email, etapa: 'boas_vindas_lead' } });
      }
    }
    res.json({ ok: true, message: 'Prontinho! Você vai ficar sabendo das novidades em primeira mão.' });
  } catch (err) {
    console.error('Erro ao salvar contato:', err);
    res.status(500).json({ error: 'Não foi possível salvar seu contato agora.' });
  }
});

// Popup de cadastro na entrada do site (nome + telefone, sem e-mail) — quem
// se cadastra aqui e faz a primeira compra ganha 2 Drip Coffee de brinde em
// vez de 1 (conferido por telefone em /api/create-preference). Diferente do
// formulário "avise-me" do rodapé, que não dá direito a esse bônus.
app.post('/api/cadastro-popup', formularioLimiter, async (req, res) => {
  try {
    if (!pool) return res.status(500).json({ error: 'Banco de dados não configurado.' });
    const nome = String(req.body?.nome || '').trim().slice(0, 100);
    const telefone = String(req.body?.telefone || '').trim().slice(0, 30);
    const telefoneDigits = telefone.replace(/\D/g, '');
    const cepDigits = String(req.body?.cep || '').replace(/\D/g, '').slice(0, 8);

    if (!nome || telefoneDigits.length < 10) {
      return res.status(400).json({ error: 'Informe seu nome e um telefone válido com DDD.' });
    }

    // Evita duplicar o cadastro DO POPUP (reload da página, duplo toque no
    // botão, ou a pessoa preenchendo o popup de novo em outra visita) — sem
    // essa checagem, cada cópia vira uma linha própria em "leads" e a fila de
    // boas-vindas manda a mensagem automática uma vez por linha, ou seja,
    // a mesma pessoa recebe "boas-vindas" repetida no WhatsApp. Precisa ser
    // "cadastro_popup = true" (não qualquer linha com esse telefone) --
    // sem esse filtro, alguém que só preencheu o "avise-me" do rodapé
    // (telefone sem cadastro_popup nenhum) nunca conseguia o cadastro de
    // verdade no popup depois: a mensagem de sucesso prometia os 2 Drip
    // Coffee, mas a linha nunca era criada, e na primeira compra a pessoa
    // só ganhava 1 (ver brindeQuantidade em /api/create-preference).
    const { rows: jaCadastrado } = await pool.query(
      `SELECT 1 FROM leads WHERE cadastro_popup = true AND RIGHT(regexp_replace(phone, '\\D', '', 'g'), 11) = RIGHT($1, 11) AND created_at >= now() - interval '30 days' LIMIT 1`,
      [telefoneDigits]
    );
    if (jaCadastrado.length === 0) {
      await pool.query(
        'INSERT INTO leads (name, phone, cadastro_popup, cep) VALUES ($1, $2, true, $3)',
        [nome, telefone, cepDigits || null]
      );
    }
    res.json({ ok: true, message: 'Cadastro feito! Na sua primeira compra, você ganha 2 Drip Coffee de brinde.' });
  } catch (err) {
    console.error('Erro ao salvar cadastro do popup:', err);
    res.status(500).json({ error: 'Não foi possível salvar seu cadastro agora.' });
  }
});

// Checkout em 2 passos do carrinho (pedido do dono, 10/12/2026): chamado ao
// terminar o passo 1 (CEP + nome + telefone), antes da pessoa ver o passo 2
// (número/e-mail/CPF) -- guarda só um retrato de quem chegou até ali, caso
// ela saia sem finalizar. Dado bruto só: nenhuma mensagem automática de
// recuperação é enviada a partir daqui ainda (decisão separada, em aberto).
// Resposta sempre 200/204 mesmo em erro de validação -- o front chama isso
// com fetch().catch() sem nunca travar o avanço pro passo 2 por causa disso.
app.post('/api/carrinho-abandonado', formularioLimiter, async (req, res) => {
  try {
    if (!pool) return res.status(204).end();
    const nome = String(req.body?.nome || '').trim().slice(0, 100);
    const telefone = String(req.body?.telefone || '').trim().slice(0, 30);
    const cepDigits = String(req.body?.cep || '').replace(/\D/g, '').slice(0, 8);
    const itens = Array.isArray(req.body?.itens) ? req.body.itens.slice(0, 50) : [];
    const valor = Number(req.body?.valor);

    if (!nome || telefone.replace(/\D/g, '').length < 10) return res.status(204).end();

    await pool.query(
      'INSERT INTO carrinhos_abandonados (name, phone, cep, itens, valor) VALUES ($1, $2, $3, $4, $5)',
      [nome, telefone, cepDigits || null, JSON.stringify(itens), Number.isFinite(valor) ? valor : null]
    );
    res.status(204).end();
  } catch (err) {
    console.error('Erro ao salvar carrinho abandonado (não afeta o checkout):', err);
    res.status(204).end();
  }
});

module.exports = {
  melhorEnvioOAuthState,
  assinaturaWebhookValida,
  LINHAS_PRODUTO,
};
