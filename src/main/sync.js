/**
 * sync.js — Motor de sincronização offline-first
 *
 * Estratégia:
 * 1. Dados locais sempre têm prioridade para operações (PDV nunca trava)
 * 2. A cada X minutos (ou manualmente), sincroniza com Base44
 * 3. Conflitos são resolvidos por timestamp (servidor ganha em produtos/estoque,
 *    local ganha em vendas)
 * 4. Fila de operações pendentes é processada quando internet volta
 */

const Store = require('electron-store');
const store = new Store();
const db = require('./database');
const api = require('./api');
const { criarExecucaoUnica } = require('../renderer/lib/execucaoUnica');
const protocoloVenda = require('./protocoloVenda');

// FASE 0.6D.1 — duas travas, porque são duas seções críticas diferentes.
//
//   travaFila     — a rodada leve disparada a cada venda (main.js:390 e :416).
//   travaDrenagem — `processarFilaSync`, que é chamada TAMBÉM pelo `syncNow`
//                   periódico.
//
// O defeito: `syncFila` LIA `isSyncing` (linha ~1064) e nunca a marcava —
// só `syncNow` escreve nessa flag. Duas rodadas de `syncFila`, ou uma
// rodada junto com um `syncNow`, liam a MESMA lista de `getPendentes()` e
// chamavam `_sincronizarVendaCreate` para a mesma venda. O guarda de lá
// (`if (venda.remote_id) return`) não protege nesse caso: nenhuma das duas
// gravou o `remote_id` ainda.
//
// Isto é concorrência local, não idempotência. O reenvio depois de restart
// continua protegido por outra coisa: o `id` explícito em `montarInsert`
// (0.6C.6A) e o portão de arbitragem (0.6C.6A.1).
let syncInterval = null;
const travaFila = criarExecucaoUnica();
const travaDrenagem = criarExecucaoUnica();
let isSyncing = false;
let isOnline = false;
let mainWindowRef = null;

const SYNC_INTERVAL_MS = 2 * 60 * 1000; // 2 minutos

// ─── Status público ───────────────────────────────────────────────
let syncStatus = {
  online: false,
  ultima_sync: store.get('sync.ultima_sync') || null,
  em_andamento: false,
  pendentes: 0,
  erro: null,
  ultimo_sync_produtos: null, // { modo: 'completo'|'incremental', total } — ver syncDownProdutos
};

function getStatus() { return { ...syncStatus }; }

function emitir(win, event, data) {
  try { win?.webContents?.send(event, data); } catch {}
}

// ─── Verificar conectividade ──────────────────────────────────────
async function checkOnline() {
  const online = await api.ping();
  if (online !== isOnline) {
    isOnline = online;
    syncStatus.online = online;
    emitir(mainWindowRef, 'sync:update', syncStatus);

    if (online) {
      console.log('[SYNC] Conexão restaurada — iniciando sync');
      await syncNow(mainWindowRef);
    } else {
      console.log('[SYNC] Sem conexão — modo offline ativo');
    }
  }
  return online;
}

// ─── Sincronização principal ──────────────────────────────────────
async function syncNow(win) {
  if (isSyncing) return { ok: false, msg: 'Sync já em andamento' };
  mainWindowRef = win || mainWindowRef;
  isSyncing = true;
  syncStatus.em_andamento = true;
  emitir(mainWindowRef, 'sync:update', syncStatus);

  let resultado = { ok: false, erros: [] };

  try {
    const online = await api.ping();
    if (!online) {
      isOnline = false;
      syncStatus.online = false;
      syncStatus.em_andamento = false;
      isSyncing = false;
      emitir(mainWindowRef, 'sync:update', syncStatus);
      return { ok: false, msg: 'Sem conexão com o servidor' };
    }

    isOnline = true;
    syncStatus.online = true;

    // 0. Seguir as unificações de cliente feitas no sistema web ANTES de
    // qualquer envio. Uma venda enviada com o id de um cadastro que virou
    // cópia funciona (o banco redireciona por gatilho), mas a conta a
    // receber e o extrato nascem apontando pro lugar errado até o gatilho
    // agir — e a linha local esquecida vira a semente da próxima cópia.
    await syncDownClientesMesclados();

    // 1. Upload: enviar alterações locais antes de sobrescrever com download
    await syncUpProdutos();
    await recuperarClientesPendentes();

    // RECUPERAR ANTES DE PROCESSAR, e esta ordem importa.
    //
    // `recuperarVendasPendentes` devolve à fila as vendas que saíram dela sem
    // subir — a que esperou por rota desligada, a que pegou a internet fora no
    // momento errado. Ela rodava DEPOIS de `processarFilaSync`, então a venda
    // recuperada só era enviada no ciclo seguinte.
    //
    // Na prática: duas sincronizações para subir uma venda, e com o automático
    // a cada 5 minutos, dez minutos de espera. Ninguém notava, porque na
    // segunda rodada funcionava.
    //
    // Medido em 16/10/2026, no Balcão 02: a flag `orcamentos` foi ligada às
    // 15h, o operador sincronizou, e a venda continuou parada — `pdv_operacoes`
    // mostrava a última tentativa de conversão às 12:34, antes da correção. A
    // sincronização tinha reenfileirado, e só isso.
    //
    // Invertendo, a venda recuperada sobe no MESMO ciclo. Não há risco de
    // envio duplo: a consulta de `recuperarVendasPendentes` exclui quem já tem
    // entrada não processada na fila.
    await recuperarVendasPendentes();
    await processarFilaSync();
    await enviarEntregas();
    await processarReparoEstoque();

    // 2. Baixar dados do servidor (servidor → local) — agora o Base44 já tem os dados locais
    await syncDownProdutos();
    await syncDownClientes();
    await syncDownEstoque();
    await syncDownVendedores();
    await syncDownCreditosCliente();
    await syncDownContasReceber();
    await syncDownConfigDesconto();
    await syncDownConfigTermometro();
    await syncDownConfigBalanca();
    await syncDownConfigTelaCliente();
    await syncDownPlanoTerminal();
    await syncDownEnderecos();
    await syncDownUrlImpressao();
    await syncDownConfigCupom();
    await syncDownPoliticaSaude();
    // Depois da politica de saude, e nao antes, porque um teste existente
    // afirma que aquelas duas linhas sao vizinhas. A ordem entre as descidas
    // de configuracao e indiferente; quebrar a assercao de outro assunto para
    // ganhar nada, nao.
    await syncDownPoliticaFiscal();
    await syncDownFaltas();
    await syncDownOrcamentos();
    await syncDownCancelamentosOrcamentos();

    // Atualizar timestamps
    const agora = new Date().toISOString();
    store.set('sync.ultima_sync', agora);
    syncStatus.ultima_sync = agora;
    syncStatus.erro = null;
    resultado.ok = true;

    console.log('[SYNC] Sincronização concluída:', agora);
  } catch (err) {
    console.error('[SYNC] Erro:', err.message);
    syncStatus.erro = err.message;
    resultado.erros.push(err.message);
  } finally {
    isSyncing = false;
    syncStatus.em_andamento = false;
    syncStatus.pendentes = db.sync.getPendentes().length;
    emitir(mainWindowRef, 'sync:update', syncStatus);
  }

  return resultado;
}

// ─── Download: Servidor → Local ───────────────────────────────────

// Mapeia campos do Supabase → schema local SQLite
function mapProduto(p) {
  return {
    id:          p.id,
    nome:        p.nome,
    sku:         p.sku         || null,
    ean:         p.ean         || null,
    preco_venda: p.preco_venda || 0,
    preco_custo: p.preco_custo || 0,
    unidade:     p.unidade     || 'UN',
    categoria:   p.categoria   || null,
    marca:       p.marca       || null,
    // Rotulo que junta o mesmo item de marcas diferentes. Desce no caminho
    // legado (`select(*)`) e, na rota autenticada, so com `?campos=v2`.
    grupo_similar: p.grupo_similar ?? null,
    // Codigo do produto na balanca (PLU da etiqueta). So com `?campos=v3`.
    codigo_balanca: p.codigo_balanca ?? null,
    foto_url:    p.foto_url    || null,
    ativo:          p.ativo !== false,
    disponivel_pdv: p.disponivel_pdv !== false,
    permite_fracao: !!p.permite_fracao || p.unidade === 'KG' || p.unidade === 'LT' || p.unidade === 'MT',
    updated_at:     p.updated_at || new Date().toISOString(),
    estoque:        p.estoque      || 0,
    estoque_minimo: p.estoque_minimo || 0,
    // Campos fiscais
    ncm:       p.ncm       || null,
    cfop:      p.cfop      || null,
    icms_cst:  p.icms_cst  || null,
    icms_origem: p.icms_origem ?? 0,
    pis_cst:   p.pis_cst   || null,
    cofins_cst:p.cofins_cst|| null,
    tags:      Array.isArray(p.tags) ? p.tags : [],
    // Promoção — mesmos campos e mesma regra de vigência de
    // pdv-vargas-web/src/lib/produtos/promocao.ts (promocaoVigente/precoVigente).
    preco_promocional: p.preco_promocional ?? null,
    promocao_ativa:    !!p.promocao_ativa,
    promocao_inicio:   p.promocao_inicio || null,
    promocao_fim:      p.promocao_fim || null,
  };
}

