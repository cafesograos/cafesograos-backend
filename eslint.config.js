// Checagem automática de nomes (roda nos testes do GitHub): acusa qualquer
// função ou variável usada sem existir no arquivo. Importante depois de
// dividir o server.js em vários arquivos — um nome esquecido no caminho só
// daria erro na hora em que o cliente usasse aquela parte do sistema.
const globais = Object.fromEntries([
  'require', 'module', 'exports', 'process', 'console', 'Buffer', '__dirname', '__filename', 'global',
  'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'setImmediate', 'queueMicrotask', 'structuredClone',
  'URL', 'URLSearchParams', 'fetch', 'AbortController', 'AbortSignal', 'TextEncoder', 'TextDecoder',
  'FormData', 'Blob', 'Response', 'Headers', 'Request'
].map((n) => [n, 'readonly']));

module.exports = [
  { ignores: ['node_modules/**', 'public/**'] },
  {
    files: ['**/*.js'],
    languageOptions: { ecmaVersion: 2024, sourceType: 'commonjs', globals: globais },
    rules: { 'no-undef': 'error' }
  }
];
