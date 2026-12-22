require('./instrument');
require('dotenv').config();
const Sentry = require('@sentry/node');
const express = require('express');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const { pool, initDb } = require('./db');
const admin2fa = require('./admin-2fa');
const { calcularFrete, limparCep, inserirNoCarrinho, comprarEtiquetas, gerarEtiquetas, imprimirEtiquetas, rastrearEtiquetas } = require('./shipping');
const { criarLinkPagamento, consultarStatusPagamento } = require('./infinitepay');
const { enviarEmailNovoPedido, enviarEmailConfirmacaoCliente, enviarEmailRastreio, enviarEmailBoasVindasLead } = require('./email');
const { CATEGORIES, PRODUCTS } = require('./products');
const { agendarBackupDiario } = require('./backup');
const {
  iniciarWhatsApp, enviarMensagemWhatsApp, enviarImagemWhatsApp,
  enviarTemplateWhatsApp: enviarTemplateWhatsAppMeta, textoDoTemplateWhatsApp, templateAprovadoWhatsApp,
  definirHandlerMensagem, processarWebhookRecebido,
  getStatusConexao: getStatusWhatsApp,
  executarEmFilaPorTelefone
} = require('./whatsapp-oficial');
const { responderMensagem, salvarMensagem, salvarRespostaAssistente, responderDono, dividirEmPartes, limparDelimitador } = require('./whatsapp-ia');
const crypto = require('crypto');

const app = express();
app.disable('x-powered-by'); // não entrega "Express" de graça pra quem for reconhecer a stack
app.set('trust proxy', 1); // Railway/Render terminam HTTPS num único proxy; "true" confiaria em qualquer X-Forwarded-For e quebra o rate limit por IP

// CORS aberto (sem origin definida) deixava qualquer site na internet chamar
// nossa API — inclusive /api/create-preference, que cria pedido de verdade
// na InfinitePay. Restringe só ao próprio site (+ o domínio do próprio painel
// admin, que roda aqui no backend, + localhost, usado em testes).
// Importante: nunca chamar o callback com Error — isso derruba a requisição
// inteira com 500 (inclusive submits de formulário same-origin, que nem
// passam por CORS de verdade). callback(null, false) só omite o cabeçalho,
// que é o suficiente pra bloquear leitura via JS de outra origem.
const ORIGENS_PERMITIDAS = [
  'https://cafesograos.com.br',
  'https://www.cafesograos.com.br',
  'https://cafesograos-backend-production.up.railway.app',
  /^http:\/\/localhost(:\d+)?$/,
  /^http:\/\/127\.0\.0\.1(:\d+)?$/
];
app.use(cors({
  origin(origin, callback) {
    const permitido = !origin || ORIGENS_PERMITIDAS.some((o) => (o instanceof RegExp ? o.test(origin) : o === origin));
    callback(null, permitido);
  }
}));
// Guarda o corpo bruto da requisição (antes do parse) só pra poder validar a
// assinatura HMAC do webhook do WhatsApp (ver abaixo) — o hash da Meta é
// calculado em cima dos bytes originais, reserializar o JSON já parseado
// pode não bater byte a byte.
app.use(express.json({ verify: (req, res, buf) => { req.rawBody = buf; } }));
app.use(express.static('public')); // ícone do painel admin (favicon / apple-touch-icon)

// CSP mapeada só pro que o painel admin realmente usa: estilo inline (todo
// <style> do layout), onclick inline (script-src-attr, nunca script-src —
// assim uma injeção de <script> continua bloqueada mesmo com os onclick
// existentes liberados) e a fonte do Fontshare (CSS em api., arquivos em
// cdn.). Sem isso o painel quebraria (fonte some, botão de refresh para
// de funcionar); com isso, uma injeção de HTML/JS externo continua bloqueada.
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "script-src-attr 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline' https://api.fontshare.com",
  "font-src 'self' https://cdn.fontshare.com",
  "img-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'none'"
].join('; ');

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  // Header (não meta tag) pra cobrir TODA resposta desde a primeira requisição —
  // inclusive o CSS do Fontshare carregado no <head> do painel admin antes de
  // qualquer <meta> ser processada, que senão sairia com a URL completa (com
  // ?senha=...) no Referer pro CDN de fontes.
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', CSP);
  res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=(), payment=()');
  next();
});

const SITE_URL = process.env.SITE_URL || 'https://www.cafesograos.com.br';
// URL pública do próprio backend — usada pro webhook da InfinitePay quando
// não tem um "req" de verdade à mão (ex.: pedido criado pela IA do WhatsApp,
// fora de uma requisição HTTP). RAILWAY_PUBLIC_DOMAIN é injetado sozinho pelo Railway.
const BACKEND_URL = process.env.RAILWAY_PUBLIC_DOMAIN
  ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}`
  : 'https://cafesograos-backend-production.up.railway.app';
// Único ponto de configuração da regra de frete grátis — mudar um valor
// aqui reflete sozinho em /api/config (consumido pelo carrinho e pelos
// textos do site) e em limiteFreteGratisParaCep() (usado no checkout de
// verdade). Os três valores abaixo são os que já estavam valendo antes
// desta refatoração (não foram alterados): Araraquara R$100, resto de SP
// R$300, Brasil inteiro R$500.
const FRETE_GRATIS = {
  faixas: [
    { escopo: 'araraquara-regiao', minimo: 100.00 },
    { escopo: 'SP', minimo: 300.00 },
    { escopo: 'BR', minimo: 500.00 }
  ]
};
function freteGratisMinimo(escopo) {
  return FRETE_GRATIS.faixas.find((f) => f.escopo === escopo).minimo;
}

// Regra da Black Friday 2026 (manual do Gustavo, 26/11/2026 — aprovado pelo
// dono). Horários com o fuso -03:00 escrito na própria string: Date.parse
// interpreta o offset certo não importa o fuso do servidor (Railway roda em
// UTC) nem do navegador de quem acessa, então nunca precisa converter nada
// na mão — ver nota do dono sobre não entender UTC.
const BLACK_FRIDAY = {
  inicio: '2026-11-27T00:00:00-03:00',
  fimNormal: '2026-11-29T23:59:59-03:00',
  fimProrrogacao: '2026-11-30T02:00:00-03:00',
  minimoCopo: 150.00,
  minimoFrete: 170.00,
  minimoAmbos: 300.00
};
// 'antes' | 'ativo' | 'prorrogacao' | 'depois' — "ativo" e "prorrogacao" são
// as duas fases em que a oferta vale de verdade (preço, frete, copo); as
// outras duas não.
function blackFridayFase() {
  const agora = Date.now();
  if (agora < Date.parse(BLACK_FRIDAY.inicio)) return 'antes';
  if (agora <= Date.parse(BLACK_FRIDAY.fimNormal)) return 'ativo';
  if (agora <= Date.parse(BLACK_FRIDAY.fimProrrogacao)) return 'prorrogacao';
  return 'depois';
}
function blackFridayAtiva() {
  const fase = blackFridayFase();
  return fase === 'ativo' || fase === 'prorrogacao';
}
// Regra aprovada (não é engano): copo sozinho de R$150 a R$170, frete grátis
// sozinho de R$170 a R$300, os dois juntos só a partir de R$300 — a faixa
// R$170-R$300 fica só com o frete, sem o copo.
function blackFridayBeneficios(subtotal) {
  // Arredonda pro centavo antes de comparar com os limites — subtotal vem de
  // soma de preços (reduce), que pode cair em algo tipo 149.99999999999997
  // por erro de ponto flutuante mesmo quando o valor "de verdade" é R$150,00
  // em cima da linha exata de um limite.
  const valor = Number((Number(subtotal) || 0).toFixed(2));
  return {
    copo: (valor >= BLACK_FRIDAY.minimoCopo && valor < BLACK_FRIDAY.minimoFrete) || valor >= BLACK_FRIDAY.minimoAmbos,
    freteGratis: valor >= BLACK_FRIDAY.minimoFrete
  };
}

// Decide se o copo de brinde da Black entra pra esse subtotal (ver
// blackFridayBeneficios) e já devolve o produto do catálogo + o peso extra
// dele em kg — único lugar que decide isso, usado pelo checkout do site,
// pela prévia de frete e pela criação real do pedido da IA do WhatsApp, pra
// nunca divergirem sobre se o copo entra ou quanto peso ele soma (a prévia
// de frete em especial precisa bater com o peso do pedido real, senão o
// frete cotado na conversa diverge do cobrado depois).
function copoBlackFridayParaSubtotal(subtotalCatalogo) {
  if (!blackFridayAtiva() || !blackFridayBeneficios(subtotalCatalogo).copo) return { produto: null, pesoExtraKg: 0 };
  const produto = PRODUCTS.find((p) => p.id === 'copo-termico-350');
  if (!produto) {
    // Mesmo cuidado do brinde de boas-vindas: se o id mudar no catálogo, o
    // copo não pode sumir em silêncio.
    console.warn('[blackFriday] Produto de brinde "copo-termico-350" não encontrado no catálogo — copo da Black não foi incluído.');
    return { produto: null, pesoExtraKg: 0 };
  }
  return { produto, pesoExtraKg: (produto.pesoGramas || 30) / 1000 };
}

// Info da Black Friday pro prompt da IA do WhatsApp (ver montarSystemPrompt
// em whatsapp-ia.js) — só o que ela precisa pra explicar a promoção certo.
// Único lugar que monta esse objeto, repassado pelas duas chamadas de
// responderMensagem (atendimento real e simulador de teste em
// /admin/whatsapp/testar-ia) pra nunca os dois mostrarem textos diferentes
// sobre a Black. Todo valor que pode mudar de config (incluindo o limite
// pros dois benefícios juntos) vem do mesmo BLACK_FRIDAY que
// blackFridayBeneficios usa — só a data pública (texto fixo no prompt, ver
// blocoBlackFriday) não vem daqui, porque o texto pro cliente usa a data
// divulgada, não a prorrogação técnica de BLACK_FRIDAY.fimProrrogacao.
function blackFridayInfoParaPrompt() {
  return {
    ativa: blackFridayAtiva(),
    minimoCopo: BLACK_FRIDAY.minimoCopo,
    minimoFrete: BLACK_FRIDAY.minimoFrete,
    minimoAmbos: BLACK_FRIDAY.minimoAmbos
  };
}

// As 2 únicas imagens que a ferramenta enviar_imagem_promocional da IA pode
// mandar (ver TOOL_IMAGEM_PROMOCIONAL em whatsapp-ia.js) — de propósito um
// mapa fixo, nunca uma URL vinda do modelo. Arquivos publicados em
// public/promo/ (servidos estático, ver express.static('public') acima).
const IMAGENS_PROMOCIONAIS = {
  copo: { url: `${BACKEND_URL}/promo/black-friday-copo.jpg`, legenda: 'Copo Café Só Grãos de brinde na Black Friday! 🎁' },
  faixas: { url: `${BACKEND_URL}/promo/black-friday-faixas.jpg`, legenda: 'Nossa Black Friday: quanto mais você leva, mais benefício ganha!' }
};

async function enviarImagemPromocionalViaAtendimento(telefone, imagem) {
  const escolhida = IMAGENS_PROMOCIONAIS[imagem];
  if (!escolhida) throw new Error(`Imagem promocional desconhecida: ${imagem}`);
  await enviarImagemWhatsApp(telefone, escolhida.url, escolhida.legenda);
}

const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;

// Frete grátis acima do valor mínimo vale só pra São Paulo — a faixa de CEP
// do estado (01000-000 a 19999-999) é fixa e pública, não precisa de consulta
// externa. Calculado no servidor (nunca a partir do que o cliente informa)
// pra ninguém conseguir digitar um estado falso e ganhar frete grátis fora de SP.
function cepEhSP(cep) {
  const digitos = String(cep || '').replace(/\D/g, '');
  if (digitos.length < 5) return false;
  const prefixo = Number(digitos.slice(0, 5));
  return prefixo >= 1000 && prefixo <= 19999;
}

// Araraquara/SP tem limite de frete grátis mais baixo (R$100) que o resto do
// estado (R$300) — regra do dono, já usada antes só na conversa da IA do
// WhatsApp (que perguntava no chat em vez de olhar o CEP). Faixa 14800-14814
// confirmada ao vivo via ViaCEP (buscas por rua em Araraquara só retornaram
// CEPs nesse intervalo; 14815 já é Ibaté e 14820 já é Américo Brasiliense,
// cidades vizinhas) — mesmo princípio do cepEhSP: calculado só a partir do
// CEP, nunca de cidade/estado que o cliente informa.
function cepEhAraraquara(cep) {
  const digitos = String(cep || '').replace(/\D/g, '');
  if (digitos.length < 5) return false;
  const prefixo = Number(digitos.slice(0, 5));
  return prefixo >= 14800 && prefixo <= 14814;
}

// Valor mínimo de compra pra frete grátis num CEP — o mais baixo que a
// pessoa consegue alcançar ali (Araraquara < resto de SP < Brasil inteiro,
// que vale pra qualquer lugar). Usado tanto pra decidir frete grátis quanto
// pra mostrar "faltam R$X" na barra de progresso do carrinho, sem duplicar
// a regra em dois lugares.
function limiteFreteGratisParaCep(cep) {
  if (blackFridayAtiva()) return BLACK_FRIDAY.minimoFrete;
  if (cepEhAraraquara(cep)) return freteGratisMinimo('araraquara-regiao');
  if (cepEhSP(cep)) return freteGratisMinimo('SP');
  return freteGratisMinimo('BR');
}

// Único lugar que decide se um pedido ganha frete grátis — usado no cálculo
// exibido no carrinho, no checkout público, no painel do vendedor e no
// fechamento de pedido pela IA do WhatsApp, pra nunca os quatro lugares
// decidirem coisas diferentes pro mesmo CEP/subtotal.
function freteGratisParaCep(cep, subtotal) {
  if (blackFridayAtiva()) return blackFridayBeneficios(subtotal).freteGratis;
  return Number(subtotal) >= limiteFreteGratisParaCep(cep);
}

// Subtotal de verdade dos itens do pedido (já com desconto, cada item
// arredondado pro centavo) — usado como valor segurado na cotação de frete,
// pra bater com o que a etiqueta real vai segurar depois (order.total -
// shipping_cost). Recebe "itensParaPedido" (mesmo array que vira line_items)
// em vez de um subtotal agregado + percentual: aplicar o desconto só na soma
// agregada (ex. subtotalCatalogo * (1 - desconto/100)) divergia alguns
// centavos do total real, porque o total real soma cada item já arredondado
// individualmente pro centavo (ver "unit_price: Number((produto.preco *
// (1 - descontoPercent/100)).toFixed(2))" acima) — somando os itens já
// arredondados aqui, o resultado bate exatamente com "total" mais abaixo.
function subtotalComDescontoAplicado(itensParaPedido) {
  return Number(itensParaPedido.reduce((soma, i) => soma + i.unit_price * i.quantity, 0).toFixed(2));
}

// Limita a rota que cria pagamento de verdade (InfinitePay) — mais apertado
// porque cada chamada gera um pedido real no banco, pra um IP não conseguir
// poluir o painel de pedidos nem abusar da criação de links de pagamento.
const checkoutLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Muitas requisições. Tente novamente em alguns minutos.' }
});

// Calcular frete (Melhor Envio) é só consulta, sem custo nem registro criado —
// mais generoso que o checkout porque é normal testar vários CEPs/quantidades
// antes de fechar o pedido. Tinha o mesmo limite apertado do checkout antes,
// e um cliente testando frete algumas vezes já esgotava a cota de quem for
// finalizar a compra depois, no mesmo IP.
const freteLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Muitas requisições. Tente novamente em alguns minutos.' }
});

// Avaliação e newsletter só gravam no nosso próprio banco (sem custo de API
// externa) — não tem por que competir pelo mesmo limite apertado do checkout.
const formularioLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Muitas requisições. Tente novamente em alguns minutos.' }
});

// Webhook da InfinitePay — mais folgado que o checkoutLimiter porque o
// provedor pode reenviar a mesma notificação várias vezes, e cada chamada
// gera uma consulta de confirmação na API deles.
const webhookLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 200,
  standardHeaders: true,
  legacyHeaders: false
});

// Trava bruteforce de senha — só na rota que recebe a senha (POST
// /admin/login), não em todo /admin/*. Antes esse limite (60 a cada 15 min)
// valia pra qualquer requisição do painel já logado, e cada clique numa
// caixinha "já dei entrada"/"já entrei em contato" recarrega a página
// inteira (1 GET + 1 POST) — uso normal esbarrava no limite de brute-force
// sem nenhuma tentativa de senha de verdade estar rolando.
const adminLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: 'Muitas tentativas. Tente novamente em alguns minutos.'
});
// Teto bem mais folgado pro painel já autenticado — é só rede de segurança
// contra script correndo solto, não brute-force (quem chega aqui já tem
// sessão válida, que exige a senha correta pra existir).
const adminAutenticadoLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 1000,
  standardHeaders: true,
  legacyHeaders: false
});
app.use('/admin', adminAutenticadoLimiter);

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
app.get('/api/produtos', (req, res) => {
  res.json({ categories: CATEGORIES, products: PRODUCTS });
});

// Configuração pública consumida pelo frontend (barra do topo, popups,
// carrinho) pra nunca ter os valores de frete grátis digitados direto numa
// página — só esse endpoint sabe os números de verdade (FRETE_GRATIS acima).
app.get('/api/config', (req, res) => {
  res.json({
    freteGratis: FRETE_GRATIS,
    blackFriday: { ...BLACK_FRIDAY, fase: blackFridayFase() }
  });
});

// Calcula o frete (Melhor Envio) a partir do CEP de destino e peso total do carrinho (kg).
// Se o subtotal do carrinho já bater o mínimo do frete grátis, zera o valor
// (mas mantém o prazo real) — mesma regra aplicada de novo, com autoridade,
// em /api/create-preference na hora de fechar o pedido.
// Bloqueia só essa rota (não o site todo) pra clientes que se identificam
// como "curl" — nenhum navegador de verdade manda esse User-Agent, só
// scripts. Depois do bloqueio por IP ter saído errado (o IP aparecia na
// cadeia de proxy de toda requisição vinda da mesma região da Railway,
// não só do script), isso fica restrito a essa rota específica de propósito,
// pra nunca mais arriscar derrubar o site inteiro por engano.
function pareceScript(req) {
  return /^curl\//i.test(String(req.headers['user-agent'] || ''));
}

// Bloqueia ANTES do rate limiter (não depois) — o script insistiu tanto que
// sozinho esgotava a cota de 15 min, e como o IP dele aparentemente é
// compartilhado (CGNAT da operadora regional) com clientes de verdade
// tentando calcular frete de verdade, isso derrubava o cálculo de frete pra
// gente real na mesma faixa de IP. Bloqueando antes do freteLimiter, o
// script nunca chega a consumir a cota de quem é de verdade.
function bloquearScript(req, res, next) {
  if (pareceScript(req)) {
    console.warn(`[bloqueado] User-Agent de script em /api/calcular-frete: "${req.headers['user-agent']}"`);
    return res.status(403).json({ error: 'Acesso bloqueado.' });
  }
  next();
}

app.post('/api/calcular-frete', bloquearScript, freteLimiter, async (req, res) => {
  try {
    const { cep, pesoKg, subtotal } = req.body;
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

// Validação padrão de CPF (dígitos verificadores) — recusa também sequências
// óbvias tipo "00000000000". Garante um documento de verdade antes de
// salvar: é o CPF do destinatário que a Melhor Envio exige pra emitir a
// etiqueta de envio depois.
function cpfValido(cpf) {
  cpf = String(cpf || '').replace(/\D/g, '');
  if (cpf.length !== 11 || /^(\d)\1{10}$/.test(cpf)) return false;
  let soma = 0;
  for (let i = 0; i < 9; i++) soma += parseInt(cpf[i], 10) * (10 - i);
  let resto = (soma * 10) % 11;
  if (resto === 10 || resto === 11) resto = 0;
  if (resto !== parseInt(cpf[9], 10)) return false;
  soma = 0;
  for (let i = 0; i < 10; i++) soma += parseInt(cpf[i], 10) * (11 - i);
  resto = (soma * 10) % 11;
  if (resto === 10 || resto === 11) resto = 0;
  return resto === parseInt(cpf[10], 10);
}

// CNPJ é opcional (só quem quer nota fiscal de empresa preenche), mas
// validamos o dígito verificador do mesmo jeito que o CPF -- é um campo que
// vai direto pra um documento fiscal depois, então um erro de digitação
// aqui vira dor de cabeça real lá na frente, não só um detalhe cosmético.
function cnpjValido(cnpj) {
  cnpj = String(cnpj || '').replace(/\D/g, '');
  if (cnpj.length !== 14 || /^(\d)\1{13}$/.test(cnpj)) return false;
  const calcDigito = (base, pesos) => {
    const soma = pesos.reduce((acc, peso, i) => acc + parseInt(base[i], 10) * peso, 0);
    const resto = soma % 11;
    return resto < 2 ? 0 : 11 - resto;
  };
  const pesos1 = [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];
  const digito1 = calcDigito(cnpj, pesos1);
  if (digito1 !== parseInt(cnpj[12], 10)) return false;
  const pesos2 = [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];
  const digito2 = calcDigito(cnpj, pesos2);
  return digito2 === parseInt(cnpj[13], 10);
}

// Estrangeiro morando no Brasil não tem CPF — usa o número do passaporte
// como documento (é o que os Correios/Melhor Envio aceitam pra declaração
// de conteúdo e desalfandegamento, não só CPF/CNPJ). Documento de 11 dígitos
// passa pela validação de CPF normal; qualquer outra coisa (letras, outro
// tamanho) é tratado como passaporte, só com uma checagem solta de tamanho.
function documentoValido(valor) {
  const digits = String(valor || '').replace(/\D/g, '');
  if (digits.length === 11) return cpfValido(digits);
  const texto = String(valor || '').trim();
  return texto.length >= 5 && texto.length <= 20;
}
// Devolve o documento como deve ser guardado: CPF vira só dígitos (como
// sempre foi), passaporte fica como foi digitado (pode ter letra).
function documentoNormalizado(valor) {
  const digits = String(valor || '').replace(/\D/g, '');
  return digits.length === 11 ? digits : String(valor || '').trim().toUpperCase();
}

// Telefone no formato que a InfinitePay aceita (+55 e só os dígitos do
// DDD+número). Sem isso, quem digita o telefone já com o "55" na frente
// (comum ao copiar de uma conversa do WhatsApp, ex.: "+55 16 99999-8888")
// acabava com o "55" duplicado ("+5555169999988") e a InfinitePay recusava
// o link inteiro com "not a valid phone number" — foi o que aconteceu com
// o primeiro pedido que o João tentou gerar no painel de vendedor.
function telefoneParaE164(telefoneRaw) {
  let digitos = String(telefoneRaw || '').replace(/\D/g, '');
  if ((digitos.length === 12 || digitos.length === 13) && digitos.startsWith('55')) {
    digitos = digitos.slice(2);
  }
  if (digitos.length < 10 || digitos.length > 11) return null;
  return '+55' + digitos;
}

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

// Cria um link de pagamento a partir dos itens do carrinho + dados de entrega,
// salva o pedido no banco e devolve o link (init_point) para o checkout da InfinitePay.
app.post('/api/create-preference', checkoutLimiter, async (req, res) => {
  try {
    const { items } = req.body;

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
      return res.status(400).json({ error: 'CNPJ inválido.' });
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
      // Limite de 1 uso do MESMO cupom por CPF (pedido pending/approved/
      // rejected já existente com esse par) — a trava de verdade é o índice
      // único idx_orders_influencer_coupon_cpf_v2 (ver db.js, inclui 'rejected'
      // pelo mesmo motivo explicado lá); esta consulta só evita o caso comum
      // sem precisar lidar com erro de corrida na maioria das vezes, mesmo
      // raciocínio do cupom de boas-vindas logo abaixo.
      const { rows: cupomJaUsado } = await pool.query(
        `SELECT 1 FROM orders WHERE influencer_coupon_id = $1 AND customer_cpf = $2 AND status IN ('pending', 'approved', 'rejected') LIMIT 1`,
        [cuponsEncontrados[0].id, cpfDigits]
      );
      if (cupomJaUsado.length) {
        return res.status(400).json({ error: 'Este cupom já foi usado nesse CPF.', campo: 'cupom', codigo: 'cupom_usado' });
      }
      influencerCoupom = cuponsEncontrados[0];
    }

    // Preço, nome e peso sempre vêm do catálogo do servidor — nunca do que o
    // cliente mandou — pra ninguém conseguir pagar um valor diferente do real.
    const itensValidados = items.map((item) => {
      const produto = PRODUCTS.find((p) => p.id === item.id);
      if (!produto) throw new Error(`Produto inválido: ${item.id}`);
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

    const line_items = itensParaPedido.map((i) => ({ ...i, currency_id: 'BRL' }));

    let pesoTotalKg = itensValidados.reduce(
      (sum, { produto, quantity }) => sum + ((produto.pesoGramas || 300) * quantity) / 1000,
      0
    );
    if (brindeProduto) pesoTotalKg += ((brindeProduto.pesoGramas || 400) * brindeQuantidade) / 1000;
    pesoTotalKg += pesoCopoBlackKg;

    // Sempre cotamos, mesmo quando o frete grátis vai zerar o valor cobrado do
    // cliente — o pacote ainda precisa ser enviado por alguma transportadora
    // de verdade, e sem cotar aqui não sobrava id de serviço nenhum pra
    // comprar a etiqueta desses pedidos depois.
    const freteGratis = freteGratisParaCep(entrega.cep, subtotalCatalogo);
    // Seguro cotado aqui precisa bater com o que a etiqueta de verdade vai
    // usar depois (order.total - shipping_cost, já com cupom aplicado) —
    // diferente do subtotalCatalogo de cima, que é de propósito SEM
    // desconto (decide só a faixa de frete grátis).
    const subtotalComDesconto = subtotalComDescontoAplicado(itensParaPedido);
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

    res.json({ init_point: initPoint });
  } catch (err) {
    console.error('Erro ao criar link de pagamento:', err);
    Sentry.captureException(err, { extra: { origem: 'create-preference' } });
    res.status(500).json({ error: 'Erro ao criar pagamento.' });
  }
});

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

// Compara o que a InfinitePay confirma como pago (status.amount, em
// centavos) com o total salvo do pedido (em reais) -- único lugar com essa
// régua (compara com "amount", o valor que pedimos pra cobrar na criação do
// link, nunca "paid_amount", o que o cliente efetivamente pagou; em
// parcelamento com taxa repassada ao cliente, paid_amount vem MAIOR que o
// total de propósito, e comparar com ele faria um pagamento aprovado de
// verdade nunca bater). Usado tanto pelo webhook quanto pela reconciliação
// automática (reconciliarPedidosPendentes mais abaixo) pra nunca divergir
// sobre o que conta como "bateu".
function valorPagoBateComTotal(status, total) {
  // Compara em centavos (21/12/2026): em reais, "55 - 54.99" dá
  // 0.00999... no computador e um pagamento 1 centavo menor passava como
  // certo (achado pelo teste automático em tests/regras.test.js).
  return Math.abs(Number(status.amount) - Number(total) * 100) < 0.5;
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
// mais de 30 min, usando só o order_nsu: a documentação oficial da
// InfinitePay confirma que o payment_check aceita e responde normalmente sem
// transaction_nsu/slug nesse caso. Limitado a PRAZO_DESISTENCIA_PENDING_DIAS
// pra não ficar pra sempre re-checando carrinho abandonado antigo.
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
      `SELECT preference_id, total, status, payment_id FROM orders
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
      // caso). Passar junto quando existe deixa a consulta mais precisa que
      // só order_nsu, que a própria documentação da InfinitePay diz não
      // bastar sozinho.
      const status = await consultarStatusPagamento({ orderNsu: pedido.preference_id, transactionNsu: pedido.payment_id || undefined });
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

// Painéis administrativos, todos atrás de login (ver requireAdmin mais abaixo).
function reais(v) {
  return 'R$ ' + Number(v).toFixed(2).replace('.', ',');
}
function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

// 08/12/2026: toda mensagem automática (template) que sai pra um cliente
// agora fica gravada no histórico da conversa, com role 'template' — antes
// o lead ficava marcado "já entrei em contato" mas a mensagem não aparecia
// em Conversas da IA, e a IA, quando o cliente respondia, não sabia o que
// tinha sido mandado pra ele. Role própria (e não 'assistant') de propósito:
// nenhuma regra que olha "a última resposta da IA" (retomar conversa, ritmo
// de resposta) passa a contar mensagem automática como se fosse a IA
// conversando. Avisos pro dono e pro João não entram (não são clientes).
// 18/12/2026: nome do cadastro vem de todo jeito ("LUCINEIA", "K A Z U H I T O",
// "Na", endereço no campo do nome) e ia assim pra mensagem. Arruma a
// maiúscula e, se não parecer nome, usa "cliente".
// Sem nome conhecido: todos os modelos de cliente começam com "Oi {{nome}}", e
// "Oi Cliente!" soa a robô. Com isso vira "Oi oi!" / "Oi oi, tudo bem?".
const SEM_NOME = 'oi';

// Nome de quem está na conversa, pelo cadastro ou pelo pedido mais recente.
// Compara os 11 últimos dígitos: a conversa vem com 55 e o cadastro quase
// sempre sem (antes comparava o número inteiro e quase nunca achava).
async function nomeDoTelefone(telefone) {
  const digitos = String(telefone || '').replace(/\D/g, '').slice(-11);
  if (digitos.length < 10) return '';
  const { rows } = await pool.query(
    `SELECT nome FROM (
       SELECT name AS nome, created_at, 1 AS ordem FROM leads WHERE RIGHT(regexp_replace(phone, '\\D', '', 'g'), 11) = $1
       UNION ALL
       SELECT customer_name, created_at, 2 FROM orders WHERE RIGHT(regexp_replace(customer_phone, '\\D', '', 'g'), 11) = $1
     ) n WHERE COALESCE(TRIM(nome), '') <> '' ORDER BY ordem, created_at DESC`,
    [digitos]
  );
  return rows.map((r) => r.nome).find((n) => nomeParaMensagem(n) !== SEM_NOME) || '';
}

// 21/12/2026: só usa o nome quando parece mesmo nome de gente. Endereço no
// campo de nome ("Conjunto D , Rua 3"), e-mail, empresa ou palavra de teste
// viram SEM_NOME, e a mensagem sai na versão "Oi, tudo bem?" (ver
// TEMPLATES_SEM_NOME). Recebe o nome completo, não só o primeiro.
const PALAVRAS_QUE_NAO_SAO_NOME = new Set(['cliente', 'conjunto', 'rua', 'avenida', 'av', 'alameda', 'travessa', 'rodovia', 'estrada',
  'condominio', 'condomínio', 'residencial', 'bloco', 'apto', 'apartamento', 'casa', 'sitio', 'sítio', 'fazenda', 'chacara', 'chácara',
  'empresa', 'ltda', 'loja', 'cafe', 'café', 'cafeteria', 'padaria', 'mercado', 'supermercado', 'emporio', 'empório', 'restaurante', 'bar',
  'escritorio', 'escritório', 'clinica', 'clínica', 'consultorio', 'consultório', 'hotel', 'pousada', 'igreja', 'escola', 'teste', 'trabalho',
  'sr', 'sra', 'dr', 'dra', 'senhor', 'senhora', 'dona', 'familia', 'família', 'pedido', 'comprador', 'compras', 'financeiro', 'contato']);
function nomeParaMensagem(nome) {
  const completo = String(nome || '').trim();
  if (/[\d@,;:/\\#()]/.test(completo)) return SEM_NOME;
  const primeiro = completo.split(/\s+/)[0] || '';
  if (primeiro.length < 3 || !/^[\p{L}'’-]+$/u.test(primeiro)) return SEM_NOME;
  if (PALAVRAS_QUE_NAO_SAO_NOME.has(primeiro.toLocaleLowerCase('pt-BR'))) return SEM_NOME;
  // Maiúscula no meio da palavra ("LVRegina", "ohnitipRegina"): não é nome
  // digitado normal. Tudo maiúsculo ("ANTONIO") continua valendo.
  if (primeiro !== primeiro.toLocaleUpperCase('pt-BR') && primeiro.split(/['’-]/).some((p) => /\p{Lu}/u.test(p.slice(1)))) return SEM_NOME;
  return primeiro.charAt(0).toLocaleUpperCase('pt-BR') + primeiro.slice(1).toLocaleLowerCase('pt-BR');
}

// 21/12/2026, pedido do dono: sem nome confiável, a mensagem sai como
// "Oi, tudo bem?" (cópia do modelo sem o nome), nunca "Oi oi" ou "Oi
// Conjunto". Enquanto a Meta não aprovar a cópia, a mensagem não sai.
const TEMPLATES_SEM_NOME = {
  boas_vindas_alberto_v3: 'boas_vindas_alberto_sem_nome_v1',
  lembrete_brinde_alberto_v1: 'lembrete_brinde_sem_nome_v1',
  confirmacao_pedido_v2: 'confirmacao_pedido_sem_nome_v1',
  feedback_pedido_cafe_v2: 'feedback_pedido_sem_nome_v1',
  lembrete_recompra_cafe_v2: 'lembrete_recompra_sem_nome_v1',
  followup_interesse_cliente_v2: 'followup_interesse_sem_nome_v1',
  cobranca_pagamento_pendente_v2: 'cobranca_pagamento_sem_nome_v1',
  lembrete_pagamento_ajuda_v1: 'lembrete_pagamento_sem_nome_v1',
  retomar_conversa_atendimento_v2: 'retomar_conversa_sem_nome_v1',
  pedido_enviado_rastreio_v1: 'pedido_enviado_sem_nome_v1'
};

async function enviarTemplateWhatsApp(telefone, nomeTemplate, parametros = {}) {
  if (parametros.nome_cliente !== undefined) {
    const nome = nomeParaMensagem(parametros.nome_cliente);
    if (nome === SEM_NOME) {
      const semNome = TEMPLATES_SEM_NOME[nomeTemplate];
      if (!semNome || !(await templateAprovadoWhatsApp(semNome))) {
        throw new Error(`sem nome confiável e o modelo sem nome de "${nomeTemplate}" ainda não está aprovado — mensagem não enviada`);
      }
      nomeTemplate = semNome;
      const { nome_cliente, ...resto } = parametros;
      parametros = resto;
    } else {
      parametros = { ...parametros, nome_cliente: nome };
    }
  }
  const resultado = await enviarTemplateWhatsAppMeta(telefone, nomeTemplate, parametros);
  try {
    let digitos = String(telefone || '').replace(/\D/g, '');
    if (digitos.length === 10 || digitos.length === 11) digitos = '55' + digitos;
    const internos = [OWNER_WHATSAPP_NUMBER, JOAO_FINANCEIRO_WHATSAPP_NUMBER]
      .map((n) => String(n || '').replace(/\D/g, '').slice(-11)).filter(Boolean);
    if (pool && digitos && !internos.includes(digitos.slice(-11))) {
      const texto = await textoDoTemplateWhatsApp(nomeTemplate, parametros)
        || `(mensagem automática "${nomeTemplate}")`;
      await pool.query(
        'INSERT INTO whatsapp_mensagens (phone, role, content, wamid, template_nome) VALUES ($1, $2, $3, $4, $5)',
        [digitos, 'template', texto, resultado?.messages?.[0]?.id || null, nomeTemplate]
      );
    }
  } catch (err) {
    console.error(`Template ${nomeTemplate} enviado, mas não consegui gravar no histórico:`, err.message);
  }
  return resultado;
}

// "Entregue"/"lida" embaixo da mensagem automática na conversa do painel.
// Mensagens anteriores a 19/12/2026 não têm esse acompanhamento.
function textoStatusEnvio(m) {
  if (m.role !== 'template' || !m.wamid) return '';
  const hora = (d) => new Date(d).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  if (m.lido_em) return ` · 👀 lida em ${hora(m.lido_em)}`;
  if (m.entregue_em) return ' · ✓✓ entregue';
  if (m.falhou_em) return ' · ❌ não entregue';
  return ' · ✓ enviada';
}

// 19/12/2026: avisa no WhatsApp que o pedido foi postado, com o código de
// rastreio (antes só ia por e-mail). Uma vez por código: "Reenviar e-mail" com
// o mesmo código não repete o WhatsApp; código corrigido manda de novo. Nunca
// lança erro — quem chama já salvou o rastreio.
async function avisarEnvioWhatsApp(order) {
  try {
    if (!pool || !order?.tracking_code || order.tracking_code === RETIRADA_MARCADOR) return;
    if (order.status !== 'approved' || order.shipping_origem === 'retirada') return;
    if (automacoesWhatsAppPausadas() || getStatusWhatsApp() !== 'conectado') return;
    const telefone = telefoneParaE164(order.customer_phone);
    if (!telefone || await estaDescadastradoWhatsApp(telefone)) return;
    const pode = order.canal_venda === 'site'
      || (await pool.query('SELECT 1 FROM whatsapp_consentimento_pedido WHERE telefone = $1', [telefone.replace(/\D/g, '').slice(-11)])).rows.length > 0
      || await clienteDentroDaJanela24h(telefone);
    if (!pode) {
      console.log(`[WhatsApp] Aviso de envio do pedido #${order.id} não enviado — sem autorização de WhatsApp.`);
      return;
    }
    if (!await templateAprovadoWhatsApp(WHATSAPP_TEMPLATES.pedido_enviado)) {
      console.log(`[WhatsApp] Aviso de envio do pedido #${order.id} não enviado — modelo ainda não aprovado pela Meta.`);
      return;
    }
    // Reserva antes de enviar: dois cliques seguidos não mandam duas vezes.
    const { rowCount } = await pool.query(
      'UPDATE orders SET whatsapp_envio_codigo = $1 WHERE id = $2 AND whatsapp_envio_codigo IS DISTINCT FROM $1',
      [order.tracking_code, order.id]
    );
    if (!rowCount) return;
    try {
      await enviarTemplateWhatsApp(telefone, WHATSAPP_TEMPLATES.pedido_enviado, {
        nome_cliente: order.customer_name || '',
        numero_pedido: order.id,
        transportadora: String(order.shipping_carrier || '').trim() || 'transportadora',
        codigo_rastreio: order.tracking_code
      });
      console.log(`WhatsApp de pedido enviado mandado pro pedido #${order.id}.`);
    } catch (err) {
      await pool.query('UPDATE orders SET whatsapp_envio_codigo = NULL WHERE id = $1 AND whatsapp_envio_codigo = $2', [order.id, order.tracking_code]);
      throw err;
    }
  } catch (err) {
    console.error(`Falha ao avisar o envio no WhatsApp (pedido #${order?.id}):`, err.message);
  }
}

// Renderiza uma linha de whatsapp_mensagens como uma ou mais "bolhas" de
// chat — a IA pode ter dividido a resposta em até 3 mensagens separadas
// (ver "MENSAGENS MÚLTIPLAS" no prompt, delimitador "|||"), salvo como uma
// linha só no histórico (a API da Anthropic exige alternância estrita
// user/assistant, então não dá pra salvar como várias linhas 'assistant'
// seguidas) — aqui é onde isso vira bolhas separadas, pra refletir fielmente
// o que o cliente realmente recebeu. Usada tanto no painel real de
// conversas quanto na tela de teste, pra nunca divergir uma da outra.
// m.midias (opcional): ids das fotos que o cliente mandou nessa mensagem;
// prefixoMidia é de onde servir ('/admin' ou '/vendedor').
function renderizarBolhasMensagem(m) {
  const partesBrutas = m.role === 'assistant' ? dividirEmPartes(m.content) : [m.content].filter(Boolean);
  const partes = partesBrutas.length > 0 ? partesBrutas : ['(mensagem vazia)'];
  const daLoja = m.role === 'assistant' || m.role === 'template';
  const ehTemplate = m.role === 'template';
  return partes.map((parte, i) => `
    <div style="align-self:${daLoja ? 'flex-end' : 'flex-start'};max-width:80%;">
      ${ehTemplate ? '<div class="pedido-detalhe" style="font-size:11px;margin-bottom:2px;text-align:right;">📨 Mensagem automática</div>' : ''}
      <div class="pedido-card" style="background:${ehTemplate ? '#5c4033' : (daLoja ? '#211714' : '#fff')};color:${daLoja ? '#fff' : '#211714'};padding:10px 14px;">
        ${escapeHtml(parte).replace(/\n/g, '<br>')}
        ${i === 0 && Array.isArray(m.midias) && m.midias.length ? `<div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:8px;">${m.midias.map((md) => { const url = `${m.prefixoMidia || '/admin'}/whatsapp/midia/${Number(md.id)}`; const mime = String(md.mime || ''); return mime.startsWith('audio/') ? `<audio controls preload="none" src="${url}" style="max-width:240px;"></audio>` : mime.startsWith('video/') ? `<video controls preload="metadata" src="${url}" style="max-width:240px;border-radius:8px;"></video>` : mime.startsWith('image/') ? `<a href="${url}" target="_blank" rel="noopener noreferrer"><img src="${url}" alt="foto do cliente" style="max-width:220px;max-height:220px;border-radius:8px;display:block;"></a>` : `<a href="${url}" target="_blank" rel="noopener noreferrer">📄 abrir arquivo</a>`; }).join('')}</div>` : ''}
      </div>
      ${i === partes.length - 1 ? `<div class="pedido-detalhe" style="font-size:11px;margin-top:2px;text-align:${daLoja ? 'right' : 'left'};">${escapeHtml(new Date(m.created_at).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' }))}${textoStatusEnvio(m)}</div>` : ''}
    </div>
  `).join('');
}

// Express 4 não captura erro/rejeição de rota async automaticamente — sem
// isso, uma falha inesperada (ex.: soluço de conexão com o banco) vira uma
// promise rejeitada sem handler, que derruba o processo inteiro (loja E
// painel, ao mesmo tempo) até o Railway reiniciar sozinho. Todo handler
// async sem try/catch próprio passa por aqui.
function asyncHandler(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

// Compara em tempo constante — "!==" direto vaza, por timing, quantos
// caracteres do início da senha o requisitante acertou (mais visível numa
// rota pública na internet do que pareceria à primeira vista).
function senhaCorreta(recebida) {
  if (!ADMIN_PASSWORD) return false;
  const hashRecebida = crypto.createHash('sha256').update(String(recebida ?? '')).digest();
  const hashEsperada = crypto.createHash('sha256').update(ADMIN_PASSWORD).digest();
  return crypto.timingSafeEqual(hashRecebida, hashEsperada);
}

// Login do painel: antes a senha ia em "?senha=..." em toda URL/link/form do
// admin — sobrava em log de acesso do Railway, no histórico do navegador e
// em qualquer link copiado. Agora é um login (POST) que gera um cookie de
// sessão assinado (HttpOnly, então nem JavaScript de uma eventual falha de
// XSS consegue ler; Secure, só viaja em HTTPS). Sem dependência nova: cookie
// é lido/escrito à mão, e a chave de assinatura deriva da própria senha do
// admin — não precisa de mais nenhuma variável de ambiente, e trocar a senha
// já invalida sozinho qualquer sessão antiga.
const SESSION_COOKIE = 'admin_sessao';
const SESSION_DURATION_MS = 12 * 60 * 60 * 1000; // 12h

function getCookie(req, nome) {
  const header = req.headers.cookie;
  if (!header) return null;
  const par = header.split(';').map((s) => s.trim()).find((s) => s.startsWith(nome + '='));
  return par ? decodeURIComponent(par.slice(nome.length + 1)) : null;
}

// "tipo" separa o cookie da sessão completa ('sessao') do cookie de meio de
// caminho ('pre': senha certa, falta o código do segundo fator) — a assinatura
// cobre o tipo, então um nunca vale pelo outro.
function assinarSessao(exp, { mfa = false, tipo = 'sessao', proximo } = {}) {
  const dados = { exp, tipo, mfa: !!mfa };
  if (proximo) dados.proximo = proximo;
  const payload = Buffer.from(JSON.stringify(dados)).toString('base64url');
  const assinatura = crypto.createHmac('sha256', ADMIN_PASSWORD || '').update(payload).digest('base64url');
  return `${payload}.${assinatura}`;
}

function lerSessao(cookieValue, tipoEsperado = 'sessao') {
  if (!ADMIN_PASSWORD || !cookieValue) return null;
  const partes = String(cookieValue).split('.');
  if (partes.length !== 2) return null;
  const [payload, assinatura] = partes;
  const assinaturaEsperada = crypto.createHmac('sha256', ADMIN_PASSWORD).update(payload).digest('base64url');
  const bufRecebido = Buffer.from(assinatura);
  const bufEsperado = Buffer.from(assinaturaEsperada);
  if (bufRecebido.length !== bufEsperado.length) return null;
  if (!crypto.timingSafeEqual(bufRecebido, bufEsperado)) return null;
  try {
    const dados = JSON.parse(Buffer.from(payload, 'base64url').toString());
    // Cookie antigo (antes do segundo fator) não tem "tipo": vale como sessão.
    const tipo = dados.tipo || 'sessao';
    if (tipo !== tipoEsperado) return null;
    if (typeof dados.exp !== 'number' || Date.now() >= dados.exp) return null;
    return { ...dados, tipo, mfa: dados.mfa === true };
  } catch {
    return null;
  }
}

function sessaoValida(cookieValue) {
  return !!lerSessao(cookieValue);
}

// ---------------------------------------------------------------------------
// Segundo fator (21/12/2026) — ver admin-2fa.js.
// Estado guardado na tabela admin_2fa e copiado em memória (um servidor só).
// Emergência: a variável ADMIN_2FA_DESLIGADO=sim no Railway desliga a
// exigência do código sem mexer no banco (ex.: perdeu o celular E os códigos
// de recuperação).
// ---------------------------------------------------------------------------
const PRE_COOKIE = 'admin_pre';
const PRE_DURACAO_MS = 5 * 60 * 1000;
let estado2faCache = null;

async function lerEstado2fa({ forcar = false } = {}) {
  if (!pool) return null;
  if (estado2faCache && !forcar) return estado2faCache;
  const { rows } = await pool.query('SELECT segredo, ativo, ultimo_passo, codigos_recuperacao, ativado_em FROM admin_2fa WHERE id = 1');
  estado2faCache = rows[0] || { ativo: false, segredo: null, codigos_recuperacao: [] };
  return estado2faCache;
}

async function segundoFatorExigido() {
  if (process.env.ADMIN_2FA_DESLIGADO === 'sim') return false;
  const estado = await lerEstado2fa();
  return !!(estado && estado.ativo);
}

// Trava de chute do código: depois de 10 códigos errados em 15 minutos (de
// qualquer lugar), recusa códigos por 15 minutos. Com 6 dígitos isso deixa
// a chance de acertar no chute praticamente zero.
const falhasCodigo2fa = [];
function codigo2faBloqueado() {
  const limite = Date.now() - 15 * 60 * 1000;
  while (falhasCodigo2fa.length && falhasCodigo2fa[0] < limite) falhasCodigo2fa.shift();
  return falhasCodigo2fa.length >= 10;
}

// Confere o código do app (ou um código de recuperação) contra o estado
// ATIVO e grava o uso no banco. Devolve 'app', 'recuperacao' ou null.
async function conferirCodigo2fa(codigo) {
  const estado = await lerEstado2fa({ forcar: true });
  if (!estado || !estado.ativo) return null;
  const passo = admin2fa.verificarCodigo(estado.segredo, codigo, { ultimoPassoUsado: estado.ultimo_passo });
  if (passo != null) {
    // Só grava se ninguém usou esse passo (ou um depois) no meio tempo.
    const { rowCount } = await pool.query(
      'UPDATE admin_2fa SET ultimo_passo = $1 WHERE id = 1 AND ativo AND (ultimo_passo IS NULL OR ultimo_passo < $1)',
      [passo]
    );
    await lerEstado2fa({ forcar: true });
    return rowCount === 1 ? 'app' : null;
  }
  const restantes = admin2fa.usarCodigoRecuperacao(estado.codigos_recuperacao, codigo);
  if (restantes) {
    const { rowCount } = await pool.query(
      'UPDATE admin_2fa SET codigos_recuperacao = $1::jsonb WHERE id = 1 AND ativo AND codigos_recuperacao = $2::jsonb',
      [JSON.stringify(restantes), JSON.stringify(estado.codigos_recuperacao)]
    );
    await lerEstado2fa({ forcar: true });
    return rowCount === 1 ? 'recuperacao' : null;
  }
  return null;
}

function cookieSessaoAdmin(mfa) {
  const exp = Date.now() + SESSION_DURATION_MS;
  return [
    `${SESSION_COOKIE}=${encodeURIComponent(assinarSessao(exp, { mfa }))}`,
    'HttpOnly', 'Secure', 'SameSite=Lax', 'Path=/',
    `Max-Age=${Math.floor(SESSION_DURATION_MS / 1000)}`
  ].join('; ');
}

// Só aceita caminho relativo interno (nunca um domínio externo) como destino
// pós-login, senão vira um open redirect (?proximo=https://phishing.com).
// Lista de permissão (não bloqueio de padrões específicos) — "//evil.com" e
// variações como "/\evil.com" (barra invertida, que navegadores às vezes
// tratam como barra normal ao montar a URL final do redirect) nunca batem
// com essa expressão regular, então nem precisam ser bloqueadas uma a uma.
function destinoSeguro(valor, fallback = '/admin') {
  if (typeof valor !== 'string' || !/^\/[a-zA-Z0-9\-_/]*(\?[a-zA-Z0-9\-_=&]*)?$/.test(valor)) return fallback;
  return valor;
}

function requireAdmin(req, res, next) {
  const sessao = lerSessao(getCookie(req, SESSION_COOKIE));
  if (!sessao) return res.redirect(`/admin/login?proximo=${encodeURIComponent(req.originalUrl)}`);
  if (sessao.mfa) return next();
  // Sessão só com senha: vale enquanto o segundo fator não estiver ligado.
  // Se o banco falhar aqui, dá erro (nunca deixa passar sem conferir).
  segundoFatorExigido().then((exigido) => {
    if (!exigido) return next();
    res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`);
    res.redirect(`/admin/login?proximo=${encodeURIComponent(req.originalUrl)}`);
  }).catch(next);
}

function loginPage({ erro, proximo, etapa = 'senha' } = {}) {
  const mensagensErro = {
    senha: 'Senha incorreta.',
    codigo: 'Código incorreto. Confira no app e tente de novo.',
    bloqueado: 'Muitos códigos errados. Espere 15 minutos e tente de novo.',
    expirou: 'Demorou demais. Digite a senha de novo.'
  };
  const corpo = etapa === 'codigo' ? `
      <form class="login-card" method="POST" action="/admin/login/codigo">
        <h1>Código de acesso</h1>
        <p class="dica">Abra o app de códigos no celular (app Senhas do iPhone, Google Authenticator…) e digite os 6 números de <b>Café Só Grãos</b>.</p>
        ${erro ? `<p class="erro">${escapeHtml(mensagensErro[erro] || mensagensErro.codigo)}</p>` : ''}
        <input type="text" name="codigo" inputmode="numeric" autocomplete="one-time-code" placeholder="000000" maxlength="12" autofocus required>
        <button type="submit">Entrar</button>
        <p class="dica" style="margin-top:14px">Perdeu o celular? Digite no lugar um dos códigos de recuperação (ex.: k3mf-x7qa).</p>
      </form>` : `
      <form class="login-card" method="POST" action="/admin/login">
        <h1>Painel — Café Só Grãos</h1>
        ${erro ? `<p class="erro">${escapeHtml(mensagensErro[erro] || mensagensErro.senha)}</p>` : ''}
        <input type="hidden" name="proximo" value="${escapeHtml(destinoSeguro(proximo))}">
        <input type="password" name="senha" placeholder="Senha" autofocus required>
        <button type="submit">Entrar</button>
      </form>`;
  return `
    <html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Entrar - Café Só Grãos</title>
    <link rel="icon" href="/favicon.ico" sizes="any">
    <link href="https://api.fontshare.com/v2/css?f[]=tanker@400&f[]=general-sans@400,500,700&display=swap" rel="stylesheet">
    <meta name="theme-color" content="#211714">
    <style>
      * { box-sizing: border-box; }
      body {
        font-family: 'General Sans', -apple-system, BlinkMacSystemFont, sans-serif;
        margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
        background: #211714; color: #211714; padding: 16px;
      }
      .login-card { background: #fff; border-radius: 16px; padding: 32px 28px; width: 100%; max-width: 340px; }
      h1 { margin: 0 0 20px; font-size: 22px; font-family: 'Tanker', sans-serif; font-weight: 400; }
      input[type=password], input[type=text] {
        width: 100%; padding: 12px 14px; border: 1px solid #ddd; border-radius: 8px;
        font-size: 15px; font-family: inherit; margin-bottom: 12px;
      }
      input[name=codigo] { font-size: 22px; letter-spacing: 4px; text-align: center; }
      button {
        width: 100%; padding: 12px; border-radius: 8px; border: none; background: #D66B3E;
        color: #fff; font-size: 14px; font-weight: 700; cursor: pointer; font-family: inherit;
      }
      .erro { color: #C53030; font-size: 13px; margin: -6px 0 12px; }
      .dica { color: #6b5a52; font-size: 13px; margin: -8px 0 14px; line-height: 1.4; }
    </style>
    </head><body>${corpo}
    </body></html>
  `;
}

function limparPreCookie(res, outros = []) {
  res.setHeader('Set-Cookie', [`${PRE_COOKIE}=; HttpOnly; Secure; SameSite=Strict; Path=/admin/login; Max-Age=0`, ...outros]);
}

app.get('/admin/login', (req, res) => {
  const sessao = lerSessao(getCookie(req, SESSION_COOKIE));
  // Sessão só com senha não pula o login se o segundo fator está ligado
  // (requireAdmin manda de volta pra cá) — senão ficaria num vai-e-vem.
  if (sessao && sessao.mfa) return res.redirect(destinoSeguro(req.query.proximo));
  res.setHeader('Cache-Control', 'no-store');
  res.send(loginPage({ proximo: req.query.proximo }));
});

app.post('/admin/login', adminLimiter, express.urlencoded({ extended: false }), asyncHandler(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const proximo = destinoSeguro(req.body?.proximo);
  if (!senhaCorreta(req.body?.senha)) {
    console.log(`[admin] login_falhou — IP ${req.ip}`);
    return res.status(401).send(loginPage({ erro: 'senha', proximo }));
  }
  if (await segundoFatorExigido()) {
    console.log(`[admin] senha_ok_falta_codigo — IP ${req.ip}`);
    const exp = Date.now() + PRE_DURACAO_MS;
    res.setHeader('Set-Cookie', [
      `${PRE_COOKIE}=${encodeURIComponent(assinarSessao(exp, { tipo: 'pre', proximo }))}`,
      'HttpOnly', 'Secure', 'SameSite=Strict', 'Path=/admin/login',
      `Max-Age=${Math.floor(PRE_DURACAO_MS / 1000)}`
    ].join('; '));
    return res.send(loginPage({ etapa: 'codigo' }));
  }
  console.log(`[admin] login_ok — IP ${req.ip}`);
  res.setHeader('Set-Cookie', cookieSessaoAdmin(false));
  res.redirect(proximo);
}));

app.post('/admin/login/codigo', adminLimiter, express.urlencoded({ extended: false }), asyncHandler(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const pre = lerSessao(getCookie(req, PRE_COOKIE), 'pre');
  if (!pre) return res.status(401).send(loginPage({ erro: 'expirou' }));
  if (!(await segundoFatorExigido())) {
    // Segundo fator foi desligado no meio do caminho: a senha já foi conferida.
    limparPreCookie(res, [cookieSessaoAdmin(false)]);
    return res.redirect(destinoSeguro(pre.proximo));
  }
  if (codigo2faBloqueado()) {
    console.log(`[admin] codigo_bloqueado — IP ${req.ip}`);
    return res.status(429).send(loginPage({ etapa: 'codigo', erro: 'bloqueado' }));
  }
  const resultado = await conferirCodigo2fa(req.body?.codigo);
  if (!resultado) {
    falhasCodigo2fa.push(Date.now());
    console.log(`[admin] codigo_errado — IP ${req.ip}`);
    return res.status(401).send(loginPage({ etapa: 'codigo', erro: 'codigo' }));
  }
  console.log(`[admin] login_ok_com_codigo (${resultado}) — IP ${req.ip}`);
  limparPreCookie(res, [cookieSessaoAdmin(true)]);
  res.redirect(destinoSeguro(pre.proximo));
}));

app.get('/admin/logout', (req, res) => {
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`);
  res.redirect('/admin/login');
});

// ---------------------------------------------------------------------------
// Tela "Segurança" do painel: ligar/desligar o segundo fator e gerar novos
// códigos de recuperação. O segredo só aparece aqui enquanto a ativação não
// foi confirmada com um código; depois de ativo, nunca mais é mostrado.
// ---------------------------------------------------------------------------
const MSGS_SEGURANCA = {
  codigo: 'Código incorreto. Confira no app (o código muda a cada 30 segundos) e tente de novo.',
  bloqueado: 'Muitos códigos errados. Espere 15 minutos e tente de novo.',
  desligado: 'Segundo fator desligado. O painel volta a pedir só a senha.'
};

function campoCodigo(rotulo = 'Código de 6 números do app') {
  return `
    <div>
      <label style="display:block;font-size:12px;color:#8a6f5c;margin-bottom:4px;">${rotulo}</label>
      <input type="text" name="codigo" inputmode="numeric" autocomplete="one-time-code" placeholder="000000" maxlength="12" required style="width:140px;letter-spacing:2px;">
    </div>`;
}

function paginaCodigosRecuperacao(codigos, titulo) {
  return `
    <h1>${titulo}</h1>
    <section>
      <h2>Códigos de recuperação — guarde agora</h2>
      <p class="pedido-detalhe">Se perder o celular, cada um destes códigos entra no lugar do código do app <b>uma vez</b>. Guarde no seu gerenciador de senhas (ou imprima e guarde em lugar seguro). <b>Eles não aparecem de novo.</b></p>
      <pre style="font-size:18px;line-height:1.8;background:#f6f1ec;padding:14px 18px;border-radius:10px;display:inline-block;">${codigos.map(escapeHtml).join('\n')}</pre>
      <p><a class="btn-mini btn-mini-primary" href="/admin/seguranca">Já guardei</a></p>
    </section>`;
}

app.get('/admin/seguranca', requireAdmin, asyncHandler(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const estado = await lerEstado2fa({ forcar: true });
  const msg = MSGS_SEGURANCA[req.query.msg];
  const emergencia = process.env.ADMIN_2FA_DESLIGADO === 'sim';
  let conteudo;
  if (estado && estado.ativo) {
    const ativadoEm = estado.ativado_em ? new Date(estado.ativado_em).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
    const restantes = (estado.codigos_recuperacao || []).length;
    conteudo = `
      <section>
        <h2>✓ Segundo fator ligado</h2>
        <p class="pedido-detalhe">Ligado em ${escapeHtml(ativadoEm)} (horário de Brasília). Toda entrada no painel pede a senha <b>e</b> o código do app.</p>
        <p class="pedido-detalhe">Códigos de recuperação que ainda valem: <b>${restantes}</b>${restantes <= 2 ? ' — gere novos abaixo.' : '.'}</p>
      </section>
      <section>
        <h2>Gerar novos códigos de recuperação</h2>
        <p class="pedido-detalhe">Os antigos param de valer.</p>
        <form method="POST" action="/admin/seguranca/novos-codigos" style="display:flex;flex-wrap:wrap;gap:10px;align-items:flex-end;">
          ${campoCodigo()}
          <button type="submit" class="btn-mini btn-mini-primary">Gerar novos</button>
        </form>
      </section>
      <section>
        <h2>Desligar o segundo fator</h2>
        <form method="POST" action="/admin/seguranca/desligar" style="display:flex;flex-wrap:wrap;gap:10px;align-items:flex-end;">
          ${campoCodigo('Código do app ou de recuperação')}
          <button type="submit" class="btn-mini">Desligar</button>
        </form>
      </section>`;
  } else if (estado && estado.segredo) {
    const grupos = estado.segredo.match(/.{1,4}/g).join(' ');
    conteudo = `
      <section>
        <h2>Passo 1 — adicionar no app de códigos</h2>
        <p class="pedido-detalhe"><b>No iPhone</b> (com o painel aberto no próprio iPhone): toque em <a href="${escapeHtml(admin2fa.linkOtpauth(estado.segredo))}"><b>Adicionar ao app Senhas</b></a> e salve.</p>
        <p class="pedido-detalhe"><b>Ou à mão</b>, em qualquer app de códigos (app Senhas do iPhone → Códigos, Google Authenticator, Authy): adicione uma conta com esta chave:</p>
        <pre style="font-size:17px;background:#f6f1ec;padding:12px 16px;border-radius:10px;display:inline-block;user-select:all;">${escapeHtml(grupos)}</pre>
        <p class="pedido-detalhe" style="font-size:12px;">Não mande esta chave pra ninguém — quem tiver ela gera os seus códigos.</p>
      </section>
      <section>
        <h2>Passo 2 — confirmar</h2>
        <p class="pedido-detalhe">Digite o código de 6 números que o app mostra agora. Só depois disso o segundo fator passa a valer.</p>
        <p class="pedido-detalhe" style="background:#f6f1ec;padding:10px 14px;border-radius:10px;">Conferência: com a chave acima, o app deveria estar mostrando agora <b style="font-size:17px;letter-spacing:2px;">${(() => { const c = admin2fa.codigoDoPasso(estado.segredo, admin2fa.passoAtual()); return `${c.slice(0, 3)} ${c.slice(3)}`; })()}</b> (muda a cada 30 segundos; atualize a página com ⌘R pra ver o de agora). Se o app mostra outro número, ele está com uma chave antiga: apague o código de verificação do item no app Senhas e adicione de novo pelo link laranja.</p>
        <form method="POST" action="/admin/seguranca/confirmar" style="display:flex;flex-wrap:wrap;gap:10px;align-items:flex-end;">
          ${campoCodigo()}
          <button type="submit" class="btn-mini btn-mini-primary">Confirmar e ligar</button>
        </form>
      </section>`;
  } else {
    conteudo = `
      <section>
        <h2>Segundo fator desligado</h2>
        <p class="pedido-detalhe">Hoje o painel pede só a senha. Com o segundo fator, também pede um código de 6 números que muda a cada 30 segundos, gerado no seu celular. Quem descobrir a senha não entra sem o celular.</p>
        <form method="POST" action="/admin/seguranca/iniciar">
          <button type="submit" class="btn-mini btn-mini-primary">Começar</button>
        </form>
      </section>`;
  }
  const body = `
    <h1>Segurança do painel</h1>
    ${msg ? `<p class="aviso-frete${req.query.msg === 'desligado' ? '' : ' aviso-frete-erro'}">${escapeHtml(msg)}</p>` : ''}
    ${emergencia ? '<p class="aviso-frete aviso-frete-erro">A variável ADMIN_2FA_DESLIGADO está ligada no Railway: o código NÃO está sendo pedido. Apague essa variável assim que der.</p>' : ''}
    ${conteudo}`;
  res.send(adminLayout({ title: 'Segurança', ativo: 'seguranca', body }));
}));

app.post('/admin/seguranca/iniciar', requireAdmin, asyncHandler(async (req, res) => {
  const estado = await lerEstado2fa({ forcar: true });
  if (!estado || !estado.ativo) {
    await pool.query(
      `INSERT INTO admin_2fa (id, segredo, ativo, ultimo_passo, codigos_recuperacao)
       VALUES (1, $1, false, NULL, '[]'::jsonb)
       ON CONFLICT (id) DO UPDATE SET segredo = EXCLUDED.segredo, ativo = false, ultimo_passo = NULL, codigos_recuperacao = '[]'::jsonb, ativado_em = NULL, criado_em = now()
       WHERE admin_2fa.ativo = false`,
      [admin2fa.gerarSegredo()]
    );
    await lerEstado2fa({ forcar: true });
    console.log(`[admin] 2fa_iniciado — IP ${req.ip}`);
  }
  res.redirect('/admin/seguranca');
}));

app.post('/admin/seguranca/confirmar', requireAdmin, express.urlencoded({ extended: false }), asyncHandler(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const estado = await lerEstado2fa({ forcar: true });
  if (!estado || estado.ativo || !estado.segredo) return res.redirect('/admin/seguranca');
  if (codigo2faBloqueado()) return res.redirect('/admin/seguranca?msg=bloqueado');
  const passo = admin2fa.verificarCodigo(estado.segredo, req.body?.codigo);
  if (passo == null) {
    falhasCodigo2fa.push(Date.now());
    // Diagnóstico (sem gravar o código nem a chave): o número bate com a
    // chave guardada em outro horário (relógio) ou não bate nunca (o app
    // está com outra chave)?
    const limpo = String(req.body?.codigo || '').replace(/\D/g, '');
    let deslocamento = null;
    if (limpo.length === 6) {
      const agora = admin2fa.passoAtual();
      for (let d = 2; d <= 2880 && deslocamento === null; d++) {
        if (admin2fa.codigoDoPasso(estado.segredo, agora - d) === limpo) deslocamento = -d;
        else if (admin2fa.codigoDoPasso(estado.segredo, agora + d) === limpo) deslocamento = d;
      }
    }
    console.log(`[admin] 2fa_confirmar_falhou — ${limpo.length} digitos; ${deslocamento === null ? 'nao bate com a chave guardada em 24h (app com outra chave)' : `bate com ${deslocamento * 30}s de diferenca (relogio)`}`);
    return res.redirect('/admin/seguranca?msg=codigo');
  }
  const { codigos, hashes } = admin2fa.gerarCodigosRecuperacao();
  const { rowCount } = await pool.query(
    `UPDATE admin_2fa SET ativo = true, ultimo_passo = $1, codigos_recuperacao = $2::jsonb, ativado_em = now()
     WHERE id = 1 AND ativo = false AND segredo = $3`,
    [passo, JSON.stringify(hashes), estado.segredo]
  );
  await lerEstado2fa({ forcar: true });
  if (rowCount !== 1) return res.redirect('/admin/seguranca');
  console.log(`[admin] 2fa_ligado — IP ${req.ip}`);
  // Esta sessão já provou o código: vira sessão completa. Outras sessões
  // abertas (outro aparelho) caem pro login na próxima página.
  res.setHeader('Set-Cookie', cookieSessaoAdmin(true));
  res.send(adminLayout({ title: 'Segurança', ativo: 'seguranca', body: paginaCodigosRecuperacao(codigos, 'Segundo fator ligado ✓') }));
}));

app.post('/admin/seguranca/novos-codigos', requireAdmin, express.urlencoded({ extended: false }), asyncHandler(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (codigo2faBloqueado()) return res.redirect('/admin/seguranca?msg=bloqueado');
  const resultado = await conferirCodigo2fa(req.body?.codigo);
  if (!resultado) {
    falhasCodigo2fa.push(Date.now());
    return res.redirect('/admin/seguranca?msg=codigo');
  }
  const { codigos, hashes } = admin2fa.gerarCodigosRecuperacao();
  await pool.query('UPDATE admin_2fa SET codigos_recuperacao = $1::jsonb WHERE id = 1 AND ativo', [JSON.stringify(hashes)]);
  await lerEstado2fa({ forcar: true });
  console.log(`[admin] 2fa_novos_codigos — IP ${req.ip}`);
  res.send(adminLayout({ title: 'Segurança', ativo: 'seguranca', body: paginaCodigosRecuperacao(codigos, 'Novos códigos de recuperação') }));
}));

app.post('/admin/seguranca/desligar', requireAdmin, express.urlencoded({ extended: false }), asyncHandler(async (req, res) => {
  if (codigo2faBloqueado()) return res.redirect('/admin/seguranca?msg=bloqueado');
  const resultado = await conferirCodigo2fa(req.body?.codigo);
  if (!resultado) {
    falhasCodigo2fa.push(Date.now());
    return res.redirect('/admin/seguranca?msg=codigo');
  }
  await pool.query('DELETE FROM admin_2fa WHERE id = 1');
  await lerEstado2fa({ forcar: true });
  console.log(`[admin] 2fa_desligado — IP ${req.ip}`);
  res.redirect('/admin/seguranca?msg=desligado');
}));

// Painel restrito do vendedor (João): só gera link de pagamento avulso pra
// mandar pro cliente — login separado do admin, de propósito, pra ele nunca
// ter acesso a excluir pedido, ver outros painéis, etc. Mesmo esquema de
// sessão assinada do admin (cookie HttpOnly/Secure, chave derivada da própria
// senha), só que com senha e cookie próprios — as duas sessões nunca se misturam.
const VENDEDOR_PASSWORD = process.env.VENDEDOR_PASSWORD;
const VENDEDOR_SESSION_COOKIE = 'vendedor_sessao';

// Mesmo ajuste que o admin já tinha (ver adminLimiter/adminAutenticadoLimiter
// acima): trava de força bruta só no POST de login, e um teto bem mais
// folgado pro painel já autenticado — antes os dois dividiam o mesmo balde
// de 60/15min, e um dia de uso normal (gerar link, conferir pedido) podia
// trancar o João do próprio painel sem nenhuma tentativa de senha rolando.
const vendedorLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: 'Muitas tentativas. Tente novamente em alguns minutos.'
});
const vendedorAutenticadoLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 1000,
  standardHeaders: true,
  legacyHeaders: false
});
app.use('/vendedor', vendedorAutenticadoLimiter);

function senhaCorretaVendedor(recebida) {
  if (!VENDEDOR_PASSWORD) return false;
  const hashRecebida = crypto.createHash('sha256').update(String(recebida ?? '')).digest();
  const hashEsperada = crypto.createHash('sha256').update(VENDEDOR_PASSWORD).digest();
  return crypto.timingSafeEqual(hashRecebida, hashEsperada);
}

function assinarSessaoVendedor(exp) {
  const payload = Buffer.from(JSON.stringify({ exp })).toString('base64url');
  const assinatura = crypto.createHmac('sha256', VENDEDOR_PASSWORD || '').update(payload).digest('base64url');
  return `${payload}.${assinatura}`;
}

function sessaoValidaVendedor(cookieValue) {
  if (!VENDEDOR_PASSWORD || !cookieValue) return false;
  const partes = String(cookieValue).split('.');
  if (partes.length !== 2) return false;
  const [payload, assinatura] = partes;
  const assinaturaEsperada = crypto.createHmac('sha256', VENDEDOR_PASSWORD).update(payload).digest('base64url');
  const bufRecebido = Buffer.from(assinatura);
  const bufEsperado = Buffer.from(assinaturaEsperada);
  if (bufRecebido.length !== bufEsperado.length) return false;
  if (!crypto.timingSafeEqual(bufRecebido, bufEsperado)) return false;
  try {
    const { exp } = JSON.parse(Buffer.from(payload, 'base64url').toString());
    return typeof exp === 'number' && Date.now() < exp;
  } catch {
    return false;
  }
}

function requireVendedor(req, res, next) {
  if (sessaoValidaVendedor(getCookie(req, VENDEDOR_SESSION_COOKIE))) return next();
  res.redirect(`/vendedor/login?proximo=${encodeURIComponent(req.originalUrl)}`);
}

function vendedorLoginPage({ erro, proximo } = {}) {
  return `
    <html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Entrar - Café Só Grãos</title>
    <link rel="icon" href="/favicon.ico" sizes="any">
    <link href="https://api.fontshare.com/v2/css?f[]=tanker@400&f[]=general-sans@400,500,700&display=swap" rel="stylesheet">
    <meta name="theme-color" content="#211714">
    <style>
      * { box-sizing: border-box; }
      body {
        font-family: 'General Sans', -apple-system, BlinkMacSystemFont, sans-serif;
        margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
        background: #211714; color: #211714; padding: 16px;
      }
      .login-card { background: #fff; border-radius: 16px; padding: 32px 28px; width: 100%; max-width: 340px; }
      h1 { margin: 0 0 20px; font-size: 22px; font-family: 'Tanker', sans-serif; font-weight: 400; }
      input[type=password] {
        width: 100%; padding: 12px 14px; border: 1px solid #ddd; border-radius: 8px;
        font-size: 15px; font-family: inherit; margin-bottom: 12px;
      }
      button {
        width: 100%; padding: 12px; border-radius: 8px; border: none; background: #D66B3E;
        color: #fff; font-size: 14px; font-weight: 700; cursor: pointer; font-family: inherit;
      }
      .erro { color: #C53030; font-size: 13px; margin: -6px 0 12px; }
    </style>
    </head><body>
      <form class="login-card" method="POST" action="/vendedor/login">
        <h1>Novo pedido — Café Só Grãos</h1>
        ${erro ? '<p class="erro">Senha incorreta.</p>' : ''}
        <input type="hidden" name="proximo" value="${escapeHtml(destinoSeguro(proximo, '/vendedor/novo-pedido'))}">
        <input type="password" name="senha" placeholder="Senha" autofocus required>
        <button type="submit">Entrar</button>
      </form>
    </body></html>
  `;
}

app.get('/vendedor/login', (req, res) => {
  if (sessaoValidaVendedor(getCookie(req, VENDEDOR_SESSION_COOKIE))) {
    return res.redirect(destinoSeguro(req.query.proximo, '/vendedor/novo-pedido'));
  }
  res.send(vendedorLoginPage({ proximo: req.query.proximo }));
});

app.post('/vendedor/login', vendedorLimiter, express.urlencoded({ extended: false }), (req, res) => {
  const proximo = destinoSeguro(req.body?.proximo, '/vendedor/novo-pedido');
  if (!senhaCorretaVendedor(req.body?.senha)) {
    console.log(`[vendedor] login_falhou — IP ${req.ip}`);
    return res.status(401).send(vendedorLoginPage({ erro: true, proximo }));
  }
  console.log(`[vendedor] login_ok — IP ${req.ip}`);
  const exp = Date.now() + SESSION_DURATION_MS;
  const cookie = [
    `${VENDEDOR_SESSION_COOKIE}=${encodeURIComponent(assinarSessaoVendedor(exp))}`,
    'HttpOnly', 'Secure', 'SameSite=Lax', 'Path=/',
    `Max-Age=${Math.floor(SESSION_DURATION_MS / 1000)}`
  ].join('; ');
  res.setHeader('Set-Cookie', cookie);
  res.redirect(proximo);
});

app.get('/vendedor/logout', (req, res) => {
  res.setHeader('Set-Cookie', `${VENDEDOR_SESSION_COOKIE}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`);
  res.redirect('/vendedor/login');
});

// Painel do Gustavo (gestor de tráfego pago): só leitura — vendas por
// período, produto mais vendido, pedidos e contatos, pra ele decidir onde
// investir em anúncio. Nenhuma rota de escrita existe aqui (sem excluir
// pedido, sem marcar entrada/contato, sem emitir etiqueta) — mesmo esquema
// de sessão assinada do admin/vendedor, senha e cookie própria, sessões
// isoladas das outras duas. /trafego/pedidos e /trafego/contatos passam
// ocultarPii: true
// pra renderizarPedidos/renderizarLeads -- ele só precisa de total,
// produto e região (cidade/estado) pra decidir anúncio, nunca nome,
// e-mail, telefone, endereço completo ou CNPJ de cliente nenhum.
const TRAFEGO_PASSWORD = process.env.TRAFEGO_PASSWORD;
const TRAFEGO_SESSION_COOKIE = 'trafego_sessao';

const trafegoLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: 'Muitas tentativas. Tente novamente em alguns minutos.'
});
const trafegoAutenticadoLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 1000,
  standardHeaders: true,
  legacyHeaders: false
});
app.use('/trafego', trafegoAutenticadoLimiter);

function senhaCorretaTrafego(recebida) {
  if (!TRAFEGO_PASSWORD) return false;
  const hashRecebida = crypto.createHash('sha256').update(String(recebida ?? '')).digest();
  const hashEsperada = crypto.createHash('sha256').update(TRAFEGO_PASSWORD).digest();
  return crypto.timingSafeEqual(hashRecebida, hashEsperada);
}

function assinarSessaoTrafego(exp) {
  const payload = Buffer.from(JSON.stringify({ exp })).toString('base64url');
  const assinatura = crypto.createHmac('sha256', TRAFEGO_PASSWORD || '').update(payload).digest('base64url');
  return `${payload}.${assinatura}`;
}

function sessaoValidaTrafego(cookieValue) {
  if (!TRAFEGO_PASSWORD || !cookieValue) return false;
  const partes = String(cookieValue).split('.');
  if (partes.length !== 2) return false;
  const [payload, assinatura] = partes;
  const assinaturaEsperada = crypto.createHmac('sha256', TRAFEGO_PASSWORD).update(payload).digest('base64url');
  const bufRecebido = Buffer.from(assinatura);
  const bufEsperado = Buffer.from(assinaturaEsperada);
  if (bufRecebido.length !== bufEsperado.length) return false;
  if (!crypto.timingSafeEqual(bufRecebido, bufEsperado)) return false;
  try {
    const { exp } = JSON.parse(Buffer.from(payload, 'base64url').toString());
    return typeof exp === 'number' && Date.now() < exp;
  } catch {
    return false;
  }
}

function requireTrafego(req, res, next) {
  if (sessaoValidaTrafego(getCookie(req, TRAFEGO_SESSION_COOKIE))) return next();
  res.redirect(`/trafego/login?proximo=${encodeURIComponent(req.originalUrl)}`);
}

function trafegoLoginPage({ erro, proximo } = {}) {
  return `
    <html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Entrar - Café Só Grãos</title>
    <link rel="icon" href="/favicon.ico" sizes="any">
    <link href="https://api.fontshare.com/v2/css?f[]=tanker@400&f[]=general-sans@400,500,700&display=swap" rel="stylesheet">
    <meta name="theme-color" content="#211714">
    <style>
      * { box-sizing: border-box; }
      body {
        font-family: 'General Sans', -apple-system, BlinkMacSystemFont, sans-serif;
        margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
        background: #211714; color: #211714; padding: 16px;
      }
      .login-card { background: #fff; border-radius: 16px; padding: 32px 28px; width: 100%; max-width: 340px; }
      h1 { margin: 0 0 20px; font-size: 22px; font-family: 'Tanker', sans-serif; font-weight: 400; }
      input[type=password] {
        width: 100%; padding: 12px 14px; border: 1px solid #ddd; border-radius: 8px;
        font-size: 15px; font-family: inherit; margin-bottom: 12px;
      }
      button {
        width: 100%; padding: 12px; border-radius: 8px; border: none; background: #D66B3E;
        color: #fff; font-size: 14px; font-weight: 700; cursor: pointer; font-family: inherit;
      }
      .erro { color: #C53030; font-size: 13px; margin: -6px 0 12px; }
    </style>
    </head><body>
      <form class="login-card" method="POST" action="/trafego/login">
        <h1>Métricas — Café Só Grãos</h1>
        ${erro ? '<p class="erro">Senha incorreta.</p>' : ''}
        <input type="hidden" name="proximo" value="${escapeHtml(destinoSeguro(proximo, '/trafego'))}">
        <input type="password" name="senha" placeholder="Senha" autofocus required>
        <button type="submit">Entrar</button>
      </form>
    </body></html>
  `;
}

app.get('/trafego/login', (req, res) => {
  if (sessaoValidaTrafego(getCookie(req, TRAFEGO_SESSION_COOKIE))) {
    return res.redirect(destinoSeguro(req.query.proximo, '/trafego'));
  }
  res.send(trafegoLoginPage({ proximo: req.query.proximo }));
});

app.post('/trafego/login', trafegoLimiter, express.urlencoded({ extended: false }), (req, res) => {
  const proximo = destinoSeguro(req.body?.proximo, '/trafego');
  if (!senhaCorretaTrafego(req.body?.senha)) {
    console.log(`[trafego] login_falhou — IP ${req.ip}`);
    return res.status(401).send(trafegoLoginPage({ erro: true, proximo }));
  }
  console.log(`[trafego] login_ok — IP ${req.ip}`);
  const exp = Date.now() + SESSION_DURATION_MS;
  const cookie = [
    `${TRAFEGO_SESSION_COOKIE}=${encodeURIComponent(assinarSessaoTrafego(exp))}`,
    'HttpOnly', 'Secure', 'SameSite=Lax', 'Path=/',
    `Max-Age=${Math.floor(SESSION_DURATION_MS / 1000)}`
  ].join('; ');
  res.setHeader('Set-Cookie', cookie);
  res.redirect(proximo);
});

app.get('/trafego/logout', (req, res) => {
  res.setHeader('Set-Cookie', `${TRAFEGO_SESSION_COOKIE}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`);
  res.redirect('/trafego/login');
});

const TRAFEGO_NAV = [
  { id: 'painel', label: 'Painel', href: '/trafego' },
  { id: 'pedidos', label: 'Pedidos', href: '/trafego/pedidos' },
  { id: 'leads', label: 'Contatos', href: '/trafego/contatos' },
  { id: 'ga', label: 'Google Analytics ↗', href: 'https://analytics.google.com/analytics/web/', external: true },
  { id: 'sair', label: 'Sair', href: '/trafego/logout' }
];

// Mesmo CSS/estrutura do adminLayout (cards do painel + lista de
// pedidos/contatos) — só troca a navegação, que aqui nunca tem nenhum link
// de ação de escrita.
function trafegoLayout({ title, ativo, body }) {
  const navHtml = TRAFEGO_NAV.map((item) => `
    <a href="${item.href}" ${item.external ? 'target="_blank" rel="noopener noreferrer"' : ''} class="${item.id === ativo ? 'ativo' : ''}">${item.label}</a>
  `).join('');
  const refreshHtml = `<button class="admin-refresh" onclick="location.reload()" aria-label="Atualizar" title="Atualizar">⟳</button>`;

  return `
    <html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>${escapeHtml(title)} - Café Só Grãos</title>
    <link rel="icon" href="/favicon.ico" sizes="any">
    <link rel="apple-touch-icon" href="/apple-touch-icon.png">
    <link href="https://api.fontshare.com/v2/css?f[]=tanker@400&f[]=general-sans@400,500,700&display=swap" rel="stylesheet">
    <meta name="theme-color" content="#211714">
    <style>
      * { box-sizing: border-box; }
      body {
        font-family: 'General Sans', -apple-system, BlinkMacSystemFont, sans-serif;
        margin: 0; background: #F7F5F4; color: #211714; -webkit-font-smoothing: antialiased;
      }
      a { color: #D66B3E; text-decoration: none; }
      a:hover { text-decoration: underline; }
      .admin-nav {
        position: sticky; top: 0; z-index: 10; background: #211714;
        padding: 10px 12px; display: flex; align-items: center; gap: 8px;
      }
      .admin-nav-links { display: flex; gap: 4px; overflow-x: auto; -webkit-overflow-scrolling: touch; flex: 1; min-width: 0; }
      .admin-nav a {
        color: rgba(255,255,255,.65); font-size: 13px; font-weight: 600; text-decoration: none;
        padding: 8px 14px; border-radius: 999px; white-space: nowrap; transition: background .15s, color .15s;
      }
      .admin-nav a:hover { background: rgba(255,255,255,.08); color: #fff; }
      .admin-nav a.ativo { background: #D66B3E; color: #fff; }
      .admin-refresh {
        flex-shrink: 0; background: rgba(255,255,255,.1); border: none; color: #fff;
        width: 36px; height: 36px; border-radius: 999px; font-size: 18px; line-height: 1;
        cursor: pointer; display: flex; align-items: center; justify-content: center;
      }
      .admin-refresh:hover { background: rgba(255,255,255,.2); }
      .admin-refresh:active { transform: rotate(180deg); transition: transform .3s; }
      .admin-body { padding: 16px; max-width: 900px; margin: 0 auto; }
      h1 { margin: 4px 0 20px; font-size: 24px; font-family: 'Tanker', sans-serif; color: #211714; font-weight: 400; }
      section { margin-bottom: 28px; }
      section h2 { font-size: 12px; font-weight: 700; color: #8a6f5c; text-transform: uppercase; letter-spacing: .04em; margin-bottom: 10px; }
      .cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 10px; }
      .card { background: #fff; border-radius: 12px; padding: 16px; box-shadow: 0 1px 3px rgba(33,23,20,.08); }
      .card span { display: block; font-size: 12px; color: #8a6f5c; margin-bottom: 4px; font-weight: 600; }
      .card strong { font-size: 22px; font-weight: 700; }
      .card.alerta { box-shadow: 0 1px 3px rgba(33,23,20,.08), inset 3px 0 0 #D66B3E; }
      .card.alerta strong { color: #D66B3E; }
      .card-link { display: inline-block; margin-top: 8px; font-size: 13px; font-weight: 700; }
      table.mini { border-collapse: collapse; width: 100%; background: #fff; border-radius: 12px; overflow: hidden; box-shadow: 0 1px 3px rgba(33,23,20,.08); }
      table.mini th, table.mini td { padding: 10px 14px; text-align: left; font-size: 13px; border-bottom: 1px solid #F0E9E2; }
      table.mini th { background: #FAF6F0; color: #5a4a3f; font-weight: 700; font-size: 11px; text-transform: uppercase; letter-spacing: .03em; }
      table.mini tr:last-child td { border-bottom: none; }
      .badge { display: inline-block; font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: .03em; padding: 4px 10px; border-radius: 999px; }
      .badge-pending { background: #FDF0DD; color: #B7791F; }
      .badge-approved { background: #DEF3E5; color: #1F8A4C; }
      .badge-rejected { background: #FBE2E2; color: #C53030; }
      .badge-in_process { background: #E4E9FB; color: #3651C7; }
      .badge-cancelled, .badge-refunded { background: #EDEAE6; color: #6B5B4F; }
      .filtros { display: flex; gap: 6px; flex-wrap: wrap; margin-bottom: 14px; }
      .filtros a { font-size: 12px; font-weight: 700; padding: 7px 14px; border-radius: 999px; background: #fff; color: #5a4a3f; box-shadow: 0 1px 3px rgba(33,23,20,.08); }
      .filtros a:hover { text-decoration: none; background: #F0E9E2; }
      .filtros a.ativo { background: #211714; color: #fff; }
      .lista-vazia { text-align: center; color: #8a6f5c; padding: 32px 16px; background: #fff; border-radius: 12px; font-size: 14px; }
      .pedido-lista, .avaliacao-lista { display: flex; flex-direction: column; gap: 12px; }
      .pedido-card, .avaliacao-card-admin { background: #fff; border-radius: 14px; padding: 16px; box-shadow: 0 1px 3px rgba(33,23,20,.08); }
      .pedido-topo { display: flex; justify-content: space-between; align-items: flex-start; gap: 10px; margin-bottom: 4px; }
      .pedido-cliente { font-weight: 700; font-size: 15px; margin-top: 6px; }
      .pedido-data { font-size: 12px; color: #8a6f5c; }
      .pedido-total { font-size: 18px; font-weight: 700; white-space: nowrap; }
      .pedido-selos { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 8px; }
      .selo { font-size: 11px; background: #FDF0DD; color: #8a5a1f; padding: 4px 10px; border-radius: 999px; font-weight: 700; }
      .pedido-detalhe { font-size: 13px; color: #5a4a3f; line-height: 1.5; }
      .pedido-detalhe strong { color: #211714; }
      .pedido-itens { font-size: 13px; color: #5a4a3f; margin: 10px 0; padding: 10px 12px; background: #FAF6F0; border-radius: 8px; }
      .pedido-linhas { display: flex; justify-content: space-between; font-size: 13px; color: #5a4a3f; }
      .aviso-frete { padding: 10px 14px; border-radius: 8px; font-size: 14px; margin-bottom: 14px; }
      .aviso-frete-ok { background: #EAF4E9; color: #2E5C31; }
      .aviso-frete-erro { background: #FBE2E2; color: #C53030; }
      @media (max-width: 480px) { .admin-body { padding: 12px; } .cards { grid-template-columns: 1fr 1fr; } }
    </style>
    </head><body>
    <nav class="admin-nav"><div class="admin-nav-links">${navHtml}</div>${refreshHtml}</nav>
    <div class="admin-body">${body}</div>
    </body></html>
  `;
}

app.get('/trafego', requireTrafego, asyncHandler((req, res) => renderizarPainel(req, res, {
  layout: trafegoLayout, urlPedidos: '/trafego/pedidos', mostrarAvaliacoes: false
})));
app.get('/trafego/pedidos', requireTrafego, asyncHandler((req, res) => renderizarPedidos(req, res, {
  urlBase: '/trafego/pedidos', layout: trafegoLayout, mostrarTotal: true, ocultarFrete: true,
  mostrarEntrada: false, mostrarExcluir: false, somenteLeitura: true, ocultarPii: true
})));
app.get('/trafego/contatos', requireTrafego, asyncHandler((req, res) => renderizarLeads(req, res, {
  urlBase: '/trafego/contatos', layout: trafegoLayout, mostrarLinkWhatsapp: false, somenteLeitura: true, ocultarPii: true
})));

// Painel do João dá acesso a pedidos (com o total de cada um, que ele
// precisa pra dar entrada no sistema de vendas dele -- mostrarTotal: true
// em /vendedor/pedidos mais abaixo), emissão de etiqueta da Melhor Envio,
// avaliações e contatos. Reaproveita a sessão/login já existentes do
// vendedor (o comentário acima já é sobre o João) só acrescentando mais
// telas.
const VENDEDOR_NAV = [
  { id: 'novo-pedido', label: 'Novo pedido', href: '/vendedor/novo-pedido' },
  { id: 'pedidos', label: 'Pedidos', href: '/vendedor/pedidos' },
  { id: 'avaliacoes', label: 'Avaliações', href: '/vendedor/avaliacoes' },
  { id: 'leads', label: 'Contatos', href: '/vendedor/contatos' },
  // Reembolso em si é feito direto no painel da InfinitePay (não é algo que
  // o nosso sistema processa) — o link só leva pra lá, não mostra valor.
  { id: 'ip', label: 'InfinitePay ↗', href: 'https://app.infinitepay.io/', external: true },
  // João tem login próprio na Melhor Envio agora (dado pelo dono) — o link
  // só leva pro painel de lá, pra casos que a emissão de etiqueta direto
  // em /vendedor/pedidos não cobrir.
  { id: 'me', label: 'Melhor Envio ↗', href: 'https://melhorenvio.com.br/painel', external: true },
  { id: 'sair', label: 'Sair', href: '/vendedor/logout' }
];

function vendedorLayout({ title, ativo, body }) {
  const navHtml = VENDEDOR_NAV.map((item) => `
    <a href="${item.href}" ${item.external ? 'target="_blank" rel="noopener noreferrer"' : ''} class="${item.id === ativo ? 'ativo' : ''}">${item.label}</a>
  `).join('');
  return `
    <html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>${escapeHtml(title)} - Café Só Grãos</title>
    <link rel="icon" href="/favicon.ico" sizes="any">
    <link href="https://api.fontshare.com/v2/css?f[]=tanker@400&f[]=general-sans@400,500,700&display=swap" rel="stylesheet">
    <meta name="theme-color" content="#211714">
    <style>
      * { box-sizing: border-box; }
      body {
        font-family: 'General Sans', -apple-system, BlinkMacSystemFont, sans-serif;
        margin: 0; background: #F7F5F4; color: #211714; -webkit-font-smoothing: antialiased;
      }
      a { color: #D66B3E; text-decoration: none; }
      .topo {
        position: sticky; top: 0; z-index: 10; background: #211714; color: #fff;
        padding: 10px 12px; display: flex; gap: 4px; overflow-x: auto; -webkit-overflow-scrolling: touch;
      }
      .topo a {
        color: rgba(255,255,255,.65); font-size: 13px; font-weight: 600; text-decoration: none;
        padding: 8px 14px; border-radius: 999px; white-space: nowrap; transition: background .15s, color .15s;
      }
      .topo a:hover { background: rgba(255,255,255,.08); color: #fff; }
      .topo a.ativo { background: #D66B3E; color: #fff; }
      .corpo { padding: 16px; max-width: 640px; margin: 0 auto; }
      h1 { margin: 4px 0 20px; font-size: 22px; font-family: 'Tanker', sans-serif; color: #211714; font-weight: 400; }
      section { background: #fff; border-radius: 14px; padding: 16px; margin-bottom: 16px; box-shadow: 0 1px 3px rgba(33,23,20,.08); }
      section h2 { font-size: 12px; font-weight: 700; color: #8a6f5c; text-transform: uppercase; letter-spacing: .04em; margin: 0 0 12px; }
      .produto-linha { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 8px 0; border-bottom: 1px solid #F0E9E2; }
      .produto-linha:last-child { border-bottom: none; }
      .produto-linha label { font-size: 14px; font-weight: 600; }
      .produto-linha span { display: block; font-size: 12px; color: #8a6f5c; }
      .produto-linha input[type=number] { width: 64px; padding: 8px; border: 1px solid #ddd; border-radius: 8px; font-size: 14px; text-align: center; font-family: inherit; }
      .produto-linha-inputs { display: flex; gap: 6px; align-items: center; }
      .produto-linha-inputs .input-preco-custom { width: 84px; }
      .hint { font-size: 12px; color: #8a6f5c; margin: -6px 0 12px; }
      .campo { margin-bottom: 10px; }
      .campo label { display: block; font-size: 12px; font-weight: 700; color: #5a4a3f; margin-bottom: 4px; }
      .campo input, .campo select { width: 100%; padding: 10px 12px; border: 1px solid #ddd; border-radius: 8px; font-size: 14px; font-family: inherit; }
      .linha-dupla { display: flex; gap: 10px; }
      .linha-dupla .campo { flex: 1; }
      .btn { display: inline-block; width: 100%; padding: 14px; border-radius: 8px; border: none; background: #D66B3E; color: #fff; font-size: 15px; font-weight: 700; cursor: pointer; font-family: inherit; }
      .erro { background: #FBE2E2; color: #C53030; padding: 10px 14px; border-radius: 8px; font-size: 14px; margin-bottom: 14px; }
      .resultado-ok { background: #EAF4E9; color: #2E5C31; padding: 14px; border-radius: 10px; margin-bottom: 14px; }
      .link-gerado { width: 100%; padding: 12px; border: 1px solid #B8E0C4; border-radius: 8px; font-size: 13px; font-family: inherit; background: #fff; margin-top: 8px; }
      .resumo-linha { display: flex; justify-content: space-between; font-size: 14px; padding: 4px 0; }
      .resumo-linha.total { font-weight: 700; font-size: 16px; border-top: 1px solid #F0E9E2; margin-top: 6px; padding-top: 10px; }

      /* Listas de pedidos/avaliações/contatos — mesmo visual do painel admin. */
      .filtros { display: flex; gap: 6px; flex-wrap: wrap; margin-bottom: 14px; }
      .filtros a {
        font-size: 12px; font-weight: 700; padding: 7px 14px; border-radius: 999px;
        background: #fff; color: #5a4a3f; box-shadow: 0 1px 3px rgba(33,23,20,.08);
      }
      .filtros a:hover { text-decoration: none; background: #F0E9E2; }
      .filtros a.ativo { background: #211714; color: #fff; }
      .lista-vazia { text-align: center; color: #8a6f5c; padding: 32px 16px; background: #fff; border-radius: 12px; font-size: 14px; }
      .pedido-lista, .avaliacao-lista { display: flex; flex-direction: column; gap: 12px; }
      .pedido-card, .avaliacao-card-admin { background: #fff; border-radius: 14px; padding: 16px; box-shadow: 0 1px 3px rgba(33,23,20,.08); }
      .pedido-topo { display: flex; justify-content: space-between; align-items: flex-start; gap: 10px; margin-bottom: 4px; }
      .pedido-cliente { font-weight: 700; font-size: 15px; margin-top: 6px; }
      .pedido-data { font-size: 12px; color: #8a6f5c; }
      .pedido-total { font-size: 18px; font-weight: 700; white-space: nowrap; }
      .pedido-selos { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 8px; }
      .selo { font-size: 11px; background: #FDF0DD; color: #8a5a1f; padding: 4px 10px; border-radius: 999px; font-weight: 700; }
      .pedido-detalhe { font-size: 13px; color: #5a4a3f; line-height: 1.5; }
      .pedido-detalhe strong { color: #211714; }
      .pedido-itens { font-size: 13px; color: #5a4a3f; margin: 10px 0; padding: 10px 12px; background: #FAF6F0; border-radius: 8px; }
      .pedido-linhas { display: flex; justify-content: space-between; font-size: 13px; color: #5a4a3f; }
      .pedido-entrada { margin-top: 12px; padding: 10px 12px; border-radius: 8px; background: #FAF6F0; border: 1px solid #F0E9E2; }
      .pedido-entrada.marcada { background: #DEF3E5; border-color: #B8E0C4; }
      .pedido-entrada label { display: flex; align-items: center; gap: 8px; font-size: 13px; font-weight: 700; color: #5a4a3f; cursor: pointer; }
      .pedido-entrada.marcada label { color: #1F8A4C; }
      .pedido-entrada input[type=checkbox] { width: 18px; height: 18px; cursor: pointer; accent-color: #1F8A4C; }
      .pedido-acoes { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 14px; padding-top: 14px; border-top: 1px solid #F0E9E2; }
      .pedido-acoes form { display: flex; gap: 6px; flex: 1; min-width: 220px; }
      .pedido-acoes input[type=text] { flex: 1; min-width: 0; }
      .btn-mini { padding: 10px 16px; border-radius: 8px; border: none; font-size: 13px; font-weight: 700; cursor: pointer; white-space: nowrap; font-family: inherit; }
      .btn-mini-primary { background: #211714; color: #fff; }
      .btn-mini-danger { background: #fff; color: #C53030; border: 1px solid #F3C7C7; }
      input[type=text] { padding: 10px 12px; border: 1px solid #ddd; border-radius: 8px; font-size: 13px; font-family: inherit; }
      .badge { display: inline-block; font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: .03em; padding: 4px 10px; border-radius: 999px; }
      .badge-pending { background: #FDF0DD; color: #B7791F; }
      .badge-approved { background: #DEF3E5; color: #1F8A4C; }
      .badge-rejected { background: #FBE2E2; color: #C53030; }
      .badge-in_process { background: #E4E9FB; color: #3651C7; }
      .badge-cancelled, .badge-refunded { background: #EDEAE6; color: #6B5B4F; }
      .aviso-frete { padding: 10px 14px; border-radius: 8px; font-size: 14px; margin-bottom: 14px; }
      .aviso-frete-ok { background: #EAF4E9; color: #2E5C31; }
      .aviso-frete-erro { background: #FBE2E2; color: #C53030; }
      @media (max-width: 480px) { .pedido-acoes form { min-width: 100%; } }
    </style>
    </head><body>
    <nav class="topo">${navHtml}</nav>
    <div class="corpo">${body}</div>
    <script src="/admin.js" defer></script>
    </body></html>
  `;
}

function novoPedidoForm({ erro } = {}) {
  // Máximo de 10 por produto de propósito — é um pedido manual por telefone,
  // nunca precisa de mais que isso. Foi exatamente um "50" digitado sem
  // querer (devia ser "1") que gerou um link de R$1.600 por engano e pode
  // ter disparado uma trava antifraude na conta da InfinitePay, derrubando
  // até o pedido certo que veio logo depois.
  const produtosHtml = PRODUCTS.map((p) => `
    <div class="produto-linha">
      <div>
        <label for="qtd_${escapeHtml(p.id)}">${escapeHtml(p.nome)}</label>
        <span>${reais(p.preco)}</span>
      </div>
      <div class="produto-linha-inputs">
        <input type="number" id="qtd_${escapeHtml(p.id)}" name="qtd_${escapeHtml(p.id)}" min="0" max="10" value="0" inputmode="numeric" data-preco="${p.preco}">
        <input type="number" id="preco_${escapeHtml(p.id)}" name="preco_${escapeHtml(p.id)}" class="input-preco-custom" min="0" max="${(p.preco * 10).toFixed(2)}" step="0.01" placeholder="${reais(p.preco)}" inputmode="decimal" title="Preço diferente pra esse item (deixe em branco pra usar o preço da tabela)">
      </div>
    </div>
  `).join('');

  return vendedorLayout({ title: 'Novo pedido', ativo: 'novo-pedido', body: `
    <h1>Montar pedido pro cliente</h1>
    ${erro ? `<p class="erro">${escapeHtml(erro)}</p>` : ''}
    <form method="POST" action="/vendedor/novo-pedido" id="formNovoPedido">
      <section>
        <h2>Produtos</h2>
        <p class="hint">O segundo campo é o preço, só preencha se vendeu diferente da tabela (ex.: cliente pagou mais caro que o anunciado). Em branco, usa o preço de tabela.</p>
        ${produtosHtml}
      </section>

      <section>
        <h2>Desconto (opcional)</h2>
        <div class="campo">
          <label for="desconto">Desconto sobre os produtos (%)</label>
          <input type="number" id="desconto" name="desconto" min="0" max="90" value="0" inputmode="numeric">
        </div>
      </section>

      <section>
        <h2>Cliente</h2>
        <div class="campo"><label for="nome">Nome completo</label><input type="text" id="nome" name="nome" required></div>
        <div class="campo"><label for="email">E-mail (opcional)</label><input type="email" id="email" name="email"></div>
        <div class="linha-dupla">
          <div class="campo"><label for="telefone">Telefone / WhatsApp</label><input type="tel" id="telefone" name="telefone"></div>
          <div class="campo"><label for="cpf">CPF ou passaporte (se for estrangeiro)</label><input type="text" id="cpf" name="cpf" required></div>
        </div>
        <div class="campo"><label for="cnpj">CNPJ (opcional, só se o cliente for emitir nota fiscal de empresa)</label><input type="text" id="cnpj" name="cnpj"></div>
      </section>

      <section>
        <h2>Endereço de entrega</h2>
        <div class="campo"><label for="cep">CEP</label><input type="text" id="cep" name="cep" inputmode="numeric" required></div>
        <div class="campo"><label for="endereco">Rua</label><input type="text" id="endereco" name="endereco" required></div>
        <div class="linha-dupla">
          <div class="campo"><label for="numero">Número</label><input type="text" id="numero" name="numero" required></div>
          <div class="campo"><label for="complemento">Complemento</label><input type="text" id="complemento" name="complemento"></div>
        </div>
        <div class="campo"><label for="bairro">Bairro</label><input type="text" id="bairro" name="bairro" required></div>
        <div class="linha-dupla">
          <div class="campo"><label for="cidade">Cidade</label><input type="text" id="cidade" name="cidade" required></div>
          <div class="campo"><label for="estado">UF</label><input type="text" id="estado" name="estado" maxlength="2" required></div>
        </div>
      </section>

      <button type="submit" class="btn">Gerar link de pagamento</button>
    </form>
  ` });
}

app.get('/vendedor/novo-pedido', requireVendedor, (req, res) => {
  res.send(novoPedidoForm());
});

app.post('/vendedor/novo-pedido', requireVendedor, express.urlencoded({ extended: false }), asyncHandler(async (req, res) => {
  if (!pool) return res.status(500).send('Banco de dados não configurado.');

  // Peso sempre vem do catálogo do servidor — nunca do que o formulário
  // manda — mesma regra do checkout do site. Preço também vem do catálogo
  // por padrão, mas o vendedor pode sobrescrever por item (cliente que
  // comprou mais caro que o anunciado) digitando o valor exato no campo
  // "preco_<id>"; o teto de 10x a tabela logo abaixo é o mesmo cuidado do
  // "máximo 10 por produto" acima, contra erro de digitação (um zero a mais
  // no preço vira cobrança de milhares sem ninguém perceber antes de mandar).
  const itensValidados = PRODUCTS
    .map((p) => {
      const quantity = Math.min(10, Math.max(0, parseInt(req.body?.[`qtd_${p.id}`]) || 0));
      const precoCustomTexto = String(req.body?.[`preco_${p.id}`] ?? '').trim();
      let precoCustom = null;
      if (precoCustomTexto !== '') {
        const valor = Number(precoCustomTexto.replace(',', '.'));
        if (Number.isFinite(valor) && valor > 0) precoCustom = Number(valor.toFixed(2));
      }
      return { produto: p, quantity, precoCustom };
    })
    .filter(({ quantity }) => quantity > 0);

  if (itensValidados.length === 0) {
    return res.status(400).send(novoPedidoForm({ erro: 'Escolha pelo menos um produto.' }));
  }

  const itemPrecoAbusivo = itensValidados.find(
    ({ produto, precoCustom }) => precoCustom !== null && precoCustom > produto.preco * 10
  );
  if (itemPrecoAbusivo) {
    return res.status(400).send(novoPedidoForm({
      erro: `Preço de "${itemPrecoAbusivo.produto.nome}" muito acima da tabela (máximo ${reais(itemPrecoAbusivo.produto.preco * 10)}). Confira se não digitou errado.`
    }));
  }

  const descontoPercent = Math.min(90, Math.max(0, parseInt(req.body?.desconto) || 0));

  const cliente = {
    nome: String(req.body?.nome || '').trim().slice(0, 100),
    email: String(req.body?.email || '').trim().slice(0, 200),
    telefone: String(req.body?.telefone || '').trim().slice(0, 30),
    cpf: req.body?.cpf,
    cnpj: req.body?.cnpj
  };
  const entrega = {
    cep: req.body?.cep,
    endereco: String(req.body?.endereco || '').trim().slice(0, 200),
    numero: String(req.body?.numero || '').trim().slice(0, 20),
    complemento: String(req.body?.complemento || '').trim().slice(0, 100),
    bairro: String(req.body?.bairro || '').trim().slice(0, 100),
    cidade: String(req.body?.cidade || '').trim().slice(0, 100),
    estado: String(req.body?.estado || '').trim().slice(0, 2).toUpperCase()
  };

  if (!cliente.nome || !entrega.cep || !entrega.endereco || !entrega.numero || !entrega.bairro || !entrega.cidade || !entrega.estado) {
    return res.status(400).send(novoPedidoForm({ erro: 'Preencha todos os dados obrigatórios do cliente e do endereço.' }));
  }
  // E-mail é opcional aqui (diferente do checkout do site): o João monta o
  // pedido por telefone/WhatsApp direto com o cliente, às vezes sem pegar
  // o e-mail na hora. Só valida o formato se a pessoa preencheu alguma coisa.
  if (cliente.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cliente.email)) {
    return res.status(400).send(novoPedidoForm({ erro: 'E-mail inválido.' }));
  }
  if (!documentoValido(cliente.cpf)) {
    return res.status(400).send(novoPedidoForm({ erro: 'Documento inválido — informe um CPF válido ou o número do passaporte (pra cliente estrangeiro).' }));
  }
  const cnpjDigitsVendedor = String(cliente.cnpj || '').replace(/\D/g, '');
  if (cnpjDigitsVendedor && !cnpjValido(cnpjDigitsVendedor)) {
    return res.status(400).send(novoPedidoForm({ erro: 'CNPJ inválido.' }));
  }

  const itensParaPedido = itensValidados.map(({ produto, quantity, precoCustom }) => ({
    id: produto.id,
    title: produto.nome,
    quantity,
    // Preço customizado já é o valor exato que o vendedor quer cobrar —
    // não aplica o desconto percentual em cima dele (os dois campos servem
    // pra situações opostas: desconto é pra vender mais barato, preço
    // customizado é pra vender mais caro; misturar os dois confundiria
    // mais do que ajudaria).
    unit_price: precoCustom !== null
      ? precoCustom
      : (descontoPercent > 0
        ? Number((produto.preco * (1 - descontoPercent / 100)).toFixed(2))
        : produto.preco)
  }));

  const line_items = itensParaPedido.map((i) => ({ ...i, currency_id: 'BRL' }));

  const subtotalCatalogo = itensValidados.reduce((sum, { produto, quantity }) => sum + produto.preco * quantity, 0);
  // Mesmo cuidado do checkout do site: o seguro cotado aqui precisa bater
  // com order.total - shipping_cost (já com o desconto manual do vendedor
  // aplicado), não com o subtotal de catálogo puro.
  const subtotalComDesconto = subtotalComDescontoAplicado(itensParaPedido);
  const pesoTotalKg = itensValidados.reduce(
    (sum, { produto, quantity }) => sum + ((produto.pesoGramas || 300) * quantity) / 1000,
    0
  );

  let freteCalculado;
  try {
    freteCalculado = await calcularFrete(entrega.cep, pesoTotalKg, subtotalComDesconto);
  } catch (err) {
    console.error('Erro ao calcular frete (vendedor):', err.message);
    return res.status(400).send(novoPedidoForm({ erro: 'Não foi possível calcular o frete. Confira o CEP.' }));
  }
  const freteGratis = freteGratisParaCep(entrega.cep, subtotalCatalogo);
  const shippingCost = freteGratis ? 0 : freteCalculado.valor;
  const shippingCarrier = freteCalculado.transportadora || null;
  const shippingServiceId = freteCalculado.servicoId || null;
  if (shippingCost > 0) {
    line_items.push({ title: 'Frete', quantity: 1, unit_price: shippingCost, currency_id: 'BRL' });
  }

  const total = Number(line_items.reduce((sum, i) => sum + i.unit_price * i.quantity, 0).toFixed(2));

  const customer = { name: cliente.nome };
  if (cliente.email) customer.email = cliente.email;
  const telefoneE164 = telefoneParaE164(cliente.telefone);
  if (telefoneE164) customer.phone_number = telefoneE164;

  const orderNsu = crypto.randomUUID();
  const itensParaPagamento = line_items.filter((i) => i.unit_price > 0);

  let initPoint;
  try {
    initPoint = await criarLinkPagamento({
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
  } catch (err) {
    console.error('Erro ao criar link de pagamento (vendedor):', err);
    Sentry.captureException(err, { extra: { origem: 'vendedor-novo-pedido' } });
    return res.status(500).send(novoPedidoForm({ erro: 'Erro ao gerar o link de pagamento. Tente de novo.' }));
  }

  await pool.query(
    `INSERT INTO orders
      (preference_id, status, customer_name, customer_email, customer_phone, customer_cpf, customer_cnpj, cep, address, address_number, address_complement, neighborhood, city, state, items, shipping_cost, shipping_carrier, shipping_service_id, shipping_weight_kg, total, free_gift, discount_id, discount_percent, canal_venda, shipping_origem)
     VALUES ($1,'pending',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,false,NULL,$20,'vendedor',$21)`,
    [
      orderNsu, cliente.nome, cliente.email, cliente.telefone || null, documentoNormalizado(cliente.cpf),
      cnpjDigitsVendedor || null,
      entrega.cep, entrega.endereco, entrega.numero, entrega.complemento || null,
      entrega.bairro, entrega.cidade, entrega.estado, JSON.stringify(itensParaPedido),
      shippingCost, shippingCarrier, shippingServiceId, Number(pesoTotalKg.toFixed(3)), total,
      descontoPercent > 0 ? descontoPercent : null,
      freteCalculado.origem
    ]
  );
  logAdminAcao(req, 'pedido_manual_criado', `vendedor → pedido ${orderNsu} (${cliente.nome}, ${reais(total)})`);

  res.send(vendedorLayout({ title: 'Link gerado', ativo: 'novo-pedido', body: `
    <h1>Link gerado!</h1>
    <div class="resultado-ok">Copie o link abaixo e mande pro cliente. Ele só precisa clicar e pagar.</div>
    <section>
      <input type="text" class="link-gerado" value="${escapeHtml(initPoint)}" readonly onclick="this.select()">
    </section>
    <section>
      <h2>Resumo</h2>
      ${itensParaPedido.map((i) => `<div class="resumo-linha"><span>${i.quantity}x ${escapeHtml(i.title)}</span><span>${reais(i.unit_price * i.quantity)}</span></div>`).join('')}
      <div class="resumo-linha"><span>Frete${shippingCarrier ? ` (${escapeHtml(shippingCarrier)})` : ''}</span><span>${shippingCost === 0 ? 'Grátis' : reais(shippingCost)}</span></div>
      <div class="resumo-linha total"><span>Total</span><span>${reais(total)}</span></div>
    </section>
    <a href="/vendedor/novo-pedido" class="btn" style="text-align:center;text-decoration:none;display:block;">Montar outro pedido</a>
  ` }));
}));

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
async function brindeQuantidadeViaAtendimento(telefone) {
  // Mesma pausa do brinde de boas-vindas no site (ver freeGift em
  // /api/create-preference) -- sem isso, quem comprasse pelo WhatsApp ou
  // pelo vendedor durante a Black continuava ganhando o Drip Coffee antigo
  // mesmo com essa promoção pausada no site, inconsistente entre os canais.
  if (blackFridayAtiva()) return 0;
  if (!pool) return 0;
  const telefoneOuVazio = String(telefone || '');
  const { rows: jaComprou } = await pool.query(
    `SELECT 1 FROM orders WHERE status = 'approved'
     AND RIGHT(regexp_replace(customer_phone, '\\D', '', 'g'), 11) = RIGHT(regexp_replace($1, '\\D', '', 'g'), 11) LIMIT 1`,
    [telefoneOuVazio]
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
// real do servidor, descartando produto desconhecido e limitando a
// quantidade a 10 — extraído pelo mesmo motivo das duas funções acima: a
// prévia de frete e a criação real do pedido precisam validar os itens do
// mesmo jeito, senão um item que a prévia aceita mas o pedido real rejeita
// (ou vice-versa) faz os dois discordarem sobre o que está sendo calculado.
function validarItensViaAtendimento(itens) {
  return (itens || [])
    .map((item) => ({
      produto: PRODUCTS.find((p) => p.id === item.produtoId),
      quantity: Math.min(10, Math.max(0, parseInt(item.quantity) || 0))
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

  const brindeQuantidade = await brindeQuantidadeViaAtendimento(telefone);
  const { pesoTotalKg: pesoTotalKgSemCopo, subtotalCatalogo } = pesoESubtotalViaAtendimento(itensValidados, brindeQuantidade);
  // Mesma decisão do checkout do site e da criação real do pedido da IA
  // (copoBlackFridayParaSubtotal é compartilhada) — sem somar esse peso
  // aqui, a prévia cotava um frete mais leve do que o pedido real vai pesar
  // se o cliente fechar levando o copo de brinde.
  const { produto: copoBlackProduto, pesoExtraKg: pesoCopoBlackKg } = copoBlackFridayParaSubtotal(subtotalCatalogo);
  const pesoTotalKg = pesoTotalKgSemCopo + pesoCopoBlackKg;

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
  return { valor: freteGratis ? 0 : freteCalculado.valor, gratis: freteGratis, copo: !!copoBlackProduto, prazoDias: freteCalculado.prazoDias, origem: freteCalculado.origem };
}

// Cria um pedido de verdade (com link de pagamento InfinitePay) a partir da
// conversa da IA no WhatsApp — mesma ideia do "/vendedor/novo-pedido" (preço
// e peso sempre do catálogo do servidor, nunca do que a IA "disse"), mas com
// duas diferenças: aplica o brinde de boas-vindas automático (igual ao
// checkout do site) e entende a regra especial de frete grátis de Araraquara.
// Sem desconto por enquanto (decisão do dono, Araraquara/CRM ainda em teste).
async function criarPedidoViaAtendimento({ nome, telefone, cep, endereco, numero, complemento, bairro, cidade, estado, itens, araraquaraConfirmado }) {
  if (!pool) throw new Error('Banco de dados não configurado.');

  const itensValidados = validarItensViaAtendimento(itens);
  if (itensValidados.length === 0) throw new Error('Nenhum item válido informado.');

  if (!nome || !cep || !endereco || !numero || !bairro || !cidade || !estado) {
    throw new Error('Faltam dados obrigatórios do cliente ou do endereço.');
  }

  // Brinde de boas-vindas (ver brindeQuantidadeViaAtendimento acima — fonte
  // única dessa regra, compartilhada com a prévia de frete).
  const brindeQuantidade = await brindeQuantidadeViaAtendimento(telefone);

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
      (preference_id, status, customer_name, customer_email, customer_phone, customer_cpf, cep, address, address_number, address_complement, neighborhood, city, state, items, shipping_cost, shipping_carrier, shipping_service_id, shipping_weight_kg, total, free_gift, discount_id, discount_percent, canal_venda, shipping_origem, finalizar_token, link_pagamento)
     VALUES ($1,'pending',$2,NULL,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,NULL,NULL,'whatsapp_ia',$19,$20,$21)
     RETURNING id`;
  const valoresInsertIA = (freeGiftFinal) => [
    orderNsu, nome, telefone || null, null, cep, endereco, numero, complemento || null,
    bairro, cidade, estado, JSON.stringify(itensParaPedido),
    shippingCost, shippingCarrier, shippingServiceId, Number(pesoTotalKg.toFixed(3)), total,
    freeGiftFinal,
    freteCalculado.origem, finalizarToken, initPoint
  ];
  const { rows: [criado] } = await pool.query(sqlInsertIA, valoresInsertIA(brindeQuantidade > 0));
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
    `SELECT id, status, customer_name, customer_cpf, items, shipping_cost, total, link_pagamento FROM orders
     WHERE finalizar_token = $1 AND created_at > now() - interval '15 days'`,
    [token]
  );
  return rows[0] || null;
}
const PEDIDO_NAO_ENCONTRADO = 'Este link não vale mais. Chame a gente no WhatsApp que mandamos um novo.';

app.post('/api/finalizar/consultar', formularioLimiter, asyncHandler(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const pedido = await pedidoParaFinalizar(req.body?.token);
  if (!pedido) return res.status(404).json({ error: PEDIDO_NAO_ENCONTRADO });
  // Só o necessário pra conferir a compra: nada de endereço, telefone ou CPF.
  res.json({
    pedido: pedido.id,
    pago: pedido.status === 'approved',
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
  await pool.query(`UPDATE orders SET customer_cpf = $1 WHERE id = $2 AND status <> 'approved'`, [documentoNormalizado(req.body.documento), pedido.id]);
  res.json({ link: pedido.link_pagamento });
}));

// Usado pela ferramenta "consultar_pedido" da IA do WhatsApp — pega o pedido
// mais recente desse telefone, sem precisar que o cliente informe o número.
async function consultarPedidoPorTelefone(telefone) {
  if (!pool) return { erro: 'Banco de dados não configurado.' };
  // Compara só os últimos 11 dígitos — o checkout do site guarda o telefone
  // como a pessoa digitou (sem "55" na frente), mas o WhatsApp sempre manda
  // com "55"; comparação exata nunca bateria entre os dois canais.
  const { rows } = await pool.query(
    `SELECT id, status, items, total, tracking_code, shipping_origem, shipping_carrier, canal_venda, created_at FROM orders
     WHERE RIGHT(regexp_replace(customer_phone, '\\D', '', 'g'), 11) = RIGHT(regexp_replace($1, '\\D', '', 'g'), 11)
     ORDER BY created_at DESC LIMIT 4`,
    [telefone]
  );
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
    total: Number(o.total),
    itens: o.items,
    // Nunca o marcador RETIRADA_MARCADOR aqui — ele não é um código de
    // rastreio de transportadora, e a IA leria literalmente o texto se
    // devolvêssemos ele neste campo. Os dois campos abaixo é que dizem pra
    // IA o que aconteceu com o pedido nesse caso.
    codigo_rastreio: (o.tracking_code && o.tracking_code !== RETIRADA_MARCADOR) ? o.tracking_code : null,
    retirada_na_loja: retiradaNaLoja,
    retirado_na_loja: retiradoNaLoja
  };
}

// Textos das mensagens automáticas do WhatsApp, editáveis em /admin/whatsapp
// sem precisar mexer em código — db.js já garante que as duas chaves
// existem com um texto padrão (ON CONFLICT DO NOTHING no boot).
async function buscarMensagemConfig(chave) {
  if (!pool) return '';
  const { rows } = await pool.query('SELECT texto FROM mensagens_config WHERE chave = $1', [chave]);
  return rows[0]?.texto || '';
}

// Upsert genérico de uma chave em mensagens_config — usado por quem só
// precisa gravar um valor (destaque, toggles), diferente da rota de
// mensagens automáticas, que grava as 5 de uma vez numa query só.
async function upsertMensagemConfig(chave, texto) {
  await pool.query(
    `INSERT INTO mensagens_config (chave, texto) VALUES ($1, $2)
     ON CONFLICT (chave) DO UPDATE SET texto = EXCLUDED.texto`,
    [chave, texto]
  );
}

// Trava manual pro dono pausar os 4 fluxos automáticos (boas-vindas,
// feedback, recompra, reengajamento) sem precisar mexer no código — ex:
// enquanto ele ainda está testando/treinando a IA e não quer que clientes
// de verdade recebam nada. Não afeta a IA respondendo quem chama a gente
// primeiro (isso é sempre reativo, nunca essa fila). Pra pausar, só setar
// WHATSAPP_AUTOMACOES_PAUSADAS=true no Railway (sem precisar de deploy).
function automacoesWhatsAppPausadas() {
  return process.env.WHATSAPP_AUTOMACOES_PAUSADAS === 'true';
}

// Trava específica pro reengajamento e pro retomar-conversa (ver comentário
// em cada função) — diferente de automacoesWhatsAppPausadas() acima, que
// pausa todo mundo junto. Guardada no banco (mensagens_config) em vez de só
// no código, pra dar pra pausar nesses dois sem precisar editar código e
// esperar deploy (nem sempre automático, ver nota do dono sobre o Railway).
// Lida como pausado por padrão se a chave não existir ou vier qualquer coisa
// diferente de 'false' — erro de leitura nunca deixa passar sem querer.
async function fluxoPausado(chave) {
  try {
    return (await buscarMensagemConfig(chave)) !== 'false';
  } catch (err) {
    // As duas chamadoras rodam soltas em setInterval, sem .catch — uma falha
    // aqui não pode virar unhandled rejection e derrubar o processo. Erro de
    // leitura trata como pausado (mesmo default de quando a chave não existe).
    console.error(`Erro ao ler flag "${chave}" — tratando como pausado:`, err.message);
    return true;
  }
}

// Confere se o cliente mandou mensagem de verdade nas últimas 24h — é essa
// janela (não o horário da escalação) que decide se ainda dá pra mandar
// texto livre pra ele, pela regra da Meta. Usada antes de repassar a
// resposta do dono numa escalação pendente (ver responderClientePendente):
// se o dono demorar mais de 24h pra responder, a escalação continua
// "pendente" no banco, mas mandar texto livre nesse momento já seria fora da
// janela — exatamente o padrão de mensagem fora de hora que ajudou a derrubar
// a conta em 23/11/2026.
async function clienteDentroDaJanela24h(telefone) {
  if (!pool) return false;
  const { rows } = await pool.query(
    `SELECT 1 FROM whatsapp_mensagens
     WHERE RIGHT(phone, 11) = $1 AND role = 'user' AND created_at >= now() - interval '24 hours'
     LIMIT 1`,
    // Últimos 11 dígitos: há quem chame com "+55..." e o histórico guarda "55...".
    [String(telefone || '').replace(/\D/g, '').slice(-11)]
  );
  return rows.length > 0;
}

// Normaliza telefone pros últimos 11 dígitos -- mesmo critério usado em todo
// o resto do arquivo (RIGHT(regexp_replace(...),11)) pra comparar telefone
// não importa o formato (com/sem "55" na frente, com/sem formatação).
function ultimosDigitosTelefone(telefone) {
  return String(telefone || '').replace(/\D/g, '').slice(-11);
}

// Quem respondeu "SAIR" uma vez (ver interceptação no handler de mensagem
// recebida, logo abaixo) nunca mais pode receber template de categoria
// Marketing (boas_vindas_cadastro_v2, lembrete_recompra_cafe_v2,
// reengajamento_interesse_v2, followup_interesse_cliente_v2) -- exigência da
// própria Meta, e provável causa de pelo menos um dos banimentos anteriores
// dessa conta. NÃO se aplica a template de categoria Utilidade
// (confirmacao_pedido_v2, feedback_pedido_cafe_v2, cobranca_pagamento_pendente_v2,
// aviso_atendimento_humano_v2, retomar_conversa_atendimento_v2) -- nenhum desses
// tem o texto "Responda SAIR" aprovado pela Meta (conferido no WhatsApp
// Manager), porque são transacionais/sobre um atendimento real em
// andamento, não divulgação -- aplicar o opt-out neles bloquearia
// mensagem legítima sobre o próprio pedido/atendimento da pessoa.
// Opt-in de verdade pra mensagem de Marketing (auditoria de conformidade com
// a Meta, 03/12/2026): a política diz textualmente que o cliente mandar
// mensagem pra empresa NÃO é opt-in por si só. Só conta quem aceitou o aviso
// de WhatsApp no site -- cadastro pelo popup a partir de
// DATA_CONSENTIMENTO_WHATSAPP_POPUP ou compra a partir de
// DATA_CONSENTIMENTO_WHATSAPP_CHECKOUT (antes dessas datas o aviso não
// existia). Compara pelos últimos 11 dígitos pra não depender de formato
// (+55, parênteses, traço). Erro de leitura = sem consentimento.
async function temConsentimentoMarketingWhatsApp(telefone) {
  if (!pool) return false;
  const digits = String(telefone || '').replace(/\D/g, '').slice(-11);
  if (digits.length < 10) return false;
  try {
    const { rows } = await pool.query(
      `SELECT 1 WHERE EXISTS (
         SELECT 1 FROM leads
         WHERE cadastro_popup = true AND created_at >= $2
           AND RIGHT(regexp_replace(phone, '\\D', '', 'g'), 11) = $1
       ) OR EXISTS (
         SELECT 1 FROM orders
         WHERE created_at >= $3
           AND canal_venda = 'site'
           AND RIGHT(regexp_replace(customer_phone, '\\D', '', 'g'), 11) = $1
       )`,
      [digits, DATA_CONSENTIMENTO_WHATSAPP_POPUP, DATA_CONSENTIMENTO_WHATSAPP_CHECKOUT]
    );
    return rows.length > 0;
  } catch (err) {
    console.error('Erro ao checar consentimento de WhatsApp — tratando como sem consentimento:', err.message);
    return false;
  }
}

// Grava o descadastro (opt-out). Usado pelo "SAIR" interceptado no handler
// e pela IA (ferramenta registrar_descadastro) quando o cliente pede pra
// parar com outras palavras ("não quero mais receber", "me tira da lista").
async function registrarDescadastroWhatsApp(telefone) {
  if (!pool) return;
  const digits = ultimosDigitosTelefone(telefone);
  if (!digits) return;
  await pool.query(`INSERT INTO whatsapp_opt_out (telefone) VALUES ($1) ON CONFLICT (telefone) DO NOTHING`, [digits]);
}

// Autorização dada na conversa com a IA pra receber avisos do pedido (ver
// whatsapp_consentimento_pedido em db.js). Feedback e cobrança de pedido
// feito pela IA (canal_venda 'whatsapp_ia') só saem pra quem está lá.
async function registrarAutorizacaoPedidoWhatsApp(telefone) {
  if (!pool) return;
  const digits = String(telefone || '').replace(/\D/g, '').slice(-11);
  if (digits.length < 10) return;
  await pool.query(`INSERT INTO whatsapp_consentimento_pedido (telefone) VALUES ($1) ON CONFLICT (telefone) DO NOTHING`, [digits]);
}

async function estaDescadastradoWhatsApp(telefone) {
  if (!pool) return false;
  const digits = ultimosDigitosTelefone(telefone);
  if (!digits) return false;
  const { rows } = await pool.query(`SELECT 1 FROM whatsapp_opt_out WHERE telefone = $1 LIMIT 1`, [digits]);
  return rows.length > 0;
}

// Nome exato de cada template aprovado no WhatsApp Manager da Meta — as 4
// mensagens que A LOJA inicia (cliente não mandou nada antes) só podem sair
// como template, nunca como texto livre. O texto salvo em mensagens_config
// (editável em /admin/whatsapp) só serve de referência/documentação do que
// está aprovado — mudar o texto ali não muda o que é enviado de verdade,
// porque quem decide a redação final é o template aprovado no Meta; mudar a
// redação de verdade exige reenviar o template pra aprovação de novo.
// Sufixo "_v2" nos 9 primeiros (30/11/2026): os templates originais tinham
// um "}}" sobrando no fim do texto (bug de quando foram criados) e, ao
// tentar só editar/apagar+recriar com o MESMO nome, a Meta bloqueou qualquer
// conteúdo novo em pt_BR com aquele nome por 4 semanas (erro 2388023) --
// muito mais que o ~1 min de lag visto apagando só 1 template de cada vez.
// Resolvido criando os 9 de novo com nome novo (nunca bloqueia nome que
// nunca existiu) e apontando as chaves abaixo pra eles. Automações ficam
// pausadas (WHATSAPP_AUTOMACOES_PAUSADAS) até a Meta aprovar os 9 _v2 --
// confirme "APPROVED" na Graph API antes de religar.
const WHATSAPP_TEMPLATES = {
  boas_vindas: 'boas_vindas_cadastro_v2',
  // 09/12/2026, pedido do dono: boas-vindas mais humana, assinada por ele e
  // lembrando os 2 Drip Coffee; usada assim que a Meta aprovar (ver fila).
  boas_vindas_nova: 'boas_vindas_alberto_v3',
  // Lembrete único dos 2 Drip Coffee pra quem recebeu as boas-vindas e não
  // respondeu (ver processarCampanhaLembreteBrinde).
  lembrete_brinde: 'lembrete_brinde_alberto_v1',
  confirmacao_compra: 'confirmacao_pedido_v2',
  feedback_pedido: 'feedback_pedido_cafe_v2',
  lembrete_recompra: 'lembrete_recompra_cafe_v2',
  // Aviso pro dono quando a IA escala um atendimento — o número pessoal dele
  // normalmente nunca mandou mensagem pro número da loja, então isso também
  // cai fora da janela de 24h e precisa ser template, igual os outros.
  escalacao: 'aviso_atendimento_humano_v2',
  reengajamento: 'reengajamento_interesse_v2',
  // Follow-up de conversa que esfriou com interesse real demonstrado (ver
  // marcarInteresseSemFechamento e processarFilaFollowUpInteresse) —
  // diferente do reengajamento acima, que é por cadastro a cada 7 dias.
  followup_interesse: 'followup_interesse_cliente_v2',
  // Cobrança de pagamento pendente (ver processarFilaCobrancaPagamentoPendente).
  cobranca_pendente: 'cobranca_pagamento_pendente_v2',
  // 19/12/2026: 1º lembrete, com tom de ajuda; até a Meta aprovar, usa o de cima.
  lembrete_pagamento: 'lembrete_pagamento_ajuda_v1',
  // Pedido postado, com código de rastreio (ver avisarEnvioWhatsApp).
  pedido_enviado: 'pedido_enviado_rastreio_v1',
  // Retomar conversa esfriada (ver processarFilaRetomarConversaWhatsApp) —
  // trocado de texto livre pra template em 25/11/2026, pra não depender só
  // da janela de 24h pra ser seguro. Submetido à Meta, aguardando aprovação.
  retomar_conversa: 'retomar_conversa_atendimento_v2',
  // Templates de campanha genéricos, submetidos em 28/11/2026 por pedido do
  // dono pra não precisar esperar a Meta aprovar toda vez que quiser avisar
  // os clientes de alguma coisa — nenhum tem automação própria ainda
  // (nenhum processarFila* usa essas chaves), são pra disparo manual futuro
  // via admin/vendedor quando o dono decidir uma campanha. Confirme o
  // status em /admin/whatsapp (ou na Graph API) antes de tentar usar —
  // ficam "aguardando aprovação" até a Meta revisar.
  oferta_generica: 'oferta_especial_site', // sem citar valor/data -- nunca fica desatualizado
  novidade: 'novidade_cafe_so_graos', // {{novidade}}: frase curta (ex: "chegou uma torra nova de Minas")
  desconto_percentual: 'desconto_especial_site' // {{percentual}}: só o número (ex: "10"), sem o símbolo %
};

// Layout compartilhado pelos painéis: mesma barra de navegação em todos,
// pra dar pra pular entre pedidos, avaliações, métricas, GA e InfinitePay
// sem digitar URL de novo.
function adminLayout({ title, ativo, body }) {
  const nav = [
    { id: 'painel', label: 'Painel', href: '/admin' },
    { id: 'pedidos', label: 'Pedidos', href: '/admin/pedidos' },
    { id: 'avaliacoes', label: 'Avaliações', href: '/admin/avaliacoes' },
    { id: 'leads', label: 'Contatos', href: '/admin/leads' },
    { id: 'cupons', label: 'Cupons', href: '/admin/cupons' },
    { id: 'whatsapp', label: 'WhatsApp', href: '/admin/whatsapp' },
    { id: 'seguranca', label: 'Segurança', href: '/admin/seguranca' },
    { id: 'ga', label: 'Google Analytics ↗', href: 'https://analytics.google.com/analytics/web/', external: true },
    { id: 'ip', label: 'InfinitePay ↗', href: 'https://app.infinitepay.io/', external: true },
    { id: 'me', label: 'Melhor Envio ↗', href: 'https://melhorenvio.com.br/painel', external: true },
    { id: 'sair', label: 'Sair', href: '/admin/logout' }
  ];
  const navHtml = nav.map((item) => `
    <a href="${item.href}" ${item.external ? 'target="_blank" rel="noopener noreferrer"' : ''} class="${item.id === ativo ? 'ativo' : ''}">${item.label}</a>
  `).join('');
  const refreshHtml = `<button class="admin-refresh" onclick="location.reload()" aria-label="Atualizar" title="Atualizar">⟳</button>`;

  return `
    <html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>${escapeHtml(title)} - Café Só Grãos</title>
    <link rel="icon" href="/favicon.ico" sizes="any">
    <link rel="apple-touch-icon" href="/apple-touch-icon.png">
    <link href="https://api.fontshare.com/v2/css?f[]=tanker@400&f[]=general-sans@400,500,700&display=swap" rel="stylesheet">
    <meta name="theme-color" content="#211714">
    <style>
      * { box-sizing: border-box; }
      body {
        font-family: 'General Sans', -apple-system, BlinkMacSystemFont, sans-serif;
        margin: 0; background: #F7F5F4; color: #211714; -webkit-font-smoothing: antialiased;
      }
      a { color: #D66B3E; text-decoration: none; }
      a:hover { text-decoration: underline; }

      .admin-nav {
        position: sticky; top: 0; z-index: 10; background: #211714;
        padding: 10px 12px; display: flex; align-items: center; gap: 8px;
      }
      .admin-nav-links {
        display: flex; gap: 4px; overflow-x: auto; -webkit-overflow-scrolling: touch; flex: 1; min-width: 0;
      }
      .admin-nav a {
        color: rgba(255,255,255,.65); font-size: 13px; font-weight: 600; text-decoration: none;
        padding: 8px 14px; border-radius: 999px; white-space: nowrap; transition: background .15s, color .15s;
      }
      .admin-nav a:hover { background: rgba(255,255,255,.08); color: #fff; }
      .admin-nav a.ativo { background: #D66B3E; color: #fff; }
      .admin-refresh {
        flex-shrink: 0; background: rgba(255,255,255,.1); border: none; color: #fff;
        width: 36px; height: 36px; border-radius: 999px; font-size: 18px; line-height: 1;
        cursor: pointer; display: flex; align-items: center; justify-content: center;
      }
      .admin-refresh:hover { background: rgba(255,255,255,.2); }
      .admin-refresh:active { transform: rotate(180deg); transition: transform .3s; }

      .admin-body { padding: 16px; max-width: 900px; margin: 0 auto; }
      h1 { margin: 4px 0 20px; font-size: 24px; font-family: 'Tanker', sans-serif; color: #211714; font-weight: 400; }

      section { margin-bottom: 28px; }
      section h2 {
        font-size: 12px; font-weight: 700; color: #8a6f5c; text-transform: uppercase;
        letter-spacing: .04em; margin-bottom: 10px;
      }

      .cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 10px; }
      .card { background: #fff; border-radius: 12px; padding: 16px; box-shadow: 0 1px 3px rgba(33,23,20,.08); }
      .card span { display: block; font-size: 12px; color: #8a6f5c; margin-bottom: 4px; font-weight: 600; }
      .card strong { font-size: 22px; font-weight: 700; }
      .card.alerta { box-shadow: 0 1px 3px rgba(33,23,20,.08), inset 3px 0 0 #D66B3E; }
      .card.alerta strong { color: #D66B3E; }
      .card-link { display: inline-block; margin-top: 8px; font-size: 13px; font-weight: 700; }
      .aviso-frete { padding: 10px 14px; border-radius: 8px; font-size: 14px; margin-bottom: 14px; }
      .aviso-frete-ok { background: #EAF4E9; color: #2E5C31; }
      .aviso-frete-erro { background: #FBE2E2; color: #C53030; }

      table.mini { border-collapse: collapse; width: 100%; background: #fff; border-radius: 12px; overflow: hidden; box-shadow: 0 1px 3px rgba(33,23,20,.08); }
      table.mini th, table.mini td { padding: 10px 14px; text-align: left; font-size: 13px; border-bottom: 1px solid #F0E9E2; }
      table.mini th { background: #FAF6F0; color: #5a4a3f; font-weight: 700; font-size: 11px; text-transform: uppercase; letter-spacing: .03em; }
      table.mini tr:last-child td { border-bottom: none; }

      .badge {
        display: inline-block; font-size: 11px; font-weight: 700; text-transform: uppercase;
        letter-spacing: .03em; padding: 4px 10px; border-radius: 999px;
      }
      .badge-pending { background: #FDF0DD; color: #B7791F; }
      .badge-approved { background: #DEF3E5; color: #1F8A4C; }
      .badge-rejected { background: #FBE2E2; color: #C53030; }
      .badge-in_process { background: #E4E9FB; color: #3651C7; }
      .badge-cancelled, .badge-refunded { background: #EDEAE6; color: #6B5B4F; }

      .filtros { display: flex; gap: 6px; flex-wrap: wrap; margin-bottom: 14px; }
      .filtros a {
        font-size: 12px; font-weight: 700; padding: 7px 14px; border-radius: 999px;
        background: #fff; color: #5a4a3f; box-shadow: 0 1px 3px rgba(33,23,20,.08);
      }
      .filtros a:hover { text-decoration: none; background: #F0E9E2; }
      .filtros a.ativo { background: #211714; color: #fff; }

      .lista-vazia { text-align: center; color: #8a6f5c; padding: 32px 16px; background: #fff; border-radius: 12px; font-size: 14px; }

      .pedido-lista, .avaliacao-lista { display: flex; flex-direction: column; gap: 12px; }
      .pedido-card, .avaliacao-card-admin { background: #fff; border-radius: 14px; padding: 16px; box-shadow: 0 1px 3px rgba(33,23,20,.08); }
      .pedido-topo { display: flex; justify-content: space-between; align-items: flex-start; gap: 10px; margin-bottom: 4px; }
      .pedido-cliente { font-weight: 700; font-size: 15px; margin-top: 6px; }
      .pedido-data { font-size: 12px; color: #8a6f5c; }
      .pedido-total { font-size: 18px; font-weight: 700; white-space: nowrap; }

      .pedido-selos { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 8px; }
      .selo { font-size: 11px; background: #FDF0DD; color: #8a5a1f; padding: 4px 10px; border-radius: 999px; font-weight: 700; }

      .pedido-detalhe { font-size: 13px; color: #5a4a3f; line-height: 1.5; }
      .pedido-detalhe strong { color: #211714; }
      .pedido-itens { font-size: 13px; color: #5a4a3f; margin: 10px 0; padding: 10px 12px; background: #FAF6F0; border-radius: 8px; }
      .pedido-linhas { display: flex; justify-content: space-between; font-size: 13px; color: #5a4a3f; }

      .pedido-entrada {
        margin-top: 12px; padding: 10px 12px; border-radius: 8px;
        background: #FAF6F0; border: 1px solid #F0E9E2;
      }
      .pedido-entrada.marcada { background: #DEF3E5; border-color: #B8E0C4; }
      .pedido-entrada label {
        display: flex; align-items: center; gap: 8px; font-size: 13px; font-weight: 700;
        color: #5a4a3f; cursor: pointer;
      }
      .pedido-entrada.marcada label { color: #1F8A4C; }
      .pedido-entrada input[type=checkbox] { width: 18px; height: 18px; cursor: pointer; accent-color: #1F8A4C; }

      .pedido-acoes { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 14px; padding-top: 14px; border-top: 1px solid #F0E9E2; }
      .pedido-acoes form { display: flex; gap: 6px; flex: 1; min-width: 220px; }
      .pedido-acoes input[type=text] { flex: 1; min-width: 0; }

      form { margin: 0; }
      .btn-mini {
        padding: 10px 16px; border-radius: 8px; border: none; font-size: 13px; font-weight: 700;
        cursor: pointer; white-space: nowrap; font-family: inherit;
      }
      .btn-mini-primary { background: #211714; color: #fff; }
      .btn-mini-danger { background: #fff; color: #C53030; border: 1px solid #F3C7C7; }
      input[type=text] {
        padding: 10px 12px; border: 1px solid #ddd; border-radius: 8px; font-size: 13px; font-family: inherit;
      }

      @media (max-width: 480px) {
        .admin-body { padding: 12px; }
        .cards { grid-template-columns: 1fr 1fr; }
        .pedido-acoes form { min-width: 100%; }
      }
    </style>
    </head><body>
    <nav class="admin-nav"><div class="admin-nav-links">${navHtml}</div>${refreshHtml}</nav>
    <div class="admin-body">${body}</div>
    <script src="/admin.js" defer></script>
    </body></html>
  `;
}

// "pending" nunca significa "aprovado, falta despachar" (isso é "a_enviar")
// — significa que o cliente nem terminou de pagar. Chamar de "Pendente" dava
// a entender que era uma tarefa nossa (enviar o pacote); o rótulo "Não pago"
// deixa claro que o pedido não foi concluído do lado do cliente.
const STATUS_LABEL = { pending: 'Não pago', approved: 'Aprovado', rejected: 'Recusado', in_process: 'Em análise', cancelled: 'Cancelado', refunded: 'Reembolsado' };

// Marcador gravado em tracking_code pra pedido de retirada na loja (nunca
// recebe um código de rastreio de verdade, já que não vai por transportadora)
// — não confundir com "[RETIRADA NA LOJA]" que entra em entrega.complemento,
// que é outro campo pra outro propósito (endereço/observação de entrega).
const RETIRADA_MARCADOR = 'RETIRADO NA LOJA';

// Textos fixos pro aviso de erro do fluxo de etiqueta — nunca texto vindo da
// URL direto (ver comentário em /admin/pedidos), então cada rota só manda um
// desses códigos, nunca a mensagem em si.
const FRETE_ERRO_MSG = {
  eh_retirada: 'Esse pedido é de retirada na loja (sem frete) — não precisa cotar nem comprar etiqueta nenhuma.',
  ja_no_carrinho: 'Esse pedido já tem um item no carrinho da Melhor Envio. Pra recomeçar, remova antes no painel da Melhor Envio.',
  sem_servico: 'Esse pedido não tem um serviço de frete cotado (provavelmente a cotação caiu na estimativa de reserva na hora da compra) — não dá pra saber qual transportadora usar.',
  ja_tem_servico: 'Esse pedido já tem um serviço de frete cotado — não precisa recotar, pode inserir no carrinho direto.',
  ainda_sem_cotacao: 'A Melhor Envio ainda não conseguiu cotar esse CEP agora (pode estar fora do ar de novo, ou sem transportadora disponível) — tenta de novo daqui a pouco, ou compre a etiqueta direto no painel da Melhor Envio.',
  cep_invalido: 'O CEP salvo nesse pedido não é válido (precisa ter 8 dígitos) — não dá pra recotar automaticamente. Confirme o CEP certo com o cliente e compre a etiqueta direto no painel da Melhor Envio.',
  pedido_mudou: 'Esse pedido mudou de status (foi cancelado, reembolsado ou já tem rastreio) desde que a página carregou — atualize a página antes de continuar.',
  sem_cpf: 'Esse pedido não tem CPF salvo (feito antes dessa funcionalidade existir) — não dá pra automatizar, precisa comprar a etiqueta direto no painel da Melhor Envio.',
  sem_telefone: 'Esse pedido não tem telefone do cliente salvo — a Melhor Envio pode recusar sem um contato do destinatário. Confirme o telefone com o cliente antes, ou compre a etiqueta direto no painel da Melhor Envio.',
  nao_no_carrinho: 'Esse pedido ainda não foi inserido no carrinho da Melhor Envio.',
  nada_pra_trocar: 'Esse pedido ainda não tem transportadora cotada — não tem o que trocar.',
  ja_tem_rastreio: 'Esse pedido já tem código de rastreio.',
  sem_codigo_rastreio: 'Pagamento e etiqueta gerados, mas não veio o código de rastreio na resposta — confira direto no painel da Melhor Envio e cole o código manualmente aqui.',
  sem_link_impressao: 'Não veio um link de impressão na resposta da Melhor Envio.',
  api_recusou: 'A Melhor Envio recusou essa operação. Confira o motivo exato nos logs do servidor.',
  erro_desconhecido: 'Algo deu errado nessa operação. Confira os logs do servidor pra detalhes.'
};

// Painel geral: vendas, pendências e produtos mais vendidos, com atalhos
// pros outros painéis e pro Google Analytics / InfinitePay. Compartilhado
// entre o admin (vê tudo) e o painel só-leitura do Gustavo (tráfego pago) —
// ele precisa dos mesmos números (venda do dia/semana/mês, produto que mais
// vende) pra decidir onde investir em anúncio, mas sem o card de avaliações
// (não é operação dele) nem nenhum link de ação.
async function renderizarPainel(req, res, { layout, urlPedidos, mostrarAvaliacoes }) {
  if (!pool) return res.status(500).send('Banco de dados não configurado.');

  const [hoje, semana, mes, statusRows, semRastreioRows, avaliacoesPendentesRows, topProdutosRows, interessadosRows] = await Promise.all([
    // O Postgres do Railway roda em UTC — truncar "now()" direto (sem
    // converter pra Brasília antes) cortava o dia às 21h (UTC-3), incluindo
    // as 3 primeiras horas de hoje como se fossem de ontem à noite e
    // escondendo vendas da noite de hoje até passar de UTC. Mesmo truque de
    // "AT TIME ZONE" ida e volta usado no resto do sistema.
    pool.query(`SELECT COALESCE(SUM(total),0) AS total FROM orders WHERE status='approved' AND created_at >= date_trunc('day', now() AT TIME ZONE 'America/Sao_Paulo') AT TIME ZONE 'America/Sao_Paulo'`),
    pool.query(`SELECT COALESCE(SUM(total),0) AS total FROM orders WHERE status='approved' AND created_at >= date_trunc('week', now() AT TIME ZONE 'America/Sao_Paulo') AT TIME ZONE 'America/Sao_Paulo'`),
    pool.query(`SELECT COALESCE(SUM(total),0) AS total FROM orders WHERE status='approved' AND created_at >= date_trunc('month', now() AT TIME ZONE 'America/Sao_Paulo') AT TIME ZONE 'America/Sao_Paulo'`),
    pool.query(`SELECT status, COUNT(*) AS n FROM orders GROUP BY status ORDER BY n DESC`),
    pool.query(`SELECT COUNT(*) AS n FROM orders WHERE status='approved' AND (tracking_code IS NULL OR tracking_code = '')`),
    pool.query(`SELECT COUNT(*) AS n FROM reviews WHERE status='pending'`),
    // Exclui item com unit_price = 0 (o Drip Coffee de brinde da primeira
    // compra) — sem esse filtro, cada brinde grátis contava como "vendido"
    // igual um produto pago, inflando a contagem dele no ranking conforme a
    // taxa de primeira compra cresce.
    pool.query(`
      SELECT item->>'title' AS titulo, SUM((item->>'quantity')::int) AS qtd
      FROM orders, jsonb_array_elements(items) AS item
      WHERE status = 'approved' AND COALESCE((item->>'unit_price')::numeric, 0) > 0
      GROUP BY titulo
      ORDER BY qtd DESC
      LIMIT 5
    `),
    // "Interessados" = deu nome/CPF/endereço completo (a IA ou o vendedor já
    // gerou o link), mas nunca pagou — fica escondido por padrão na lista de
    // pedidos (a aba "Novos" só mostra aprovado sem rastreio), então sem
    // esse card o dono não tinha como notar gente como a Daniele sem
    // lembrar de clicar na aba "Não pago" por conta própria.
    pool.query(`SELECT COUNT(*) AS n FROM orders WHERE status='pending'`)
  ]);

  const semRastreio = Number(semRastreioRows.rows[0].n);
  const avaliacoesPendentes = Number(avaliacoesPendentesRows.rows[0].n);
  const interessados = Number(interessadosRows.rows[0].n);

  const body = `
    <h1>Painel — Café Só Grãos</h1>

    <section>
      <h2>Vendas (pedidos aprovados)</h2>
      <div class="cards">
        <div class="card"><span>Hoje</span><strong>${reais(hoje.rows[0].total)}</strong></div>
        <div class="card"><span>Esta semana</span><strong>${reais(semana.rows[0].total)}</strong></div>
        <div class="card"><span>Este mês</span><strong>${reais(mes.rows[0].total)}</strong></div>
      </div>
    </section>

    <section>
      <h2>Pendências</h2>
      <div class="cards">
        <div class="card ${semRastreio > 0 ? 'alerta' : ''}">
          <span>Pedidos sem rastreio</span><strong>${semRastreio}</strong>
          <a class="card-link" href="${urlPedidos}">Ver pedidos →</a>
        </div>
        <div class="card ${interessados > 0 ? 'alerta' : ''}">
          <span>Interessados que não pagaram (dados completos, link gerado)</span><strong>${interessados}</strong>
          <a class="card-link" href="${urlPedidos}?status=pending">Ver interessados →</a>
        </div>
        ${mostrarAvaliacoes ? `
        <div class="card ${avaliacoesPendentes > 0 ? 'alerta' : ''}">
          <span>Avaliações aguardando aprovação</span><strong>${avaliacoesPendentes}</strong>
          <a class="card-link" href="/admin/avaliacoes">Ver avaliações →</a>
        </div>
        ` : ''}
      </div>
    </section>

    <section>
      <h2>Produtos mais vendidos</h2>
      <table class="mini">
        <tr><th>Produto</th><th>Unidades vendidas</th></tr>
        ${topProdutosRows.rows.map((p) => `<tr><td>${escapeHtml(p.titulo)}</td><td>${p.qtd}</td></tr>`).join('') || '<tr><td colspan="2">Ainda sem vendas aprovadas.</td></tr>'}
      </table>
    </section>

    <section>
      <h2>Pedidos por status</h2>
      <table class="mini">
        <tr><th>Status</th><th>Quantidade</th></tr>
        ${statusRows.rows.map((s) => `<tr><td><span class="badge badge-${escapeHtml(s.status)}">${escapeHtml(STATUS_LABEL[s.status] || s.status)}</span></td><td>${s.n}</td></tr>`).join('') || '<tr><td colspan="2">Nenhum pedido ainda.</td></tr>'}
      </table>
    </section>
  `;

  res.send(layout({ title: 'Painel', ativo: 'painel', body }));
}

app.get('/admin', requireAdmin, asyncHandler((req, res) => renderizarPainel(req, res, {
  layout: adminLayout, urlPedidos: '/admin/pedidos', mostrarAvaliacoes: true
})));

// Trilha de auditoria das ações do admin (excluir pedido, editar rastreio,
// aprovar/rejeitar avaliação) — antes nada disso ficava registrado, então
// não dava pra saber depois quem mudou o quê.
function logAdminAcao(req, acao, detalhe) {
  console.log(`[admin] ${acao} — ${detalhe} — IP ${req.ip}`);
}

// Lista de pedidos compartilhada entre o admin (vê tudo) e o painel do João
// (vê pra despachar/gerar etiqueta e marcar "entrada no sistema" — ele tem
// o próprio sistema de vendas, precisa do total do pedido pra isso — mas
// sem o detalhe do frete nem o botão de excluir, que continuam só do dono).
async function renderizarPedidos(req, res, { urlBase, layout, mostrarTotal, ocultarFrete, mostrarEntrada, mostrarExcluir, somenteLeitura, ocultarPii }) {
  if (!pool) return res.status(500).send('Banco de dados não configurado.');

  // "a_enviar"/"enviados" não são status de pagamento de verdade (esses
  // continuam intactos, batendo com o card "Pedidos por status" do painel
  // geral) — são um recorte à parte, só pra separar visualmente "aprovado
  // que falta despachar" de "aprovado que já saiu", que antes vinham tudo
  // junto sob "Aprovado" e misturava o que ainda precisava de ação.
  //
  // "Novos" (ex-"A enviar") é a aba principal: quem abre a lista sem
  // escolher nada cai direto em "o que precisa de ação agora", não na lista
  // inteira de pedidos (que já aprovou/enviou/recusou faz tempo). "Todos"
  // vira uma aba à parte, acessada de propósito via ?status=todos.
  const statusQuery = req.query.status;
  const filtro = statusQuery === 'todos'
    ? null
    : ['pending', 'approved', 'rejected', 'in_process', 'cancelled', 'refunded', 'a_enviar', 'enviados'].includes(statusQuery)
      ? statusQuery
      : 'a_enviar';

  const CONDICOES = {
    a_enviar: `status = 'approved' AND (tracking_code IS NULL OR tracking_code = '')`,
    enviados: `status = 'approved' AND tracking_code IS NOT NULL AND tracking_code != ''`
  };

  const { rows } = await pool.query(
    filtro
      ? `SELECT * FROM orders WHERE ${CONDICOES[filtro] || 'status = $1'} ORDER BY created_at DESC LIMIT 200`
      : 'SELECT * FROM orders ORDER BY created_at DESC LIMIT 200',
    filtro && !CONDICOES[filtro] ? [filtro] : []
  );
  const filtroLink = (status) => `${urlBase}${status ? `?status=${status}` : ''}`;
  const FILTROS_EXTRA = { a_enviar: 'Novos', enviados: 'Enviados' };
  const filtros = `
    <div class="filtros">
      ${Object.keys(FILTROS_EXTRA).map((s) => `<a href="${filtroLink(s)}" class="${filtro === s ? 'ativo' : ''}">${escapeHtml(FILTROS_EXTRA[s])}</a>`).join('')}
      ${Object.keys(STATUS_LABEL).map((s) => `<a href="${filtroLink(s)}" class="${filtro === s ? 'ativo' : ''}">${escapeHtml(STATUS_LABEL[s])}</a>`).join('')}
      <a href="${filtroLink('todos')}" class="${!filtro ? 'ativo' : ''}">Todos</a>
    </div>
  `;

  const cartoes = rows.map((o) => `
    <div class="pedido-card" id="pedido-${o.id}">
      <div class="pedido-topo">
        <div>
          <span class="badge badge-${escapeHtml(o.status)}">${escapeHtml(STATUS_LABEL[o.status] || o.status)}</span>
          <div class="pedido-cliente">${ocultarPii ? `Pedido #${escapeHtml(o.id)}` : escapeHtml(o.customer_name)}</div>
          <div class="pedido-data">${escapeHtml(new Date(o.created_at).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' }))}</div>
        </div>
        ${mostrarTotal ? `<div class="pedido-total">${reais(o.total)}</div><div class="pedido-detalhe" style="text-align:right;margin-top:2px;">líquido (sem frete): ${reais(Number(o.total) - Number(o.melhorenvio_valor_real ?? o.shipping_cost ?? 0))}</div>` : ''}
      </div>
      ${(o.free_gift || o.discount_percent || o.tracking_code || o.shipping_origem === 'retirada') ? `
        <div class="pedido-selos">
          ${o.free_gift_duplicado ? '<span class="selo" style="background:#c0392b;color:#fff;">⚠️ Este cliente tem outro pedido aprovado com brinde — confira antes de enviar de novo</span>' : (o.free_gift ? '<span class="selo">🎁 Brinde</span>' : '')}
          ${(o.discount_percent && mostrarTotal) ? `<span class="selo">-${escapeHtml(o.discount_percent)}% cupom${o.influencer_coupon_code ? ` (${escapeHtml(o.influencer_coupon_code)})` : ''}</span>` : ''}
          ${(o.tracking_code && o.tracking_code !== RETIRADA_MARCADOR) ? `<span class="selo">📦 Enviado: ${escapeHtml(o.tracking_code)}</span>` : ''}
          ${o.shipping_origem === 'retirada' ? (o.tracking_code === RETIRADA_MARCADOR ? '<span class="selo" style="background:#211714;color:#D66B3E;">✅ Retirado na loja</span>' : '<span class="selo" style="background:#211714;color:#D66B3E;">🏠 Retirada na loja — não precisa de frete</span>') : ''}
        </div>
        ${(o.free_gift_duplicado && !somenteLeitura) ? `
          <form method="POST" action="${urlBase}/${o.id}/resolver-brinde-duplicado" style="margin-top:4px;">
            <input type="hidden" name="status" value="${escapeHtml(filtro || 'todos')}">
            <button type="submit" class="btn-mini">Já conferi — remover aviso</button>
          </form>
        ` : ''}
      ` : ''}
      ${o.status === 'pending' && (Date.now() - new Date(o.created_at).getTime()) > 10 * 60 * 1000 ? `
        <div class="pedido-detalhe" style="margin-top:8px;color:#B7791F;">⚠️ Não pago há mais de 10 min — cartão recusado já costuma marcar "Recusado" sozinho em segundos (via aviso da InfinitePay), então continuar "Não pago" por tanto tempo pode ser webhook que falhou ou pagamento travado/em análise de verdade. Confira no <a href="https://app.infinitepay.io/" target="_blank" rel="noopener noreferrer">painel da InfinitePay</a>${mostrarTotal ? ' pela data/valor acima' : ''}${(o.customer_phone && !ocultarPii) ? ` ou chame a pessoa no <a href="https://wa.me/55${escapeHtml(o.customer_phone.replace(/\D/g, ''))}" target="_blank" rel="noopener noreferrer">WhatsApp</a>` : ''}.</div>
      ` : ''}
      ${ocultarPii ? '' : `
      <div class="pedido-detalhe" style="margin-top:10px;"><strong>Contato:</strong> ${o.customer_email ? escapeHtml(o.customer_email) : 'sem e-mail'} · ${o.customer_phone ? `<a href="https://wa.me/55${escapeHtml(o.customer_phone.replace(/\D/g, ''))}" target="_blank" rel="noopener noreferrer">${escapeHtml(o.customer_phone)} ↗</a>` : 'sem telefone'}</div>
      ${o.customer_cnpj ? `<div class="pedido-detalhe" style="color:#B7791F;"><strong>CNPJ (nota fiscal):</strong> ${escapeHtml(o.customer_cnpj)}</div>` : ''}
      <div class="pedido-detalhe"><strong>Endereço:</strong> ${escapeHtml(o.address)}, ${escapeHtml(o.address_number)} ${escapeHtml(o.address_complement || '')} — ${escapeHtml(o.neighborhood)}, ${escapeHtml(o.city)}/${escapeHtml(o.state)} · CEP ${escapeHtml(o.cep)}</div>
      `}
      ${ocultarPii ? `<div class="pedido-detalhe"><strong>Região:</strong> ${escapeHtml(o.city)}/${escapeHtml(o.state)}</div>` : ''}
      <div class="pedido-itens">${(o.items || []).map((i) => `${escapeHtml(i.quantity)}x ${escapeHtml(i.title)}${Number(i.unit_price) > 0 ? ` — ${reais(i.unit_price)} cada (${reais(i.unit_price * i.quantity)})` : ''}`).join('<br>')}</div>
      ${ocultarFrete ? '' : `<div class="pedido-linhas"><span>Frete${o.shipping_carrier ? ` (${escapeHtml(o.shipping_carrier)})` : ''}</span><strong>${Number(o.shipping_cost) === 0 ? 'Grátis' : reais(o.shipping_cost)}</strong></div>`}
      ${(!ocultarFrete && o.melhorenvio_valor_real) ? `<div class="pedido-linhas" style="color:#8a6f5c;"><span>Custo real do envio (Melhor Envio)</span><strong>${reais(o.melhorenvio_valor_real)}</strong></div>` : ''}
      ${somenteLeitura ? '' : `
      ${mostrarEntrada ? `
        <form method="POST" action="${urlBase}/${o.id}/entrada" class="pedido-entrada${o.entrada_sistema ? ' marcada' : ''}">
          <input type="hidden" name="status" value="${escapeHtml(filtro || 'todos')}">
          <input type="hidden" class="valor-desejado" name="desejado" value="${o.entrada_sistema ? '1' : '0'}">
          <label>
            <input type="checkbox" ${o.entrada_sistema ? 'checked' : ''}>
            Já dei entrada no sistema de vendas
          </label>
        </form>
      ` : ''}
      ${o.status === 'approved' && !o.tracking_code && o.shipping_origem !== 'retirada' ? `
        <div class="pedido-acoes">
          ${!o.melhorenvio_order_id ? (
            !o.shipping_service_id ? `
              <form method="POST" action="${urlBase}/${o.id}/frete/recotar" onsubmit="this.querySelector('button').disabled=true;">
                <button type="submit" class="btn-mini btn-mini-primary">Recotar frete (Melhor Envio)</button>
              </form>
            ` : `
              <form method="POST" action="${urlBase}/${o.id}/frete/carrinho" onsubmit="this.querySelector('button').disabled=true;">
                <button type="submit" class="btn-mini btn-mini-primary">1. Inserir no carrinho (Melhor Envio)</button>
              </form>
              <form method="POST" action="${urlBase}/${o.id}/frete/trocar" onsubmit="this.querySelector('button').disabled=true; return confirm('Remove a transportadora cotada pra esse pedido, pra poder recotar com outra. Use se \\'Inserir no carrinho\\' continuar recusando. Confirma?');">
                <button type="submit" class="btn-mini btn-mini-danger">Trocar transportadora</button>
              </form>
            `
          ) : `
            <span class="selo">📥 No carrinho da Melhor Envio (id ${escapeHtml(o.melhorenvio_order_id)})</span>
            <form method="POST" action="${urlBase}/${o.id}/frete/pagar" onsubmit="if (!confirm('Confirma que os dados batem? Isso vai debitar da carteira da Melhor Envio de verdade.')) return false; this.querySelector('button').disabled=true;">
              <button type="submit" class="btn-mini btn-mini-primary">2. Pagar e gerar etiqueta</button>
            </form>
          `}
        </div>
      ` : ''}
      ${o.melhorenvio_order_id && o.tracking_code ? `<div class="pedido-acoes"><a href="${urlBase}/${o.id}/frete/etiqueta" target="_blank" rel="noopener noreferrer" class="btn-mini btn-mini-primary" style="display:inline-block;text-decoration:none;text-align:center;">Baixar etiqueta (PDF)</a></div>` : ''}
      <div class="pedido-acoes">
        ${o.shipping_origem === 'retirada' ? (
          o.tracking_code === RETIRADA_MARCADOR ? '' : `
          <form method="POST" action="${urlBase}/${o.id}/retirada-confirmada">
            <input type="hidden" name="status" value="${escapeHtml(filtro || 'todos')}">
            <button type="submit" class="btn-mini btn-mini-primary">Marcar como retirado</button>
          </form>
          `
        ) : `
          <form method="POST" action="${urlBase}/${o.id}/rastreio">
            <input type="hidden" name="status" value="${escapeHtml(filtro || 'todos')}">
            <input type="text" name="codigo" placeholder="Código de rastreio" value="${escapeHtml(o.tracking_code || '')}">
            <button type="submit" class="btn-mini btn-mini-primary">${o.tracking_code ? 'Reenviar e-mail' : 'Marcar enviado'}</button>
          </form>
        `}
        ${mostrarExcluir ? `
          <form method="POST" action="${urlBase}/${o.id}/excluir" onsubmit="return confirm('Excluir este pedido${ocultarPii ? '' : ` de ${escapeHtml(o.customer_name)}`}? Não tem como desfazer.');">
            <button type="submit" class="btn-mini btn-mini-danger">Excluir</button>
          </form>
        ` : ''}
      </div>
      `}
    </div>
  `).join('');

  // Mensagem do aviso de frete vem de um código fixo (nunca de texto livre na
  // URL) — antes qualquer um podia montar um link tipo
  // "?frete_ok=qualquer coisa" e fazer aparecer uma mensagem forjada pra
  // quem já está logado. Com código fixo, o texto exibido só pode ser um
  // dos que a gente mesmo escreveu abaixo.
  let avisoFrete = '';
  if (req.query.frete_ok === 'carrinho') {
    avisoFrete = `<p class="aviso-frete aviso-frete-ok">Inserido no carrinho da Melhor Envio. Confira os dados e clique em "Pagar e gerar etiqueta" pra confirmar — ainda não foi cobrado nada.</p>`;
  } else if (req.query.frete_ok === 'recotado') {
    const pedidoRecotado = rows.find((o) => String(o.id) === String(req.query.id));
    // ocultarFrete também esconde transportadora/custo no corpo do card pro
    // vendedor (ver linha do "Frete" acima) — não pode vazar aqui no aviso.
    avisoFrete = `<p class="aviso-frete aviso-frete-ok">Frete recotado${(!ocultarFrete && pedidoRecotado?.shipping_carrier) ? ` — transportadora: ${escapeHtml(pedidoRecotado.shipping_carrier)}` : ''}! Já pode inserir no carrinho da Melhor Envio.</p>`;
  } else if (req.query.frete_ok === 'trocado') {
    avisoFrete = `<p class="aviso-frete aviso-frete-ok">Transportadora removida. Clique em "Recotar frete" pra buscar uma nova.</p>`;
  } else if (req.query.frete_ok === 'pago') {
    const pedidoPago = rows.find((o) => String(o.id) === String(req.query.id));
    avisoFrete = `<p class="aviso-frete aviso-frete-ok">Etiqueta paga e gerada${pedidoPago?.tracking_code ? `! Código de rastreio ${escapeHtml(pedidoPago.tracking_code)}` : ''} — e-mail de envio disparado pro cliente.</p>`;
  } else if (FRETE_ERRO_MSG[req.query.frete_erro]) {
    avisoFrete = `<p class="aviso-frete aviso-frete-erro">${FRETE_ERRO_MSG[req.query.frete_erro]}</p>`;
  }

  const body = `
    <h1>Pedidos — Café Só Grãos</h1>
    ${avisoFrete}
    ${filtros}
    <div class="pedido-lista">
      ${cartoes || '<div class="lista-vazia">Nenhum pedido encontrado.</div>'}
    </div>
  `;
  res.send(layout({ title: 'Pedidos', ativo: 'pedidos', body }));
}

app.get('/admin/pedidos', requireAdmin, asyncHandler((req, res) => renderizarPedidos(req, res, {
  urlBase: '/admin/pedidos', layout: adminLayout, mostrarTotal: true, ocultarFrete: false, mostrarEntrada: true, mostrarExcluir: true
})));

// João vê o total do pedido (precisa pra dar entrada no sistema de vendas
// dele) e pode marcar "já dei entrada" — mas não vê o detalhe do frete nem
// pode excluir pedido, isso continua só com o dono.
app.get('/vendedor/pedidos', requireVendedor, asyncHandler((req, res) => renderizarPedidos(req, res, {
  urlBase: '/vendedor/pedidos', layout: vendedorLayout, mostrarTotal: true, ocultarFrete: true, mostrarEntrada: true, mostrarExcluir: false
})));

// Monta o redirect de volta pra lista de pedidos preservando o filtro que
// estava ativo (manda num campo hidden do form) + a âncora pro card — sem
// isso, marcar "já dei entrada" ou salvar rastreio sempre voltava pro
// filtro padrão ("Novos"), que podia nem conter o pedido que acabou de ser
// mexido, dando a impressão de que a página "voltou pro início".
function voltarParaPedido(urlBase, statusBody, pedidoId) {
  const valido = ['pending', 'approved', 'rejected', 'in_process', 'cancelled', 'refunded', 'a_enviar', 'enviados', 'todos'].includes(statusBody)
    ? statusBody
    : 'todos';
  return `${urlBase}?status=${valido}#pedido-${pedidoId}`;
}

// Salva o código de rastreio de um pedido e avisa o cliente por e-mail.
// Compartilhado entre admin e vendedor (João também despacha pedido).
function handlerRastreio(urlBase) {
  return asyncHandler(async (req, res) => {
    if (!pool) return res.status(500).send('Banco de dados não configurado.');

    const codigo = String(req.body?.codigo || '').trim().slice(0, 100);
    if (!codigo) return res.status(400).send('Informe um código de rastreio.');

    const { rows } = await pool.query(
      'UPDATE orders SET tracking_code = $1 WHERE id = $2 RETURNING *',
      [codigo, req.params.id]
    );
    const order = rows[0];
    // Próprio try/catch -- o código de rastreio já foi salvo na linha de
    // cima; se só o e-mail falhar (Resend recusou), isso não pode virar erro
    // pra quem está no painel, que já fez a parte dele com sucesso.
    if (order) {
      try {
        await enviarEmailRastreio(order);
      } catch (err) {
        console.error(`Falha ao enviar e-mail de rastreio (pedido #${order.id}):`, err);
        Sentry.captureException(err, { extra: { orderId: order.id, email: 'rastreio_manual' } });
      }
      await avisarEnvioWhatsApp(order);
    }
    logAdminAcao(req, 'rastreio_atualizado', `pedido #${req.params.id} → "${codigo}"`);

    res.redirect(voltarParaPedido(urlBase, req.body?.status, req.params.id));
  });
}
app.post('/admin/pedidos/:id/rastreio', requireAdmin, express.urlencoded({ extended: false }), handlerRastreio('/admin/pedidos'));
app.post('/vendedor/pedidos/:id/rastreio', requireVendedor, express.urlencoded({ extended: false }), handlerRastreio('/vendedor/pedidos'));

// Compra de etiqueta pela Melhor Envio, em 2 passos manuais de propósito:
// 1) insere no carrinho (não cobra nada, só reserva o serviço) — dá pra
//    conferir preço/endereço antes de gastar da carteira de verdade;
// 2) paga + gera a etiqueta + pega o código de rastreio, só depois de
//    confirmado que o passo 1 saiu certo.
// Compartilhado entre admin e vendedor (João também emite etiqueta).
function itensParaDeclaracao(order) {
  return (order.items || [])
    .filter((i) => i.title !== 'Frete')
    .map((i) => {
      let valor = Number(i.unit_price);
      // Brinde de boas-vindas sai com preço 0 pro cliente, mas a Melhor
      // Envio recusa "0.00" na declaração de conteúdo — precisa de um valor
      // de mercadoria maior que zero. Usa um valor simbólico.
      if (!valor) valor = 0.01;
      return {
        name: String(i.title).slice(0, 100),
        quantity: String(i.quantity),
        // toFixed(2) pra sempre virar algo tipo "6.00" ou "65.99" — a Melhor
        // Envio também recusa valores sem casas decimais (ex.: "47").
        unitary_value: valor.toFixed(2)
      };
    });
}

// Valor segurado de um pedido já salvo — total menos o que foi cobrado de
// frete (em frete grátis o cliente não paga frete, mas o produto ainda vale
// o mesmo pra fins de seguro). Extraído aqui porque handlerFreteCarrinho e
// handlerFreteRecotar precisam do mesmo valor, pra cotação e inserção no
// carrinho nunca divergirem sobre quanto o envio está segurando.
function valorSeguroDoPedido(order) {
  return Math.max(0, Number(order.total) - Number(order.shipping_cost));
}

// Recotação de pedido que ficou sem shipping_service_id (a Melhor Envio
// estava fora do ar bem na hora da compra, então calcularFrete caiu no
// fallback de estimativa — ver shipping.js — e nenhuma transportadora real
// foi escolhida). Sem isso, o único jeito de destravar esses pedidos era
// comprar a etiqueta manualmente direto no painel da Melhor Envio. Tenta
// cotar de novo agora (pode já estar funcionando) e só atualiza carrier/
// service_id/origem se vier uma cotação REAL — nunca mexe em shipping_cost
// nem total, que é o que o cliente já pagou de verdade.
function handlerFreteRecotar(urlBase) {
  return asyncHandler(async (req, res) => {
    if (!pool) return res.status(500).send('Banco de dados não configurado.');
    const { rows } = await pool.query('SELECT * FROM orders WHERE id = $1', [req.params.id]);
    const order = rows[0];
    if (!order) return res.redirect(urlBase);

    try {
      // Mesma checagem que decide se o botão aparece na tela — a página pode
      // estar aberta há um tempo e o pedido ter mudado nesse meio tempo
      // (cancelado, reembolsado, já enviado por outra aba).
      if (order.status !== 'approved' || order.tracking_code) {
        throw new Error('pedido_mudou');
      }
      if (order.shipping_origem === 'retirada') {
        throw new Error('eh_retirada');
      }
      if (order.melhorenvio_order_id) {
        throw new Error('ja_no_carrinho');
      }
      if (order.shipping_service_id) {
        throw new Error('ja_tem_servico');
      }
      // Checa aqui (em vez de deixar calcularFrete lançar "CEP inválido.")
      // porque esse texto tem espaço e acento — usado direto como valor de
      // query string no redirect do catch, viraria um link quebrado.
      if (limparCep(order.cep).length !== 8) {
        throw new Error('cep_invalido');
      }
      const pesoKg = Number(order.shipping_weight_kg) || 0.3;
      const freteCalculado = await calcularFrete(order.cep, pesoKg, valorSeguroDoPedido(order));
      if (freteCalculado.origem !== 'melhorenvio') {
        throw new Error('ainda_sem_cotacao');
      }
      // "AND shipping_service_id IS NULL" faz o UPDATE não fazer nada se
      // outra aba/pessoa já recotou esse pedido entre o SELECT e aqui — sem
      // isso, duas recotações quase simultâneas (admin e vendedor no mesmo
      // pedido, ou duplo clique) podiam sobrescrever uma cotação válida pela
      // outra sem nenhum aviso.
      const { rowCount } = await pool.query(
        'UPDATE orders SET shipping_carrier = $1, shipping_service_id = $2, shipping_origem = $3 WHERE id = $4 AND shipping_service_id IS NULL',
        [freteCalculado.transportadora || null, freteCalculado.servicoId, freteCalculado.origem, order.id]
      );
      if (rowCount === 0) {
        throw new Error('ja_tem_servico');
      }
      logAdminAcao(req, 'frete_recotado', `pedido #${order.id} → recotado, serviço ${freteCalculado.servicoId} (${freteCalculado.transportadora || 'transportadora desconhecida'})`);
      res.redirect(`${urlBase}?frete_ok=recotado&id=${order.id}`);
    } catch (err) {
      console.error(`Erro ao recotar frete do pedido #${order.id}:`, err.message);
      const codigo = FRETE_ERRO_MSG[err.message] ? err.message : 'api_recusou';
      res.redirect(`${urlBase}?frete_erro=${codigo}`);
    }
  });
}
app.post('/admin/pedidos/:id/frete/recotar', requireAdmin, handlerFreteRecotar('/admin/pedidos'));
app.post('/vendedor/pedidos/:id/frete/recotar', requireVendedor, handlerFreteRecotar('/vendedor/pedidos'));

// Troca a transportadora já cotada de um pedido: limpa o serviço salvo pra
// "Recotar frete" voltar a aparecer no lugar de "Inserir no carrinho". Existe
// porque uma transportadora cotada pode ficar inválida depois do fato (ex.:
// pedido #114, cotado com a IMile antes dela ser excluída da cotação em
// getServicosHabilitados por exigir um campo que não implementamos — ver
// shipping.js) e, sem isso, o botão "Inserir no carrinho" ficava preso
// tentando pra sempre a mesma transportadora quebrada, sem nenhum jeito de
// pedir uma cotação nova pelo próprio painel.
function handlerFreteTrocar(urlBase) {
  return asyncHandler(async (req, res) => {
    if (!pool) return res.status(500).send('Banco de dados não configurado.');
    const { rows } = await pool.query('SELECT * FROM orders WHERE id = $1', [req.params.id]);
    const order = rows[0];
    if (!order) return res.redirect(urlBase);

    try {
      if (order.status !== 'approved' || order.tracking_code) {
        throw new Error('pedido_mudou');
      }
      if (order.shipping_origem === 'retirada') {
        throw new Error('eh_retirada');
      }
      if (order.melhorenvio_order_id) {
        throw new Error('ja_no_carrinho');
      }
      if (!order.shipping_service_id) {
        throw new Error('nada_pra_trocar');
      }
      const { rowCount } = await pool.query(
        'UPDATE orders SET shipping_carrier = NULL, shipping_service_id = NULL, shipping_origem = NULL WHERE id = $1 AND melhorenvio_order_id IS NULL',
        [order.id]
      );
      if (rowCount === 0) {
        throw new Error('ja_no_carrinho');
      }
      logAdminAcao(req, 'frete_trocado', `pedido #${order.id} → transportadora cotada (${order.shipping_carrier || 'desconhecida'}) removida pra recotar`);
      res.redirect(`${urlBase}?frete_ok=trocado`);
    } catch (err) {
      console.error(`Erro ao trocar transportadora do pedido #${order.id}:`, err.message);
      const codigo = FRETE_ERRO_MSG[err.message] ? err.message : 'api_recusou';
      res.redirect(`${urlBase}?frete_erro=${codigo}`);
    }
  });
}
app.post('/admin/pedidos/:id/frete/trocar', requireAdmin, handlerFreteTrocar('/admin/pedidos'));
app.post('/vendedor/pedidos/:id/frete/trocar', requireVendedor, handlerFreteTrocar('/vendedor/pedidos'));

function handlerFreteCarrinho(urlBase) {
  return asyncHandler(async (req, res) => {
    if (!pool) return res.status(500).send('Banco de dados não configurado.');
    const { rows } = await pool.query('SELECT * FROM orders WHERE id = $1', [req.params.id]);
    const order = rows[0];
    if (!order) return res.redirect(urlBase);

    try {
      if (order.shipping_origem === 'retirada') {
        throw new Error('eh_retirada');
      }
      if (order.melhorenvio_order_id) {
        throw new Error('ja_no_carrinho');
      }
      if (!order.shipping_service_id) {
        throw new Error('sem_servico');
      }
      if (!order.customer_cpf) {
        throw new Error('sem_cpf');
      }
      // Telefone é opcional no checkout, mas a Melhor Envio pode recusar a
      // inserção no carrinho sem um contato do destinatário — melhor avisar
      // isso claramente aqui do que deixar a API devolver um erro genérico.
      if (!order.customer_phone) {
        throw new Error('sem_telefone');
      }

      const resultado = await inserirNoCarrinho({
        orderId: order.id,
        orderNsu: order.preference_id,
        servicoId: order.shipping_service_id,
        pesoKg: Number(order.shipping_weight_kg) || 0.3,
        valorSeguro: valorSeguroDoPedido(order),
        destinatario: {
          name: order.customer_name,
          phone: String(order.customer_phone || '').replace(/\D/g, ''),
          email: order.customer_email,
          document: order.customer_cpf,
          address: order.address,
          number: order.address_number,
          complement: order.address_complement,
          district: order.neighborhood,
          city: order.city,
          state_abbr: order.state,
          postal_code: String(order.cep || '').replace(/\D/g, '')
        },
        produtos: itensParaDeclaracao(order)
      });

      // Preço real cotado pela Melhor Envio pra esse envio (não é o mesmo
      // que order.shipping_cost, o que foi cobrado do cliente — em frete
      // grátis isso fica 0, mas a loja paga esse valor de verdade mesmo
      // assim). Sem registrar aqui, depois não tinha como saber quanto cada
      // pedido custou de verdade — só o extrato bruto da Melhor Envio, sem
      // dizer qual pedido é qual. Campo defensivo (nunca visto o nome exato
      // documentado) — se nenhum bater, fica null em vez de quebrar o fluxo.
      const valorReal = Number(resultado.price ?? resultado.custom_price ?? resultado.total) || null;
      await pool.query(
        'UPDATE orders SET melhorenvio_order_id = $1, melhorenvio_valor_real = $2 WHERE id = $3',
        [resultado.id, valorReal, order.id]
      );
      logAdminAcao(req, 'frete_carrinho', `pedido #${order.id} → item Melhor Envio ${resultado.id}${valorReal ? ` (R$${valorReal})` : ''}`);
      res.redirect(`${urlBase}?frete_ok=carrinho`);
    } catch (err) {
      console.error(`Erro ao inserir pedido #${order.id} no carrinho da Melhor Envio:`, err.message);
      const codigo = FRETE_ERRO_MSG[err.message] ? err.message : 'api_recusou';
      res.redirect(`${urlBase}?frete_erro=${codigo}`);
    }
  });
}
app.post('/admin/pedidos/:id/frete/carrinho', requireAdmin, handlerFreteCarrinho('/admin/pedidos'));
app.post('/vendedor/pedidos/:id/frete/carrinho', requireVendedor, handlerFreteCarrinho('/vendedor/pedidos'));

function handlerFretePagar(urlBase) {
  return asyncHandler(async (req, res) => {
    if (!pool) return res.status(500).send('Banco de dados não configurado.');
    const { rows } = await pool.query('SELECT * FROM orders WHERE id = $1', [req.params.id]);
    const order = rows[0];
    if (!order) return res.redirect(urlBase);

    try {
      if (!order.melhorenvio_order_id) {
        throw new Error('nao_no_carrinho');
      }
      if (order.tracking_code) {
        throw new Error('ja_tem_rastreio');
      }

      // Só chama comprarEtiquetas (que debita a carteira de verdade) se
      // ainda não tiver pago essa etiqueta — se uma tentativa anterior já
      // pagou mas falhou depois (gerar etiqueta ou buscar o rastreio), o
      // retry cai direto pra gerarEtiquetas sem cobrar de novo. Marca ANTES
      // de cobrar, com a condição "ainda não paga" no próprio UPDATE (em vez
      // de checar e só depois marcar): isso faz o banco decidir atomicamente
      // quem "ganha" a corrida, pra um clique duplo rápido (ou um retry de
      // conexão lenta) nunca debitar a carteira duas vezes pela mesma etiqueta.
      if (!order.melhorenvio_etiqueta_paga_em) {
        const { rowCount } = await pool.query(
          'UPDATE orders SET melhorenvio_etiqueta_paga_em = now() WHERE id = $1 AND melhorenvio_etiqueta_paga_em IS NULL',
          [order.id]
        );
        if (rowCount > 0) {
          await comprarEtiquetas([order.melhorenvio_order_id]);
        }
      }
      await gerarEtiquetas([order.melhorenvio_order_id]);

      // A transportadora não devolve o código de rastreio na hora — leva alguns
      // segundos entre a etiqueta ser gerada e a Melhor Envio receber o código
      // de volta. Sem essa espera, a consulta abaixo quase sempre vem vazia.
      let codigo = null;
      for (let tentativa = 0; tentativa < 5 && !codigo; tentativa++) {
        if (tentativa > 0) await new Promise((resolve) => setTimeout(resolve, 4000));
        const rastreio = await rastrearEtiquetas([order.melhorenvio_order_id]);
        codigo = rastreio?.[order.melhorenvio_order_id]?.tracking
          || (Array.isArray(rastreio) ? rastreio.find((r) => String(r.id) === String(order.melhorenvio_order_id))?.tracking : null);
      }
      if (!codigo) {
        throw new Error('sem_codigo_rastreio');
      }

      const { rows: atualizado } = await pool.query('UPDATE orders SET tracking_code = $1 WHERE id = $2 RETURNING *', [codigo, order.id]);
      // Próprio try/catch -- o frete já foi pago e a etiqueta já foi gerada
      // nesse ponto; se só o e-mail falhar, isso não pode cair no catch de
      // baixo (ali embaixo é erro da API do frete) nem fingir pro admin que o
      // pagamento do frete falhou quando na verdade só o aviso por e-mail que
      // não saiu.
      try {
        await enviarEmailRastreio(atualizado[0]);
      } catch (err) {
        console.error(`Falha ao enviar e-mail de rastreio (pedido #${order.id}):`, err);
        Sentry.captureException(err, { extra: { orderId: order.id, email: 'rastreio_frete_pago' } });
      }
      await avisarEnvioWhatsApp(atualizado[0]);
      logAdminAcao(req, 'frete_pago', `pedido #${order.id} → rastreio ${codigo}`);
      res.redirect(`${urlBase}?frete_ok=pago&id=${order.id}`);
    } catch (err) {
      console.error(`Erro ao pagar/gerar etiqueta do pedido #${order.id}:`, err.message);
      const codigo = FRETE_ERRO_MSG[err.message] ? err.message : 'api_recusou';
      res.redirect(`${urlBase}?frete_erro=${codigo}`);
    }
  });
}
app.post('/admin/pedidos/:id/frete/pagar', requireAdmin, handlerFretePagar('/admin/pedidos'));
app.post('/vendedor/pedidos/:id/frete/pagar', requireVendedor, handlerFretePagar('/vendedor/pedidos'));

function handlerFreteEtiqueta(urlBase) {
  return asyncHandler(async (req, res) => {
    if (!pool) return res.status(500).send('Banco de dados não configurado.');
    const { rows } = await pool.query('SELECT * FROM orders WHERE id = $1', [req.params.id]);
    const order = rows[0];
    if (!order?.melhorenvio_order_id) return res.redirect(urlBase);

    try {
      const resultado = await imprimirEtiquetas([order.melhorenvio_order_id]);
      if (!resultado.url) throw new Error('sem_link_impressao');
      res.redirect(resultado.url);
    } catch (err) {
      console.error(`Erro ao imprimir etiqueta do pedido #${order.id}:`, err.message);
      const codigo = FRETE_ERRO_MSG[err.message] ? err.message : 'api_recusou';
      res.redirect(`${urlBase}?frete_erro=${codigo}`);
    }
  });
}
app.get('/admin/pedidos/:id/frete/etiqueta', requireAdmin, handlerFreteEtiqueta('/admin/pedidos'));
app.get('/vendedor/pedidos/:id/frete/etiqueta', requireVendedor, handlerFreteEtiqueta('/vendedor/pedidos'));

// Marca/desmarca "já dei entrada no sistema de vendas" — sem relação com
// o status de pagamento/rastreio do pedido. O João também usa isso (ele tem
// o próprio sistema de vendas pra lançar os pedidos pagos), por isso aceita
// tanto a sessão do admin quanto a do vendedor.
// Valor explícito (req.body.desejado), não mais NOT/flip: um flip reagia a
// reenvio de rede (ver admin.js) desfazendo a marcação sozinho se a resposta
// do primeiro POST se perdesse depois do servidor já ter processado.
function handlerEntrada(urlBase) {
  return asyncHandler(async (req, res) => {
    if (!pool) return res.status(500).send('Banco de dados não configurado.');

    const desejado = req.body?.desejado === '1';
    await pool.query('UPDATE orders SET entrada_sistema = $1 WHERE id = $2', [desejado, req.params.id]);
    logAdminAcao(req, 'entrada_alternada', `pedido #${req.params.id} → ${desejado}`);

    res.redirect(voltarParaPedido(urlBase, req.body?.status, req.params.id));
  });
}
app.post('/admin/pedidos/:id/entrada', requireAdmin, express.urlencoded({ extended: false }), handlerEntrada('/admin/pedidos'));
app.post('/vendedor/pedidos/:id/entrada', requireVendedor, express.urlencoded({ extended: false }), handlerEntrada('/vendedor/pedidos'));

// "Já conferi" do aviso de brinde físico duplicado (free_gift_duplicado) —
// esse campo só é ligado pelo sistema (gerarCupomBrindeSemDuplicar), nunca
// manualmente, então aqui é só dispensar depois que o dono já olhou os
// pedidos envolvidos e decidiu o que fazer (não é um toggle como a entrada
// no sistema de vendas, porque marcar de volta não faria sentido sem o
// sistema ter detectado a duplicidade de novo).
function handlerResolverBrindeDuplicado(urlBase) {
  return asyncHandler(async (req, res) => {
    if (!pool) return res.status(500).send('Banco de dados não configurado.');

    await pool.query('UPDATE orders SET free_gift_duplicado = false WHERE id = $1', [req.params.id]);
    logAdminAcao(req, 'brinde_duplicado_resolvido', `pedido #${req.params.id}`);

    res.redirect(voltarParaPedido(urlBase, req.body?.status, req.params.id));
  });
}
app.post('/admin/pedidos/:id/resolver-brinde-duplicado', requireAdmin, express.urlencoded({ extended: false }), handlerResolverBrindeDuplicado('/admin/pedidos'));
app.post('/vendedor/pedidos/:id/resolver-brinde-duplicado', requireVendedor, express.urlencoded({ extended: false }), handlerResolverBrindeDuplicado('/vendedor/pedidos'));

// Marca pedido de retirada na loja como retirado — esses pedidos nunca têm
// transportadora/rastreio de verdade, então sem essa ação eles ficavam pra
// sempre na fila "Novos" (a_enviar), que só sai de lá com tracking_code
// preenchido. Grava um marcador em tracking_code em vez de criar uma coluna
// nova, mas só quando o pedido É de retirada e ainda NÃO tem nada em
// tracking_code — trava que evita sobrescrever um código de rastreio de
// verdade (ex.: pedido editado manualmente) ou marcar um pedido que não é de
// retirada. Não dispara enviarEmailRastreio: esse e-mail fala em
// transportadora/rastreio, não faz sentido pra quem já retirou pessoalmente.
function handlerRetiradaConfirmada(urlBase) {
  return asyncHandler(async (req, res) => {
    if (!pool) return res.status(500).send('Banco de dados não configurado.');

    await pool.query(
      `UPDATE orders SET tracking_code = $1
       WHERE id = $2 AND shipping_origem = 'retirada' AND (tracking_code IS NULL OR tracking_code = '')`,
      [RETIRADA_MARCADOR, req.params.id]
    );
    logAdminAcao(req, 'retirada_confirmada', `pedido #${req.params.id}`);

    res.redirect(voltarParaPedido(urlBase, req.body?.status, req.params.id));
  });
}
app.post('/admin/pedidos/:id/retirada-confirmada', requireAdmin, express.urlencoded({ extended: false }), handlerRetiradaConfirmada('/admin/pedidos'));
app.post('/vendedor/pedidos/:id/retirada-confirmada', requireVendedor, express.urlencoded({ extended: false }), handlerRetiradaConfirmada('/vendedor/pedidos'));

// Exclui um pedido (ex.: pedidos de teste feitos durante o desenvolvimento).
// Só no painel admin de propósito — ação destrutiva, não faz parte do que o
// João precisa pra administrar o site.
app.post('/admin/pedidos/:id/excluir', requireAdmin, asyncHandler(async (req, res) => {
  if (!pool) return res.status(500).send('Banco de dados não configurado.');

  await pool.query('DELETE FROM orders WHERE id = $1', [req.params.id]);
  logAdminAcao(req, 'pedido_excluido', `pedido #${req.params.id}`);

  res.redirect('/admin/pedidos');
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

// Painel de moderação das avaliações, protegido por senha.
const REVIEW_STATUS_LABEL = { pending: 'Pendente', approved: 'Aprovada', rejected: 'Rejeitada' };

// Sem valor em dinheiro nenhum aqui, então a mesma lógica serve pro admin e
// pro painel do João, só muda o layout/urlBase.
async function renderizarAvaliacoes(req, res, { urlBase, layout }) {
  if (!pool) return res.status(500).send('Banco de dados não configurado.');

  const filtro = ['pending', 'approved', 'rejected'].includes(req.query.status) ? req.query.status : null;

  const { rows } = await pool.query(
    filtro
      ? 'SELECT * FROM reviews WHERE status = $1 ORDER BY created_at DESC LIMIT 300'
      : 'SELECT * FROM reviews ORDER BY created_at DESC LIMIT 300',
    filtro ? [filtro] : []
  );
  const estrelas = (n) => '★'.repeat(n) + '☆'.repeat(5 - n);

  const filtroLink = (status) => `${urlBase}${status ? `?status=${status}` : ''}`;
  const filtros = `
    <div class="filtros">
      <a href="${filtroLink(null)}" class="${!filtro ? 'ativo' : ''}">Todas</a>
      ${Object.keys(REVIEW_STATUS_LABEL).map((s) => `<a href="${filtroLink(s)}" class="${filtro === s ? 'ativo' : ''}">${escapeHtml(REVIEW_STATUS_LABEL[s])}</a>`).join('')}
    </div>
  `;

  const cartoes = rows.map((r) => `
    <div class="avaliacao-card-admin">
      <div class="pedido-topo">
        <div>
          <span class="badge badge-${escapeHtml(r.status)}">${escapeHtml(REVIEW_STATUS_LABEL[r.status] || r.status)}</span>
          <div class="pedido-cliente">${escapeHtml(r.customer_name)}</div>
          <div class="pedido-data">${escapeHtml(new Date(r.created_at).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' }))}${r.product_line ? ` · Comprou: ${escapeHtml(r.product_line)}` : ''}</div>
        </div>
        <div class="pedido-total" style="color:#D66B3E;">${estrelas(r.rating)}</div>
      </div>
      <div class="pedido-itens">${r.comment ? `"${escapeHtml(r.comment)}"` : '<em>(sem comentário)</em>'}</div>
      <div class="pedido-acoes">
        ${r.status !== 'approved' ? `<form method="POST" action="${urlBase}/${r.id}/aprovar"><button type="submit" class="btn-mini btn-mini-primary">Aprovar</button></form>` : ''}
        ${r.status !== 'rejected' ? `<form method="POST" action="${urlBase}/${r.id}/rejeitar"><button type="submit" class="btn-mini btn-mini-danger">Rejeitar</button></form>` : ''}
      </div>
    </div>
  `).join('');

  const body = `
    <h1>Avaliações — Café Só Grãos</h1>
    ${filtros}
    <div class="avaliacao-lista">
      ${cartoes || '<div class="lista-vazia">Nenhuma avaliação encontrada.</div>'}
    </div>
  `;
  res.send(layout({ title: 'Avaliações', ativo: 'avaliacoes', body }));
}

app.get('/admin/avaliacoes', requireAdmin, asyncHandler((req, res) => renderizarAvaliacoes(req, res, { urlBase: '/admin/avaliacoes', layout: adminLayout })));
app.get('/vendedor/avaliacoes', requireVendedor, asyncHandler((req, res) => renderizarAvaliacoes(req, res, { urlBase: '/vendedor/avaliacoes', layout: vendedorLayout })));

function handlerAvaliacaoAcao(urlBase) {
  return asyncHandler(async (req, res) => {
    if (!pool) return res.status(500).send('Banco de dados não configurado.');
    const acao = req.params.acao;
    if (!['aprovar', 'rejeitar'].includes(acao)) return res.status(400).send('Ação inválida.');
    const status = acao === 'aprovar' ? 'approved' : 'rejected';
    await pool.query('UPDATE reviews SET status = $1 WHERE id = $2', [status, req.params.id]);
    logAdminAcao(req, 'avaliacao_' + acao, `avaliação #${req.params.id}`);
    res.redirect(urlBase);
  });
}
app.post('/admin/avaliacoes/:id/:acao', requireAdmin, handlerAvaliacaoAcao('/admin/avaliacoes'));
app.post('/vendedor/avaliacoes/:id/:acao', requireVendedor, handlerAvaliacaoAcao('/vendedor/avaliacoes'));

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

// Lista de contatos captados, protegida por senha. Quem se cadastra no popup
// recebe uma mensagem automática de boas-vindas no WhatsApp 3 min depois (ver
// /admin/whatsapp) — fora isso, contato continua manual, feito por você.
// Sem valor em dinheiro nenhum aqui também — mesma lógica serve pro admin e
// pro painel do João.
async function renderizarLeads(req, res, { urlBase, layout, mostrarLinkWhatsapp, somenteLeitura, ocultarPii }) {
  if (!pool) return res.status(500).send('Banco de dados não configurado.');

  const { rows } = await pool.query('SELECT * FROM leads ORDER BY created_at DESC LIMIT 500');

  const cartoes = rows.map((l) => `
    <div class="pedido-card" id="lead-${l.id}">
      <div class="pedido-topo">
        <div>
          <div class="pedido-cliente">${ocultarPii ? `Contato #${escapeHtml(l.id)}` : escapeHtml(l.name || 'Sem nome')}</div>
          <div class="pedido-data">${escapeHtml(new Date(l.created_at).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' }))}</div>
        </div>
      </div>
      ${l.cadastro_popup ? `<div class="pedido-selos"><span class="selo">🎁 Popup — ganha 2 Drip Coffee na 1ª compra</span></div>` : ''}
      ${ocultarPii ? '' : `
      ${l.email ? `<div class="pedido-detalhe" style="margin-top:10px;"><strong>E-mail:</strong> ${escapeHtml(l.email)}</div>` : ''}
      ${l.phone ? `<div class="pedido-detalhe"><strong>WhatsApp:</strong> ${escapeHtml(l.phone)}</div>` : ''}
      ${l.cep ? `<div class="pedido-detalhe"><strong>CEP:</strong> ${escapeHtml(l.cep.replace(/(\d{5})(\d{3})/, '$1-$2'))}</div>` : ''}
      `}
      ${somenteLeitura ? '' : `
      <form method="POST" action="${urlBase}/${l.id}/contato" class="pedido-entrada${l.contatado ? ' marcada' : ''}">
        <input type="hidden" class="valor-desejado" name="desejado" value="${l.contatado ? '1' : '0'}">
        <label>
          <input type="checkbox" ${l.contatado ? 'checked' : ''}>
          Já entrei em contato
        </label>
      </form>
      `}
    </div>
  `).join('');

  const body = `
    <h1>Contatos — Café Só Grãos</h1>
    <p class="pedido-detalhe" style="margin-bottom:14px;">${rows.length} contato${rows.length === 1 ? '' : 's'} captado${rows.length === 1 ? '' : 's'} pelo formulário do site.${mostrarLinkWhatsapp ? ` Quem se cadastrou no popup recebe boas-vindas automáticas no WhatsApp — veja em <a href="/admin/whatsapp">Configurar WhatsApp</a>.` : ''}</p>
    <div class="pedido-lista">
      ${cartoes || '<div class="lista-vazia">Nenhum contato captado ainda.</div>'}
    </div>
  `;
  res.send(layout({ title: 'Contatos', ativo: 'leads', body }));
}

app.get('/admin/leads', requireAdmin, asyncHandler((req, res) => renderizarLeads(req, res, { urlBase: '/admin/leads', layout: adminLayout, mostrarLinkWhatsapp: true })));
app.get('/vendedor/contatos', requireVendedor, asyncHandler((req, res) => renderizarLeads(req, res, { urlBase: '/vendedor/contatos', layout: vendedorLayout, mostrarLinkWhatsapp: false })));

// Marca/desmarca "já entrei em contato" de um lead — controle manual, só
// pra não se perder entre quem já foi chamado e quem falta.
// Valor explícito (req.body.desejado), não mais NOT/flip — ver comentário
// igual em handlerEntrada acima (reenvio de rede podia desfazer sozinho).
function handlerLeadContato(urlBase) {
  return asyncHandler(async (req, res) => {
    if (!pool) return res.status(500).send('Banco de dados não configurado.');

    const desejado = req.body?.desejado === '1';
    await pool.query('UPDATE leads SET contatado = $1 WHERE id = $2', [desejado, req.params.id]);
    logAdminAcao(req, 'lead_contato_alternado', `lead #${req.params.id} → ${desejado}`);

    // Âncora pro próprio card — mesma correção do checkbox de pedidos, pra
    // não voltar pro topo da lista toda vez que marcar um contato.
    res.redirect(`${urlBase}#lead-${req.params.id}`);
  });
}
app.post('/admin/leads/:id/contato', requireAdmin, express.urlencoded({ extended: false }), handlerLeadContato('/admin/leads'));
app.post('/vendedor/contatos/:id/contato', requireVendedor, express.urlencoded({ extended: false }), handlerLeadContato('/vendedor/contatos'));

// Cupons de influenciador: criados manualmente aqui pelo dono, um código por
// influenciador, pra saber quanto cada um vendeu (pedido com esse
// influencer_coupon_id) e quanto pagar de comissão. Desconto do cliente é
// sempre 5% fixo (decisão do dono) -- só a comissão % varia por cupom. Só
// o admin mexe aqui (dinheiro/comissão), diferente de pedidos/leads que o
// João também vê.
const CUPOM_ERRO_MSG = {
  codigo_invalido: 'Código inválido — use só letras e números, de 3 a 20 caracteres.',
  codigo_duplicado: 'Já existe um cupom com esse código.',
  nome_vazio: 'Informe o nome do influenciador.',
  comissao_invalida: 'Comissão inválida — informe um número entre 0,1 e 50.'
};

app.get('/admin/cupons', requireAdmin, asyncHandler(async (req, res) => {
  if (!pool) return res.status(500).send('Banco de dados não configurado.');

  // "Vendido" aqui é sem frete (mesmo conceito de "líquido" já usado em
  // /admin/pedidos) -- frete não é venda que o influenciador gerou, é custo
  // de envio, não faz sentido entrar na base de cálculo da comissão.
  const { rows } = await pool.query(`
    SELECT c.*,
      COUNT(o.id) FILTER (WHERE o.status = 'approved') AS pedidos_aprovados,
      COALESCE(SUM(o.total - COALESCE(o.shipping_cost, 0)) FILTER (WHERE o.status = 'approved'), 0) AS vendido_sem_frete
    FROM influencer_coupons c
    LEFT JOIN orders o ON o.influencer_coupon_id = c.id
    GROUP BY c.id
    ORDER BY c.created_at DESC
  `);

  const linhas = rows.map((c) => {
    const vendido = Number(c.vendido_sem_frete);
    const comissao = vendido * Number(c.commission_percent) / 100;
    return `
    <tr id="cupom-${c.id}">
      <td><strong>${escapeHtml(c.code)}</strong></td>
      <td>${escapeHtml(c.influencer_name)}</td>
      <td>${escapeHtml(c.pedidos_aprovados)}</td>
      <td>${reais(vendido)}</td>
      <td>${escapeHtml(c.commission_percent)}%</td>
      <td><strong>${reais(comissao)}</strong></td>
      <td>
        <form method="POST" action="/admin/cupons/${c.id}/ativo" class="pedido-entrada${c.active ? ' marcada' : ''}">
          <input type="hidden" class="valor-desejado" name="desejado" value="${c.active ? '1' : '0'}">
          <label><input type="checkbox" ${c.active ? 'checked' : ''}> Ativo</label>
        </form>
      </td>
    </tr>
  `;
  }).join('');

  const erroMsg = CUPOM_ERRO_MSG[req.query.erro];

  const body = `
    <h1>Cupons de influenciador — Café Só Grãos</h1>
    <p class="pedido-detalhe" style="margin-bottom:14px;">Cada cupom dá 5% de desconto pro cliente e pode ser usado por qualquer CPF uma única vez (cupons diferentes continuam liberados pro mesmo CPF). Use pra saber quanto cada influenciador vendeu e quanto pagar de comissão.</p>
    ${erroMsg ? `<p class="aviso-frete aviso-frete-erro">${escapeHtml(erroMsg)}</p>` : ''}

    <section>
      <h2>Novo cupom</h2>
      <form method="POST" action="/admin/cupons" style="display:flex;flex-wrap:wrap;gap:10px;align-items:flex-end;">
        <div>
          <label style="display:block;font-size:12px;color:#8a6f5c;margin-bottom:4px;">Código</label>
          <input type="text" name="code" placeholder="MARIA10" maxlength="20" required style="text-transform:uppercase;">
        </div>
        <div>
          <label style="display:block;font-size:12px;color:#8a6f5c;margin-bottom:4px;">Influenciador</label>
          <input type="text" name="influencer_name" placeholder="Nome" maxlength="100" required>
        </div>
        <div>
          <label style="display:block;font-size:12px;color:#8a6f5c;margin-bottom:4px;">Comissão (%)</label>
          <input type="text" name="commission_percent" placeholder="10" inputmode="decimal" style="width:70px;" required>
        </div>
        <button type="submit" class="btn-mini btn-mini-primary">Criar cupom</button>
      </form>
    </section>

    <section>
      <h2>Cupons criados</h2>
      ${rows.length ? `
      <table class="mini">
        <thead><tr><th>Código</th><th>Influenciador</th><th>Pedidos aprovados</th><th>Vendido (sem frete)</th><th>Comissão</th><th>A pagar</th><th>Ativo</th></tr></thead>
        <tbody>${linhas}</tbody>
      </table>
      ` : '<div class="lista-vazia">Nenhum cupom criado ainda.</div>'}
    </section>
  `;
  res.send(adminLayout({ title: 'Cupons', ativo: 'cupons', body }));
}));

// Cria um cupom novo -- código vira sempre maiúsculo (a validação no checkout
// já compara por UPPER(), mas gravar maiúsculo evita qualquer confusão ao
// olhar a tabela/painel depois).
app.post('/admin/cupons', requireAdmin, express.urlencoded({ extended: false }), asyncHandler(async (req, res) => {
  if (!pool) return res.status(500).send('Banco de dados não configurado.');

  const code = String(req.body?.code || '').trim().toUpperCase();
  const influencerName = String(req.body?.influencer_name || '').trim().slice(0, 100);
  const commissionPercent = Number(String(req.body?.commission_percent || '').replace(',', '.'));

  if (!/^[A-Z0-9]{3,20}$/.test(code)) {
    return res.redirect('/admin/cupons?erro=codigo_invalido');
  }
  if (!influencerName) {
    return res.redirect('/admin/cupons?erro=nome_vazio');
  }
  if (!Number.isFinite(commissionPercent) || commissionPercent <= 0 || commissionPercent > 50) {
    return res.redirect('/admin/cupons?erro=comissao_invalida');
  }

  try {
    await pool.query(
      `INSERT INTO influencer_coupons (code, influencer_name, commission_percent) VALUES ($1, $2, $3)`,
      [code, influencerName, commissionPercent]
    );
  } catch (err) {
    if (err.code === '23505') {
      return res.redirect('/admin/cupons?erro=codigo_duplicado');
    }
    throw err;
  }

  logAdminAcao(req, 'cupom_criado', `código ${code} (${influencerName}, ${commissionPercent}%)`);
  res.redirect('/admin/cupons');
}));

// Desativa/reativa um cupom -- nunca exclui (o histórico de pedidos que já
// usaram esse cupom precisa continuar aparecendo certo no painel e na soma
// de comissão). Desativado só impede uso NOVO no checkout (ver
// /api/create-preference).
// Valor explícito (req.body.desejado), não mais NOT/flip — um reenvio de
// rede (ver admin.js) podia reativar sozinho um cupom que o dono tinha
// acabado de desativar por abuso, sem nenhum aviso.
app.post('/admin/cupons/:id/ativo', requireAdmin, express.urlencoded({ extended: false }), asyncHandler(async (req, res) => {
  if (!pool) return res.status(500).send('Banco de dados não configurado.');

  const desejado = req.body?.desejado === '1';
  await pool.query('UPDATE influencer_coupons SET active = $1 WHERE id = $2', [desejado, req.params.id]);
  logAdminAcao(req, 'cupom_ativo_alternado', `cupom #${req.params.id}`);
  res.redirect(`/admin/cupons#cupom-${req.params.id}`);
}));

// Painel do WhatsApp — API oficial da Meta (ver whatsapp-oficial.js), sem QR
// code: a conexão é só variável de ambiente (WHATSAPP_TOKEN/WHATSAPP_WABA_ID).
app.get('/admin/whatsapp', requireAdmin, asyncHandler(async (req, res) => {
  const status = getStatusWhatsApp();
  const [
    msgBoasVindas, msgConfirmacao, msgFeedback, msgRecompra, msgReengajamento, destaqueReengajamento,
    reengajamentoPausado, retomarConversaPausado, recompraPausado
  ] = await Promise.all([
    buscarMensagemConfig('boas_vindas'),
    buscarMensagemConfig('confirmacao_compra'),
    buscarMensagemConfig('feedback_pedido'),
    buscarMensagemConfig('lembrete_recompra'),
    buscarMensagemConfig('reengajamento'),
    buscarMensagemConfig('destaque_reengajamento'),
    fluxoPausado('reengajamento_pausado'),
    fluxoPausado('retomar_conversa_pausado'),
    fluxoPausado('recompra_pausado')
  ]);

  const statusLabel = status === 'conectado' ? '🟢 Conectado' : '🔴 Não configurado';
  // Trava mais ampla do que a do próprio fluxo — mesmo com o toggle em
  // "ativo", nenhuma das duas filas manda nada de verdade sem WhatsApp
  // conectado e com automacoesWhatsAppPausadas() desligada.
  const bloqueadoPorOutraCausa = automacoesWhatsAppPausadas() || status !== 'conectado';

  const cardFluxoPausavel = (titulo, explicacao, fluxoKey, pausado) => {
    const efetivamentePausado = pausado || bloqueadoPorOutraCausa;
    const avisoBloqueio = !pausado && bloqueadoPorOutraCausa
      ? `<div class="pedido-detalhe" style="margin-top:6px;color:#8a5a3b;">Ativado aqui, mas ainda não manda nada de verdade porque ${automacoesWhatsAppPausadas() ? 'as automações gerais estão pausadas' : 'o WhatsApp não está conectado'} (ver acima).</div>`
      : '';
    return `
    <div class="pedido-card" style="max-width:480px;margin-top:12px;background:${efetivamentePausado ? '#FBE2E2' : '#E3F4E1'};">
      <div class="pedido-cliente" style="color:${efetivamentePausado ? '#C53030' : '#2F7A3A'};">${efetivamentePausado ? '⏸️' : '▶️'} ${escapeHtml(titulo)} ${efetivamentePausado ? 'pausado' : 'ativo'}</div>
      <div class="pedido-detalhe" style="margin-top:4px;">${explicacao}</div>
      ${avisoBloqueio}
      <form method="POST" action="/admin/whatsapp/toggle/${fluxoKey}" style="margin-top:10px;">
        <button type="submit" class="btn-mini ${pausado ? 'btn-mini-primary' : ''}">${pausado ? 'Reativar' : 'Pausar'}</button>
      </form>
    </div>`;
  };

  const body = `
    <h1>WhatsApp — Café Só Grãos</h1>
    <p class="pedido-detalhe" style="margin-bottom:14px;">Integração oficial (WhatsApp Business Platform / Cloud API da Meta) — sem QR code, sem risco de bloqueio por conexão não-oficial. Configurada direto no Railway (variáveis WHATSAPP_TOKEN e WHATSAPP_WABA_ID), não tem nada pra conectar aqui.</p>
    <div class="pedido-card" style="max-width:360px;">
      <div class="pedido-topo"><div class="pedido-cliente">Status: ${statusLabel}</div></div>
      ${status !== 'conectado' ? `<div class="pedido-detalhe" style="margin-top:4px;color:#8a5a3b;">Faltam variáveis de ambiente no Railway (WHATSAPP_TOKEN e/ou WHATSAPP_WABA_ID).</div>` : ''}
    </div>
    ${automacoesWhatsAppPausadas() ? `<div class="pedido-card" style="max-width:480px;margin-top:12px;background:#FBE2E2;"><div class="pedido-cliente" style="color:#C53030;">⏸️ Automações pausadas</div><div class="pedido-detalhe" style="margin-top:4px;">Boas-vindas, confirmação de compra, feedback, recompra e reengajamento não estão saindo pra clientes de verdade (variável WHATSAPP_AUTOMACOES_PAUSADAS=true no Railway). A IA ainda responde quem chamar a loja primeiro.</div></div>` : ''}
    ${cardFluxoPausavel(
      'Reengajamento de leads',
      'Mensagem de marketing por iniciativa da loja pra quem só deu telefone no popup e nunca comprou (até 4x), excluindo quem se cadastrou antes do popup pedir consentimento de WhatsApp (23/11/2026). Foi a rotina de maior volume mandando mensagem pro número que foi banido pela Meta. Antes de reativar: confirme no WhatsApp Manager que o template "reengajamento_interesse" está aprovado como Marketing.',
      'reengajamento',
      reengajamentoPausado
    )}
    ${cardFluxoPausavel(
      'Retomar conversa esfriada',
      'Mensagem casual de madrugada pra puxar de novo quem conversou com a IA ontem e não respondeu mais. Manda pelo template "retomar_conversa_atendimento" (não mais texto livre) — enquanto a Meta não aprovar esse template, reativar aqui só gera tentativa de envio com erro, sem mandar nada de verdade pro cliente.',
      'retomar-conversa',
      retomarConversaPausado
    )}
    ${cardFluxoPausavel(
      'Lembrete de recompra',
      'Mensagem de marketing por iniciativa da loja, 30 dias após a compra, pra quem já comprou antes. Diferente do reengajamento e do retomar-conversa, continua pausado mesmo depois de religar os outros dois: o telefone usado aqui vem do checkout do site, sem nenhum opt-in específico de marketing — ainda em aberto com o dono como tratar esse consentimento antes de voltar a mandar.',
      'recompra',
      recompraPausado
    )}

    <h2 style="margin-top:28px;">Testar a IA</h2>
    <p class="pedido-detalhe" style="margin-bottom:14px;">Converse direto com a IA aqui, sem passar pelo WhatsApp de verdade e sem nenhum risco pra cliente real — nenhum pedido é criado e nenhuma escalação é enviada de verdade nessa conversa de teste.</p>
    <a href="/admin/whatsapp/testar-ia" class="btn-mini btn-mini-primary" style="display:inline-block;text-decoration:none;">Testar a IA →</a>

    <h2 style="margin-top:28px;">Conversas da IA</h2>
    <p class="pedido-detalhe" style="margin-bottom:14px;">Veja o que a IA está respondendo pros clientes, pra fiscalizar o atendimento.</p>
    <a href="/admin/whatsapp/conversas" class="btn-mini btn-mini-primary" style="display:inline-block;text-decoration:none;">Ver conversas →</a>

    <h2 style="margin-top:28px;">Mensagens automáticas enviadas</h2>
    <p class="pedido-detalhe" style="margin-bottom:14px;">Veja quem já recebeu boas-vindas, feedback, recompra e reengajamento.</p>
    <a href="/admin/whatsapp/enviados" class="btn-mini btn-mini-primary" style="display:inline-block;text-decoration:none;">Ver envios →</a>

    <h2 style="margin-top:28px;">Torra em destaque</h2>
    <p class="pedido-detalhe" style="margin-bottom:14px;">Esse texto <strong>entra direto</strong> na mensagem de reengajamento (sem precisar reaprovar nada no Meta) — atualize sempre que mudar a torra que você quer destacar.</p>
    <form method="POST" action="/admin/whatsapp/destaque" class="pedido-card" style="max-width:480px;display:block;">
      <label style="display:block;font-weight:700;margin-bottom:6px;">"Tô com uma torra fresquinha aqui: ___"</label>
      <input type="text" name="destaque_reengajamento" maxlength="200" value="${escapeHtml(destaqueReengajamento)}" style="width:100%;font-family:inherit;padding:10px;border-radius:8px;border:1px solid #ddd;margin-bottom:16px;">
      <button type="submit" class="btn-mini btn-mini-primary">Salvar destaque</button>
    </form>

    <h2 style="margin-top:28px;">Mensagens automáticas</h2>
    <p class="pedido-detalhe" style="margin-bottom:14px;">⚠️ Essas mensagens são iniciadas pela loja (o cliente não mandou nada antes), então só podem sair como <strong>template aprovado pelo Meta</strong> — o texto abaixo é só referência do que está aprovado. Editar aqui <strong>não muda</strong> o que é enviado de verdade; pra mudar a redação é preciso reenviar o template pro Meta e esperar aprovação de novo. Placeholders: <code>{nome}</code> (já vem com ", " na frente), só na confirmação de compra <code>{pedido}</code>, e só no reengajamento <code>{destaque}</code> (esse sim editável acima, sem reaprovação).</p>
    <form method="POST" action="/admin/whatsapp/mensagens" class="pedido-card" style="max-width:480px;display:block;">
      <label style="display:block;font-weight:700;margin-bottom:6px;">Boas-vindas (3 min após cadastro no popup)</label>
      <textarea name="boas_vindas" rows="6" style="width:100%;font-family:inherit;padding:10px;border-radius:8px;border:1px solid #ddd;margin-bottom:16px;">${escapeHtml(msgBoasVindas)}</textarea>

      <label style="display:block;font-weight:700;margin-bottom:6px;">Confirmação de compra (pagamento aprovado)</label>
      <textarea name="confirmacao_compra" rows="6" style="width:100%;font-family:inherit;padding:10px;border-radius:8px;border:1px solid #ddd;margin-bottom:16px;">${escapeHtml(msgConfirmacao)}</textarea>

      <label style="display:block;font-weight:700;margin-bottom:6px;">Feedback do pedido (10 dias após compra)</label>
      <textarea name="feedback_pedido" rows="4" style="width:100%;font-family:inherit;padding:10px;border-radius:8px;border:1px solid #ddd;margin-bottom:16px;">${escapeHtml(msgFeedback)}</textarea>

      <label style="display:block;font-weight:700;margin-bottom:6px;">Lembrete de recompra (30 dias após compra)</label>
      <textarea name="lembrete_recompra" rows="4" style="width:100%;font-family:inherit;padding:10px;border-radius:8px;border:1px solid #ddd;margin-bottom:16px;">${escapeHtml(msgRecompra)}</textarea>

      <label style="display:block;font-weight:700;margin-bottom:6px;">Reengajamento (1x/semana, até 4x, quem nunca comprou)</label>
      <textarea name="reengajamento" rows="4" style="width:100%;font-family:inherit;padding:10px;border-radius:8px;border:1px solid #ddd;margin-bottom:16px;">${escapeHtml(msgReengajamento)}</textarea>

      <button type="submit" class="btn-mini btn-mini-primary">Salvar referência</button>
    </form>
  `;
  res.send(adminLayout({ title: 'WhatsApp', ativo: 'whatsapp', body }));
}));

// Salva o texto das mensagens automáticas — editável pelo dono sem precisar
// mexer em código.
app.post('/admin/whatsapp/mensagens', requireAdmin, express.urlencoded({ extended: false }), asyncHandler(async (req, res) => {
  if (!pool) return res.status(500).send('Banco de dados não configurado.');
  const boasVindas = String(req.body?.boas_vindas || '').trim().slice(0, 1000);
  const confirmacao = String(req.body?.confirmacao_compra || '').trim().slice(0, 1000);
  const feedback = String(req.body?.feedback_pedido || '').trim().slice(0, 1000);
  const recompra = String(req.body?.lembrete_recompra || '').trim().slice(0, 1000);
  const reengajamento = String(req.body?.reengajamento || '').trim().slice(0, 1000);
  if (!boasVindas || !confirmacao || !feedback || !recompra || !reengajamento) return res.status(400).send('Preencha as cinco mensagens.');

  await pool.query(
    `INSERT INTO mensagens_config (chave, texto) VALUES
       ('boas_vindas', $1), ('confirmacao_compra', $2), ('feedback_pedido', $3), ('lembrete_recompra', $4), ('reengajamento', $5)
     ON CONFLICT (chave) DO UPDATE SET texto = EXCLUDED.texto`,
    [boasVindas, confirmacao, feedback, recompra, reengajamento]
  );
  logAdminAcao(req, 'mensagens_whatsapp_atualizadas', '');
  res.redirect('/admin/whatsapp');
}));

// Diferente da rota acima, esse texto entra de verdade na próxima mensagem
// de reengajamento enviada (é só o valor da variável {{2}} do template já
// aprovado) — não precisa reaprovação no Meta pra mudar.
app.post('/admin/whatsapp/destaque', requireAdmin, express.urlencoded({ extended: false }), asyncHandler(async (req, res) => {
  if (!pool) return res.status(500).send('Banco de dados não configurado.');
  const destaque = String(req.body?.destaque_reengajamento || '').trim().slice(0, 200);
  if (!destaque) return res.status(400).send('Preencha o destaque.');

  await upsertMensagemConfig('destaque_reengajamento', destaque);
  logAdminAcao(req, 'destaque_reengajamento_atualizado', '');
  res.redirect('/admin/whatsapp');
}));

// Liga/desliga reengajamento e retomar-conversa direto pelo painel (ver
// fluxoPausado) — sem precisar editar código nem esperar deploy do Railway
// pra pausar de novo se algo der errado. Lista de fluxos pausáveis por essa
// rota: adicionar um novo é só adicionar uma entrada aqui.
const FLUXOS_PAUSAVEIS = {
  'reengajamento': { chave: 'reengajamento_pausado', nomeAcao: 'reengajamento_toggle' },
  'retomar-conversa': { chave: 'retomar_conversa_pausado', nomeAcao: 'retomar_conversa_toggle' },
  'recompra': { chave: 'recompra_pausado', nomeAcao: 'recompra_toggle' }
};

app.post('/admin/whatsapp/toggle/:fluxo', requireAdmin, asyncHandler(async (req, res) => {
  if (!pool) return res.status(500).send('Banco de dados não configurado.');
  const fluxo = FLUXOS_PAUSAVEIS[req.params.fluxo];
  if (!fluxo) return res.status(404).send('Fluxo desconhecido.');
  // UPDATE...CASE atômico em vez de ler-depois-escrever — dois cliques quase
  // juntos (duplo clique, duas abas) não perdem um ao outro na corrida.
  const { rows } = await pool.query(
    `UPDATE mensagens_config SET texto = CASE texto WHEN 'false' THEN 'true' ELSE 'false' END
     WHERE chave = $1 RETURNING texto`,
    [fluxo.chave]
  );
  const novoPausado = rows[0]?.texto !== 'false';
  logAdminAcao(req, fluxo.nomeAcao, novoPausado ? 'pausado' : 'reativado');
  res.redirect('/admin/whatsapp');
}));

// Telefone reservado (nunca bate com um número real) só pra guardar o
// histórico da conversa de teste — assim ela usa o mesmo responderMensagem()
// de produção (catálogo real, mesmas regras) sem se misturar com conversa de
// cliente nenhum.
const TELEFONE_TESTE_IA = '00000000000';

// Renderiza a tela de teste da IA (GET e, depois de mandar mensagem, o
// próprio POST já re-renderiza aqui em vez de redirecionar — assim dá pra
// mostrar o aviso de escalação daquela rodada sem precisar guardar estado
// em lugar nenhum).
async function renderizarTestarIA(req, res, { avisoEscalacao, avisoTrocaDevolucao } = {}) {
  if (!pool) return res.status(500).send('Banco de dados não configurado.');
  const { rows: mensagens } = await pool.query(
    `SELECT role, content, created_at FROM whatsapp_mensagens WHERE phone = $1 ORDER BY created_at ASC`,
    [TELEFONE_TESTE_IA]
  );

  const body = `
    <a href="/admin/whatsapp" style="display:inline-block;margin-bottom:14px;">← WhatsApp</a>
    <h1>Testar a IA</h1>
    <div class="pedido-card" style="max-width:560px;background:#FFF4E5;margin-bottom:16px;">
      <div class="pedido-detalhe">🧪 Conversa de teste — <strong>nada aqui sai pra cliente real</strong>: nenhuma mensagem é enviada por WhatsApp, nenhum pedido é criado de verdade e nenhuma escalação chega no seu celular. A IA responde com o catálogo e as regras reais, só pra você treinar/validar antes de voltar a falar com clientes de verdade.</div>
    </div>
    ${!process.env.ANTHROPIC_API_KEY ? `<div class="pedido-card" style="max-width:560px;background:#FBE2E2;margin-bottom:16px;"><div class="pedido-detalhe" style="color:#C53030;">ANTHROPIC_API_KEY não configurada — a IA não vai conseguir responder.</div></div>` : ''}
    ${avisoEscalacao ? `<div class="pedido-card" style="max-width:560px;background:#FDEFC9;margin-bottom:16px;"><div class="pedido-detalhe">⚠️ Nessa resposta, a IA teria chamado o diretor (escalado pra um humano). Motivo: "${escapeHtml(avisoEscalacao)}"</div></div>` : ''}
    ${avisoTrocaDevolucao ? `<div class="pedido-card" style="max-width:560px;background:#FDEFC9;margin-bottom:16px;"><div class="pedido-detalhe">⚠️ Nessa resposta, a IA teria avisado o João (financeiro) sobre troca/devolução. Motivo: "${escapeHtml(avisoTrocaDevolucao)}"</div></div>` : ''}
    <div style="display:flex;flex-direction:column;gap:10px;max-width:560px;margin-bottom:20px;">
      ${mensagens.length === 0 ? '<p class="pedido-detalhe">Nenhuma mensagem ainda — escreva como se fosse um cliente, abaixo.</p>' : mensagens.map(renderizarBolhasMensagem).join('')}
    </div>
    <form method="POST" action="/admin/whatsapp/testar-ia" class="pedido-card" style="max-width:560px;display:block;">
      <label style="display:block;font-weight:700;margin-bottom:6px;">Mensagem (como se fosse o cliente)</label>
      <textarea id="mensagem-nova" name="mensagem" rows="3" required style="width:100%;font-family:inherit;padding:10px;border-radius:8px;border:1px solid #ddd;margin-bottom:12px;" placeholder="Ex: oi, qual café vocês recomendam pra quem gosta de um café mais suave?"></textarea>
      <button type="submit" class="btn-mini btn-mini-primary">Enviar</button>
    </form>
    ${mensagens.length > 0 ? `
    <form method="POST" action="/admin/whatsapp/testar-ia/limpar" style="margin-top:10px;">
      <button type="submit" class="btn-mini" onclick="return confirm('Apagar essa conversa de teste e começar do zero?');">Limpar conversa de teste</button>
    </form>` : ''}
    <script>
      // Depois de enviar, a página recarrega do zero — sem isso o dono cai
      // lá no topo (nav/aviso) e tem que rolar até a última mensagem + caixa
      // de texto toda vez pra continuar a conversa. Espera o "load" (fontes,
      // imagens, layout final) porque rolar cedo demais (direto no parse do
      // <script>) é desfeito depois por reflows da página ainda montando.
      window.addEventListener('load', function () {
        var caixa = document.getElementById('mensagem-nova');
        if (caixa) {
          caixa.scrollIntoView({ block: 'center' });
          caixa.focus();
        }
      });
    </script>
  `;
  res.send(adminLayout({ title: 'Testar a IA', ativo: 'whatsapp', body }));
}

app.get('/admin/whatsapp/testar-ia', requireAdmin, asyncHandler(async (req, res) => {
  await renderizarTestarIA(req, res);
}));

// Mesmas ferramentas da IA de verdade, só trocando as com efeito colateral
// real (criar pedido / avisar o dono / avisar o João) por versões que não
// tocam em nada — assim o dono pode testar o fechamento de pedido e as
// escalações de ponta a ponta sem gerar pedido fantasma no banco, sem se
// auto-spammar e sem mandar WhatsApp de verdade pro João. Faltava
// notificarTrocaDevolucao aqui (ferramenta nova, adicionada depois dessa
// tela) — sem o mock, testar um cenário de troca/devolução quebrava com
// "notificarTrocaDevolucao is not a function" em vez de simular.
app.post('/admin/whatsapp/testar-ia', requireAdmin, express.urlencoded({ extended: false }), asyncHandler(async (req, res) => {
  if (!pool) return res.status(500).send('Banco de dados não configurado.');
  const mensagem = String(req.body?.mensagem || '').trim();
  if (!mensagem) return res.status(400).send('Escreva uma mensagem.');

  let motivoEscalado = null;
  let motivoTrocaDevolucao = null;
  let produtoInteresseMarcado = null;
  try {
    // Mesma fila por telefone da conversa de verdade (ver
    // executarEmFilaPorTelefone em whatsapp-oficial.js) — sem isso, um
    // duplo clique ou duas abas nesse formulário rodam dois
    // responderMensagem(TELEFONE_TESTE_IA, ...) ao mesmo tempo e corrompem
    // a alternância do histórico de teste do mesmo jeito que corrompia na
    // conversa real antes dessa correção.
    await executarEmFilaPorTelefone(TELEFONE_TESTE_IA, async () => {
      const { texto } = await responderMensagem(TELEFONE_TESTE_IA, mensagem, {
        pool,
        PRODUCTS,
        consultarPedidoPorTelefone,
        criarPedidoViaAtendimento: async () => ({
          aviso: 'TESTE: nenhum pedido real foi criado nem link de pagamento gerado — isso é só uma simulação pro dono treinar a IA.',
          link: 'https://exemplo.invalido/pagamento-de-teste',
          // Mesmo formato do retorno real (ver criarPedidoViaAtendimento),
          // mesmo que a IA não use esses dois campos pra decidir nada hoje
          // (depois de criar_pedido, a regra RECLAMAÇÃO DE FRETE sempre
          // escala em vez de reexplicar) — evita que o mock e a função real
          // divirjam de forma e quebre silenciosamente se isso mudar.
          origem: 'melhorenvio',
          gratis: false
        }),
        // calcular_frete não cria nada, só consulta o cálculo (igual à
        // calculadora de frete do site) — sem risco nenhum usar a função real
        // aqui também, igual já acontece com buscarClienteConhecido abaixo.
        calcularFretePreviewViaAtendimento,
        // Mesma regra do item acima: calcular blackFridayInfo com a função
        // real (não dá pra "simular" se a Black está ativa sem arriscar o
        // teste mostrar um prompt diferente do que o atendimento real usa
        // agora). Mandar a imagem de verdade pro número de teste também usa
        // a função real -- não é criação de pedido nem cobrança nenhuma,
        // então não precisa de mock como criarPedidoViaAtendimento acima.
        blackFridayInfo: blackFridayInfoParaPrompt(),
        enviarImagemPromocional: enviarImagemPromocionalViaAtendimento,
        escalarAtendimento: async (_telefoneCliente, motivo) => {
          motivoEscalado = motivo || 'não especificado';
        },
        notificarTrocaDevolucao: async (_telefoneCliente, motivo) => {
          motivoTrocaDevolucao = motivo || 'não especificado';
        },
        marcarInteresseSemFechamento: async (_telefone, produtoInteresse) => {
          produtoInteresseMarcado = produtoInteresse || 'não especificado';
        },
        // Simulação nunca grava descadastro de verdade nem avisa o João.
        registrarDescadastro: async () => {},
        notificarAtacado: async () => {},
        registrarAutorizacaoPedido: async () => {},
        // Usa a função real (só leitura, sem risco nenhum na simulação): sem
        // isso, o teste sempre tratava o número de teste como desconhecido,
        // então nunca reproduzia como a IA trata um contato cadastrado (ex:
        // cliente de empresa recorrente, já reconhecido pelo nome).
        buscarClienteConhecido
      });
      if (texto) await salvarRespostaAssistente(pool, TELEFONE_TESTE_IA, texto);
    });
  } catch (err) {
    console.error('[admin/testar-ia] falha ao gerar resposta de teste:', err.message);
    return res.status(500).send(`Erro ao gerar resposta: ${escapeHtml(err.message)}`);
  }

  await renderizarTestarIA(req, res, { avisoEscalacao: motivoEscalado, avisoTrocaDevolucao: motivoTrocaDevolucao });
}));

app.post('/admin/whatsapp/testar-ia/limpar', requireAdmin, asyncHandler(async (req, res) => {
  if (!pool) return res.status(500).send('Banco de dados não configurado.');
  // Na mesma fila do telefone de teste (ver executarEmFilaPorTelefone em
  // whatsapp-oficial.js) — sem isso, limpar numa aba enquanto uma rodada de
  // teste ainda está rodando noutra apaga o histórico no meio da leitura/
  // escrita dessa rodada, quebrando a alternância do mesmo jeito que a fila
  // foi criada pra evitar.
  await executarEmFilaPorTelefone(TELEFONE_TESTE_IA, () =>
    pool.query(`DELETE FROM whatsapp_mensagens WHERE phone = $1`, [TELEFONE_TESTE_IA])
  );
  res.redirect('/admin/whatsapp/testar-ia');
}));

// Nome de cada modelo em português, pra tela de mensagens enviadas.
const NOMES_TEMPLATES = {
  [WHATSAPP_TEMPLATES.boas_vindas]: 'Boas-vindas (antiga)',
  [WHATSAPP_TEMPLATES.boas_vindas_nova]: 'Boas-vindas',
  [WHATSAPP_TEMPLATES.lembrete_brinde]: 'Lembrete do brinde',
  [WHATSAPP_TEMPLATES.confirmacao_compra]: 'Pedido confirmado',
  [WHATSAPP_TEMPLATES.pedido_enviado]: 'Pedido enviado (rastreio)',
  [WHATSAPP_TEMPLATES.lembrete_pagamento]: 'Lembrete de pagamento (ajuda)',
  [WHATSAPP_TEMPLATES.cobranca_pendente]: 'Lembrete de pagamento',
  [WHATSAPP_TEMPLATES.feedback_pedido]: 'Gostou do café?',
  [WHATSAPP_TEMPLATES.lembrete_recompra]: 'Lembrete de recompra',
  [WHATSAPP_TEMPLATES.reengajamento]: 'Reengajamento',
  [WHATSAPP_TEMPLATES.followup_interesse]: 'Retorno de interesse',
  [WHATSAPP_TEMPLATES.retomar_conversa]: 'Retomar conversa parada'
};

// Histórico de quem já recebeu cada mensagem automática (boas-vindas,
// feedback, recompra, reengajamento) — diferente de "/conversas", que é só
// diálogo de ida e volta com a IA. Esses 4 disparos são de mão única e não
// ficam salvos em whatsapp_mensagens, só nas próprias colunas de controle
// de cada fila — por isso essa tela lê direto delas.
app.get('/admin/whatsapp/enviados', requireAdmin, asyncHandler(async (req, res) => {
  if (!pool) return res.status(500).send('Banco de dados não configurado.');

  const [leitura, boasVindas, feedback, recompra, reengajamento, cobranca, semContato] = await Promise.all([
    // Respondeu = o cliente escreveu até 3 dias depois da mensagem.
    pool.query(`
      SELECT m.template_nome, COUNT(*)::int AS enviadas,
        COUNT(s.entregue_em)::int AS entregues, COUNT(s.lido_em)::int AS lidas,
        COUNT(*) FILTER (WHERE s.falhou_em IS NOT NULL AND s.entregue_em IS NULL)::int AS falhas,
        COUNT(*) FILTER (WHERE EXISTS (
          SELECT 1 FROM whatsapp_mensagens r WHERE r.phone = m.phone AND r.role = 'user'
            AND r.created_at > m.created_at AND r.created_at < m.created_at + interval '3 days'
        ))::int AS respostas
      FROM whatsapp_mensagens m LEFT JOIN whatsapp_status_envio s ON s.msg_id = m.wamid
      WHERE m.role = 'template' AND m.wamid IS NOT NULL
      GROUP BY m.template_nome ORDER BY enviadas DESC`),
    pool.query(`SELECT id, name, phone, created_at FROM leads WHERE contatado = true ORDER BY created_at DESC LIMIT 100`),
    pool.query(`SELECT id, customer_name AS name, customer_phone AS phone, whatsapp_feedback_enviado_em AS enviado_em FROM orders WHERE whatsapp_feedback_enviado_em IS NOT NULL ORDER BY whatsapp_feedback_enviado_em DESC LIMIT 100`),
    pool.query(`SELECT id, customer_name AS name, customer_phone AS phone, whatsapp_recompra_enviado_em AS enviado_em FROM orders WHERE whatsapp_recompra_enviado_em IS NOT NULL ORDER BY whatsapp_recompra_enviado_em DESC LIMIT 100`),
    pool.query(`SELECT id, name, phone, whatsapp_reengajamento_contagem AS contagem, whatsapp_reengajamento_enviado_em AS enviado_em FROM leads WHERE COALESCE(whatsapp_reengajamento_contagem, 0) > 0 ORDER BY whatsapp_reengajamento_enviado_em DESC LIMIT 100`),
    pool.query(`SELECT id, customer_name AS name, customer_phone AS phone, whatsapp_cobranca_contagem AS contagem, whatsapp_cobranca_enviado_em AS enviado_em FROM orders WHERE whatsapp_cobranca_enviado_em IS NOT NULL ORDER BY whatsapp_cobranca_enviado_em DESC LIMIT 100`),
    // "Sem nenhum contato": nunca recebeu boas-vindas de verdade (contatado)
    // nem entrou no reengajamento ainda — exclui quem já comprou (esses já
    // recebem confirmação/feedback/recompra pelo pedido, então não estão
    // realmente esquecidos). Em condições normais a maioria aqui não é falha
    // nenhuma, só fila (1 por hora) — mas processarFilaReengajamentoWhatsApp
    // está pausada desde 23/11/2026 (ver comentário na função), então
    // ninguém mais sai dessa lista. DESC (cadastro mais recente primeiro),
    // igual às outras tabelas acima — com a automação parada, ASC prendia
    // esse LIMIT 100 pra sempre nos leads mais antigos e escondia qualquer
    // lead novo sem contato assim que a lista passasse de 100.
    pool.query(`
      SELECT l.id, l.name, l.phone, l.created_at FROM leads l
      WHERE COALESCE(l.contatado, false) = false
        AND COALESCE(l.whatsapp_reengajamento_contagem, 0) = 0
        AND NOT EXISTS (
          SELECT 1 FROM orders o
          WHERE o.status = 'approved'
            AND RIGHT(regexp_replace(o.customer_phone, '\\D', '', 'g'), 11) = RIGHT(regexp_replace(l.phone, '\\D', '', 'g'), 11)
        )
      ORDER BY l.created_at DESC LIMIT 100
    `)
  ]);

  const fmtData = (d) => d ? new Date(d).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' }) : '—';
  const linkTelefone = (telefone) => telefone
    ? `<a href="https://wa.me/${escapeHtml(String(telefone).replace(/\D/g, ''))}" target="_blank" rel="noopener noreferrer">${escapeHtml(telefone)}</a>`
    : '—';
  const linkPedido = (id) => `<a href="/admin/pedidos?status=todos#pedido-${id}">#${id}</a>`;

  const tabela = (titulo, total, cabecalhos, linhas) => `
    <section>
      <h2 style="margin-top:28px;">${escapeHtml(titulo)} (${total})</h2>
      <div style="overflow-x:auto;"><table class="mini">
        <tr>${cabecalhos.map((c) => `<th>${escapeHtml(c)}</th>`).join('')}</tr>
        ${linhas.length === 0 ? `<tr><td colspan="${cabecalhos.length}">Nenhum ainda.</td></tr>` : linhas.join('')}
      </table></div>
    </section>`;

  const body = `
    <a href="/admin/whatsapp" style="display:inline-block;margin-bottom:14px;">← WhatsApp</a>
    <h1>Mensagens automáticas enviadas</h1>
    <p class="pedido-detalhe" style="margin-bottom:14px;">Quem já recebeu cada mensagem de disparo único (sem contar a IA conversando — isso fica em "Conversas da IA"). Mostra só os últimos 100 de cada.</p>

    ${tabela('Quem recebeu e quem leu', leitura.rows.length, ['Mensagem', 'Enviadas', 'Entregues', 'Lidas', 'Responderam', 'Não chegaram'], leitura.rows.map((r) => `<tr><td>${escapeHtml(NOMES_TEMPLATES[r.template_nome] || r.template_nome || '—')}</td><td>${r.enviadas}</td><td>${r.entregues}</td><td>${r.lidas}</td><td>${r.respostas}</td><td>${r.falhas}</td></tr>`))}
    <p class="pedido-detalhe">Contando a partir de 19/12/2026. Quem desliga a confirmação de leitura no celular aparece só como entregue.</p>

    ${tabela('Boas-vindas', boasVindas.rows.length, ['Nome', 'Telefone', 'Cadastrado em'], boasVindas.rows.map((r) => `<tr><td>${escapeHtml(r.name || '(sem nome)')}</td><td>${linkTelefone(r.phone)}</td><td>${escapeHtml(fmtData(r.created_at))}</td></tr>`))}

    ${tabela('Feedback de pedido', feedback.rows.length, ['Cliente', 'Telefone', 'Enviado em', 'Pedido'], feedback.rows.map((r) => `<tr><td>${escapeHtml(r.name || '(sem nome)')}</td><td>${linkTelefone(r.phone)}</td><td>${escapeHtml(fmtData(r.enviado_em))}</td><td>${linkPedido(r.id)}</td></tr>`))}

    ${tabela('Lembrete de recompra', recompra.rows.length, ['Cliente', 'Telefone', 'Enviado em', 'Pedido'], recompra.rows.map((r) => `<tr><td>${escapeHtml(r.name || '(sem nome)')}</td><td>${linkTelefone(r.phone)}</td><td>${escapeHtml(fmtData(r.enviado_em))}</td><td>${linkPedido(r.id)}</td></tr>`))}

    <p class="pedido-detalhe" style="color:#C53030;margin-top:4px;">⏸️ Reengajamento pausado desde 23/11/2026 — a tabela abaixo é só histórico, ninguém novo entra nela por enquanto.</p>
    ${tabela('Reengajamento', reengajamento.rows.length, ['Nome', 'Telefone', 'Última vez', 'Quantas vezes'], reengajamento.rows.map((r) => `<tr><td>${escapeHtml(r.name || '(sem nome)')}</td><td>${linkTelefone(r.phone)}</td><td>${escapeHtml(fmtData(r.enviado_em))}</td><td>${r.contagem}/4</td></tr>`))}

    ${tabela('Cobrança de pagamento pendente', cobranca.rows.length, ['Cliente', 'Telefone', 'Última vez', 'Quantas vezes', 'Pedido'], cobranca.rows.map((r) => `<tr><td>${escapeHtml(r.name || '(sem nome)')}</td><td>${linkTelefone(r.phone)}</td><td>${escapeHtml(fmtData(r.enviado_em))}</td><td>${Math.min(r.contagem, 2)}/2</td><td>${linkPedido(r.id)}</td></tr>`))}

    <section>
      <h2 style="margin-top:28px;">Ainda sem nenhum contato (${semContato.rows.length})</h2>
      <p class="pedido-detalhe" style="margin-bottom:10px;">Cadastrados que nunca compraram e ainda não receberam boas-vindas nem entraram no reengajamento. Normalmente a maioria aqui é só fila (1 por hora) — mas o reengajamento está pausado desde 23/11/2026 (ver aviso acima), então essa lista só volta a andar quando ele for reativado.</p>
      <div style="overflow-x:auto;"><table class="mini">
        <tr><th>Nome</th><th>Telefone</th><th>Cadastrado em</th></tr>
        ${semContato.rows.length === 0 ? '<tr><td colspan="3">Nenhum — todo mundo já foi contatado.</td></tr>' : semContato.rows.map((r) => `<tr><td>${escapeHtml(r.name || '(sem nome)')}</td><td>${linkTelefone(r.phone)}</td><td>${escapeHtml(fmtData(r.created_at))}</td></tr>`).join('')}
      </table></div>
    </section>
  `;
  res.send(adminLayout({ title: 'Mensagens enviadas', ativo: 'whatsapp', body }));
}));

// Cadastro de contatos conhecidos (ex: cliente empresa recorrente, como o
// Helder da Panobianco) — a IA passa a reconhecer quem é desde a primeira
// mensagem da conversa (ver buscarClienteConhecido + CONTATO CONHECIDO no
// prompt, em whatsapp-ia.js), em vez de tratar como desconhecido toda vez.
app.get('/admin/whatsapp/contatos', requireAdmin, asyncHandler(async (req, res) => {
  if (!pool) return res.status(500).send('Banco de dados não configurado.');
  const { rows } = await pool.query(`SELECT * FROM clientes_conhecidos ORDER BY criado_em DESC`);

  const body = `
    <a href="/admin/whatsapp" style="display:inline-block;margin-bottom:14px;">← WhatsApp</a>
    <h1>Contatos conhecidos</h1>
    <p class="pedido-detalhe" style="margin-bottom:14px;">Cadastre aqui clientes que você já conhece (ex: empresa que compra recorrente) — a IA passa a reconhecer o telefone e já sabe quem é, sem precisar perguntar de novo a cada conversa.</p>

    <form method="POST" action="/admin/whatsapp/contatos" class="pedido-card" style="max-width:480px;display:block;margin-bottom:24px;">
      <label style="display:block;font-weight:700;margin-bottom:6px;">Telefone (com DDD)</label>
      <input type="text" name="telefone" required placeholder="16996325215" style="width:100%;font-family:inherit;padding:10px;border-radius:8px;border:1px solid #ddd;margin-bottom:12px;">
      <label style="display:block;font-weight:700;margin-bottom:6px;">Nome do contato</label>
      <input type="text" name="nome_contato" placeholder="Helder" style="width:100%;font-family:inherit;padding:10px;border-radius:8px;border:1px solid #ddd;margin-bottom:12px;">
      <label style="display:block;font-weight:700;margin-bottom:6px;">Empresa</label>
      <input type="text" name="empresa" placeholder="Panobianco Centro" style="width:100%;font-family:inherit;padding:10px;border-radius:8px;border:1px solid #ddd;margin-bottom:12px;">
      <label style="display:block;font-weight:700;margin-bottom:6px;">Observação (o que a IA deve saber sobre ele)</label>
      <textarea name="observacao" rows="3" placeholder="Cliente recorrente, compra café pra revenda, paga por boleto mensal." style="width:100%;font-family:inherit;padding:10px;border-radius:8px;border:1px solid #ddd;margin-bottom:16px;"></textarea>
      <button type="submit" class="btn-mini btn-mini-primary">Salvar contato</button>
    </form>

    <table class="mini">
      <tr><th>Telefone</th><th>Nome</th><th>Empresa</th><th>Observação</th><th></th></tr>
      ${rows.length === 0 ? '<tr><td colspan="5">Nenhum contato cadastrado ainda.</td></tr>' : rows.map((r) => `
        <tr>
          <td><a href="https://wa.me/${escapeHtml(String(r.telefone).replace(/\D/g, ''))}" target="_blank" rel="noopener noreferrer">${escapeHtml(r.telefone)}</a></td>
          <td>${escapeHtml(r.nome_contato || '—')}</td>
          <td>${escapeHtml(r.empresa || '—')}</td>
          <td>${escapeHtml(r.observacao || '—')}</td>
          <td>
            <form method="POST" action="/admin/whatsapp/contatos/${r.id}/excluir" onsubmit="return confirm('Apagar esse contato?');">
              <button type="submit" class="btn-mini">Excluir</button>
            </form>
          </td>
        </tr>
      `).join('')}
    </table>
  `;
  res.send(adminLayout({ title: 'Contatos conhecidos', ativo: 'whatsapp', body }));
}));

app.post('/admin/whatsapp/contatos', requireAdmin, express.urlencoded({ extended: false }), asyncHandler(async (req, res) => {
  if (!pool) return res.status(500).send('Banco de dados não configurado.');
  const telefone = telefoneParaE164(req.body?.telefone);
  if (!telefone) return res.status(400).send('Telefone inválido.');
  await pool.query(
    `INSERT INTO clientes_conhecidos (telefone, nome_contato, empresa, observacao)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (telefone) DO UPDATE SET nome_contato = EXCLUDED.nome_contato, empresa = EXCLUDED.empresa, observacao = EXCLUDED.observacao`,
    [telefone, req.body?.nome_contato || null, req.body?.empresa || null, req.body?.observacao || null]
  );
  logAdminAcao(req, 'contato_conhecido_salvo', telefone);
  res.redirect('/admin/whatsapp/contatos');
}));

app.post('/admin/whatsapp/contatos/:id/excluir', requireAdmin, asyncHandler(async (req, res) => {
  if (!pool) return res.status(500).send('Banco de dados não configurado.');
  await pool.query('DELETE FROM clientes_conhecidos WHERE id = $1', [req.params.id]);
  logAdminAcao(req, 'contato_conhecido_excluido', req.params.id);
  res.redirect('/admin/whatsapp/contatos');
}));

// Lista de conversas da IA no WhatsApp, mais recente primeiro — pra o dono
// fiscalizar o que está sendo respondido sem precisar abrir o próprio
// WhatsApp (que nem recebe essas mensagens, já que quem responde é a API
// oficial direto, sem esse número aparecer num app instalado).
app.get('/admin/whatsapp/conversas', requireAdmin, asyncHandler(async (req, res) => {
  if (!pool) return res.status(500).send('Banco de dados não configurado.');

  const { rows } = await pool.query(`
    SELECT g.phone, g.ultima_em, g.total_mensagens, lm.content AS ultima_msg, lm.role AS ultima_role, l.name AS lead_nome
    FROM (
      SELECT phone, MAX(created_at) AS ultima_em, COUNT(*) AS total_mensagens
      FROM whatsapp_mensagens
      WHERE phone <> $1
      GROUP BY phone
    ) g
    LEFT JOIN LATERAL (
      SELECT content, role FROM whatsapp_mensagens w2 WHERE w2.phone = g.phone ORDER BY created_at DESC LIMIT 1
    ) lm ON true
    LEFT JOIN LATERAL (
      SELECT name FROM leads l2 WHERE l2.phone <> '' AND RIGHT(regexp_replace(l2.phone, '\\D', '', 'g'), 11) = RIGHT(regexp_replace(g.phone, '\\D', '', 'g'), 11) ORDER BY l2.created_at DESC LIMIT 1
    ) l ON true
    ORDER BY g.ultima_em DESC
    LIMIT 100
  `, [TELEFONE_TESTE_IA]);

  const body = `
    <h1>Conversas da IA — WhatsApp</h1>
    <p style="margin-bottom:12px;"><a href="/admin/whatsapp/reclamacoes">📁 Reclamações e casos (com dossiê)</a></p>
    <p class="pedido-detalhe" style="margin-bottom:14px;">${rows.length} conversa${rows.length === 1 ? '' : 's'}, mais recente primeiro. Mostra só as últimas 100.</p>
    ${rows.length === 0 ? '<p class="pedido-detalhe">Nenhuma conversa ainda.</p>' : rows.map((r) => {
      // Preview do snippet: tira o delimitador "|||" (ver dividirEmPartes em
      // whatsapp-ia.js) ANTES de medir o tamanho, senão o "…" podia aparecer
      // sobrando (ou faltando) por causa dos caracteres do delimitador que
      // nunca aparecem pro cliente de verdade.
      const textoPreview = r.ultima_role === 'assistant' ? limparDelimitador(r.ultima_msg) : (r.ultima_msg || '');
      return `
      <a href="/admin/whatsapp/conversas/${encodeURIComponent(r.phone)}" class="pedido-card" style="max-width:480px;display:block;margin-bottom:12px;text-decoration:none;color:inherit;">
        <div class="pedido-topo">
          <div class="pedido-cliente">${escapeHtml(r.lead_nome || r.phone)}</div>
          <div class="pedido-data">${escapeHtml(new Date(r.ultima_em).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' }))}</div>
        </div>
        <div class="pedido-detalhe">${r.ultima_role === 'assistant' ? '🤖' : (r.ultima_role === 'template' ? '📨' : '🗣️')} ${escapeHtml(textoPreview.slice(0, 140))}${textoPreview.length > 140 ? '…' : ''}</div>
        <div class="pedido-detalhe" style="margin-top:6px;color:#8a6f5c;">${r.total_mensagens} mensage${r.total_mensagens === 1 ? 'm' : 'ns'}</div>
      </a>
    `;
    }).join('')}
  `;
  res.send(adminLayout({ title: 'Conversas WhatsApp', ativo: 'whatsapp', body }));
}));

// Histórico completo de uma conversa — texto corrido, cliente de um lado e
// IA do outro, igual a tela de um app de chat normal.
// Mensagens de uma conversa com as fotos que o cliente mandou em cada uma.
async function carregarConversaComMidias(phone, prefixoMidia) {
  const [{ rows: mensagens }, { rows: midias }] = await Promise.all([
    pool.query(`SELECT m.id, m.role, m.content, m.created_at, m.wamid, s.entregue_em, s.lido_em, s.falhou_em
                FROM whatsapp_mensagens m LEFT JOIN whatsapp_status_envio s ON s.msg_id = m.wamid
                WHERE m.phone = $1 ORDER BY m.created_at ASC`, [phone]),
    pool.query(`SELECT id, mensagem_id, mime FROM whatsapp_midias WHERE phone = $1 ORDER BY id`, [phone])
  ]);
  const porMensagem = new Map();
  for (const md of midias) {
    if (!porMensagem.has(md.mensagem_id)) porMensagem.set(md.mensagem_id, []);
    porMensagem.get(md.mensagem_id).push({ id: md.id, mime: md.mime });
  }
  return mensagens.map((m) => ({ ...m, midias: porMensagem.get(m.id) || [], prefixoMidia }));
}

async function enviarMidiaWhatsApp(req, res) {
  if (!pool) return res.status(500).send('Banco de dados não configurado.');
  const { rows } = await pool.query(`SELECT mime, dados FROM whatsapp_midias WHERE id = $1`, [Number(req.params.id) || 0]);
  if (!rows[0]?.dados) return res.status(404).send('Foto não encontrada.');
  res.set('Content-Type', /^(image\/(jpeg|png|webp|gif)|video\/(mp4|3gpp|quicktime)|audio\/(ogg|mpeg|mp4|aac|amr)|application\/pdf)$/.test(rows[0].mime || '') ? rows[0].mime : 'application/octet-stream');
  res.set('Cache-Control', 'private, max-age=86400');
  res.set('X-Content-Type-Options', 'nosniff');
  res.send(rows[0].dados);
}
app.get('/admin/whatsapp/midia/:id', requireAdmin, asyncHandler(enviarMidiaWhatsApp));
app.get('/vendedor/whatsapp/midia/:id', requireVendedor, asyncHandler(enviarMidiaWhatsApp));

// 18/12/2026: o João (login de vendedor) abre a conversa pelo link do aviso
// de troca/devolução, com as fotos — só a conversa, sem a lista de todas.
app.get('/vendedor/whatsapp/conversas/:phone', requireVendedor, asyncHandler(async (req, res) => {
  if (!pool) return res.status(500).send('Banco de dados não configurado.');
  const phone = String(req.params.phone || '').replace(/\D/g, '');
  if (!phone) return res.status(400).send('Telefone inválido.');
  const mensagens = await carregarConversaComMidias(phone, '/vendedor');
  const body = `
    <h1>Conversa ${escapeHtml(phone)}</h1>
    <p class="pedido-detalhe" style="margin-bottom:14px;"><a href="https://wa.me/${escapeHtml(phone)}" target="_blank" rel="noopener noreferrer">${escapeHtml(phone)} ↗</a> · ${mensagens.length} mensage${mensagens.length === 1 ? 'm' : 'ns'}</p>
    <div style="display:flex;flex-direction:column;gap:10px;max-width:560px;">
      ${mensagens.map(renderizarBolhasMensagem).join('')}
    </div>
  `;
  res.send(vendedorLayout({ title: 'Conversa WhatsApp', ativo: '', body }));
}));

// 18/12/2026, pedido do dono: registro de toda reclamação pra defesa em
// caso de processo. Lista os casos (passados pro Alberto ou pro João) e
// gera um dossiê imprimível (salvar em PDF) com a conversa inteira, data e
// hora de Brasília em cada mensagem, e as fotos/vídeos embutidos.
app.get('/admin/whatsapp/reclamacoes', requireAdmin, asyncHandler(async (req, res) => {
  if (!pool) return res.status(500).send('Banco de dados não configurado.');
  const { rows } = await pool.query(`
    SELECT telefone_cliente, tipo, motivo, created_at FROM (
      SELECT telefone_cliente, 'Alberto' AS tipo, motivo, created_at FROM whatsapp_escalacoes
      UNION ALL
      SELECT telefone_cliente, 'João (troca/devolução)' AS tipo, motivo, created_at FROM whatsapp_trocas_devolucoes
    ) c ORDER BY created_at DESC LIMIT 300`);
  const fmt = (d) => new Date(d).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' });
  // 21/12/2026, pedido do dono: um cartão por telefone (o mais recente em
  // cima), com o aviso mais novo à vista e os anteriores recolhidos.
  const porTelefone = new Map();
  for (const r of rows) {
    const tel = String(r.telefone_cliente || '').replace(/\D/g, '');
    if (!porTelefone.has(tel)) porTelefone.set(tel, { tel, casos: [] });
    porTelefone.get(tel).casos.push(r);
  }
  const { rows: resolvidosRows } = await pool.query('SELECT telefone, resolvido_em FROM whatsapp_reclamacoes_resolvidas');
  const resolvidos = new Map(resolvidosRows.map((r) => [r.telefone, r.resolvido_em]));
  // Resolvido só se a marcação é depois do aviso mais novo (aviso novo reabre).
  const resolvidoEm = (g) => {
    const em = resolvidos.get(g.tel);
    return em && new Date(em) >= new Date(g.casos[0].created_at) ? em : null;
  };
  const grupos = [...porTelefone.values()];
  const finais = grupos.map((g) => g.tel.slice(-11)).filter(Boolean);
  const nomes = new Map();
  if (finais.length) {
    const { rows: leadRows } = await pool.query(
      `SELECT DISTINCT ON (RIGHT(regexp_replace(phone, '\\D', '', 'g'), 11)) RIGHT(regexp_replace(phone, '\\D', '', 'g'), 11) AS fim, name
         FROM leads WHERE phone <> '' AND COALESCE(name, '') <> '' AND RIGHT(regexp_replace(phone, '\\D', '', 'g'), 11) = ANY($1)
        ORDER BY RIGHT(regexp_replace(phone, '\\D', '', 'g'), 11), created_at DESC`, [finais]);
    for (const l of leadRows) nomes.set(l.fim, l.name);
  }
  const body = `
    <a href="/admin/whatsapp/conversas" style="display:inline-block;margin-bottom:14px;">← Conversas</a>
    <h1>Reclamações e casos passados adiante</h1>
    <p class="pedido-detalhe" style="margin-bottom:14px;">Tudo fica guardado (conversa, fotos e vídeos) e vai no backup diário criptografado. Abra o dossiê e use "Imprimir / salvar em PDF" pra ter uma cópia.</p>
    ${grupos.length === 0 ? '<p>Nenhum caso ainda.</p>' : ''}
    ${(() => {
      const abertos = grupos.filter((g) => !resolvidoEm(g));
      const fechados = grupos.filter((g) => resolvidoEm(g));
      const cartao = (g) => {
      const [ultimo, ...anteriores] = g.casos;
      const para = [...new Set(g.casos.map((c) => c.tipo))].join(' e ');
      const nome = nomes.get(g.tel.slice(-11));
      return `<div class="card" style="margin-bottom:10px;padding:12px;">
        <div style="font-weight:600;">${nome ? `${escapeHtml(nome)} · ` : ''}${escapeHtml(g.tel)}</div>
        <div class="pedido-detalhe">${g.casos.length} aviso${g.casos.length === 1 ? '' : 's'} · para ${escapeHtml(para)} · ${g.casos.length === 1 ? escapeHtml(fmt(ultimo.created_at)) : `de ${escapeHtml(fmt(g.casos[g.casos.length - 1].created_at))} a ${escapeHtml(fmt(ultimo.created_at))}`}</div>
        <div style="margin:6px 0;"><span class="pedido-detalhe">Mais recente (${escapeHtml(fmt(ultimo.created_at))}):</span> ${escapeHtml(String(ultimo.motivo || '').slice(0, 400))}</div>
        ${anteriores.length ? `<details style="margin:6px 0;"><summary class="pedido-detalhe" style="cursor:pointer;">Ver ${anteriores.length === 1 ? 'o aviso anterior' : `os ${anteriores.length} avisos anteriores`}</summary>
          ${anteriores.map((c) => `<div style="margin:6px 0 0 10px;"><span class="pedido-detalhe">${escapeHtml(fmt(c.created_at))} · para ${escapeHtml(c.tipo)}:</span> ${escapeHtml(String(c.motivo || '').slice(0, 400))}</div>`).join('')}
        </details>` : ''}
        ${resolvidoEm(g) ? `<div class="pedido-detalhe" style="margin:6px 0;">✓ Resolvido em ${escapeHtml(fmt(resolvidoEm(g)))}</div>` : ''}
        <div style="display:flex;flex-wrap:wrap;align-items:center;gap:10px;">
          <span><a href="/admin/whatsapp/conversas/${escapeHtml(g.tel)}">Conversa</a> · <a href="/admin/whatsapp/dossie/${escapeHtml(g.tel)}" target="_blank" rel="noopener noreferrer">Dossiê (PDF)</a></span>
          ${g.tel ? `<form method="POST" action="/admin/whatsapp/reclamacoes/${escapeHtml(g.tel)}/${resolvidoEm(g) ? 'reabrir' : 'resolver'}" style="margin:0;">
            <button type="submit" class="btn-mini ${resolvidoEm(g) ? '' : 'btn-mini-primary'}">${resolvidoEm(g) ? 'Reabrir' : '✓ Resolvido'}</button>
          </form>` : ''}
        </div>
      </div>`;
      };
      return `${abertos.length ? abertos.map(cartao).join('') : (grupos.length ? '<p>Nenhum caso em aberto. 🎉</p>' : '')}
        ${fechados.length ? `<h2 style="margin-top:24px;">Resolvidos (${fechados.length})</h2><div style="opacity:.7;">${fechados.map(cartao).join('')}</div>` : ''}`;
    })()}
  `;
  res.send(adminLayout({ title: 'Reclamações', ativo: 'whatsapp', body }));
}));

app.post('/admin/whatsapp/reclamacoes/:phone/resolver', requireAdmin, asyncHandler(async (req, res) => {
  if (!pool) return res.status(500).send('Banco de dados não configurado.');
  const phone = String(req.params.phone || '').replace(/\D/g, '');
  if (!phone) return res.status(400).send('Telefone inválido.');
  await pool.query(
    `INSERT INTO whatsapp_reclamacoes_resolvidas (telefone, resolvido_em) VALUES ($1, now())
     ON CONFLICT (telefone) DO UPDATE SET resolvido_em = now()`,
    [phone]
  );
  logAdminAcao(req, 'reclamacao_resolvida', phone);
  res.redirect('/admin/whatsapp/reclamacoes');
}));

app.post('/admin/whatsapp/reclamacoes/:phone/reabrir', requireAdmin, asyncHandler(async (req, res) => {
  if (!pool) return res.status(500).send('Banco de dados não configurado.');
  const phone = String(req.params.phone || '').replace(/\D/g, '');
  if (!phone) return res.status(400).send('Telefone inválido.');
  await pool.query('DELETE FROM whatsapp_reclamacoes_resolvidas WHERE telefone = $1', [phone]);
  logAdminAcao(req, 'reclamacao_reaberta', phone);
  res.redirect('/admin/whatsapp/reclamacoes');
}));

app.get('/admin/whatsapp/dossie/:phone', requireAdmin, asyncHandler(async (req, res) => {
  if (!pool) return res.status(500).send('Banco de dados não configurado.');
  const phone = String(req.params.phone || '').replace(/\D/g, '');
  if (!phone) return res.status(400).send('Telefone inválido.');
  const [{ rows: mensagens }, { rows: midias }, { rows: casos }, { rows: leadRows }] = await Promise.all([
    pool.query(`SELECT id, role, content, created_at FROM whatsapp_mensagens WHERE phone = $1 ORDER BY created_at ASC, id ASC`, [phone]),
    pool.query(`SELECT id, mensagem_id, mime, encode(dados, 'base64') AS b64 FROM whatsapp_midias WHERE phone = $1 ORDER BY id`, [phone]),
    pool.query(`SELECT 'Alberto' AS para, motivo, created_at FROM whatsapp_escalacoes WHERE telefone_cliente = $1
                UNION ALL SELECT 'João (troca/devolução)', motivo, created_at FROM whatsapp_trocas_devolucoes WHERE telefone_cliente = $1
                ORDER BY created_at`, [phone]),
    pool.query(`SELECT name FROM leads WHERE phone <> '' AND RIGHT(regexp_replace(phone, '\\D', '', 'g'), 11) = RIGHT($1, 11) ORDER BY created_at DESC LIMIT 1`, [phone])
  ]);
  const fmt = (d) => new Date(d).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' });
  const porMensagem = new Map();
  for (const md of midias) {
    if (!porMensagem.has(md.mensagem_id)) porMensagem.set(md.mensagem_id, []);
    porMensagem.get(md.mensagem_id).push(md);
  }
  const quem = { user: 'Cliente', assistant: 'Loja (atendimento)', template: 'Loja (mensagem automática)' };
  const mostrarMidia = (md) => {
    const mime = String(md.mime || '');
    if (/^image\/(jpeg|png|webp|gif)$/.test(mime)) return `<img src="data:${mime};base64,${md.b64}" style="max-width:320px;max-height:320px;margin:6px 6px 0 0;border:1px solid #ccc;">`;
    if (mime.startsWith('video/')) return `<video controls src="data:${escapeHtml(mime)};base64,${md.b64}" style="max-width:320px;margin:6px 6px 0 0;"></video><div style="font-size:11px;">(vídeo — aparece na tela; no PDF impresso fica só o quadro)</div>`;
    if (mime.startsWith('audio/')) return `<audio controls src="data:${escapeHtml(mime)};base64,${md.b64}" style="margin-top:6px;"></audio>`;
    return `<div style="font-size:12px;">[arquivo ${escapeHtml(mime)} guardado no sistema]</div>`;
  };
  res.send(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>Dossiê ${escapeHtml(phone)}</title>
    <style>body{font-family:Arial,sans-serif;max-width:800px;margin:20px auto;color:#222;font-size:14px}
    .msg{border-bottom:1px solid #eee;padding:8px 0}.quem{font-weight:bold}.hora{color:#666;font-size:12px}
    @media print{.naoimprime{display:none}}</style></head><body>
    <button class="naoimprime" onclick="window.print()" style="padding:8px 14px;margin-bottom:12px;">Imprimir / salvar em PDF</button>
    <h2>Café Só Grãos — registro de atendimento por WhatsApp</h2>
    <p>Cliente: ${escapeHtml(leadRows[0]?.name || '(sem nome cadastrado)')} · Telefone: ${escapeHtml(phone)}<br>
    Gerado em ${escapeHtml(fmt(new Date()))} (horário de Brasília) · ${mensagens.length} mensagens · ${midias.length} anexos</p>
    <h3>Casos passados adiante</h3>
    ${casos.length ? casos.map((c) => `<p><b>${escapeHtml(fmt(c.created_at))}</b> — para ${escapeHtml(c.para)}: ${escapeHtml(c.motivo || '')}</p>`).join('') : '<p>Nenhum.</p>'}
    <h3>Conversa completa</h3>
    ${mensagens.map((m) => `<div class="msg"><span class="quem">${escapeHtml(quem[m.role] || m.role)}</span> <span class="hora">${escapeHtml(fmt(m.created_at))}</span>
      <div>${escapeHtml(m.content || '').replace(/\n/g, '<br>')}</div>
      ${(porMensagem.get(m.id) || []).map(mostrarMidia).join('')}</div>`).join('')}
    </body></html>`);
}));

app.get('/admin/whatsapp/conversas/:phone', requireAdmin, asyncHandler(async (req, res) => {
  if (!pool) return res.status(500).send('Banco de dados não configurado.');
  const phone = String(req.params.phone || '').replace(/\D/g, '');
  if (!phone) return res.status(400).send('Telefone inválido.');

  const [mensagens, { rows: leadRows }] = await Promise.all([
    carregarConversaComMidias(phone, '/admin'),
    pool.query(`SELECT name FROM leads WHERE phone <> '' AND RIGHT(regexp_replace(phone, '\\D', '', 'g'), 11) = RIGHT($1, 11) ORDER BY created_at DESC LIMIT 1`, [phone])
  ]);
  const nomeLead = leadRows[0]?.name;

  const body = `
    <a href="/admin/whatsapp/conversas" style="display:inline-block;margin-bottom:14px;">← Todas as conversas</a>
    <h1>${escapeHtml(nomeLead || phone)}</h1>
    <p class="pedido-detalhe" style="margin-bottom:14px;"><a href="https://wa.me/${escapeHtml(phone)}" target="_blank" rel="noopener noreferrer">${escapeHtml(phone)} ↗</a> · ${mensagens.length} mensage${mensagens.length === 1 ? 'm' : 'ns'}</p>
    <div style="display:flex;flex-direction:column;gap:10px;max-width:560px;">
      ${mensagens.map(renderizarBolhasMensagem).join('')}
    </div>
  `;
  res.send(adminLayout({ title: 'Conversa WhatsApp', ativo: 'whatsapp', body }));
}));

app.get('/health', (req, res) => res.json({ ok: true }));

// Manda pro Sentry antes da rede de segurança final abaixo — precisa vir
// depois de todas as rotas e antes de qualquer outro error handler.
Sentry.setupExpressErrorHandler(app);

// Rede de segurança final: qualquer erro que escapou de uma rota (via
// asyncHandler ou next(err) direto) cai aqui em vez de derrubar o processo.
app.use((err, req, res, next) => {
  console.error('Erro não tratado numa rota:', err);
  if (res.headersSent) return next(err);
  if (req.path.startsWith('/api/') || req.path.startsWith('/webhook')) {
    res.status(500).json({ error: 'Erro interno no servidor.' });
  } else {
    res.status(500).send('Ocorreu um erro inesperado. Tente novamente em instantes.');
  }
});

// Roda a cada 30s: manda a mensagem de boas-vindas no WhatsApp pra quem se
// cadastrou no popup há mais de 3 minutos e ainda não recebeu — o atraso é
// de propósito (pedido do dono), não é só processar assim que cadastra.
//
// Dois cuidados que vieram de um incidente real (conta entrou em revisão do
// WhatsApp logo na primeira conexão, porque a fila represada mandou 4
// mensagens de uma vez pra contatos antigos — exatamente o padrão que o
// WhatsApp mais pune: número novo mandando mensagem em lote pra quem nunca
// falou com ele):
// 1) Só manda pra quem cadastrou nas últimas 24h — cadastro mais antigo que
//    isso (ex.: fila represada depois de um tempo desconectado) é só
//    descartado, nunca "estoura" tudo de uma vez quando reconecta.
// 2) No máximo 1 mensagem por rodada (a cada 30s) — espaça os envios em vez
//    de mandar vários em sequência na mesma rodada.
// Horário de silêncio pra mensagem que A GENTE inicia (boas-vindas) — pedido
// do dono, pra não mandar nada de madrugada. Não afeta a IA respondendo
// quem chama a gente primeiro (essa responde a qualquer hora).
function dentroDoHorarioComercial() {
  // Intl com hour12:false às vezes devolve "24" em vez de "0" pra meia-noite
  // — normaliza pra não deixar passar essa hora por engano.
  let horaBrasilia = Number(
    new Intl.DateTimeFormat('en-US', { timeZone: 'America/Sao_Paulo', hour: 'numeric', hour12: false }).format(new Date())
  );
  if (horaBrasilia === 24) horaBrasilia = 0;
  return horaBrasilia >= 7 && horaBrasilia < 20;
}

async function processarFilaBoasVindasWhatsApp() {
  if (!pool || getStatusWhatsApp() !== 'conectado') return;
  if (automacoesWhatsAppPausadas()) return;
  if (!dentroDoHorarioComercial()) return;
  try {
    // Descarta (sem enviar), num único UPDATE: (1) cadastros represados há mais
    // de 30 dias — evita rajada de mensagens muito antigas quando a conexão
    // volta depois de um tempo (30 dias, e não 24h como era antes, porque o
    // próprio envio já é devagar e enfileirado um por vez, então mesmo um
    // represamento grande nunca vira rajada de verdade); e (2) cadastro de
    // antes de DATA_CONSENTIMENTO_WHATSAPP_POPUP — mesmo motivo do
    // processarFilaReengajamentoWhatsApp: o popup só passou a pedir
    // consentimento específico de WhatsApp a partir dessa data/hora, e
    // boas_vindas_cadastro é template de categoria Marketing (ver opt-out
    // acima). Lead cadastrado antes nunca deu esse opt-in e nunca vai poder
    // receber isso.
    await pool.query(
      `UPDATE leads SET whatsapp_enviado = true
       WHERE cadastro_popup = true AND COALESCE(whatsapp_enviado, false) = false
         AND (created_at < now() - interval '30 days' OR created_at < $1)`,
      [DATA_CONSENTIMENTO_WHATSAPP_POPUP]
    );

    const { rows } = await pool.query(
      `SELECT id, name, phone FROM leads
       WHERE cadastro_popup = true AND COALESCE(whatsapp_enviado, false) = false
         AND created_at >= $1
         AND created_at <= now() - interval '3 minutes'
       ORDER BY created_at ASC LIMIT 1`,
      [DATA_CONSENTIMENTO_WHATSAPP_POPUP]
    );
    for (const lead of rows) {
      const telefone = telefoneParaE164(lead.phone);
      let enviouComSucesso = false;
      if (telefone && await estaDescadastradoWhatsApp(telefone)) {
        console.log(`Boas-vindas pulado pro lead #${lead.id} — telefone pediu "SAIR" antes.`);
      } else if (telefone) {
        const nomeFormatado = String(lead.name || '').trim();
        try {
          // 09/12/2026: boas-vindas nova, no tom do dono, assim que a Meta aprovar.
          const templateBoasVindas = await templateAprovadoWhatsApp(WHATSAPP_TEMPLATES.boas_vindas_nova)
            ? WHATSAPP_TEMPLATES.boas_vindas_nova : WHATSAPP_TEMPLATES.boas_vindas;
          await enviarTemplateWhatsApp(telefone, templateBoasVindas, { nome_cliente: nomeFormatado });
          console.log(`WhatsApp de boas-vindas enviado pro lead #${lead.id}.`);
          enviouComSucesso = true;
        } catch (err) {
          console.error(`Falha ao enviar WhatsApp de boas-vindas pro lead #${lead.id}:`, err.message);
        }
      }
      // Marca como processado mesmo em falha — evita ficar tentando pro
      // mesmo número a cada 30s pra sempre (ex.: telefone inválido). Só
      // marca "já entrei em contato" quando a mensagem saiu de verdade —
      // é a IA/sistema contatando por conta própria, pedido do dono.
      await pool.query(
        `UPDATE leads SET whatsapp_enviado = true${enviouComSucesso ? ', contatado = true' : ''} WHERE id = $1`,
        [lead.id]
      );
    }
  } catch (err) {
    console.error('Erro ao processar fila de boas-vindas do WhatsApp:', err);
  }
}

// Roda de hora em hora: 10 dias depois de um pedido aprovado, manda um
// WhatsApp perguntando o que o cliente achou do café — 1 por rodada, mesmo
// cuidado contra rajada que o boas-vindas já tem (descarta pedido muito
// antigo represado em vez de mandar tudo de uma vez quando volta do ar).
async function processarFilaFeedbackWhatsApp() {
  if (!pool || getStatusWhatsApp() !== 'conectado') return;
  if (automacoesWhatsAppPausadas()) return;
  if (!dentroDoHorarioComercial()) return;
  try {
    // Descarta (sem enviar) pedido muito antigo (40 dias) e pedido feito
    // antes de DATA_CONSENTIMENTO_WHATSAPP_CHECKOUT (03/12/2026, auditoria
    // de conformidade com a Meta): antes dessa data o checkout não avisava
    // que a pessoa ia receber mensagens no WhatsApp, então ela nunca deu
    // opt-in -- e a Meta exige opt-in pra QUALQUER mensagem iniciada pela
    // empresa fora da janela de 24h, inclusive Utilidade.
    await pool.query(
      `UPDATE orders SET whatsapp_feedback_enviado_em = now()
       WHERE status = 'approved' AND whatsapp_feedback_enviado_em IS NULL
         AND (created_at < now() - interval '40 days' OR created_at < $1)`,
      [DATA_CONSENTIMENTO_WHATSAPP_CHECKOUT]
    );
    const { rows } = await pool.query(
      `SELECT id, customer_name, customer_phone FROM orders
       WHERE status = 'approved' AND whatsapp_feedback_enviado_em IS NULL
         AND customer_phone IS NOT NULL AND customer_phone <> ''
         AND created_at >= $1
         -- 08/12/2026: só pedido do site (passou pelo aviso de consentimento) ou
         -- cliente que autorizou na conversa; pedido de vendedor/IA sem
         -- autorização não recebe
         AND (canal_venda = 'site' OR EXISTS (
           SELECT 1 FROM whatsapp_consentimento_pedido c
           WHERE c.telefone = RIGHT(regexp_replace(orders.customer_phone, '\\D', '', 'g'), 11)
         ))
         AND created_at <= now() - interval '10 days'
       ORDER BY created_at ASC LIMIT 1`,
      [DATA_CONSENTIMENTO_WHATSAPP_CHECKOUT]
    );
    for (const pedido of rows) {
      const telefone = telefoneParaE164(pedido.customer_phone);
      // "Gostou do café?" não é parte da transação em si (diferente da
      // confirmação ou da cobrança) -- quem pediu pra sair não recebe. A
      // Meta exige respeitar todo pedido de parar de receber mensagens.
      if (telefone && await estaDescadastradoWhatsApp(telefone)) {
        console.log(`Feedback pulado pro pedido #${pedido.id} — telefone pediu pra sair antes.`);
      } else if (telefone) {
        const primeiroNome = String(pedido.customer_name || '').trim();
        try {
          await enviarTemplateWhatsApp(telefone, WHATSAPP_TEMPLATES.feedback_pedido, { nome_cliente: primeiroNome });
          console.log(`WhatsApp de feedback enviado pro pedido #${pedido.id}.`);
        } catch (err) {
          console.error(`Falha ao enviar WhatsApp de feedback pro pedido #${pedido.id}:`, err.message);
        }
      }
      await pool.query(`UPDATE orders SET whatsapp_feedback_enviado_em = now() WHERE id = $1`, [pedido.id]);
    }
  } catch (err) {
    console.error('Erro ao processar fila de feedback do WhatsApp:', err);
  }
}

// Mesma lógica do feedback, mas aos 30 dias e convidando pra uma nova compra
// (o café de uma compra normal costuma acabar por essa época).
async function processarFilaRecompraWhatsApp() {
  // PAUSADA em 27/11/2026 (toggle em /admin/whatsapp, chave
  // "recompra_pausado" no banco — ver fluxoPausado), separada da trava geral
  // (WHATSAPP_AUTOMACOES_PAUSADAS) porque essa fica pausada por mais tempo.
  // Religar boas-vindas/reengajamento/retomar-conversa não pode reativar
  // esse fluxo também, por isso a chave separada em vez de reusar a trava
  // geral. Resolvido em 28/11/2026: o checkout agora pede consentimento
  // específico de WhatsApp (igual o popup já pedia, ver
  // DATA_CONSENTIMENTO_WHATSAPP_CHECKOUT) — só pedido feito depois dessa
  // data entra na consulta abaixo; quem comprou antes nunca deu esse opt-in
  // de verdade.
  if (await fluxoPausado('recompra_pausado')) return;
  if (!pool || getStatusWhatsApp() !== 'conectado') return;
  if (automacoesWhatsAppPausadas()) return;
  if (!dentroDoHorarioComercial()) return;
  try {
    await pool.query(
      `UPDATE orders SET whatsapp_recompra_enviado_em = now()
       WHERE status = 'approved' AND whatsapp_recompra_enviado_em IS NULL
         AND created_at < now() - interval '60 days'`
    );
    const { rows } = await pool.query(
      `SELECT id, customer_name, customer_phone FROM orders
       WHERE status = 'approved' AND whatsapp_recompra_enviado_em IS NULL
         AND customer_phone IS NOT NULL AND customer_phone <> ''
         AND created_at <= now() - interval '30 days'
         AND created_at >= $1
         -- 08/12/2026: compra feita pela IA no WhatsApp não passou pelo aviso
         -- de consentimento do site -- não vale como opt-in de Marketing.
         AND canal_venda = 'site'
       ORDER BY created_at ASC LIMIT 1`,
      [DATA_CONSENTIMENTO_WHATSAPP_CHECKOUT]
    );
    for (const pedido of rows) {
      const telefone = telefoneParaE164(pedido.customer_phone);
      // 08/12/2026: não manda "seu café deve estar acabando" pra quem já
      // comprou de novo depois desse pedido, nem um 2º lembrete pra quem já
      // recebeu um nos últimos 25 dias (cliente com 2 pedidos recebia 2).
      const digitosRecompra = String(pedido.customer_phone || '').replace(/\D/g, '').slice(-11);
      const { rows: jaRecomprouOuAvisado } = await pool.query(
        `SELECT 1 FROM orders o2
         WHERE o2.id <> $1
           AND RIGHT(regexp_replace(o2.customer_phone, '\\D', '', 'g'), 11) = $2
           AND (
             (o2.status = 'approved' AND o2.created_at > (SELECT created_at FROM orders WHERE id = $1))
             OR o2.whatsapp_recompra_enviado_em > now() - interval '25 days'
           )
         LIMIT 1`,
        [pedido.id, digitosRecompra]
      );
      if (jaRecomprouOuAvisado.length > 0) {
        console.log(`Lembrete de recompra pulado pro pedido #${pedido.id} — cliente já recomprou ou já foi lembrado.`);
      } else if (telefone && await estaDescadastradoWhatsApp(telefone)) {
        console.log(`Lembrete de recompra pulado pro pedido #${pedido.id} — telefone pediu "SAIR" antes.`);
      } else if (telefone) {
        const primeiroNome = String(pedido.customer_name || '').trim();
        try {
          await enviarTemplateWhatsApp(telefone, WHATSAPP_TEMPLATES.lembrete_recompra, { nome_cliente: primeiroNome });
          console.log(`WhatsApp de lembrete de recompra enviado pro pedido #${pedido.id}.`);
        } catch (err) {
          console.error(`Falha ao enviar WhatsApp de lembrete de recompra pro pedido #${pedido.id}:`, err.message);
        }
      }
      await pool.query(`UPDATE orders SET whatsapp_recompra_enviado_em = now() WHERE id = $1`, [pedido.id]);
    }
  } catch (err) {
    console.error('Erro ao processar fila de recompra do WhatsApp:', err);
  }
}

// Antes dessa data/hora (commit 0719722), o popup de cadastro não pedia
// consentimento específico de WhatsApp — lead cadastrado antes disso nunca
// deu opt-in de verdade pra receber mensagem de marketing por iniciativa da
// loja. Horário local de Brasília, com o offset explícito na própria string
// (compara certo contra created_at timestamptz independente de fuso).
const DATA_CONSENTIMENTO_WHATSAPP_POPUP = '2026-11-23 17:33:00-03';

// Mesma ideia acima, mas pro checkout do site (não o popup): antes dessa
// data/hora (commit 7c83295), finalizar a compra só pedia concordar com a
// Política de Privacidade, sem mencionar WhatsApp -- quem comprou antes
// disso nunca deu opt-in específico pra mensagem de marketing por
// iniciativa da loja (ver pedido do dono, 28/11/2026, antes de reativar
// processarFilaRecompraWhatsApp).
const DATA_CONSENTIMENTO_WHATSAPP_CHECKOUT = '2026-11-28 18:00:59-03';

// Reengajamento de quem deu telefone mas nunca comprou — até 4 mensagens,
// 1 por semana, parando na hora se a pessoa comprar (checado toda rodada) ou
// ao bater o limite. Pedido do dono (2026-11-08): nem "só 1 vez" nem
// "semanal sem limite" — um meio-termo pra não cansar quem nunca responde,
// mas sem desistir cedo demais de quem só precisava de mais um empurrão.
// 09/12/2026, pedido do dono: disparo ÚNICO, no dia 09/12 a partir das 10h
// (Brasília), pra quem recebeu as boas-vindas até 08/12 e nunca respondeu —
// lembra os 2 Drip Coffee, assinado pelo Alberto. 1 envio a cada 5 min.
// Cada pessoa recebe no máximo 1 vez (a mensagem fica gravada na conversa e
// é o que impede repetir). Pula quem pediu pra sair, quem já respondeu e
// quem já comprou. Só sai com o template aprovado; se a Meta aprovar depois
// das 10h, começa quando aprovar (até as 18h do dia 11/12, e então para).
async function processarCampanhaLembreteBrinde() {
  if (!pool || getStatusWhatsApp() !== 'conectado') return;
  if (automacoesWhatsAppPausadas()) return;
  const agora = new Date();
  if (agora < new Date('2026-12-09T10:00:00-03:00') || agora > new Date('2026-12-11T18:00:00-03:00')) return;
  if (!dentroDoHorarioComercial()) return;
  try {
    if (!(await templateAprovadoWhatsApp(WHATSAPP_TEMPLATES.lembrete_brinde))) return;
    const { rows } = await pool.query(
      `SELECT l.id, l.name, t.phone
       FROM (
         SELECT DISTINCT phone FROM whatsapp_mensagens
         WHERE role = 'template' AND content LIKE '%Que bom ter você por aqui%'
           AND created_at < '2026-12-09T00:00:00-03:00'
       ) t
       JOIN LATERAL (
         SELECT id, name FROM leads l2
         WHERE l2.cadastro_popup = true AND l2.created_at >= $1 AND l2.phone <> ''
           AND RIGHT(regexp_replace(l2.phone, '\\D', '', 'g'), 11) = RIGHT(t.phone, 11)
         ORDER BY l2.created_at DESC LIMIT 1
       ) l ON true
       WHERE NOT EXISTS (SELECT 1 FROM whatsapp_mensagens m WHERE m.phone = t.phone AND m.role = 'user')
         AND NOT EXISTS (SELECT 1 FROM whatsapp_mensagens m WHERE m.phone = t.phone AND m.role = 'template'
                         AND (m.content LIKE '%continuam garantidos%' OR m.content LIKE '%lembrete_brinde%'))
         AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.customer_phone <> ''
                         AND RIGHT(regexp_replace(o.customer_phone, '\\D', '', 'g'), 11) = RIGHT(t.phone, 11))
       ORDER BY t.phone
       LIMIT 1`,
      [DATA_CONSENTIMENTO_WHATSAPP_POPUP]
    );
    for (const lead of rows) {
      if (await estaDescadastradoWhatsApp(lead.phone)) {
        // grava um marcador pra não tentar de novo a cada 5 min
        await pool.query(`INSERT INTO whatsapp_mensagens (phone, role, content) VALUES ($1, 'template', '(lembrete_brinde pulado: pediu pra sair)')`, [lead.phone]);
        continue;
      }
      // Nome curto ou estranho ("K", "Na") sai na versão sem nome (ver
      // nomeParaMensagem); antes esse lead ficava sem o lembrete.
      const bruto = String(lead.name || '').trim();
      const primeiroNome = bruto.charAt(0).toLocaleUpperCase('pt-BR') + bruto.slice(1).toLocaleLowerCase('pt-BR');
      try {
        await enviarTemplateWhatsApp(lead.phone, WHATSAPP_TEMPLATES.lembrete_brinde, { nome_cliente: primeiroNome });
        console.log(`Lembrete dos 2 Drip Coffee enviado pro lead #${lead.id}.`);
      } catch (err) {
        console.error(`Falha no lembrete dos 2 Drip Coffee pro lead #${lead.id}:`, err.message);
        await pool.query(`INSERT INTO whatsapp_mensagens (phone, role, content) VALUES ($1, 'template', $2)`, [lead.phone, `(lembrete_brinde falhou: ${String(err.message).slice(0, 120)})`]);
      }
    }
  } catch (err) {
    console.error('Erro na campanha do lembrete dos 2 Drip Coffee:', err);
  }
}

async function processarFilaReengajamentoWhatsApp() {
  // PAUSADA em 23/11/2026 (toggle em /admin/whatsapp, chave
  // "reengajamento_pausado" no banco — ver fluxoPausado): mesmo dia em que a
  // conta do WhatsApp Business foi banida pela Meta por "spam ou outro tipo
  // de comunicação não permitida". Esse fluxo é o de maior volume mandando
  // mensagem de marketing (template) por iniciativa da loja pra quem NUNCA
  // conversou com a gente no WhatsApp (só deu telefone no popup do site) —
  // até 4 mensagens, pra cada lead que nunca comprou. O popup não pedia
  // consentimento específico de WhatsApp até hoje (ver commit que adicionou
  // esse texto), então todo lead de antes dessa data nunca deu opt-in de
  // verdade pra receber isso — por isso a consulta abaixo já exclui lead
  // cadastrado antes de DATA_CONSENTIMENTO_WHATSAPP_POPUP. Antes de reativar
  // pelo painel, falta só confirmar no WhatsApp Manager que o template
  // "reengajamento_interesse" está categorizado como Marketing (categoria
  // errada também derruba conta).
  if (await fluxoPausado('reengajamento_pausado')) return;
  if (!pool || getStatusWhatsApp() !== 'conectado') return;
  if (automacoesWhatsAppPausadas()) return;
  if (!dentroDoHorarioComercial()) return;
  const LIMITE_MENSAGENS = 4;
  try {
    // Descarta (sem enviar) cadastro muito antigo que nunca começou esse
    // fluxo — mesmo cuidado contra rajada dos outros fluxos.
    await pool.query(
      `UPDATE leads SET whatsapp_reengajamento_contagem = $1, whatsapp_reengajamento_enviado_em = now()
       WHERE COALESCE(whatsapp_reengajamento_contagem, 0) = 0
         AND created_at < now() - interval '90 days'`,
      [LIMITE_MENSAGENS]
    );

    const { rows } = await pool.query(
      `SELECT l.id, l.name, l.phone FROM leads l
       WHERE l.phone IS NOT NULL AND l.phone <> ''
         AND l.cadastro_popup = true
         AND l.created_at >= $2
         AND COALESCE(l.whatsapp_reengajamento_contagem, 0) < $1
         AND (
           (COALESCE(l.whatsapp_reengajamento_contagem, 0) = 0 AND l.created_at <= now() - interval '7 days')
           OR (l.whatsapp_reengajamento_enviado_em IS NOT NULL AND l.whatsapp_reengajamento_enviado_em <= now() - interval '7 days')
         )
         AND NOT EXISTS (
           SELECT 1 FROM orders o
           WHERE o.status = 'approved'
             AND RIGHT(regexp_replace(o.customer_phone, '\\D', '', 'g'), 11) = RIGHT(regexp_replace(l.phone, '\\D', '', 'g'), 11)
         )
       ORDER BY l.created_at ASC LIMIT 1`,
      [LIMITE_MENSAGENS, DATA_CONSENTIMENTO_WHATSAPP_POPUP]
    );
    for (const lead of rows) {
      const telefone = telefoneParaE164(lead.phone);
      let enviouComSucesso = false;
      if (telefone && await estaDescadastradoWhatsApp(telefone)) {
        console.log(`Reengajamento pulado pro lead #${lead.id} — telefone pediu "SAIR" antes.`);
      } else if (telefone) {
        const nomeFormatado = String(lead.name || '').trim();
        const destaque = await buscarMensagemConfig('destaque_reengajamento');
        try {
          await enviarTemplateWhatsApp(telefone, WHATSAPP_TEMPLATES.reengajamento, { nome_cliente: nomeFormatado, destaque });
          console.log(`WhatsApp de reengajamento enviado pro lead #${lead.id}.`);
          enviouComSucesso = true;
        } catch (err) {
          console.error(`Falha ao enviar WhatsApp de reengajamento pro lead #${lead.id}:`, err.message);
        }
      }
      // Avança a contagem mesmo em falha, igual aos outros fluxos — evita
      // ficar tentando pro mesmo número a cada rodada pra sempre. Marca
      // "contatado" só em sucesso — é o mesmo campo do checkbox "já entrei
      // em contato" na tela de leads, pro dono ver ali que esse lead já foi
      // alcançado sem precisar marcar na mão.
      await pool.query(
        `UPDATE leads SET whatsapp_reengajamento_contagem = COALESCE(whatsapp_reengajamento_contagem, 0) + 1, whatsapp_reengajamento_enviado_em = now()${enviouComSucesso ? ', contatado = true' : ''} WHERE id = $1`,
        [lead.id]
      );
    }
  } catch (err) {
    console.error('Erro ao processar fila de reengajamento do WhatsApp:', err);
  }
}

// Cobrança de pagamento pendente: pedido com link de pagamento gerado (site
// ou IA do WhatsApp) que nunca foi aprovado — manda até 2 mensagens
// perguntando se a pessoa precisa de ajuda ou quer um novo link, espaçadas
// 1h (desde a criação) e depois 2 dias (19/12/2026: antes eram 3, a 1ª só com
// 24h, quando o cliente já tinha esfriado; a 2ª conta
// desde o ÚLTIMO ENVIO, não desde a criação — mesmo padrão de
// processarFilaReengajamentoWhatsApp). Isso importa porque, se a fila ficar
// parada por um tempo (deploy, instabilidade), ancorar na criação faria os 2
// marcos já estarem todos vencidos de uma vez e as 2 mensagens saírem em
// sequência rápida (uma por rodada de hora em hora) assim que a fila
// voltasse — ancorar no último envio garante o espaçamento real entre elas
// mesmo depois de qualquer período parado. Para sozinha a qualquer momento
// em que o pedido deixar de estar "pending" (foi aprovado, cancelado,
// recusado etc.) — por isso o WHERE abaixo filtra por status a cada rodada,
// em vez de decidir isso só na primeira vez. Processa só 1 pedido por
// rodada (igual às outras filas de WhatsApp) de propósito: é o throttle que
// evita qualquer rajada de mensagens saindo de uma vez — o mesmo tipo de
// comportamento que já derrubou o número antigo por "spam-like bulk
// messaging" uma vez. Com vários pedidos elegíveis na mesma hora, o mais
// antigo sai primeiro e os outros esperam a próxima rodada.
async function processarFilaCobrancaPagamentoPendente() {
  if (!pool || getStatusWhatsApp() !== 'conectado') return;
  if (automacoesWhatsAppPausadas()) return;
  if (!dentroDoHorarioComercial()) return;
  const LIMITE_MENSAGENS = 2;
  try {
    // Descarta (sem enviar) pedido pending muito antigo que nunca começou
    // esse fluxo — sem isso, no primeiro deploy (ou depois de qualquer
    // período parado) a fila ia processar carrinhos abandonados de meses
    // atrás na ordem, mandando cobrança do nada pra gente que já esqueceu
    // esse pedido há muito tempo. Mesmo cuidado que processarFilaReengajamentoWhatsApp
    // já faz pros leads. Não
    // mexe em whatsapp_cobranca_enviado_em (fica NULL) — isso é um descarte
    // silencioso, não um envio de verdade, e a tela /admin/whatsapp/enviados
    // só lista quem tem enviado_em preenchido, pra nunca mostrar "2/2
    // enviadas" pra um pedido que na real nunca recebeu nenhuma mensagem.
    await pool.query(
      `UPDATE orders SET whatsapp_cobranca_contagem = $1
       WHERE status = 'pending'
         AND COALESCE(whatsapp_cobranca_contagem, 0) = 0
         AND created_at < now() - interval '10 days'`,
      [LIMITE_MENSAGENS]
    );

    const { rows } = await pool.query(
      `SELECT o.id, o.customer_name, o.customer_phone, COALESCE(o.whatsapp_cobranca_contagem, 0) AS contagem FROM orders o
       WHERE o.status = 'pending'
         AND o.customer_phone IS NOT NULL AND o.customer_phone <> ''
         AND COALESCE(o.whatsapp_cobranca_contagem, 0) < $1
         -- 08/12/2026: só pedido do site (passou pelo aviso de consentimento) ou
         -- cliente que autorizou na conversa; pedido de vendedor/IA sem
         -- autorização não recebe
         AND (o.canal_venda = 'site' OR EXISTS (
           SELECT 1 FROM whatsapp_consentimento_pedido c
           WHERE c.telefone = RIGHT(regexp_replace(o.customer_phone, '\\D', '', 'g'), 11)
         ))
         AND (
           (COALESCE(o.whatsapp_cobranca_contagem, 0) = 0 AND o.created_at <= now() - interval '1 hour')
           OR (COALESCE(o.whatsapp_cobranca_contagem, 0) = 1 AND o.whatsapp_cobranca_enviado_em <= now() - interval '2 days')
         )
         -- Está conversando com a gente agora: não atravessa a conversa, o
         -- lembrete espera ficar 2h sem mensagem do cliente.
         AND NOT EXISTS (
           SELECT 1 FROM whatsapp_mensagens m
           WHERE m.role = 'user' AND m.created_at > now() - interval '2 hours'
             AND RIGHT(m.phone, 11) = RIGHT(regexp_replace(o.customer_phone, '\\D', '', 'g'), 11)
         )
         -- Cliente pode ter pedido um link novo e pago por um pedido
         -- DIFERENTE (ex.: pediu de novo pela IA depois de ignorar o
         -- primeiro) — nesse caso o pedido original nunca sai de "pending",
         -- mas cobrar dele seria cobrar um pagamento que já aconteceu por
         -- outra via. Só conta um pedido aprovado CRIADO DEPOIS deste (não
         -- qualquer compra aprovada no passado) — senão todo cliente
         -- recorrente ficaria permanentemente fora dessa fila, mesmo pra um
         -- pedido pending novo sem nenhuma relação com a compra antiga.
         AND NOT EXISTS (
           SELECT 1 FROM orders o2
           WHERE o2.status = 'approved'
             AND o2.created_at >= o.created_at
             AND RIGHT(regexp_replace(o2.customer_phone, '\\D', '', 'g'), 11) = RIGHT(regexp_replace(o.customer_phone, '\\D', '', 'g'), 11)
         )
         -- 08/12/2026: cobrança é por CLIENTE, não por pedido. Quem gera o
         -- Pix várias vezes (ex.: 6 tentativas da mesma compra) recebia uma
         -- série de lembretes pra cada pedido (já aconteceu: 2 lembretes com
         -- 1h de diferença pro mesmo telefone). Agora só o pedido pendente
         -- mais recente do telefone entra na fila...
         AND NOT EXISTS (
           SELECT 1 FROM orders o3
           WHERE o3.status = 'pending' AND o3.created_at > o.created_at
             AND RIGHT(regexp_replace(o3.customer_phone, '\\D', '', 'g'), 11) = RIGHT(regexp_replace(o.customer_phone, '\\D', '', 'g'), 11)
         )
         -- ...e no máximo 1 lembrete por telefone a cada 20h.
         AND NOT EXISTS (
           SELECT 1 FROM orders o4
           WHERE o4.id <> o.id AND o4.whatsapp_cobranca_enviado_em > now() - interval '20 hours'
             AND RIGHT(regexp_replace(o4.customer_phone, '\\D', '', 'g'), 11) = RIGHT(regexp_replace(o.customer_phone, '\\D', '', 'g'), 11)
         )
       ORDER BY o.created_at ASC LIMIT 1`,
      [LIMITE_MENSAGENS]
    );
    for (const pedido of rows) {
      const telefone = telefoneParaE164(pedido.customer_phone);
      if (telefone && await estaDescadastradoWhatsApp(telefone)) {
        // Pediu pra sair: não cobra mais esse pedido (encerra a série).
        console.log(`Cobrança pulada pro pedido #${pedido.id} — telefone pediu pra sair.`);
        await pool.query(`UPDATE orders SET whatsapp_cobranca_contagem = $1 WHERE id = $2`, [LIMITE_MENSAGENS, pedido.id]);
        continue;
      }
      if (telefone) {
        const primeiroNome = String(pedido.customer_name || '').trim();
        try {
          const modelo = pedido.contagem === 0 && await templateAprovadoWhatsApp(WHATSAPP_TEMPLATES.lembrete_pagamento)
            ? WHATSAPP_TEMPLATES.lembrete_pagamento : WHATSAPP_TEMPLATES.cobranca_pendente;
          await enviarTemplateWhatsApp(telefone, modelo, { nome_cliente: primeiroNome });
          console.log(`WhatsApp de cobrança de pagamento pendente enviado pro pedido #${pedido.id}.`);
        } catch (err) {
          console.error(`Falha ao enviar WhatsApp de cobrança pro pedido #${pedido.id}:`, err.message);
        }
      }
      // Avança a contagem mesmo em falha de envio, igual aos outros fluxos —
      // evita ficar tentando pro mesmo pedido a cada rodada pra sempre.
      await pool.query(
        `UPDATE orders SET whatsapp_cobranca_contagem = COALESCE(whatsapp_cobranca_contagem, 0) + 1, whatsapp_cobranca_enviado_em = now() WHERE id = $1`,
        [pedido.id]
      );
    }
  } catch (err) {
    console.error('Erro ao processar fila de cobrança de pagamento pendente:', err);
  }
}

// Follow-up de conversa que esfriou com interesse real (ver
// marcarInteresseSemFechamento) — diferente do reengajamento acima, que é
// por cadastro/lead a cada 7 dias: esse é por conversa específica, uns dias
// depois, perguntando se a pessoa decidiu sobre o produto que ela
// demonstrou interesse. Pula o envio (sem reprocessar de novo) se o cliente
// já comprou desde que a conversa esfriou — nesse caso o follow-up só
// cumprimentaria algo que já virou venda.
async function processarFilaFollowUpInteresse() {
  if (!pool || getStatusWhatsApp() !== 'conectado') return;
  if (automacoesWhatsAppPausadas()) return;
  if (!dentroDoHorarioComercial()) return;
  try {
    const { rows } = await pool.query(
      `SELECT id, phone, produto_interesse FROM whatsapp_followups
       WHERE enviado_em IS NULL AND criado_em <= now() - interval '2 days'
       ORDER BY criado_em ASC LIMIT 1`
    );
    for (const followup of rows) {
      const telefone = telefoneParaE164(followup.phone);
      if (!telefone) {
        await pool.query(`UPDATE whatsapp_followups SET enviado_em = now() WHERE id = $1`, [followup.id]);
        continue;
      }
      try {
        const { rows: comprou } = await pool.query(
          `SELECT 1 FROM orders
           WHERE status = 'approved'
             AND RIGHT(regexp_replace(customer_phone, '\\D', '', 'g'), 11) = RIGHT(regexp_replace($1, '\\D', '', 'g'), 11)
             AND created_at >= (SELECT criado_em FROM whatsapp_followups WHERE id = $2)
           LIMIT 1`,
          [telefone, followup.id]
        );
        if (comprou.length > 0) {
          console.log(`Follow-up de interesse pulado pro telefone ${telefone} — já comprou desde então.`);
        } else if (!(await temConsentimentoMarketingWhatsApp(telefone))) {
          console.log(`Follow-up de interesse pulado pro telefone ${telefone} — sem opt-in de WhatsApp (só conversar com a gente não conta).`);
        } else if (await estaDescadastradoWhatsApp(telefone)) {
          console.log(`Follow-up de interesse pulado pro telefone ${telefone} — telefone pediu "SAIR" antes.`);
        } else {
          const nomeFormatado = await nomeDoTelefone(telefone);
          await enviarTemplateWhatsApp(telefone, WHATSAPP_TEMPLATES.followup_interesse, {
            nome_cliente: nomeFormatado,
            produto_interesse: followup.produto_interesse || 'o café que vocês conversaram'
          });
          console.log(`WhatsApp de follow-up de interesse enviado pro telefone ${telefone}.`);
        }
      } catch (err) {
        console.error(`Falha ao enviar follow-up de interesse pro telefone ${telefone}:`, err.message);
      }
      await pool.query(`UPDATE whatsapp_followups SET enviado_em = now() WHERE id = $1`, [followup.id]);
    }
  } catch (err) {
    console.error('Erro ao processar fila de follow-up de interesse do WhatsApp:', err);
  }
}

// Retoma, uma única vez, uma conversa de atendimento que esfriou à noite:
// cliente mandou mensagem, a IA respondeu, e ele nunca mais respondeu depois
// disso. Às 8h da manhã (ainda dentro das 24h da última mensagem dele, então
// pode mandar texto livre, sem precisar de template aprovado) manda um "oi,
// tudo bem?" casual pra puxar a conversa de novo — só uma vez por esfriada,
// nunca insiste todo dia (assim que manda esse "oi", ele vira a mensagem mais
// recente da conversa, então não bate mais no filtro "última mensagem foi
// ontem à noite" pras próximas rodadas).
//
// Fica só nessa janela de 1h (8h-9h) de propósito — não dá pra alargar pro
// dia todo: quem esfriou lá pelas 18h de ontem só continua dentro das 24h
// (texto livre liberado) até lá pelas 18h de hoje, e abrir esse envio pra
// qualquer hora do dia arriscaria mandar fora dessa janela. Por isso, em vez
// de alargar o horário, o LIMIT por rodada subiu de 1 pra 5 — com 6 rodadas
// de 10 min nessa 1h, dá pra zerar até 30 conversas esfriadas numa única
// manhã (contra 6 antes), sem tirar o espaçamento entre envios que evita
// parecer rajada de mensagem pro WhatsApp.
// Despedida ou fechamento curto ("obrigado", "valeu, tchau", "ok, combinado"):
// a conversa terminou bem, não "ficou parada".
const PADRAO_DESPEDIDA = /^(ok+|okay|blz|beleza|show|top|perfeito|combinado|certo|ta bom|tá bom|fechado|obrigad[oa]s?|obg|valeu|vlw|tchau|ate mais|até mais|ate logo|até logo|falou|flw|abraco|abraço|abs|bom dia|boa tarde|boa noite|amem|amém|deus te abencoe|deus te abençoe|tmj)([\s!.,;:]+(ok+|obrigad[oa]s?|valeu|tchau|ate mais|até mais|abraco|abraço|abs|boa noite|bom dia|boa tarde|deus abencoe|deus abençoe|pela ajuda|tmj|😊|🙏|👍))*[\s!.,;:😊🙏👍]*$/iu;

async function motivoParaNaoRetomarConversa(phone) {
  if (await estaDescadastradoWhatsApp(phone)) return 'pediu pra sair';
  const digitos = String(phone || '').replace(/\D/g, '').slice(-11);
  const { rows: escal } = await pool.query(
    `SELECT 1 FROM whatsapp_escalacoes WHERE respondido_em IS NULL AND created_at > now() - interval '3 days'
       AND RIGHT(regexp_replace(telefone_cliente, '\\D', '', 'g'), 11) = $1 LIMIT 1`,
    [digitos]
  );
  if (escal.length) return 'está esperando resposta da equipe';
  const { rows: pedidos } = await pool.query(
    `SELECT 1 FROM orders WHERE created_at > now() - interval '36 hours'
       AND RIGHT(regexp_replace(customer_phone, '\\D', '', 'g'), 11) = $1 LIMIT 1`,
    [digitos]
  );
  if (pedidos.length) return 'fez pedido nas últimas 36h (cobrança/confirmação já cuidam)';
  const { rows: ultimaCliente } = await pool.query(
    `SELECT content FROM whatsapp_mensagens WHERE phone = $1 AND role = 'user' ORDER BY created_at DESC LIMIT 1`,
    [phone]
  );
  const texto = String(ultimaCliente[0]?.content || '').trim();
  if (!texto) return 'nunca escreveu';
  if (pareceMensagemDeRobo(texto)) return 'parece robô de outra empresa';
  // Só mandou algo que a API não mostra (figurinha, enquete...), sem escrever
  // nada: não existe conversa pra retomar.
  if (/^\[o cliente mandou um tipo de mensagem que você não consegue ver por aqui( — tipo: [^\]]*)?\]$/.test(texto)) return 'última mensagem não era legível';
  if (texto.length <= 60 && PADRAO_DESPEDIDA.test(texto.normalize('NFC'))) return 'já tinha se despedido';
  return null;
}

async function processarFilaRetomarConversaWhatsApp() {
  // DESATIVADA em 23/11/2026 (toggle em /admin/whatsapp, chave
  // "retomar_conversa_pausado" no banco — ver fluxoPausado): a conta do
  // WhatsApp Business (Café Oro Brasiliano) foi banida pela Meta nesse mesmo
  // dia por "spam ou outro tipo de comunicação não permitida" — mandava
  // texto livre por iniciativa da loja (não é resposta a cliente nenhum) pra
  // quem não interage mais, o padrão que sistemas antispam da Meta mais
  // pegam, janela de 24h técnica à parte. Em 25/11/2026 trocou pra enviar
  // via template aprovado ("retomar_conversa_atendimento_v2" desde
  // 30/11/2026, submetido à Meta e ainda aguardando aprovação) — enquanto
  // não aprovar, reativar pelo
  // painel só gera tentativa de envio com erro (cai no catch, não manda
  // nada), nunca volta a mandar texto livre.
  if (await fluxoPausado('retomar_conversa_pausado')) return;
  if (!pool || getStatusWhatsApp() !== 'conectado') return;
  if (automacoesWhatsAppPausadas()) return;
  let horaBrasilia = Number(
    new Intl.DateTimeFormat('en-US', { timeZone: 'America/Sao_Paulo', hour: 'numeric', hour12: false }).format(new Date())
  );
  if (horaBrasilia === 24) horaBrasilia = 0;
  if (horaBrasilia !== 8) return;
  try {
    const { rows } = await pool.query(
      `SELECT phone FROM (
         SELECT DISTINCT ON (phone) phone, role, created_at
         FROM whatsapp_mensagens
         WHERE phone NOT IN ($1, $2, $3)
         ORDER BY phone, created_at DESC
       ) ultima
       WHERE role = 'assistant'
         AND (created_at AT TIME ZONE 'America/Sao_Paulo')::date = (now() AT TIME ZONE 'America/Sao_Paulo')::date - interval '1 day'
         AND EXTRACT(HOUR FROM created_at AT TIME ZONE 'America/Sao_Paulo') >= 18
       LIMIT 5`,
      [TELEFONE_TESTE_IA, OWNER_WHATSAPP_NUMBER, JOAO_FINANCEIRO_WHATSAPP_NUMBER]
    );
    for (const { phone } of rows) {
      try {
        // 08/12/2026: antes mandava pra qualquer conversa parada, inclusive
        // pra quem tinha acabado de pedir pra sair, quem já tinha se
        // despedido, quem estava esperando a equipe e robô de outra empresa.
        const motivoPular = await motivoParaNaoRetomarConversa(phone);
        if (motivoPular) {
          console.log(`Retomada de conversa pulada pra ${phone} — ${motivoPular}.`);
          continue;
        }
        const nomeFormatado = await nomeDoTelefone(phone);
        // Na fila do telefone do cliente — ele está quieto desde ontem, mas
        // nada impede que mande mensagem bem na hora que esse envio roda
        // (ver executarEmFilaPorTelefone em whatsapp-oficial.js). Template,
        // não texto livre (ver comentário da função) — se a Meta ainda não
        // aprovou "retomar_conversa_atendimento", a chamada abaixo só falha
        // (cai no catch, nada é enviado) em vez de arriscar texto livre.
        await executarEmFilaPorTelefone(phone, async () => {
          await enviarTemplateWhatsApp(phone, WHATSAPP_TEMPLATES.retomar_conversa, { nome_cliente: nomeFormatado });
        });
        console.log(`WhatsApp de retomada de conversa enviado pra ${phone}.`);
      } catch (err) {
        console.error(`Falha ao retomar conversa com ${phone}:`, err.message);
      }
    }
  } catch (err) {
    console.error('Erro ao processar fila de retomada de conversa do WhatsApp:', err);
  }
}

// Número pessoal do Alberto, separado do número da loja (que agora só
// responde via API, sem WhatsApp de verdade instalado em celular nenhum) —
// é pra onde vai o aviso quando a IA precisa de um humano.
const OWNER_WHATSAPP_NUMBER = '5516997567559';

// Número do João, do financeiro — avisado direto (sem passar pelo dono)
// quando o cliente pede troca ou devolução, pra ele entrar em contato.
const JOAO_FINANCEIRO_WHATSAPP_NUMBER = '5516996285312';

// Avisa o dono pelo WhatsApp quando a IA de atendimento não consegue
// resolver algo sozinha. O dono NUNCA fala direto com o cliente — ele
// responde pro número da loja (ver o desvio em definirHandlerMensagem logo
// abaixo), e a IA repassa a resposta dele pro cliente certo, sempre em nome
// da loja. Por isso guarda a escalação numa fila em vez de só mandar o
// aviso: precisa saber depois qual cliente estava esperando.
// 18/12/2026: o aviso pro dono/João leva o link da conversa no painel,
// onde estão o resumo completo e as fotos que o cliente mandou. Parâmetro
// de template não aceita quebra de linha nem muitos espaços seguidos.
function motivoComLinkConversa(motivo, telefoneCliente, prefixo) {
  const texto = String(motivo || 'não especificado').replace(/\s+/g, ' ').trim().slice(0, 550);
  const digitos = String(telefoneCliente || '').replace(/\D/g, '');
  return digitos ? `${texto} | Conversa e fotos: ${BACKEND_URL}${prefixo}/whatsapp/conversas/${digitos}` : texto;
}

async function escalarAtendimento(telefoneCliente, motivo) {
  try {
    if (pool) {
      await pool.query(
        `INSERT INTO whatsapp_escalacoes (telefone_cliente, motivo) VALUES ($1, $2)`,
        [telefoneCliente, motivo || 'não especificado']
      );
    }
    await enviarTemplateWhatsApp(OWNER_WHATSAPP_NUMBER, WHATSAPP_TEMPLATES.escalacao, { telefone_cliente: telefoneCliente, motivo: motivoComLinkConversa(motivo, telefoneCliente, '/admin') });
  } catch (err) {
    console.error('[whatsapp-ia] falha ao avisar o dono sobre escalação:', err.message);
    Sentry.captureException(err, { extra: { telefoneCliente, motivo, etapa: 'escalar_atendimento' } });
  }
}

// Troca/devolução vai direto pro João (financeiro), sem passar pela fila de
// escalação do dono (whatsapp_escalacoes) -- essa fila serve pra ele
// responder algo que a IA repassa de volta pro cliente, mas aqui a IA já
// deu a resposta final pro cliente ("fique tranquilo..."); o João é quem
// entra em contato por fora, não tem repasse pela IA depois.
async function notificarTrocaDevolucao(telefoneCliente, motivo) {
  // Grava ANTES de tentar mandar o WhatsApp — a IA já disse "fique
  // tranquilo" pro cliente nesse ponto, então se o envio falhar (template
  // não aprovado, token expirado, Meta fora do ar) o pedido de troca não
  // pode simplesmente desaparecer sem nenhum rastro; fica registrado aqui
  // mesmo que ninguém seja avisado automaticamente.
  let registroId = null;
  if (pool) {
    try {
      const { rows } = await pool.query(
        `INSERT INTO whatsapp_trocas_devolucoes (telefone_cliente, motivo) VALUES ($1, $2) RETURNING id`,
        [telefoneCliente, motivo || 'não especificado']
      );
      registroId = rows[0]?.id || null;
    } catch (err) {
      console.error('[whatsapp-ia] falha ao gravar registro de troca/devolução:', err.message);
      Sentry.captureException(err, { extra: { telefoneCliente, motivo, etapa: 'gravar_troca_devolucao' } });
    }
  }
  try {
    await enviarTemplateWhatsApp(JOAO_FINANCEIRO_WHATSAPP_NUMBER, WHATSAPP_TEMPLATES.escalacao, { telefone_cliente: telefoneCliente, motivo: motivoComLinkConversa(motivo, telefoneCliente, '/vendedor') });
  } catch (err) {
    console.error('[whatsapp-ia] falha ao avisar o João sobre troca/devolução:', err.message);
    // Sem alerta visível, uma falha aqui só aparecia como console.error
    // perdido no log — e diferente de outras falhas de envio no sistema,
    // essa é a ÚNICA notificação de um cliente com produto com defeito ou
    // pedido de devolução: se ninguém souber que falhou, ninguém nunca
    // entra em contato com esse cliente.
    Sentry.captureException(err, { extra: { telefoneCliente, motivo, registroId, etapa: 'notificar_troca_devolucao' } });
    return;
  }
  // Separado do try/catch do envio de propósito: se o WhatsApp pro João já
  // saiu com sucesso, uma falha só nesse UPDATE (ex.: soluço de conexão com
  // o banco) não pode ser reportada como "falha ao avisar o João" — ele FOI
  // avisado, só a marcação de "quando" não gravou.
  if (pool && registroId) {
    try {
      await pool.query(`UPDATE whatsapp_trocas_devolucoes SET notificado_em = now() WHERE id = $1`, [registroId]);
    } catch (err) {
      console.error('[whatsapp-ia] falha ao marcar troca/devolução como notificada (o João já foi avisado):', err.message);
      Sentry.captureException(err, { extra: { telefoneCliente, motivo, registroId, etapa: 'marcar_notificado_troca_devolucao' } });
    }
  }
}

// Atacado/revenda (03/12/2026, pedido do dono): quem pede preço de atacado ou
// quer revender (cafeteria, empório, mercado) vai direto pro João, que cuida
// disso. Mesmo template aprovado da troca/devolução (aviso_atendimento_humano),
// com o motivo deixando claro que é atacado. Se o aviso pro João falhar, cai
// numa escalação normal pro dono -- um contato de atacado nunca pode sumir.
async function notificarAtacadoJoao(telefoneCliente, motivo) {
  const motivoTexto = `ATACADO/REVENDA: ${motivo || 'cliente quer comprar no atacado'}`.slice(0, 300);
  try {
    await enviarTemplateWhatsApp(JOAO_FINANCEIRO_WHATSAPP_NUMBER, WHATSAPP_TEMPLATES.escalacao, { telefone_cliente: telefoneCliente, motivo: motivoComLinkConversa(motivoTexto, telefoneCliente, '/vendedor') });
  } catch (err) {
    console.error('[whatsapp-ia] falha ao avisar o João sobre atacado:', err.message);
    Sentry.captureException(err, { extra: { telefoneCliente, motivo, etapa: 'notificar_atacado_joao' } });
    await escalarAtendimento(telefoneCliente, `${motivoTexto} (o aviso automático pro João falhou, repassar pra ele)`);
  }
}

// Registra que uma conversa esfriou com interesse real demonstrado, sem
// fechar pedido — ver processarFilaFollowUpInteresse pra quando isso vira
// mensagem de verdade pro cliente (alguns dias depois, perguntando se
// decidiu). Não manda nada na hora, só guarda a fila.
async function marcarInteresseSemFechamento(telefoneCliente, produtoInteresse) {
  if (!pool) return;
  try {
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
        `UPDATE whatsapp_followups SET produto_interesse = COALESCE($1, produto_interesse), criado_em = now() WHERE id = $2`,
        [produtoInteresse || null, rows[0].id]
      );
    } else {
      await pool.query(
        `INSERT INTO whatsapp_followups (phone, produto_interesse) VALUES ($1, $2)`,
        [telefoneCliente, produtoInteresse || null]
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
  if (!pool) return null;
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

// Liga a IA só pra quem manda mensagem primeiro (reativo) — nunca inicia
// conversa sozinha. Sem ANTHROPIC_API_KEY, só ignora e fica em silêncio (as
// mensagens automáticas de boas-vindas/confirmação continuam funcionando).
// Frases típicas de menu automático/chatbot de outra empresa (sem acento,
// minúsculas). Só frases que uma pessoa dificilmente escreve.
const PADROES_MENSAGEM_ROBO = [
  /escolha uma das opcoes/,
  /selecione uma (das )?opc/,
  /digite (o numero|a opcao|uma opcao|o numero da opcao)/,
  /responda com o numero/,
  /opcao invalida/,
  /limite de tentativas/,
  /(esta e uma |)mensagem automatica/,
  /atendimento automatico/,
  /menu principal/,
  /nao entendi sua resposta/,
  /entendo melhor frases mais curtas/,
  /posso te ajudar com varios assuntos/,
  /digitar? o que voce precisa/
];
function pareceMensagemDeRobo(texto) {
  const t = String(texto || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  return PADROES_MENSAGEM_ROBO.some((re) => re.test(t));
}

const ultimoAvisoFalhaIA = new Map();
definirHandlerMensagem(async (telefone, texto, jidOriginal, imagens) => {
  // Opt-out de marketing ("Responda SAIR", texto obrigatório em todo
  // template de categoria Marketing) -- intercepta ANTES da IA de
  // atendimento, pra nunca deixar o fluxo normal continuar com alguém que
  // acabou de pedir pra não receber mais divulgação. Confirma de volta em
  // texto livre (dentro da janela de 24h de boa, já que a pessoa acabou de
  // mandar mensagem agora mesmo). Nunca intercepta o número do DONO -- ele
  // não é cliente, "sair" na mensagem dele é só language normal
  // ("vou sair agora", etc.), não um pedido de opt-out.
  //
  // Exige "sair" como uma LINHA inteira (trim + ignora pontuação final),
  // não qualquer uso da palavra -- o agrupador de mensagens (ver
  // JANELA_AGRUPAMENTO_MS em whatsapp-oficial.js) junta várias bolhas
  // mandadas em sequência com \n antes de chegar aqui, então "Obrigado" e
  // "SAIR" em bolhas separadas viram "Obrigado\nSAIR" -- precisa achar a
  // linha "SAIR" sozinha ali dentro. Isso também evita falso positivo em
  // frases comuns tipo "posso sair pra buscar na loja?" ou "vou sair de
  // viagem", que têm a palavra mas não são um pedido de opt-out.
  const ehMensagemDoDono = telefone.replace(/\D/g, '') === OWNER_WHATSAPP_NUMBER.replace(/\D/g, '');
  // 03/12/2026: além de "sair", aceita as outras palavras isoladas mais
  // comuns pra pedir pra parar (a Meta exige respeitar qualquer pedido, não
  // só a palavra do template). Frases mais longas ("não quero mais
  // receber") ficam com a IA, que chama registrar_descadastro.
  const pediuSair = !ehMensagemDoDono && String(texto || '').split('\n').some((linha) => /^\s*(sair|pare|parar|stop|descadastrar|descadastre|descadastra)\s*[.!?,]*\s*$/i.test(linha));
  if (pool && pediuSair) {
    // Salva a mensagem recebida ANTES de interceptar -- sem isso,
    // clienteDentroDaJanela24h() (que lê whatsapp_mensagens procurando a
    // última mensagem do cliente) nunca saberia que essa pessoa acabou de
    // mandar mensagem agora, e uma escalação pendente dela ficaria presa
    // achando que já passou da janela de 24h mesmo ela tendo acabado de
    // escrever "sair".
    await salvarMensagem(pool, telefone, 'user', texto);
    await registrarDescadastroWhatsApp(telefone);
    await enviarMensagemWhatsApp(telefone, 'Tudo bem, obrigado pelo retorno! Não vamos mais entrar em contato. Qualquer coisa, estamos à disposição 😊');
    await salvarRespostaAssistente(pool, telefone, 'Tudo bem, obrigado pelo retorno! Não vamos mais entrar em contato. Qualquer coisa, estamos à disposição 😊');
    return;
  }
  // Mensagem do próprio dono pro número da loja: pode ser (a) a resposta
  // dele pra uma escalação pendente — repassa pro cliente esperando — ou
  // (b) uma pergunta administrativa sobre o negócio ("teve venda hoje?",
  // "como estão os atendimentos?"). Quem decide qual das duas é a própria
  // IA administrativa (responderDono, em whatsapp-ia.js) — ela recebe o
  // contexto da escalação pendente (se houver) e só repassa pro cliente
  // quando tiver certeza; se não tiver, pergunta pro dono em vez de
  // adivinhar. Antes disso era uma regra fixa (qualquer mensagem = repasse
  // sempre que houvesse escalação pendente) e isso já mandou pergunta
  // administrativa pro cliente errado por engano — não pode repetir.
  if (pool && ehMensagemDoDono) {
    if (!process.env.ANTHROPIC_API_KEY) return;
    // responderDono não tem suporte a imagem (só a conversa com cliente
    // tem, ver FOTOS no prompt) — se o dono mandar só uma foto sem nenhum
    // texto junto, "texto" chega vazio aqui e a API da Anthropic recusa
    // content vazio. Avisa o próprio dono de volta (não só no log do
    // servidor, que ele nunca vê) pra ele saber que precisa escrever
    // alguma coisa junto da foto da próxima vez.
    if (!texto) {
      console.log('[whatsapp-ia] mensagem do dono sem texto (provável foto sem legenda) — assistente administrativo não lê imagem ainda.');
      await enviarMensagemWhatsApp(OWNER_WHATSAPP_NUMBER, 'Recebi sua foto, mas ainda não consigo ler imagem nessa conversa com você — escreve o que precisa em texto, por favor.');
      return;
    }
    try {
      // Pega TODAS as escalações pendentes, não só a mais antiga — com só
      // uma, o sistema assumia "só pode ser essa" sem checar; se dois
      // clientes diferentes escalarem antes do dono responder qualquer um
      // dos dois, uma resposta pensada pro mais recente ia pro mais antigo
      // por engano. Agora a IA administrativa vê a lista toda e escolhe o
      // escalacao_id certo (ou pergunta, se não for óbvio) — ver
      // montarSystemPromptAdmin em whatsapp-ia.js.
      const { rows: escalacoesPendentes } = await pool.query(
        // 08/12/2026: só as dos últimos 3 dias -- mais antiga que isso já
        // passou da janela de 24h do cliente (não dá pra repassar texto livre)
        // e ficava pendurada confundindo a escolha de "qual cliente".
        `SELECT id, telefone_cliente, motivo FROM whatsapp_escalacoes WHERE respondido_em IS NULL AND created_at > now() - interval '3 days' ORDER BY created_at ASC`
      );
      console.log(`[whatsapp-ia] mensagem do dono${escalacoesPendentes.length ? ` (${escalacoesPendentes.length} escalação(ões) pendente(s))` : ''}: "${texto.slice(0, 80)}"`);
      const resposta = await responderDono(texto, {
        vendasWhatsappHoje,
        resumoAtendimentosHoje,
        contatosProativosHoje,
        escalacoesPendentes,
        responderClientePendente: async (escalacaoId, textoParaCliente) => {
          const alvo = escalacoesPendentes.find((e) => e.id === escalacaoId);
          if (!alvo) throw new Error(`Escalação #${escalacaoId} não encontrada ou já respondida.`);
          // Escalação pendente há mais de 24h não significa cliente ainda
          // dentro da janela — se ele não mandou nenhuma mensagem nova nesse
          // meio tempo, texto livre aqui seria fora da janela de 24h da Meta.
          if (!(await clienteDentroDaJanela24h(alvo.telefone_cliente))) {
            throw new Error(`Já se passaram mais de 24h desde a última mensagem desse cliente — não dá pra mandar texto livre sem arriscar a conta (regra da Meta). Espere ele escrever de novo ou fale por outro canal.`);
          }
          // Na fila do telefone do CLIENTE (não do dono) — essa escrita
          // toca o histórico dele, então não pode rodar ao mesmo tempo que
          // uma rodada da IA em andamento pra esse mesmo número (ver
          // executarEmFilaPorTelefone em whatsapp-oficial.js).
          await executarEmFilaPorTelefone(alvo.telefone_cliente, async () => {
            await enviarMensagemWhatsApp(alvo.telefone_cliente, textoParaCliente);
            await salvarRespostaAssistente(pool, alvo.telefone_cliente, textoParaCliente);
          });
          await pool.query(`UPDATE whatsapp_escalacoes SET respondido_em = now() WHERE id = $1`, [alvo.id]);
          console.log(`[whatsapp-ia] resposta do dono repassada pra ${alvo.telefone_cliente} (escalação #${alvo.id}).`);
        }
      });
      if (resposta) await enviarMensagemWhatsApp(OWNER_WHATSAPP_NUMBER, resposta);
    } catch (err) {
      console.error('[whatsapp-ia] falha ao tratar mensagem do dono:', err.message);
    }
    return;
  }

  // Robô de outra empresa (07/12/2026): em 04/12 o "cliente" era o atendimento
  // automático de alguma empresa ("Por favor, escolha uma das opções") e as
  // duas IAs ficaram conversando até o robô de lá desistir. A IA responde a
  // primeira mensagem desse tipo (ver regra MENSAGEM AUTOMÁTICA no prompt);
  // da segunda em diante, dentro de 30 min, só registra e não responde.
  if (pool && pareceMensagemDeRobo(texto)) {
    try {
      const { rows: recentes } = await pool.query(
        `SELECT content FROM whatsapp_mensagens WHERE phone = $1 AND role = 'user' AND created_at > now() - interval '30 minutes' ORDER BY created_at DESC LIMIT 5`,
        [telefone]
      );
      if (recentes.some((r) => pareceMensagemDeRobo(r.content))) {
        await salvarMensagem(pool, telefone, 'user', texto);
        console.log(`[whatsapp-ia] ${telefone} parece robô de menu automático (2ª mensagem do tipo) — sem resposta.`);
        return;
      }
    } catch (err) {
      console.error('[whatsapp-ia] falha ao checar mensagem de robô — seguindo normal:', err.message);
    }
  }

  if (!process.env.ANTHROPIC_API_KEY) {
    console.log(`[whatsapp-ia] ANTHROPIC_API_KEY não definida — ignorando mensagem de ${telefone}.`);
    return;
  }
  console.log(`[whatsapp-ia] gerando resposta pra ${telefone}...`);
  try {
    const { texto: resposta, partes, esperaMs, textoParaHistorico } = await responderMensagem(telefone, texto, {
      pool, PRODUCTS, criarPedidoViaAtendimento, calcularFretePreviewViaAtendimento, consultarPedidoPorTelefone, escalarAtendimento, notificarTrocaDevolucao, buscarClienteConhecido, marcarInteresseSemFechamento,
      registrarDescadastro: registrarDescadastroWhatsApp,
      notificarAtacado: notificarAtacadoJoao,
      registrarAutorizacaoPedido: registrarAutorizacaoPedidoWhatsApp,
      blackFridayInfo: blackFridayInfoParaPrompt(),
      enviarImagemPromocional: enviarImagemPromocionalViaAtendimento
    }, imagens);
    console.log(`[whatsapp-ia] resposta gerada pra ${telefone} (espera ${Math.round(esperaMs / 1000)}s, ${partes.length} msg(s)): "${(resposta || '').slice(0, 80)}"`);
    if (resposta) {
      // Espera no ritmo da conversa (ver calcularEsperaMs em whatsapp-ia.js)
      // antes de enviar, pra não parecer resposta instantânea de robô.
      await new Promise((resolve) => setTimeout(resolve, esperaMs));
      // Responde pro JID exato que mandou a mensagem (pode ser "@lid", não
      // necessariamente "@s.whatsapp.net") — ver nota em enviarMensagemWhatsApp.
      // Quando o modelo divide a resposta (ver "MENSAGENS MÚLTIPLAS" no
      // prompt), manda uma de cada vez com uma pausa curta entre elas, pra
      // imitar alguém digitando mensagens em sequência em vez de despejar
      // tudo de uma vez. `partes` nunca vem vazio aqui (responderMensagem já
      // garante isso, com um fallback que bate com o que foi salvo). Cada
      // envio é isolado (try/catch por parte, sem abortar o laço) justamente
      // pra poder salvar o histórico com segurança logo depois: se uma falha
      // aqui propagasse, a resposta nunca seria salva e a IA "esqueceria" de
      // uma ação já tomada (ex.: achar que nunca gerou o link de pagamento
      // e gerar um segundo).
      let sucessos = 0;
      for (let i = 0; i < partes.length; i++) {
        if (i > 0) await new Promise((resolve) => setTimeout(resolve, 1500 + Math.floor(Math.random() * 1500)));
        try {
          await enviarMensagemWhatsApp(jidOriginal || telefone, partes[i]);
          sucessos++;
        } catch (err) {
          console.error(`[whatsapp-ia] falha ao enviar parte ${i + 1}/${partes.length} pra ${telefone}:`, err.message);
        }
      }
      if (sucessos < partes.length) {
        // Uma ou mais partes não saíram — sem esse alerta, isso só
        // apareceria como console.error perdido no meio do log, e ninguém
        // notaria que o cliente recebeu uma resposta incompleta (ou nada).
        Sentry.captureMessage(
          `[whatsapp-ia] ${partes.length - sucessos}/${partes.length} parte(s) da resposta falharam ao enviar pro telefone ${telefone}.`,
          { level: sucessos === 0 ? 'error' : 'warning' }
        );
      }
      // Salva no histórico depois de tentar enviar (não importa se alguma
      // parte falhou — ver comentário acima sobre por que cada envio é
      // isolado): calcularEsperaMs usa o created_at desta linha como "quando
      // a resposta anterior foi enviada" pra calcular o ritmo da próxima, e
      // salvar antes da espera/envio inflaria esse tempo artificialmente.
      await salvarRespostaAssistente(pool, telefone, textoParaHistorico || resposta);
      console.log(`[whatsapp-ia] ${sucessos}/${partes.length} parte(s) da resposta enviada(s) pra ${jidOriginal || telefone}.`);
    }
  } catch (err) {
    // 03/12/2026: antes só logava -- o cliente ficava sem resposta e ninguém
    // sabia. Agora: avisa o cliente (ele acabou de escrever, então está dentro
    // da janela de 24h e texto livre é permitido), registra no Sentry e abre
    // uma escalação pro dono (mesmo caminho do "falar com humano", que já
    // cuida de como avisar o dono).
    console.error(`[whatsapp-ia] falha ao responder ${telefone}:`, err.message);
    Sentry.captureException(err, { extra: { origem: 'whatsapp-ia-responder', telefone } });
    // Se a API ficar fora do ar, cada mensagem nova cairia aqui de novo: avisa
    // o cliente e o dono no máximo 1 vez a cada 30 min por telefone.
    const agoraFalha = Date.now();
    if (agoraFalha - (ultimoAvisoFalhaIA.get(telefone) || 0) < 30 * 60 * 1000) return;
    ultimoAvisoFalhaIA.set(telefone, agoraFalha);
    const avisoFalha = 'Opa, tive um probleminha aqui pra te responder agora. Já avisei a equipe e alguém te responde em breve!';
    try {
      await enviarMensagemWhatsApp(jidOriginal || telefone, avisoFalha);
      if (pool) await salvarRespostaAssistente(pool, telefone, avisoFalha);
    } catch (errAviso) {
      console.error(`[whatsapp-ia] falha ao avisar ${telefone} sobre o erro:`, errAviso.message);
    }
    try {
      await escalarAtendimento(telefone, `A IA falhou ao responder (${String(err.message || err).slice(0, 120)}). Última mensagem do cliente: "${String(texto || '').slice(0, 200)}"`);
    } catch (errEscalar) {
      console.error(`[whatsapp-ia] falha ao escalar erro de ${telefone}:`, errEscalar.message);
    }
  }
});

const PORT = process.env.PORT || 3000;
// Só sobe o servidor quando roda direto (node server.js). Nos testes
// automáticos (tests/), o arquivo é só carregado pra testar as regras, sem
// abrir porta, sem WhatsApp e sem tarefas agendadas.
if (require.main === module) initDb().catch((err) => {
  // Sem esse catch, uma migração que falhasse virava uma rejeição de
  // promise não tratada — aparecia nos logs como um stack trace solto
  // alguns instantes DEPOIS de "Servidor rodando na porta...", sem
  // nenhuma pista de que veio do initDb. Agora fica claro, com destaque,
  // de onde veio e o que quebrou (o .finally() abaixo continua subindo o
  // servidor mesmo assim, igual já era antes — uma tabela/índice que não
  // foi criado não deveria, sozinho, tirar o site do ar).
  console.error('[FALHA NA MIGRAÇÃO DO BANCO] initDb() rejeitou:', err);
}).finally(() => {
  app.listen(PORT, () => console.log(`Servidor rodando na porta ${PORT}`));
  if (pool) {
    agendarBackupDiario(pool);
    iniciarWhatsApp(pool).catch((err) => console.error('Erro ao iniciar WhatsApp:', err));
    // 1 a cada 5 min (era 3 min, antes disso 30s) — ritmo ainda mais devagar
    // a pedido do dono, depois de passar por instabilidade de conexão na
    // hora de reprocessar o represamento de contatos antigos.
    setInterval(processarFilaBoasVindasWhatsApp, 5 * 60 * 1000);
    // Feedback (10 dias) e lembrete de recompra (30 dias) não são urgentes
    // como o boas-vindas — de hora em hora é mais que suficiente.
    setInterval(processarFilaFeedbackWhatsApp, 60 * 60 * 1000);
    setInterval(processarFilaRecompraWhatsApp, 60 * 60 * 1000);
    setInterval(processarFilaReengajamentoWhatsApp, 60 * 60 * 1000);
    setInterval(processarCampanhaLembreteBrinde, 5 * 60 * 1000);
    setInterval(processarFilaSistemaVendas, 10 * 60 * 1000);
    setInterval(processarFilaFollowUpInteresse, 60 * 60 * 1000);
    setInterval(processarFilaCobrancaPagamentoPendente, 60 * 60 * 1000);
    // A cada 10 min — só age mesmo dentro da hora das 8h, mas checa mais
    // vezes nela pra não ficar quase 1h sem agir caso o processo suba já
    // dentro dessa janela.
    setInterval(processarFilaRetomarConversaWhatsApp, 10 * 60 * 1000);
    // 1 a cada 15 min — frequente o bastante pra pegar rápido um pedido pago
    // que o webhook da InfinitePay perdeu, sem bater demais na API deles
    // (hoje é só 1 pedido/dia em média).
    setInterval(reconciliarPedidosPendentes, 15 * 60 * 1000);
    // Mesma cadência de reconciliarPedidosPendentes (15 min), não a 1h usada
    // antes: PRAZO_LIBERAR_CUPOM_REJECTED_HORAS é 1h, e rodar essa função só
    // de hora em hora atrasava a liberação de verdade em até mais 1h depois
    // do prazo já ter passado (ex.: pedido rejeitado logo depois de uma
    // rodada só seria pego de novo na rodada seguinte, quase 2h depois) --
    // não tem problema nenhum chamar com mais frequência, é só um UPDATE
    // condicional que não acha nada pra fazer na maioria das vezes.
    setInterval(liberarCupomDePendentesAbandonados, 15 * 60 * 1000);
  }
});

// Usado só pelos testes automáticos (pasta tests/).
module.exports = {
  app,
  cpfValido, cnpjValido, documentoValido, documentoNormalizado, telefoneParaE164,
  nomeParaMensagem, SEM_NOME, TEMPLATES_SEM_NOME,
  cepEhSP, cepEhAraraquara, limiteFreteGratisParaCep, freteGratisParaCep,
  blackFridayFase, blackFridayAtiva, blackFridayBeneficios, BLACK_FRIDAY, FRETE_GRATIS,
  subtotalComDescontoAplicado, valorPagoBateComTotal, destinoSeguro
};