function mapCliente(c) {
  return {
    id:               c.id,
    nome:             c.nome,
    cpf_cnpj:         c.cpf_cnpj        || null,
    telefone:         c.telefone        || null,
    whatsapp:         c.whatsapp        || null,
    email:            c.email           || null,
    cep:              c.cep             || null,
    logradouro:       c.logradouro      || c.endereco || null,
    numero:           c.numero          || null,
    complemento:      c.complemento     || null,
    bairro:           c.bairro          || null,
    cidade:           c.cidade          || null,
    estado:           c.estado          || null,
    referencia:       c.referencia      || null,
    obs_entrega:      c.obs_entrega     || null,
    limite_credito:   c.limite_credito  || 0,
    saldo_credito:    c.saldo_credito   || 0,
    saldo_devedor:    c.saldo_devedor   || 0,
    status_credito:   c.status_credito  || 'liberado',
    permite_carteira: c.permite_carteira || false,
    updated_at:       c.updated_at      || new Date().toISOString(),
  };
}

async function syncDownProdutos() {
  emitir(mainWindowRef, 'sync:update', { ...syncStatus, progresso: 'Sincronizando produtos...' });

  let totalSalvos = 0;

  // Sync incremental por updated_at — o Supabase tem um trigger que mantém
  // esse campo em dia em qualquer UPDATE (entrada, inventário, preço, PDV
  // etc.), então dá pra confiar nele. Se o banco local estiver vazio
  // (primeira vez, ou depois de um reset), força sync completo.
  const totalLocal = db.produtos.total();
  let ultimaSync = totalLocal > 0 ? store.get('sync.ultima_sync_produtos') : null;

  // Reconciliação única pós-rollout dos campos de promoção (v1.8.15): o
  // sync incremental só resgata produtos cujo updated_at mudou depois do
  // checkpoint local — produtos com promoção configurada ANTES desse
  // rollout nunca teriam o updated_at tocado de novo, então nunca
  // chegariam ao terminal. Uma carga completa, uma única vez, resolve.
  const forcarBackfillPromo = !store.get('sync.produtos_promo_backfill_v1');
  if (forcarBackfillPromo) ultimaSync = null;

  // Mesma coisa para `grupo_similar`, pela mesma razao: produto agrupado
  // antes de a coluna existir nunca teria o `updated_at` tocado de novo, e
  // ficaria sem grupo para sempre — o modal de similares simplesmente nao
  // abriria, sem erro nenhum a investigar.
  const forcarBackfillGrupo = !store.get('sync.produtos_grupo_similar_backfill_v1');
  if (forcarBackfillGrupo) ultimaSync = null;

  // E para `codigo_balanca` (1.27): produto que ganhou codigo de balanca
  // antes desta versao so chegaria ao terminal se fosse editado de novo.
  const forcarBackfillBalanca = !store.get('sync.produtos_codigo_balanca_backfill_v1');
  if (forcarBackfillBalanca) ultimaSync = null;

  // Rede de segurança: se o catálogo local ficou muito menor que o remoto
  // (limpeza de dados legados, corrupção, etc.), o sync incremental nunca
  // resgataria os produtos que sumiram localmente — o updated_at deles no
  // servidor não mudou. Compara as contagens e força sync completo se a
  // diferença for grande demais.
  if (ultimaSync) {
    try {
      const totalRemoto = await api.contarProdutosRemoto();
      if (totalRemoto > 0 && totalLocal < totalRemoto * 0.9) {
        console.warn(`[SYNC] Catálogo local (${totalLocal}) muito menor que o remoto (${totalRemoto}) — forçando sync completo de produtos`);
        ultimaSync = null;
      }
    } catch (e) {
      console.warn('[SYNC] Falha ao checar contagem remota de produtos, mantendo sync incremental:', e.message);
    }
  }

  const inicioSync = new Date().toISOString();

  await api.sincronizarProdutos(ultimaSync, (lote, total) => {
    db.produtos.upsertBatch(lote.map(mapProduto));
    totalSalvos = total;
    if (total % 500 === 0 || lote.length < 200) {
      emitir(mainWindowRef, 'sync:update', { ...syncStatus, progresso: `Produtos: ${total} sincronizados...` });
    }
  });

  store.set('sync.ultima_sync_produtos', inicioSync);
  if (forcarBackfillPromo) store.set('sync.produtos_promo_backfill_v1', true);
  if (forcarBackfillGrupo) store.set('sync.produtos_grupo_similar_backfill_v1', true);
  if (forcarBackfillBalanca) store.set('sync.produtos_codigo_balanca_backfill_v1', true);
  const modo = ultimaSync ? 'incremental' : 'completo';
  console.log(`[SYNC] Produtos: ${totalSalvos} sincronizados (${modo})`);

  // Fica disponível em getStatus() mesmo depois que "em_andamento" volta pra
  // false — é o que deixa o operador perceber sozinho, na própria tela, se
  // um catálogo veio incompleto (foi a ausência disso que deixou passar o
  // incidente dos 192 produtos sem ninguém notar).
  syncStatus.ultimo_sync_produtos = { modo, total: totalSalvos };
  emitir(mainWindowRef, 'sync:update', syncStatus);
}

async function syncForcarProdutos() {
  // Força re-sync completo ignorando o checkpoint incremental
  store.delete('sync.ultima_sync_produtos');
  return syncDownProdutos();
}

// Aplica localmente as unificações feitas no sistema web. Roda ANTES do
// download de clientes: o cadastro que virou cópia não vem mais na lista
// (o sync só traz ativos), então a linha local precisa ser apontada pro
// sobrevivente antes, ou ela nunca mais é encontrada e vira a semente da
// próxima cópia.
async function syncDownClientesMesclados() {
  try {
    const pares = await api.sincronizarClientesMesclados();
    db.clientes.aplicarMesclagens(pares);
  } catch (err) {
    // Não é crítico: sem isso a venda ainda sobe certo (o banco redireciona
    // por gatilho), só o cadastro local fica desatualizado.
    console.warn('[SYNC] Unificações de cliente: erro (não crítico):', err.message);
  }
}

async function syncDownClientes() {
  // Reconciliação única pós-limpeza de duplicatas (v1.8.9): a limpeza local
  // (database.js, deduplicarClientesLocal) escolhe qual linha local
  // sobrevive só por sinal local (referências, mais antiga) — não tem como
  // saber, sem rede, se o remote_id dela ainda existe depois da limpeza
  // feita direto no Supabase (duplicatas antigas foram apagadas de lá). Uma
  // carga completa (ignorando o checkpoint) corrige sozinha qualquer linha
  // local cujo remote_id ainda seja válido; a que sobrou com remote_id
  // morto fica intocada (não dá erro, só não recebe mais atualização).
  const forcarPosLimpeza = !store.get('sync.clientes_dedup_reconciliado_v1');
  const ultimaSync = forcarPosLimpeza ? null : store.get('sync.ultima_sync_clientes');
  emitir(mainWindowRef, 'sync:update', { ...syncStatus, progresso: 'Sincronizando clientes...' });

  const clientes = await api.sincronizarClientes(ultimaSync);
  if (forcarPosLimpeza) store.set('sync.clientes_dedup_reconciliado_v1', true);
  if (clientes.length > 0) {
    db.clientes.upsertBatch(clientes.map(mapCliente));
    store.set('sync.ultima_sync_clientes', new Date().toISOString());
    console.log(`[SYNC] Clientes: ${clientes.length} atualizados`);
  } else {
    console.log('[SYNC] Clientes: nenhuma atualização');
  }
}

async function syncForcarClientes() {
  // Força re-sync completo ignorando data de última sync
  store.delete('sync.ultima_sync_clientes');
  const clientes = await api.sincronizarClientes(null);
  if (clientes.length > 0) {
    db.clientes.upsertBatch(clientes.map(mapCliente));
    store.set('sync.ultima_sync_clientes', new Date().toISOString());
  }
  console.log(`[SYNC] Clientes forçado: ${clientes.length} sincronizados`);
  return { total: clientes.length };
}

