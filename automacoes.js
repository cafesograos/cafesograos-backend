// Mensagens automáticas agendadas: boas-vindas, feedback, recompra, reengajamento, cobrança, follow-up, retomar conversa.
// (Parte do antigo server.js, dividido em 21/12/2026. O código foi só mudado
// de lugar, sem alteração.)

const { executarEmFilaPorTelefone, getStatusConexao: getStatusWhatsApp, templateAprovadoWhatsApp } = require('./whatsapp-oficial');
const { pool } = require('./db');
const { rastrearEtiquetas } = require('./shipping');
const { SEM_NOME, dentroDoHorarioComercial, nomeDoTelefone, nomeParaMensagem, telefoneParaE164, ultimosDigitosTelefone } = require('./regras');
const { rotuloCliente } = require('./whatsapp-identidade');
const { DATA_CONSENTIMENTO_WHATSAPP_CHECKOUT, DATA_CONSENTIMENTO_WHATSAPP_POPUP, JOAO_FINANCEIRO_WHATSAPP_NUMBER, OWNER_WHATSAPP_NUMBER, TELEFONE_TESTE_IA, WHATSAPP_TEMPLATES, automacoesWhatsAppPausadas, buscarMensagemConfig, clienteDentroDaJanela24h, enviarTemplateWhatsApp, estaDescadastradoWhatsApp, fluxoPausado, motivoComLinkConversa, pareceMensagemDeRobo, temConsentimentoMarketingWhatsApp } = require('./whatsapp-envio');

async function processarFilaBoasVindasWhatsApp() {
  if (!pool || getStatusWhatsApp() !== 'conectado') return;
  if (automacoesWhatsAppPausadas()) return;
  if (!dentroDoHorarioComercial()) return;
  try {
    // Descarta (sem enviar), num único UPDATE: (1) cadastros represados há mais
    // de 30 dias — evita rajada de mensagens muito antigas quando a conexão
    // volta depois de um tempo (30 dias, e não 24h como era antes, porque o
    // próprio envio já é devagar e enfileirado um por vez, então mesmo um
    // represamento grande nunca vira rajada de verdade); e (2) cadastro de
    // antes de DATA_CONSENTIMENTO_WHATSAPP_POPUP — mesmo motivo do
    // processarFilaReengajamentoWhatsApp: o popup só passou a pedir
    // consentimento específico de WhatsApp a partir dessa data/hora, e
    // boas_vindas_cadastro é template de categoria Marketing (ver opt-out
    // acima). Lead cadastrado antes nunca deu esse opt-in e nunca vai poder
    // receber isso.
    await pool.query(
      `UPDATE leads SET whatsapp_enviado = true
       WHERE cadastro_popup = true AND COALESCE(whatsapp_enviado, false) = false
         AND (created_at < now() - interval '30 days' OR created_at < $1)`,
      [DATA_CONSENTIMENTO_WHATSAPP_POPUP]
    );

    const { rows } = await pool.query(
      `SELECT id, name, phone FROM leads
       WHERE cadastro_popup = true AND COALESCE(whatsapp_enviado, false) = false
         AND created_at >= $1
         AND created_at <= now() - interval '3 minutes'
       ORDER BY created_at ASC LIMIT 1`,
      [DATA_CONSENTIMENTO_WHATSAPP_POPUP]
    );
    for (const lead of rows) {
      const telefone = telefoneParaE164(lead.phone);
      let enviouComSucesso = false;
      if (telefone && await estaDescadastradoWhatsApp(telefone)) {
        console.log(`Boas-vindas pulado pro lead #${lead.id} — telefone pediu "SAIR" antes.`);
      } else if (telefone) {
        const nomeFormatado = String(lead.name || '').trim();
        try {
          // 09/12/2026: boas-vindas nova, no tom do dono, assim que a Meta aprovar.
          const templateBoasVindas = await templateAprovadoWhatsApp(WHATSAPP_TEMPLATES.boas_vindas_pergunta) ? WHATSAPP_TEMPLATES.boas_vindas_pergunta
            : await templateAprovadoWhatsApp(WHATSAPP_TEMPLATES.boas_vindas_nova)
            ? WHATSAPP_TEMPLATES.boas_vindas_nova : WHATSAPP_TEMPLATES.boas_vindas;
          await enviarTemplateWhatsApp(telefone, templateBoasVindas, { nome_cliente: nomeFormatado });
          console.log(`WhatsApp de boas-vindas enviado pro lead #${lead.id}.`);
          enviouComSucesso = true;
        } catch (err) {
          console.error(`Falha ao enviar WhatsApp de boas-vindas pro lead #${lead.id}:`, err.message);
        }
      }
      // Marca como processado mesmo em falha — evita ficar tentando pro
      // mesmo número a cada 30s pra sempre (ex.: telefone inválido). Só
      // marca "já entrei em contato" quando a mensagem saiu de verdade —
      // é a IA/sistema contatando por conta própria, pedido do dono.
      await pool.query(
        `UPDATE leads SET whatsapp_enviado = true${enviouComSucesso ? ', contatado = true' : ''} WHERE id = $1`,
        [lead.id]
      );
    }
  } catch (err) {
    console.error('Erro ao processar fila de boas-vindas do WhatsApp:', err);
  }
}

// De hora em hora: pergunta à Melhor Envio quais pedidos já foram entregues e
// guarda a data. Um por vez, pra um código com problema não travar os outros.
async function atualizarEntregas() {
  if (!pool) return;
  try {
    const { rows } = await pool.query(
      `SELECT id, melhorenvio_order_id FROM orders
       WHERE status = 'approved' AND entregue_em IS NULL AND melhorenvio_order_id IS NOT NULL
         AND tracking_code IS NOT NULL AND tracking_code <> ''
         AND created_at > now() - interval '40 days'
       ORDER BY created_at ASC LIMIT 30`
    );
    for (const pedido of rows) {
      try {
        const envio = (await rastrearEtiquetas([pedido.melhorenvio_order_id]))?.[pedido.melhorenvio_order_id];
        if (!envio?.delivered_at) continue;
        // A Melhor Envio devolve a data em UTC, sem dizer.
        await pool.query(`UPDATE orders SET entregue_em = $1::timestamp AT TIME ZONE 'UTC' WHERE id = $2`, [envio.delivered_at, pedido.id]);
        console.log(`Pedido #${pedido.id} consta como entregue pela transportadora.`);
      } catch (err) {
        console.error(`Falha ao consultar a entrega do pedido #${pedido.id}:`, err.message);
      }
    }
  } catch (err) {
    console.error('Erro ao conferir entregas:', err);
  }
}

