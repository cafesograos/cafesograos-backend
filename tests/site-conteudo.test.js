// Leitura das páginas do site pela IA do WhatsApp (sem internet: fetch simulado).
const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { PAGINAS, textoDaPagina, consultarSite } = require('../site-conteudo');

const fetchReal = global.fetch;
afterEach(() => { global.fetch = fetchReal; });

test('tira menu, código e carrinho, e deixa o texto da página', () => {
  const html = '<head><title>x</title></head><nav>Menu</nav><script>var a=1</script><h1>Trocas &amp; devoluções</h1><p>7 dias</p><!-- oculto --><h2>Seu carrinho</h2><p>Finalizar compra</p>';
  assert.equal(textoDaPagina(html), 'Trocas & devoluções\n7 dias');
});

test('só lê páginas da lista, nunca um endereço vindo de fora', async () => {
  let chamadas = 0;
  global.fetch = async () => { chamadas++; throw new Error('não devia chamar'); };
  const r = await consultarSite(['https://outro-site.com', '__proto__']);
  assert.equal(chamadas, 0);
  assert.ok(r.every((p) => p.erro && !p.texto));
});

test('guarda a página lida e, com erro, avisa em vez de quebrar', async () => {
  let chamadas = 0;
  global.fetch = async () => { chamadas++; return new Response('<p>Validade e moagem</p>'); };
  await consultarSite(['perguntas_frequentes']);
  const [r] = await consultarSite(['perguntas_frequentes']);
  assert.equal(r.texto, 'Validade e moagem');
  assert.equal(chamadas, 1);
  global.fetch = async () => new Response('x', { status: 500 });
  const [e] = await consultarSite(['trocas']);
  assert.ok(e.erro);
});

test('no máximo 3 páginas por consulta', async () => {
  global.fetch = async () => new Response('<p>ok</p>');
  assert.equal((await consultarSite(Object.keys(PAGINAS))).length, 3);
});

test('e-mail do site sai com o domínio que recebe mensagens', () => {
  assert.equal(textoDaPagina('<p>contato@cafesograos.com.br</p>'), 'contato@cafesograos.com');
});

test('resposta escrita de novo depois da ferramenta não vai em dobro', () => {
  const { juntarTextosDasRodadas } = require('../whatsapp-ia');
  const antes = 'Não encontrei nada sobre certificação orgânica. Posso confirmar com o Alberto e ele te responde por aqui.\n\nVocê procura o orgânico por algum motivo específico?';
  const depois = 'Não encontrei nada sobre certificação orgânica. Já chamei o Alberto pra confirmar e ele te responde por aqui.\n\nVocê procura o orgânico por algum motivo específico?';
  assert.equal(juntarTextosDasRodadas([antes, depois]), depois);
  // Textos diferentes continuam juntos (ex.: apresentação antes de calcular o frete).
  assert.equal(juntarTextosDasRodadas(['Oi! Aqui é do Café Só Grãos 😊', 'O frete fica R$ 20,00.']), 'Oi! Aqui é do Café Só Grãos 😊\nO frete fica R$ 20,00.');
  assert.equal(juntarTextosDasRodadas(['O frete pro CEP 14800000 fica R$ 10,00', '']), 'O frete pro CEP 14800000 fica R$ 10,00');
});
