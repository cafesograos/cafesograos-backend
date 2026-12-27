// O que acontece quando chega mensagem no WhatsApp: SAIR, respostas do dono, IA de atendimento.
// (Parte do antigo server.js, dividido em 21/12/2026. O código foi só mudado
// de lugar, sem alteração.)

const Sentry = require('@sentry/node');
const { PRODUCTS } = require('./products');
const { definirHandlerMensagem, enviarMensagemWhatsApp, executarEmFilaPorTelefone } = require('./whatsapp-oficial');
const { pool } = require('./db');
const { chaveConversa } = require('./telefone');
const { responderDono, responderMensagem, salvarMensagem, salvarRespostaAssistente } = require('./whatsapp-ia');
const { blackFridayInfoParaPrompt, enviarImagemPromocionalViaAtendimento, enviarLaudoViaAtendimento } = require('./regras');
const { OWNER_WHATSAPP_NUMBER, clienteDentroDaJanela24h, escalarAtendimento, notificarAtacadoJoao, notificarTrocaDevolucao, pareceMensagemDeRobo, registrarAutorizacaoPedidoWhatsApp, registrarDescadastroWhatsApp } = require('./whatsapp-envio');
const { buscarClienteConhecido, calcularFretePreviewViaAtendimento, consultarPedidoPorTelefone, contatosProativosHoje, criarPedidoViaAtendimento, marcarInteresseSemFechamento, resumoAtendimentosHoje, vendasWhatsappHoje } = require('./atendimento');
const { membroDaEquipe, tratarMensagemDaEquipe } = require('./relatorio-semanal');

