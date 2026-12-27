// Integração oficial com a WhatsApp Business Platform (Cloud API) da Meta —
// substitui a conexão não-oficial via Baileys (tipo WhatsApp Web, removida
// depois da migração) porque esse tipo de conexão corria risco real de
// bloqueio pelo WhatsApp por não ser um canal autorizado. Diferente dela,
// aqui não existe "conexão" nem QR code pra escanear: é tudo chamada HTTP
// autenticada por token (WHATSAPP_TOKEN) contra a Graph API, e o número é
// identificado pelo ID da conta (WHATSAPP_WABA_ID).

const { chaveConversa, comNonoDigito, ehBsuid } = require('./telefone');
const { carregarIdentidades, chaveAtual, identificar, juntarConversas, salvarIdentidade, trocaDeIdentidade } = require('./whatsapp-identidade');
const GRAPH_API_VERSION = 'v25.0';
const GRAPH_API_BASE = `https://graph.facebook.com/${GRAPH_API_VERSION}`;

let handlerMensagem = null;
let phoneNumberIdCache = null;

// Registra quem trata uma mensagem recebida de verdade (ver server.js, que
// liga isso na IA de atendimento) — mantém esse arquivo só como camada de
// transporte do WhatsApp, sem lógica de negócio aqui dentro.
function definirHandlerMensagem(callback) {
  handlerMensagem = callback;
}

// Agrupa mensagens que chegam próximas umas das outras do mesmo número antes
// de chamar a IA — sem isso, quando o cliente manda em duas partes (ex: "bom
// dia" e, uns segundos depois, "vocês vendem pelo aplicativo?" completando o
// mesmo pensamento, ou só quebrando uma frase longa em várias bolhas), a IA
// respondia à primeira sem nunca ver a segunda, gerando duas respostas em
// vez de uma só. 6s não bastava — teste real mostrou 18s de intervalo entre
// duas bolhas da mesma pessoa; 20s dá margem confortável sem fazer o
// cliente esperar tempo absurdo pela primeira resposta.
// 18/12/2026, pedido do dono: espera 2 min depois da ÚLTIMA mensagem do
// cliente antes de responder (o tempo recomeça a cada mensagem nova) — o
// cliente costuma mandar várias bolhas pra uma pergunta só, e responder no
// meio fazia a IA repetir pergunta ou responder pela metade.
const JANELA_AGRUPAMENTO_MS = 120000;
// Dono e João (números internos) não são clientes: as respostas deles que a
// IA repassa não podem ficar 2 min paradas — pra eles continua 20 s.
const NUMEROS_INTERNOS = new Set(['5516997567559', '5516996285312']);
const JANELA_AGRUPAMENTO_INTERNO_MS = 20000;
const buffersMensagem = new Map(); // telefone -> { textos, imagens, jid, timer }

// Serializa as rodadas do handler por telefone — sem isso, se a IA demorar
// mais que os 20s de janela pra responder a rodada A (ex: uma chamada de
// ferramenta mais lenta), e o cliente mandar mais mensagens nesse meio
// tempo, a rodada B dispara um SEGUNDO handlerMensagem(telefone, ...) pro
// mesmo número enquanto A ainda está rodando: as duas carregam o histórico,
// salvam a mensagem do cliente e salvam a resposta da IA ao mesmo tempo, o
// que pode quebrar a alternância estrita user/assistant que a API da
// Anthropic exige (ver carregarHistorico em whatsapp-ia.js) — e, uma vez
// quebrada, o histórico fica permanentemente inválido pra aquele telefone.
// Processo único (Node), então não precisa de lock de verdade: só encadear
// a execução por telefone garante a ordem.
const filaPorTelefone = new Map(); // telefone -> Promise da rodada em andamento

function executarEmFilaPorTelefone(telefone, tarefa) {
  const anterior = filaPorTelefone.get(telefone) || Promise.resolve();
  const atual = anterior.catch(() => {}).then(tarefa);
  filaPorTelefone.set(telefone, atual);
  // NÃO usar .finally() aqui: ele devolve uma promise DERIVADA que também
  // rejeita se "atual" rejeitar, e essa derivada não tem nenhum .catch() em
  // lugar nenhum — vira unhandled rejection e pode derrubar o processo. Com
  // .then(limpar, limpar) a limpeza roda nos dois casos (sucesso ou falha)
  // mas sem relançar nada, então a promise derivada nunca rejeita.
  const limpar = () => {
    if (filaPorTelefone.get(telefone) === atual) filaPorTelefone.delete(telefone);
  };
  atual.then(limpar, limpar);
  return atual;
}

