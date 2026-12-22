// Abre TODAS as páginas (GET) do sistema — painel, vendedor, tráfego e
// públicas — com login, e acusa qualquer uma que dê erro 500. Rede de
// segurança da divisão do server.js em vários arquivos: se algum nome ou
// função se perder no caminho, a página quebra aqui, não com o cliente.
// Só roda com banco de teste (TESTE_DATABASE_URL); no GitHub é obrigatório.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

const URL1 = process.env.TESTE_DATABASE_URL;
const pular = !URL1 ? 'sem banco de teste (TESTE_DATABASE_URL)' : false;
if (pular && process.env.CI) throw new Error('no GitHub este teste precisa do banco de teste');
if (!pular && /railway|rlwy/i.test(URL1)) throw new Error('banco de teste parece ser do Railway — recusado');

let s, pool, initDb, servidor, base;
const sessoes = { admin: {}, vendedor: {}, trafego: {}, publico: {} };

before(async () => {
  if (pular) return;
  process.env.DATABASE_URL = URL1;
  process.env.ADMIN_PASSWORD = 'senha-admin-teste';
  process.env.VENDEDOR_PASSWORD = 'senha-vendedor-teste';
  process.env.TRAFEGO_PASSWORD = 'senha-trafego-teste';
  ({ pool, initDb } = require('../db'));
  s = require('../server');
  await initDb();
  await pool.query('DELETE FROM admin_2fa'); // outro teste pode ter ligado o segundo fator
  // Um pouco de cada coisa, pras páginas terem o que listar.
  await pool.query(`INSERT INTO orders (preference_id, status, customer_name, customer_email, customer_phone, cep, address, city, state, items, shipping_cost, total)
                    VALUES ('pag-1', 'approved', 'Carla Teste', 'carla@teste.com', '16977776666', '14800000', 'Rua A', 'Araraquara', 'SP',
                            '[{"id":"drip-coffee-caixa-10","title":"Drip","quantity":1,"unit_price":28.99}]', 0, 28.99),
                           ('pag-2', 'pending', 'Davi Teste', 'davi@teste.com', '16966665555', '01310100', 'Av B', 'São Paulo', 'SP',
                            '[{"id":"cafe-tradicional-500-moido","title":"Trad","quantity":2,"unit_price":40}]', 20, 100)
                    ON CONFLICT DO NOTHING`);
  await pool.query(`INSERT INTO leads (name, email, phone) VALUES ('Eva Teste', 'eva@teste.com', '16955554444') ON CONFLICT DO NOTHING`);
  await pool.query(`INSERT INTO whatsapp_mensagens (phone, role, content) VALUES ('5516977776666', 'user', 'Oi, quero café'), ('5516977776666', 'assistant', 'Oi! Aqui é do Café Só Grãos, do Alberto 😊')`);
  await pool.query(`INSERT INTO whatsapp_escalacoes (telefone_cliente, motivo) VALUES ('5516977776666', 'teste de página')`).catch(() => {});
  servidor = s.app.listen(0);
  base = `http://127.0.0.1:${servidor.address().port}`;
});
after(async () => {
  if (pular) return;
  servidor.close();
  await pool.end();
});

async function req(quem, metodo, caminho, corpo) {
  const jar = sessoes[quem];
  const res = await fetch(base + caminho, {
    method: metodo, redirect: 'manual',
    headers: { cookie: Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; '), ...(corpo ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) },
    body: corpo ? new URLSearchParams(corpo).toString() : undefined
  });
  for (const c of res.headers.getSetCookie()) {
    const [par] = c.split(';');
    const i = par.indexOf('=');
    if (/Max-Age=0/.test(c)) delete jar[par.slice(0, i)]; else jar[par.slice(0, i)] = par.slice(i + 1);
  }
  return { status: res.status, loc: res.headers.get('location'), texto: await res.text() };
}

// Valor de exemplo pra cada parâmetro de rota (":id", ":phone"...).
function preencher(caminho) {
  return caminho.replace(/:(\w+)/g, (_, nome) => (/phone|telefone/i.test(nome) ? '5516977776666' : /fluxo/.test(nome) ? 'recompra' : '1'));
}

function rotasGet() {
  // Express 4 guardava as rotas em app._router; o Express 5 em app.router.
  return (s.app._router || s.app.router).stack
    .filter((l) => l.route && l.route.methods.get && typeof l.route.path === 'string')
    .map((l) => l.route.path);
}

test('todas as páginas abrem sem erro (com login certo pra cada área)', { skip: pular, timeout: 120000 }, async () => {
  let r = await req('admin', 'POST', '/admin/login', { senha: 'senha-admin-teste', proximo: '/admin' });
  assert.equal(r.status, 302, 'login admin');
  r = await req('vendedor', 'POST', '/vendedor/login', { senha: 'senha-vendedor-teste' });
  assert.equal(r.status, 302, 'login vendedor');
  r = await req('trafego', 'POST', '/trafego/login', { senha: 'senha-trafego-teste' });
  assert.equal(r.status, 302, 'login trafego');

  const rotas = rotasGet();
  assert.ok(rotas.length >= 40, `só achou ${rotas.length} páginas`);
  const pularRotas = new Set(['/admin/logout', '/vendedor/logout', '/trafego/logout', '/oauth/melhorenvio/connect', '/oauth/melhorenvio/callback']);
  const erros = [];
  for (const rota of rotas) {
    if (pularRotas.has(rota)) continue;
    const quem = rota.startsWith('/admin') ? 'admin' : rota.startsWith('/vendedor') ? 'vendedor' : rota.startsWith('/trafego') ? 'trafego' : 'publico';
    const caminho = preencher(rota);
    const res = await req(quem, 'GET', caminho);
    if (res.status >= 500) erros.push(`${caminho} → ${res.status}`);
    // Página de área logada não pode mandar de volta pro login (sessão se perdeu)
    if (quem !== 'publico' && res.status === 302 && /\/login/.test(res.loc || '') && !/login/.test(rota)) erros.push(`${caminho} → pediu login de novo`);
  }
  assert.deepEqual(erros, [], `páginas com problema:\n${erros.join('\n')}`);
});

test('sem login, as áreas restritas mandam pro login', { skip: pular }, async () => {
  for (const caminho of ['/admin', '/admin/pedidos', '/admin/whatsapp', '/vendedor/novo-pedido', '/trafego']) {
    const r = await req('publico', 'GET', caminho);
    assert.equal(r.status, 302, caminho);
    assert.match(r.loc, /\/login/, caminho);
  }
});

test('pedido sem corpo nas rotas do site dá erro de dado, não erro interno', { skip: pular }, async () => {
  const navegador = { 'user-agent': 'Mozilla/5.0 (Macintosh) Chrome/131 Safari/537.36', 'accept-language': 'pt-BR', origin: 'https://www.cafesograos.com.br' };
  for (const caminho of ['/api/calcular-frete', '/api/create-preference']) {
    const r = await fetch(base + caminho, { method: 'POST', headers: navegador });
    assert.ok(r.status >= 400 && r.status < 500, `${caminho} respondeu ${r.status}`);
  }
});
