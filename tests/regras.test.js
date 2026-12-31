// Regras de negócio que mexem com dinheiro, cadastro e mensagem ao cliente.
// Roda com: npm test (sem banco, sem internet, sem nenhuma chave).
const { test } = require('node:test');
const assert = require('node:assert/strict');

delete process.env.DATABASE_URL;
const s = require('../server');
const { PRODUCTS } = require('../products');

// Roda fn com o "agora" do servidor fixado numa data (horário de Brasília).
function emData(iso, fn) {
  const original = Date.now;
  Date.now = () => Date.parse(iso);
  try { return fn(); } finally { Date.now = original; }
}
const DEZEMBRO = '2026-12-15T12:00:00-03:00';

test('frete grátis fora da Black Friday: Araraquara R$100, Sul/Sudeste R$120, Brasil R$500', () => {
  emData(DEZEMBRO, () => {
    assert.equal(s.blackFridayAtiva(), false);
    // Araraquara (14800 a 14814)
    assert.equal(s.freteGratisParaCep('14800-000', 99.99), false);
    assert.equal(s.freteGratisParaCep('14800-000', 100), true);
    assert.equal(s.freteGratisParaCep('14814-999', 100), true);
    // Ibaté (14815) já é "resto do Sul/Sudeste"
    assert.equal(s.freteGratisParaCep('14815-000', 100), false);
    assert.equal(s.freteGratisParaCep('14815-000', 120), true);
    // São Paulo capital
    assert.equal(s.freteGratisParaCep('01310-100', 119.99), false);
    assert.equal(s.freteGratisParaCep('01310-100', 120), true);
    // Rio de Janeiro (fora de SP, mas Sudeste — decisão do dono em 22/12/2026 baixou de R$500 pra R$120)
    assert.equal(s.freteGratisParaCep('20040-000', 119.99), false);
    assert.equal(s.freteGratisParaCep('20040-000', 120), true);
    // Minas Gerais (Sudeste)
    assert.equal(s.freteGratisParaCep('30130-000', 120), true);
    // Paraná (Sul)
    assert.equal(s.freteGratisParaCep('80010-000', 120), true);
    // Rio Grande do Sul (Sul)
    assert.equal(s.freteGratisParaCep('90010-000', 120), true);
    // Bahia (fora do Sul/Sudeste): continua precisando de R$500
    assert.equal(s.freteGratisParaCep('40010-000', 499.99), false);
    assert.equal(s.freteGratisParaCep('40010-000', 500), true);
    // CEP incompleto conta como Brasil (o maior limite)
    assert.equal(s.limiteFreteGratisParaCep('148'), 500);
  });
});

test('frete grátis depois do Natal: Sul/Sudeste perde o R$120, só São Paulo mantém R$300 (decisão do dono, 23/12/2026)', () => {
  emData('2026-12-26T00:00:00-03:00', () => {
    // Araraquara continua R$100, sem mudança
    assert.equal(s.freteGratisParaCep('14800-000', 100), true);
    // São Paulo capital: volta a R$300 (era R$120 até o Natal)
    assert.equal(s.freteGratisParaCep('01310-100', 299.99), false);
    assert.equal(s.freteGratisParaCep('01310-100', 300), true);
    // Rio de Janeiro (Sudeste, fora de SP): perde o limite próprio e cai pro Brasil inteiro, R$500
    assert.equal(s.freteGratisParaCep('20040-000', 120), false);
    assert.equal(s.freteGratisParaCep('20040-000', 499.99), false);
    assert.equal(s.freteGratisParaCep('20040-000', 500), true);
    // Paraná (Sul, fora de SP): mesma coisa
    assert.equal(s.freteGratisParaCep('80010-000', 120), false);
    assert.equal(s.freteGratisParaCep('80010-000', 500), true);
  });
  // Um instante antes da virada ainda vale a regra de Natal (R$120 no Rio)
  emData('2026-12-25T23:59:59-03:00', () => {
    assert.equal(s.freteGratisParaCep('20040-000', 120), true);
  });
});

test('Black Friday: fases pelas datas aprovadas', () => {
  assert.equal(emData('2026-11-26T23:59:59-03:00', s.blackFridayFase), 'antes');
  assert.equal(emData('2026-11-27T00:00:00-03:00', s.blackFridayFase), 'ativo');
  assert.equal(emData('2026-11-29T23:59:59-03:00', s.blackFridayFase), 'ativo');
  assert.equal(emData('2026-11-30T01:00:00-03:00', s.blackFridayFase), 'prorrogacao');
  assert.equal(emData('2026-11-30T02:00:01-03:00', s.blackFridayFase), 'depois');
  assert.equal(emData(DEZEMBRO, s.blackFridayFase), 'depois');
});

