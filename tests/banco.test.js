// Testes com banco Postgres de verdade (descartável). Só rodam quando
// existem TESTE_DATABASE_URL e TESTE_DATABASE_URL_2 — no GitHub (ver
// .github/workflows/testes.yml) os dois bancos são criados vazios a cada
// execução. NUNCA apontar para o banco de produção.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const path = require('node:path');

const URL1 = process.env.TESTE_DATABASE_URL;
const URL2 = process.env.TESTE_DATABASE_URL_2;
const pular = !URL1 || !URL2 ? 'sem banco de teste (TESTE_DATABASE_URL)' : false;
if (!pular && /railway|rlwy/i.test(URL1 + URL2)) throw new Error('banco de teste parece ser do Railway — recusado');
// No GitHub os testes de banco são obrigatórios: se o banco não vier, falha
// em vez de pular calado.
if (pular && process.env.CI) throw new Error('no GitHub os testes de banco precisam rodar, mas TESTE_DATABASE_URL não veio');

let s, pool, initDb, servidor, base;
const jar = {};

before(async () => {
  if (pular) return;
  process.env.DATABASE_URL = URL1;
  process.env.ADMIN_PASSWORD = 'senha-de-teste';
  ({ pool, initDb } = require('../db'));
  s = require('../server');
  servidor = s.app.listen(0);
  base = `http://127.0.0.1:${servidor.address().port}`;
});
after(async () => {
  if (pular) return;
  servidor.close();
  await pool.end();
});

test('criar as tabelas funciona num banco vazio e pode rodar de novo', { skip: pular }, async () => {
  await initDb();
  await initDb(); // toda publicação roda de novo: não pode quebrar
  const { rows } = await pool.query(`SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public'`);
  assert.ok(rows[0].n >= 15, `só ${rows[0].n} tabelas`);
});

test('backup completo restaura idêntico num banco novo', { skip: pular }, async () => {
  const { gerarBackupJson } = require('../backup');
  const { restaurar } = require('../restaurar-backup');
  const { Pool } = require('pg');
  await pool.query(`INSERT INTO orders (preference_id, status, customer_name, customer_phone, items, shipping_cost, total)
                    VALUES ('teste-1', 'approved', 'Ana Teste', '16999990000', '[{"id":"drip-coffee-caixa-10","quantity":2}]', 12.5, 70.48)`);
  await pool.query(`INSERT INTO leads (name, email, phone) VALUES ('Bruno', 'bruno@teste.com', '16988887777')`);
  await pool.query(`INSERT INTO whatsapp_mensagens (phone, role, content) VALUES ('5516999990000', 'user', 'Oi, quero café ☕ "moído"')`);

  // Igual ao backup de verdade: vira JSON (datas viram texto) e volta.
  const backup = JSON.parse(JSON.stringify(await gerarBackupJson(pool)));
  assert.ok(!('admin_2fa' in backup.tabelas), 'credencial do segundo fator não pode ir no backup');

  // Banco 2: cria as tabelas num processo separado (initDb usa DATABASE_URL).
  execFileSync(process.execPath, ['-e', "require('./db').initDb().then(()=>process.exit(0)).catch((e)=>{console.error(e);process.exit(1)})"], {
    cwd: path.join(__dirname, '..'), env: { ...process.env, DATABASE_URL: URL2 }, stdio: 'inherit'
  });
  const destino = new Pool({ connectionString: URL2 });
  try {
    await restaurar(destino, backup, { log: () => {} });
    for (const [tabela, linhas] of Object.entries(backup.tabelas)) {
      const { rows } = await destino.query(`SELECT * FROM "${tabela}"`);
      assert.deepEqual(JSON.parse(JSON.stringify(rows)).sort(ordenar), [...linhas].sort(ordenar), `tabela ${tabela} diferente`);
    }
    // próximo pedido continua a numeração
    const { rows: novo } = await destino.query(`INSERT INTO orders (preference_id) VALUES ('teste-2') RETURNING id`);
    const { rows: max } = await pool.query('SELECT max(id) AS m FROM orders');
    assert.equal(novo[0].id, Number(max[0].m) + 1);
    // restaurar por cima de dados é recusado
    await assert.rejects(restaurar(destino, backup, { log: () => {} }), /já tem dados/);
  } finally {
    await destino.end();
  }
});
const ordenar = (a, b) => JSON.stringify(a) < JSON.stringify(b) ? -1 : 1;