async function syncDownEstoque() {
  // Estoque já vem junto dos produtos — não precisa de chamada separada
  console.log('[SYNC] Estoque sincronizado junto com produtos');
}

async function syncDownVendedores() {
  try {
    const vendedores = await api.sincronizarVendedores();
    if (vendedores.length > 0) {
      db.vendedores.upsertBatch(vendedores.map(v => ({ ...v, updated_date: v.updated_at || v.updated_date || null })));
      console.log(`[SYNC] Vendedores: ${vendedores.length} sincronizados`);
    }
  } catch (err) {
    console.warn('[SYNC] Vendedores: erro (não crítico):', err.message);
  }
}

async function syncDownCreditosCliente() {
  emitir(mainWindowRef, 'sync:update', { ...syncStatus, progresso: 'Sincronizando créditos...' });
  try {
    const creditos = await api.sincronizarCreditosCliente();
    if (creditos.length > 0) {
      db.creditosCliente.upsertBatch(creditos);
      console.log(`[SYNC] CreditosCliente: ${creditos.length} registros sincronizados`);
    } else {
      console.log('[SYNC] CreditosCliente: nenhum registro em aberto');
    }
  } catch (err) {
    console.warn('[SYNC] CreditosCliente: erro (não crítico):', err.message);
  }
}

async function syncDownContasReceber() {
  emitir(mainWindowRef, 'sync:update', { ...syncStatus, progresso: 'Sincronizando contas a receber...' });
  try {
    const contas = await api.sincronizarContasReceber();
    if (contas.length > 0) {
      db.contasReceber.upsertBatch(contas);
      console.log(`[SYNC] ContasReceber: ${contas.length} registros sincronizados`);
    } else {
      console.log('[SYNC] ContasReceber: nenhum registro pendente');
    }
  } catch (err) {
    console.warn('[SYNC] ContasReceber: erro (não crítico):', err.message);
  }
}

async function syncDownFaltas() {
  try {
    const faltas = await api.listarFaltasRemoto();
    if (faltas.length > 0) {
      db.faltas.upsertFromRemote(faltas);
      console.log(`[SYNC] Faltas: ${faltas.length} sincronizadas`);
    }
  } catch (err) {
    console.warn('[SYNC] Faltas: erro (não crítico):', err.message);
  }
}

async function syncDownOrcamentos() {
  try {
    const orcamentos = await api.sincronizarOrcamentos();
    if (orcamentos.length > 0) {
      const r = db.orcamentos.upsertBatch(orcamentos);
      console.log(`[SYNC] Orçamentos: ${r.total} do servidor — ${r.atualizados} atualizados, `
        + `${r.inseridos} novos, ${r.preservados} preservados, ${r.ambiguos} ambíguos, `
        + `${r.falhas.length} falhas`);
      // Identidade ambígua: duas ou mais linhas locais dizem ser o mesmo
      // documento. Nada foi escrito, de propósito — decidir aqui esconderia
      // uma corrupção histórica atrás de uma escolha automática. Vai inteiro
      // para o log, com todos os ids e números envolvidos.
      for (const a of r.ambiguidades) {
        console.warn(`[SYNC] Orçamentos: ${a.motivo} — cloud ${a.cloud_id} (nº${a.numero_cloud})`
          + ` casa com ids locais [${a.ids_locais.join(', ')}]`
          + ` remote_ids [${a.remote_ids_locais.join(', ')}]`
          + ` números [${a.numeros_locais.join(', ')}] — nada alterado`);
      }
      // Uma linha que falha não derruba as outras desde a 0.6C.3. Mas também
      // não some: o que não foi aplicado é dito, com quem e por quê.
      if (r.falhas.length) {
        console.warn(`[SYNC] Orçamentos: ${r.falhas.length} não aplicados —`,
          r.falhas.slice(0, 3).map(f => `nº${f.numero}: ${f.erro}`).join(' | '));
      }
    }
  } catch (err) {
    console.warn('[SYNC] Orçamentos: erro (não crítico):', err.message);
  }
}

// FASE 0.6C.4 — cancelamento não desce pela consulta de ativos.
//
// `syncDownOrcamentos` busca `status IN ('aberto')`. Um orçamento cancelado
// noutro terminal simplesmente some do lote, e a linha local fica 'aberto'
// para sempre — com botão de editar, converter em venda e cancelar de novo.
// Este segundo fluxo pergunta, só pelos documentos que ESTE terminal já tem,
// quais o servidor considera cancelados.
//
// Fluxo separado de propósito: a descida de ativos, validada na 0.6C.3, não é
// tocada, e uma falha aqui não pode atrapalhar aquela.
async function syncDownCancelamentosOrcamentos() {
  try {
    const identidades = db.orcamentos.identidadesConhecidas();
    if (!identidades.length) return;
    const cancelados = await api.orcamentosCanceladosNoServidor(identidades);
    if (!cancelados.length) return;

    const r = db.orcamentos.aplicarCancelamentos(cancelados);
    console.log(`[SYNC] Orçamentos cancelados: ${r.total} recebidos, ${r.aplicados} aplicados, `
      + `${r.ja_cancelados} já cancelados, ${r.conflitos.length} conflitos, `
      + `${r.desconhecidos} desconhecidos, ${r.ambiguos} ambíguos, ${r.falhas.length} falhas`);

    // Conflito não se resolve sozinho, então precisa ser dito.
    for (const c of r.conflitos) {
      console.warn(`[SYNC] Orçamento nº${c.numero}: cancelamento remoto não aplicado —`
        + ` existe operação local pendente (${c.sync_status}`
        + `${c.tem_op_chave ? ', com chave de operação viva' : ''}).`);
    }
    for (const a of r.ambiguidades) {
      console.warn(`[SYNC] Orçamentos cancelados: ${a.motivo} — cloud ${a.cloud_id} (nº${a.numero_cloud})`
        + ` casa com ids locais [${a.ids_locais.join(', ')}]`
        + ` remote_ids [${a.remote_ids_locais.join(', ')}] — nada alterado`);
    }
    if (r.falhas.length) {
      console.warn(`[SYNC] Orçamentos cancelados: ${r.falhas.length} não aplicados —`,
        r.falhas.slice(0, 3).map((f) => `nº${f.numero}: ${f.erro}`).join(' | '));
    }
  } catch (err) {
    console.warn('[SYNC] Orçamentos cancelados: erro (não crítico):', err.message);
  }
}

// Terminal-caixa não precisa disso — ele imprime local e é quem publica a
// URL. Terminais de venda buscam a URL publicada e se auto-configuram.
async function syncDownUrlImpressao() {
  if (store.get('config.print_server_ativo') === true) return;
  try {
    const url = await api.buscarUrlImpressao();
    if (url && url !== store.get('config.print_server_ip')) {
      store.set('config.print_server_ip', url);
      console.log('[SYNC] URL de impressão atualizada:', url);
    }
  } catch (err) {
    console.warn('[SYNC] URL de impressão: erro (não crítico):', err.message);
  }
}

// A mensagem do rodape do cupom, vinda da empresa.
//
// Ao contrario da URL de impressao, o terminal-caixa TAMBEM precisa disto:
// quem imprime e ele, entao e o store dele que o cupom le. Se o CAIXA ficasse
// de fora, a configuracao da empresa nao chegaria justamente na maquina que
// monta o papel.
//
// Guarda em chave propria. `config.cupom_mensagem` continua sendo a
// sobreposicao deste terminal e nao e tocada aqui — sobrescrever o que o
// operador digitou seria decidir por ele, em silencio.
// A POLÍTICA COMERCIAL: faixas de margem, taxas e as regras de desconto.
//
// Guarda inteira, do jeito que veio. Recortar campos aqui criaria uma
// terceira definição de política — já bastam as duas que existiam, e a
// divergência entre elas é o que este sync existe para acabar.
//
// Só grava quando veio alguma coisa: política velha é melhor que política
// nenhuma, e nenhuma faria o terminal cair nas faixas de fábrica, que não
// são as da loja.
async function syncDownPoliticaSaude() {
  try {
    const p = await api.buscarPoliticaSaude();
    if (!p || (!p.config && p.faixas.length === 0)) return;
    store.set('saude_politica', { ...p, recebido_em: new Date().toISOString() });
    console.log(`[SYNC] Política comercial: ${p.faixas.length} faixa(s)`);
  } catch (err) {
    console.warn('[SYNC] Política comercial: erro (nao critico):', err.message);
  }
}

