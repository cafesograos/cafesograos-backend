// Quem é quem no WhatsApp (26/12/2026). Com o nome de usuário, o cliente pode
// esconder o telefone: a Meta manda só o BSUID, um código dele que vale só pra
// nossa empresa (ex: "BR.13491208655302741918").
// https://developers.facebook.com/documentation/business-messaging/whatsapp/business-scoped-user-ids
//
// A conversa é sempre guardada pelo TELEFONE quando ele é conhecido. Enquanto a
// Meta manda os dois juntos, o par BSUID + telefone fica guardado aqui; se um
// dia vier só o BSUID, continua na mesma conversa. Quem nunca mostrou o
// telefone fica pelo BSUID, e as duas conversas viram uma se ele aparecer.

const { comNonoDigito, ehBsuid } = require('./telefone');

let banco = null;
const pessoas = new Map(); // bsuid -> { telefone, username }
const trocados = new Map(); // bsuid antigo -> chave nova (trocou de número)

async function carregarIdentidades(pool) {
  banco = pool;
  if (!pool) return;
  const { rows } = await pool.query('SELECT bsuid, telefone, username FROM whatsapp_identidades');
  for (const r of rows) pessoas.set(r.bsuid, { telefone: r.telefone, username: r.username });
}

// Chave atual da conversa: telefone, se conhecido, ou o próprio BSUID.
function chaveAtual(chave) {
  const atual = trocados.get(chave) || chave;
  return pessoas.get(atual)?.telefone || atual;
}

// Como mostrar o cliente pra uma pessoa (painel e avisos pro dono e pro João).
function rotuloCliente(chave) {
  if (!ehBsuid(chave)) return String(chave || '');
  const username = pessoas.get(chave)?.username;
  return username ? `@${username} (sem telefone)` : 'cliente sem telefone visível';
}

// Guarda o que a Meta contou. Devolve { chave, juntar }: "juntar" vem quando o
// telefone apareceu agora e a conversa feita pelo BSUID precisa ir pra ele.
function identificar({ telefone, bsuid, username }) {
  const tel = telefone ? comNonoDigito(String(telefone)) : null;
  if (!ehBsuid(bsuid)) return { chave: tel, juntar: null };
  const antes = pessoas.get(bsuid);
  const depois = { telefone: tel || antes?.telefone || null, username: username || antes?.username || null };
  const mudou = !antes || antes.telefone !== depois.telefone || antes.username !== depois.username;
  pessoas.set(bsuid, depois);
  const chave = depois.telefone || bsuid;
  const juntar = depois.telefone && antes?.telefone !== depois.telefone ? { de: bsuid, para: depois.telefone, bsuid, ...depois } : null;
  return { chave, juntar, salvar: mudou && !juntar ? { bsuid, ...depois } : null };
}

const SQL_SALVAR = `INSERT INTO whatsapp_identidades (bsuid, telefone, username) VALUES ($1, $2, $3)
  ON CONFLICT (bsuid) DO UPDATE SET telefone = COALESCE(EXCLUDED.telefone, whatsapp_identidades.telefone),
    username = COALESCE(EXCLUDED.username, whatsapp_identidades.username), atualizado_em = now()`;

async function salvarIdentidade({ bsuid, telefone, username }) {
  if (banco) await banco.query(SQL_SALVAR, [bsuid, telefone || null, username || null]);
}

// Passa tudo da conversa "de" pra "para", ou nada (uma transação só).
async function juntarConversas({ de, para, bsuid, telefone, username }) {
  if (!banco || de === para) return;
  const c = await banco.connect();
  try {
    await c.query('BEGIN');
    await c.query(SQL_SALVAR, [bsuid, telefone || null, username || null]);
    // Um lembrete só por pessoa: o que já existe no destino vale.
    await c.query(`DELETE FROM whatsapp_followups WHERE phone = $1 AND enviado_em IS NULL
      AND EXISTS (SELECT 1 FROM whatsapp_followups WHERE phone = $2 AND enviado_em IS NULL)`, [de, para]);
    for (const [tabela, coluna] of [['whatsapp_mensagens', 'phone'], ['whatsapp_midias', 'phone'], ['whatsapp_followups', 'phone'],
      ['whatsapp_escalacoes', 'telefone_cliente'], ['whatsapp_trocas_devolucoes', 'telefone_cliente'], ['whatsapp_entrada', 'telefone'],
      ['orders', 'whatsapp_id']]) {
      await c.query(`UPDATE ${tabela} SET ${coluna} = $2 WHERE ${coluna} = $1`, [de, para]);
    }
    await c.query(`INSERT INTO whatsapp_reclamacoes_resolvidas (telefone, resolvido_em)
      SELECT $2::text, resolvido_em FROM whatsapp_reclamacoes_resolvidas WHERE telefone = $1
      ON CONFLICT (telefone) DO UPDATE SET resolvido_em = GREATEST(whatsapp_reclamacoes_resolvidas.resolvido_em, EXCLUDED.resolvido_em)`, [de, para]);
    // Descadastro e autorização guardam só os 11 últimos dígitos do telefone.
    const curto = ehBsuid(para) ? para : para.replace(/\D/g, '').slice(-11);
    for (const tabela of ['whatsapp_opt_out', 'whatsapp_consentimento_pedido']) {
      await c.query(`INSERT INTO ${tabela} (telefone) SELECT $2::text FROM ${tabela} WHERE telefone = $1 ON CONFLICT (telefone) DO NOTHING`, [de, curto]);
      await c.query(`DELETE FROM ${tabela} WHERE telefone = $1`, [de]);
    }
    await c.query('DELETE FROM whatsapp_reclamacoes_resolvidas WHERE telefone = $1', [de]);
    await c.query('COMMIT');
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    c.release();
  }
}

// Cliente trocou de número: a Meta troca o BSUID e conta qual era o antigo. Se
// a conversa era pelo BSUID, segue no novo. Se era pelo telefone antigo, não
// passa: aquele número pode vir a ser de outra pessoa.
function trocaDeIdentidade(system) {
  const antigo = system?.previous_user_id;
  if (!ehBsuid(antigo) || !ehBsuid(system.user_id) || antigo === system.user_id) return null;
  const antes = pessoas.get(antigo);
  const { chave, juntar, salvar } = identificar({ telefone: system.wa_id, bsuid: system.user_id, username: antes?.username });
  if (antes?.telefone) return { juntar, salvar };
  pessoas.delete(antigo);
  trocados.set(antigo, chave);
  return { juntar: { de: antigo, para: chave, bsuid: system.user_id, ...pessoas.get(system.user_id) }, salvar: null };
}

module.exports = { carregarIdentidades, chaveAtual, rotuloCliente, identificar, salvarIdentidade, juntarConversas, trocaDeIdentidade };