// Roda de hora em hora: 3 dias depois da entrega (ou 10 dias depois da compra,
// quando a etiqueta não é da Melhor Envio e não dá pra saber a entrega), manda um
// WhatsApp perguntando o que o cliente achou do café — 1 por rodada, mesmo
// cuidado contra rajada que o boas-vindas já tem (descarta pedido muito
// antigo represado em vez de mandar tudo de uma vez quando volta do ar).
async function processarFilaFeedbackWhatsApp() {
  if (!pool || getStatusWhatsApp() !== 'conectado') return;
  if (automacoesWhatsAppPausadas()) return;
  if (!dentroDoHorarioComercial()) return;
  try {
    // Descarta (sem enviar) pedido muito antigo (40 dias) e pedido feito
    // antes de DATA_CONSENTIMENTO_WHATSAPP_CHECKOUT (03/12/2026, auditoria
    // de conformidade com a Meta): antes dessa data o checkout não avisava
    // que a pessoa ia receber mensagens no WhatsApp, então ela nunca deu
    // opt-in -- e a Meta exige opt-in pra QUALQUER mensagem iniciada pela
    // empresa fora da janela de 24h, inclusive Utilidade.
    await pool.query(
      `UPDATE orders SET whatsapp_feedback_enviado_em = now()
       WHERE status = 'approved' AND whatsapp_feedback_enviado_em IS NULL
         AND (created_at < now() - interval '40 days' OR created_at < $1)`,
      [DATA_CONSENTIMENTO_WHATSAPP_CHECKOUT]
    );
    const { rows } = await pool.query(
      `SELECT id, customer_name, customer_phone FROM orders
       WHERE status = 'approved' AND whatsapp_feedback_enviado_em IS NULL
         AND customer_phone IS NOT NULL AND customer_phone <> ''
         AND created_at >= $1
         -- 08/12/2026: só pedido do site (passou pelo aviso de consentimento) ou
         -- cliente que autorizou na conversa; pedido de vendedor/IA sem
         -- autorização não recebe
         AND (canal_venda = 'site' OR EXISTS (
           SELECT 1 FROM whatsapp_consentimento_pedido c
           WHERE c.telefone = RIGHT(regexp_replace(orders.customer_phone, '\\D', '', 'g'), 11)
         ))
         AND (
           (melhorenvio_order_id IS NOT NULL AND entregue_em <= now() - interval '3 days')
           OR (melhorenvio_order_id IS NULL AND created_at <= now() - interval '10 days'
               AND (shipping_origem IS DISTINCT FROM 'retirada' OR COALESCE(tracking_code, '') <> ''))
         )
         -- Quem teve problema depois da compra (caso passado pro Alberto ou
         -- troca) não recebe mensagem automática sobre ela.
         AND NOT EXISTS (
           SELECT 1 FROM (SELECT telefone_cliente, created_at FROM whatsapp_escalacoes
             UNION ALL SELECT telefone_cliente, created_at FROM whatsapp_trocas_devolucoes) caso
           WHERE caso.created_at >= orders.created_at
             AND RIGHT(regexp_replace(caso.telefone_cliente, '\\D', '', 'g'), 11) = RIGHT(regexp_replace(orders.customer_phone, '\\D', '', 'g'), 11)
         )
       ORDER BY created_at ASC LIMIT 1`,
      [DATA_CONSENTIMENTO_WHATSAPP_CHECKOUT]
    );
    for (const pedido of rows) {
      const telefone = telefoneParaE164(pedido.customer_phone);
      // "Gostou do café?" não é parte da transação em si (diferente da
      // confirmação ou da cobrança) -- quem pediu pra sair não recebe. A
      // Meta exige respeitar todo pedido de parar de receber mensagens.
      if (telefone && await estaDescadastradoWhatsApp(telefone)) {
        console.log(`Feedback pulado pro pedido #${pedido.id} — telefone pediu pra sair antes.`);
      } else if (telefone) {
        const primeiroNome = String(pedido.customer_name || '').trim();
        try {
          const comNumero = nomeParaMensagem(primeiroNome) !== SEM_NOME && await templateAprovadoWhatsApp(WHATSAPP_TEMPLATES.feedback_numero);
          await enviarTemplateWhatsApp(telefone, comNumero ? WHATSAPP_TEMPLATES.feedback_numero : WHATSAPP_TEMPLATES.feedback_pedido,
            { nome_cliente: primeiroNome, ...(comNumero ? { numero_pedido: pedido.id } : {}) });
          console.log(`WhatsApp de feedback enviado pro pedido #${pedido.id}.`);
        } catch (err) {
          console.error(`Falha ao enviar WhatsApp de feedback pro pedido #${pedido.id}:`, err.message);
        }
      }
      await pool.query(`UPDATE orders SET whatsapp_feedback_enviado_em = now() WHERE id = $1`, [pedido.id]);
    }
  } catch (err) {
    console.error('Erro ao processar fila de feedback do WhatsApp:', err);
  }
}