async function syncDownConfigCupom() {
  try {
    const msg = await api.buscarMensagemCupomDaEmpresa();
    // `undefined` = nao deu para perguntar (sem identidade, rede fora, rota
    // antiga). Mantem o que esta guardado. `null` = a empresa nao tem linha.
    if (msg === undefined) return;
    if (msg !== store.get('config.cupom_mensagem_empresa')) {
      store.set('config.cupom_mensagem_empresa', msg);
      console.log('[SYNC] Mensagem do cupom atualizada pela empresa');
    }
  } catch (err) {
    console.warn('[SYNC] Mensagem do cupom: erro (nao critico):', err.message);
  }
}

// A politica de emissao de nota no balcao, decidida pelo gestor da loja.
//
// Guardada no store porque a tela do comprovante precisa dela NA HORA de
// desenhar o botao: ir a rede ali poria uma espera no meio do caixa, e a
// resposta muda uma vez por mes. `undefined` = nao deu para perguntar, e aí
// o que estava guardado continua valendo — mesma regra da mensagem do cupom.
async function syncDownPoliticaFiscal() {
  try {
    const p = await require('./nfce').politica();
    if (p === undefined) return;
    const antes = store.get('config_fiscal');
    store.set('config_fiscal', p);
    if (!antes || antes.emissao_balcao !== p.emissao_balcao) {
      console.log('[SYNC] Politica de nota no balcao:', p.emissao_balcao);
    }
  } catch (err) {
    console.warn('[SYNC] Politica fiscal: erro (nao critico):', err.message);
  }
}

// Formato da etiqueta da balanca (Configuracoes → PDV → Balanca no web).
// Guardado no store porque a busca le na hora do bip, sem rede.
async function syncDownConfigBalanca() {
  try {
    const bruto = await api.sincronizarConfigBalanca();
    if (bruto === undefined) return;
    const cfg = require('./balanca').normalizarConfigBalanca(bruto);
    if (JSON.stringify(cfg) !== JSON.stringify(store.get('config.balanca'))) {
      store.set('config.balanca', cfg);
      console.log('[SYNC] Formato da etiqueta da balanca atualizado');
    }
  } catch (err) {
    console.warn('[SYNC] Balanca: erro (nao critico):', err.message);
  }
}

// Tela do cliente (Configuracoes → PDV → Tela do cliente no web): mostrar ou
// nao produto de destaque sem estoque (padrao: nao) e sem foto (padrao: sim).
async function syncDownConfigTelaCliente() {
  try {
    const cfg = await api.sincronizarConfigTelaCliente();
    if (cfg === undefined) return;
    if (store.get('config.tela_cliente_sem_estoque') !== cfg.semEstoque) {
      store.set('config.tela_cliente_sem_estoque', cfg.semEstoque);
      console.log('[SYNC] Tela do cliente: sem estoque', cfg.semEstoque ? 'aparece' : 'fica de fora');
    }
    if (store.get('config.tela_cliente_sem_foto') !== cfg.semFoto) {
      store.set('config.tela_cliente_sem_foto', cfg.semFoto);
      console.log('[SYNC] Tela do cliente: sem foto', cfg.semFoto ? 'aparece' : 'fica de fora');
    }
  } catch (err) {
    console.warn('[SYNC] Tela do cliente: erro (nao critico):', err.message);
  }
}

// Plano Básico → caixa no modo simples (1.29). A tela lê `config.modo_simples`
// ao abrir e a cada troca de tela.
async function syncDownPlanoTerminal() {
  try {
    const plano = await api.sincronizarPlanoTerminal();
    if (plano === undefined) return;
    if (store.get('config.modo_simples') !== plano.modoSimples) {
      store.set('config.modo_simples', plano.modoSimples);
      console.log('[SYNC] Modo simples', plano.modoSimples ? 'ligado (plano ' + plano.plano + ')' : 'desligado');
    }
  } catch (err) {
    console.warn('[SYNC] Plano do terminal: erro (nao critico):', err.message);
  }
}

async function syncDownConfigTermometro() {
  try {
    const cfg = await api.sincronizarConfigTermometro();
    if (cfg) {
      store.set('config_termometro', {
        margem_excelente: cfg.margem_excelente ?? 30,
        margem_boa:       cfg.margem_boa       ?? 15,
        margem_media:     cfg.margem_media      ?? 8,
        // Formas de pagamento que preservam o preço promocional — mesma
        // lista usada nos orçamentos (supabase-orcamento-promo-estrategia.sql),
        // pra não ter duas definições diferentes de "à vista" no sistema.
        promo_formas: Array.isArray(cfg.orcamento_promo_formas) && cfg.orcamento_promo_formas.length
          ? cfg.orcamento_promo_formas
          : ['pix', 'dinheiro'],
      });
      console.log('[SYNC] ConfigTermometro sincronizado');
    }
  } catch (err) {
    console.warn('[SYNC] ConfigTermometro: erro (não crítico):', err.message);
  }
}

async function syncDownEnderecos() {
  try {
    const enderecos = await api.sincronizarEnderecosProdutos();
    db.produtoLocalizacao.substituirTudo(enderecos);
    console.log(`[SYNC] Localização de produtos: ${enderecos.length} endereçados neste depósito`);
  } catch (err) {
    console.warn('[SYNC] Localização de produtos: erro (não crítico):', err.message);
  }
}

async function syncDownConfigDesconto() {
  try {
    const configs = await api.sincronizarConfigDesconto();
    if (configs.length > 0) {
      // Indexar por faixa para acesso rápido no renderer
      const porFaixa = {};
      for (const c of configs) {
        porFaixa[c.faixa_lucratividade] = {
          desconto_maximo: c.desconto_maximo ?? null,
          formas_pagamento_aceitas: c.formas_pagamento_aceitas || [],
          permitir_parcelado: c.permitir_parcelado ?? true,
        };
      }
      store.set('config_desconto', porFaixa);
      console.log(`[SYNC] ConfigDesconto: ${configs.length} faixas sincronizadas`);
    }
  } catch (err) {
    console.warn('[SYNC] ConfigDesconto: erro (não crítico):', err.message);
  }
}

// Local usa 'pendente' como status inicial; no Supabase o valor equivalente
// é 'aberto' (definido no insert de sincronizarOrcamento). Demais status
// (cancelado, convertido) já usam o mesmo nome dos dois lados.
function statusOrcamentoRemoto(statusLocal) {
  return statusLocal === 'pendente' ? 'aberto' : statusLocal;
}

/**
 * FASE 0.6C.6A.1 — a arbitragem como precondição da venda.
 *
 * Devolve a decisão quando a venda pode subir ou quando ela perdeu. LANÇA
 * quando ainda não se sabe — porque "não consegui confirmar" tem que voltar
 * para a fila, e não virar uma venda marcada como perdida para sempre.
 *
 * A regra de decisão mora em `arbitragemVenda.js`, pura e testada sozinha.
 * Aqui só acontecem os efeitos: a chamada, o log e a marca no banco.
 */
async function _arbitrarAntesDeSubir(venda) {
  const arb = require('./arbitragemVenda');
  if (!arb.nasceuDeOrcamento(venda)) return { acao: 'enviar', motivo: 'sem_orcamento' };

  const orcamentoRemoto = arb.identidadeRemotaDoOrcamento(venda);
  let resultado = null;
  if (orcamentoRemoto) {
    resultado = await api.converterOrcamentoAutenticado({
      // O id que vai é o do SERVIDOR, não o do SQLite. Ver `getById`.
      orcamento_id: orcamentoRemoto,
      venda_id: venda.id,
      revisao_base: venda.orcamento_revisao_base ?? null,
    });
  }

  const d = arb.decidirEnvio({ venda, resultado });

  if (d.acao === 'enviar') return d;

  if (d.acao === 'conflito') {
    db.vendas.marcarConflitoConversao(venda.id, {
      tipo: d.estado || 'conflito_orcamento',
      orcamento_id: venda.orcamento_id,
      orcamento_remote_id: orcamentoRemoto,
      numero_orcamento: venda.orcamento_numero ?? d.dados?.numero ?? null,
      venda_local_id: venda.id,
      venda_vencedora_id: d.vencedora || null,
      detalhe: d.dados ?? null,
    });
    console.warn(`[PORTÃO] Venda ${venda.id} NÃO SUBIU: orçamento `
      + `nº${venda.orcamento_numero ?? '?'} ${d.vencedora ? `já pertence à venda ${d.vencedora}` : `recusou (${d.estado})`}. `
      + 'Nenhum efeito remoto foi criado — nem venda, nem itens, nem estoque. '
      + 'Os efeitos locais seguem preservados e a venda está em conflito_orcamento.');
    return d;
  }

  // 'esperar'. Se foi a rota que está fora, registra — é o número que
  // autoriza (ou barra) o corte do `anon` depois.
  if (/^rota_indisponivel/.test(d.motivo || '')) {
    try {
      await require('./terminal').registrarFallback(
        'orcamentos.converter',
        `${orcamentoRemoto || venda.orcamento_id}:conv:${venda.id}`,
        d.motivo);
    } catch (e) { console.warn('[PORTÃO] Não consegui registrar o fallback:', e.message); }
  }
  throw new Error(`Arbitragem do orçamento ainda não confirmada (${d.motivo}) — `
    + `a venda ${venda.id} continua pendente, sem nenhum efeito remoto.`);
}

