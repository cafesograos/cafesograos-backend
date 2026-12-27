// Envio de mensagens do WhatsApp: templates, consentimento, descadastro (SAIR), janela de 24h, avisos para o dono e o João.
// (Parte do antigo server.js, dividido em 21/12/2026. O código foi só mudado
// de lugar, sem alteração.)

const Sentry = require('@sentry/node');
const { enviarTemplateWhatsApp: enviarTemplateWhatsAppMeta, getStatusConexao: getStatusWhatsApp, templateAprovadoWhatsApp, textoDoTemplateWhatsApp } = require('./whatsapp-oficial');
const { pool } = require('./db');
const { BACKEND_URL, SEM_NOME, TEMPLATES_SEM_NOME, nomeParaMensagem, telefoneParaE164, ultimosDigitosTelefone } = require('./regras');
const { chaveConversa, ehBsuid } = require('./telefone');
const { rotuloCliente } = require('./whatsapp-identidade');
const { RETIRADA_MARCADOR } = require('./html');

async function enviarTemplateWhatsApp(telefone, nomeTemplate, parametros = {}) {
  if (parametros.nome_cliente !== undefined) {
    const nome = nomeParaMensagem(parametros.nome_cliente);
    if (nome === SEM_NOME) {
      const semNome = TEMPLATES_SEM_NOME[nomeTemplate];
      if (!semNome || !(await templateAprovadoWhatsApp(semNome))) {
        throw new Error(`sem nome confiável e o modelo sem nome de "${nomeTemplate}" ainda não está aprovado — mensagem não enviada`);
      }
      nomeTemplate = semNome;
      const { nome_cliente, ...resto } = parametros;
      parametros = resto;
    } else {
      parametros = { ...parametros, nome_cliente: nome };
    }
  }
  const resultado = await enviarTemplateWhatsAppMeta(telefone, nomeTemplate, parametros);
  try {
    let digitos = chaveConversa(telefone);
    if (digitos.length === 10 || digitos.length === 11) digitos = '55' + digitos;
    const internos = [OWNER_WHATSAPP_NUMBER, JOAO_FINANCEIRO_WHATSAPP_NUMBER]
      .map((n) => String(n || '').replace(/\D/g, '').slice(-11)).filter(Boolean);
    if (pool && digitos && !internos.includes(digitos.slice(-11))) {
      const texto = await textoDoTemplateWhatsApp(nomeTemplate, parametros)
        || `(mensagem automática "${nomeTemplate}")`;
      await pool.query(
        'INSERT INTO whatsapp_mensagens (phone, role, content, wamid, template_nome) VALUES ($1, $2, $3, $4, $5)',
        [digitos, 'template', texto, resultado?.messages?.[0]?.id || null, nomeTemplate]
      );
    }
  } catch (err) {
    console.error(`Template ${nomeTemplate} enviado, mas não consegui gravar no histórico:`, err.message);
  }
  return resultado;
}