// Mesma lógica do feedback, mas aos 30 dias e convidando pra uma nova compra
// (o café de uma compra normal costuma acabar por essa época).
async function processarFilaRecompraWhatsApp() {
  // PAUSADA em 27/11/2026 (toggle em /admin/whatsapp, chave
  // "recompra_pausado" no banco — ver fluxoPausado), separada da trava geral
  // (WHATSAPP_AUTOMACOES_PAUSADAS) porque essa fica pausada por mais tempo.
  // Religar boas-vindas/reengajamento/retomar-conversa não pode reativar
  // esse fluxo também, por isso a chave separada em vez de reusar a trava
  // geral. Resolvido em 28/11/2026: o checkout agora pede consentimento
  // específico de WhatsApp (igual o popup já pedia, ver
  // DATA_CONSENTIMENTO_WHATSAPP_CHECKOUT) — só pedido feito depois dessa
  // data entra na consulta abaixo; quem comprou antes nunca deu esse opt-in
  // de verdade.
  if (await fluxoPausado('recompra_pausado')) return;
  if (!pool || getStatusWhatsApp() !== 'conectado') return;
  if (automacoesWhatsAppPausadas()) return;
  if (!dentroDoHorarioComercial()) return;
  try {
    await pool.query(
      `UPDATE orders SET whatsapp_recompra_enviado_em = now()
       WHERE status = 'approved' AND whatsapp_recompra_enviado_em IS NULL
         AND created_at < now() - interval '60 days'`
    );
    const { rows } = await pool.query(
      `SELECT id, customer_name, customer_phone FROM orders
       WHERE status = 'approved' AND whatsapp_recompra_enviado_em IS NULL
         AND customer_phone IS NOT NULL AND customer_phone <> ''
         AND created_at <= now() - interval '30 days'
         AND created_at >= $1
         -- 08/12/2026: compra feita pela IA no WhatsApp não passou pelo aviso
         -- de consentimento do site -- não vale como opt-in de Marketing.
         AND canal_venda = 'site'
         -- Só quem comprou café: caixa vazia, copo e brinde não acabam.
         AND EXISTS (
           SELECT 1 FROM jsonb_array_elements(orders.items::jsonb) i
           WHERE (i->>'unit_price')::numeric > 0
             AND i->>'title' ~* '(tradicional|especial|drip coffee|combo)' AND i->>'title' !~* 'vazia'
         )
         -- Quem teve problema depois da compra (caso passado pro Alberto ou
         -- troca) não recebe mensagem automática sobre ela.
         AND NOT EXISTS (
           SELECT 1 FROM (SELECT telefone_cliente, created_at FROM whatsapp_escalacoes
             UNION ALL SELECT telefone_cliente, created_at FROM whatsapp_trocas_devolucoes) caso
           WHERE caso.created_at >= orders.created_at
             AND RIGHT(regexp_replace(caso.telefone_cliente, '\\D', '', 'g'), 11) = RIGHT(regexp_replace(orders.customer_phone, '\\D', '', 'g'), 11)
         )
       ORDER BY created_at ASC LIMIT 1`,
      [DATA_CONSENTIMENTO_WHATSAPP_CHECKOUT]
    );
    for (const pedido of rows) {
      const telefone = telefoneParaE164(pedido.customer_phone);
      // 08/12/2026: não manda "seu café deve estar acabando" pra quem já
      // comprou de novo depois desse pedido, nem um 2º lembrete pra quem já
      // recebeu um nos últimos 25 dias (cliente com 2 pedidos recebia 2).
      const digitosRecompra = String(pedido.customer_phone || '').replace(/\D/g, '').slice(-11);
      const { rows: jaRecomprouOuAvisado } = await pool.query(
        `SELECT 1 FROM orders o2
         WHERE o2.id <> $1
           AND RIGHT(regexp_replace(o2.customer_phone, '\\D', '', 'g'), 11) = $2
           AND (
             (o2.status = 'approved' AND o2.created_at > (SELECT created_at FROM orders WHERE id = $1))
             OR o2.whatsapp_recompra_enviado_em > now() - interval '25 days'
           )
         LIMIT 1`,
        [pedido.id, digitosRecompra]
      );
      if (jaRecomprouOuAvisado.length > 0) {
        console.log(`Lembrete de recompra pulado pro pedido #${pedido.id} — cliente já recomprou ou já foi lembrado.`);
      } else if (telefone && await estaDescadastradoWhatsApp(telefone)) {
        console.log(`Lembrete de recompra pulado pro pedido #${pedido.id} — telefone pediu "SAIR" antes.`);
      } else if (telefone) {
        const primeiroNome = String(pedido.customer_name || '').trim();
        try {
          await enviarTemplateWhatsApp(telefone, WHATSAPP_TEMPLATES.lembrete_recompra, { nome_cliente: primeiroNome });
          console.log(`WhatsApp de lembrete de recompra enviado pro pedido #${pedido.id}.`);
        } catch (err) {
          console.error(`Falha ao enviar WhatsApp de lembrete de recompra pro pedido #${pedido.id}:`, err.message);
        }
      }
      await pool.query(`UPDATE orders SET whatsapp_recompra_enviado_em = now() WHERE id = $1`, [pedido.id]);
    }
  } catch (err) {
    console.error('Erro ao processar fila de recompra do WhatsApp:', err);
  }
}

// Reengajamento de quem deu telefone mas nunca comprou — até 4 mensagens,
// 1 por semana, parando na hora se a pessoa comprar (checado toda rodada) ou
// ao bater o limite. Pedido do dono (2026-11-08): nem "só 1 vez" nem
// "semanal sem limite" — um meio-termo pra não cansar quem nunca responde,
// mas sem desistir cedo demais de quem só precisava de mais um empurrão.
// 09/12/2026, pedido do dono: disparo ÚNICO, no dia 09/12 a partir das 10h
// (Brasília), pra quem recebeu as boas-vindas até 08/12 e nunca respondeu —
// lembra os 2 Drip Coffee, assinado pelo Alberto. 1 envio a cada 5 min.
// Cada pessoa recebe no máximo 1 vez (a mensagem fica gravada na conversa e
// é o que impede repetir). Pula quem pediu pra sair, quem já respondeu e
// quem já comprou. Só sai com o template aprovado; se a Meta aprovar depois
// das 10h, começa quando aprovar (até as 18h do dia 11/12, e então para).
async function processarCampanhaLembreteBrinde() {
  if (!pool || getStatusWhatsApp() !== 'conectado') return;
  if (automacoesWhatsAppPausadas()) return;
  const agora = new Date();
  if (agora < new Date('2026-12-09T10:00:00-03:00') || agora > new Date('2026-12-11T18:00:00-03:00')) return;
  if (!dentroDoHorarioComercial()) return;
  try {
    if (!(await templateAprovadoWhatsApp(WHATSAPP_TEMPLATES.lembrete_brinde))) return;
    const { rows } = await pool.query(
      `SELECT l.id, l.name, t.phone
       FROM (
         SELECT DISTINCT phone FROM whatsapp_mensagens
         WHERE role = 'template' AND content LIKE '%Que bom ter você por aqui%'
           AND created_at < '2026-12-09T00:00:00-03:00'
       ) t
       JOIN LATERAL (
         SELECT id, name FROM leads l2
         WHERE l2.cadastro_popup = true AND l2.created_at >= $1 AND l2.phone <> ''
           AND RIGHT(regexp_replace(l2.phone, '\\D', '', 'g'), 11) = RIGHT(t.phone, 11)
         ORDER BY l2.created_at DESC LIMIT 1
       ) l ON true
       WHERE NOT EXISTS (SELECT 1 FROM whatsapp_mensagens m WHERE m.phone = t.phone AND m.role = 'user')
         AND NOT EXISTS (SELECT 1 FROM whatsapp_mensagens m WHERE m.phone = t.phone AND m.role = 'template'
                         AND (m.content LIKE '%continuam garantidos%' OR m.content LIKE '%lembrete_brinde%'))
         AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.customer_phone <> ''
                         AND RIGHT(regexp_replace(o.customer_phone, '\\D', '', 'g'), 11) = RIGHT(t.phone, 11))
       ORDER BY t.phone
       LIMIT 1`,
      [DATA_CONSENTIMENTO_WHATSAPP_POPUP]
    );
    for (const lead of rows) {
      if (await estaDescadastradoWhatsApp(lead.phone)) {
        // grava um marcador pra não tentar de novo a cada 5 min
        await pool.query(`INSERT INTO whatsapp_mensagens (phone, role, content) VALUES ($1, 'template', '(lembrete_brinde pulado: pediu pra sair)')`, [lead.phone]);
        continue;
      }
      // Nome curto ou estranho ("K", "Na") sai na versão sem nome (ver
      // nomeParaMensagem); antes esse lead ficava sem o lembrete.
      const bruto = String(lead.name || '').trim();
      const primeiroNome = bruto.charAt(0).toLocaleUpperCase('pt-BR') + bruto.slice(1).toLocaleLowerCase('pt-BR');
      try {
        await enviarTemplateWhatsApp(lead.phone, WHATSAPP_TEMPLATES.lembrete_brinde, { nome_cliente: primeiroNome });
        console.log(`Lembrete dos 2 Drip Coffee enviado pro lead #${lead.id}.`);
      } catch (err) {
        console.error(`Falha no lembrete dos 2 Drip Coffee pro lead #${lead.id}:`, err.message);
        await pool.query(`INSERT INTO whatsapp_mensagens (phone, role, content) VALUES ($1, 'template', $2)`, [lead.phone, `(lembrete_brinde falhou: ${String(err.message).slice(0, 120)})`]);
      }
    }
  } catch (err) {
    console.error('Erro na campanha do lembrete dos 2 Drip Coffee:', err);
  }
}

