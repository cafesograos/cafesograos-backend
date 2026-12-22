// Depois da divisão do server.js: confere que todo nome que um arquivo pega
// de outro (const { x } = require('./outro')) existe de verdade lá. A
// checagem de nomes (eslint) não pega isso — um nome que faltasse viraria
// "undefined" e só quebraria quando o cliente usasse aquela parte.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

test('todo nome importado entre os arquivos do servidor existe', () => {
  process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://ninguem@127.0.0.1:1/nada?sslmode=disable';
  require('../server');
  const raiz = path.join(__dirname, '..');
  const faltando = [];
  for (const arquivo of fs.readdirSync(raiz).filter((f) => f.endsWith('.js'))) {
    const texto = fs.readFileSync(path.join(raiz, arquivo), 'utf8');
    for (const m of texto.matchAll(/^const \{([^}]*)\} = require\('\.\/([\w-]+)'\);$/gm)) {
      const mod = require(path.join(raiz, m[2]));
      for (const parte of m[1].split(',')) {
        const chave = parte.split(':')[0].trim();
        if (chave && mod[chave] === undefined) faltando.push(`${arquivo}: ${chave} de ${m[2]}.js`);
      }
    }
  }
  assert.deepEqual(faltando, []);
});
