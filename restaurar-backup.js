// Restaura um backup diário (backup.js) num banco Postgres VAZIO.
// Criado em 21/12/2026, no ensaio do backup: até então o backup abria, mas
// não havia como colocar os dados de volta num banco.
//
// Uso (DATABASE_URL = o banco NOVO e vazio, nunca o de produção):
//   DATABASE_URL=<banco vazio> BACKUP_ENCRYPTION_KEY=<chave> node restaurar-backup.js backup-cafesograos-AAAA-MM-DD.json.gz.enc
// Também aceita o .json já aberto pelo decrypt-backup.js (aí não precisa da chave).
//
// O que faz:
//  1. Se recusa a rodar se o banco já tem pedidos, contatos ou conversas
//     (proteção contra apontar pra produção por engano).
//  2. Cria as tabelas do jeito que o servidor cria (initDb do db.js).
//  3. Copia cada tabela do backup, só as colunas que existem no banco, tudo
//     numa transação só: ou volta tudo, ou nada.
//  4. Acerta os contadores de id (o próximo pedido continua a numeração).
//  5. Confere se a quantidade de linhas bate com o backup.
// Fotos e vídeos de reclamação vêm em e-mails separados e não entram aqui.
const fs = require('fs');
const zlib = require('zlib');
const crypto = require('crypto');

// Nome antigo (até 21/12/2026) da parte das conversas: só as de reclamação.
const NOMES_ANTIGOS = { whatsapp_mensagens_reclamacoes: 'whatsapp_mensagens' };
const TABELAS_QUE_PRECISAM_ESTAR_VAZIAS = ['orders', 'leads', 'whatsapp_mensagens'];

function lerBackup(arquivo, chaveHex) {
  const dados = fs.readFileSync(arquivo);
  if (/\.json$/i.test(arquivo)) return JSON.parse(dados.toString('utf8'));
  if (!chaveHex) throw new Error('arquivo criptografado: defina BACKUP_ENCRYPTION_KEY');
  const decifra = crypto.createDecipheriv('aes-256-gcm', Buffer.from(chaveHex, 'hex'), dados.subarray(0, 12));
  decifra.setAuthTag(dados.subarray(12, 28));
  const gzip = Buffer.concat([decifra.update(dados.subarray(28)), decifra.final()]);
  return JSON.parse(zlib.gunzipSync(gzip).toString('utf8'));
}

// jsonb/json precisam ir como texto JSON; o resto o driver converte sozinho.
function valorParaColuna(valor, tipo) {
  if (valor === null || valor === undefined) return null;
  if (tipo === 'json' || tipo === 'jsonb') return JSON.stringify(valor);
  return valor;
}

async function conferirBancoVazio(pool) {
  for (const tabela of TABELAS_QUE_PRECISAM_ESTAR_VAZIAS) {
    const { rows } = await pool.query(`SELECT to_regclass($1) AS existe`, [`public.${tabela}`]);
    if (!rows[0].existe) continue;
    const { rows: n } = await pool.query(`SELECT count(*)::int AS n FROM "${tabela}"`);
    if (n[0].n > 0) throw new Error(`o banco de destino já tem dados em "${tabela}" (${n[0].n} linhas). Restaure só num banco novo e vazio.`);
  }
}

async function restaurar(pool, backup, { log = console.log } = {}) {
  await conferirBancoVazio(pool);

  const tabelasBackup = {};
  for (const [nome, linhas] of Object.entries(backup.tabelas || {})) {
    tabelasBackup[NOMES_ANTIGOS[nome] || nome] = linhas;
  }

  const cliente = await pool.connect();
  const resultado = [];
  try {
    await cliente.query('BEGIN');
    for (const [tabela, linhas] of Object.entries(tabelasBackup)) {
      const { rows: colunas } = await cliente.query(
        `SELECT column_name, data_type, column_default FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = $1`, [tabela]
      );
      if (!colunas.length) { resultado.push({ tabela, aviso: 'não existe no banco novo, ficou de fora', backup: linhas.length }); continue; }
      const tipos = new Map(colunas.map((c) => [c.column_name, c.data_type]));
      // initDb pode ter criado linhas padrão (ex: textos do painel): o backup manda.
      await cliente.query(`DELETE FROM "${tabela}"`);
      const ignoradas = new Set();
      for (const linha of linhas) {
        const cols = Object.keys(linha).filter((k) => {
          if (tipos.has(k)) return true;
          ignoradas.add(k);
          return false;
        });
        if (!cols.length) continue;
        const valores = cols.map((k) => valorParaColuna(linha[k], tipos.get(k)));
        await cliente.query(
          `INSERT INTO "${tabela}" (${cols.map((k) => `"${k}"`).join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})`,
          valores
        );
      }
      // Contador de id: o próximo registro continua depois do maior id restaurado.
      for (const c of colunas.filter((c) => /nextval\(/.test(c.column_default || ''))) {
        await cliente.query(
          `SELECT setval(pg_get_serial_sequence($1, $2), GREATEST(COALESCE((SELECT MAX("${c.column_name}") FROM "${tabela}"), 0), 1), (SELECT COUNT(*) > 0 FROM "${tabela}"))`,
          [`public.${tabela}`, c.column_name]
        );
      }
      const { rows: n } = await cliente.query(`SELECT count(*)::int AS n FROM "${tabela}"`);
      resultado.push({ tabela, backup: linhas.length, restauradas: n[0].n, colunasIgnoradas: [...ignoradas] });
    }
    const errado = resultado.filter((r) => r.restauradas !== undefined && r.restauradas !== r.backup);
    if (errado.length) throw new Error(`quantidade não bate em: ${errado.map((r) => `${r.tabela} (${r.restauradas}/${r.backup})`).join(', ')}`);
    await cliente.query('COMMIT');
  } catch (err) {
    await cliente.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    cliente.release();
  }
  for (const r of resultado) {
    log(r.aviso
      ? `- ${r.tabela}: ${r.aviso} (${r.backup} linhas no backup)`
      : `- ${r.tabela}: ${r.restauradas} de ${r.backup} linhas${r.colunasIgnoradas.length ? ` (colunas que o banco novo não tem: ${r.colunasIgnoradas.join(', ')})` : ''}`);
  }
  return resultado;
}

module.exports = { restaurar, conferirBancoVazio, lerBackup, valorParaColuna };

if (require.main === module) {
  (async () => {
    const arquivo = process.argv[2];
    if (!arquivo || !process.env.DATABASE_URL) {
      console.error('Uso: DATABASE_URL=<banco vazio> BACKUP_ENCRYPTION_KEY=<chave> node restaurar-backup.js <arquivo.json.gz.enc | arquivo.json>');
      process.exit(1);
    }
    const backup = lerBackup(arquivo, process.env.BACKUP_ENCRYPTION_KEY);
    console.log(`Backup de ${backup.geradoEm}. Criando as tabelas...`);
    const { pool, initDb } = require('./db');
    await conferirBancoVazio(pool); // antes de criar qualquer coisa no banco
    await initDb();
    await restaurar(pool, backup);
    console.log('Restauração concluída e conferida.');
    await pool.end();
  })().catch((err) => {
    console.error('Restauração NÃO feita (nada foi gravado):', err.message);
    process.exit(1);
  });
}
