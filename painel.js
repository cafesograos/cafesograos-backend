// Telas do painel (admin, vendedor, tráfego): início, pedidos, frete/etiquetas, avaliações, contatos, cupons.
// (Parte do antigo server.js, dividido em 21/12/2026. O código foi só mudado
// de lugar, sem alteração.)

const Sentry = require('@sentry/node');
const crypto = require('crypto');
const express = require('express');
const { PRODUCTS } = require('./products');
const { calcularFrete, comprarEtiquetas, gerarEtiquetas, imprimirEtiquetas, inserirNoCarrinho, limparCep, rastrearEtiquetas } = require('./shipping');
const { criarLinkPagamento } = require('./infinitepay');
const { enviarEmailRastreio } = require('./email');
const { pool } = require('./db');
const { app } = require('./app');
const { BACKEND_URL, SITE_URL, cnpjValido, documentoNormalizado, documentoValido, escapeHtml, freteGratisParaCep, reais, subtotalComDescontoAplicado, telefoneParaE164 } = require('./regras');
const { FRETE_ERRO_MSG, RETIRADA_MARCADOR, STATUS_LABEL, adminLayout, asyncHandler } = require('./html');
const { avisarEnvioWhatsApp } = require('./whatsapp-envio');
const { logAdminAcao } = require('./pedidos');
const { requireAdmin } = require('./login-admin');
const { requireTrafego, requireVendedor, trafegoLayout } = require('./login-equipe');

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
// sempre 5% fixo (decisão do dono) -- só a comissão % e o limite por pessoa
// variam por cupom. Também serve pra cupom promocional sem influenciador de
// verdade (ex.: TEREREBRASIL, comissão 0%, limite 3) -- ver validação em
// /api/create-preference (rotas-site.js). Só o admin mexe aqui
// (dinheiro/comissão), diferente de pedidos/leads que o João também vê.
const CUPOM_ERRO_MSG = {
  codigo_invalido: 'Código inválido — use só letras e números, de 3 a 20 caracteres.',
  codigo_duplicado: 'Já existe um cupom com esse código.',
  nome_vazio: 'Informe o nome do influenciador.',
  comissao_invalida: 'Comissão inválida — informe um número entre 0 e 50 (0 pra cupom promocional sem comissão).',
  limite_invalido: 'Limite por pessoa inválido — informe um número inteiro de 1 a 999.'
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
      <td>${escapeHtml(c.limite_por_pessoa)}</td>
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
    <p class="pedido-detalhe" style="margin-bottom:14px;">Cada cupom dá 5% de desconto pro cliente. Por padrão, só pode ser usado 1 vez pra mesma pessoa (CPF, nome, e-mail ou endereço); dá pra configurar um limite maior por cupom (ex.: cupom promocional). Use pra saber quanto cada influenciador vendeu e quanto pagar de comissão.</p>
    ${erroMsg ? `<p class="aviso-frete aviso-frete-erro">${escapeHtml(erroMsg)}</p>` : ''}

    <section>
      <h2>Novo cupom</h2>
      <form method="POST" action="/admin/cupons" style="display:flex;flex-wrap:wrap;gap:10px;align-items:flex-end;">
        <div>
          <label style="display:block;font-size:12px;color:#8a6f5c;margin-bottom:4px;">Código</label>
          <input type="text" name="code" placeholder="MARIA10" maxlength="20" required style="text-transform:uppercase;">
        </div>
        <div>
          <label style="display:block;font-size:12px;color:#8a6f5c;margin-bottom:4px;">Influenciador / nome do cupom</label>
          <input type="text" name="influencer_name" placeholder="Nome" maxlength="100" required>
        </div>
        <div>
          <label style="display:block;font-size:12px;color:#8a6f5c;margin-bottom:4px;">Comissão (%)</label>
          <input type="text" name="commission_percent" placeholder="10 (ou 0 pra cupom promocional)" inputmode="decimal" style="width:110px;" required>
        </div>
        <div>
          <label style="display:block;font-size:12px;color:#8a6f5c;margin-bottom:4px;">Limite por pessoa</label>
          <input type="text" name="limite_por_pessoa" placeholder="1" inputmode="numeric" style="width:70px;">
        </div>
        <button type="submit" class="btn-mini btn-mini-primary">Criar cupom</button>
      </form>
    </section>

    <section>
      <h2>Cupons criados</h2>
      ${rows.length ? `
      <table class="mini">
        <thead><tr><th>Código</th><th>Influenciador</th><th>Pedidos aprovados</th><th>Vendido (sem frete)</th><th>Comissão</th><th>Limite/pessoa</th><th>A pagar</th><th>Ativo</th></tr></thead>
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
  // Campo opcional — vazio vira 1 (comportamento de sempre: 1 uso por
  // pessoa). Cupom promocional (ex.: TEREREBRASIL) preenche um número maior.
  const limitePorPessoaTexto = String(req.body?.limite_por_pessoa || '').trim();
  const limitePorPessoa = limitePorPessoaTexto === '' ? 1 : Number(limitePorPessoaTexto);

  if (!/^[A-Z0-9]{3,20}$/.test(code)) {
    return res.redirect('/admin/cupons?erro=codigo_invalido');
  }
  if (!influencerName) {
    return res.redirect('/admin/cupons?erro=nome_vazio');
  }
  // Comissão pode ser 0 (cupom promocional, sem influenciador de verdade
  // sendo pago) — antes era obrigatória (> 0) porque só existia cupom de
  // influenciador de verdade.
  if (!Number.isFinite(commissionPercent) || commissionPercent < 0 || commissionPercent > 50) {
    return res.redirect('/admin/cupons?erro=comissao_invalida');
  }
  if (!Number.isInteger(limitePorPessoa) || limitePorPessoa < 1 || limitePorPessoa > 999) {
    return res.redirect('/admin/cupons?erro=limite_invalido');
  }

  try {
    await pool.query(
      `INSERT INTO influencer_coupons (code, influencer_name, commission_percent, limite_por_pessoa) VALUES ($1, $2, $3, $4)`,
      [code, influencerName, commissionPercent, limitePorPessoa]
    );
  } catch (err) {
    if (err.code === '23505') {
      return res.redirect('/admin/cupons?erro=codigo_duplicado');
    }
    throw err;
  }

  logAdminAcao(req, 'cupom_criado', `código ${code} (${influencerName}, ${commissionPercent}%, limite ${limitePorPessoa}/pessoa)`);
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

module.exports = {
  VENDEDOR_NAV,
  vendedorLayout,
  novoPedidoForm,
  renderizarPainel,
  renderizarPedidos,
  voltarParaPedido,
  handlerRastreio,
  itensParaDeclaracao,
  valorSeguroDoPedido,
  handlerFreteRecotar,
  handlerFreteTrocar,
  handlerFreteCarrinho,
  handlerFretePagar,
  handlerFreteEtiqueta,
  handlerEntrada,
  handlerResolverBrindeDuplicado,
  handlerRetiradaConfirmada,
  REVIEW_STATUS_LABEL,
  renderizarAvaliacoes,
  handlerAvaliacaoAcao,
  renderizarLeads,
  handlerLeadContato,
  CUPOM_ERRO_MSG,
};