const ultimoAvisoFalhaIA = new Map();
definirHandlerMensagem(async (telefone, texto, jidOriginal, imagens) => {
  // Opt-out de marketing ("Responda SAIR", texto obrigatório em todo
  // template de categoria Marketing) -- intercepta ANTES da IA de
  // atendimento, pra nunca deixar o fluxo normal continuar com alguém que
  // acabou de pedir pra não receber mais divulgação. Confirma de volta em
  // texto livre (dentro da janela de 24h de boa, já que a pessoa acabou de
  // mandar mensagem agora mesmo). Nunca intercepta o número do DONO -- ele
  // não é cliente, "sair" na mensagem dele é só language normal
  // ("vou sair agora", etc.), não um pedido de opt-out.
  //
  // Exige "sair" como uma LINHA inteira (trim + ignora pontuação final),
  // não qualquer uso da palavra -- o agrupador de mensagens (ver
  // JANELA_AGRUPAMENTO_MS em whatsapp-oficial.js) junta várias bolhas
  // mandadas em sequência com \n antes de chegar aqui, então "Obrigado" e
  // "SAIR" em bolhas separadas viram "Obrigado\nSAIR" -- precisa achar a
  // linha "SAIR" sozinha ali dentro. Isso também evita falso positivo em
  // frases comuns tipo "posso sair pra buscar na loja?" ou "vou sair de
  // viagem", que têm a palavra mas não são um pedido de opt-out.
  const ehMensagemDoDono = chaveConversa(telefone) === OWNER_WHATSAPP_NUMBER.replace(/\D/g, '');
  // 03/12/2026: além de "sair", aceita as outras palavras isoladas mais
  // comuns pra pedir pra parar (a Meta exige respeitar qualquer pedido, não
  // só a palavra do template). Frases mais longas ("não quero mais
  // receber") ficam com a IA, que chama registrar_descadastro.
  const pediuSair = !ehMensagemDoDono && String(texto || '').split('\n').some((linha) => /^\s*(sair|pare|parar|stop|descadastrar|descadastre|descadastra)\s*[.!?,]*\s*$/i.test(linha));
  if (pool && pediuSair) {
    // Salva a mensagem recebida ANTES de interceptar -- sem isso,
    // clienteDentroDaJanela24h() (que lê whatsapp_mensagens procurando a
    // última mensagem do cliente) nunca saberia que essa pessoa acabou de
    // mandar mensagem agora, e uma escalação pendente dela ficaria presa
    // achando que já passou da janela de 24h mesmo ela tendo acabado de
    // escrever "sair".
    await salvarMensagem(pool, telefone, 'user', texto);
    await registrarDescadastroWhatsApp(telefone);
    await enviarMensagemWhatsApp(telefone, 'Tudo bem, obrigado pelo retorno! Não vamos mais entrar em contato. Qualquer coisa, estamos à disposição 😊');
    await salvarRespostaAssistente(pool, telefone, 'Tudo bem, obrigado pelo retorno! Não vamos mais entrar em contato. Qualquer coisa, estamos à disposição 😊');
    return;
  }
  // Mensagem do próprio dono pro número da loja: pode ser (a) a resposta
  // dele pra uma escalação pendente — repassa pro cliente esperando — ou
  // (b) uma pergunta administrativa sobre o negócio ("teve venda hoje?",
  // "como estão os atendimentos?"). Quem decide qual das duas é a própria
  // IA administrativa (responderDono, em whatsapp-ia.js) — ela recebe o
  // contexto da escalação pendente (se houver) e só repassa pro cliente
  // quando tiver certeza; se não tiver, pergunta pro dono em vez de
  // adivinhar. Antes disso era uma regra fixa (qualquer mensagem = repasse
  // sempre que houvesse escalação pendente) e isso já mandou pergunta
  // administrativa pro cliente errado por engano — não pode repetir.
  if (pool && ehMensagemDoDono) {
    if (!process.env.ANTHROPIC_API_KEY) return;
    // responderDono não tem suporte a imagem (só a conversa com cliente
    // tem, ver FOTOS no prompt) — se o dono mandar só uma foto sem nenhum
    // texto junto, "texto" chega vazio aqui e a API da Anthropic recusa
    // content vazio. Avisa o próprio dono de volta (não só no log do
    // servidor, que ele nunca vê) pra ele saber que precisa escrever
    // alguma coisa junto da foto da próxima vez.
    if (!texto) {
      console.log('[whatsapp-ia] mensagem do dono sem texto (provável foto sem legenda) — assistente administrativo não lê imagem ainda.');
      await enviarMensagemWhatsApp(OWNER_WHATSAPP_NUMBER, 'Recebi sua foto, mas ainda não consigo ler imagem nessa conversa com você — escreve o que precisa em texto, por favor.');
      return;
    }
    try {
      // Pega TODAS as escalações pendentes, não só a mais antiga — com só
      // uma, o sistema assumia "só pode ser essa" sem checar; se dois
      // clientes diferentes escalarem antes do dono responder qualquer um
      // dos dois, uma resposta pensada pro mais recente ia pro mais antigo
      // por engano. Agora a IA administrativa vê a lista toda e escolhe o
      // escalacao_id certo (ou pergunta, se não for óbvio) — ver
      // montarSystemPromptAdmin em whatsapp-ia.js.
      const { rows: escalacoesPendentes } = await pool.query(
        // 08/12/2026: só as dos últimos 3 dias -- mais antiga que isso já
        // passou da janela de 24h do cliente (não dá pra repassar texto livre)
        // e ficava pendurada confundindo a escolha de "qual cliente".
        `SELECT id, telefone_cliente, motivo FROM whatsapp_escalacoes WHERE respondido_em IS NULL AND created_at > now() - interval '3 days' ORDER BY created_at ASC`
      );
      console.log(`[whatsapp-ia] mensagem do dono${escalacoesPendentes.length ? ` (${escalacoesPendentes.length} escalação(ões) pendente(s))` : ''}: "${texto.slice(0, 80)}"`);
      const resposta = await responderDono(texto, {
        vendasWhatsappHoje,
        resumoAtendimentosHoje,
        contatosProativosHoje,
        escalacoesPendentes,
        responderClientePendente: async (escalacaoId, textoParaCliente) => {
          const alvo = escalacoesPendentes.find((e) => e.id === escalacaoId);
          if (!alvo) throw new Error(`Escalação #${escalacaoId} não encontrada ou já respondida.`);
          // Escalação pendente há mais de 24h não significa cliente ainda
          // dentro da janela — se ele não mandou nenhuma mensagem nova nesse
          // meio tempo, texto livre aqui seria fora da janela de 24h da Meta.
          if (!(await clienteDentroDaJanela24h(alvo.telefone_cliente))) {
            throw new Error(`Já se passaram mais de 24h desde a última mensagem desse cliente — não dá pra mandar texto livre sem arriscar a conta (regra da Meta). Espere ele escrever de novo ou fale por outro canal.`);
          }
          // Na fila do telefone do CLIENTE (não do dono) — essa escrita
          // toca o histórico dele, então não pode rodar ao mesmo tempo que
          // uma rodada da IA em andamento pra esse mesmo número (ver
          // executarEmFilaPorTelefone em whatsapp-oficial.js).
          await executarEmFilaPorTelefone(alvo.telefone_cliente, async () => {
            await enviarMensagemWhatsApp(alvo.telefone_cliente, textoParaCliente);
            await salvarRespostaAssistente(pool, alvo.telefone_cliente, textoParaCliente);
          });
          await pool.query(`UPDATE whatsapp_escalacoes SET respondido_em = now() WHERE id = $1`, [alvo.id]);
          console.log(`[whatsapp-ia] resposta do dono repassada pra ${alvo.telefone_cliente} (escalação #${alvo.id}).`);
        }
      });
      if (resposta) await enviarMensagemWhatsApp(OWNER_WHATSAPP_NUMBER, resposta);
    } catch (err) {
      console.error('[whatsapp-ia] falha ao tratar mensagem do dono:', err.message);
    }
    return;
  }

  // João e quem manda o relatório semanal não são clientes: vai pro dono.
  const membro = await membroDaEquipe(telefone);
  if (membro) {
    await tratarMensagemDaEquipe(membro, telefone, texto, imagens);
    return;
  }

  // Robô de outra empresa (07/12/2026): em 04/12 o "cliente" era o atendimento
  // automático de alguma empresa ("Por favor, escolha uma das opções") e as
  // duas IAs ficaram conversando até o robô de lá desistir. A IA responde a
  // primeira mensagem desse tipo (ver regra MENSAGEM AUTOMÁTICA no prompt);
  // da segunda em diante, dentro de 30 min, só registra e não responde.
  if (pool && pareceMensagemDeRobo(texto)) {
    try {
      const { rows: recentes } = await pool.query(
        `SELECT content FROM whatsapp_mensagens WHERE phone = $1 AND role = 'user' AND created_at > now() - interval '30 minutes' ORDER BY created_at DESC LIMIT 5`,
        [telefone]
      );
      if (recentes.some((r) => pareceMensagemDeRobo(r.content))) {
        await salvarMensagem(pool, telefone, 'user', texto);
        console.log(`[whatsapp-ia] ${telefone} parece robô de menu automático (2ª mensagem do tipo) — sem resposta.`);
        return;
      }
    } catch (err) {
      console.error('[whatsapp-ia] falha ao checar mensagem de robô — seguindo normal:', err.message);
    }
  }

  if (!process.env.ANTHROPIC_API_KEY) {
    console.log(`[whatsapp-ia] ANTHROPIC_API_KEY não definida — ignorando mensagem de ${telefone}.`);
    return;
  }
  console.log(`[whatsapp-ia] gerando resposta pra ${telefone}...`);
  try {
    const { texto: resposta, partes, esperaMs, textoParaHistorico } = await responderMensagem(telefone, texto, {
      pool, PRODUCTS, criarPedidoViaAtendimento, calcularFretePreviewViaAtendimento, consultarPedidoPorTelefone, escalarAtendimento, notificarTrocaDevolucao, buscarClienteConhecido, marcarInteresseSemFechamento,
      registrarDescadastro: registrarDescadastroWhatsApp,
      notificarAtacado: notificarAtacadoJoao,
      registrarAutorizacaoPedido: registrarAutorizacaoPedidoWhatsApp,
      blackFridayInfo: blackFridayInfoParaPrompt(),
      enviarImagemPromocional: enviarImagemPromocionalViaAtendimento,
      enviarLaudo: enviarLaudoViaAtendimento
    }, imagens);
    console.log(`[whatsapp-ia] resposta gerada pra ${telefone} (espera ${Math.round(esperaMs / 1000)}s, ${partes.length} msg(s)): "${(resposta || '').slice(0, 80)}"`);
    if (resposta) {
      // Espera no ritmo da conversa (ver calcularEsperaMs em whatsapp-ia.js)
      // antes de enviar, pra não parecer resposta instantânea de robô.
      await new Promise((resolve) => setTimeout(resolve, esperaMs));
      // Responde pro JID exato que mandou a mensagem (pode ser "@lid", não
      // necessariamente "@s.whatsapp.net") — ver nota em enviarMensagemWhatsApp.
      // Quando o modelo divide a resposta (ver "MENSAGENS MÚLTIPLAS" no
      // prompt), manda uma de cada vez com uma pausa curta entre elas, pra
      // imitar alguém digitando mensagens em sequência em vez de despejar
      // tudo de uma vez. `partes` nunca vem vazio aqui (responderMensagem já
      // garante isso, com um fallback que bate com o que foi salvo). Cada
      // envio é isolado (try/catch por parte, sem abortar o laço) justamente
      // pra poder salvar o histórico com segurança logo depois: se uma falha
      // aqui propagasse, a resposta nunca seria salva e a IA "esqueceria" de
      // uma ação já tomada (ex.: achar que nunca gerou o link de pagamento
      // e gerar um segundo).
      let sucessos = 0;
      for (let i = 0; i < partes.length; i++) {
        if (i > 0) await new Promise((resolve) => setTimeout(resolve, 1500 + Math.floor(Math.random() * 1500)));
        try {
          await enviarMensagemWhatsApp(jidOriginal || telefone, partes[i]);
          sucessos++;
        } catch (err) {
          console.error(`[whatsapp-ia] falha ao enviar parte ${i + 1}/${partes.length} pra ${telefone}:`, err.message);
        }
      }
      if (sucessos < partes.length) {
        // Uma ou mais partes não saíram — sem esse alerta, isso só
        // apareceria como console.error perdido no meio do log, e ninguém
        // notaria que o cliente recebeu uma resposta incompleta (ou nada).
        Sentry.captureMessage(
          `[whatsapp-ia] ${partes.length - sucessos}/${partes.length} parte(s) da resposta falharam ao enviar pro telefone ${telefone}.`,
          { level: sucessos === 0 ? 'error' : 'warning' }
        );
      }
      // Salva no histórico depois de tentar enviar (não importa se alguma
      // parte falhou — ver comentário acima sobre por que cada envio é
      // isolado): calcularEsperaMs usa o created_at desta linha como "quando
      // a resposta anterior foi enviada" pra calcular o ritmo da próxima, e
      // salvar antes da espera/envio inflaria esse tempo artificialmente.
      await salvarRespostaAssistente(pool, telefone, textoParaHistorico || resposta);
      console.log(`[whatsapp-ia] ${sucessos}/${partes.length} parte(s) da resposta enviada(s) pra ${jidOriginal || telefone}.`);
    }
  } catch (err) {
    // 03/12/2026: antes só logava -- o cliente ficava sem resposta e ninguém
    // sabia. Agora: avisa o cliente (ele acabou de escrever, então está dentro
    // da janela de 24h e texto livre é permitido), registra no Sentry e abre
    // uma escalação pro dono (mesmo caminho do "falar com humano", que já
    // cuida de como avisar o dono).
    console.error(`[whatsapp-ia] falha ao responder ${telefone}:`, err.message);
    Sentry.captureException(err, { extra: { origem: 'whatsapp-ia-responder', telefone } });
    // Se a API ficar fora do ar, cada mensagem nova cairia aqui de novo: avisa
    // o cliente e o dono no máximo 1 vez a cada 30 min por telefone.
    const agoraFalha = Date.now();
    if (agoraFalha - (ultimoAvisoFalhaIA.get(telefone) || 0) < 30 * 60 * 1000) return;
    ultimoAvisoFalhaIA.set(telefone, agoraFalha);
    const avisoFalha = 'Opa, tive um probleminha aqui pra te responder agora. Já avisei a equipe e alguém te responde em breve!';
    try {
      await enviarMensagemWhatsApp(jidOriginal || telefone, avisoFalha);
      if (pool) await salvarRespostaAssistente(pool, telefone, avisoFalha);
    } catch (errAviso) {
      console.error(`[whatsapp-ia] falha ao avisar ${telefone} sobre o erro:`, errAviso.message);
    }
    try {
      await escalarAtendimento(telefone, `A IA falhou ao responder (${String(err.message || err).slice(0, 120)}). Última mensagem do cliente: "${String(texto || '').slice(0, 200)}"`);
    } catch (errEscalar) {
      console.error(`[whatsapp-ia] falha ao escalar erro de ${telefone}:`, errEscalar.message);
    }
  }
});

module.exports = {
  ultimoAvisoFalhaIA,
};