// "imagens" é opcional: array de { base64, mediaType }, pra quando a
// mensagem é uma foto (com ou sem legenda — ver processarImagemRecebida).
// Sem isso, uma foto SEM legenda nenhuma (texto vazio) nunca entrava na
// fila, porque a checagem original (!texto) descartava mensagem sem texto
// — mas uma foto sozinha é uma mensagem válida mesmo sem nenhuma legenda.
//
// Limite de 4 imagens por rodada de agrupamento: cada uma pode chegar a 5MB
// (TAMANHO_MAX_IMAGEM_BYTES), e a API da Anthropic tem limite de tamanho
// total de request — sem esse teto, um cliente mandando várias fotos
// seguidas (ex.: registrando um produto com defeito pra troca/devolução,
// exatamente o caso que a regra FOTOS do prompt incentiva) podia estourar
// esse limite e derrubar a chamada inteira, deixando o cliente sem resposta
// nenhuma em vez de só não ver as fotos excedentes.
const MAX_IMAGENS_POR_RODADA = 4;
// Reserva a vaga de forma SÍNCRONA, antes de qualquer await — essencial
// porque, se a Meta mandar várias fotos no mesmo payload de webhook (ela
// agrupa mensagens quase simultâneas num só POST), processarWebhookRecebido
// chama processarImagemRecebida várias vezes em sequência SEM esperar o
// download de cada uma terminar. Checar "quantas imagens já tem no buffer"
// só depois do download (como uma versão anterior fazia) deixava passar as
// 5+ chamadas, porque nenhum download tinha terminado ainda pra atualizar a
// contagem — todas viam "0 imagens ainda" e baixavam em paralelo à toa.
// Reservando antes (incrementando um contador que nunca é lido por await
// nenhum no meio), a 5ª chamada já vê a reserva das 4 anteriores e nem
// começa o download.
function reservarVagaImagem(telefone, jidOriginal) {
  let buffer = buffersMensagem.get(telefone);
  if (!buffer) {
    buffer = { textos: [], imagens: [], imagensReservadas: 0, jid: jidOriginal };
    buffersMensagem.set(telefone, buffer);
  }
  buffer.jid = jidOriginal || buffer.jid;
  if (buffer.imagensReservadas >= MAX_IMAGENS_POR_RODADA) return false;
  buffer.imagensReservadas++;
  return true;
}
function enfileirarMensagemRecebida(telefone, texto, jidOriginal, imagemReservada) {
  if (!handlerMensagem) return;
  if (!texto && !imagemReservada) return;
  let buffer = buffersMensagem.get(telefone);
  if (!buffer) {
    buffer = { textos: [], imagens: [], imagensReservadas: 0, jid: jidOriginal };
    buffersMensagem.set(telefone, buffer);
  }
  if (texto) buffer.textos.push(texto);
  // A vaga já foi reservada antes do download (ver reservarVagaImagem) —
  // aqui é só confirmar a imagem de verdade no lugar já contado, nunca
  // checar limite de novo.
  if (imagemReservada) buffer.imagens.push(imagemReservada);
  buffer.jid = jidOriginal || buffer.jid;
  clearTimeout(buffer.timer);
  buffer.timer = setTimeout(() => {
    buffersMensagem.delete(telefone);
    const textoCombinado = buffer.textos.join('\n');
    const ids = idsEmEspera.get(telefone) || [];
    idsEmEspera.delete(telefone);
    // O telefone (ou o BSUID novo) pode ter aparecido durante a espera.
    const chave = chaveAtual(telefone);
    executarEmFilaPorTelefone(chave, () => handlerMensagem(chave, textoCombinado, chaveAtual(buffer.jid), buffer.imagens)).catch((err) => {
      console.error('[whatsapp-oficial] erro ao processar mensagem recebida:', err.message);
    }).then(() => marcarEntradaTratada(ids));
  }, NUMEROS_INTERNOS.has(chaveConversa(telefone)) ? JANELA_AGRUPAMENTO_INTERNO_MS : JANELA_AGRUPAMENTO_MS);
}

// ---- Fila gravada no banco (18/12/2026) ----
// A espera de 2 min vive na memória; se o servidor reinicia nesse meio tempo
// (ex.: publicação), a mensagem do cliente sumia sem resposta. Agora cada
// mensagem recebida é gravada e só é marcada como tratada depois de
// respondida; ao subir, o servidor retoma o que ficou pra trás.
let poolEntrada = null;
const idsEmEspera = new Map(); // telefone -> [msg.id]

async function registrarEntrada(msg) {
  if (!msg.id) return;
  idsEmEspera.set(msg.from, [...(idsEmEspera.get(msg.from) || []), msg.id]);
  if (!poolEntrada) return;
  try {
    await poolEntrada.query(
      `INSERT INTO whatsapp_entrada (msg_id, telefone, corpo) VALUES ($1, $2, $3) ON CONFLICT (msg_id) DO NOTHING`,
      [msg.id, msg.from, JSON.stringify(msg)]
    );
  } catch (err) {
    console.error('[whatsapp-oficial] não consegui gravar a mensagem na fila:', err.message);
  }
}

async function marcarEntradaTratada(ids) {
  if (!poolEntrada || !ids.length) return;
  try {
    await poolEntrada.query(`UPDATE whatsapp_entrada SET tratada_em = now() WHERE msg_id = ANY($1)`, [ids]);
  } catch (err) {
    console.error('[whatsapp-oficial] não consegui marcar a mensagem como tratada:', err.message);
  }
}

async function retomarMensagensPerdidas() {
  if (!poolEntrada) return;
  try {
    await poolEntrada.query(`DELETE FROM whatsapp_entrada WHERE recebida_em < now() - interval '7 days'`);
    const { rows } = await poolEntrada.query(
      `SELECT msg_id, telefone, corpo FROM whatsapp_entrada
       WHERE tratada_em IS NULL AND recebida_em > now() - interval '20 hours'
         AND recebida_em < now() - interval '3 minutes' ORDER BY recebida_em`
    );
    for (const { msg_id: id, telefone, corpo } of rows) {
      // Já está na memória DESTE processo: está na espera normal, não se perdeu.
      if (jaProcessada(id)) continue;
      console.log(`[whatsapp-oficial] retomando mensagem ${id}, que ficou sem resposta num reinício.`);
      corpo.from = chaveAtual(comNonoDigito(telefone));
      idsEmEspera.set(corpo.from, [...(idsEmEspera.get(corpo.from) || []), id]);
      tratarMensagemRecebida(corpo);
    }
  } catch (err) {
    console.error('[whatsapp-oficial] falha ao retomar mensagens perdidas:', err.message);
  }
}

