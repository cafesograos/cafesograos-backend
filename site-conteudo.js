// Lê as páginas do nosso site pra IA do WhatsApp responder o que ela não sabe
// (22/12/2026, pedido do dono). Lista fixa de páginas do próprio site: a IA
// escolhe pelo nome, nunca por um endereço. Lê ao vivo e guarda por 1 hora,
// então o que mudar no site passa a valer pra IA sozinho.
// "Nossa origem" ficou de fora de propósito: ainda tem texto provisório.
const PAGINAS = {
  inicio: { caminho: '/', sobre: 'visão geral da loja e dos produtos' },
  perguntas_frequentes: { caminho: '/perguntas-frequentes.html', sobre: 'origem, validade, como guardar, moagem, entrega, empresas' },
  cafe_especial: { caminho: '/cafe-especial-500g.html', sobre: 'ficha técnica (altitude, torra, notas), preparo por método, garantia, avaliações de clientes' },
  cafe_tradicional: { caminho: '/cafe-tradicional-500g.html', sobre: 'ficha técnica, preparo por método, garantia, avaliações de clientes' },
  drip_coffee: { caminho: '/drip-coffee.html', sobre: 'o que é, como usar, caixa' },
  caixa_presente: { caminho: '/caixa-presente-drip-coffee.html', sobre: 'caixa de presente vazia do Drip Coffee' },
  qual_cafe_escolher: { caminho: '/qual-cafe-escolher.html', sobre: 'comparação entre Tradicional e Especial' },
  sobre_cafe: { caminho: '/sobre-cafe.html', sobre: 'glossário (arábica, SCA, torra, corpo, acidez) e preparo' },
  araraquara: { caminho: '/cafe-araraquara.html', sobre: 'entrega em Araraquara e região, venda para empresas' },
  trocas: { caminho: '/trocas.html', sobre: 'desistência em 7 dias, troca e devolução' },
  privacidade: { caminho: '/privacidade.html', sobre: 'uso de dados pessoais, LGPD' }
};

const VALIDADE_MS = 60 * 60 * 1000;
const TEMPO_MAXIMO_MS = 8000;
const TAMANHO_MAXIMO = 8000;
const guardadas = new Map(); // nome -> { texto, em }

const ENTIDADES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function textoDaPagina(html) {
  const texto = String(html || '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|svg|noscript|template|head|header|footer|nav)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<\/(p|li|h\d|div|summary|tr|dt|dd)>|<br[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&(amp|lt|gt|quot|apos|nbsp);/g, (_, n) => ENTIDADES[n])
    .replace(/[ \t\u00a0]+/g, ' ')
    .replace(/\s*\n\s*/g, '\n')
    .trim();
  // O site ainda mostra o e-mail no .com.br, que não recebe mensagens; o certo
  // é o .com (confirmado pelo dono em 21/12/2026).
  const corrigido = texto.replace(/contato@cafesograos\.com\.br/gi, 'contato@cafesograos.com');
  // Do carrinho pra baixo é tudo igual em toda página (checkout, pop-up).
  return corrigido.split(/\nSeu carrinho\n/)[0].slice(0, TAMANHO_MAXIMO);
}

async function lerPaginaDoSite(nome) {
  const pagina = Object.hasOwn(PAGINAS, nome) ? PAGINAS[nome] : null;
  if (!pagina) throw new Error(`Página desconhecida: ${nome}`);
  const guardada = guardadas.get(nome);
  if (guardada && Date.now() - guardada.em < VALIDADE_MS) return guardada.texto;
  try {
    const base = process.env.SITE_URL || 'https://www.cafesograos.com.br';
    const res = await fetch(`${base}${pagina.caminho}`, { signal: AbortSignal.timeout(TEMPO_MAXIMO_MS) });
    if (!res.ok) throw new Error(`site respondeu ${res.status}`);
    const texto = textoDaPagina(await res.text());
    if (!texto) throw new Error('página veio vazia');
    guardadas.set(nome, { texto, em: Date.now() });
    return texto;
  } catch (err) {
    // Site fora do ar: melhor a versão de antes do que nenhuma.
    if (guardada) return guardada.texto;
    throw err;
  }
}

async function consultarSite(nomes) {
  const lista = [...new Set(Array.isArray(nomes) ? nomes : [nomes])].slice(0, 3);
  return Promise.all(lista.map(async (nome) => {
    try {
      return { pagina: nome, texto: await lerPaginaDoSite(nome) };
    } catch (err) {
      console.error(`[site-conteudo] não consegui ler "${nome}":`, err.message);
      return { pagina: nome, erro: 'Não consegui abrir essa página agora.' };
    }
  }));
}

module.exports = { PAGINAS, textoDaPagina, consultarSite };
