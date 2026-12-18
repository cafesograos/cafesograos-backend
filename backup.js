const zlib = require('zlib');
const crypto = require('crypto');
const { enviarEmail } = require('./email');

const RESEND_API_KEY = process.env.RESEND_API_KEY;
const NOTIFY_EMAIL = process.env.NOTIFY_EMAIL || 'alberto.adm@cafesograos.com';
const BACKUP_ENCRYPTION_KEY = process.env.BACKUP_ENCRYPTION_KEY;

// Tabelas com dado de negócio (pedidos, avaliações, cupons, leads, contatos
// já identificados pelo WhatsApp). Fora melhorenvio_tokens de propósito: é
// credencial, não dado — se precisar, se reobtém reautorizando o OAuth, e
// não faz sentido mandar por e-mail.
const TABELAS_BACKUP = ['orders', 'reviews', 'discounts', 'leads', 'clientes_conhecidos'];

const TELEFONES_COM_CASO = 'SELECT telefone_cliente FROM whatsapp_escalacoes UNION SELECT telefone_cliente FROM whatsapp_trocas_devolucoes';

async function gerarBackupJson(pool) {
  const tabelas = {};
  for (const tabela of TABELAS_BACKUP) {
    const { rows } = await pool.query(`SELECT * FROM ${tabela}`);
    tabelas[tabela] = rows;
  }
  // Fotos, vídeos e áudios vão em e-mails separados (ver
  // enviarMidiasDeReclamacao): juntos aqui, estourariam o limite de tamanho
  // do e-mail e derrubariam o backup inteiro, pedidos incluídos.
  // 18/12/2026, pedido do dono: toda reclamação precisa ter cópia das
  // conversas e das fotos/vídeos, pra a loja se defender se houver processo.
  // Entra no backup criptografado tudo de quem já teve caso passado pro
  // Alberto (whatsapp_escalacoes) ou pro João (whatsapp_trocas_devolucoes).
  try {
    const [esc, trocas, msgs] = await Promise.all([
      pool.query(`SELECT * FROM whatsapp_escalacoes ORDER BY id`),
      pool.query(`SELECT * FROM whatsapp_trocas_devolucoes ORDER BY id`),
      pool.query(`SELECT * FROM whatsapp_mensagens WHERE phone IN (${TELEFONES_COM_CASO}) ORDER BY id`)
    ]);
    tabelas.whatsapp_escalacoes = esc.rows;
    tabelas.whatsapp_trocas_devolucoes = trocas.rows;
    tabelas.whatsapp_mensagens_reclamacoes = msgs.rows;
  } catch (err) {
    console.error('Backup: não consegui incluir as conversas de reclamação:', err.message);
  }
  return { geradoEm: new Date().toISOString(), tabelas };
}

// Criptografa o gzip do backup (AES-256-GCM) antes de anexar no e-mail — o
// backup carrega CPF/passaporte, endereço e telefone de todo mundo que já
// comprou, então não pode ficar legível só por quem tiver acesso à caixa de
// entrada (phishing, encaminhamento por engano, conta do Resend comprometida).
// A chave nunca viaja no e-mail: fica só na variável BACKUP_ENCRYPTION_KEY do
// Railway. Formato do anexo: iv (12 bytes) + authTag (16 bytes) + cifrado.
// Pra abrir um backup antigo, use decrypt-backup.js.
function criptografarBackup(bufferGzip) {
  const chave = Buffer.from(BACKUP_ENCRYPTION_KEY, 'hex');
  const iv = crypto.randomBytes(12);
  const cifra = crypto.createCipheriv('aes-256-gcm', chave, iv);
  const cifrado = Buffer.concat([cifra.update(bufferGzip), cifra.final()]);
  return Buffer.concat([iv, cifra.getAuthTag(), cifrado]);
}

async function enviarBackupPorEmail(pool) {
  if (!RESEND_API_KEY) {
    console.warn('AVISO: RESEND_API_KEY não definido. Backup diário não enviado.');
    return;
  }
  // Nunca manda o backup sem criptografar — prefere pular o backup do dia
  // (e avisar no log) a expor CPF/passaporte/endereço de todo mundo.
  if (!BACKUP_ENCRYPTION_KEY) {
    console.warn('AVISO: BACKUP_ENCRYPTION_KEY não definido. Backup diário não enviado (não manda dado pessoal sem criptografar).');
    return;
  }
  try {
    const backup = await gerarBackupJson(pool);
    const conteudoGzip = zlib.gzipSync(JSON.stringify(backup));
    const conteudoCifrado = criptografarBackup(conteudoGzip);
    const dataArquivo = backup.geradoEm.slice(0, 10);
    const totalLinhas = Object.values(backup.tabelas).reduce((soma, linhas) => soma + linhas.length, 0);

    const resultado = await enviarEmail({
      to: NOTIFY_EMAIL,
      subject: `Backup diário do banco — ${dataArquivo}`,
      html: `<p>Backup automático do banco de dados (${Object.keys(backup.tabelas).join(', ')}), ${totalLinhas} linhas no total. Inclui as conversas de todas as reclamações do WhatsApp; fotos, vídeos e áudios delas vão em e-mails separados.</p><p>Anexo criptografado (AES-256-GCM) — a chave está só na variável <code>BACKUP_ENCRYPTION_KEY</code> do Railway, nunca neste e-mail. Pra abrir, use <code>decrypt-backup.js</code> no repositório do backend.</p>`,
      attachments: [{
        filename: `backup-cafesograos-${dataArquivo}.json.gz.enc`,
        content: conteudoCifrado.toString('base64')
      }]
    });

    if (!resultado.ok) {
      console.error('Erro ao enviar backup diário por e-mail:', resultado.status ?? '(sem status)', resultado.body ?? resultado.motivo ?? '(sem detalhe)');
      return;
    }
    console.log(`Backup diário enviado por e-mail, criptografado (${totalLinhas} linhas, ${dataArquivo}).`);
  } catch (err) {
    avisarFalha('Erro ao gerar/enviar backup diário', err);
  }
}

