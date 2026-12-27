// Telas de WhatsApp do painel: mensagens, testar IA, enviados, conversas, reclamações, dossiê.
// (Parte do antigo server.js, dividido em 21/12/2026. O código foi só mudado
// de lugar, sem alteração.)

const express = require('express');
const { PRODUCTS } = require('./products');
const { executarEmFilaPorTelefone, getStatusConexao: getStatusWhatsApp } = require('./whatsapp-oficial');
const { limparDelimitador, responderMensagem, salvarRespostaAssistente } = require('./whatsapp-ia');
const { pool } = require('./db');
const { app } = require('./app');
const { blackFridayInfoParaPrompt, enviarImagemPromocionalViaAtendimento, escapeHtml, reais, telefoneParaE164 } = require('./regras');
const { chaveConversa, ehBsuid } = require('./telefone');
const { rotuloCliente } = require('./whatsapp-identidade');
const { adminLayout, asyncHandler, renderizarBolhasMensagem } = require('./html');
const { TELEFONE_TESTE_IA, WHATSAPP_TEMPLATES, automacoesWhatsAppPausadas, buscarMensagemConfig, escalarAtendimento, fluxoPausado, notificarTrocaDevolucao, upsertMensagemConfig } = require('./whatsapp-envio');
const { logAdminAcao } = require('./pedidos');
const { requireAdmin } = require('./login-admin');
const { requireVendedor } = require('./login-equipe');
const { buscarClienteConhecido, calcularFretePreviewViaAtendimento, consultarPedidoPorTelefone, criarPedidoViaAtendimento, marcarInteresseSemFechamento } = require('./atendimento');
const { vendedorLayout } = require('./painel');