// 19/12/2026: avisa no WhatsApp que o pedido foi postado, com o código de
// rastreio (antes só ia por e-mail). Uma vez por código: "Reenviar e-mail" com
// o mesmo código não repete o WhatsApp; código corrigido manda de novo. Nunca
// lança erro — quem chama já salvou o rastreio.
async function avisarEnvioWhatsApp(order) {
  try {
    if (!pool || !order?.tracking_code || order.tracking_code === RETIRADA_MARCADOR) return;
    if (order.status !== 'approved' || order.shipping_origem === 'retirada') return;
    if (automacoesWhatsAppPausadas() || getStatusWhatsApp() !== 'conectado') return;
    const telefone = telefoneParaE164(order.customer_phone);
    if (!telefone || await estaDescadastradoWhatsApp(telefone)) return;
    const pode = order.canal_venda === 'site'
      || (await pool.query('SELECT 1 FROM whatsapp_consentimento_pedido WHERE telefone = $1', [telefone.replace(/\D/g, '').slice(-11)])).rows.length > 0
      || await clienteDentroDaJanela24h(telefone);
    if (!pode) {
      console.log(`[WhatsApp] Aviso de envio do pedido #${order.id} não enviado — sem autorização de WhatsApp.`);
      return;
    }
    if (!await templateAprovadoWhatsApp(WHATSAPP_TEMPLATES.pedido_enviado)) {
      console.log(`[WhatsApp] Aviso de envio do pedido #${order.id} não enviado — modelo ainda não aprovado pela Meta.`);
      return;
    }
    // Reserva antes de enviar: dois cliques seguidos não mandam duas vezes.
    const { rowCount } = await pool.query(
      'UPDATE orders SET whatsapp_envio_codigo = $1 WHERE id = $2 AND whatsapp_envio_codigo IS DISTINCT FROM $1',
      [order.tracking_code, order.id]
    );
    if (!rowCount) return;
    try {
      await enviarTemplateWhatsApp(telefone, WHATSAPP_TEMPLATES.pedido_enviado, {
        nome_cliente: order.customer_name || '',
        numero_pedido: order.id,
        transportadora: String(order.shipping_carrier || '').trim() || 'transportadora',
        codigo_rastreio: order.tracking_code
      });
      console.log(`WhatsApp de pedido enviado mandado pro pedido #${order.id}.`);
    } catch (err) {
      await pool.query('UPDATE orders SET whatsapp_envio_codigo = NULL WHERE id = $1 AND whatsapp_envio_codigo = $2', [order.id, order.tracking_code]);
      throw err;
    }
  } catch (err) {
    console.error(`Falha ao avisar o envio no WhatsApp (pedido #${order?.id}):`, err.message);
  }
}

// Textos das mensagens automáticas do WhatsApp, editáveis em /admin/whatsapp
// sem precisar mexer em código — db.js já garante que as duas chaves
// existem com um texto padrão (ON CONFLICT DO NOTHING no boot).
async function buscarMensagemConfig(chave) {
  if (!pool) return '';
  const { rows } = await pool.query('SELECT texto FROM mensagens_config WHERE chave = $1', [chave]);
  return rows[0]?.texto || '';
}

// Upsert genérico de uma chave em mensagens_config — usado por quem só
// precisa gravar um valor (destaque, toggles), diferente da rota de
// mensagens automáticas, que grava as 5 de uma vez numa query só.
async function upsertMensagemConfig(chave, texto) {
  await pool.query(
    `INSERT INTO mensagens_config (chave, texto) VALUES ($1, $2)
     ON CONFLICT (chave) DO UPDATE SET texto = EXCLUDED.texto`,
    [chave, texto]
  );
}

// Trava manual pro dono pausar os 4 fluxos automáticos (boas-vindas,
// feedback, recompra, reengajamento) sem precisar mexer no código — ex:
// enquanto ele ainda está testando/treinando a IA e não quer que clientes
// de verdade recebam nada. Não afeta a IA respondendo quem chama a gente
// primeiro (isso é sempre reativo, nunca essa fila). Pra pausar, só setar
// WHATSAPP_AUTOMACOES_PAUSADAS=true no Railway (sem precisar de deploy).
function automacoesWhatsAppPausadas() {
  return process.env.WHATSAPP_AUTOMACOES_PAUSADAS === 'true';
}

// Trava específica pro reengajamento e pro retomar-conversa (ver comentário
// em cada função) — diferente de automacoesWhatsAppPausadas() acima, que
// pausa todo mundo junto. Guardada no banco (mensagens_config) em vez de só
// no código, pra dar pra pausar nesses dois sem precisar editar código e
// esperar deploy (nem sempre automático, ver nota do dono sobre o Railway).
// Lida como pausado por padrão se a chave não existir ou vier qualquer coisa
// diferente de 'false' — erro de leitura nunca deixa passar sem querer.
async function fluxoPausado(chave) {
  try {
    return (await buscarMensagemConfig(chave)) !== 'false';
  } catch (err) {
    // As duas chamadoras rodam soltas em setInterval, sem .catch — uma falha
    // aqui não pode virar unhandled rejection e derrubar o processo. Erro de
    // leitura trata como pausado (mesmo default de quando a chave não existe).
    console.error(`Erro ao ler flag "${chave}" — tratando como pausado:`, err.message);
    return true;
  }
}