// O phone_number_id não muda depois que o número é registrado na conta, então
// busca uma vez só e guarda em memória — evita uma chamada extra à Graph API
// a cada mensagem enviada. Descoberto em runtime (em vez de fixo numa env
// var) pra não precisar copiar mais um ID sensível na hora de configurar.
async function obterPhoneNumberId() {
  if (phoneNumberIdCache) return phoneNumberIdCache;
  const wabaId = process.env.WHATSAPP_WABA_ID;
  const token = process.env.WHATSAPP_TOKEN;
  if (!wabaId || !token) {
    throw new Error('WhatsApp não configurado (WHATSAPP_WABA_ID ou WHATSAPP_TOKEN ausente).');
  }
  const res = await fetch(`${GRAPH_API_BASE}/${wabaId}/phone_numbers`, {
    headers: { Authorization: `Bearer ${token}` }
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error?.message || 'Falha ao buscar o número de telefone na Meta.');
  const numero = data.data?.[0];
  if (!numero) throw new Error('Nenhum número de telefone encontrado nessa conta do WhatsApp.');
  phoneNumberIdCache = numero.id;
  return phoneNumberIdCache;
}

// Pra quem mandar: "to" com o telefone, ou "recipient" com o BSUID de quem não
// mostra o telefone. A Meta recusa BSUID no "to".
function destinatario(telefoneOuJid) {
  if (ehBsuid(telefoneOuJid)) return { recipient_type: 'individual', recipient: String(telefoneOuJid) };
  // Aceita tanto número puro quanto o formato de JID que o Baileys usava
  // ("5511999999999@s.whatsapp.net") — extrai só os dígitos, porque quem já
  // chamava essas funções continua passando valores nesses dois formatos.
  const numero = String(telefoneOuJid || '').replace(/\D/g, '');
  if (!numero) throw new Error('Telefone inválido.');
  return { to: numero };
}

async function enviarMensagemWhatsApp(telefoneOuJid, texto) {
  const token = process.env.WHATSAPP_TOKEN;
  if (!token) throw new Error('WhatsApp não configurado (WHATSAPP_TOKEN ausente).');
  const para = destinatario(telefoneOuJid);
  const phoneNumberId = await obterPhoneNumberId();
  const res = await fetch(`${GRAPH_API_BASE}/${phoneNumberId}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', ...para, type: 'text', text: { body: texto } })
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error?.message || 'Falha ao enviar mensagem pelo WhatsApp.');
  return data;
}

// Mensagem de imagem por link (a Meta busca a URL pública e envia ela
// mesma, sem precisar fazer upload de mídia antes) -- mesmo padrão de
// enviarMensagemWhatsApp acima, só troca o "type" e o corpo da mensagem.
// Quem chama decide o link (ver enviar_imagem_promocional, que só aceita
// um enum fixo de 2 imagens -- nunca passar aqui uma URL vinda direto do
// modelo da IA).
async function enviarImagemWhatsApp(telefoneOuJid, link, legenda) {
  const token = process.env.WHATSAPP_TOKEN;
  if (!token) throw new Error('WhatsApp não configurado (WHATSAPP_TOKEN ausente).');
  const para = destinatario(telefoneOuJid);
  const phoneNumberId = await obterPhoneNumberId();
  const res = await fetch(`${GRAPH_API_BASE}/${phoneNumberId}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', ...para, type: 'image', image: { link, caption: legenda || undefined } })
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error?.message || 'Falha ao enviar imagem pelo WhatsApp.');
  return data;
}

// Mensagem de template aprovado — obrigatório pra qualquer mensagem que A
// LOJA inicia (cliente não mandou nada antes, tipo boas-vindas ou lembrete
// de recompra), porque a Meta só libera texto livre dentro da janela de 24h
// depois de o cliente ter mandado mensagem primeiro. `nomeTemplate` precisa
// bater exatamente com o nome aprovado no WhatsApp Manager; `parametros` é
// um objeto { nome_da_variavel: valor } com os valores pra preencher as
// variáveis nomeadas do corpo do template (ex: {{nome_cliente}}) — a Meta
// passou a exigir variável nomeada em vez de numerada ({{1}}, {{2}}). O
// texto em si do template não muda aqui, só os valores — mudar a redação
// exige reaprovação no Meta.
async function enviarTemplateWhatsApp(telefoneOuJid, nomeTemplate, parametros = {}) {
  const token = process.env.WHATSAPP_TOKEN;
  if (!token) throw new Error('WhatsApp não configurado (WHATSAPP_TOKEN ausente).');
  const para = destinatario(telefoneOuJid);
  const phoneNumberId = await obterPhoneNumberId();
  const nomesVariaveis = Object.keys(parametros);
  const res = await fetch(`${GRAPH_API_BASE}/${phoneNumberId}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      ...para,
      type: 'template',
      template: {
        name: nomeTemplate,
        language: { code: 'pt_BR' },
        ...(nomesVariaveis.length ? {
          components: [{
            type: 'body',
            parameters: nomesVariaveis.map((nome) => ({ type: 'text', parameter_name: nome, text: String(parametros[nome]) }))
          }]
        } : {})
      }
    })
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error?.message || 'Falha ao enviar template pelo WhatsApp.');
  return data;
}

// 08/12/2026: texto de um template já preenchido com os valores — pra gravar
// no histórico da conversa o que o cliente realmente recebeu (antes só
// marcava "já entrei em contato" no lead, e a mensagem não aparecia em
// Conversas nem a IA sabia que ela tinha sido enviada). Busca os textos
// aprovados na Meta uma vez por hora; se falhar, devolve null e quem chama
// grava um texto genérico.
let textosTemplatesCache = null;
let textosTemplatesCacheEm = 0;
let statusTemplatesCache = new Map();
async function textoDoTemplateWhatsApp(nomeTemplate, parametros = {}) {
  try {
    if (!textosTemplatesCache || Date.now() - textosTemplatesCacheEm > 60 * 60 * 1000) {
      const wabaId = process.env.WHATSAPP_WABA_ID;
      const token = process.env.WHATSAPP_TOKEN;
      if (!wabaId || !token) return null;
      const res = await fetch(`${GRAPH_API_BASE}/${wabaId}/message_templates?fields=name,language,status,components&limit=200`, {
        headers: { Authorization: `Bearer ${token}` }
      });
      const data = await res.json();
      if (!res.ok) return null;
      const mapa = new Map();
      const status = new Map();
      for (const t of data.data || []) {
        if (t.language && t.language !== 'pt_BR') continue;
        status.set(t.name, t.status);
        const corpo = (t.components || []).find((c) => c.type === 'BODY');
        if (corpo?.text) mapa.set(t.name, corpo.text);
      }
      statusTemplatesCache = status;
      textosTemplatesCache = mapa;
      textosTemplatesCacheEm = Date.now();
    }
    const texto = textosTemplatesCache.get(nomeTemplate);
    if (!texto) return null;
    return texto.replace(/\{\{\s*([\w]+)\s*\}\}/g, (inteiro, nome) => (
      Object.prototype.hasOwnProperty.call(parametros, nome) ? String(parametros[nome]) : inteiro
    ));
  } catch {
    return null;
  }
}

// 09/12/2026: diz se um template já foi aprovado pela Meta — usado pra trocar
// pro template novo assim que aprovar, sem precisar publicar de novo.
// Recarrega a lista a cada 10 min enquanto não estiver aprovado.
let statusTemplatesConferidoEm = 0;
async function templateAprovadoWhatsApp(nomeTemplate) {
  if (statusTemplatesCache.get(nomeTemplate) !== 'APPROVED' && Date.now() - statusTemplatesConferidoEm > 10 * 60 * 1000) {
    statusTemplatesConferidoEm = Date.now();
    textosTemplatesCache = null;
    await textoDoTemplateWhatsApp(nomeTemplate);
  }
  return statusTemplatesCache.get(nomeTemplate) === 'APPROVED';
}

// Baixa um arquivo de mídia que a Meta só manda como ID — precisa de duas
// chamadas: a primeira pra pegar a URL real de download (temporária, exige
// o token de novo), a segunda pra baixar o arquivo em si (também exige o
// token, senão a Meta recusa).
async function baixarMidiaWhatsApp(mediaId) {
  const token = process.env.WHATSAPP_TOKEN;
  const resInfo = await fetch(`${GRAPH_API_BASE}/${mediaId}`, {
    headers: { Authorization: `Bearer ${token}` }
  });
  const info = await resInfo.json();
  if (!resInfo.ok || !info.url) throw new Error(info?.error?.message || 'Falha ao obter URL da mídia.');
  const resArquivo = await fetch(info.url, { headers: { Authorization: `Bearer ${token}` } });
  if (!resArquivo.ok) throw new Error('Falha ao baixar arquivo de mídia da Meta.');
  const buffer = Buffer.from(await resArquivo.arrayBuffer());
  return { buffer, mimeType: info.mime_type };
}

// A IA de atendimento (Anthropic) só lê texto — pra entender áudio de voz
// do cliente, transcreve antes via Whisper (OpenAI) e trata o resultado
// como se o cliente tivesse digitado.
async function transcreverAudio(buffer, mimeType) {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) throw new Error('OPENAI_API_KEY não configurada — não dá pra transcrever áudio.');
  const extensao = mimeType?.includes('ogg') ? 'ogg' : mimeType?.includes('mp4') ? 'mp4' : 'mp3';
  const form = new FormData();
  form.append('file', new Blob([buffer], { type: mimeType || 'audio/ogg' }), `audio.${extensao}`);
  form.append('model', 'whisper-1');
  form.append('language', 'pt');
  const res = await fetch('https://api.openai.com/v1/audio/transcriptions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}` },
    body: form
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error?.message || 'Falha ao transcrever áudio.');
  return (data.text || '').trim();
}

