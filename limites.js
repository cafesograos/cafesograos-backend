// Limites de tentativas (anti-abuso) das rotas públicas e do painel.
// (Parte do antigo server.js, dividido em 21/12/2026. O código foi só mudado
// de lugar, sem alteração.)

const { rateLimit } = require('express-rate-limit');
const { app } = require('./app');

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

module.exports = {
  checkoutLimiter,
  freteLimiter,
  formularioLimiter,
  webhookLimiter,
  adminLimiter,
  adminAutenticadoLimiter,
};
