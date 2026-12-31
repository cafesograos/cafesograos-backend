require('./instrument');
require('dotenv').config();
const { agendarBackupDiario } = require('./backup');
const { iniciarWhatsApp } = require('./whatsapp-oficial');
const { initDb, pool } = require('./db');
const { app } = require('./app');
const { BLACK_FRIDAY, COPO_BRINDE, FRETE_GRATIS, SEM_NOME, TEMPLATES_SEM_NOME, blackFridayAtiva, blackFridayBeneficios, blackFridayFase, cepEhAraraquara, cepEhSP, cepEhSulSudeste, cnpjValido, copoBrindeParaSubtotal, cpfValido, documentoNormalizado, documentoValido, freteGratisParaCep, limiteFreteGratisParaCep, nomeParaMensagem, subtotalComDescontoAplicado, telefoneParaE164, valorPagoBateComTotal } = require('./regras');
const { destinoSeguro } = require('./html');
const { liberarCupomDePendentesAbandonados, processarFilaSistemaVendas, reconciliarPedidosPendentes } = require('./pedidos');
const { processarCampanhaLembreteBrinde, processarFilaBoasVindasWhatsApp, processarFilaCobrancaPagamentoPendente, atualizarEntregas, lembrarDonoCasosParados, processarFilaFeedbackWhatsApp, processarFilaFollowUpInteresse, processarFilaRecompraWhatsApp, processarFilaReengajamentoWhatsApp, processarFilaRetomarConversaWhatsApp } = require('./automacoes');
const { processarRelatorioSemanal } = require('./relatorio-semanal');

// Módulos que só registram rotas/tarefas ao carregar (ordem importa: é a
// mesma ordem em que as rotas estavam no arquivo único).
require('./app');
require('./regras');
require('./html');
require('./limites');
require('./whatsapp-envio');
require('./pedidos');
require('./login-admin');
require('./login-equipe');
require('./atendimento');
require('./rotas-site');
require('./painel');
require('./painel-whatsapp');
require('./automacoes');
require('./whatsapp-atendimento');

app.get('/health', (req, res) => res.json({ ok: true }));

// Erro de rota vai pro Sentry sozinho desde a versão 11 do Sentry (antes
// precisava de Sentry.setupExpressErrorHandler aqui, que ficou obsoleto).
// Conferido em tests/sentry.test.js.

// Rede de segurança final: qualquer erro que escapou de uma rota (via
// asyncHandler ou next(err) direto) cai aqui em vez de derrubar o processo.
app.use((err, req, res, next) => {
  console.error('Erro não tratado numa rota:', err);
  if (res.headersSent) return next(err);
  if (req.path.startsWith('/api/') || req.path.startsWith('/webhook')) {
    res.status(500).json({ error: 'Erro interno no servidor.' });
  } else {
    res.status(500).send('Ocorreu um erro inesperado. Tente novamente em instantes.');
  }
});

const PORT = process.env.PORT || 3000;
// Só sobe o servidor quando roda direto (node server.js). Nos testes
// automáticos (tests/), o arquivo é só carregado pra testar as regras, sem
// abrir porta, sem WhatsApp e sem tarefas agendadas.
if (require.main === module) initDb().catch((err) => {
  // Sem esse catch, uma migração que falhasse virava uma rejeição de
  // promise não tratada — aparecia nos logs como um stack trace solto
  // alguns instantes DEPOIS de "Servidor rodando na porta...", sem
  // nenhuma pista de que veio do initDb. Agora fica claro, com destaque,
  // de onde veio e o que quebrou (o .finally() abaixo continua subindo o
  // servidor mesmo assim, igual já era antes — uma tabela/índice que não
  // foi criado não deveria, sozinho, tirar o site do ar).
  console.error('[FALHA NA MIGRAÇÃO DO BANCO] initDb() rejeitou:', err);
}).finally(() => {
  app.listen(PORT, () => console.log(`Servidor rodando na porta ${PORT}`));
  if (pool) {
    agendarBackupDiario(pool);
    iniciarWhatsApp(pool).catch((err) => console.error('Erro ao iniciar WhatsApp:', err));
    // 1 a cada 5 min (era 3 min, antes disso 30s) — ritmo ainda mais devagar
    // a pedido do dono, depois de passar por instabilidade de conexão na
    // hora de reprocessar o represamento de contatos antigos.
    setInterval(processarFilaBoasVindasWhatsApp, 5 * 60 * 1000);
    atualizarEntregas();
    setInterval(atualizarEntregas, 60 * 60 * 1000);
    // Feedback (3 dias após a entrega) e lembrete de recompra (30 dias) não são urgentes
    // como o boas-vindas — de hora em hora é mais que suficiente.
    setInterval(processarFilaFeedbackWhatsApp, 60 * 60 * 1000);
    setInterval(processarFilaRecompraWhatsApp, 60 * 60 * 1000);
    setInterval(processarFilaReengajamentoWhatsApp, 60 * 60 * 1000);
    setInterval(processarCampanhaLembreteBrinde, 5 * 60 * 1000);
    setInterval(lembrarDonoCasosParados, 5 * 60 * 1000);
    setInterval(() => processarRelatorioSemanal(), 10 * 60 * 1000);
    setInterval(processarFilaSistemaVendas, 10 * 60 * 1000);
    setInterval(processarFilaFollowUpInteresse, 60 * 60 * 1000);
    setInterval(processarFilaCobrancaPagamentoPendente, 60 * 60 * 1000);
    // A cada 10 min — só age mesmo dentro da hora das 8h, mas checa mais
    // vezes nela pra não ficar quase 1h sem agir caso o processo suba já
    // dentro dessa janela.
    setInterval(processarFilaRetomarConversaWhatsApp, 10 * 60 * 1000);
    // 1 a cada 15 min — frequente o bastante pra pegar rápido um pedido pago
    // que o webhook da InfinitePay perdeu, sem bater demais na API deles
    // (hoje é só 1 pedido/dia em média).
    setInterval(reconciliarPedidosPendentes, 15 * 60 * 1000);
    // Mesma cadência de reconciliarPedidosPendentes (15 min), não a 1h usada
    // antes: PRAZO_LIBERAR_CUPOM_REJECTED_HORAS é 1h, e rodar essa função só
    // de hora em hora atrasava a liberação de verdade em até mais 1h depois
    // do prazo já ter passado (ex.: pedido rejeitado logo depois de uma
    // rodada só seria pego de novo na rodada seguinte, quase 2h depois) --
    // não tem problema nenhum chamar com mais frequência, é só um UPDATE
    // condicional que não acha nada pra fazer na maioria das vezes.
    setInterval(liberarCupomDePendentesAbandonados, 15 * 60 * 1000);
  }
});

// Usado só pelos testes automáticos (pasta tests/).
module.exports = {
  app,
  cpfValido, cnpjValido, documentoValido, documentoNormalizado, telefoneParaE164,
  nomeParaMensagem, SEM_NOME, TEMPLATES_SEM_NOME,
  cepEhSP, cepEhAraraquara, cepEhSulSudeste, limiteFreteGratisParaCep, freteGratisParaCep,
  blackFridayFase, blackFridayAtiva, blackFridayBeneficios, BLACK_FRIDAY, FRETE_GRATIS,
  subtotalComDescontoAplicado, valorPagoBateComTotal, destinoSeguro,
  COPO_BRINDE, copoBrindeParaSubtotal
};