// 18/12/2026, pedido do dono: a IA precisa entender VÍDEO (ex.: cliente
// mostrando o produto com problema numa reclamação). A API da Anthropic não
// lê vídeo, então: tira até 4 quadros do vídeo (1 a cada 2 s) com o ffmpeg e
// transcreve o áudio dele com o mesmo Whisper do áudio de voz. O vídeo
// original fica guardado (soGuardar) pra conversa e o dossiê de reclamação.
const TAMANHO_MAX_VIDEO_GUARDADO = 16 * 1024 * 1024;
async function processarVideoRecebido(telefone, mediaId, legenda) {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { execFile } = require('child_process');
  const rodar = (bin, args) => new Promise((resolve, reject) => {
    execFile(bin, args, { timeout: 60000 }, (err) => (err ? reject(err) : resolve()));
  });
  let dir;
  try {
    let ffmpeg;
    try { ffmpeg = require('ffmpeg-static'); } catch (_) { ffmpeg = null; }
    if (!ffmpeg) throw new Error('ffmpeg indisponível');
    const { buffer, mimeType } = await baixarMidiaWhatsApp(mediaId);
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'video-'));
    const entrada = path.join(dir, 'entrada');
    fs.writeFileSync(entrada, buffer);
    await rodar(ffmpeg, ['-y', '-i', entrada, '-vf', "fps=1/2,scale='min(1024,iw)':-2", '-frames:v', '4', '-q:v', '5', path.join(dir, 'quadro%d.jpg')]).catch(() => {});
    let transcricao = '';
    try {
      await rodar(ffmpeg, ['-y', '-i', entrada, '-vn', '-ac', '1', '-ar', '16000', '-b:a', '48k', path.join(dir, 'audio.mp3')]);
      transcricao = await transcreverAudio(fs.readFileSync(path.join(dir, 'audio.mp3')), 'audio/mpeg');
    } catch (_) { /* vídeo sem áudio ou falha na transcrição: segue só com as imagens */ }
    const quadros = fs.readdirSync(dir).filter((f) => /^quadro\d+\.jpg$/.test(f)).sort()
      .map((f) => fs.readFileSync(path.join(dir, f))).filter((b) => b.length <= TAMANHO_MAX_IMAGEM_BYTES);
    let usados = 0;
    for (const q of quadros) {
      if (!reservarVagaImagem(telefone, telefone)) break;
      enfileirarMensagemRecebida(telefone, null, telefone, { base64: q.toString('base64'), mediaType: 'image/jpeg', doVideo: true });
      usados++;
    }
    if (buffer.length <= TAMANHO_MAX_VIDEO_GUARDADO) {
      enfileirarMensagemRecebida(telefone, null, telefone, { base64: buffer.toString('base64'), mediaType: String(mimeType || 'video/mp4').split(';')[0], soGuardar: true });
    }
    const nota = usados
      ? `[o cliente mandou um vídeo; você está vendo ${usados} imagem(ns) tirada(s) dele${transcricao ? `, e o que foi falado no vídeo foi: "${transcricao}"` : ', sem fala'}]`
      : `[o cliente mandou um vídeo, mas não deu pra tirar imagens dele${transcricao ? `; o que foi falado foi: "${transcricao}"` : ''}]`;
    enfileirarMensagemRecebida(telefone, legenda ? `${legenda}\n${nota}` : nota, telefone);
    console.log(`[whatsapp-oficial] vídeo de ${telefone}: ${usados} quadro(s), fala ${transcricao ? 'transcrita' : 'nenhuma'}.`);
  } catch (err) {
    console.error(`[whatsapp-oficial] falha ao processar vídeo de ${telefone}:`, err.message);
    const nota = '[o cliente mandou um vídeo que você não consegue assistir por aqui]';
    enfileirarMensagemRecebida(telefone, legenda ? `${legenda}\n${nota}` : nota, telefone);
  } finally {
    if (dir) { try { require('fs').rmSync(dir, { recursive: true, force: true }); } catch (_) {} }
  }
}