// Confere se o cliente mandou mensagem de verdade nas últimas 24h — é essa
// janela (não o horário da escalação) que decide se ainda dá pra mandar
// texto livre pra ele, pela regra da Meta. Usada antes de repassar a
// resposta do dono numa escalação pendente (ver responderClientePendente):
// se o dono demorar mais de 24h pra responder, a escalação continua
// "pendente" no banco, mas mandar texto livre nesse momento já seria fora da
// janela — exatamente o padrão de mensagem fora de hora que ajudou a derrubar
// a conta em 23/11/2026.
async function clienteDentroDaJanela24h(telefone) {
  if (!pool) return false;
  const { rows } = await pool.query(
    `SELECT 1 FROM whatsapp_mensagens
     WHERE (RIGHT(phone, 11) = $1 OR phone = $1) AND role = 'user' AND created_at >= now() - interval '24 hours'
     LIMIT 1`,
    // Últimos 11 dígitos: há quem chame com "+55..." e o histórico guarda "55...".
    [ultimosDigitosTelefone(telefone)]
  );
  return rows.length > 0;
}

// Quem respondeu "SAIR" uma vez (ver interceptação no handler de mensagem
// recebida, logo abaixo) nunca mais pode receber template de categoria
// Marketing (boas_vindas_cadastro_v2, lembrete_recompra_cafe_v2,
// reengajamento_interesse_v2, followup_interesse_cliente_v2) -- exigência da
// própria Meta, e provável causa de pelo menos um dos banimentos anteriores
// dessa conta. NÃO se aplica a template de categoria Utilidade
// (confirmacao_pedido_v2, feedback_pedido_cafe_v2, cobranca_pagamento_pendente_v2,
// aviso_atendimento_humano_v2, retomar_conversa_atendimento_v2) -- nenhum desses
// tem o texto "Responda SAIR" aprovado pela Meta (conferido no WhatsApp
// Manager), porque são transacionais/sobre um atendimento real em
// andamento, não divulgação -- aplicar o opt-out neles bloquearia
// mensagem legítima sobre o próprio pedido/atendimento da pessoa.
// Opt-in de verdade pra mensagem de Marketing (auditoria de conformidade com
// a Meta, 03/12/2026): a política diz textualmente que o cliente mandar
// mensagem pra empresa NÃO é opt-in por si só. Só conta quem aceitou o aviso
// de WhatsApp no site -- cadastro pelo popup a partir de
// DATA_CONSENTIMENTO_WHATSAPP_POPUP ou compra a partir de
// DATA_CONSENTIMENTO_WHATSAPP_CHECKOUT (antes dessas datas o aviso não
// existia). Compara pelos últimos 11 dígitos pra não depender de formato
// (+55, parênteses, traço). Erro de leitura = sem consentimento.
async function temConsentimentoMarketingWhatsApp(telefone) {
  if (!pool || ehBsuid(telefone)) return false;
  const digits = String(telefone || '').replace(/\D/g, '').slice(-11);
  if (digits.length < 10) return false;
  try {
    const { rows } = await pool.query(
      `SELECT 1 WHERE EXISTS (
         SELECT 1 FROM leads
         WHERE cadastro_popup = true AND created_at >= $2
           AND RIGHT(regexp_replace(phone, '\\D', '', 'g'), 11) = $1
       ) OR EXISTS (
         SELECT 1 FROM orders
         WHERE created_at >= $3
           AND canal_venda = 'site'
           AND RIGHT(regexp_replace(customer_phone, '\\D', '', 'g'), 11) = $1
       )`,
      [digits, DATA_CONSENTIMENTO_WHATSAPP_POPUP, DATA_CONSENTIMENTO_WHATSAPP_CHECKOUT]
    );
    return rows.length > 0;
  } catch (err) {
    console.error('Erro ao checar consentimento de WhatsApp — tratando como sem consentimento:', err.message);
    return false;
  }
}

