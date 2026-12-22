// Peças de tela reaproveitadas: layout do painel, escape de HTML, cookies, status de pedido.
// (Parte do antigo server.js, dividido em 21/12/2026. O código foi só mudado
// de lugar, sem alteração.)

const { dividirEmPartes } = require('./whatsapp-ia');
const { escapeHtml } = require('./regras');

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

function getCookie(req, nome) {
  const header = req.headers.cookie;
  if (!header) return null;
  const par = header.split(';').map((s) => s.trim()).find((s) => s.startsWith(nome + '='));
  return par ? decodeURIComponent(par.slice(nome.length + 1)) : null;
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

module.exports = {
  textoStatusEnvio,
  renderizarBolhasMensagem,
  asyncHandler,
  getCookie,
  destinoSeguro,
  adminLayout,
  STATUS_LABEL,
  RETIRADA_MARCADOR,
  FRETE_ERRO_MSG,
};