// 18/12/2026: comprovante de pagamento e foto às vezes chegam como
// "documento" (PDF ou imagem mandada como arquivo). PDF a Anthropic lê
// direto; imagem segue o mesmo caminho da foto. Outros arquivos: nota.
async function processarDocumentoRecebido(telefone, documento) {
  const legenda = documento.caption;
  const nomeArquivo = documento.filename ? ` (${documento.filename})` : '';
  const notaFalha = `[o cliente mandou um arquivo${nomeArquivo} que você não consegue abrir por aqui]`;
  const tipo = String(documento.mime_type || '').toLowerCase();
  const ehPdf = tipo.startsWith('application/pdf');
  const tipoImagem = normalizarTipoImagem(tipo);
  if ((!ehPdf && !tipoImagem) || !reservarVagaImagem(telefone, telefone)) {
    enfileirarMensagemRecebida(telefone, legenda ? `${legenda}\n${notaFalha}` : notaFalha, telefone);
    return;
  }
  try {
    const { buffer } = await baixarMidiaWhatsApp(documento.id);
    if (buffer.length > TAMANHO_MAX_IMAGEM_BYTES) throw new Error('arquivo grande demais');
    const nota = ehPdf ? `[o cliente mandou um PDF${nomeArquivo}]` : '';
    enfileirarMensagemRecebida(telefone, [legenda, nota].filter(Boolean).join('\n') || null, telefone,
      { base64: buffer.toString('base64'), mediaType: ehPdf ? 'application/pdf' : tipoImagem });
  } catch (err) {
    console.error(`[whatsapp-oficial] falha ao processar documento de ${telefone}:`, err.message);
    enfileirarMensagemRecebida(telefone, legenda ? `${legenda}\n${notaFalha}` : notaFalha, telefone);
  }
}

// Baixa + transcreve + repassa pro mesmo handler do texto — assim pro resto
// do sistema (IA, histórico salvo) um áudio é indistinguível de uma
// mensagem digitada.
async function processarAudioRecebido(telefone, mediaId) {
  try {
    const { buffer, mimeType } = await baixarMidiaWhatsApp(mediaId);
    // Guarda o áudio original (conversa e dossiê de reclamação), além da transcrição.
    enfileirarMensagemRecebida(telefone, null, telefone, { base64: buffer.toString('base64'), mediaType: String(mimeType || 'audio/ogg').split(';')[0], soGuardar: true });
    const texto = await transcreverAudio(buffer, mimeType);
    if (!texto) {
      // 03/12/2026: antes ignorava em silêncio e o cliente ficava sem resposta.
      console.log(`[whatsapp-oficial] áudio de ${telefone} transcrito vazio — avisando a IA.`);
      enfileirarMensagemRecebida(telefone, '[o cliente mandou um áudio, mas não deu pra entender nenhuma fala nele]', telefone);
      return;
    }
    // Não loga o texto transcrito inteiro -- é fala de verdade do cliente, às
    // vezes com CPF/endereço ditado por voz; só o tamanho já basta pra saber
    // que a transcrição funcionou.
    console.log(`[whatsapp-oficial] áudio de ${telefone} transcrito (${texto.length} caracteres).`);
    enfileirarMensagemRecebida(telefone, texto, telefone);
  } catch (err) {
    // 03/12/2026: mesmo padrão da foto que falha (enfileirarAposFalhaDeImagem)
    // -- a IA recebe uma nota e pede pro cliente escrever, em vez de silêncio.
    console.error(`[whatsapp-oficial] falha ao processar áudio de ${telefone}:`, err.message);
    enfileirarMensagemRecebida(telefone, '[o cliente mandou um áudio, mas não foi possível ouvir/transcrever]', telefone);
  }
}

// A API da Anthropic só aceita esses 4 formatos de imagem, como valor EXATO
// de "media_type" (não aceita parâmetro extra tipo "; charset=..."). A Meta
// às vezes devolve o mime type com esse tipo de parâmetro a mais (mesmo
// motivo pelo qual transcreverAudio, um pouco acima, usa .includes('ogg')
// em vez de igualdade estrita) — por isso essa função não só CONFERE o
// tipo, como devolve a forma NORMALIZADA (só "image/jpeg", sem o resto),
// que é o valor de verdade mandado pra API lá em whatsapp-ia.js. Nunca usar
// o mimeType bruto da Meta direto no campo media_type da Anthropic.
const TIPOS_IMAGEM_SUPORTADOS = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];
function normalizarTipoImagem(mimeType) {
  const tipoMinusculo = mimeType?.toLowerCase();
  return TIPOS_IMAGEM_SUPORTADOS.find((tipo) => tipoMinusculo?.startsWith(tipo)) || null;
}
// Mesmo limite documentado pela Anthropic pra imagem em base64 — mas o
// limite é sobre o tamanho JÁ CODIFICADO em base64, que fica exatamente
// 4/3 maior que o arquivo bruto (3 bytes brutos viram 4 caracteres base64).
// Checar o buffer bruto direto contra 5MB deixaria passar arquivo que vira
// maior que 5MB depois de codificado — por isso o limite aqui já é abaixo
// do real, calculado de trás pra frente a partir do tamanho que o base64
// vai dar.
const TAMANHO_MAX_IMAGEM_BYTES = Math.floor((5 * 1024 * 1024) / (4 / 3));