// Painel do WhatsApp — API oficial da Meta (ver whatsapp-oficial.js), sem QR
// code: a conexão é só variável de ambiente (WHATSAPP_TOKEN/WHATSAPP_WABA_ID).
app.get('/admin/whatsapp', requireAdmin, asyncHandler(async (req, res) => {
  const status = getStatusWhatsApp();
  const [
    msgBoasVindas, msgConfirmacao, msgFeedback, msgRecompra, msgReengajamento, destaqueReengajamento,
    reengajamentoPausado, retomarConversaPausado, recompraPausado, relatorioPausado, relatorioTelefone, relatorioNome
  ] = await Promise.all([
    buscarMensagemConfig('boas_vindas'),
    buscarMensagemConfig('confirmacao_compra'),
    buscarMensagemConfig('feedback_pedido'),
    buscarMensagemConfig('lembrete_recompra'),
    buscarMensagemConfig('reengajamento'),
    buscarMensagemConfig('destaque_reengajamento'),
    fluxoPausado('reengajamento_pausado'),
    fluxoPausado('retomar_conversa_pausado'),
    fluxoPausado('recompra_pausado'),
    fluxoPausado('relatorio_semanal_pausado'),
    buscarMensagemConfig('relatorio_semanal_telefone'),
    buscarMensagemConfig('relatorio_semanal_nome')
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
    ${relatorioTelefone ? cardFluxoPausavel(
      'Relatório semanal da equipe',
      `Toda segunda às 9h, pergunta para ${escapeHtml(relatorioNome)} (final ${escapeHtml(relatorioTelefone.slice(-4))}) como foi a semana no WhatsApp dos anúncios. A resposta chega no seu WhatsApp.`,
      'relatorio-semanal',
      relatorioPausado
    ) : ''}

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
  'recompra': { chave: 'recompra_pausado', nomeAcao: 'recompra_toggle' },
  'relatorio-semanal': { chave: 'relatorio_semanal_pausado', nomeAcao: 'relatorio_semanal_toggle' }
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
        // Simulado: o número de teste não existe, o envio real sempre falharia.
        enviarLaudo: async () => {},
        escalarAtendimento: async (_telefoneCliente, motivo) => {
          motivoEscalado = motivo || 'não especificado';
        },
        notificarTrocaDevolucao: async (_telefoneCliente, motivo) => {
          motivoTrocaDevolucao = motivo || 'não especificado';
        },
        marcarInteresseSemFechamento: async (_telefone, produtoInteresse, voltarEm) => {
          produtoInteresseMarcado = (produtoInteresse || 'não especificado') + (voltarEm ? `, só a partir de ${voltarEm}` : '');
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
  [WHATSAPP_TEMPLATES.boas_vindas_pergunta]: 'Boas-vindas (com pergunta)',
  [WHATSAPP_TEMPLATES.pagamento_numero]: 'Lembrete de pagamento',
  [WHATSAPP_TEMPLATES.pagamento_numero_2]: 'Lembrete de pagamento (2º)',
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
          <div class="pedido-cliente">${escapeHtml(r.lead_nome || rotuloCliente(r.phone))}</div>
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
// Sem telefone não existe link do WhatsApp: a resposta só sai por aqui.
const linkWhatsApp = (phone) => ehBsuid(phone)
  ? `${escapeHtml(rotuloCliente(phone))} · só dá para responder pelo número da loja`
  : `<a href="https://wa.me/${escapeHtml(phone)}" target="_blank" rel="noopener noreferrer">${escapeHtml(phone)} ↗</a>`;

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
  const phone = chaveConversa(req.params.phone);
  if (!phone) return res.status(400).send('Telefone inválido.');
  const mensagens = await carregarConversaComMidias(phone, '/vendedor');
  const body = `
    <h1>Conversa ${escapeHtml(rotuloCliente(phone))}</h1>
    <p class="pedido-detalhe" style="margin-bottom:14px;">${linkWhatsApp(phone)} · ${mensagens.length} mensage${mensagens.length === 1 ? 'm' : 'ns'}</p>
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
    const tel = chaveConversa(r.telefone_cliente);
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
        <div style="font-weight:600;">${nome ? `${escapeHtml(nome)} · ` : ''}${escapeHtml(rotuloCliente(g.tel))}</div>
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
  const phone = chaveConversa(req.params.phone);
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
  const phone = chaveConversa(req.params.phone);
  if (!phone) return res.status(400).send('Telefone inválido.');
  await pool.query('DELETE FROM whatsapp_reclamacoes_resolvidas WHERE telefone = $1', [phone]);
  logAdminAcao(req, 'reclamacao_reaberta', phone);
  res.redirect('/admin/whatsapp/reclamacoes');
}));

app.get('/admin/whatsapp/dossie/:phone', requireAdmin, asyncHandler(async (req, res) => {
  if (!pool) return res.status(500).send('Banco de dados não configurado.');
  const phone = chaveConversa(req.params.phone);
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
    <p>Cliente: ${escapeHtml(leadRows[0]?.name || '(sem nome cadastrado)')} · Telefone: ${escapeHtml(rotuloCliente(phone))}${ehBsuid(phone) ? ` · Código do WhatsApp: ${escapeHtml(phone)}` : ''}<br>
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
  const phone = chaveConversa(req.params.phone);
  if (!phone) return res.status(400).send('Telefone inválido.');

  const [mensagens, { rows: leadRows }] = await Promise.all([
    carregarConversaComMidias(phone, '/admin'),
    pool.query(`SELECT name FROM leads WHERE phone <> '' AND RIGHT(regexp_replace(phone, '\\D', '', 'g'), 11) = RIGHT($1, 11) ORDER BY created_at DESC LIMIT 1`, [phone])
  ]);
  const nomeLead = leadRows[0]?.name;

  const body = `
    <a href="/admin/whatsapp/conversas" style="display:inline-block;margin-bottom:14px;">← Todas as conversas</a>
    <h1>${escapeHtml(nomeLead || rotuloCliente(phone))}</h1>
    <p class="pedido-detalhe" style="margin-bottom:14px;">${linkWhatsApp(phone)} · ${mensagens.length} mensage${mensagens.length === 1 ? 'm' : 'ns'}</p>
    <div style="display:flex;flex-direction:column;gap:10px;max-width:560px;">
      ${mensagens.map(renderizarBolhasMensagem).join('')}
    </div>
  `;
  res.send(adminLayout({ title: 'Conversa WhatsApp', ativo: 'whatsapp', body }));
}));

module.exports = {
  FLUXOS_PAUSAVEIS,
  renderizarTestarIA,
  NOMES_TEMPLATES,
  carregarConversaComMidias,
  enviarMidiaWhatsApp,
};