test('Black Friday: copo de R$150 a R$170, frete a partir de R$170, os dois a partir de R$300', () => {
  const b = s.blackFridayBeneficios;
  assert.deepEqual(b(149.99), { copo: false, freteGratis: false });
  assert.deepEqual(b(150), { copo: true, freteGratis: false });
  assert.deepEqual(b(149.99999999999997), { copo: true, freteGratis: false }); // soma com erro de arredondamento
  assert.deepEqual(b(169.99), { copo: true, freteGratis: false });
  assert.deepEqual(b(170), { copo: false, freteGratis: true });
  assert.deepEqual(b(299.99), { copo: false, freteGratis: true });
  assert.deepEqual(b(300), { copo: true, freteGratis: true });
  // durante a Black, R$170 dá frete grátis em qualquer CEP
  emData('2026-11-28T12:00:00-03:00', () => {
    assert.equal(s.freteGratisParaCep('20040-000', 170), true);
    assert.equal(s.freteGratisParaCep('20040-000', 169.99), false);
  });
});

test('subtotal com desconto soma cada item já arredondado', () => {
  assert.equal(s.subtotalComDescontoAplicado([{ unit_price: 18.04, quantity: 3 }, { unit_price: 0.1, quantity: 3 }]), 54.42);
  assert.equal(s.subtotalComDescontoAplicado([]), 0);
});

test('Copo de brinde: entra a partir de R$150 (sem banco, estoque sempre cheio)', async () => {
  // Sem DATABASE_URL (topo do arquivo), copoBrindeEstoqueRestante() cai no
  // caminho "sem banco" e devolve o estoqueMax inteiro -- então este teste
  // só confere o limiar de valor, não o esgotamento de estoque (isso
  // precisaria de um banco de teste de verdade).
  const { produto: p1 } = await s.copoBrindeParaSubtotal(149.99);
  assert.equal(p1, null);
  const { produto: p2, pesoExtraKg } = await s.copoBrindeParaSubtotal(150);
  assert.equal(p2.id, 'copinho-brinde');
  assert.equal(pesoExtraKg, 0.1); // 100g
  // Erro de arredondamento (ex.: 3 parcelas de 49,996666...) não pode
  // acidentalmente passar nem acidentalmente barrar o limiar de R$150.
  const { produto: p3 } = await s.copoBrindeParaSubtotal(149.999999999999997);
  assert.equal(p3.id, 'copinho-brinde');
  const { produto: p4 } = await s.copoBrindeParaSubtotal(0);
  assert.equal(p4, null);
});

test('pagamento só aprova se o valor cobrado bate com o total do pedido', () => {
  assert.equal(s.valorPagoBateComTotal({ amount: 5500 }, 55), true);
  assert.equal(s.valorPagoBateComTotal({ amount: 5500 }, '55.00'), true);
  assert.equal(s.valorPagoBateComTotal({ amount: 5499 }, 55), false);
  assert.equal(s.valorPagoBateComTotal({ amount: 5501 }, 55), false);
  assert.equal(s.valorPagoBateComTotal({ amount: 1 }, 55), false);
  assert.equal(s.valorPagoBateComTotal({ amount: 7048 }, '70.48'), true);
  assert.equal(s.valorPagoBateComTotal({ amount: 1999 }, 19.99), true);
});

test('CPF, CNPJ e passaporte', () => {
  assert.equal(s.cpfValido('529.982.247-25'), true);
  assert.equal(s.cpfValido('529.982.247-26'), false);
  assert.equal(s.cpfValido('111.111.111-11'), false);
  assert.equal(s.cpfValido('123'), false);
  assert.equal(s.cnpjValido('11.222.333/0001-81'), true);
  assert.equal(s.cnpjValido('11.222.333/0001-82'), false);
  assert.equal(s.documentoValido('52998224725'), true);
  assert.equal(s.documentoValido('11111111111'), false);
  assert.equal(s.documentoValido('X12345'), true); // passaporte
  // CPF com um número faltando não pode ser aceito como "passaporte" só
  // porque deu 10 dígitos em vez de 11 (varredura 31/12/2026, item 4).
  assert.equal(s.documentoValido('5299822472'), false);
  assert.equal(s.documentoValido('529982247250'), false);
  assert.equal(s.documentoNormalizado('529.982.247-25'), '52998224725');
  assert.equal(s.documentoNormalizado(' ab123456 '), 'AB123456');
});