// ---- login do painel com segundo fator, com o banco de verdade ----
function guardar(res) {
  for (const c of res.headers.getSetCookie()) {
    const [par] = c.split(';');
    const i = par.indexOf('=');
    if (/Max-Age=0/.test(c)) delete jar[par.slice(0, i)]; else jar[par.slice(0, i)] = par.slice(i + 1);
  }
}
async function req(metodo, caminho, corpo) {
  const res = await fetch(base + caminho, {
    method: metodo, redirect: 'manual',
    headers: { cookie: Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; '), ...(corpo ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) },
    body: corpo ? new URLSearchParams(corpo).toString() : undefined
  });
  guardar(res);
  return { status: res.status, loc: res.headers.get('location'), texto: await res.text() };
}
async function codigoAgora() {
  const t = require('../admin-2fa');
  const { rows } = await pool.query('SELECT segredo, ultimo_passo FROM admin_2fa WHERE id = 1');
  // espera o próximo passo se o atual já foi usado
  while (rows[0].ultimo_passo != null && Number(rows[0].ultimo_passo) >= t.passoAtual()) await new Promise((r) => setTimeout(r, 1000));
  return t.codigoDoPasso(rows[0].segredo, t.passoAtual());
}

test('painel: sem login não entra; senha errada não entra', { skip: pular }, async () => {
  let r = await req('GET', '/admin/pedidos');
  assert.equal(r.status, 302);
  assert.match(r.loc, /^\/admin\/login/);
  r = await req('POST', '/admin/login', { senha: 'errada', proximo: '/admin' });
  assert.equal(r.status, 401);
});

test('painel: ligar o segundo fator e entrar com senha + código', { skip: pular, timeout: 120000 }, async () => {
  let r = await req('POST', '/admin/login', { senha: 'senha-de-teste', proximo: '/admin' });
  assert.equal(r.status, 302);
  r = await req('POST', '/admin/seguranca/iniciar');
  assert.equal(r.loc, '/admin/seguranca');
  r = await req('POST', '/admin/seguranca/confirmar', { codigo: '000000' });
  assert.equal(r.loc, '/admin/seguranca?msg=codigo');
  r = await req('POST', '/admin/seguranca/confirmar', { codigo: await codigoAgora() });
  const recuperacao = ((r.texto.match(/<pre[^>]*>([\s\S]*?)<\/pre>/) || [])[1] || '').split('\n').filter((c) => /^[a-z2-7]{4}-[a-z2-7]{4}$/.test(c));
  assert.equal(recuperacao.length, 8);
  const { rows } = await pool.query('SELECT ativo FROM admin_2fa');
  assert.equal(rows[0].ativo, true);

  // novo login: senha sozinha não basta
  delete jar.admin_sessao;
  r = await req('POST', '/admin/login', { senha: 'senha-de-teste', proximo: '/admin/pedidos' });
  assert.equal(r.status, 200);
  assert.match(r.texto, /Código de acesso/);
  assert.equal(jar.admin_sessao, undefined);
  r = await req('POST', '/admin/login/codigo', { codigo: '123456' });
  assert.equal(r.status, 401);
  r = await req('POST', '/admin/login/codigo', { codigo: await codigoAgora() });
  assert.equal(r.status, 302);
  assert.equal(r.loc, '/admin/pedidos');
  r = await req('GET', '/admin/seguranca');
  assert.equal(r.status, 200);

  // código de recuperação entra uma vez só
  delete jar.admin_sessao;
  await req('POST', '/admin/login', { senha: 'senha-de-teste', proximo: '/admin' });
  r = await req('POST', '/admin/login/codigo', { codigo: recuperacao[0] });
  assert.equal(r.status, 302);
  delete jar.admin_sessao;
  await req('POST', '/admin/login', { senha: 'senha-de-teste', proximo: '/admin' });
  r = await req('POST', '/admin/login/codigo', { codigo: recuperacao[0] });
  assert.equal(r.status, 401);
});

test('conversa sem o 9 é reunida com o pedido do site', { skip: pular }, async () => {
  await pool.query(`INSERT INTO whatsapp_mensagens (phone, role, content) VALUES ('553488887777', 'user', 'cadê meu pedido?'), ('551633334444', 'user', 'fixo')`);
  await pool.query(`INSERT INTO whatsapp_reclamacoes_resolvidas (telefone, resolvido_em) VALUES ('553488887777', now()), ('5534988887777', now())`);
  await pool.query(`INSERT INTO orders (status, customer_name, customer_phone, items, total, shipping_cost) VALUES ('pending', 'Teste Nove', '34988887777', '[]', 10, 0)`);
  await initDb();
  await initDb();
  const { rows } = await pool.query(`SELECT phone FROM whatsapp_mensagens WHERE phone LIKE '%8887777' OR phone LIKE '%33334444' ORDER BY phone`);
  assert.deepEqual(rows.map((r) => r.phone), ['551633334444', '5534988887777']);
  const { consultarPedidoPorTelefone } = require('../atendimento');
  const { comNonoDigito } = require('../telefone');
  assert.equal((await consultarPedidoPorTelefone(comNonoDigito('553488887777'))).encontrado, true);
});

test('conversa parada: depois de 24h só vai para quem autorizou no site', { skip: pular }, async () => {
  const { motivoParaNaoRetomarConversa } = require('../automacoes');
  const escreveu = (fone, horas) => pool.query(
    `INSERT INTO whatsapp_mensagens (phone, role, content, created_at) VALUES ($1, 'user', 'quanto custa o tradicional?', now() - $2 * interval '1 hour')`,
    [fone, horas]
  );
  await escreveu('5511900000001', 13);
  await escreveu('5511900000002', 25);
  await escreveu('5511900000003', 25);
  await pool.query(`INSERT INTO leads (name, phone, cadastro_popup, created_at) VALUES ('Teste', '(11) 90000-0003', true, now())`);
  assert.equal(await motivoParaNaoRetomarConversa('5511900000001'), null);
  assert.match(await motivoParaNaoRetomarConversa('5511900000002'), /24h/);
  assert.equal(await motivoParaNaoRetomarConversa('5511900000003'), null);
});