// Grava o descadastro (opt-out). Usado pelo "SAIR" interceptado no handler
// e pela IA (ferramenta registrar_descadastro) quando o cliente pede pra
// parar com outras palavras ("não quero mais receber", "me tira da lista").
async function registrarDescadastroWhatsApp(telefone) {
  if (!pool) return;
  const digits = ultimosDigitosTelefone(telefone);
  if (!digits) return;
  await pool.query(`INSERT INTO whatsapp_opt_out (telefone) VALUES ($1) ON CONFLICT (telefone) DO NOTHING`, [digits]);
  if (ehBsuid(telefone)) await repassarEscolhasAosPedidos(telefone);
}

// Autorização dada na conversa com a IA pra receber avisos do pedido (ver
// whatsapp_consentimento_pedido em db.js). Feedback e cobrança de pedido
// feito pela IA (canal_venda 'whatsapp_ia') só saem pra quem está lá.
async function registrarAutorizacaoPedidoWhatsApp(telefone) {
  if (!pool) return;
  const digits = ultimosDigitosTelefone(telefone);
  if (digits.length < 10) return;
  await pool.query(`INSERT INTO whatsapp_consentimento_pedido (telefone) VALUES ($1) ON CONFLICT (telefone) DO NOTHING`, [digits]);
  if (ehBsuid(telefone)) await repassarEscolhasAosPedidos(telefone);
}

// Quem conversa sem mostrar o telefone informa um pra entrega, e os avisos do
// pedido saem pra esse telefone. A autorização e o "SAIR" dados na conversa
// valem pra ele também. Chamado aqui e quando o pedido é criado.
async function repassarEscolhasAosPedidos(bsuid) {
  for (const tabela of ['whatsapp_opt_out', 'whatsapp_consentimento_pedido']) {
    await pool.query(
      `INSERT INTO ${tabela} (telefone)
       SELECT DISTINCT RIGHT(regexp_replace(customer_phone, '\\D', '', 'g'), 11) FROM orders
       WHERE whatsapp_id = $1 AND customer_phone <> '' AND EXISTS (SELECT 1 FROM ${tabela} WHERE telefone = $1)
       ON CONFLICT (telefone) DO NOTHING`,
      [bsuid]
    );
  }
}

async function estaDescadastradoWhatsApp(telefone) {
  if (!pool) return false;
  const digits = ultimosDigitosTelefone(telefone);
  if (!digits) return false;
  const { rows } = await pool.query(`SELECT 1 FROM whatsapp_opt_out WHERE telefone = $1 LIMIT 1`, [digits]);
  return rows.length > 0;
}