test('telefone vai pra InfinitePay sem o 55 duplicado', () => {
  assert.equal(s.telefoneParaE164('+55 16 99762-2714'), '+5516997622714');
  assert.equal(s.telefoneParaE164('16997622714'), '+5516997622714');
  assert.equal(s.telefoneParaE164('5516997622714'), '+5516997622714');
  assert.equal(s.telefoneParaE164('(16) 3333-4444'), '+551633334444');
  assert.equal(s.telefoneParaE164('997622714'), null);
});

test('nome nas mensagens: só primeiro nome de gente, senão "Oi, tudo bem?"', () => {
  const n = s.nomeParaMensagem;
  assert.equal(n('ana maria'), 'Ana');
  assert.equal(n('ALBERTO SADALLA'), 'Alberto');
  assert.equal(n('joão pedro'), 'João');
  for (const ruim of ['Conjunto D , Rua 3', 'Rua das Flores 10', 'cliente', 'LVRegina', 'jo', 'maria@gmail.com', '', null, 'Café Bom Dia', 'Sr. Carlos']) {
    assert.equal(n(ruim), s.SEM_NOME, `"${ruim}" deveria virar sem nome`);
  }
});

test('todo modelo com nome tem a cópia sem nome', () => {
  // A boas-vindas v4 usa de propósito a cópia já aprovada da v3.
  const { boas_vindas_alberto_v4: copiaV4, ...outros } = s.TEMPLATES_SEM_NOME;
  assert.equal(copiaV4, outros.boas_vindas_alberto_v3);
  const copias = Object.values(outros);
  assert.ok(copias.length >= 10);
  assert.equal(new Set(copias).size, copias.length);
  for (const c of copias) assert.match(c, /_sem_nome_v\d+$/);
});

test('depois do login só volta pra página interna (nunca pra outro site)', () => {
  assert.equal(s.destinoSeguro('/admin/pedidos'), '/admin/pedidos');
  assert.equal(s.destinoSeguro('/admin/pedidos?x=1'), '/admin/pedidos?x=1');
  for (const ruim of ['//evil.com', '/\\evil.com', 'https://evil.com', '', undefined]) {
    assert.equal(s.destinoSeguro(ruim), '/admin');
  }
});

test('catálogo: ids únicos, preço válido e os produtos de brinde existem', () => {
  const ids = PRODUCTS.map((p) => p.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const p of PRODUCTS) {
    assert.ok(typeof p.preco === 'number' && p.preco >= 0, `preço inválido em ${p.id}`);
    if (p.pesoGramas !== undefined) assert.ok(p.pesoGramas > 0, `peso inválido em ${p.id}`);
  }
  assert.ok(ids.includes('copo-termico-350'), 'copo da Black Friday sumiu do catálogo');
  assert.ok(ids.includes('drip-coffee-caixa-10'), 'Drip Coffee do brinde sumiu do catálogo');
});

test('celular que o WhatsApp manda sem o 9 vira o mesmo número do site', () => {
  const { comNonoDigito } = require('../telefone');
  const { telefoneParaE164 } = require('../regras');
  assert.equal(comNonoDigito('553488887777'), '5534988887777');
  assert.equal(comNonoDigito('5534988887777'), '5534988887777');
  assert.equal(comNonoDigito('551633334444'), '551633334444'); // fixo
  assert.equal(comNonoDigito('41791234567'), '41791234567'); // Suíça
  assert.equal(telefoneParaE164('(34) 8888-7777'), '+5534988887777');
  assert.equal(telefoneParaE164('(16) 3333-4444'), '+551633334444');
});

test('mensagem que chega sem o 9 entra no sistema já com o 9', () => {
  const { processarWebhookRecebido } = require('../whatsapp-oficial');
  // Reação não dispara resposta: serve pra passar pela entrada sem esperar a IA.
  const msg = { from: '553488887777', id: 'wamid.teste-nono', type: 'reaction', reaction: { emoji: '👍' } };
  processarWebhookRecebido({ entry: [{ changes: [{ value: { messages: [msg] } }] }] });
  assert.equal(msg.from, '5534988887777');
});