// Baixa a foto e repassa pro mesmo handler do texto, como um bloco de
// imagem (base64) — a IA (Claude) interpreta imagem nativamente, sem
// precisar de nenhum serviço de transcrição como no áudio. "legenda" é o
// texto que o cliente escreveu junto da foto (pode não ter nenhuma).
// Quando a imagem falha (download, tipo não suportado, tamanho), sempre
// inclui uma nota factual avisando que uma foto foi tentada e não abriu —
// tanto quando não há legenda nenhuma (senão a IA nunca saberia que uma
// mensagem chegou, e o cliente ficaria sem resposta) quanto quando há
// legenda (senão a IA responderia só o texto, sem noção nenhuma de que uma
// foto também foi enviada e falhou). A nota é só uma frase factual, sem
// instrução imperativa pro modelo — a regra FOTOS no prompt já ensina como
// reagir, e isso também evita que o painel admin (que mostra esse texto
// como se fosse o cliente escrevendo) fique com instrução de sistema
// aparecendo como fala do cliente.
function enfileirarAposFalhaDeImagem(telefone, legenda, motivo) {
  const nota = `[o cliente tentou enviar uma foto, mas não foi possível abrir: ${motivo}]`;
  const texto = legenda ? `${legenda}\n${nota}` : nota;
  enfileirarMensagemRecebida(telefone, texto, telefone);
}

async function processarImagemRecebida(telefone, mediaId, legenda) {
  // Reserva a vaga de forma SÍNCRONA, antes de qualquer await (ver
  // reservarVagaImagem) — garante que, mesmo que a Meta mande várias fotos
  // no mesmo payload de webhook (processadas em sequência sem esperar o
  // download de cada uma), a 5ª chamada já vê as 4 reservas anteriores e
  // nem começa a baixar.
  if (!reservarVagaImagem(telefone, telefone)) {
    console.warn(`[whatsapp-oficial] imagem de ${telefone} ignorada sem baixar — limite de ${MAX_IMAGENS_POR_RODADA} por rodada já atingido.`);
    enfileirarAposFalhaDeImagem(telefone, legenda, 'limite de fotos por mensagem atingido');
    return;
  }
  // Imagem inválida ou com falha de download não pode derrubar a legenda
  // junto — se o cliente escreveu uma pergunta real junto da foto (ex.:
  // "isso veio errado, dá pra trocar?"), ela ainda precisa chegar na IA
  // mesmo sem a imagem, senão o cliente manda uma mensagem de verdade e não
  // recebe resposta nenhuma. Por isso o try/catch envolve só o download —
  // qualquer caminho de saída (sucesso, validação falhou, exceção) sempre
  // passa por enfileirarAposFalhaDeImagem antes de retornar (a vaga já
  // reservada simplesmente fica sem uso nesses casos, não é devolvida —
  // tentar devolver depois de um await reabriria a mesma corrida que essa
  // reserva existe pra evitar).
  let buffer, mimeType;
  try {
    ({ buffer, mimeType } = await baixarMidiaWhatsApp(mediaId));
  } catch (err) {
    console.error(`[whatsapp-oficial] falha ao baixar imagem de ${telefone}:`, err.message, '— imagem ignorada.');
    enfileirarAposFalhaDeImagem(telefone, legenda, 'falha ao baixar do WhatsApp');
    return;
  }
  const tipoNormalizado = normalizarTipoImagem(mimeType);
  if (!tipoNormalizado) {
    console.warn(`[whatsapp-oficial] imagem de ${telefone} com tipo não suportado (${mimeType}) — imagem ignorada.`);
    enfileirarAposFalhaDeImagem(telefone, legenda, 'formato de imagem não suportado');
    return;
  }
  if (buffer.length > TAMANHO_MAX_IMAGEM_BYTES) {
    console.warn(`[whatsapp-oficial] imagem de ${telefone} grande demais (${buffer.length} bytes) — imagem ignorada.`);
    enfileirarAposFalhaDeImagem(telefone, legenda, 'arquivo grande demais');
    return;
  }
  console.log(`[whatsapp-oficial] imagem de ${telefone} recebida (${mimeType}, ${buffer.length} bytes)${legenda ? ` com legenda: "${legenda}"` : ' sem legenda'}.`);
  enfileirarMensagemRecebida(telefone, legenda || '', telefone, { base64: buffer.toString('base64'), mediaType: tipoNormalizado });
}

// A Meta garante entrega "pelo menos uma vez" — o mesmo evento pode chegar
// duplicado nesse webhook (reenvio por timeout, retry de rede etc.). Sem
// filtrar pelo id da mensagem, uma reentrega faria a IA responder de novo
// pra algo que o cliente já recebeu resposta. Cache em memória (não precisa
// sobreviver a restart: reentrega da Meta acontece em minutos, não em dias).
const mensagensProcessadas = new Map(); // msg.id -> timestamp
const JANELA_DEDUP_MS = 10 * 60 * 1000;

function jaProcessada(msgId) {
  const agora = Date.now();
  for (const [id, ts] of mensagensProcessadas) {
    if (agora - ts > JANELA_DEDUP_MS) mensagensProcessadas.delete(id);
  }
  if (mensagensProcessadas.has(msgId)) return true;
  mensagensProcessadas.set(msgId, agora);
  return false;
}