// Nome exato de cada template aprovado no WhatsApp Manager da Meta — as 4
// mensagens que A LOJA inicia (cliente não mandou nada antes) só podem sair
// como template, nunca como texto livre. O texto salvo em mensagens_config
// (editável em /admin/whatsapp) só serve de referência/documentação do que
// está aprovado — mudar o texto ali não muda o que é enviado de verdade,
// porque quem decide a redação final é o template aprovado no Meta; mudar a
// redação de verdade exige reenviar o template pra aprovação de novo.
// Sufixo "_v2" nos 9 primeiros (30/11/2026): os templates originais tinham
// um "}}" sobrando no fim do texto (bug de quando foram criados) e, ao
// tentar só editar/apagar+recriar com o MESMO nome, a Meta bloqueou qualquer
// conteúdo novo em pt_BR com aquele nome por 4 semanas (erro 2388023) --
// muito mais que o ~1 min de lag visto apagando só 1 template de cada vez.
// Resolvido criando os 9 de novo com nome novo (nunca bloqueia nome que
// nunca existiu) e apontando as chaves abaixo pra eles. Automações ficam
// pausadas (WHATSAPP_AUTOMACOES_PAUSADAS) até a Meta aprovar os 9 _v2 --
// confirme "APPROVED" na Graph API antes de religar.
const WHATSAPP_TEMPLATES = {
  boas_vindas: 'boas_vindas_cadastro_v2',
  // 09/12/2026, pedido do dono: boas-vindas mais humana, assinada por ele e
  // lembrando os 2 Drip Coffee; usada assim que a Meta aprovar (ver fila).
  boas_vindas_nova: 'boas_vindas_alberto_v3',
  // 26/12/2026: termina com pergunta fácil (a v3 teve 1 resposta em 68 envios).
  boas_vindas_pergunta: 'boas_vindas_alberto_v4',
  // Lembrete único dos 2 Drip Coffee pra quem recebeu as boas-vindas e não
  // respondeu (ver processarCampanhaLembreteBrinde).
  lembrete_brinde: 'lembrete_brinde_alberto_v1',
  confirmacao_compra: 'confirmacao_pedido_v2',
  feedback_pedido: 'feedback_pedido_cafe_v2',
  // 23/12/2026: cita o número do pedido (regra da Meta pra Utilidade) e
  // pergunta se chegou, sem afirmar. Usado assim que a Meta aprovar.
  feedback_numero: 'feedback_pedido_numero_v1',
  lembrete_recompra: 'lembrete_recompra_cafe_v2',
  // Aviso pro dono quando a IA escala um atendimento — o número pessoal dele
  // normalmente nunca mandou mensagem pro número da loja, então isso também
  // cai fora da janela de 24h e precisa ser template, igual os outros.
  escalacao: 'aviso_atendimento_humano_v2',
  reengajamento: 'reengajamento_interesse_v2',
  // Follow-up de conversa que esfriou com interesse real demonstrado (ver
  // marcarInteresseSemFechamento e processarFilaFollowUpInteresse) —
  // diferente do reengajamento acima, que é por cadastro a cada 7 dias.
  followup_interesse: 'followup_interesse_cliente_v2',
  // Cobrança de pagamento pendente (ver processarFilaCobrancaPagamentoPendente).
  cobranca_pendente: 'cobranca_pagamento_pendente_v2',
  // 19/12/2026: 1º lembrete, com tom de ajuda; até a Meta aprovar, usa o de cima.
  lembrete_pagamento: 'lembrete_pagamento_ajuda_v1',
  // 23/12/2026: cita o número do pedido, como a Meta exige pra categoria
  // Utilidade. Usado assim que ela aprovar; até lá, seguem os dois de cima.
  pagamento_numero: 'pagamento_pedido_numero_v1',
  // 26/12/2026: 2º lembrete com texto próprio (antes repetia o 1º).
  pagamento_numero_2: 'pagamento_pedido_numero_2_v1',
  // Relatório semanal da equipe (ver relatorio-semanal.js).
  relatorio_semanal: 'relatorio_semanal_equipe_v1',
  relatorio_resposta: 'relatorio_semanal_resposta_v1',
  // Resposta do João a um aviso, repassada pro dono (ver relatorio-semanal.js).
  mensagem_equipe: 'mensagem_da_equipe_v1',
  // Pedido postado, com código de rastreio (ver avisarEnvioWhatsApp).
  pedido_enviado: 'pedido_enviado_rastreio_v1',
  // Retomar conversa esfriada (ver processarFilaRetomarConversaWhatsApp) —
  // trocado de texto livre pra template em 25/11/2026, pra não depender só
  // da janela de 24h pra ser seguro. Submetido à Meta, aguardando aprovação.
  retomar_conversa: 'retomar_conversa_atendimento_v2',
  // Templates de campanha genéricos, submetidos em 28/11/2026 por pedido do
  // dono pra não precisar esperar a Meta aprovar toda vez que quiser avisar
  // os clientes de alguma coisa — nenhum tem automação própria ainda
  // (nenhum processarFila* usa essas chaves), são pra disparo manual futuro
  // via admin/vendedor quando o dono decidir uma campanha. Confirme o
  // status em /admin/whatsapp (ou na Graph API) antes de tentar usar —
  // ficam "aguardando aprovação" até a Meta revisar.
  oferta_generica: 'oferta_especial_site', // sem citar valor/data -- nunca fica desatualizado
  novidade: 'novidade_cafe_so_graos', // {{novidade}}: frase curta (ex: "chegou uma torra nova de Minas")
  desconto_percentual: 'desconto_especial_site' // {{percentual}}: só o número (ex: "10"), sem o símbolo %
};