// Envia ao servidor a criação de uma venda: resolve cliente_remote_id se
// preciso e chama api.registrarVenda(). Extraído da fila automática pra
// também ser chamado pelo retry manual (Vendas > 🔄 Retentar) — aquele
// caminho precisa do erro de verdade, não pode ficar escondido atrás de
// "tentativas esgotadas, desisto silenciosamente" como a fila faz.
// FASE 0.6D.3B — o servidor decide a flag. A tentativa inicial pode
// negociar, mas qualquer retry é permanentemente V1.
// FASE 0.6D.3 — o caminho v1: UMA chamada, e só ela.
//
// Nenhum insert de `venda_itens`, nenhum laço de estoque, nenhuma
// `api.registrarVenda`. O servidor faz tudo numa transação. Coberto pelos
// testes negativos em venda-v1-protocolo e negociacao-protocolo.
function _montarNovoPayloadV1(venda) {
  const { montarPayloadVendaV1 } = require('./payloadVendaV1');
  const usuario = store.get('auth.usuario') || {};
  return montarPayloadVendaV1(venda, {
    empresaId: usuario.empresa_estoque_id || usuario.empresa_id || venda.empresa_id,
    empresaFiscalId: usuario.empresa_fiscal_id,
    depositoId: usuario.deposito_id || venda.deposito_id,
    terminalId: store.get('config.terminal_id'),
    operadorNome: usuario.nome,
    // A COMPOSICAO VIAJA SEMPRE QUE EXISTE, e quem decide se vale e o
    // SERVIDOR, pela liberacao daquele terminal -- nunca por nada lido deste
    // lado. Ver `composicaoNoPayload` no servidor.
    //
    // Nao e ligar o v2 sem decisao: e parar de esconder o dado. A parcela e a
    // divisao do pagamento sao capturadas na tela e gravadas no SQLite local
    // desde a 4C.4 -- e nunca saiam daqui, porque este objeto nao tinha o
    // campo. O efeito medido em producao em 30/10: venda de R$ 1.000 em 6x
    // lancava R$ 30,40 de taxa (aliquota de 1x) no lugar de R$ 154,40, e venda
    // mista nao entrava no caixa de jeito nenhum.
    //
    // Com a flag desligada no servidor, a rota estripa `pagamentos` e devolve
    // `schema_version` a 1 -- o payload fica identico ao de antes. Rollout por
    // terminal continua sendo uma linha no banco, sem build novo.
    pagamentosV2: true,
  });
}

async function _sincronizarVendaV1(venda, podeNegociar = false) {
  // Nunca remontar pelos joins ou pelo operador atual: o snapshot foi
  // persistido atomicamente com o binding, antes do primeiro request.
  const payload = protocoloVenda.lerPayloadPersistido(venda);

  const terminal = require('./terminal');
  // Erros lançados também preservam o binding gravado antes desta chamada.
  const bruta = await terminal.chamarProtegida('/api/pdv/vendas/sincronizar-v1', {
    idempotency_key: venda.id,
    payload,
  });

  if (podeNegociar && protocoloVenda.recusaPreWrite(bruta)) {
    // Recusa comprovada ANTES de qualquer efeito (terminal sem ativação ou
    // rota desligada). Até a 1.25 isso mandava a venda para o caminho antigo,
    // pela chave anônima. Desde a 1.26 não há caminho antigo: a venda fica
    // `negociando_v1`, e a próxima tentativa a promove a v1 e reenvia com a
    // MESMA chave e o MESMO snapshot.
    throw new Error(`Venda ${venda.id} não enviada (${bruta.motivo}) — continua pendente`);
  }
  if (podeNegociar) {
    const alterada = db.db().prepare(
      "UPDATE vendas SET sync_protocolo = 'v1' WHERE id = ? AND sync_protocolo = 'negociando_v1'"
    ).run(venda.id);
    if (alterada.changes !== 1) throw new Error('Binding V1 alterado durante sincronização');
  }

  // Corpo de erro pode carregar um conflito tipado, mas nunca comprova
  // sucesso. 5xx com texto parecido com sucesso continua ambíguo.
  const resposta = bruta?.ok === true ? bruta.dados
    : protocoloVenda.ESTADOS_TERMINAIS.includes(bruta?.corpo?.estado) ? bruta.corpo
    : { motivo: bruta?.motivo, erro: bruta?.erro };
  const d = protocoloVenda.interpretarResposta(resposta);

  if (d.desfecho === 'synced') {
    db.db().prepare('UPDATE vendas SET remote_id = ?, sync_status = ?, synced_at = ? WHERE id = ?')
      .run(venda.id, 'synced', new Date().toISOString(), venda.id);
    console.log(`[V1] Venda ${venda.id}: ${d.estado}`);
    return venda.id;
  }

  if (d.desfecho === 'conflito') {
    db.vendas.marcarConflitoConversao(venda.id, {
      tipo: d.estado, venda_local_id: venda.id,
      orcamento_id: venda.orcamento_id ?? null,
      detalhe: { estado: d.estado, motivo: d.motivo },
    });
    console.warn(`[V1] Venda ${venda.id} em conflito terminal (${d.estado}): ${d.motivo}. `
      + 'A criação exige reconciliação e a venda NÃO será reenviada automaticamente.');
    return null;
  }

  // pendente
  throw new Error(`Venda ${venda.id} sem confirmação do v1 (${d.motivo}) — continua pendente`);
}

// A fila, o retry manual e a recuperação compartilham a mesma exclusão por
// UUID. A trava da drenagem sozinha não cobre o retry manual.
const vendasEmSincronizacao = new Map();
function _sincronizarVendaCreate(vendaId) {
  if (vendasEmSincronizacao.has(vendaId)) return vendasEmSincronizacao.get(vendaId);
  const promise = Promise.resolve().then(() => _sincronizarVendaCreateExclusiva(vendaId));
  vendasEmSincronizacao.set(vendaId, promise);
  const liberar = () => vendasEmSincronizacao.delete(vendaId);
  promise.then(liberar, liberar);
  return promise;
}