async function processarFilaReengajamentoWhatsApp() {
  // PAUSADA em 23/11/2026 (toggle em /admin/whatsapp, chave
  // "reengajamento_pausado" no banco — ver fluxoPausado): mesmo dia em que a
  // conta do WhatsApp Business foi banida pela Meta por "spam ou outro tipo
  // de comunicação não permitida". Esse fluxo é o de maior volume mandando
  // mensagem de marketing (template) por iniciativa da loja pra quem NUNCA
  // conversou com a gente no WhatsApp (só deu telefone no popup do site) —
  // até 4 mensagens, pra cada lead que nunca comprou. O popup não pedia
  // consentimento específico de WhatsApp até hoje (ver commit que adicionou
  // esse texto), então todo lead de antes dessa data nunca deu opt-in de
  // verdade pra receber isso — por isso a consulta abaixo já exclui lead
  // cadastrado antes de DATA_CONSENTIMENTO_WHATSAPP_POPUP. Antes de reativar
  // pelo painel, falta só confirmar no WhatsApp Manager que o template
  // "reengajamento_interesse" está categorizado como Marketing (categoria
  // errada também derruba conta).
  if (await fluxoPausado('reengajamento_pausado')) return;
  if (!pool || getStatusWhatsApp() !== 'conectado') return;
  if (automacoesWhatsAppPausadas()) return;
  if (!dentroDoHorarioComercial()) return;
  const LIMITE_MENSAGENS = 4;
  try {
    // Descarta (sem enviar) cadastro muito antigo que nunca começou esse
    // fluxo — mesmo cuidado contra rajada dos outros fluxos.
    await pool.query(
      `UPDATE leads SET whatsapp_reengajamento_contagem = $1, whatsapp_reengajamento_enviado_em = now()
       WHERE COALESCE(whatsapp_reengajamento_contagem, 0) = 0
         AND created_at < now() - interval '90 days'`,
      [LIMITE_MENSAGENS]
    );

    const { rows } = await pool.query(
      `SELECT l.id, l.name, l.phone FROM leads l
       WHERE l.phone IS NOT NULL AND l.phone <> ''
         AND l.cadastro_popup = true
         AND l.created_at >= $2
         AND COALESCE(l.whatsapp_reengajamento_contagem, 0) < $1
         AND (
           (COALESCE(l.whatsapp_reengajamento_contagem, 0) = 0 AND l.created_at <= now() - interval '7 days')
           OR (l.whatsapp_reengajamento_enviado_em IS NOT NULL AND l.whatsapp_reengajamento_enviado_em <= now() - interval '7 days')
         )
         AND NOT EXISTS (
           SELECT 1 FROM orders o
           WHERE o.status = 'approved'
             AND RIGHT(regexp_replace(o.customer_phone, '\\D', '', 'g'), 11) = RIGHT(regexp_replace(l.phone, '\\D', '', 'g'), 11)
         )
       ORDER BY l.created_at ASC LIMIT 1`,
      [LIMITE_MENSAGENS, DATA_CONSENTIMENTO_WHATSAPP_POPUP]
    );
    for (const lead of rows) {
      const telefone = telefoneParaE164(lead.phone);
      let enviouComSucesso = false;
      if (telefone && await estaDescadastradoWhatsApp(telefone)) {
        console.log(`Reengajamento pulado pro lead #${lead.id} — telefone pediu "SAIR" antes.`);
      } else if (telefone) {
        const nomeFormatado = String(lead.name || '').trim();
        const destaque = await buscarMensagemConfig('destaque_reengajamento');
        try {
          await enviarTemplateWhatsApp(telefone, WHATSAPP_TEMPLATES.reengajamento, { nome_cliente: nomeFormatado, destaque });
          console.log(`WhatsApp de reengajamento enviado pro lead #${lead.id}.`);
          enviouComSucesso = true;
        } catch (err) {
          console.error(`Falha ao enviar WhatsApp de reengajamento pro lead #${lead.id}:`, err.message);
        }
      }
      // Avança a contagem mesmo em falha, igual aos outros fluxos — evita
      // ficar tentando pro mesmo número a cada rodada pra sempre. Marca
      // "contatado" só em sucesso — é o mesmo campo do checkbox "já entrei
      // em contato" na tela de leads, pro dono ver ali que esse lead já foi
      // alcançado sem precisar marcar na mão.
      await pool.query(
        `UPDATE leads SET whatsapp_reengajamento_contagem = COALESCE(whatsapp_reengajamento_contagem, 0) + 1, whatsapp_reengajamento_enviado_em = now()${enviouComSucesso ? ', contatado = true' : ''} WHERE id = $1`,
        [lead.id]
      );
    }
  } catch (err) {
    console.error('Erro ao processar fila de reengajamento do WhatsApp:', err);
  }
}

