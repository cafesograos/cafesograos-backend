// Regras do negócio sem tela: frete grátis, Black Friday, CPF/CNPJ, telefone, nomes de cliente, horário comercial.
// (Parte do antigo server.js, dividido em 21/12/2026. O código foi só mudado
// de lugar, sem alteração.)

const { PRODUCTS } = require('./products');
const { comNonoDigito, ehBsuid } = require('./telefone');
const { enviarImagemWhatsApp } = require('./whatsapp-oficial');
const { pool } = require('./db');

const SITE_URL = process.env.SITE_URL || 'https://www.cafesograos.com.br';
// URL pública do próprio backend — usada pro webhook da InfinitePay quando
// não tem um "req" de verdade à mão (ex.: pedido criado pela IA do WhatsApp,
// fora de uma requisição HTTP). RAILWAY_PUBLIC_DOMAIN é injetado sozinho pelo Railway.
const BACKEND_URL = process.env.RAILWAY_PUBLIC_DOMAIN
  ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}`
  : 'https://cafesograos-backend-production.up.railway.app';
// Único ponto de configuração da regra de frete grátis — mudar um valor
// aqui reflete sozinho em /api/config (consumido pelo carrinho e pelos
// textos do site) e em limiteFreteGratisParaCep() (usado no checkout de
// verdade). Decisão do dono em 22/12/2026 ("Quero baixar"): baixou o limite
// do Sul/Sudeste de R$300 pra R$120 (antes só valia pro resto de SP; agora
// inclui também RJ, ES, MG, PR, SC e RS). Araraquara segue R$100, Brasil
// inteiro fora do Sul/Sudeste segue R$500 — ver [[cafesograos-frete-gratis-120]].
// Decisão do dono em 23/12/2026: essa baixa do Sul/Sudeste é só pro período
// de Natal. A partir de FIM_FRETE_GRATIS_NATAL (ver limiteFreteGratisParaCep
// abaixo) volta a regra de antes: R$300 só em São Paulo, resto do
// Sul/Sudeste cai pro limite do Brasil inteiro (R$500).
const FRETE_GRATIS = {
  faixas: [
    { escopo: 'araraquara-regiao', minimo: 100.00 },
    { escopo: 'sul-sudeste', minimo: 120.00 },
    { escopo: 'sp', minimo: 300.00 },
    { escopo: 'BR', minimo: 500.00 }
  ]
};
function freteGratisMinimo(escopo) {
  return FRETE_GRATIS.faixas.find((f) => f.escopo === escopo).minimo;
}
// Fim da baixa de Natal do limite de frete grátis do Sul/Sudeste (decisão
// do dono, 23/12/2026) — fuso -03:00 escrito na própria string, mesmo
// motivo do BLACK_FRIDAY abaixo: Date.parse acerta sozinho não importa o
// fuso do servidor nem do navegador de quem acessa.
const FIM_FRETE_GRATIS_NATAL = '2026-12-26T00:00:00-03:00';

// Regra da Black Friday 2026 (manual do Gustavo, 26/11/2026 — aprovado pelo
// dono). Horários com o fuso -03:00 escrito na própria string: Date.parse
// interpreta o offset certo não importa o fuso do servidor (Railway roda em
// UTC) nem do navegador de quem acessa, então nunca precisa converter nada
// na mão — ver nota do dono sobre não entender UTC.
const BLACK_FRIDAY = {
  inicio: '2026-11-27T00:00:00-03:00',
  fimNormal: '2026-11-29T23:59:59-03:00',
  fimProrrogacao: '2026-11-30T02:00:00-03:00',
  minimoCopo: 150.00,
  minimoFrete: 170.00,
  minimoAmbos: 300.00
};
// 'antes' | 'ativo' | 'prorrogacao' | 'depois' — "ativo" e "prorrogacao" são
// as duas fases em que a oferta vale de verdade (preço, frete, copo); as
// outras duas não.
function blackFridayFase() {
  const agora = Date.now();
  if (agora < Date.parse(BLACK_FRIDAY.inicio)) return 'antes';
  if (agora <= Date.parse(BLACK_FRIDAY.fimNormal)) return 'ativo';
  if (agora <= Date.parse(BLACK_FRIDAY.fimProrrogacao)) return 'prorrogacao';
  return 'depois';
}
function blackFridayAtiva() {
  const fase = blackFridayFase();
  return fase === 'ativo' || fase === 'prorrogacao';
}
// Regra aprovada (não é engano): copo sozinho de R$150 a R$170, frete grátis
// sozinho de R$170 a R$300, os dois juntos só a partir de R$300 — a faixa
// R$170-R$300 fica só com o frete, sem o copo.
function blackFridayBeneficios(subtotal) {
  // Arredonda pro centavo antes de comparar com os limites — subtotal vem de
  // soma de preços (reduce), que pode cair em algo tipo 149.99999999999997
  // por erro de ponto flutuante mesmo quando o valor "de verdade" é R$150,00
  // em cima da linha exata de um limite.
  const valor = Number((Number(subtotal) || 0).toFixed(2));
  return {
    copo: (valor >= BLACK_FRIDAY.minimoCopo && valor < BLACK_FRIDAY.minimoFrete) || valor >= BLACK_FRIDAY.minimoAmbos,
    freteGratis: valor >= BLACK_FRIDAY.minimoFrete
  };
}

// Decide se o copo de brinde da Black entra pra esse subtotal (ver
// blackFridayBeneficios) e já devolve o produto do catálogo + o peso extra
// dele em kg — único lugar que decide isso, usado pelo checkout do site,
// pela prévia de frete e pela criação real do pedido da IA do WhatsApp, pra
// nunca divergirem sobre se o copo entra ou quanto peso ele soma (a prévia
// de frete em especial precisa bater com o peso do pedido real, senão o
// frete cotado na conversa diverge do cobrado depois).
function copoBlackFridayParaSubtotal(subtotalCatalogo) {
  if (!blackFridayAtiva() || !blackFridayBeneficios(subtotalCatalogo).copo) return { produto: null, pesoExtraKg: 0 };
  const produto = PRODUCTS.find((p) => p.id === 'copo-termico-350');
  if (!produto) {
    // Mesmo cuidado do brinde de boas-vindas: se o id mudar no catálogo, o
    // copo não pode sumir em silêncio.
    console.warn('[blackFriday] Produto de brinde "copo-termico-350" não encontrado no catálogo — copo da Black não foi incluído.');
    return { produto: null, pesoExtraKg: 0 };
  }
  return { produto, pesoExtraKg: (produto.pesoGramas || 30) / 1000 };
}

// Copo de brinde pra pedido grande (dono, 31/12/2026) -- substitui a ideia
// (nunca feita) de desconto no frete a partir de R$150. Diferente da Black
// Friday acima, não é por data; é permanente, com estoque limitado.
// Config central -- mude aqui o mínimo, o liga/desliga e quantos copos tem
// pra dar (confirmado com o dono: 14 copos, 100g cada). Repassado sozinho
// pra /api/config (frontend só espelha, nunca decide de verdade) e pra
// copoBrindeParaSubtotal abaixo (decisão real, usada em
// /api/create-preference).
const COPO_BRINDE = {
  ativo: true,
  minimo: 150.00,
  estoqueMax: 14,
  produtoId: 'copinho-brinde'
};

// Conta quantos copos já foram dados de verdade -- só em pedidos
// APROVADOS (pagos), nunca em 'pending': um pedido pending que nunca paga
// não pode consumir estoque de um copo que nunca saiu da caixa. Mesma
// folga de corrida já aceita em outro lugar do código
// (gerarCupomBrindeSemDuplicar, pedidos.js): em teoria, 2 pedidos podendo
// ganhar o último copo ao mesmo tempo podiam os dois ser aprovados depois
// e sair 1 copo a mais que o estoqueMax -- numa loja pequena, esse caso é
// raríssimo, e não vale travar a criação de pedido inteira com lock só
// por causa disso.
async function copoBrindeEstoqueRestante() {
  if (!pool) return COPO_BRINDE.estoqueMax;
  const { rows } = await pool.query(
    `SELECT COALESCE(SUM((elem->>'quantity')::int), 0)::int AS total
     FROM orders, jsonb_array_elements(items) AS elem
     WHERE status = 'approved' AND elem->>'id' = $1`,
    [COPO_BRINDE.produtoId]
  );
  return Math.max(0, COPO_BRINDE.estoqueMax - (rows[0]?.total || 0));
}

// Decide se o copo de brinde entra pra esse subtotal e já devolve o
// produto do catálogo + peso extra em kg -- único lugar que decide isso de
// verdade, usado só por /api/create-preference (o carrinho no frontend só
// estima, nunca decide). ATENÇÃO: o subtotal aqui tem que já vir COM o
// cupom aplicado (diferente do copo da Black Friday acima, que usa o
// subtotal sem desconto) -- pedido explícito do dono, 31/12/2026.
async function copoBrindeParaSubtotal(subtotalComDesconto) {
  if (!COPO_BRINDE.ativo) return { produto: null, pesoExtraKg: 0 };
  const valor = Number((Number(subtotalComDesconto) || 0).toFixed(2));
  if (valor < COPO_BRINDE.minimo) return { produto: null, pesoExtraKg: 0 };
  const restante = await copoBrindeEstoqueRestante();
  if (restante <= 0) return { produto: null, pesoExtraKg: 0 };
  const produto = PRODUCTS.find((p) => p.id === COPO_BRINDE.produtoId);
  if (!produto) {
    // Mesmo cuidado dos outros brindes: se o id mudar no catálogo, o copo
    // não pode sumir em silêncio, sem rastro nenhum.
    console.warn('[copoBrinde] Produto de brinde "copinho-brinde" não encontrado no catálogo — copo não foi incluído.');
    return { produto: null, pesoExtraKg: 0 };
  }
  return { produto, pesoExtraKg: (produto.pesoGramas || 100) / 1000 };
}

// Info da Black Friday pro prompt da IA do WhatsApp (ver montarSystemPrompt
// em whatsapp-ia.js) — só o que ela precisa pra explicar a promoção certo.
// Único lugar que monta esse objeto, repassado pelas duas chamadas de
// responderMensagem (atendimento real e simulador de teste em
// /admin/whatsapp/testar-ia) pra nunca os dois mostrarem textos diferentes
// sobre a Black. Todo valor que pode mudar de config (incluindo o limite
// pros dois benefícios juntos) vem do mesmo BLACK_FRIDAY que
// blackFridayBeneficios usa — só a data pública (texto fixo no prompt, ver
// blocoBlackFriday) não vem daqui, porque o texto pro cliente usa a data
// divulgada, não a prorrogação técnica de BLACK_FRIDAY.fimProrrogacao.
function blackFridayInfoParaPrompt() {
  return {
    ativa: blackFridayAtiva(),
    minimoCopo: BLACK_FRIDAY.minimoCopo,
    minimoFrete: BLACK_FRIDAY.minimoFrete,
    minimoAmbos: BLACK_FRIDAY.minimoAmbos
  };
}

// As 2 únicas imagens que a ferramenta enviar_imagem_promocional da IA pode
// mandar (ver TOOL_IMAGEM_PROMOCIONAL em whatsapp-ia.js) — de propósito um
// mapa fixo, nunca uma URL vinda do modelo. Arquivos publicados em
// public/promo/ (servidos estático, ver express.static('public') acima).
const IMAGENS_PROMOCIONAIS = {
  copo: { url: `${BACKEND_URL}/promo/black-friday-copo.jpg`, legenda: 'Copo Café Só Grãos de brinde na Black Friday! 🎁' },
  faixas: { url: `${BACKEND_URL}/promo/black-friday-faixas.jpg`, legenda: 'Nossa Black Friday: quanto mais você leva, mais benefício ganha!' }
};

async function enviarImagemPromocionalViaAtendimento(telefone, imagem) {
  const escolhida = IMAGENS_PROMOCIONAIS[imagem];
  if (!escolhida) throw new Error(`Imagem promocional desconhecida: ${imagem}`);
  await enviarImagemWhatsApp(telefone, escolhida.url, escolhida.legenda);
}

// Laudo sensorial do Café Especial (22/12/2026): um cliente pediu e a IA
// disse que não tinha, mas ele está publicado na página do produto. Link
// fixo, nunca vindo do modelo. Só o Especial tem laudo.
const LAUDO_ESPECIAL_URL = `${SITE_URL}/assets/laudo-cafe-especial.jpg`;
async function enviarLaudoViaAtendimento(telefone) {
  await enviarImagemWhatsApp(telefone, LAUDO_ESPECIAL_URL, 'Laudo de análise sensorial do nosso Café Especial: 84 pontos, avaliado pela Coopercitrus ☕');
}

// Frete grátis acima do valor mínimo vale só pra São Paulo — a faixa de CEP
// do estado (01000-000 a 19999-999) é fixa e pública, não precisa de consulta
// externa. Calculado no servidor (nunca a partir do que o cliente informa)
// pra ninguém conseguir digitar um estado falso e ganhar frete grátis fora de SP.
function cepEhSP(cep) {
  const digitos = String(cep || '').replace(/\D/g, '');
  if (digitos.length < 5) return false;
  const prefixo = Number(digitos.slice(0, 5));
  return prefixo >= 1000 && prefixo <= 19999;
}

// Araraquara/SP tem limite de frete grátis mais baixo (R$100) que o resto do
// Sul/Sudeste (R$120) — regra do dono, já usada antes só na conversa da IA do
// WhatsApp (que perguntava no chat em vez de olhar o CEP). Faixa 14800-14814
// confirmada ao vivo via ViaCEP (buscas por rua em Araraquara só retornaram
// CEPs nesse intervalo; 14815 já é Ibaté e 14820 já é Américo Brasiliense,
// cidades vizinhas) — mesmo princípio do cepEhSP: calculado só a partir do
// CEP, nunca de cidade/estado que o cliente informa.
function cepEhAraraquara(cep) {
  const digitos = String(cep || '').replace(/\D/g, '');
  if (digitos.length < 5) return false;
  const prefixo = Number(digitos.slice(0, 5));
  return prefixo >= 14800 && prefixo <= 14814;
}

// Sul e Sudeste (SP, RJ, ES, MG, PR, SC, RS) têm limite de frete grátis mais
// baixo (R$120) que o resto do Brasil — decisão do dono em 22/12/2026, que
// baixou o que antes valia só pro resto de SP (R$300) e ampliou pra essa
// região inteira. A faixa de CEP por região é fixa e pública (os 2 primeiros
// dígitos do CEP já definem a região: 0 a 3 = Sudeste, 8 e 9 = Sul), não
// precisa de consulta externa — mesmo princípio do cepEhSP: calculado no
// servidor, só a partir do CEP, nunca de cidade/estado que o cliente informa.
function cepEhSulSudeste(cep) {
  const digitos = String(cep || '').replace(/\D/g, '');
  if (digitos.length < 5) return false;
  const prefixo = Number(digitos.slice(0, 5));
  return prefixo <= 39999 || prefixo >= 80000;
}

// Valor mínimo de compra pra frete grátis num CEP — o mais baixo que a
// pessoa consegue alcançar ali (Araraquara < Sul/Sudeste < Brasil inteiro,
// que vale pra qualquer lugar). Usado tanto pra decidir frete grátis quanto
// pra mostrar "faltam R$X" na barra de progresso do carrinho, sem duplicar
// a regra em dois lugares.
// Depois do Natal (FIM_FRETE_GRATIS_NATAL), o Sul/Sudeste deixa de ter
// limite próprio: só São Paulo mantém R$300, o resto cai pro limite do
// Brasil inteiro (R$500) — regra de antes de 22/12/2026.
function limiteFreteGratisParaCep(cep) {
  if (blackFridayAtiva()) return BLACK_FRIDAY.minimoFrete;
  if (cepEhAraraquara(cep)) return freteGratisMinimo('araraquara-regiao');
  if (Date.now() < Date.parse(FIM_FRETE_GRATIS_NATAL) && cepEhSulSudeste(cep)) {
    return freteGratisMinimo('sul-sudeste');
  }
  if (cepEhSP(cep)) return freteGratisMinimo('sp');
  return freteGratisMinimo('BR');
}

// Único lugar que decide se um pedido ganha frete grátis — usado no cálculo
// exibido no carrinho, no checkout público, no painel do vendedor e no
// fechamento de pedido pela IA do WhatsApp, pra nunca os quatro lugares
// decidirem coisas diferentes pro mesmo CEP/subtotal.
function freteGratisParaCep(cep, subtotal) {
  if (blackFridayAtiva()) return blackFridayBeneficios(subtotal).freteGratis;
  return Number(subtotal) >= limiteFreteGratisParaCep(cep);
}

// Subtotal de verdade dos itens do pedido (já com desconto, cada item
// arredondado pro centavo) — usado como valor segurado na cotação de frete,
// pra bater com o que a etiqueta real vai segurar depois (order.total -
// shipping_cost). Recebe "itensParaPedido" (mesmo array que vira line_items)
// em vez de um subtotal agregado + percentual: aplicar o desconto só na soma
// agregada (ex. subtotalCatalogo * (1 - desconto/100)) divergia alguns
// centavos do total real, porque o total real soma cada item já arredondado
// individualmente pro centavo (ver "unit_price: Number((produto.preco *
// (1 - descontoPercent/100)).toFixed(2))" acima) — somando os itens já
// arredondados aqui, o resultado bate exatamente com "total" mais abaixo.
function subtotalComDescontoAplicado(itensParaPedido) {
  return Number(itensParaPedido.reduce((soma, i) => soma + i.unit_price * i.quantity, 0).toFixed(2));
}

// Calcula o frete (Melhor Envio) a partir do CEP de destino e peso total do carrinho (kg).
// Se o subtotal do carrinho já bater o mínimo do frete grátis, zera o valor
// (mas mantém o prazo real) — mesma regra aplicada de novo, com autoridade,
// em /api/create-preference na hora de fechar o pedido.
// Bloqueia só essa rota (não o site todo) pra clientes que se identificam
// como "curl" — nenhum navegador de verdade manda esse User-Agent, só
// scripts. Depois do bloqueio por IP ter saído errado (o IP aparecia na
// cadeia de proxy de toda requisição vinda da mesma região da Railway,
// não só do script), isso fica restrito a essa rota específica de propósito,
// pra nunca mais arriscar derrubar o site inteiro por engano.
function pareceScript(req) {
  return /^curl\//i.test(String(req.headers['user-agent'] || ''));
}

// Bloqueia ANTES do rate limiter (não depois) — o script insistiu tanto que
// sozinho esgotava a cota de 15 min, e como o IP dele aparentemente é
// compartilhado (CGNAT da operadora regional) com clientes de verdade
// tentando calcular frete de verdade, isso derrubava o cálculo de frete pra
// gente real na mesma faixa de IP. Bloqueando antes do freteLimiter, o
// script nunca chega a consumir a cota de quem é de verdade.
function bloquearScript(req, res, next) {
  if (pareceScript(req)) {
    console.warn(`[bloqueado] User-Agent de script em /api/calcular-frete: "${req.headers['user-agent']}"`);
    return res.status(403).json({ error: 'Acesso bloqueado.' });
  }
  next();
}

// Validação padrão de CPF (dígitos verificadores) — recusa também sequências
// óbvias tipo "00000000000". Garante um documento de verdade antes de
// salvar: é o CPF do destinatário que a Melhor Envio exige pra emitir a
// etiqueta de envio depois.
function cpfValido(cpf) {
  cpf = String(cpf || '').replace(/\D/g, '');
  if (cpf.length !== 11 || /^(\d)\1{10}$/.test(cpf)) return false;
  let soma = 0;
  for (let i = 0; i < 9; i++) soma += parseInt(cpf[i], 10) * (10 - i);
  let resto = (soma * 10) % 11;
  if (resto === 10 || resto === 11) resto = 0;
  if (resto !== parseInt(cpf[9], 10)) return false;
  soma = 0;
  for (let i = 0; i < 10; i++) soma += parseInt(cpf[i], 10) * (11 - i);
  resto = (soma * 10) % 11;
  if (resto === 10 || resto === 11) resto = 0;
  return resto === parseInt(cpf[10], 10);
}

// CNPJ é opcional (só quem quer nota fiscal de empresa preenche), mas
// validamos o dígito verificador do mesmo jeito que o CPF -- é um campo que
// vai direto pra um documento fiscal depois, então um erro de digitação
// aqui vira dor de cabeça real lá na frente, não só um detalhe cosmético.
function cnpjValido(cnpj) {
  cnpj = String(cnpj || '').replace(/\D/g, '');
  if (cnpj.length !== 14 || /^(\d)\1{13}$/.test(cnpj)) return false;
  const calcDigito = (base, pesos) => {
    const soma = pesos.reduce((acc, peso, i) => acc + parseInt(base[i], 10) * peso, 0);
    const resto = soma % 11;
    return resto < 2 ? 0 : 11 - resto;
  };
  const pesos1 = [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];
  const digito1 = calcDigito(cnpj, pesos1);
  if (digito1 !== parseInt(cnpj[12], 10)) return false;
  const pesos2 = [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];
  const digito2 = calcDigito(cnpj, pesos2);
  return digito2 === parseInt(cnpj[13], 10);
}

// Estrangeiro morando no Brasil não tem CPF — usa o número do passaporte
// como documento (é o que os Correios/Melhor Envio aceitam pra declaração
// de conteúdo e desalfandegamento, não só CPF/CNPJ). Documento de 11 dígitos
// passa pela validação de CPF normal; qualquer outra coisa (letras, outro
// tamanho) é tratado como passaporte, só com uma checagem solta de tamanho.
function documentoValido(valor) {
  const digits = String(valor || '').replace(/\D/g, '');
  if (digits.length === 11) return cpfValido(digits);
  const texto = String(valor || '').trim();
  // Passaporte de verdade tem pelo menos uma letra (ex.: "AB123456") -- um
  // texto só de números/pontuação que não bate com CPF (11 dígitos certos)
  // é quase sempre um CPF digitado errado (número faltando ou sobrando),
  // não um passaporte estrangeiro -- aceitar isso calado escondia o erro
  // (varredura 31/12/2026, item 4).
  if (!/[a-zA-Z]/.test(texto)) return false;
  return texto.length >= 5 && texto.length <= 20;
}
// Devolve o documento como deve ser guardado: CPF vira só dígitos (como
// sempre foi), passaporte fica como foi digitado (pode ter letra).
function documentoNormalizado(valor) {
  const digits = String(valor || '').replace(/\D/g, '');
  return digits.length === 11 ? digits : String(valor || '').trim().toUpperCase();
}

// Telefone no formato que a InfinitePay aceita (+55 e só os dígitos do
// DDD+número). Sem isso, quem digita o telefone já com o "55" na frente
// (comum ao copiar de uma conversa do WhatsApp, ex.: "+55 16 99999-8888")
// acabava com o "55" duplicado ("+5555169999988") e a InfinitePay recusava
// o link inteiro com "not a valid phone number" — foi o que aconteceu com
// o primeiro pedido que o João tentou gerar no painel de vendedor.
function telefoneParaE164(telefoneRaw) {
  if (ehBsuid(telefoneRaw)) return null;
  let digitos = String(telefoneRaw || '').replace(/\D/g, '');
  if ((digitos.length === 12 || digitos.length === 13) && digitos.startsWith('55')) {
    digitos = digitos.slice(2);
  }
  if (digitos.length < 10 || digitos.length > 11) return null;
  return comNonoDigito('+55' + digitos);
}

// Compara o que a InfinitePay confirma como pago (status.amount, em
// centavos) com o total salvo do pedido (em reais) -- único lugar com essa
// régua (compara com "amount", o valor que pedimos pra cobrar na criação do
// link, nunca "paid_amount", o que o cliente efetivamente pagou; em
// parcelamento com taxa repassada ao cliente, paid_amount vem MAIOR que o
// total de propósito, e comparar com ele faria um pagamento aprovado de
// verdade nunca bater). Usado tanto pelo webhook quanto pela reconciliação
// automática (reconciliarPedidosPendentes mais abaixo) pra nunca divergir
// sobre o que conta como "bateu".
function valorPagoBateComTotal(status, total) {
  // Compara em centavos (21/12/2026): em reais, "55 - 54.99" dá
  // 0.00999... no computador e um pagamento 1 centavo menor passava como
  // certo (achado pelo teste automático em tests/regras.test.js).
  return Math.abs(Number(status.amount) - Number(total) * 100) < 0.5;
}

// Painéis administrativos, todos atrás de login (ver requireAdmin mais abaixo).
function reais(v) {
  return 'R$ ' + Number(v).toFixed(2).replace('.', ',');
}
function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

// 08/12/2026: toda mensagem automática (template) que sai pra um cliente
// agora fica gravada no histórico da conversa, com role 'template' — antes
// o lead ficava marcado "já entrei em contato" mas a mensagem não aparecia
// em Conversas da IA, e a IA, quando o cliente respondia, não sabia o que
// tinha sido mandado pra ele. Role própria (e não 'assistant') de propósito:
// nenhuma regra que olha "a última resposta da IA" (retomar conversa, ritmo
// de resposta) passa a contar mensagem automática como se fosse a IA
// conversando. Avisos pro dono e pro João não entram (não são clientes).
// 18/12/2026: nome do cadastro vem de todo jeito ("LUCINEIA", "K A Z U H I T O",
// "Na", endereço no campo do nome) e ia assim pra mensagem. Arruma a
// maiúscula e, se não parecer nome, usa "cliente".
// Sem nome conhecido: todos os modelos de cliente começam com "Oi {{nome}}", e
// "Oi Cliente!" soa a robô. Com isso vira "Oi oi!" / "Oi oi, tudo bem?".
const SEM_NOME = 'oi';

// Nome de quem está na conversa, pelo cadastro ou pelo pedido mais recente.
// Compara os 11 últimos dígitos: a conversa vem com 55 e o cadastro quase
// sempre sem (antes comparava o número inteiro e quase nunca achava).
async function nomeDoTelefone(telefone) {
  if (ehBsuid(telefone)) return '';
  const digitos = String(telefone || '').replace(/\D/g, '').slice(-11);
  if (digitos.length < 10) return '';
  const { rows } = await pool.query(
    `SELECT nome FROM (
       SELECT name AS nome, created_at, 1 AS ordem FROM leads WHERE RIGHT(regexp_replace(phone, '\\D', '', 'g'), 11) = $1
       UNION ALL
       SELECT customer_name, created_at, 2 FROM orders WHERE RIGHT(regexp_replace(customer_phone, '\\D', '', 'g'), 11) = $1
     ) n WHERE COALESCE(TRIM(nome), '') <> '' ORDER BY ordem, created_at DESC`,
    [digitos]
  );
  return rows.map((r) => r.nome).find((n) => nomeParaMensagem(n) !== SEM_NOME) || '';
}

// 21/12/2026: só usa o nome quando parece mesmo nome de gente. Endereço no
// campo de nome ("Conjunto D , Rua 3"), e-mail, empresa ou palavra de teste
// viram SEM_NOME, e a mensagem sai na versão "Oi, tudo bem?" (ver
// TEMPLATES_SEM_NOME). Recebe o nome completo, não só o primeiro.
const PALAVRAS_QUE_NAO_SAO_NOME = new Set(['cliente', 'conjunto', 'rua', 'avenida', 'av', 'alameda', 'travessa', 'rodovia', 'estrada',
  'condominio', 'condomínio', 'residencial', 'bloco', 'apto', 'apartamento', 'casa', 'sitio', 'sítio', 'fazenda', 'chacara', 'chácara',
  'empresa', 'ltda', 'loja', 'cafe', 'café', 'cafeteria', 'padaria', 'mercado', 'supermercado', 'emporio', 'empório', 'restaurante', 'bar',
  'escritorio', 'escritório', 'clinica', 'clínica', 'consultorio', 'consultório', 'hotel', 'pousada', 'igreja', 'escola', 'teste', 'trabalho',
  'sr', 'sra', 'dr', 'dra', 'senhor', 'senhora', 'dona', 'familia', 'família', 'pedido', 'comprador', 'compras', 'financeiro', 'contato']);
function nomeParaMensagem(nome) {
  const completo = String(nome || '').trim();
  if (/[\d@,;:/\\#()]/.test(completo)) return SEM_NOME;
  const primeiro = completo.split(/\s+/)[0] || '';
  if (primeiro.length < 3 || !/^[\p{L}'’-]+$/u.test(primeiro)) return SEM_NOME;
  if (PALAVRAS_QUE_NAO_SAO_NOME.has(primeiro.toLocaleLowerCase('pt-BR'))) return SEM_NOME;
  // Maiúscula no meio da palavra ("LVRegina", "ohnitipRegina"): não é nome
  // digitado normal. Tudo maiúsculo ("ANTONIO") continua valendo.
  if (primeiro !== primeiro.toLocaleUpperCase('pt-BR') && primeiro.split(/['’-]/).some((p) => /\p{Lu}/u.test(p.slice(1)))) return SEM_NOME;
  return primeiro.charAt(0).toLocaleUpperCase('pt-BR') + primeiro.slice(1).toLocaleLowerCase('pt-BR');
}

// 21/12/2026, pedido do dono: sem nome confiável, a mensagem sai como
// "Oi, tudo bem?" (cópia do modelo sem o nome), nunca "Oi oi" ou "Oi
// Conjunto". Enquanto a Meta não aprovar a cópia, a mensagem não sai.
const TEMPLATES_SEM_NOME = {
  boas_vindas_alberto_v3: 'boas_vindas_alberto_sem_nome_v1',
  boas_vindas_alberto_v4: 'boas_vindas_alberto_sem_nome_v1',
  lembrete_brinde_alberto_v1: 'lembrete_brinde_sem_nome_v1',
  confirmacao_pedido_v2: 'confirmacao_pedido_sem_nome_v1',
  feedback_pedido_cafe_v2: 'feedback_pedido_sem_nome_v1',
  lembrete_recompra_cafe_v2: 'lembrete_recompra_sem_nome_v1',
  followup_interesse_cliente_v2: 'followup_interesse_sem_nome_v1',
  cobranca_pagamento_pendente_v2: 'cobranca_pagamento_sem_nome_v1',
  lembrete_pagamento_ajuda_v1: 'lembrete_pagamento_sem_nome_v1',
  retomar_conversa_atendimento_v2: 'retomar_conversa_sem_nome_v1',
  pedido_enviado_rastreio_v1: 'pedido_enviado_sem_nome_v1'
};

// Normaliza telefone pros últimos 11 dígitos -- mesmo critério usado em todo
// o resto do arquivo (RIGHT(regexp_replace(...),11)) pra comparar telefone
// não importa o formato (com/sem "55" na frente, com/sem formatação).
function ultimosDigitosTelefone(telefone) {
  return ehBsuid(telefone) ? String(telefone) : String(telefone || '').replace(/\D/g, '').slice(-11);
}

// Roda a cada 30s: manda a mensagem de boas-vindas no WhatsApp pra quem se
// cadastrou no popup há mais de 3 minutos e ainda não recebeu — o atraso é
// de propósito (pedido do dono), não é só processar assim que cadastra.
//
// Dois cuidados que vieram de um incidente real (conta entrou em revisão do
// WhatsApp logo na primeira conexão, porque a fila represada mandou 4
// mensagens de uma vez pra contatos antigos — exatamente o padrão que o
// WhatsApp mais pune: número novo mandando mensagem em lote pra quem nunca
// falou com ele):
// 1) Só manda pra quem cadastrou nas últimas 24h — cadastro mais antigo que
//    isso (ex.: fila represada depois de um tempo desconectado) é só
//    descartado, nunca "estoura" tudo de uma vez quando reconecta.
// 2) No máximo 1 mensagem por rodada (a cada 30s) — espaça os envios em vez
//    de mandar vários em sequência na mesma rodada.
// Horário de silêncio pra mensagem que A GENTE inicia (boas-vindas) — pedido
// do dono, pra não mandar nada de madrugada. Não afeta a IA respondendo
// quem chama a gente primeiro (essa responde a qualquer hora).
function dentroDoHorarioComercial() {
  // Intl com hour12:false às vezes devolve "24" em vez de "0" pra meia-noite
  // — normaliza pra não deixar passar essa hora por engano.
  let horaBrasilia = Number(
    new Intl.DateTimeFormat('en-US', { timeZone: 'America/Sao_Paulo', hour: 'numeric', hour12: false }).format(new Date())
  );
  if (horaBrasilia === 24) horaBrasilia = 0;
  return horaBrasilia >= 7 && horaBrasilia < 20;
}

module.exports = {
  SITE_URL,
  BACKEND_URL,
  FRETE_GRATIS,
  freteGratisMinimo,
  BLACK_FRIDAY,
  blackFridayFase,
  blackFridayAtiva,
  blackFridayBeneficios,
  copoBlackFridayParaSubtotal,
  COPO_BRINDE,
  copoBrindeEstoqueRestante,
  copoBrindeParaSubtotal,
  blackFridayInfoParaPrompt,
  IMAGENS_PROMOCIONAIS,
  enviarImagemPromocionalViaAtendimento,
  LAUDO_ESPECIAL_URL,
  enviarLaudoViaAtendimento,
  cepEhSP,
  cepEhAraraquara,
  cepEhSulSudeste,
  limiteFreteGratisParaCep,
  freteGratisParaCep,
  subtotalComDescontoAplicado,
  pareceScript,
  bloquearScript,
  cpfValido,
  cnpjValido,
  documentoValido,
  documentoNormalizado,
  telefoneParaE164,
  valorPagoBateComTotal,
  reais,
  escapeHtml,
  SEM_NOME,
  nomeDoTelefone,
  PALAVRAS_QUE_NAO_SAO_NOME,
  nomeParaMensagem,
  TEMPLATES_SEM_NOME,
  ultimosDigitosTelefone,
  dentroDoHorarioComercial,
};
