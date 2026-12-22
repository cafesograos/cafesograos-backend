// Confere o que vai pro Sentry quando uma rota dá erro: o erro tem que
// chegar, mas SEM cookie (login do painel), SEM o conteúdo do formulário
// (CPF, senha, código) e sem cabeçalho de cookie. Usa as mesmas opções do
// instrument.js e não manda nada pra internet: o pacote é segurado no ponto
// exato em que sairia (o "transporte"), já no formato que seria enviado.
process.env.SENTRY_SEM_INIT = '1';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const Sentry = require('@sentry/node');
const { opcoesSentry } = require('../instrument');

const eventos = []; // texto de cada pacote de erro que sairia pro Sentry
Sentry.init({
  ...opcoesSentry,
  dsn: 'https://chavefalsa@o0.ingest.sentry.io/0',
  transport: (opcoes) => Sentry.createTransport(opcoes, async (pedido) => {
    const corpo = typeof pedido.body === 'string' ? pedido.body : Buffer.from(pedido.body).toString('utf8');
    if (/"type":"event"/.test(corpo)) eventos.push(corpo);
    return { statusCode: 200 };
  })
});
const express = require('express'); // depois do init, como no server.js

test('erro de rota chega ao Sentry sem cookie, sem formulário e sem CPF', async () => {
  const app = express();
  app.use(express.json());
  app.use(express.urlencoded({ extended: false }));
  app.post('/explode', () => { throw new Error('erro de teste'); });
  app.use((err, req, res, next) => { res.status(500).send('erro'); });
  const servidor = app.listen(0);
  const base = `http://127.0.0.1:${servidor.address().port}`;
  try {
    const r = await fetch(`${base}/explode?pagina=1`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: 'admin_sessao=SEGREDO-DO-COOKIE' },
      body: 'senha=SENHA-SECRETA&cpf=12345678909&codigo=123456'
    });
    assert.equal(r.status, 500);
    await Sentry.flush(2000);
    assert.equal(eventos.length, 1, 'o erro precisa chegar ao Sentry (uma vez só)');
    const texto = eventos[0];
    assert.match(texto, /erro de teste/);
    for (const segredo of ['SEGREDO-DO-COOKIE', 'SENHA-SECRETA', '12345678909', 'admin_sessao']) {
      assert.ok(!texto.includes(segredo), `vazou pro Sentry: ${segredo}`);
    }
  } finally {
    servidor.close();
  }
});