function tratarMensagemRecebida(msg) {
  const telefone = msg.from;
  if (msg.type === 'text' && msg.text?.body) {
    if (!handlerMensagem) return;
    enfileirarMensagemRecebida(telefone, msg.text.body, telefone);
  } else if (msg.type === 'audio' && msg.audio?.id) {
    processarAudioRecebido(telefone, msg.audio.id).catch((err) => {
      console.error('[whatsapp-oficial] erro ao processar áudio recebido:', err.message);
    });
  } else if (msg.type === 'image' && msg.image?.id) {
    processarImagemRecebida(telefone, msg.image.id, msg.image.caption).catch((err) => {
      console.error('[whatsapp-oficial] erro ao processar imagem recebida:', err.message);
    });
  } else if (msg.type === 'video' && msg.video?.id) {
    processarVideoRecebido(telefone, msg.video.id, msg.video.caption).catch((err) => {
      console.error('[whatsapp-oficial] erro ao processar vídeo recebido:', err.message);
    });
  } else if (msg.type === 'document' && msg.document?.id) {
    processarDocumentoRecebido(telefone, msg.document).catch((err) => {
      console.error('[whatsapp-oficial] erro ao processar documento recebido:', err.message);
    });
  } else if (msg.type === 'button' && msg.button?.text) {
    // Clique em botão de resposta rápida de template -- vale como texto.
    enfileirarMensagemRecebida(telefone, msg.button.text, telefone);
  } else if (msg.type === 'interactive') {
    const titulo = msg.interactive?.button_reply?.title || msg.interactive?.list_reply?.title;
    if (titulo) enfileirarMensagemRecebida(telefone, titulo, telefone);
  } else if (msg.type !== 'reaction') {
    // 03/12/2026: localização, figurinha, documento, vídeo, contato etc.
    // eram descartados em silêncio e o cliente ficava sem resposta. A IA
    // recebe uma nota entre colchetes (mesmo padrão da foto que falha)
    // e responde (ex: localização -> pede o CEP). Reação (emoji em cima
    // de uma mensagem) continua ignorada, não pede resposta.
    const notas = {
      location: '[o cliente mandou uma localização no mapa, sem CEP]',
      sticker: '[o cliente mandou uma figurinha]',
      document: `[o cliente mandou um arquivo${msg.document?.filename ? ` (${msg.document.filename})` : ''} que você não consegue abrir por aqui]`,
      video: '[o cliente mandou um vídeo que você não consegue assistir por aqui]',
      contacts: '[o cliente mandou um contato de telefone]'
    };
    // 21/12/2026: guarda o tipo que veio (e o motivo da Meta, quando ela não
    // entrega o conteúdo), pra dar pra saber depois o que o cliente mandou.
    const nota = notas[msg.type] || `[o cliente mandou um tipo de mensagem que você não consegue ver por aqui${descreverTipoIlegivel(msg)}]`;
    const legenda = msg.document?.caption || msg.video?.caption;
    enfileirarMensagemRecebida(telefone, legenda ? `${legenda}\n${nota}` : nota, telefone);
  }
}

// Nome em português do tipo de mensagem que a API não mostra. Quando a Meta
// manda "unsupported", o motivo vem em errors[0] (ex: "ver uma vez", enquete).
const NOMES_TIPOS_ILEGIVEIS = {
  unsupported: 'não suportado pela Meta',
  poll: 'enquete',
  order: 'pedido do catálogo',
  system: 'aviso do sistema',
  ephemeral: 'mensagem temporária',
  request_welcome: 'abertura de conversa',
  interactive: 'botão ou lista sem texto'
};
function descreverTipoIlegivel(msg) {
  const tipo = String(msg?.type || '').slice(0, 40);
  if (!tipo) return '';
  const nome = NOMES_TIPOS_ILEGIVEIS[tipo] || tipo;
  const e = msg.errors?.[0];
  const motivo = e ? [e.error_data?.details, e.title, e.message].find((x) => x && String(x).trim()) : '';
  const extra = motivo ? `: ${String(motivo).replace(/[\[\]\n]/g, ' ').trim().slice(0, 120)}` : '';
  return ` — tipo: ${nome}${e?.code ? ` #${e.code}` : ''}${extra}`;
}

// Guarda se a mensagem chegou e se foi lida (19/12/2026). Os avisos da Meta
// podem vir fora de ordem ou repetidos: cada data só é gravada uma vez, e
// "lida" também vale como "entregue". Quem desliga a confirmação de leitura
// no celular nunca gera o aviso de lida.
async function registrarStatusEnvio(status) {
  if (!poolEntrada || !status?.id || !['delivered', 'read', 'failed'].includes(status.status)) return;
  const segundos = Number(status.timestamp);
  const quando = Number.isFinite(segundos) && segundos > 0 ? new Date(segundos * 1000) : new Date();
  const lido = status.status === 'read' ? quando : null;
  const falhou = status.status === 'failed' ? quando : null;
  const entregue = falhou ? null : quando;
  const erro = falhou ? `#${status.errors?.[0]?.code || '?'} ${status.errors?.[0]?.title || status.errors?.[0]?.message || ''}`.trim().slice(0, 300) : null;
  try {
    await poolEntrada.query(
      `INSERT INTO whatsapp_status_envio (msg_id, entregue_em, lido_em, falhou_em, erro)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (msg_id) DO UPDATE SET
         entregue_em = COALESCE(whatsapp_status_envio.entregue_em, EXCLUDED.entregue_em),
         lido_em = COALESCE(whatsapp_status_envio.lido_em, EXCLUDED.lido_em),
         falhou_em = COALESCE(whatsapp_status_envio.falhou_em, EXCLUDED.falhou_em),
         erro = COALESCE(whatsapp_status_envio.erro, EXCLUDED.erro)`,
      [status.id, entregue, lido, falhou, erro]
    );
  } catch (err) {
    console.error('[whatsapp-oficial] não consegui guardar o status de envio:', err.message);
  }
}

// Chamado pelo POST /webhook-whatsapp (ver server.js) a cada evento que a
// Meta entrega pro número configurado. Processa mensagem de texto, áudio e
// imagem recebida de cliente (ignora reação, documento etc. por enquanto)
// e também loga status de entrega (sent/delivered/read/failed) —
// sem isso a gente nunca saberia se um envio que a API aceitou ("accepted")
// de fato chegou no celular do cliente ou falhou silenciosamente depois.
// Quem mandou a mensagem. Quase sempre vem o telefone ("from"); de quem usa
// nome de usuário pode vir só o BSUID ("from_user_id").
function reconhecer({ telefone, bsuid, contatos }) {
  const contato = (contatos || []).find((c) => bsuid && c.user_id === bsuid);
  const { chave, juntar, salvar } = identificar({ telefone: telefone || contato?.wa_id, bsuid, username: contato?.profile?.username });
  guardarIdentidade({ juntar, salvar });
  return chave;
}

