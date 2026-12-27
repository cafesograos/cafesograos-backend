// Relatório semanal do WhatsApp dos anúncios (24/12/2026, pedido do dono).
// Toda segunda, a partir das 9h, o número da loja pergunta pra pessoa da
// equipe que atende os anúncios quantos chamaram, quantos compraram e quantos
// ficaram sem resposta. O que ela responder vai pro dono, nunca pra IA.
// O telefone e o nome ficam no banco (mensagens_config), não aqui: este
// repositório é público. Sem telefone cadastrado, nada disso funciona.

const Sentry = require('@sentry/node');
const { enviarMensagemWhatsApp, executarEmFilaPorTelefone, getStatusConexao: getStatusWhatsApp, templateAprovadoWhatsApp } = require('./whatsapp-oficial');
const { pool } = require('./db');
const { ehBsuid } = require('./telefone');
const { salvarMensagem, salvarRespostaAssistente } = require('./whatsapp-ia');
const { JOAO_FINANCEIRO_WHATSAPP_NUMBER, OWNER_WHATSAPP_NUMBER, WHATSAPP_TEMPLATES, automacoesWhatsAppPausadas, buscarMensagemConfig, enviarTemplateWhatsApp, estaDescadastradoWhatsApp, fluxoPausado, motivoComLinkConversa, pareceMensagemDeRobo } = require('./whatsapp-envio');

const PRIMEIRO_ENVIO = '2026-12-28';
const CONFIRMACAO = 'Recebi! Já passei para o Alberto 😊';

