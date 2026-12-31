const { Pool } = require('pg');
// Só pro try/catch das 2 criações de índice únicas mais abaixo -- instrument.js
// já inicializa o Sentry antes de qualquer require de server.js (inclusive
// este arquivo), então esse require aqui só pega a mesma instância global.
const Sentry = require('@sentry/node');

const pool = process.env.DATABASE_URL
  ? new Pool({
      connectionString: process.env.DATABASE_URL,
      // Banco de teste local/GitHub não tem SSL (sslmode=disable na URL);
      // produção (Railway) continua sempre com SSL.
      ssl: /sslmode=disable/.test(process.env.DATABASE_URL) ? false : { rejectUnauthorized: false }
    })
  : null;

async function initDb() {
  if (!pool) {
    console.warn('AVISO: DATABASE_URL não está definido. Pedidos não serão salvos.');
    return;
  }
  await pool.query(`
    CREATE TABLE IF NOT EXISTS melhorenvio_tokens (
      id SERIAL PRIMARY KEY,
      access_token TEXT,
      refresh_token TEXT,
      expires_at TIMESTAMPTZ,
      updated_at TIMESTAMPTZ DEFAULT now()
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS orders (
      id SERIAL PRIMARY KEY,
      preference_id TEXT UNIQUE,
      payment_id TEXT,
      status TEXT DEFAULT 'pending',
      customer_name TEXT,
      customer_email TEXT,
      customer_phone TEXT,
      cep TEXT,
      address TEXT,
      address_number TEXT,
      address_complement TEXT,
      neighborhood TEXT,
      city TEXT,
      state TEXT,
      items JSONB,
      shipping_cost NUMERIC,
      total NUMERIC,
      created_at TIMESTAMPTZ DEFAULT now()
    );
  `);
  // Pedido já existia sem essa coluna em produção — ADD COLUMN IF NOT EXISTS
  // garante que o campo apareça sem precisar recriar a tabela.
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS tracking_code TEXT;`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS free_gift BOOLEAN DEFAULT false;`);
  // O item físico do brinde (Drip Coffee grátis) já vai dentro de `items`
  // desde a CRIAÇÃO do pedido — diferente do cupom de 5% (que só existe na
  // aprovação), não tem como "tirar" o brinde físico de um pedido depois
  // que ele foi criado. Por isso, se dois pedidos concorrentes do mesmo
  // cliente (duas abas, ou site + WhatsApp) ambos nascerem com free_gift e
  // os DOIS forem aprovados, marcamos os DOIS lados (dentro de
  // gerarCupomBrindeSemDuplicar, em server.js — não dá pra saber qual dos
  // dois é "o original") pra avisar no painel admin que esse brinde físico
  // NÃO deve ser enviado de novo — o negócio é
  // operado manualmente, então o alerta pro humano que prepara o envio é a
  // trava real aqui, não um bloqueio automático na criação do pedido.
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS free_gift_duplicado BOOLEAN DEFAULT false;`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS discount_id INTEGER;`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS discount_percent NUMERIC;`);
  // Marcação manual do admin: "já lancei esse pedido no meu sistema de
  // vendas/contabilidade" — independente do status de pagamento/rastreio.
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS entrada_sistema BOOLEAN DEFAULT false;`);
  // 11/12/2026: aviso automático do pedido pago pro sistema de vendas
  // (POST /api/site/pedidos) — quando deu certo, quantas tentativas e o que
  // o sistema respondeu (Lançado / Pendente / repetido / erro).
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS sistema_vendas_enviado_em TIMESTAMPTZ;`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS sistema_vendas_tentativas INTEGER DEFAULT 0;`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS sistema_vendas_status TEXT;`);
  // Marca quando já mandamos o WhatsApp de pedir feedback (10 dias) e o de
  // lembrete de recompra (30 dias) desse pedido — pra fila nunca mandar duas
  // vezes pro mesmo pedido (ver server.js).
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS whatsapp_feedback_enviado_em TIMESTAMPTZ;`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS whatsapp_recompra_enviado_em TIMESTAMPTZ;`);
  // Cobrança de pagamento pendente (link de pagamento gerado mas pedido
  // nunca foi aprovado) — contagem vai até 3 (24h depois da criação, depois
  // 2 e 5 dias desde o ÚLTIMO ENVIO, ver processarFilaCobrancaPagamentoPendente
  // em server.js) e para sozinha se o pedido deixar de estar "pending" (foi
  // aprovado, cancelado etc.) antes da próxima rodada.
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS whatsapp_cobranca_contagem INTEGER DEFAULT 0;`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS whatsapp_cobranca_enviado_em TIMESTAMPTZ;`);
  // Quando a transportadora entregou de verdade (ver atualizarEntregas em
  // automacoes.js): o pedido de opinião só sai depois disso.
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS entregue_em TIMESTAMPTZ;`);
  // Código de rastreio que o cliente já recebeu no WhatsApp (ver avisarEnvioWhatsApp).
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS whatsapp_envio_codigo TEXT;`);
  // Qual transportadora/modalidade a Melhor Envio escolheu como mais barata
  // pra esse pedido — sem isso, na hora de gerar a etiqueta de verdade era
  // preciso recalcular o frete manualmente só pra descobrir qual usar.
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS shipping_carrier TEXT;`);
  // Id do serviço cotado na Melhor Envio (ex.: 4 = Jadlog .Package) — precisa
  // ser o mesmo serviço na hora de comprar a etiqueta de verdade, senão o
  // preço/prazo real pode não bater com o que foi cobrado do cliente.
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS shipping_service_id INTEGER;`);
  // Peso total (kg) usado na cotação — guardado pra reutilizar exatamente o
  // mesmo valor ao montar o volume na hora de comprar a etiqueta (os itens
  // salvos não guardam o id do produto, só título/quantidade/preço, então não
  // dava pra recalcular o peso com segurança a partir do pedido já salvo).
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS shipping_weight_kg NUMERIC;`);
  // De onde veio a COTAÇÃO usada pra decidir shipping_cost: 'melhorenvio'
  // (cotação real da transportadora) ou 'estimativa' (fallback de R$/kg
  // usado quando a Melhor Envio estava fora do ar na hora do pedido — ver
  // calcularFrete em shipping.js). Em pedido com frete grátis, shipping_cost
  // fica 0 mesmo assim (a regra de frete grátis zera o valor cobrado
  // independente da origem da cotação) — não confundir "cotação veio do
  // fallback" com "o cliente pagou um valor estimado". Guardado pra
  // conferência manual (painel/suporte) de um pedido específico — a IA de
  // atendimento não usa isso pra responder
  // reclamação de frete de pedido já criado (ver RECLAMAÇÃO DE FRETE no
  // prompt: sempre escala pro atendimento humano nesse caso, de propósito,
  // porque não dá pra confirmar com segurança qual pedido o cliente quer
  // dizer só pelo telefone).
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS shipping_origem TEXT;`);
  // CPF do cliente — passou a ser guardado (pedidos antigos ficam sem) só
  // porque a Melhor Envio exige o documento do destinatário pra emitir a
  // etiqueta. Não é mais descartado após a validação do checkout como antes;
  // a política de privacidade do site foi atualizada pra refletir isso.
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS customer_cpf TEXT;`);
  // 18/12/2026: pedido fechado pela IA no WhatsApp não pede mais CPF no chat
  // (regra da Meta). O cliente digita numa página do site (finalizar.html),
  // aberta por este código secreto, e de lá segue pro link de pagamento.
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS finalizar_token TEXT;`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS link_pagamento TEXT;`);
  await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_finalizar_token ON orders (finalizar_token) WHERE finalizar_token IS NOT NULL;`);
  // CNPJ do cliente, opcional -- só preenchido por quem quer nota fiscal de
  // empresa. Nunca usado pra etiqueta (isso continua com o CPF); existe só
  // pra aparecer no e-mail de novo pedido e no painel, já que antes não tinha
  // nenhum jeito de saber quem precisava de nota sem vasculhar a Melhor Envio.
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS customer_cnpj TEXT;`);
  // Id do item no carrinho/pedido da Melhor Envio depois de inserido — usado
  // nas chamadas seguintes (pagar, gerar etiqueta, imprimir, rastrear).
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS melhorenvio_order_id TEXT;`);
  // Marca o instante em que o pagamento da etiqueta (comprarEtiquetas, que
  // debita a carteira de verdade) foi confirmado — sem isso, uma falha
  // depois de pagar (ex.: gerarEtiquetas falhar, ou nunca achar o código de
  // rastreio) deixava o botão "Pagar e gerar etiqueta" livre pra clicar de
  // novo e cobrar a mesma etiqueta duas vezes.
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS melhorenvio_etiqueta_paga_em TIMESTAMPTZ;`);
  // Quanto a Melhor Envio cotou de verdade pelo envio (não é o mesmo que
  // shipping_cost, que é o que foi COBRADO do cliente -- em frete grátis
  // shipping_cost fica 0, mas a loja paga o valor real assim mesmo). Sem
  // isso não tinha como saber depois quanto cada envio custou de verdade
  // pra loja, só o extrato bruto da Melhor Envio (sem dizer qual pedido é qual).
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS melhorenvio_valor_real NUMERIC;`);
  // De onde veio o pedido — 'site' (checkout público, também o default dos
  // pedidos antigos sem essa coluna), 'whatsapp_ia' (fechado direto na
  // conversa com a IA) ou 'vendedor' (o João monta manualmente pro
  // cliente). Sem isso não tinha como separar "quem comprou pelo WhatsApp
  // hoje" do resto dos pedidos.
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS canal_venda TEXT NOT NULL DEFAULT 'site';`);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS reviews (
      id SERIAL PRIMARY KEY,
      customer_name TEXT NOT NULL,
      rating SMALLINT NOT NULL CHECK (rating BETWEEN 1 AND 5),
      comment TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending', -- pending | approved | rejected
      created_at TIMESTAMPTZ DEFAULT now()
    );
  `);
  await pool.query(`ALTER TABLE reviews ADD COLUMN IF NOT EXISTS product_line TEXT;`);
  // Comentário deixou de ser obrigatório — quem só quer deixar a nota (estrelas)
  // sem escrever nada também pode avaliar.
  await pool.query(`ALTER TABLE reviews ALTER COLUMN comment DROP NOT NULL;`);

  // Cupom de 5% gerado após a primeira compra aprovada, válido por 30 dias,
  // aplicado automaticamente pelo e-mail do cliente na próxima compra.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS discounts (
      id SERIAL PRIMARY KEY,
      customer_email TEXT NOT NULL,
      percent NUMERIC NOT NULL DEFAULT 5,
      created_at TIMESTAMPTZ DEFAULT now(),
      expires_at TIMESTAMPTZ NOT NULL,
      used_at TIMESTAMPTZ
    );
  `);

  // Cupom de influenciador — diferente do cupom de 5% de boas-vindas acima:
  // este é criado manualmente pelo dono (painel /admin/cupons), um código
  // por influenciador, e é reutilizável por qualquer cliente (não expira,
  // não é "queimado" depois de 1 uso, porque pessoas diferentes compram com
  // o mesmo código o tempo todo). O que trava o abuso (o mesmo CPF usando o
  // MESMO cupom várias vezes, por ex. o próprio influenciador se vendendo pra
  // si mesmo) é o par (cupom, CPF) em orders, não o cupom em si — ver
  // idx_orders_influencer_coupon_cpf_v2 mais abaixo e a validação em
  // /api/create-preference (server.js).
  await pool.query(`
    CREATE TABLE IF NOT EXISTS influencer_coupons (
      id SERIAL PRIMARY KEY,
      code TEXT NOT NULL UNIQUE,
      influencer_name TEXT NOT NULL,
      commission_percent NUMERIC NOT NULL,
      active BOOLEAN NOT NULL DEFAULT true,
      created_at TIMESTAMPTZ DEFAULT now()
    );
  `);
  // Quantas vendas (pending/approved/rejected) do MESMO cupom cada pessoa
  // pode fazer antes de travar -- default 1 mantém o comportamento de
  // sempre pra todo cupom já criado (1 por CPF). Cupom promocional mais
  // aberto (ex.: TEREREBRASIL, pedido do dono em 22/12/2026) usa um número
  // maior -- ver validação em /api/create-preference (rotas-site.js), que
  // conta por CPF, nome completo, e-mail OU endereço+número, qualquer um
  // que bater (de propósito mais rígido que o cupom de boas-vindas, que só
  // olha CPF -- aqui o risco aceito é travar um nome comum à toa, não
  // deixar um cupom promocional ser repetido à vontade).
  await pool.query(`ALTER TABLE influencer_coupons ADD COLUMN IF NOT EXISTS limite_por_pessoa INTEGER NOT NULL DEFAULT 1;`);
  // Cupom promocional TEREREBRASIL, pedido do dono em 22/12/2026: 5% de
  // desconto (igual todo cupom de influenciador, fixo no código -- ver
  // descontoPercent em rotas-site.js), mas até 3 usos por pessoa, não 1.
  // Sem comissão (0%): não é influenciador de verdade sendo pago, é cupom
  // promocional aberto. ON CONFLICT faz o insert não duplicar se o deploy
  // reiniciar (code já é UNIQUE) -- só roda de verdade na primeira vez.
  await pool.query(`
    INSERT INTO influencer_coupons (code, influencer_name, commission_percent, limite_por_pessoa)
    VALUES ('TEREREBRASIL', 'Tererê Brasil (cupom promocional)', 0, 3)
    ON CONFLICT (code) DO NOTHING;
  `);
  // Guardado em cada pedido: qual cupom (id, pra somar comissão no painel) e
  // o código em texto (pra aparecer no card do pedido sem precisar de JOIN,
  // mesmo padrão de shipping_carrier/shipping_service_id acima — campos
  // "foto" do momento da compra).
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS influencer_coupon_id INTEGER;`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS influencer_coupon_code TEXT;`);
  // Marca quando liberarCupomDePendentesAbandonados (server.js) limpou
  // discount_id/influencer_coupon_id desse pedido por ele estar pending ou
  // rejected há tempo demais — só serve de aviso pro caso (raríssimo) de uma
  // aprovação ainda mais tardia chegar depois disso: ver o alerta
  // correspondente em atualizarStatusPedido.
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS cupom_liberado_por_abandono BOOLEAN DEFAULT false;`);
  // Quando o pedido virou 'rejected' pela última vez (atualizarStatusPedido
  // grava) — usado só pra liberarCupomDePendentesAbandonados saber contar o
  // prazo de 'rejected' a partir de QUANDO foi recusado, não de quando foi
  // criado: um pedido que ficou pending por dias e só recusou agora não pode
  // liberar o cupom na mesma hora, senão não dá nem uma chance de
  // reconciliarPedidosPendentes corrigir uma recusa por engano antes de
  // soltar o cupom pra outro pedido pegar.
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS rejected_at TIMESTAMPTZ;`);
  // Backfill: pedido 'rejected' de antes dessa coluna existir (inclusive de
  // antes da própria InfinitePay, quando esse status podia vir de outro
  // provedor) fica com rejected_at NULL -- sem isso, reconciliarPedidosPendentes
  // e liberarCupomDePendentesAbandonados (ambos comparam "rejected_at > ou <
  // algo") nunca enxergam essa linha (NULL nessas comparações dá
  // desconhecido, não verdadeiro nem falso), e se ela tiver discount_id/
  // influencer_coupon_id, esse cupom fica reservado pra sempre sem nenhum
  // caminho de código que o libere. "now()" é o valor seguro: dá a esse
  // pedido antigo a MESMA janela de 1h que um 'rejected' novo ganha, nunca
  // libera o cupom antes da hora.
  await pool.query(`UPDATE orders SET rejected_at = now() WHERE status = 'rejected' AND rejected_at IS NULL;`);
  // API de Conversões da Meta (docs/instrucoes-site-checkout-e-capi.md):
  // dados do navegador no momento da compra (só o checkout do site manda --
  // pedido do vendedor e da IA do WhatsApp ficam sem isso, não tem como vir
  // de um navegador) pra mandar o Purchase pelo servidor também, e saber de
  // qual campanha cada pedido veio.
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS fbp TEXT;`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS fbc TEXT;`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS customer_ip TEXT;`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS customer_user_agent TEXT;`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS utm_source TEXT;`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS utm_medium TEXT;`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS utm_campaign TEXT;`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS utm_content TEXT;`);

  // Contatos captados pelo formulário "deixe seu e-mail/WhatsApp" — gente que
  // visitou o site mas ainda não comprou. E-mail normalizado (minúsculo, sem
  // espaço) e único, pra não duplicar quem preenche o formulário de novo.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS leads (
      id SERIAL PRIMARY KEY,
      name TEXT,
      email TEXT UNIQUE,
      phone TEXT,
      created_at TIMESTAMPTZ DEFAULT now()
    );
  `);
  // O popup de cadastro na entrada do site (nome + telefone, sem e-mail) usa
  // essa mesma tabela — por isso email precisa poder ficar em branco agora
  // (tabela já existia com NOT NULL em produção).
  await pool.query(`ALTER TABLE leads ALTER COLUMN email DROP NOT NULL;`);
  // Marca quem se cadastrou especificamente nesse popup (não no formulário
  // "avise-me" do rodapé) — é o que dá direito ao brinde em dobro (2 Drip
  // Coffee em vez de 1) na primeira compra, conferido por telefone no checkout.
  await pool.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS cadastro_popup BOOLEAN DEFAULT false;`);
  // Marcação manual do admin: "já entrei em contato com esse lead" — pra não
  // se perder entre quem já foi chamado e quem ainda falta, mesma ideia do
  // "já dei entrada no sistema de vendas" que já existe pros pedidos.
  await pool.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS contatado BOOLEAN DEFAULT false;`);
  // Controla se já mandamos a mensagem automática de boas-vindas no WhatsApp
  // (3 min depois do cadastro no popup) — evita reenviar pro mesmo lead a
  // cada vez que a fila roda.
  await pool.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS whatsapp_enviado BOOLEAN DEFAULT false;`);
  // CEP opcional, coletado no popup de cadastro pra já avisar a pessoa da
  // condição de frete grátis dela (Araraquara/SP/Brasil) antes de comprar —
  // não usado pra calcular frete de verdade (isso só acontece no carrinho).
  await pool.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS cep TEXT;`);
  // Reengajamento semanal (até 4x) pra quem deu telefone mas nunca comprou —
  // contagem pra não passar de 4 mensagens, e a data da última pra saber
  // quando a próxima pode sair (ver processarFilaReengajamentoWhatsApp).
  await pool.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS whatsapp_reengajamento_contagem INTEGER DEFAULT 0;`);
  await pool.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS whatsapp_reengajamento_enviado_em TIMESTAMPTZ;`);

  // Checkout em 2 passos (pedido do dono, 10/12/2026): ao terminar o passo 1
  // (CEP + nome + telefone), o site salva aqui quem chegou até ali mas pode
  // nunca ter finalizado -- dado bruto só, nenhuma mensagem automática é
  // enviada a partir desta tabela ainda (isso é uma decisão separada, a ser
  // tomada depois, antes de qualquer automação ler esses registros).
  await pool.query(`
    CREATE TABLE IF NOT EXISTS carrinhos_abandonados (
      id SERIAL PRIMARY KEY,
      name TEXT,
      phone TEXT,
      cep TEXT,
      itens JSONB,
      valor NUMERIC,
      created_at TIMESTAMPTZ DEFAULT now()
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_carrinhos_abandonados_phone ON carrinhos_abandonados (phone);`);

  // Follow-up de conversa com interesse real que esfriou sem fechar pedido
  // (diferente do reengajamento acima, que é por cadastro/lead a cada 7 dias):
  // a IA marca aqui quando o cliente se despede/adia decisão numa conversa
  // onde demonstrou interesse em algum café — e alguns dias depois perguntamos
  // se ele decidiu (ver processarFilaFollowUpInteresse). enviado_em null =
  // ainda não mandamos; produto_interesse é só pra personalizar a mensagem.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS whatsapp_followups (
      id SERIAL PRIMARY KEY,
      phone TEXT NOT NULL,
      produto_interesse TEXT,
      criado_em TIMESTAMPTZ DEFAULT now(),
      enviado_em TIMESTAMPTZ
    );
  `);
  await pool.query('ALTER TABLE whatsapp_followups ADD COLUMN IF NOT EXISTS voltar_em TIMESTAMPTZ');
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_whatsapp_followups_pendente ON whatsapp_followups (phone, enviado_em);`);

  // Sessão do WhatsApp (Baileys) guardada no banco em vez de em arquivo —
  // o disco do Railway não persiste entre deploys, então sem isso cada
  // deploy novo exigiria escanear o QR code de novo.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS whatsapp_auth (
      key TEXT PRIMARY KEY,
      value JSONB NOT NULL
    );
  `);

  // Histórico de conversa da IA de atendimento no WhatsApp — por telefone,
  // pra ela lembrar o que já foi dito na mesma conversa (nome, endereço,
  // se já confirmou ser de Araraquara, etc.) sem precisar perguntar de novo.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS whatsapp_mensagens (
      id SERIAL PRIMARY KEY,
      phone TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT now()
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_whatsapp_mensagens_phone ON whatsapp_mensagens (phone, created_at);`);
  // 19/12/2026: acompanhar se a mensagem automática chegou e foi lida. A Meta
  // avisa pelo id da mensagem (wamid), às vezes antes de a gente terminar de
  // gravar a conversa — por isso o status fica em tabela própria, ligada pelo id.
  await pool.query(`ALTER TABLE whatsapp_mensagens ADD COLUMN IF NOT EXISTS wamid TEXT;`);
  await pool.query(`ALTER TABLE whatsapp_mensagens ADD COLUMN IF NOT EXISTS template_nome TEXT;`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS whatsapp_status_envio (
      msg_id TEXT PRIMARY KEY,
      entregue_em TIMESTAMPTZ,
      lido_em TIMESTAMPTZ,
      falhou_em TIMESTAMPTZ,
      erro TEXT,
      criado_em TIMESTAMPTZ DEFAULT now()
    );
  `);
  // 21/12/2026: o dono marca uma reclamação como resolvida (por telefone).
  // Vale pros avisos até aquela hora; se chegar aviso novo, o caso reabre.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS whatsapp_reclamacoes_resolvidas (
      telefone TEXT PRIMARY KEY,
      resolvido_em TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
  // 21/12/2026: segundo fator do login do painel (ver admin-2fa.js). Uma
  // linha só (id = 1). Fica FORA do backup (é credencial).
  await pool.query(`
    CREATE TABLE IF NOT EXISTS admin_2fa (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      segredo TEXT NOT NULL,
      ativo BOOLEAN NOT NULL DEFAULT false,
      ultimo_passo BIGINT,
      codigos_recuperacao JSONB NOT NULL DEFAULT '[]'::jsonb,
      ativado_em TIMESTAMPTZ,
      criado_em TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
  // 18/12/2026: fotos que o cliente manda (reclamação, produto com
  // problema, comprovante) ficam guardadas pra o dono e o João verem na
  // conversa do painel — antes só ficava escrito "[foto enviada]".
  await pool.query(`
    CREATE TABLE IF NOT EXISTS whatsapp_midias (
      id SERIAL PRIMARY KEY,
      mensagem_id INTEGER,
      phone TEXT NOT NULL,
      mime TEXT,
      dados BYTEA,
      created_at TIMESTAMPTZ DEFAULT now()
    );
  `);
  // Quando o arquivo foi pro e-mail de backup das reclamações (ver backup.js).
  await pool.query(`ALTER TABLE whatsapp_midias ADD COLUMN IF NOT EXISTS backup_em TIMESTAMPTZ;`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_whatsapp_midias_mensagem ON whatsapp_midias (mensagem_id);`);
  // 18/12/2026: mensagem recebida fica gravada até ser respondida. Com a
  // espera de 2 min, um reinício do servidor no meio perdia a mensagem (ver
  // retomarMensagensPerdidas em whatsapp-oficial.js).
  await pool.query(`
    CREATE TABLE IF NOT EXISTS whatsapp_entrada (
      msg_id TEXT PRIMARY KEY,
      telefone TEXT NOT NULL,
      corpo JSONB NOT NULL,
      recebida_em TIMESTAMPTZ DEFAULT now(),
      tratada_em TIMESTAMPTZ
    );
  `);

  // 26/12/2026: quem usa nome de usuário no WhatsApp pode chegar sem telefone,
  // só com o BSUID (ver whatsapp-identidade.js). Aqui fica o par dos dois.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS whatsapp_identidades (
      bsuid TEXT PRIMARY KEY,
      telefone TEXT,
      username TEXT,
      atualizado_em TIMESTAMPTZ DEFAULT now()
    );
  `);
  // Pedido feito numa conversa sem telefone: customer_phone é o que o cliente
  // informou pra entrega, e aqui fica de qual conversa ele veio.
  await pool.query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS whatsapp_id TEXT;');

  // Fila de escalações pra humano — o dono nunca fala direto com o cliente,
  // ele responde pro número da loja e a gente repassa (ver escalarAtendimento
  // e o handler de mensagem recebida em server.js). Uma linha por escalação;
  // respondido_em marca quando já foi repassada.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS whatsapp_escalacoes (
      id SERIAL PRIMARY KEY,
      telefone_cliente TEXT NOT NULL,
      motivo TEXT,
      created_at TIMESTAMPTZ DEFAULT now(),
      respondido_em TIMESTAMPTZ
    );
  `);
  // Lembrete pro dono depois de 1h sem resposta (ver lembrarDonoCasosParados).
  await pool.query(`ALTER TABLE whatsapp_escalacoes ADD COLUMN IF NOT EXISTS lembrete_em TIMESTAMPTZ;`);

  // Pedido de troca/devolução que o cliente fez pela IA (ver
  // notificarTrocaDevolucao em server.js) — tabela separada da fila de
  // escalações de cima de propósito: aqui o João (financeiro) contata o
  // cliente por fora, a IA não repassa resposta nenhuma de volta, então não
  // faz sentido misturar com a fila que a IA administrativa usa pra saber
  // "pra quem repassar". Guarda a linha ANTES de tentar mandar o WhatsApp
  // pro João — se o envio falhar (template não aprovado, token expirado,
  // Meta fora do ar), o pedido de troca fica registrado aqui em vez de se
  // perder sem nenhum rastro (a IA já tinha dito "fique tranquilo" pro
  // cliente, então perder isso silenciosamente era o pior cenário).
  await pool.query(`
    CREATE TABLE IF NOT EXISTS whatsapp_trocas_devolucoes (
      id SERIAL PRIMARY KEY,
      telefone_cliente TEXT NOT NULL,
      motivo TEXT,
      created_at TIMESTAMPTZ DEFAULT now(),
      notificado_em TIMESTAMPTZ,
      resolvido_em TIMESTAMPTZ
    );
  `);

  // Contatos conhecidos (ex: cliente empresa recorrente, como o Helder da
  // Panobianco) — cadastrado uma vez pelo dono em /admin/whatsapp/contatos,
  // pra IA já reconhecer quem é na próxima conversa (nome, empresa,
  // observação) em vez de tratar como desconhecido toda vez. Telefone é
  // chave única; busca ignora formatação (só os últimos 11 dígitos batem).
  await pool.query(`
    CREATE TABLE IF NOT EXISTS clientes_conhecidos (
      id SERIAL PRIMARY KEY,
      telefone TEXT NOT NULL UNIQUE,
      nome_contato TEXT,
      empresa TEXT,
      observacao TEXT,
      criado_em TIMESTAMPTZ DEFAULT now()
    );
  `);

  // Opt-out de WhatsApp marketing: todo template de categoria Marketing
  // (boas_vindas_cadastro, lembrete_recompra_cafe, reengajamento_interesse,
  // followup_interesse_cliente) termina com "Responda SAIR pra não receber
  // mais mensagens" — exigência da própria Meta. Até 27/11/2026 ninguém
  // detectava essa resposta de verdade; telefone aqui guarda só os últimos
  // 11 dígitos (mesmo padrão RIGHT(regexp_replace(...),11) usado no resto
  // do arquivo pra comparar telefone, não importa o jeito que chegou).
  await pool.query(`
    CREATE TABLE IF NOT EXISTS whatsapp_opt_out (
      telefone TEXT PRIMARY KEY,
      criado_em TIMESTAMPTZ DEFAULT now()
    );
  `);

  // Autorização pra mensagens do pedido (08/12/2026): quem compra conversando
  // com a IA nunca viu o aviso de consentimento do checkout do site. Ao
  // mandar o link de pagamento, a IA pergunta "posso te avisar por aqui sobre
  // o andamento do pedido?" e, com o "sim", grava aqui (últimos 11 dígitos).
  // Feedback e cobrança de pedido feito pela IA só saem pra quem está aqui.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS whatsapp_consentimento_pedido (
      telefone TEXT PRIMARY KEY,
      criado_em TIMESTAMPTZ DEFAULT now()
    );
  `);

  // Textos das mensagens automáticas do WhatsApp (boas-vindas, confirmação
  // de compra), editáveis pelo dono direto no painel admin — sem precisar
  // mexer em código pra ajustar uma palavra. Placeholders tipo {nome} são
  // substituídos na hora de enviar.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS mensagens_config (
      chave TEXT PRIMARY KEY,
      texto TEXT NOT NULL
    );
  `);
  await pool.query(
    `INSERT INTO mensagens_config (chave, texto) VALUES
      ('boas_vindas', 'Oi{nome}! 👋 Aqui é a assistente virtual do Café Só Grãos (a pedido do Alberto, o dono 😊).\n\nVimos que você se cadastrou no nosso site — seu brinde em dobro (2 Drip Coffee grátis) já está garantido na sua primeira compra! 🎁☕\n\nQuer que eu te ajude a escolher o café ideal pro seu gosto?'),
      ('confirmacao_compra', 'Oi{nome}! Seu pedido #{pedido} na Café Só Grãos foi confirmado. ☕✅\n\nJá está sendo preparado e vamos despachar no próximo dia útil. Assim que sair pra entrega, te mandamos o código de rastreio por e-mail. Ficou alguma dúvida sobre o pedido?'),
      ('feedback_pedido', 'Oi{nome}, tudo bem? Aqui é a assistente virtual do Café Só Grãos ☕\n\nGostou do café que você comprou? O que achou? Pode me dar um feedback?'),
      ('lembrete_recompra', 'Oi{nome}, tudo bem? Você comprou com a gente faz 30 dias — pelas nossas contas, seu café deve estar acabando! ☕\n\nQuer aproveitar e fazer um novo pedido?'),
      ('reengajamento', 'Oi{nome}, lembrei de você! 👋 Tô com uma torra fresquinha aqui: {destaque}. Topa dar uma olhada?'),
      ('destaque_reengajamento', 'acabamos de chegar de Minas, uma torra bem gostosa'),
      ('reengajamento_pausado', 'true'),
      ('retomar_conversa_pausado', 'true'),
      ('recompra_pausado', 'true'),
      ('relatorio_semanal_pausado', 'false'),
      ('relatorio_semanal_telefone', ''),
      ('relatorio_semanal_nome', ''),
      ('relatorio_semanal_ultimo_dia', '2026-12-16')
    ON CONFLICT (chave) DO NOTHING`
  );
  // Migração pontual (02/12/2026): as duas mensagens acima que se
  // apresentavam como "Alberto" (o dono de verdade) em vez de deixar claro
  // que é um atendimento automático -- o ON CONFLICT DO NOTHING acima nunca
  // reescreve linha que já existe, então só trocar o texto do seed aqui não
  // mudava nada em produção. Só atualiza se o texto ainda for exatamente o
  // antigo (nunca sobrescreve se o dono já editou essa mensagem pelo painel).
  await pool.query(
    `UPDATE mensagens_config SET texto = $2 WHERE chave = $1 AND texto = $3`,
    ['boas_vindas',
     'Oi{nome}! 👋 Aqui é a assistente virtual do Café Só Grãos (a pedido do Alberto, o dono 😊).\n\nVimos que você se cadastrou no nosso site — seu brinde em dobro (2 Drip Coffee grátis) já está garantido na sua primeira compra! 🎁☕\n\nQuer que eu te ajude a escolher o café ideal pro seu gosto?',
     'Oi{nome}! 👋 Aqui é o Alberto, do Café Só Grãos.\n\nVimos que você se cadastrou no nosso site — seu brinde em dobro (2 Drip Coffee grátis) já está garantido na sua primeira compra! 🎁☕\n\nQuer que eu te ajude a escolher o café ideal pro seu gosto?']
  );
  await pool.query(
    `UPDATE mensagens_config SET texto = $2 WHERE chave = $1 AND texto = $3`,
    ['feedback_pedido',
     'Oi{nome}, tudo bem? Aqui é a assistente virtual do Café Só Grãos ☕\n\nGostou do café que você comprou? O que achou? Pode me dar um feedback?',
     'Oi{nome}, tudo bem? Aqui é o Alberto, do Café Só Grãos ☕\n\nGostou do café que você comprou? O que achou? Pode me dar um feedback?']
  );

  // Sem esses índices, cada checkout novo (checagem de primeira compra) e
  // cada carregamento do painel admin fazem varredura completa da tabela de
  // pedidos — hoje ainda rápido pelo volume baixo, mas silenciosamente mais
  // lento a cada pedido novo. Índice funcional em lower(trim(...)) porque é
  // exatamente essa expressão que a consulta de primeira compra usa.
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_orders_status ON orders (status);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_orders_email_norm ON orders (lower(trim(customer_email)));`);
  // 23/12/2026: conversas antigas gravadas sem o 9 do celular (ver
  // comNonoDigito em telefone.js) passam pro mesmo número que o site usa. Só
  // acrescenta o 9; rodar de novo não muda nada.
  for (const [tabela, coluna] of [['whatsapp_mensagens', 'phone'], ['whatsapp_midias', 'phone'], ['whatsapp_followups', 'phone'],
    ['whatsapp_escalacoes', 'telefone_cliente'], ['whatsapp_trocas_devolucoes', 'telefone_cliente'], ['whatsapp_reclamacoes_resolvidas', 'telefone']]) {
    await pool.query(
      `UPDATE ${tabela} t SET ${coluna} = left(${coluna}, 4) || '9' || right(${coluna}, 8)
       WHERE ${coluna} ~ '^55[1-9][0-9][6-9][0-9]{7}$'
         ${tabela === 'whatsapp_reclamacoes_resolvidas' ? `AND NOT EXISTS (SELECT 1 FROM ${tabela} o WHERE o.${coluna} = left(t.${coluna}, 4) || '9' || right(t.${coluna}, 8))` : ''}`
    );
  }
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_orders_phone ON orders (customer_phone);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_discounts_email_norm ON discounts (lower(trim(customer_email)));`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_reviews_status ON reviews (status);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_leads_phone_popup ON leads (phone) WHERE cadastro_popup = true;`);

  // Trava de verdade contra o mesmo cupom sendo aplicado em dois pedidos ao
  // mesmo tempo (ex.: cliente abre duas abas de checkout antes de pagar
  // qualquer uma): só pode existir 1 pedido não-finalizado
  // (pending/approved/rejected) usando um dado discount_id. A consulta em
  // server.js já evita isso na prática, mas esse índice é a garantia que não
  // depende de nenhuma lógica de aplicação — nem numa corrida bem no limite.
  // 'rejected' entra na lista (02/12/2026) porque o webhook agora marca
  // 'rejected' depois de só 2 checagens rápidas (ver /webhook-infinitepay) --
  // sem isso, um pedido marcado 'rejected' por engano (pagamento que na
  // verdade só demorou mais pra confirmar) liberava o cupom na hora, um
  // SEGUNDO pedido reservava o mesmo cupom, e quando reconciliarPedidosPendentes
  // confirmasse o pagamento do primeiro 15 min depois, a aprovação dele
  // esbarrava numa violação desse mesmo índice (dois pedidos com o mesmo
  // discount_id contando como reservado ao mesmo tempo) e ficava travada pra
  // sempre. 'rejected' só sai da lista de verdade PRAZO_LIBERAR_CUPOM_REJECTED_HORAS
  // (1h, bem mais curto que os 7 dias do 'pending' abandonado) depois, pela
  // mesma liberarCupomDePendentesAbandonados — nunca na hora, e
  // reconciliarPedidosPendentes desiste de tentar reaprovar um 'rejected'
  // nesse EXATO mesmo prazo (ver comentários das duas em server.js), pra
  // nunca sobrar um 'rejected' sendo reconsiderado depois que o cupom dele
  // já foi solto pra outro pedido.
  //
  // Nome novo com sufixo "_v2" (não só mudar a definição do índice antigo):
  // "IF NOT EXISTS" olha só o NOME, não a definição, então só precisamos do
  // DROP do nome antigo UMA VEZ (sem ele, um banco que já tinha o índice sem
  // 'rejected' na lista nunca ganhava a trava nova). Com o nome novo, essa
  // troca acontece só no primeiro boot depois desse deploy -- DROP de um
  // nome que já não existe (todo boot seguinte) não faz nada, e o CREATE
  // do nome novo (já existente) também não. Sem o sufixo, cada boot pra
  // sempre dropava e recriava o índice do zero -- custo à toa, e, numa
  // janela bem curta entre o DROP e o CREATE, ficava sem nenhuma trava
  // nenhuma (justo a que esse índice existe pra garantir). DROP e CREATE
  // nessa ÚNICA chamada (não duas) -- o protocolo simples do Postgres roda
  // várias instruções separadas por ";" numa chamada só como 1 transação
  // (tudo ou nada), então não existe instante nenhum sem a trava no meio.
  // try/catch só aqui (não no resto do arquivo): diferente de todo o resto
  // dessas migrações, que são só ADD COLUMN/CREATE TABLE sempre seguros, essa
  // CREATE UNIQUE pode genuinamente falhar se já existir, de antes dessa
  // mudança, um pedido 'rejected' repetindo discount_id com outro pedido
  // pending/approved/rejected -- o índice antigo nunca travava 'rejected'
  // contra isso, só 'approved'/'pending'. Sem o try/catch, um erro aqui
  // (um só pool.query jogando) derrubava TODO o resto do initDb() (tabelas
  // e colunas que vêm depois nunca seriam criadas, pra sempre, até alguém
  // notar e arrumar a linha duplicada na mão) -- bem pior que só não ganhar
  // essa trava específica agora. Se falhar, a transação inteira desfaz
  // (inclusive o DROP, já que as duas instruções rodam juntas), então o
  // índice antigo (sem 'rejected') continua de pé -- só menos abrangente,
  // nunca ausente.
  try {
    await pool.query(`
      DROP INDEX IF EXISTS idx_orders_discount_reservado;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_discount_reservado_v2 ON orders (discount_id) WHERE discount_id IS NOT NULL AND status IN ('pending', 'approved', 'rejected');
    `);
  } catch (err) {
    console.error('Erro ao criar idx_orders_discount_reservado_v2 (provável pedido "rejected" legado repetindo discount_id) -- índice antigo continua valendo, confira na mão:', err.message);
    Sentry.captureException(err, { extra: { origem: 'migracao-idx-discount-reservado-v2' } });
  }

  // Mesma ideia da trava acima, mas pro cupom de influenciador: aqui é por
  // (cupom, cpf), não só discount_id, porque o MESMO cupom precisa poder ser
  // usado por CPFs diferentes. Até aqui (v2) era um índice ÚNICO (só 1 uso
  // por CPF, pra qualquer cupom) -- virou índice comum (não-único) porque
  // limite_por_pessoa agora deixa um cupom (ex.: TEREREBRASIL) valer mais de
  // 1 uso por pessoa; quem trava isso agora é a contagem em
  // /api/create-preference (rotas-site.js), não mais o banco. Mesmo
  // raciocínio de corrida aceitável já usado no cupom de boas-vindas (ver
  // comentário em "discounts" acima): rarérrimo, e inofensivo demais pra
  // valer a complexidade de travar no banco pra um limite configurável.
  try {
    await pool.query(`
      DROP INDEX IF EXISTS idx_orders_influencer_coupon_cpf;
      DROP INDEX IF EXISTS idx_orders_influencer_coupon_cpf_v2;
      CREATE INDEX IF NOT EXISTS idx_orders_influencer_coupon_cpf_v3 ON orders (influencer_coupon_id, customer_cpf) WHERE influencer_coupon_id IS NOT NULL AND status IN ('pending', 'approved', 'rejected');
    `);
  } catch (err) {
    console.error('Erro ao criar idx_orders_influencer_coupon_cpf_v3 -- índice antigo continua valendo, confira na mão:', err.message);
    Sentry.captureException(err, { extra: { origem: 'migracao-idx-influencer-coupon-cpf-v3' } });
  }

  // (Corrida do brinde de boas-vindas: resolvida em server.js dentro de
  // gerarCupomBrindeSemDuplicar, no momento da APROVAÇÃO do pedido — não na
  // criação. A trava usa pg_advisory_xact_lock por e-mail normalizado e checa
  // se já existe linha em discounts pra esse e-mail (reaproveitando
  // idx_discounts_email_norm, de cima), tudo dentro da mesma transação que
  // faz o INSERT do cupom. Checar orders.status não funciona porque esse
  // status é escrito numa UPDATE separada, fora do lock — duas aprovações
  // quase simultâneas do mesmo cliente podiam ver uma a outra como já
  // aprovada e as duas deixarem de gerar o cupom. E-mail, não telefone, é a
  // chave certa aqui porque é o que o resto do sistema já usa pra reconhecer
  // o cliente ao aplicar o cupom automaticamente (ver comentário acima de
  // CREATE TABLE discounts) — travar por telefone deixava dois buracos: o
  // mesmo cliente com dois pedidos de telefones diferentes ainda duplicava
  // o cupom, e um telefone compartilhado por duas pessoas diferentes negava
  // o brinde legítimo da segunda. Um índice único em orders, como o de cima,
  // também não serviria aqui pelo mesmo motivo da corrida explicada acima
  // (status escrito fora do lock) -- não por causa de pending abandonado:
  // esse pedido continua "pending" pra sempre mesmo (nunca é cancelado, de
  // propósito, porque outras filas como processarFilaCobrancaPagamentoPendente
  // em server.js dependem dele continuar "pending" por dias). O que
  // liberarCupomDePendentesAbandonados (server.js) faz depois de 7 dias é só
  // limpar discount_id/influencer_coupon_id DESSE pedido específico (nunca
  // o status) -- aí ele deixa de aparecer pros índices de cima
  // (idx_orders_discount_reservado_v2 e idx_orders_influencer_coupon_cpf_v2), sem
  // mexer em mais nada do pedido.)

  // Guarda o "invoice_slug" que a InfinitePay manda em todo webhook --
  // consultarStatusPagamento (infinitepay.js) é documentada como exigindo
  // transaction_nsu E slug pra confirmar pagamento de verdade; sem guardar
  // isso em algum lugar, a reconciliação automática (reconciliarPedidosPendentes
  // em pedidos.js, a cada 15 min) nunca tinha slug nenhum pra usar, só
  // order_nsu (e às vezes transaction_nsu) — suspeita confirmada numa
  // varredura (31/12/2026): consultar o status de pedidos já pagos (103 e
  // 114) do mesmo jeito que a reconciliação faz voltou "success: false".
  // Guardado assim que o webhook chega (não só se aprovar), pra sobreviver
  // pra uma tentativa de reconciliação futura do MESMO pedido.
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_slug TEXT;`);

  console.log('Banco de dados pronto (tabelas orders, reviews, discounts, leads).');
}

module.exports = { pool, initDb };