function guardarIdentidade({ juntar, salvar }) {
  // Nas filas das duas conversas: nenhuma resposta sai no meio da junção.
  const tarefa = juntar
    ? executarEmFilaPorTelefone(juntar.para, () => executarEmFilaPorTelefone(juntar.de, () => juntarConversas(juntar)))
    : salvar && salvarIdentidade(salvar);
  if (tarefa) tarefa.catch((err) => avisarSentry(`WhatsApp: não consegui guardar quem é o cliente: ${err.message}`));
}

function avisarSentry(mensagem, extra) {
  console.error(`[whatsapp-oficial] ${mensagem}`);
  try {
    require('@sentry/node').captureMessage(mensagem, { level: 'warning', extra });
  } catch (_) { /* Sentry indisponível não pode quebrar o webhook */ }
}

// Ao subir, espera carregar quem é quem: sem isso, uma mensagem só com BSUID de
// cliente conhecido abriria uma conversa nova.
let carregandoIdentidades = null;
function processarWebhookRecebido(body) {
  if (!carregandoIdentidades) return processarEventos(body);
  return carregandoIdentidades.then(() => processarEventos(body)).catch((err) => avisarSentry(`WhatsApp: erro ao processar webhook: ${err.message}`));
}

function processarEventos(body) {
  const entradas = body?.entry || [];
  for (const entrada of entradas) {
    for (const mudanca of entrada.changes || []) {
      const valor = mudanca.value;

      for (const status of valor?.statuses || []) {
        registrarStatusEnvio(status);
        const quem = status.recipient_id || status.recipient_user_id;
        // O aviso de entrega também traz telefone e BSUID juntos: guarda o par
        // mesmo de quem ainda não respondeu.
        const contato = (valor.contacts || []).find((c) => c.user_id && c.user_id === status.recipient_user_id);
        if (contato?.wa_id && status.recipient_type !== 'group') reconhecer({ telefone: contato.wa_id, bsuid: contato.user_id, contatos: valor.contacts });
        if (status.status === 'failed') {
          const erro = status.errors?.[0];
          console.error(`[whatsapp-oficial] ENTREGA FALHOU pra ${quem}: (#${erro?.code}) ${erro?.title || erro?.message || 'sem detalhe'}`);
          // 08/12/2026: antes ficava só no log -- um template rejeitado pela
          // Meta (ex.: limite de Marketing por pessoa) passava despercebido.
          try {
            require('@sentry/node').captureMessage(`WhatsApp: entrega falhou (#${erro?.code}) ${erro?.title || erro?.message || ''}`.trim(), {
              level: 'warning', extra: { recipient: quem, msgId: status.id, erro }
            });
          } catch (_) { /* Sentry indisponível não pode quebrar o webhook */ }
        } else {
          console.log(`[whatsapp-oficial] status "${status.status}" pra ${quem} (msg ${status.id}).`);
        }
      }

      for (const msg of valor?.messages || []) {
        // Cliente trocou de número: é aviso da Meta, não é mensagem dele.
        if (msg.type === 'system') {
          const troca = trocaDeIdentidade(msg.system);
          if (troca) guardarIdentidade(troca);
          continue;
        }
        msg.from = reconhecer({ telefone: msg.from, bsuid: msg.from_user_id, contatos: valor.contacts });
        if (!msg.from) {
          avisarSentry('WhatsApp: mensagem sem telefone e sem BSUID, não dá pra responder.', { msgId: msg.id, tipo: msg.type });
          continue;
        }
        if (msg.id && jaProcessada(msg.id)) {
          console.log(`[whatsapp-oficial] mensagem ${msg.id} já processada (reentrega da Meta) — ignorada.`);
          continue;
        }
        if (msg.type !== 'reaction') registrarEntrada(msg);
        tratarMensagemRecebida(msg);
      }
    }
  }
}

function getStatusConexao() {
  return (process.env.WHATSAPP_TOKEN && process.env.WHATSAPP_WABA_ID) ? 'conectado' : 'desconectado';
}

module.exports = {
  descreverTipoIlegivel,
  enviarMensagemWhatsApp,
  enviarImagemWhatsApp,
  enviarTemplateWhatsApp,
  textoDoTemplateWhatsApp,
  templateAprovadoWhatsApp,
  definirHandlerMensagem,
  retomarMensagensPerdidas,
  processarWebhookRecebido,
  getStatusConexao,
  // Exportado pra server.js também serializar escritas que tocam o
  // histórico de um cliente por fora da rodada normal da IA (ver o repasse
  // da resposta do dono numa escalação, em responderClientePendente) — sem
  // isso, essa escrita roda sob a fila do número do DONO, não a do cliente
  // de verdade, e pode intercalar com uma rodada da IA pra esse mesmo
  // cliente em andamento ao mesmo tempo.
  executarEmFilaPorTelefone,
  // Compatibilidade com a interface antiga (da conexão via Baileys, já
  // removida) — a API oficial não tem QR code nem "conectar"/"desconectar"
  // de verdade, é tudo configuração por variável de ambiente, então essas
  // funções viram no-op.
  iniciarWhatsApp: async (pool) => {
    poolEntrada = pool;
    carregandoIdentidades = carregarIdentidades(pool)
      .catch((err) => avisarSentry(`WhatsApp: não consegui carregar quem é quem: ${err.message}`))
      .then(() => { carregandoIdentidades = null; });
    // Espera 3 min: numa publicação o servidor antigo ainda pode estar
    // terminando de responder, e retomar cedo demais responderia em dobro.
    setTimeout(retomarMensagensPerdidas, 3 * 60 * 1000);
  },
  desconectarWhatsApp: async () => {},
  getQrAtual: () => null,
  getUltimoMotivoQueda: () => null
};