// Cobrança de pagamento pendente: pedido com link de pagamento gerado (site
// ou IA do WhatsApp) que nunca foi aprovado — manda até 2 mensagens
// perguntando se a pessoa precisa de ajuda ou quer um novo link, espaçadas
// 1h (desde a criação) e depois 2 dias (19/12/2026: antes eram 3, a 1ª só com
// 24h, quando o cliente já tinha esfriado; a 2ª conta
// desde o ÚLTIMO ENVIO, não desde a criação — mesmo padrão de
// processarFilaReengajamentoWhatsApp). Isso importa porque, se a fila ficar
// parada por um tempo (deploy, instabilidade), ancorar na criação faria os 2
// marcos já estarem todos vencidos de uma vez e as 2 mensagens saírem em
// sequência rápida (uma por rodada de hora em hora) assim que a fila
// voltasse — ancorar no último envio garante o espaçamento real entre elas
// mesmo depois de qualquer período parado. Para sozinha a qualquer momento
// em que o pedido deixar de estar "pending" (foi aprovado, cancelado,
// recusado etc.) — por isso o WHERE abaixo filtra por status a cada rodada,
// em vez de decidir isso só na primeira vez. Processa só 1 pedido por
// rodada (igual às outras filas de WhatsApp) de propósito: é o throttle que
// evita qualquer rajada de mensagens saindo de uma vez — o mesmo tipo de
// comportamento que já derrubou o número antigo por "spam-like bulk
// messaging" uma vez. Com vários pedidos elegíveis na mesma hora, o mais
// antigo sai primeiro e os outros esperam a próxima rodada.
async function processarFilaCobrancaPagamentoPendente() {
  if (!pool || getStatusWhatsApp() !== 'conectado') return;
  if (automacoesWhatsAppPausadas()) return;
  if (!dentroDoHorarioComercial()) return;
  const LIMITE_MENSAGENS = 2;
  try {
    // Descarta (sem enviar) pedido pending muito antigo que nunca começou
    // esse fluxo — sem isso, no primeiro deploy (ou depois de qualquer
    // período parado) a fila ia processar carrinhos abandonados de meses
    // atrás na ordem, mandando cobrança do nada pra gente que já esqueceu
    // esse pedido há muito tempo. Mesmo cuidado que processarFilaReengajamentoWhatsApp
    // já faz pros leads. Não
    // mexe em whatsapp_cobranca_enviado_em (fica NULL) — isso é um descarte
    // silencioso, não um envio de verdade, e a tela /admin/whatsapp/enviados
    // só lista quem tem enviado_em preenchido, pra nunca mostrar "2/2
    // enviadas" pra um pedido que na real nunca recebeu nenhuma mensagem.
    await pool.query(
      `UPDATE orders SET whatsapp_cobranca_contagem = $1
       WHERE status = 'pending'
         AND COALESCE(whatsapp_cobranca_contagem, 0) = 0
         AND created_at < now() - interval '10 days'`,
      [LIMITE_MENSAGENS]
    );

    const { rows } = await pool.query(
      `SELECT o.id, o.customer_name, o.customer_phone, COALESCE(o.whatsapp_cobranca_contagem, 0) AS contagem FROM orders o
       WHERE o.status = 'pending'
         AND o.customer_phone IS NOT NULL AND o.customer_phone <> ''
         AND COALESCE(o.whatsapp_cobranca_contagem, 0) < $1
         -- 08/12/2026: só pedido do site (passou pelo aviso de consentimento) ou
         -- cliente que autorizou na conversa; pedido de vendedor/IA sem
         -- autorização não recebe
         AND (o.canal_venda = 'site' OR EXISTS (
           SELECT 1 FROM whatsapp_consentimento_pedido c
           WHERE c.telefone = RIGHT(regexp_replace(o.customer_phone, '\\D', '', 'g'), 11)
         ))
         AND (
           (COALESCE(o.whatsapp_cobranca_contagem, 0) = 0 AND o.created_at <= now() - interval '1 hour')
           OR (COALESCE(o.whatsapp_cobranca_contagem, 0) = 1 AND o.whatsapp_cobranca_enviado_em <= now() - interval '2 days')
         )
         -- Respondeu depois do 1º lembrete: já sabe do pedido, não manda o 2º
         -- (em 24/12/2026 foi cobrada quem já tinha dito "depois compro").
         AND NOT (COALESCE(o.whatsapp_cobranca_contagem, 0) > 0 AND EXISTS (
           SELECT 1 FROM whatsapp_mensagens m
           WHERE m.role = 'user' AND m.created_at > o.whatsapp_cobranca_enviado_em
             AND RIGHT(m.phone, 11) = RIGHT(regexp_replace(o.customer_phone, '\\D', '', 'g'), 11)
         ))
         -- Está conversando com a gente agora: não atravessa a conversa, o
         -- lembrete espera ficar 2h sem mensagem do cliente.
         AND NOT EXISTS (
           SELECT 1 FROM whatsapp_mensagens m
           WHERE m.role = 'user' AND m.created_at > now() - interval '2 hours'
             AND RIGHT(m.phone, 11) = RIGHT(regexp_replace(o.customer_phone, '\\D', '', 'g'), 11)
         )
         -- Cliente pode ter pedido um link novo e pago por um pedido
         -- DIFERENTE (ex.: pediu de novo pela IA depois de ignorar o
         -- primeiro) — nesse caso o pedido original nunca sai de "pending",
         -- mas cobrar dele seria cobrar um pagamento que já aconteceu por
         -- outra via. Só conta um pedido aprovado CRIADO DEPOIS deste (não
         -- qualquer compra aprovada no passado) — senão todo cliente
         -- recorrente ficaria permanentemente fora dessa fila, mesmo pra um
         -- pedido pending novo sem nenhuma relação com a compra antiga.
         AND NOT EXISTS (
           SELECT 1 FROM orders o2
           WHERE o2.status = 'approved'
             AND o2.created_at >= o.created_at
             AND RIGHT(regexp_replace(o2.customer_phone, '\\D', '', 'g'), 11) = RIGHT(regexp_replace(o.customer_phone, '\\D', '', 'g'), 11)
         )
         -- 08/12/2026: cobrança é por CLIENTE, não por pedido. Quem gera o
         -- Pix várias vezes (ex.: 6 tentativas da mesma compra) recebia uma
         -- série de lembretes pra cada pedido (já aconteceu: 2 lembretes com
         -- 1h de diferença pro mesmo telefone). Agora só o pedido pendente
         -- mais recente do telefone entra na fila...
         AND NOT EXISTS (
           SELECT 1 FROM orders o3
           WHERE o3.status = 'pending' AND o3.created_at > o.created_at
             AND RIGHT(regexp_replace(o3.customer_phone, '\\D', '', 'g'), 11) = RIGHT(regexp_replace(o.customer_phone, '\\D', '', 'g'), 11)
         )
         -- ...e no máximo 1 lembrete por telefone a cada 20h.
         AND NOT EXISTS (
           SELECT 1 FROM orders o4
           WHERE o4.id <> o.id AND o4.whatsapp_cobranca_enviado_em > now() - interval '20 hours'
             AND RIGHT(regexp_replace(o4.customer_phone, '\\D', '', 'g'), 11) = RIGHT(regexp_replace(o.customer_phone, '\\D', '', 'g'), 11)
         )
       ORDER BY o.created_at ASC LIMIT 1`,
      [LIMITE_MENSAGENS]
    );
    for (const pedido of rows) {
      const telefone = telefoneParaE164(pedido.customer_phone);
      if (telefone && await estaDescadastradoWhatsApp(telefone)) {
        // Pediu pra sair: não cobra mais esse pedido (encerra a série).
        console.log(`Cobrança pulada pro pedido #${pedido.id} — telefone pediu pra sair.`);
        await pool.query(`UPDATE orders SET whatsapp_cobranca_contagem = $1 WHERE id = $2`, [LIMITE_MENSAGENS, pedido.id]);
        continue;
      }
      if (telefone) {
        const primeiroNome = String(pedido.customer_name || '').trim();
        try {
          const comNumero = nomeParaMensagem(primeiroNome) !== SEM_NOME && await templateAprovadoWhatsApp(WHATSAPP_TEMPLATES.pagamento_numero);
          const segundo = comNumero && pedido.contagem > 0 && await templateAprovadoWhatsApp(WHATSAPP_TEMPLATES.pagamento_numero_2);
          const modelo = segundo ? WHATSAPP_TEMPLATES.pagamento_numero_2 : comNumero ? WHATSAPP_TEMPLATES.pagamento_numero : pedido.contagem === 0 && await templateAprovadoWhatsApp(WHATSAPP_TEMPLATES.lembrete_pagamento)
            ? WHATSAPP_TEMPLATES.lembrete_pagamento : WHATSAPP_TEMPLATES.cobranca_pendente;
          await enviarTemplateWhatsApp(telefone, modelo, { nome_cliente: primeiroNome, ...(comNumero ? { numero_pedido: pedido.id } : {}) });
          console.log(`WhatsApp de cobrança de pagamento pendente enviado pro pedido #${pedido.id}.`);
        } catch (err) {
          console.error(`Falha ao enviar WhatsApp de cobrança pro pedido #${pedido.id}:`, err.message);
        }
      }
      // Avança a contagem mesmo em falha de envio, igual aos outros fluxos —
      // evita ficar tentando pro mesmo pedido a cada rodada pra sempre.
      await pool.query(
        `UPDATE orders SET whatsapp_cobranca_contagem = COALESCE(whatsapp_cobranca_contagem, 0) + 1, whatsapp_cobranca_enviado_em = now() WHERE id = $1`,
        [pedido.id]
      );
    }
  } catch (err) {
    console.error('Erro ao processar fila de cobrança de pagamento pendente:', err);
  }
}