async function _sincronizarVendaCreateExclusiva(vendaId) {
  let venda = db.vendas.getById(vendaId);
  if (!venda) throw new Error('Venda não encontrada localmente');
  if (venda.status === 'cancelada') return null;
  if (venda.remote_id) return venda.remote_id;

  const retryV1 = ['v1', 'negociando_v1'].includes(venda.sync_protocolo);
  if (retryV1) {
    // Versões antigas não gravavam snapshot: não inventar um payload para
    // uma operação que pode já ter sido executada. Falhar antes de rede.
    const original = protocoloVenda.lerPayloadPersistido(venda);
    if (original.orcamento_id) {
      venda.orcamento_id = venda.orcamento_id || original.orcamento_id;
      venda.orcamento_remote_id = original.orcamento_id;
    } else if (venda.orcamento_id) {
      throw new Error('Origem do orçamento diverge do snapshot V1; requer reconciliação');
    }
  }

  // FASE 0.6C.6A.1 — O PORTÃO.
  //
  // Primeira coisa, antes do cliente, antes da venda, antes de qualquer byte
  // que saia desta máquina por causa desta venda. Uma venda originada de
  // orçamento só sobe depois que o SERVIDOR confirmou que aquele orçamento é
  // dela. Não passou no portão: não sobe, e nada derivado dela sobe.
  //
  // Por que aqui e não só na ordem da fila: aqui é por onde passam a fila
  // automática, o retry manual e `recuperarVendasSemSync`. A ordem da fila
  // pode regredir; este ponto é único.
  const portao = await _arbitrarAntesDeSubir(venda);
  if (portao.acao !== 'enviar') return null;

  // Se há cliente local sem remote_id, tentar sincronizar agora antes da venda
  if (!retryV1 && venda.cliente_id && !venda.cliente_remote_id) {
    const cli = db.db().prepare('SELECT * FROM clientes WHERE id = ?').get(venda.cliente_id);
    if (cli && !cli.remote_id) {
      try {
        const cRes = await api.registrarCliente(cli);
        if (cRes?.id) {
          db.db().prepare('UPDATE clientes SET remote_id = ?, sync_status = ?, synced_at = ? WHERE id = ?')
            .run(cRes.id, 'synced', new Date().toISOString(), cli.id);
          venda.cliente_remote_id = cRes.id;
          console.log(`[SYNC] Cliente "${cli.nome}" sincronizado antes da venda`);
        }
      } catch (e) {
        // Não bloqueia a venda por causa do cliente — ela sobe sem vínculo,
        // mas ao menos fica registrado o motivo (antes isso era silencioso).
        console.warn(`[SYNC] Falha ao sincronizar cliente antes da venda (venda segue sem vínculo): ${e.message}`);
      }
    } else if (cli?.remote_id) {
      venda.cliente_remote_id = cli.remote_id;
    }
  }

  // Releitura depois dos awaits: uma edição local anterior ao binding não
  // pode deixar esta tentativa enviando um snapshot antigo da venda.
  venda = db.vendas.getById(vendaId);
  if (!venda) throw new Error('Venda não encontrada localmente');
  if (venda.status === 'cancelada') return null;
  if (venda.remote_id) return venda.remote_id;

  const protocolo = protocoloVenda.escolherProtocolo(venda);
  if (protocolo === 'negociando_v1') {
    const montado = _montarNovoPayloadV1(venda);
    if (!montado.ok) {
      db.vendas.marcarConflitoConversao(venda.id, {
        tipo: 'payload_invalido_v1', venda_local_id: venda.id,
        detalhe: { erro: montado.erro },
      });
      return null;
    }
    const snapshot = JSON.stringify(montado.payload);
    const alterada = db.db().prepare(
      "UPDATE vendas SET sync_protocolo = 'negociando_v1', sync_payload_v1 = ? WHERE id = ? AND sync_protocolo IS NULL AND sync_payload_v1 IS NULL"
    ).run(snapshot, venda.id);
    if (alterada.changes !== 1) throw new Error('Protocolo alterado antes da negociação; repetir');
    venda.sync_protocolo = 'negociando_v1';
    venda.sync_payload_v1 = snapshot;
    return await _sincronizarVendaV1(venda, true);
  } else if (protocolo === 'v1') {
    // Um negociando_v1 recuperado de disco pode ter sido enviado. Promover
    // antes do request garante que nem a recusa de uma nova tentativa libera
    // legado. O gate de edição cobre ambos os valores.
    if (venda.sync_protocolo === 'negociando_v1') {
      const alterada = db.db().prepare(
        "UPDATE vendas SET sync_protocolo = 'v1' WHERE id = ? AND sync_protocolo = 'negociando_v1'"
      ).run(venda.id);
      if (alterada.changes !== 1) throw new Error('Binding V1 alterado antes do retry');
      venda.sync_protocolo = 'v1';
    }
    return await _sincronizarVendaV1(venda);
  }

  // Protocolo 'legado': venda que uma versão antiga deste PDV marcou para o
  // caminho antigo (INSERT direto pela chave anônima). Esse caminho não existe
  // mais desde a 1.26 — a venda fica pendente, visível, para ser conferida.
  throw new Error(`Venda ${venda.id} marcada para o envio antigo, que foi desativado — `
    + 'continua pendente neste computador para ser conferida.');
}

// Retry manual disparado pelo operador (botão "🔄 Retentar" na tela de
// Vendas) — ao contrário da fila, propaga o erro de verdade em vez de só
// registrar tentativa e desistir depois de 5 falhas sem avisar ninguém.
async function retentarVendaManual(vendaId) {
  const antes = db.vendas.getById(vendaId);
  if (!antes) return { ok: false, erro: 'Venda nao encontrada localmente' };
  if (antes.remote_id) return { ok: true, jaEstava: true, remoteId: antes.remote_id };

  const remoteId = await _sincronizarVendaCreate(vendaId);
  if (remoteId) return { ok: true, remoteId };

  // `null` aqui NAO e sucesso. `_sincronizarVendaCreateExclusiva` desiste sem
  // lancar em varios desfechos legitimos — venda cancelada, portao do
  // orcamento barrou, conflito marcado, servidor respondeu sem id. Responder
  // `ok: true` a todos eles fazia a tela dizer "Venda sincronizada!" e a
  // coluna Nuvem continuar vermelha, que e a contradicao que o operador ve.
  const depois = db.vendas.getById(vendaId);
  if (!depois) return { ok: false, erro: 'Venda nao encontrada localmente' };
  if (depois.status === 'cancelada') return { ok: false, erro: 'Venda cancelada — nao e enviada' };
  if (depois.conflito_conversao) {
    return { ok: false, erro: 'Venda em conflito de orcamento — nao sera reenviada' };
  }
  return { ok: false, erro: 'O servidor nao confirmou o envio' };
}

// ─── Upload: Local → Servidor (fila pendente) ─────────────────────
//
// Porta de entrada única da drenagem. Quem chega durante uma drenagem em
// andamento se junta a ela em vez de abrir uma segunda — `syncNow` e
// `syncFila` disputam exatamente esta função.
async function processarFilaSync() {
  const { promise } = travaDrenagem(() => _drenarFila());
  return promise;
}