const somarDias = (dia, n) => new Date(Date.parse(`${dia}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const diaMes = (dia) => `${dia.slice(8, 10)}/${dia.slice(5, 7)}`;

// Período a perguntar agora, ou null se não é hora. Vai do dia seguinte ao
// último período perguntado até o domingo passado. Se na segunda não deu (a
// Meta ainda não aprovou, WhatsApp fora), tenta até sexta, das 9h às 18h.
function periodoDoRelatorio(agora, ultimoDia) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23'
  }).formatToParts(agora).map((x) => [x.type, x.value]));
  const hoje = `${p.year}-${p.month}-${p.day}`;
  const semana = new Date(`${hoje}T12:00:00Z`).getUTCDay();
  if (hoje < PRIMEIRO_ENVIO || semana === 0 || semana === 6 || Number(p.hour) < 9 || Number(p.hour) >= 18) return null;
  const fim = somarDias(hoje, -semana);
  if (ultimoDia && ultimoDia >= fim) return null;
  return { inicio: ultimoDia ? somarDias(ultimoDia, 1) : somarDias(fim, -6), fim };
}

async function processarRelatorioSemanal(agora = new Date()) {
  if (!pool || getStatusWhatsApp() !== 'conectado' || automacoesWhatsAppPausadas()) return;
  try {
    if (await fluxoPausado('relatorio_semanal_pausado')) return;
    const telefone = await buscarMensagemConfig('relatorio_semanal_telefone');
    if (!telefone) return;
    const anterior = await buscarMensagemConfig('relatorio_semanal_ultimo_dia');
    const periodo = periodoDoRelatorio(agora, anterior);
    if (!periodo || await estaDescadastradoWhatsApp(telefone)) return;
    if (!await templateAprovadoWhatsApp(WHATSAPP_TEMPLATES.relatorio_semanal)) {
      console.log('[relatório semanal] não enviado — modelo ainda não aprovado pela Meta.');
      return;
    }
    // Reserva antes de enviar: dois processos no ar não mandam duas vezes.
    const { rowCount } = await pool.query(
      `UPDATE mensagens_config SET texto = $1 WHERE chave = 'relatorio_semanal_ultimo_dia' AND texto = $2`,
      [periodo.fim, anterior]
    );
    if (!rowCount) return;
    try {
      const nome = await buscarMensagemConfig('relatorio_semanal_nome');
      await executarEmFilaPorTelefone(telefone, () => enviarTemplateWhatsApp(telefone, WHATSAPP_TEMPLATES.relatorio_semanal, {
        nome_cliente: nome, data_inicio: diaMes(periodo.inicio), data_fim: diaMes(periodo.fim)
      }));
      console.log(`[relatório semanal] pergunta enviada (${periodo.inicio} a ${periodo.fim}).`);
    } catch (err) {
      await pool.query(`UPDATE mensagens_config SET texto = $1 WHERE chave = 'relatorio_semanal_ultimo_dia' AND texto = $2`, [anterior, periodo.fim]);
      throw err;
    }
  } catch (err) {
    console.error('[relatório semanal] falha ao enviar:', err.message);
    Sentry.captureException(err, { extra: { etapa: 'relatorio_semanal' } });
  }
}

// João ou a pessoa do relatório semanal; null pra todo o resto (clientes).
async function membroDaEquipe(telefone) {
  if (!pool || ehBsuid(telefone)) return null;
  const final = String(telefone || '').replace(/\D/g, '').slice(-11);
  if (final === JOAO_FINANCEIRO_WHATSAPP_NUMBER.slice(-11)) return { nome: 'João' };
  const cadastrado = (await buscarMensagemConfig('relatorio_semanal_telefone')).replace(/\D/g, '').slice(-11);
  if (cadastrado.length !== 11 || cadastrado !== final) return null;
  return { nome: await buscarMensagemConfig('relatorio_semanal_nome'), relatorio: true };
}

// Tudo que essa pessoa escreve pro número da loja vai pro dono.
async function tratarMensagemDaEquipe({ nome, relatorio }, telefone, texto, imagens = []) {
  const conteudo = texto || '[mandou uma foto ou arquivo]';
  const { rows: jaConfirmou } = await pool.query(
    `SELECT 1 FROM whatsapp_mensagens WHERE phone = $1 AND role = 'assistant' AND created_at > now() - interval '12 hours' LIMIT 1`,
    [telefone]
  );
  const mensagemId = await salvarMensagem(pool, telefone, 'user', conteudo);
  for (const img of imagens) {
    await pool.query(
      `INSERT INTO whatsapp_midias (mensagem_id, phone, mime, dados) VALUES ($1, $2, $3, decode($4, 'base64'))`,
      [mensagemId, telefone, img.mediaType, img.base64]
    ).catch((err) => console.error('[relatório semanal] falha ao guardar mídia:', err.message));
  }
  // Saudação automática do WhatsApp Business dela: não é resposta.
  if (pareceMensagemDeRobo(texto)) return;
  let avisou = false;
  try {
    const resposta = motivoComLinkConversa(conteudo, telefone, '/admin');
    const modelo = relatorio ? WHATSAPP_TEMPLATES.relatorio_resposta : WHATSAPP_TEMPLATES.mensagem_equipe;
    if (await templateAprovadoWhatsApp(modelo)) {
      await enviarTemplateWhatsApp(OWNER_WHATSAPP_NUMBER, modelo, { nome_equipe: nome, resposta });
    } else {
      await enviarTemplateWhatsApp(OWNER_WHATSAPP_NUMBER, WHATSAPP_TEMPLATES.escalacao, { telefone_cliente: `${nome} (equipe)`, motivo: `${relatorio ? 'Relatório da semana' : 'Mensagem da equipe'}: ${resposta}` });
    }
    avisou = true;
  } catch (err) {
    console.error('[relatório semanal] falha ao avisar o dono:', err.message);
    Sentry.captureException(err, { extra: { etapa: 'relatorio_semanal_resposta' } });
  }
  // Uma confirmação a cada 12h, senão a resposta automática dela e a nossa
  // ficariam conversando sozinhas.
  if (!avisou || jaConfirmou.length) return;
  await enviarMensagemWhatsApp(telefone, CONFIRMACAO);
  await salvarRespostaAssistente(pool, telefone, CONFIRMACAO);
}

module.exports = {
  periodoDoRelatorio,
  processarRelatorioSemanal,
  membroDaEquipe,
  tratarMensagemDaEquipe,
};