function avisarFalha(titulo, err) {
  console.error(`${titulo}:`, err.message);
  try { require('@sentry/node').captureException(err, { extra: { etapa: titulo } }); } catch (_) { /* sem Sentry, fica o log */ }
}

// O e-mail aceita até 40 MB já codificado; 18 MB de arquivos dá uns 24 MB.
const LIMITE_MIDIAS_POR_EMAIL = 18 * 1024 * 1024;
function separarEmLotes(arquivos, limite = LIMITE_MIDIAS_POR_EMAIL) {
  const lotes = [];
  let tamanho = 0;
  for (const { id, bytes } of arquivos) {
    if (!lotes.length || tamanho + Number(bytes) > limite) { lotes.push([]); tamanho = 0; }
    lotes[lotes.length - 1].push(id);
    tamanho += Number(bytes);
  }
  return lotes;
}

// Cada arquivo vai uma vez só (backup_em marca o que já foi enviado); se o
// envio falhar, não é marcado e tenta de novo no dia seguinte.
async function enviarMidiasDeReclamacao(pool) {
  if (!RESEND_API_KEY || !BACKUP_ENCRYPTION_KEY) return;
  try {
    const { rows } = await pool.query(
      `SELECT id, length(dados) AS bytes FROM whatsapp_midias
       WHERE backup_em IS NULL AND dados IS NOT NULL AND phone IN (${TELEFONES_COM_CASO}) ORDER BY id`
    );
    const lotes = separarEmLotes(rows).slice(0, 10);
    const geradoEm = new Date().toISOString();
    for (const [i, ids] of lotes.entries()) {
      const { rows: midias } = await pool.query(
        `SELECT id, mensagem_id, phone, mime, encode(dados, 'base64') AS dados_base64, created_at FROM whatsapp_midias WHERE id = ANY($1) ORDER BY id`,
        [ids]
      );
      const conteudo = criptografarBackup(zlib.gzipSync(JSON.stringify({ geradoEm, tabelas: { whatsapp_midias_reclamacoes: midias } })));
      const parte = `${geradoEm.slice(0, 10)}-parte${i + 1}`;
      const resultado = await enviarEmail({
        to: NOTIFY_EMAIL,
        subject: `Backup das reclamações: fotos, vídeos e áudios — ${parte}`,
        html: `<p>${midias.length} arquivo(s) de reclamações do WhatsApp. Guarde este e-mail: cada arquivo é enviado uma vez só.</p><p>Anexo criptografado, abre com <code>decrypt-backup.js</code>, igual ao backup diário.</p>`,
        attachments: [{ filename: `reclamacoes-midias-${parte}.json.gz.enc`, content: conteudo.toString('base64') }]
      });
      if (!resultado.ok) throw new Error(`e-mail não enviado: ${resultado.motivo || 'sem detalhe'}`);
      await pool.query(`UPDATE whatsapp_midias SET backup_em = now() WHERE id = ANY($1)`, [ids]);
      console.log(`Backup de ${midias.length} arquivo(s) de reclamação enviado (${parte}).`);
    }
  } catch (err) {
    avisarFalha('Erro no backup das fotos e vídeos de reclamação', err);
  }
}

// Brasil não tem horário de verão desde 2019, então America/Sao_Paulo é
// sempre UTC-3 — 3h da manhã por lá é sempre 6h UTC, sem precisar de
// biblioteca de fuso horário só pra essa conta.
function agendarBackupDiario(pool) {
  const UM_DIA_MS = 24 * 60 * 60 * 1000;
  const HORA_UTC_DO_BACKUP = 6;

  function proximaExecucaoMs() {
    const agora = new Date();
    const proxima = new Date(Date.UTC(
      agora.getUTCFullYear(), agora.getUTCMonth(), agora.getUTCDate(), HORA_UTC_DO_BACKUP, 0, 0
    ));
    if (proxima <= agora) proxima.setUTCDate(proxima.getUTCDate() + 1);
    return proxima.getTime() - agora.getTime();
  }

  setTimeout(function executarERepetir() {
    const rodar = async () => {
      await enviarBackupPorEmail(pool);
      await enviarMidiasDeReclamacao(pool);
    };
    rodar();
    setInterval(rodar, UM_DIA_MS);
  }, proximaExecucaoMs());
}

module.exports = { agendarBackupDiario, enviarBackupPorEmail, enviarMidiasDeReclamacao, gerarBackupJson, separarEmLotes };