// Telefone reservado (nunca bate com um número real) só pra guardar o
// histórico da conversa de teste — assim ela usa o mesmo responderMensagem()
// de produção (catálogo real, mesmas regras) sem se misturar com conversa de
// cliente nenhum.
const TELEFONE_TESTE_IA = '00000000000';

// Antes dessa data/hora (commit 0719722), o popup de cadastro não pedia
// consentimento específico de WhatsApp — lead cadastrado antes disso nunca
// deu opt-in de verdade pra receber mensagem de marketing por iniciativa da
// loja. Horário local de Brasília, com o offset explícito na própria string
// (compara certo contra created_at timestamptz independente de fuso).
const DATA_CONSENTIMENTO_WHATSAPP_POPUP = '2026-11-23 17:33:00-03';

// Mesma ideia acima, mas pro checkout do site (não o popup): antes dessa
// data/hora (commit 7c83295), finalizar a compra só pedia concordar com a
// Política de Privacidade, sem mencionar WhatsApp -- quem comprou antes
// disso nunca deu opt-in específico pra mensagem de marketing por
// iniciativa da loja (ver pedido do dono, 28/11/2026, antes de reativar
// processarFilaRecompraWhatsApp).
const DATA_CONSENTIMENTO_WHATSAPP_CHECKOUT = '2026-11-28 18:00:59-03';

// Número pessoal do Alberto, separado do número da loja (que agora só
// responde via API, sem WhatsApp de verdade instalado em celular nenhum) —
// é pra onde vai o aviso quando a IA precisa de um humano.
const OWNER_WHATSAPP_NUMBER = '5516997567559';

// Número do João, do financeiro — avisado direto (sem passar pelo dono)
// quando o cliente pede troca ou devolução, pra ele entrar em contato.
const JOAO_FINANCEIRO_WHATSAPP_NUMBER = '5516996285312';

// Avisa o dono pelo WhatsApp quando a IA de atendimento não consegue
// resolver algo sozinha. O dono NUNCA fala direto com o cliente — ele
// responde pro número da loja (ver o desvio em definirHandlerMensagem logo
// abaixo), e a IA repassa a resposta dele pro cliente certo, sempre em nome
// da loja. Por isso guarda a escalação numa fila em vez de só mandar o
// aviso: precisa saber depois qual cliente estava esperando.
// 18/12/2026: o aviso pro dono/João leva o link da conversa no painel,
// onde estão o resumo completo e as fotos que o cliente mandou. Parâmetro
// de template não aceita quebra de linha nem muitos espaços seguidos.
function motivoComLinkConversa(motivo, telefoneCliente, prefixo) {
  const texto = String(motivo || 'não especificado').replace(/\s+/g, ' ').trim().slice(0, 550);
  const digitos = chaveConversa(telefoneCliente);
  return digitos ? `${texto} | Conversa e fotos: ${BACKEND_URL}${prefixo}/whatsapp/conversas/${digitos}` : texto;
}