// Follow-up de conversa que esfriou com interesse real (ver
// marcarInteresseSemFechamento) — diferente do reengajamento acima, que é
// por cadastro/lead a cada 7 dias: esse é por conversa específica, uns dias
// depois, perguntando se a pessoa decidiu sobre o produto que ela
// demonstrou interesse. Pula o envio (sem reprocessar de novo) se o cliente
// já comprou desde que a conversa esfriou — nesse caso o follow-up só
// cumprimentaria algo que já virou venda.
async function processarFilaFollowUpInteresse() {
  if (!pool || getStatusWhatsApp() !== 'conectado') return;
  if (automacoesWhatsAppPausadas()) return;
  if (!dentroDoHorarioComercial()) return;
  try {
    const { rows } = await pool.query(
      `SELECT id, phone, produto_interesse FROM whatsapp_followups
       WHERE enviado_em IS NULL AND criado_em <= now() - interval '2 days'
         AND (voltar_em IS NULL OR voltar_em <= now())
       ORDER BY criado_em ASC LIMIT 1`
    );
    for (const followup of rows) {
      const telefone = telefoneParaE164(followup.phone);
      if (!telefone) {
        await pool.query(`UPDATE whatsapp_followups SET enviado_em = now() WHERE id = $1`, [followup.id]);
        continue;
      }
      try {
        const { rows: comprou } = await pool.query(
          `SELECT 1 FROM orders
           WHERE status = 'approved'
             AND RIGHT(regexp_replace(customer_phone, '\\D', '', 'g'), 11) = RIGHT(regexp_replace($1, '\\D', '', 'g'), 11)
             AND created_at >= (SELECT criado_em FROM whatsapp_followups WHERE id = $2)
           LIMIT 1`,
          [telefone, followup.id]
        );
        if (comprou.length > 0) {
          console.log(`Follow-up de interesse pulado pro telefone ${telefone} — já comprou desde então.`);
        } else if (!(await temConsentimentoMarketingWhatsApp(telefone))) {
          console.log(`Follow-up de interesse pulado pro telefone ${telefone} — sem opt-in de WhatsApp (só conversar com a gente não conta).`);
        } else if (await estaDescadastradoWhatsApp(telefone)) {
          console.log(`Follow-up de interesse pulado pro telefone ${telefone} — telefone pediu "SAIR" antes.`);
        } else {
          const nomeFormatado = await nomeDoTelefone(telefone);
          await enviarTemplateWhatsApp(telefone, WHATSAPP_TEMPLATES.followup_interesse, {
            nome_cliente: nomeFormatado,
            produto_interesse: followup.produto_interesse || 'o café'
          });
          console.log(`WhatsApp de follow-up de interesse enviado pro telefone ${telefone}.`);
        }
      } catch (err) {
        console.error(`Falha ao enviar follow-up de interesse pro telefone ${telefone}:`, err.message);
      }
      await pool.query(`UPDATE whatsapp_followups SET enviado_em = now() WHERE id = $1`, [followup.id]);
    }
  } catch (err) {
    console.error('Erro ao processar fila de follow-up de interesse do WhatsApp:', err);
  }
}