async function _drenarFila() {
  const pendentes = db.sync.getPendentes();
  if (pendentes.length === 0) return;

  emitir(mainWindowRef, 'sync:update', { ...syncStatus, progresso: `Enviando ${pendentes.length} operações pendentes...` });
  console.log(`[SYNC] Processando ${pendentes.length} operações pendentes`);

  for (const item of pendentes) {
    try {
      const payload = JSON.parse(item.payload);

      if (item.entidade === 'venda') {
        if (item.operacao === 'create') {
          await _sincronizarVendaCreate(payload.venda_id);
        } else if (item.operacao === 'update' && payload.status === 'cancelada') {
          const venda = db.db().prepare('SELECT remote_id FROM vendas WHERE id = ?').get(payload.venda_id);
          if (venda?.remote_id) {
            await api.cancelarVenda(venda.remote_id, payload.motivo);
          }
        }
      }

      // FASE 0.6C.6A.1 — a conversao, pela MESMA porta da venda.
      //
      // Este item nao tem mais logica propria. Ele delega para
      // `_arbitrarAntesDeSubir`, que e o portao por onde a venda passa — e e
      // justamente por haver UM lugar so que as duas nao podem divergir. A
      // versao anterior duplicava a interpretacao dos estados aqui, com o id
      // LOCAL do orcamento no payload; bastava o id local diferir do remoto
      // (2 dos 58 documentos do Escritorio) para a arbitragem responder
      // `nao_encontrado` e uma venda boa virar conflito.
      //
      // Ordem dos desfechos, igual para os dois caminhos:
      //
      //   confirmado        -> item cumprido; a venda sobe depois, e revalida
      //   conflito          -> TERMINAL, zero retry, venda marcada
      //   ainda nao se sabe -> excecao, volta para a fila
      if (item.entidade === 'orcamento_converter') {
        const venda = db.vendas.getById(payload.venda_id);
        if (!venda) {
          console.warn(`[CONV] Venda ${payload.venda_id} nao existe mais localmente — nada a arbitrar.`);
        } else if (venda.remote_id) {
          // Ela ja subiu, e subir exige ter passado pelo portao. Repetir a
          // arbitragem daria `ja_convertido`; nao ha o que fazer.
          console.log(`[CONV] Venda ${payload.venda_id} ja sincronizada — arbitragem ja confirmada.`);
        } else {
          const d = await _arbitrarAntesDeSubir(venda);
          if (d.acao === 'enviar') {
            console.log(`[CONV] Orcamento no${venda.orcamento_numero ?? '?'} arbitrado para a venda `
              + `${venda.id} (${d.motivo}) — agora ela pode subir.`);
          }
          // 'conflito' ja foi marcado e logado dentro do portao. Cai no
          // marcarProcessado: o item cumpriu o papel, e o caso mora na venda.
        }
      }

      if (item.entidade === 'falta') {
        const falta = db.db().prepare('SELECT * FROM faltas WHERE id = ?').get(payload.falta_id);
        if (falta) {
          if (item.operacao === 'create' && !falta.remote_id) {
            // busca remote_id do produto se existir
            const prod = falta.produto_id
              ? db.db().prepare('SELECT remote_id FROM produtos WHERE id = ?').get(falta.produto_id)
              : null;
            const res = await api.registrarFalta({ ...falta, produto_remote_id: prod?.remote_id });
            if (res?.id) {
              db.db().prepare('UPDATE faltas SET remote_id = ?, sync_status = ?, synced_at = ? WHERE id = ?')
                .run(res.id, 'synced', new Date().toISOString(), falta.id);
            }
          } else if (item.operacao === 'update' && falta.remote_id) {
            await api.atualizarFalta(falta.remote_id, { status: payload.status });
          }
        }
      }

      if (item.entidade === 'cliente') {
        if (item.operacao === 'create') {
          const cliente = db.db().prepare('SELECT * FROM clientes WHERE id = ?').get(payload.cliente_id);
          if (cliente && !cliente.remote_id) {
            const res = await api.registrarCliente(cliente);
            if (res?.id) {
              db.db().prepare('UPDATE clientes SET remote_id = ?, sync_status = ?, synced_at = ? WHERE id = ?')
                .run(res.id, 'synced', new Date().toISOString(), payload.cliente_id);
              console.log(`[SYNC] Cliente "${cliente.nome}" → Base44 ${res.id}`);
            }
          }
        } else if (item.operacao === 'update_endereco') {
          // Manda o endereço/telefone atuais do cliente local (não um
          // snapshot de quando foi enfileirado) — se o operador editou de
          // novo antes desta rodada rodar, já vai a versão mais recente.
          const cliente = db.db().prepare('SELECT * FROM clientes WHERE id = ?').get(payload.cliente_id);
          if (!cliente) throw new Error('Cliente não encontrado para atualizar endereço');
          // Cliente cadastrado na mesma venda pode ainda não ter remote_id
          // (registro roda no bloco 'create' acima, na mesma passada da
          // fila) — lança erro pra essa atualização tentar de novo na
          // próxima sincronização, quando o remote_id já vai existir.
          if (!cliente.remote_id) throw new Error('Cliente ainda sem remote_id — tenta de novo na próxima sincronização');
          await api.atualizarClienteEndereco(cliente.remote_id, {
            telefone: cliente.telefone, whatsapp: cliente.whatsapp, cep: cliente.cep,
            logradouro: cliente.logradouro, numero: cliente.numero, complemento: cliente.complemento,
            bairro: cliente.bairro, cidade: cliente.cidade, estado: cliente.estado,
            referencia: cliente.referencia, obs_entrega: cliente.obs_entrega,
          });
          db.db().prepare("UPDATE clientes SET sync_status = 'synced' WHERE id = ?").run(cliente.id);
          console.log(`[SYNC] Endereço de "${cliente.nome}" sincronizado`);
        }
      }

      if (item.entidade === 'estoque') {
        const mov = db.db().prepare('SELECT * FROM movimentacoes_estoque WHERE id = ?').get(payload.mov_id);
        if (mov) {
          // O produto pode ter sido criado no balcão e só depois ganhar
          // remote_id — sem ele o ajuste não tem onde pegar no Supabase.
          const prod = mov.produto_id
            ? db.db().prepare('SELECT remote_id FROM produtos WHERE id = ?').get(mov.produto_id)
            : null;
          await api.enviarMovimentacaoEstoque({ ...mov, produto_remote_id: prod?.remote_id });
          db.db().prepare("UPDATE movimentacoes_estoque SET sync_status = 'synced' WHERE id = ?").run(mov.id);
        }
      }

      if (item.entidade === 'orcamento') {
        // A fila e TRANSPORTE da mesma operacao, nao uma segunda
        // implementacao da regra. Ela reexecuta o comando com a MESMA chave
        // persistida — e e por isso que imediata + retry dao um efeito so.
        const { criarComandoOrcamento } = require('./orcamentoComando');
        const cmd = criarComandoOrcamento({ db, api, terminal: require('./terminal') });
        const r = await cmd.executar(payload.orcamento_id, payload.acao || 'salvar');
        // 'erro' e transitorio: lanca para o item continuar na fila com a
        // mesma chave. Os demais desfechos ja encerraram o item.
        if (r.tipo === 'erro') throw new Error(r.erro || 'Falha ao sincronizar orcamento');
      }

      if (item.entidade === 'orcamento_alheio') {
        // 0.6C.5 — documento de outro terminal. A fila carrega a operacao
        // inteira porque nao ha documento local de onde reconstrui-la.
        const { criarComandoOrcamento } = require('./orcamentoComando');
        const cmd = criarComandoOrcamento({ db, api, terminal: require('./terminal') });
        const r = await cmd.executarAlheio(payload);
        // 'erro' e transitorio e volta para a fila com a MESMA chave.
        // 'conflito' e 'indisponivel' nao se resolvem repetindo: encerram aqui
        // e ja foram ditos no log.
        if (r.tipo === 'erro') throw new Error(r.erro || 'Falha em orcamento alheio');
      }

      db.sync.marcarProcessado(item.id);
    } catch (err) {
      console.error(`[SYNC] Erro ao processar item ${item.id}:`, err.message);
      db.sync.marcarErro(item.id, err.message, item.tentativas + 1);
      // Se falhou muitas vezes, marcar como processado para não travar a fila
      if (item.tentativas >= 5) db.sync.marcarProcessado(item.id);
    }
  }
}

// ─── Recuperar clientes locais sem remote_id ─────────────────────
async function recuperarClientesPendentes() {
  const clientesPendentes = db.db().prepare(`
    SELECT id FROM clientes
    WHERE remote_id IS NULL AND sync_status != 'error'
    AND NOT EXISTS (
      SELECT 1 FROM sync_queue sq
      WHERE sq.payload LIKE '%' || clientes.id || '%'
      AND sq.processado = 0
    )
  `).all();

  if (clientesPendentes.length === 0) return;

  console.log(`[SYNC] Recuperando ${clientesPendentes.length} clientes sem sync...`);
  const now = new Date().toISOString();

  for (const { id } of clientesPendentes) {
    try {
      const cliente = db.db().prepare('SELECT * FROM clientes WHERE id = ?').get(id);
      if (!cliente) continue;
      const res = await api.registrarCliente(cliente);
      if (res?.id) {
        db.db().prepare('UPDATE clientes SET remote_id = ?, sync_status = ?, synced_at = ? WHERE id = ?')
          .run(res.id, 'synced', now, id);
        console.log(`[SYNC] Cliente "${cliente.nome}" recuperado → Base44 ${res.id}`);
      }
    } catch (err) {
      console.error(`[SYNC] Falha ao recuperar cliente ${id}:`, err.message);
    }
  }
}

// ─── Reparo de estoque: retentar o que o Supabase recusou ─────────
//
// Uma baixa que não passou continua devendo até passar. Só a parte que
// faltou é refeita: quando produtos.estoque já saiu e o que falhou foi o
// espelho por depósito ou o rastro, refazer o ajuste inteiro tiraria o
// saldo duas vezes — por isso saldo_ja_baixado existe.
async function processarReparoEstoque() {
  const pendentes = db.estoqueReparo.getPendentes();
  if (!pendentes.length) return;

  console.log(`[SYNC] Reparo de estoque: ${pendentes.length} pendência(s)`);
  let resolvidas = 0;

  for (const p of pendentes) {
    try {
      const contexto = JSON.parse(p.contexto || '{}');

      if (p.saldo_ja_baixado) {
        // produtos.estoque já foi baixado nesta venda; refazer o CAS
        // duplicaria a saída. Estas ficam registradas para o painel web
        // reconciliar (espelho por depósito e rastro), sem mexer no saldo.
        db.estoqueReparo.marcarTentativa(p.id, p.motivo);
        continue;
      }

      // A chave é a pendência: repetir o reparo (resposta perdida, reinício)
      // não move o estoque duas vezes no servidor.
      const r = await api.ajustarEstoqueRemoto(p.produto_remote_id, Number(p.delta), { ...contexto, chave: `reparo:${p.id}` });
      if (r?.ok) {
        db.estoqueReparo.marcarResolvido(p.id);
        resolvidas++;
        console.log(`[SYNC] Estoque reparado: ${p.produto_nome} (${p.delta})`);
      } else {
        db.estoqueReparo.marcarTentativa(p.id, `${r?.etapa || 'desconhecida'}: ${r?.motivo || 'sem detalhe'}`);
      }
    } catch (err) {
      db.estoqueReparo.marcarTentativa(p.id, err.message);
      console.warn(`[SYNC] Reparo de estoque falhou para ${p.produto_nome}:`, err.message);
    }
  }

  const restantes = db.estoqueReparo.contarPendentes();
  console.log(`[SYNC] Reparo de estoque: ${resolvidas} resolvida(s), ${restantes} pendente(s)`);
  if (restantes) emitir(mainWindowRef, 'sync:update', { ...syncStatus, estoquePendente: restantes });
}