async function escalarAtendimento(telefoneCliente, motivo) {
  try {
    if (pool) {
      await pool.query(
        `INSERT INTO whatsapp_escalacoes (telefone_cliente, motivo) VALUES ($1, $2)`,
        [telefoneCliente, motivo || 'não especificado']
      );
    }
    await enviarTemplateWhatsApp(OWNER_WHATSAPP_NUMBER, WHATSAPP_TEMPLATES.escalacao, { telefone_cliente: rotuloCliente(telefoneCliente), motivo: motivoComLinkConversa(motivo, telefoneCliente, '/admin') });
  } catch (err) {
    console.error('[whatsapp-ia] falha ao avisar o dono sobre escalação:', err.message);
    Sentry.captureException(err, { extra: { telefoneCliente, motivo, etapa: 'escalar_atendimento' } });
  }
}

// Troca/devolução vai direto pro João (financeiro), sem passar pela fila de
// escalação do dono (whatsapp_escalacoes) -- essa fila serve pra ele
// responder algo que a IA repassa de volta pro cliente, mas aqui a IA já
// deu a resposta final pro cliente ("fique tranquilo..."); o João é quem
// entra em contato por fora, não tem repasse pela IA depois.
async function notificarTrocaDevolucao(telefoneCliente, motivo) {
  // Grava ANTES de tentar mandar o WhatsApp — a IA já disse "fique
  // tranquilo" pro cliente nesse ponto, então se o envio falhar (template
  // não aprovado, token expirado, Meta fora do ar) o pedido de troca não
  // pode simplesmente desaparecer sem nenhum rastro; fica registrado aqui
  // mesmo que ninguém seja avisado automaticamente.
  let registroId = null;
  if (pool) {
    try {
      const { rows } = await pool.query(
        `INSERT INTO whatsapp_trocas_devolucoes (telefone_cliente, motivo) VALUES ($1, $2) RETURNING id`,
        [telefoneCliente, motivo || 'não especificado']
      );
      registroId = rows[0]?.id || null;
    } catch (err) {
      console.error('[whatsapp-ia] falha ao gravar registro de troca/devolução:', err.message);
      Sentry.captureException(err, { extra: { telefoneCliente, motivo, etapa: 'gravar_troca_devolucao' } });
    }
  }
  try {
    await enviarTemplateWhatsApp(JOAO_FINANCEIRO_WHATSAPP_NUMBER, WHATSAPP_TEMPLATES.escalacao, { telefone_cliente: rotuloCliente(telefoneCliente), motivo: motivoComLinkConversa(motivo, telefoneCliente, '/vendedor') });
  } catch (err) {
    console.error('[whatsapp-ia] falha ao avisar o João sobre troca/devolução:', err.message);
    // Sem alerta visível, uma falha aqui só aparecia como console.error
    // perdido no log — e diferente de outras falhas de envio no sistema,
    // essa é a ÚNICA notificação de um cliente com produto com defeito ou
    // pedido de devolução: se ninguém souber que falhou, ninguém nunca
    // entra em contato com esse cliente.
    Sentry.captureException(err, { extra: { telefoneCliente, motivo, registroId, etapa: 'notificar_troca_devolucao' } });
    return;
  }
  // Separado do try/catch do envio de propósito: se o WhatsApp pro João já
  // saiu com sucesso, uma falha só nesse UPDATE (ex.: soluço de conexão com
  // o banco) não pode ser reportada como "falha ao avisar o João" — ele FOI
  // avisado, só a marcação de "quando" não gravou.
  if (pool && registroId) {
    try {
      await pool.query(`UPDATE whatsapp_trocas_devolucoes SET notificado_em = now() WHERE id = $1`, [registroId]);
    } catch (err) {
      console.error('[whatsapp-ia] falha ao marcar troca/devolução como notificada (o João já foi avisado):', err.message);
      Sentry.captureException(err, { extra: { telefoneCliente, motivo, registroId, etapa: 'marcar_notificado_troca_devolucao' } });
    }
  }
}