// Retoma, uma única vez, uma conversa de atendimento que esfriou à noite:
// cliente mandou mensagem, a IA respondeu, e ele nunca mais respondeu depois
// disso. Às 8h da manhã (ainda dentro das 24h da última mensagem dele, então
// pode mandar texto livre, sem precisar de template aprovado) manda um "oi,
// tudo bem?" casual pra puxar a conversa de novo — só uma vez por esfriada,
// nunca insiste todo dia (assim que manda esse "oi", ele vira a mensagem mais
// recente da conversa, então não bate mais no filtro "última mensagem foi
// ontem à noite" pras próximas rodadas).
//
// Fica só nessa janela de 1h (8h-9h) de propósito — não dá pra alargar pro
// dia todo: quem esfriou lá pelas 18h de ontem só continua dentro das 24h
// (texto livre liberado) até lá pelas 18h de hoje, e abrir esse envio pra
// qualquer hora do dia arriscaria mandar fora dessa janela. Por isso, em vez
// de alargar o horário, o LIMIT por rodada subiu de 1 pra 5 — com 6 rodadas
// de 10 min nessa 1h, dá pra zerar até 30 conversas esfriadas numa única
// manhã (contra 6 antes), sem tirar o espaçamento entre envios que evita
// parecer rajada de mensagem pro WhatsApp.
// Despedida ou fechamento curto ("obrigado", "valeu, tchau", "ok, combinado"):
// a conversa terminou bem, não "ficou parada".
const PADRAO_DESPEDIDA = /^(ok+|okay|blz|beleza|show|top|perfeito|combinado|certo|ta bom|tá bom|fechado|obrigad[oa]s?|obg|valeu|vlw|tchau|ate mais|até mais|ate logo|até logo|falou|flw|abraco|abraço|abs|bom dia|boa tarde|boa noite|amem|amém|deus te abencoe|deus te abençoe|tmj)([\s!.,;:]+(ok+|obrigad[oa]s?|valeu|tchau|ate mais|até mais|abraco|abraço|abs|boa noite|bom dia|boa tarde|deus abencoe|deus abençoe|pela ajuda|tmj|😊|🙏|👍))*[\s!.,;:😊🙏👍]*$/iu;

async function motivoParaNaoRetomarConversa(phone) {
  if (await estaDescadastradoWhatsApp(phone)) return 'pediu pra sair';
  const digitos = ultimosDigitosTelefone(phone);
  if (digitos === (await buscarMensagemConfig('relatorio_semanal_telefone')).slice(-11)) return 'é da equipe (relatório semanal)';
  const { rows: escal } = await pool.query(
    `SELECT 1 FROM whatsapp_escalacoes WHERE respondido_em IS NULL AND created_at > now() - interval '3 days'
       AND (RIGHT(regexp_replace(telefone_cliente, '\\D', '', 'g'), 11) = $1 OR telefone_cliente = $1) LIMIT 1`,
    [digitos]
  );
  if (escal.length) return 'está esperando resposta da equipe';
  const { rows: pedidos } = await pool.query(
    `SELECT 1 FROM orders WHERE created_at > now() - interval '36 hours'
       AND (RIGHT(regexp_replace(customer_phone, '\\D', '', 'g'), 11) = $1 OR whatsapp_id = $1) LIMIT 1`,
    [digitos]
  );
  if (pedidos.length) return 'fez pedido nas últimas 36h (cobrança/confirmação já cuidam)';
  const { rows: aCaminho } = await pool.query(
    `SELECT 1 FROM orders WHERE status = 'approved' AND melhorenvio_order_id IS NOT NULL AND entregue_em IS NULL
       AND created_at > now() - interval '30 days'
       AND (RIGHT(regexp_replace(customer_phone, '\\D', '', 'g'), 11) = $1 OR whatsapp_id = $1) LIMIT 1`,
    [digitos]
  );
  if (aCaminho.length) return 'está esperando um pedido chegar';
  const { rows: ultimaCliente } = await pool.query(
    `SELECT content FROM whatsapp_mensagens WHERE phone = $1 AND role = 'user' ORDER BY created_at DESC LIMIT 1`,
    [phone]
  );
  const texto = String(ultimaCliente[0]?.content || '').trim();
  if (!texto) return 'nunca escreveu';
  if (pareceMensagemDeRobo(texto)) return 'parece robô de outra empresa';
  // Só mandou algo que a API não mostra (figurinha, enquete...), sem escrever
  // nada: não existe conversa pra retomar.
  if (/^\[o cliente mandou um tipo de mensagem que você não consegue ver por aqui( — tipo: [^\]]*)?\]$/.test(texto)) return 'última mensagem não era legível';
  if (texto.length <= 60 && PADRAO_DESPEDIDA.test(texto.normalize('NFC'))) return 'já tinha se despedido';
  // 23/12/2026 (ok do dono): passadas 24h da última mensagem do cliente, a
  // Meta só deixa a loja puxar assunto com quem autorizou receber mensagens.
  if (!(await clienteDentroDaJanela24h(phone)) && !(await temConsentimentoMarketingWhatsApp(phone))) return 'passou de 24h e não autorizou mensagens';
  return null;
}

