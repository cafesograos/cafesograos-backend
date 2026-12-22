// Cria o servidor web (express) e as proteções gerais: CORS, tamanho do corpo, cabeçalhos de segurança.
// (Parte do antigo server.js, dividido em 21/12/2026. O código foi só mudado
// de lugar, sem alteração.)

const cors = require('cors');
const express = require('express');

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

module.exports = {
  app,
  ORIGENS_PERMITIDAS,
  CSP,
};