// Atacado/revenda (03/12/2026, pedido do dono): quem pede preço de atacado ou
// quer revender (cafeteria, empório, mercado) vai direto pro João, que cuida
// disso. Mesmo template aprovado da troca/devolução (aviso_atendimento_humano),
// com o motivo deixando claro que é atacado. Se o aviso pro João falhar, cai
// numa escalação normal pro dono -- um contato de atacado nunca pode sumir.
async function notificarAtacadoJoao(telefoneCliente, motivo) {
  const motivoTexto = `ATACADO/REVENDA: ${motivo || 'cliente quer comprar no atacado'}`.slice(0, 300);
  try {
    await enviarTemplateWhatsApp(JOAO_FINANCEIRO_WHATSAPP_NUMBER, WHATSAPP_TEMPLATES.escalacao, { telefone_cliente: rotuloCliente(telefoneCliente), motivo: motivoComLinkConversa(motivoTexto, telefoneCliente, '/vendedor') });
  } catch (err) {
    console.error('[whatsapp-ia] falha ao avisar o João sobre atacado:', err.message);
    Sentry.captureException(err, { extra: { telefoneCliente, motivo, etapa: 'notificar_atacado_joao' } });
    await escalarAtendimento(telefoneCliente, `${motivoTexto} (o aviso automático pro João falhou, repassar pra ele)`);
  }
}

// Liga a IA só pra quem manda mensagem primeiro (reativo) — nunca inicia
// conversa sozinha. Sem ANTHROPIC_API_KEY, só ignora e fica em silêncio (as
// mensagens automáticas de boas-vindas/confirmação continuam funcionando).
// Frases típicas de menu automático/chatbot de outra empresa (sem acento,
// minúsculas). Só frases que uma pessoa dificilmente escreve.
const PADROES_MENSAGEM_ROBO = [
  /escolha uma das opcoes/,
  /selecione uma (das )?opc/,
  /digite (o numero|a opcao|uma opcao|o numero da opcao)/,
  /responda com o numero/,
  /opcao invalida/,
  /limite de tentativas/,
  /(esta e uma |)mensagem automatica/,
  /atendimento automatico/,
  /menu principal/,
  /nao entendi sua resposta/,
  /entendo melhor frases mais curtas/,
  /posso te ajudar com varios assuntos/,
  /digitar? o que voce precisa/
];
function pareceMensagemDeRobo(texto) {
  const t = String(texto || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  return PADROES_MENSAGEM_ROBO.some((re) => re.test(t));
}

module.exports = {
  enviarTemplateWhatsApp,
  avisarEnvioWhatsApp,
  buscarMensagemConfig,
  upsertMensagemConfig,
  automacoesWhatsAppPausadas,
  fluxoPausado,
  clienteDentroDaJanela24h,
  temConsentimentoMarketingWhatsApp,
  registrarDescadastroWhatsApp,
  registrarAutorizacaoPedidoWhatsApp,
  repassarEscolhasAosPedidos,
  estaDescadastradoWhatsApp,
  WHATSAPP_TEMPLATES,
  TELEFONE_TESTE_IA,
  DATA_CONSENTIMENTO_WHATSAPP_POPUP,
  DATA_CONSENTIMENTO_WHATSAPP_CHECKOUT,
  OWNER_WHATSAPP_NUMBER,
  JOAO_FINANCEIRO_WHATSAPP_NUMBER,
  motivoComLinkConversa,
  escalarAtendimento,
  notificarTrocaDevolucao,
  notificarAtacadoJoao,
  PADROES_MENSAGEM_ROBO,
  pareceMensagemDeRobo,
};
