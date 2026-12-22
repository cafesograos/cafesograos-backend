// Precisa ser o primeiro require de server.js — o Sentry só enxerga erros
// de módulos carregados depois dele.
require('dotenv').config();
const Sentry = require('@sentry/node');

// O que vai junto com um erro pro Sentry. Desde a versão 11, deixar isso sem
// configurar manda MAIS coisa por padrão: cookies (inclusive o login do
// painel), o conteúdo de formulários (CPF, senha, código do segundo fator),
// as conversas da IA e as consultas ao banco. Isso aqui mantém o mesmo que a
// versão 10 mandava — sem nada disso (LGPD). Conferido em
// tests/sentry.test.js. Não apagar nem afrouxar sem pensar no que vaza.
const SEM_DADOS_PESSOAIS = ['forwarded', '-ip', 'remote-', 'via', '-user'];
const opcoesSentry = {
  dsn: process.env.SENTRY_DSN,
  dataCollection: {
    userInfo: false,
    cookies: false,
    httpHeaders: {
      request: { deny: SEM_DADOS_PESSOAIS },
      response: { deny: SEM_DADOS_PESSOAIS }
    },
    httpBodies: [],
    urlQueryParams: { deny: SEM_DADOS_PESSOAIS },
    genAI: { inputs: false, outputs: false },
    databaseQueryData: false,
    queues: false,
    graphQL: { document: false, variables: false }
  }
};

// SENTRY_SEM_INIT: só o teste usa, pra ligar o Sentry ele mesmo com as
// mesmas opções e ver o que seria enviado.
if (!process.env.SENTRY_SEM_INIT) Sentry.init(opcoesSentry);

module.exports = { opcoesSentry };