// ─── Recuperar vendas pendentes sem entrada na fila ───────────────
async function recuperarVendasPendentes() {
  // Busca vendas locais sem remote_id (nunca sincronizadas) que não estão na fila ativa
  //
  // FASE 0.6C.6A.1 — `conflito_orcamento` fica FORA.
  //
  // A perdedora de uma arbitragem tem `remote_id` nulo para sempre, e isso é
  // de propósito: ela não existe no servidor e não deve passar a existir. O
  // filtro antigo olhava só o status COMERCIAL (`!= 'cancelada'`), então
  // reenfileirava a perdedora em todo ciclo — e em algum deles ela subiria,
  // anulando o portão.
  //
  // O filtro não é a proteção, é a higiene: mesmo que alguém a reenfileire
  // amanhã, o portão em `_sincronizarVendaCreate` continua barrando o envio.
  // Duas camadas, de propósito.
  const vendasPendentes = db.db().prepare(`
    SELECT v.id FROM vendas v
    WHERE v.remote_id IS NULL
      AND v.status != 'cancelada'
      AND IFNULL(v.sync_status, '') != 'conflito_orcamento'
    AND NOT EXISTS (
      SELECT 1 FROM sync_queue sq
      WHERE sq.payload LIKE '%' || v.id || '%'
      AND sq.processado = 0
    )
  `).all();

  if (vendasPendentes.length === 0) return;

  console.log(`[SYNC] Recuperando ${vendasPendentes.length} vendas sem sync...`);
  for (const { id } of vendasPendentes) {
    try {
      await _sincronizarVendaCreate(id);
    } catch (err) {
      console.error(`[SYNC] Falha ao recuperar venda ${id}:`, err.message);
    }
  }
}

// ─── Upload: produtos alterados/criados localmente → Supabase ─────
async function syncUpProdutos() {
  const dbb = db.db();
  const now = new Date().toISOString();

  // Produtos criados no balcão (sem remote_id ainda) — precisam existir no
  // Supabase antes que uma venda desse produto possa referenciá-lo direito.
  const novos = dbb.prepare(`
    SELECT id, nome, sku, ean, preco_venda, preco_custo, unidade, categoria, marca, foto_url, ativo, permite_fracao
    FROM produtos
    WHERE sync_status = 'pending' AND remote_id IS NULL
    LIMIT 50
  `).all();

  let criados = 0;
  for (const p of novos) {
    try {
      const res = await api.criarProdutoRemoto(p);
      dbb.prepare(`UPDATE produtos SET remote_id = ?, sync_status = 'synced', synced_at = ? WHERE id = ?`)
        .run(res.id, now, p.id);
      criados++;
    } catch (err) {
      console.error(`[SYNC] Produto "${p.nome}" erro ao criar no Supabase:`, err.message);
      dbb.prepare(`UPDATE produtos SET sync_status = 'error' WHERE id = ?`).run(p.id);
    }
  }
  if (criados) console.log(`[SYNC] Produtos: ${criados} criados no Supabase`);

  // Produtos já existentes no Supabase com edição local pendente (fiscal, preço etc.)
  const pendentes = dbb.prepare(`
    SELECT id, remote_id, nome, ncm, cfop, icms_cst, icms_origem,
           pis_cst, cofins_cst, disponivel_pdv, preco_venda, preco_custo,
           categoria, marca, unidade
    FROM produtos
    WHERE sync_status = 'pending' AND remote_id IS NOT NULL
    LIMIT 100
  `).all();

  if (!pendentes.length) return;

  console.log(`[SYNC] Produtos: enviando ${pendentes.length} alterações para o Supabase`);
  let ok = 0;

  for (const p of pendentes) {
    try {
      await api.atualizarProduto(p.remote_id, p);
      dbb.prepare(`UPDATE produtos SET sync_status = 'synced', synced_at = ? WHERE id = ?`)
        .run(now, p.id);
      ok++;
    } catch(err) {
      console.error(`[SYNC] Produto "${p.nome}" erro:`, err.message);
      dbb.prepare(`UPDATE produtos SET sync_status = 'error' WHERE id = ?`).run(p.id);
    }
  }
  if (ok) console.log(`[SYNC] Produtos: ${ok} atualizados no Supabase`);
}

// ─── Sync leve: só envia a fila pendente (usado após cada venda) ──
//
// Semântica da segunda chamada: recebe a MESMA promise da rodada em
// andamento. `main.js` dispara em fire-and-forget e ignora o retorno, mas
// quem aguardar continua recebendo o resultado real — um "já_em_execucao"
// não diria quando a fila terminou.
async function syncFila(win) {
  const { promise } = travaFila(() => _syncFila(win));
  return promise;
}

async function _syncFila(win) {
  if (isSyncing) return; // sync completo já em andamento, não duplicar
  mainWindowRef = win || mainWindowRef;

  const online = await api.ping();
  if (!online) return;

  try {
    // syncUpProdutos primeiro: se a venda que está na fila inclui um produto
    // criado no balcão (ainda sem remote_id), ele precisa existir no
    // Supabase antes da venda ser enviada, senão o item some sem produto.
    await syncUpProdutos();
    await recuperarClientesPendentes();
    await processarFilaSync();
    // Depois das vendas: a entrega precisa do id da venda no servidor.
    await enviarEntregas();
    syncStatus.pendentes = db.sync.getPendentes().length;
    emitir(mainWindowRef, 'sync:update', syncStatus);
    console.log('[SYNC] Fila enviada após venda');
  } catch (err) {
    console.warn('[SYNC] syncFila erro:', err.message);
  }
}

// ─── Entregas → servidor (1.21) ───────────────────────────────────
function enviarEntregas() {
  const terminal = require('./terminal');
  return require('./entregaServidor').enviarPendentesUmaVez({
    sql: db.db(), chamarProtegida: terminal.chamarProtegida,
  });
}

// ─── Auto-sync periódico ──────────────────────────────────────────
function startAutoSync(win) {
  mainWindowRef = win;

  // Checar online a cada 30 segundos
  setInterval(() => checkOnline(), 30000);

  // Sync completo a cada 5 minutos quando online
  syncInterval = setInterval(async () => {
    if (isOnline && !isSyncing) await syncNow(mainWindowRef);
  }, SYNC_INTERVAL_MS);

  // Sync inicial após 3 segundos (dar tempo de abrir a janela)
  setTimeout(() => syncNow(mainWindowRef), 3000);
}

function stopAutoSync() {
  if (syncInterval) clearInterval(syncInterval);
}

async function syncForcarCarteira() {
  // Re-sync completo: limpa créditos locais obsoletos antes de re-inserir
  // (créditos cancelados/ajustados no Base44 não voltam no sync incremental)
  const clientes = await api.sincronizarClientes(null);
  if (clientes.length > 0) db.clientes.upsertBatch(clientes.map(mapCliente));

  const creditos = await api.sincronizarCreditosCliente();
  db.creditosCliente.limparTodos();
  if (creditos.length > 0) db.creditosCliente.upsertBatch(creditos);

  const contas = await api.sincronizarContasReceber();
  db.contasReceber.limparTodos();
  if (contas.length > 0) db.contasReceber.upsertBatch(contas);

  console.log(`[SYNC] Carteira forçada: ${clientes.length} clientes, ${creditos.length} créditos, ${contas.length} contas`);
  return { clientes: clientes.length, creditos: creditos.length, contas: contas.length };
}

module.exports = { startAutoSync, stopAutoSync, syncNow, syncFila, enviarEntregas, getStatus, checkOnline, syncUpProdutos, syncForcarClientes, syncForcarCarteira, syncForcarProdutos, retentarVendaManual,
  // FASE 0.6C.6A.1 — expostos para a prova da fase, nao para a aplicacao.
  // O que precisa ser provado e o COMPORTAMENTO destes dois caminhos: a fila
  // entregue de proposito na ordem errada, e o reenfileiramento depois de um
  // restart. Testar isso por fora, reimplementando a fila no teste, provaria
  // o teste e nao o produto.
  _processarFilaSync: processarFilaSync, _recuperarVendasPendentes: recuperarVendasPendentes };
