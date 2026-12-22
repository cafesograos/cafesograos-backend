// Login do painel admin, segundo fator (2FA) e página Segurança.
// (Parte do antigo server.js, dividido em 21/12/2026. O código foi só mudado
// de lugar, sem alteração.)

const admin2fa = require('./admin-2fa');
const crypto = require('crypto');
const express = require('express');
const { pool } = require('./db');
const { app } = require('./app');
const { escapeHtml } = require('./regras');
const { adminLayout, asyncHandler, destinoSeguro, getCookie } = require('./html');
const { adminLimiter } = require('./limites');

const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;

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

module.exports = {
  ADMIN_PASSWORD,
  senhaCorreta,
  SESSION_COOKIE,
  SESSION_DURATION_MS,
  assinarSessao,
  lerSessao,
  sessaoValida,
  PRE_COOKIE,
  PRE_DURACAO_MS,
  estado2faCache,
  lerEstado2fa,
  segundoFatorExigido,
  falhasCodigo2fa,
  codigo2faBloqueado,
  conferirCodigo2fa,
  cookieSessaoAdmin,
  requireAdmin,
  loginPage,
  limparPreCookie,
  MSGS_SEGURANCA,
  campoCodigo,
  paginaCodigosRecuperacao,
};