async function processarFilaRetomarConversaWhatsApp() {
  // DESATIVADA em 23/11/2026 (toggle em /admin/whatsapp, chave
  // "retomar_conversa_pausado" no banco — ver fluxoPausado): a conta do
  // WhatsApp Business (Café Oro Brasiliano) foi banida pela Meta nesse mesmo
  // dia por "spam ou outro tipo de comunicação não permitida" — mandava
  // texto livre por iniciativa da loja (não é resposta a cliente nenhum) pra
  // quem não interage mais, o padrão que sistemas antispam da Meta mais
  // pegam, janela de 24h técnica à parte. Em 25/11/2026 trocou pra enviar
  // via template aprovado ("retomar_conversa_atendimento_v2" desde
  // 30/11/2026, submetido à Meta e ainda aguardando aprovação) — enquanto
  // não aprovar, reativar pelo
  // painel só gera tentativa de envio com erro (cai no catch, não manda
  // nada), nunca volta a mandar texto livre.
  if (await fluxoPausado('retomar_conversa_pausado')) return;
  if (!pool || getStatusWhatsApp() !== 'conectado') return;
  if (automacoesWhatsAppPausadas()) return;
  let horaBrasilia = Number(
    new Intl.DateTimeFormat('en-US', { timeZone: 'America/Sao_Paulo', hour: 'numeric', hour12: false }).format(new Date())
  );
  if (horaBrasilia === 24) horaBrasilia = 0;
  if (horaBrasilia !== 8) return;
  try {
    const { rows } = await pool.query(
      `SELECT phone FROM (
         SELECT DISTINCT ON (phone) phone, role, created_at
         FROM whatsapp_mensagens
         WHERE phone NOT IN ($1, $2, $3)
         ORDER BY phone, created_at DESC
       ) ultima
       WHERE role = 'assistant'
         AND (created_at AT TIME ZONE 'America/Sao_Paulo')::date = (now() AT TIME ZONE 'America/Sao_Paulo')::date - interval '1 day'
         AND EXTRACT(HOUR FROM created_at AT TIME ZONE 'America/Sao_Paulo') >= 18
       LIMIT 5`,
      [TELEFONE_TESTE_IA, OWNER_WHATSAPP_NUMBER, JOAO_FINANCEIRO_WHATSAPP_NUMBER]
    );
    for (const { phone } of rows) {
      try {
        // 08/12/2026: antes mandava pra qualquer conversa parada, inclusive
        // pra quem tinha acabado de pedir pra sair, quem já tinha se
        // despedido, quem estava esperando a equipe e robô de outra empresa.
        const motivoPular = await motivoParaNaoRetomarConversa(phone);
        if (motivoPular) {
          console.log(`Retomada de conversa pulada pra ${phone} — ${motivoPular}.`);
          continue;
        }
        const nomeFormatado = await nomeDoTelefone(phone);
        // Na fila do telefone do cliente — ele está quieto desde ontem, mas
        // nada impede que mande mensagem bem na hora que esse envio roda
        // (ver executarEmFilaPorTelefone em whatsapp-oficial.js). Template,
        // não texto livre (ver comentário da função) — se a Meta ainda não
        // aprovou "retomar_conversa_atendimento", a chamada abaixo só falha
        // (cai no catch, nada é enviado) em vez de arriscar texto livre.
        await executarEmFilaPorTelefone(phone, async () => {
          await enviarTemplateWhatsApp(phone, WHATSAPP_TEMPLATES.retomar_conversa, { nome_cliente: nomeFormatado });
        });
        console.log(`WhatsApp de retomada de conversa enviado pra ${phone}.`);
      } catch (err) {
        console.error(`Falha ao retomar conversa com ${phone}:`, err.message);
      }
    }
  } catch (err) {
    console.error('Erro ao processar fila de retomada de conversa do WhatsApp:', err);
  }
}

// 24/12/2026, pedido do dono: se um caso passado pra ele ficar 1h sem resposta,
// avisa de novo, uma vez só por caso. Só das 7h às 20h; o que venceu de noite
// sai às 7h. Com mais de 24h não lembra: já não dá pra responder ao cliente em
// texto livre. Caso marcado como resolvido no painel não conta.
async function lembrarDonoCasosParados() {
  if (!pool || getStatusWhatsApp() !== 'conectado' || !dentroDoHorarioComercial()) return;
  try {
    const { rows } = await pool.query(
      `UPDATE whatsapp_escalacoes e SET lembrete_em = now()
       WHERE respondido_em IS NULL AND lembrete_em IS NULL
         AND created_at <= now() - interval '1 hour' AND created_at > now() - interval '24 hours'
         AND NOT EXISTS (SELECT 1 FROM whatsapp_escalacoes r
           WHERE RIGHT(r.telefone_cliente, 11) = RIGHT(e.telefone_cliente, 11) AND r.respondido_em > e.created_at)
         AND NOT EXISTS (SELECT 1 FROM whatsapp_reclamacoes_resolvidas s
           WHERE RIGHT(s.telefone, 11) = RIGHT(e.telefone_cliente, 11) AND s.resolvido_em >= e.created_at)
       RETURNING id, telefone_cliente, motivo, created_at`
    );
    const porTelefone = new Map();
    for (const r of rows.sort((a, b) => a.created_at - b.created_at)) {
      const chave = ultimosDigitosTelefone(r.telefone_cliente);
      porTelefone.set(chave, { ...r, ids: [...(porTelefone.get(chave)?.ids || []), r.id] });
    }
    for (const c of porTelefone.values()) {
      try {
        await enviarTemplateWhatsApp(OWNER_WHATSAPP_NUMBER, WHATSAPP_TEMPLATES.escalacao, {
          telefone_cliente: rotuloCliente(c.telefone_cliente),
          motivo: motivoComLinkConversa(`LEMBRETE, esperando sua resposta há mais de 1 hora: ${c.motivo || 'não especificado'}`, c.telefone_cliente, '/admin')
        });
      } catch (err) {
        await pool.query('UPDATE whatsapp_escalacoes SET lembrete_em = NULL WHERE id = ANY($1)', [c.ids]);
        console.error('Falha ao lembrar o dono de um caso parado:', err.message);
      }
    }
  } catch (err) {
    console.error('Erro ao procurar casos sem resposta do dono:', err.message);
  }
}

module.exports = {
  lembrarDonoCasosParados,
  atualizarEntregas,
  processarFilaBoasVindasWhatsApp,
  processarFilaFeedbackWhatsApp,
  processarFilaRecompraWhatsApp,
  processarCampanhaLembreteBrinde,
  processarFilaReengajamentoWhatsApp,
  processarFilaCobrancaPagamentoPendente,
  processarFilaFollowUpInteresse,
  PADRAO_DESPEDIDA,
  motivoParaNaoRetomarConversa,
  processarFilaRetomarConversaWhatsApp,
};
