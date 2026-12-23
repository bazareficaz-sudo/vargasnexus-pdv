/**
 * api.js — Cliente Supabase (núcleo do PDV)
 *
 * Substitui a API REST do Base44. Mantém os mesmos nomes de função
 * exportados usados por sync.js e main.js. Funções fora do escopo desta
 * fase (marketplace, NFC-e, WhatsApp, orçamentos, entregas, IA) viram
 * stubs que retornam erro amigável em vez de apontar para o Base44.
 */

const crypto = require('crypto');
const { v4: uuidv4 } = require('uuid');
const Store = require('electron-store');
const store = new Store();

// `app` do Electron so para a versao; require tardio evita ciclo com main.js.
function app_getVersion() {
  try { return require('electron').app.getVersion(); } catch { return null; }
}

function _naoDisponivel(nome) {
  return async () => {
    throw new Error(`${nome}: recurso ainda não migrado nesta versão do VargasNexus PDV`);
  };
}

// Terminais que já rodaram o antigo PDV Base44 podem ter remote_id de
// cliente/produto herdado daquele sistema em cache local — um ObjectId de
// 24 caracteres hex, não um UUID. Mandar isso pro Supabase como chave
// estrangeira quebra com "invalid input syntax for type uuid" e a venda
// fica pendente pra sempre (o valor nunca muda entre tentativas). Em vez
// de confiar cegamente num remote_id em cache, valida o formato antes de
// usar — se não for um UUID de verdade, trata como não vinculado (null)
// em vez de travar a venda inteira por causa de um vínculo velho.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function _comoUuid(valor) {
  return typeof valor === 'string' && UUID_RE.test(valor) ? valor : null;
}

// Leituras do terminal pela rota autenticada /api/pdv/dados. A empresa é a
// do token do terminal — nada aqui manda empresa_id. Recusa ou rede LANÇA:
// quem chama decide se "não sei" vira lista vazia ou mantém o que tem.
async function _lerDados(tipo, params = {}) {
  const terminal = require('./terminal');
  const qs = new URLSearchParams({ tipo });
  for (const [k, v] of Object.entries(params || {})) {
    if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
  }
  const r = await terminal.chamarProtegida(`/api/pdv/dados?${qs}`, null, { metodo: 'GET' });
  if (!r.ok) throw new Error(`Leitura de ${tipo} recusada (${r.motivo}): ${r.erro}`);
  return r.dados || {};
}

// ─── Ping ─────────────────────────────────────────────────────────────

// Pergunta "tem conexao?" — e quem responde e o NOSSO servidor, nao a tabela
// de produtos. Ver `servidorAlcancavel` em terminal.js para o porque: ler
// `produtos` aqui era a razao mais barata de a chave `anon` precisar continuar
// enxergando 28.676 produtos com preco de custo.
async function ping() {
  try {
    return await require('./terminal').servidorAlcancavel();
  } catch { return false; }
}

// ─── Estoque (interno) ──────────────────────────────────────────────

// Ajuste de estoque de um produto — pelo SERVIDOR.
//
// Era um CAS em `produtos.estoque` mais duas escritas soltas
// (`produto_estoque`, `estoque_movimentacoes`) pela chave anônima. Desde a
// 1.26 vai por /api/pdv/estoque/movimentar, que faz as três numa transação
// (`pdv_ajustar_estoque_v1`) para produto e depósito do grupo da empresa do
// terminal. A chave de idempotência é obrigatória: reenviar o mesmo ajuste
// não move o estoque duas vezes.
//
// contexto: { chave, produtoNome, tipo, referenciaId, referenciaTipo,
// depositoId, motivo, observacao }
async function _ajustarEstoqueCAS(produtoId, delta, contexto = {}) {
  const usuario = store.get('auth.usuario') || {};
  if (!produtoId) {
    console.warn('[ESTOQUE] Item sem produto_id resolvido — nada foi ajustado para', contexto.produtoNome || '(sem nome)');
    return { ok: false, etapa: 'produto', motivo: 'item sem produto_id resolvido no servidor' };
  }
  const terminal = require('./terminal');
  const chave = contexto.chave
    || terminal.chaveDe('estoque', `${produtoId}|${delta}|${contexto.referenciaId || ''}|${contexto.tipo || ''}`);
  const r = await terminal.chamarProtegida('/api/pdv/estoque/movimentar', {
    idempotency_key: chave,
    produto_id: produtoId,
    delta,
    deposito_id: _comoUuid(contexto.depositoId) || _comoUuid(usuario.deposito_id),
    tipo: contexto.tipo || (delta < 0 ? 'venda' : 'devolucao'),
    referencia_id: _comoUuid(contexto.referenciaId),
    referencia_tipo: contexto.referenciaTipo || 'ajuste',
    produto_nome: contexto.produtoNome || null,
    motivo: contexto.motivo || null,
    observacao: contexto.observacao || null,
    usuario_nome: usuario.nome || null,
  });
  if (r.ok) {
    return { ok: true, baixou: true, estoqueAnterior: r.dados.estoque_anterior, estoqueNovo: r.dados.estoque_novo, pendencias: [] };
  }
  const motivo = r.corpo?.motivo || r.erro || r.motivo;
  console.warn(`[ESTOQUE] Ajuste de ${produtoId} não feito: ${motivo}`);
  return { ok: false, etapa: r.corpo?.etapa || 'servidor', motivo };
}

// ─── Produtos ─────────────────────────────────────────────────────────

// O catálogo vem da rota autenticada — e só dela, desde a 1.26.
//
// SEM filtro de `ativo`: um produto inativado no ERP precisa continuar
// chegando (o `updated_at` dele mudou) para o terminal receber a baixa e
// PARAR de vender. Quem decide o que é vendável é o filtro local.
async function sincronizarProdutos(ultimaSync = null, onBatch = null) {
  const terminal = require('./terminal');
  const acumulado = [];
  let pagina = 0;
  let total = 0;

  while (true) {
    // `campos=v3` pede `grupo_similar` (os similares de outras marcas) e
    // `codigo_balanca` (o codigo do produto na etiqueta da balanca). Servidor
    // que nao conhece v3 responde como sem `campos` — o sync nao quebra.
    const qs = new URLSearchParams({ pagina: String(pagina), campos: 'v3' });
    if (ultimaSync) qs.set('desde', ultimaSync);
    const r = await terminal.chamarProtegida(`/api/pdv/produtos?${qs}`, null, { metodo: 'GET' });
    if (!r.ok) throw new Error(`Rota autenticada de produtos recusou (${r.motivo}): ${r.erro}`);

    const itens = r.dados.produtos || [];
    if (itens.length > 0) {
      total += itens.length;
      // O `onBatch` mantém a memória sob controle numa carga completa: os
      // produtos entram no SQLite lote a lote em vez de virarem um array só.
      if (onBatch) onBatch(itens, total);
      else acumulado.push(...itens);
    }
    if (!r.dados.tem_mais) break;
    pagina += 1;
  }

  return onBatch ? total : acumulado;
}

async function contarProdutosRemoto() {
  const terminal = require('./terminal');
  const r = await terminal.chamarProtegida('/api/pdv/produtos/contagem', null, { metodo: 'GET' });
  if (!r.ok) throw new Error(`Rota autenticada de produtos recusou (${r.motivo}): ${r.erro}`);
  return r.dados.total || 0;
}

// REMOVIDO: `getProduto(id)`.
//
// Era `supabase.from('produtos').select('*')` por id — a linha inteira,
// `preco_custo` incluso. Nao tinha um unico chamador. Mesmo destino do
// `atualizarCliente`: codigo morto que le dado sensivel se apaga, nao ganha
// rota.

// Produto cadastrado no balcão (tela "Novo Produto") — ainda não existe no
// servidor. Sem isso ele nunca ganha remote_id e qualquer venda dele vira um
// item "órfão". A empresa é a do terminal; a chave é o id local do produto,
// que nasce no SQLite antes do envio.
async function criarProdutoRemoto(produto) {
  const terminal = require('./terminal');
  const r = await terminal.chamarProtegida('/api/pdv/produtos/criar', {
    idempotency_key: `produto:${produto.id || terminal.chaveDe('produto_novo', `${produto.nome}|${produto.sku || ''}|${produto.ean || ''}`)}`,
    nome: produto.nome,
    sku: produto.sku || null,
    ean: produto.ean || null,
    preco_venda: produto.preco_venda || 0,
    preco_custo: produto.preco_custo || 0,
    unidade: produto.unidade || 'UN',
    categoria: produto.categoria || null,
    marca: produto.marca || null,
    foto_url: produto.foto_url || null,
    ativo: produto.ativo !== false,
    permite_fracao: !!produto.permite_fracao,
    estoque: produto.estoque || 0,
  });
  if (!r.ok) throw new Error(`Cadastro do produto recusado (${r.motivo}): ${r.erro}`);
  return { id: r.dados.produto_id };
}

async function atualizarProduto(remoteId, dados) {
  const payload = {};
  if (dados.ncm !== undefined) payload.ncm = dados.ncm;
  if (dados.cfop !== undefined) payload.cfop = dados.cfop;
  if (dados.icms_cst !== undefined) payload.icms_cst = dados.icms_cst;
  if (dados.icms_origem !== undefined) payload.icms_origem = dados.icms_origem;
  if (dados.pis_cst !== undefined) payload.pis_cst = dados.pis_cst;
  if (dados.cofins_cst !== undefined) payload.cofins_cst = dados.cofins_cst;
  if (dados.disponivel_pdv !== undefined) payload.disponivel_pdv = !!dados.disponivel_pdv;
  if (dados.nome !== undefined) payload.nome = dados.nome;
  if (dados.preco_venda !== undefined) payload.preco_venda = dados.preco_venda;
  if (dados.preco_custo !== undefined) payload.preco_custo = dados.preco_custo;
  if (dados.categoria !== undefined) payload.categoria = dados.categoria;
  if (dados.marca !== undefined) payload.marca = dados.marca;
  if (dados.unidade !== undefined) payload.unidade = dados.unidade;

  // `estoque` NAO esta nessa lista, e nao pode entrar. O saldo tem um
  // escritor so — o ajuste de `_ajustarEstoqueCAS`, que move as tres tabelas
  // juntas no servidor.
  const terminal = require('./terminal');
  const chave = terminal.chaveDe('produto', `${remoteId}|${JSON.stringify(payload)}`);
  const r = await terminal.chamarProtegida('/api/pdv/produtos', {
    idempotency_key: chave,
    produto_id: remoteId,
    ...payload,
  }, { metodo: 'PATCH' });

  if (!r.ok) throw new Error(`Rota autenticada de produtos recusou (${r.motivo}): ${r.erro}`);
  return { id: r.dados.produto_id };
}

async function sincronizarEstoque() {
  // Estoque vive na coluna produtos.estoque — já vem junto da sincronização de produtos.
  return [];
}

// ─── Vendas ───────────────────────────────────────────────────────────

// O caminho antigo da venda (INSERT em `vendas` e `venda_itens` pela chave
// anônima e baixa de estoque item a item) deixou de existir na 1.26. Toda
// venda sobe pelo v1 (`/api/pdv/vendas/sincronizar-v1`), numa transação só.
// Uma venda que ficou presa com protocolo 'legado' de uma versão antiga não
// sobe mais sozinha: fica pendente, visível, para reconciliar.
async function registrarVenda(venda) {
  throw new Error(`A venda ${venda?.id || ''} está marcada para o caminho antigo, que foi desativado. `
    + 'Ela continua pendente neste computador para ser conferida.');
}

// Edição de venda já enviada: pelo servidor, que só aceita venda da empresa
// do terminal. A chave muda quando a edição muda.
async function editarVenda(remoteId, itens, totais, forma_pagamento) {
  const itensPayload = itens.map(i => ({
    // Nunca usar i.produto_id (id local do SQLite) como fallback: sem
    // remote_id resolvido o item vai sem produto vinculado.
    produto_id: _comoUuid(i.produto_remote_id),
    produto_nome: i.produto_nome,
    produto_sku: i.produto_sku || null,
    quantidade: i.quantidade,
    preco_unitario: i.preco_unitario,
    desconto: i.desconto || 0,
    total: i.total,
  }));
  const corpo = {
    venda_id: remoteId,
    subtotal: totais.subtotal,
    desconto: totais.desconto || 0,
    total: totais.total,
    forma_pagamento,
    valor_pago: totais.valor_pago || totais.total,
    troco: totais.troco || 0,
    itens: itensPayload,
  };
  const terminal = require('./terminal');
  const r = await terminal.chamarProtegida('/api/pdv/vendas/editar', {
    idempotency_key: terminal.chaveDe('venda_edit', JSON.stringify(corpo)),
    ...corpo,
  });
  if (!r.ok) throw new Error(r.erro || `Edição recusada (${r.motivo})`);
  return { ok: true };
}

// Cancelamento: o servidor marca 'cancelada' e devolve o estoque dos itens
// na mesma transação (`pdv_cancelar_venda_v1`). Repetir é inofensivo: a
// venda já cancelada volta `ja_cancelada` e nada é devolvido duas vezes.
async function cancelarVenda(remoteId, motivo) {
  const usuario = store.get('auth.usuario') || {};
  const terminal = require('./terminal');
  const r = await terminal.chamarProtegida('/api/pdv/vendas/cancelar', {
    idempotency_key: `cancelar:${remoteId}`,
    venda_id: remoteId,
    motivo: motivo || null,
    usuario_nome: usuario.nome || null,
  });
  if (!r.ok) throw new Error(r.erro || `Cancelamento recusado (${r.motivo})`);
  const d = r.dados || {};
  if (d.estado === 'ja_cancelada' || d.estado === 'nao_encontrada') return { ok: true, jaCancelada: true };
  const falhasEstoque = (d.falhas_estoque || []).map(f => ({ produto_id: f.produto_id, produto_nome: f.produto_nome, motivo: f.motivo }));
  if (falhasEstoque.length) {
    console.warn(`[VENDA] Cancelamento ${remoteId}: ${falhasEstoque.length} item(ns) não voltaram ao estoque —`,
      falhasEstoque.map(f => `${f.produto_nome}: ${f.motivo}`).join(' | '));
  }
  return { ok: true, falhasEstoque };
}

// Movimentação avulsa (entrada, ajuste, perda) lançada no próprio terminal.
async function enviarMovimentacaoEstoque(mov) {
  const usuario = store.get('auth.usuario') || {};

  // A quantidade local é sempre positiva; é o tipo que diz a direção.
  const quantidade = Math.abs(Number(mov.quantidade || 0));
  const entrada = ['entrada', 'devolucao', 'ajuste_positivo'].includes(mov.tipo);
  const delta = entrada ? quantidade : -quantidade;

  const produtoId = _comoUuid(mov.produto_remote_id) || _comoUuid(mov.produto_id);
  if (!produtoId) throw new Error('Movimentação sem produto sincronizado no servidor');

  const r = await _ajustarEstoqueCAS(produtoId, delta, {
    chave: mov.id ? `mov:${mov.id}` : undefined,
    produtoNome: mov.produto_nome, tipo: mov.tipo || (entrada ? 'entrada' : 'saida'),
    referenciaId: _comoUuid(mov.referencia_id), referenciaTipo: mov.referencia_tipo || 'ajuste',
    depositoId: mov.deposito_id || usuario.deposito_id || null,
    motivo: mov.motivo || null, observacao: mov.observacao || null,
  });
  if (!r.ok) throw new Error(`Estoque não ajustado (${r.etapa}): ${r.motivo}`);
  return { ok: true, pendencias: [] };
}

async function listarVendasCloud(data) {
  const d = await _lerDados('vendas_do_dia', { data });
  return d.vendas || [];
}

// ─── Vendedores ───────────────────────────────────────────────────────

async function sincronizarVendedores() {
  const d = await _lerDados('vendedores');
  return d.vendedores || [];
}

// ─── Clientes ─────────────────────────────────────────────────────────

// Cliente cadastrado no balcão: pela rota autenticada. O id local é a chave
// de idempotência; o servidor reaproveita o cadastro equivalente em vez de
// duplicar e segue a unificação de cadastros.
async function registrarCliente(cliente, empresaIdHint = null) {
  if (!cliente?.id) throw new Error('Cliente sem id local — não dá para enviar com segurança');
  const terminal = require('./terminal');
  const usuario = store.get('auth.usuario') || {};
  const r = await terminal.chamarProtegida('/api/pdv/clientes', {
    idempotency_key: cliente.id,
    // Conferida pelo servidor, nunca obedecida: empresa diferente da do
    // terminal vira recusa explícita em vez de cadastro na empresa errada.
    empresa_id: empresaIdHint || usuario.empresa_estoque_id || usuario.empresa_id,
    nome: cliente.nome,
    cpf_cnpj: cliente.cpf_cnpj || null,
    telefone: cliente.telefone || null,
    email: cliente.email || null,
    limite_credito: cliente.limite_credito || 0,
    saldo_credito: cliente.saldo_credito || 0,
  });
  if (!r.ok) throw new Error(`Rota autenticada de clientes recusou (${r.motivo}): ${r.erro}`);
  const d = r.dados;
  const nota = d.ja_existia ? ` (reaproveitado${d.mesclado ? ', seguindo unificacao' : ''})` : '';
  console.log(`[API] Cliente "${cliente.nome}" pela rota autenticada${nota}: ${d.cliente_id}`);
  return { id: d.cliente_id };
}

// REMOVIDO: `atualizarCliente(remoteId, dados)`.
//
// Era `supabase.from('clientes').update(dados)` com o objeto INTEIRO que o
// chamador passasse — inclusive `empresa_id`, `mesclado_em`, `saldo_devedor`
// e `limite_credito` — numa tabela que guarda CPF, com a chave `anon`.
//
// Nao tinha um unico chamador. Nao ganhou rota: codigo morto que aceita
// escrita arbitraria em dado pessoal se apaga, nao se migra. O que o PDV
// realmente edita e endereco e contato, e isso e a funcao abaixo.

async function atualizarClienteEndereco(remoteId, dados) {
  const campos = ['telefone', 'whatsapp', 'cep', 'logradouro', 'numero', 'complemento', 'bairro', 'cidade', 'estado', 'referencia', 'obs_entrega'];
  const payload = {};
  campos.forEach(c => { if (dados[c]) payload[c] = dados[c]; });
  if (!Object.keys(payload).length) return null;

  const terminal = require('./terminal');
  const chave = terminal.chaveDe('cliente_end', `${remoteId}|${JSON.stringify(payload)}`);
  const r = await terminal.chamarProtegida('/api/pdv/clientes', {
    idempotency_key: chave,
    cliente_id: remoteId,
    ...payload,
  }, { metodo: 'PATCH' });
  if (!r.ok) throw new Error(`Rota autenticada de clientes recusou (${r.motivo}): ${r.erro}`);
  return { id: r.dados.cliente_id };
}

// Clientes para uso offline. Operador com estoque unificado enxerga os
// clientes do grupo inteiro (`grupo=1`), como sempre enxergou.
async function sincronizarClientes(ultimaSync = null) {
  const usuario = store.get('auth.usuario') || {};
  const terminal = require('./terminal');
  const acumulado = [];
  let pagina = 0;

  while (true) {
    const qs = new URLSearchParams({ pagina: String(pagina) });
    if (ultimaSync) qs.set('desde', ultimaSync);
    if (usuario.unificar_estoque) qs.set('grupo', '1');
    const r = await terminal.chamarProtegida(`/api/pdv/clientes?${qs}`, null, { metodo: 'GET' });
    if (!r.ok) throw new Error(`Rota autenticada de clientes recusou (${r.motivo}): ${r.erro}`);
    acumulado.push(...(r.dados.clientes || []));
    if (!r.dados.tem_mais) break;
    pagina += 1;
  }
  return acumulado;
}

// ─── Contas a Receber / Créditos de Cliente ───────────────────────────

const STATUS_CONTA_REMOTO_PARA_LOCAL = { aberto: 'pendente', parcial: 'pendente', vencido: 'pendente', recebido: 'pago', cancelado: 'cancelado', renegociado: 'cancelado' };
const STATUS_CREDITO_REMOTO_PARA_LOCAL = { disponivel: 'aberto', parcial: 'usado_parcialmente', utilizado: 'usado_totalmente', cancelado: 'cancelado', expirado: 'usado_totalmente' };
async function sincronizarClientesMesclados() {
  const usuario = store.get('auth.usuario') || {};
  const terminal = require('./terminal');
  const qs = usuario.unificar_estoque ? '?grupo=1' : '';
  const r = await terminal.chamarProtegida(`/api/pdv/clientes/mesclados${qs}`, null, { metodo: 'GET' });
  if (!r.ok) throw new Error(`Rota autenticada de clientes recusou (${r.motivo}): ${r.erro}`);
  return r.dados.pares || [];
}

async function sincronizarContasReceber() {
  let contas;
  try {
    contas = (await _lerDados('contas_receber')).contas || [];
  } catch (e) { console.warn('[ContasReceber]', e.message); return []; }
  return contas.map(c => ({
    id: c.id,
    empresa_id: c.empresa_id,
    cliente_id: c.cliente_id,
    cliente_nome: c.cliente_nome,
    valor: c.valor_aberto,
    descricao: c.numero_doc || c.origem,
    origem: c.origem,
    status: STATUS_CONTA_REMOTO_PARA_LOCAL[c.status] || 'pendente',
    vencimento: c.data_vencimento,
    data_pagamento: null,
    forma_recebimento: c.forma_prevista,
    referencia: c.numero_doc,
    observacao: c.observacao,
    created_date: c.created_at,
    updated_date: c.updated_at,
  }));
}

// ─── Carteira: receber pelo mesmo caminho do sistema ─────────────────
//
// O "Receber tudo" repartia o valor entre as contas AQUI e gravava uma por
// uma (pagarContaReceber / pagarContaReceberParcial): duas escritas por conta,
// sem transação, sem nome do operador e com a lista local, que pode estar
// velha. Sem internet o caixa marcava pago só no computador e dizia que deu
// certo — a baixa nunca chegava ao sistema.
//
// Agora o recebimento inteiro vai numa chamada só para
// `receber_contas_em_lote_v1`, a mesma do "Receber em massa" do sistema:
// confere tudo antes de gravar, grava tudo ou nada, recusa valor acima da
// conta e é idempotente pelo `lote_id` — reenviar o mesmo lote não grava de
// novo. A repartição usa as contas LIDAS AGORA do servidor, não as do
// computador.

const _centavos = (v) => Math.round(Number(v || 0) * 100) / 100;

/**
 * Reparte `valor` entre as contas, da mais antiga para a mais nova. Cada conta
 * recebe no máximo o que falta nela. Devolve os itens e a sobra (o que passou
 * do total em aberto — não é aplicado).
 */
function _repartirRecebimento(contas, valor) {
  let restante = _centavos(valor);
  const itens = [];
  for (const c of contas) {
    if (restante <= 0) break;
    const aberto = _centavos(Number(c.valor_original || 0) - Number(c.valor_recebido || 0));
    if (aberto <= 0) continue;
    const pago = Math.min(restante, aberto);
    itens.push({
      contaId: c.id, doc: c.numero_doc || null, valor: pago,
      quitou: pago >= aberto - 0.005, restanteConta: _centavos(aberto - pago),
    });
    restante = _centavos(restante - pago);
  }
  return { itens, sobra: restante };
}

/**
 * Recebe pagamento de carteira pelo servidor (/api/pdv/carteira, ação
 * 'receber'). O servidor lê as contas abertas AGORA, reparte da mais antiga
 * para a mais nova e grava tudo ou nada por `receber_contas_em_lote_v1` — a
 * mesma do "Receber em massa" do sistema. `contaIds` limita a contas
 * específicas. `loteId` vem de quem chama e se repete numa nova tentativa:
 * o mesmo lote não grava duas vezes.
 *
 * Erro de rede LANÇA (quem chama tenta de novo com o mesmo lote). Recusa do
 * servidor volta `{ ok: false, recusa }`.
 */
async function receberCarteira({ clienteId, valor, contaIds = null, forma, observacao, loteId }) {
  if (!clienteId || !loteId) throw new Error('Recebimento sem cliente ou sem lote');
  const usuario = store.get('auth.usuario') || {};
  const operador = usuario.nome || null;
  const terminal = require('./terminal');

  const r = await terminal.chamarProtegida('/api/pdv/carteira', {
    acao: 'receber', idempotency_key: loteId, lote_id: loteId,
    cliente_id: clienteId, valor, conta_ids: contaIds && contaIds.length ? contaIds : null,
    forma: forma || 'dinheiro', observacao: observacao || null, operador_nome: operador,
  });

  if (!r.ok) {
    if (r.status && r.status < 500 && r.corpo) {
      const c = r.corpo;
      return { ok: false, recusa: c.recusa || { estado: c.estado || r.motivo, motivo: c.erro || r.erro } };
    }
    throw new Error(r.erro || `Recebimento não confirmado (${r.motivo})`);
  }

  const d = r.dados;
  const itens = (d.itens || []).map(i => ({
    contaId: i.conta_id, doc: i.doc ?? null, valor: _centavos(i.valor), quitou: !!i.quitou,
    restanteConta: i.restante_conta ?? null,
  }));
  const total = _centavos(d.total ?? itens.reduce((s, i) => s + i.valor, 0));
  const abertoAntes = _centavos(d.aberto_antes);
  return {
    loteId, forma, operador, emitidoEm: new Date().toISOString(),
    ok: true, jaRegistrado: d.estado === 'ja_registrado',
    itens, total, sobra: _centavos(d.sobra), abertoAntes, abertoDepois: _centavos(abertoAntes - total),
  };
}

async function getCreditosDoCliente(clienteRemoteId) {
  let lista;
  try {
    lista = (await _lerDados('creditos', { cliente_id: clienteRemoteId })).creditos || [];
  } catch (e) {
    // Erro é "não sei", não "não tem": devolver [] faria quem chama apagar os
    // créditos que o terminal já tinha.
    console.warn('[Creditos]', e.message);
    return null;
  }
  return lista.map(c => ({
    id: c.id, cliente_id: c.cliente_id, valor_original: c.valor_original,
    saldo_atual: c.saldo_disponivel, status: STATUS_CREDITO_REMOTO_PARA_LOCAL[c.status] || 'aberto',
    empresa_id: c.empresa_id, origem: c.origem, observacao: c.observacao || c.descricao,
    created_date: c.created_at, updated_date: c.updated_at,
  }));
}

async function sincronizarCreditosCliente() {
  let lista;
  try {
    lista = (await _lerDados('creditos')).creditos || [];
  } catch (e) { console.warn('[CreditosCliente]', e.message); return []; }
  return lista.map(c => ({
    id: c.id, empresa_id: c.empresa_id, cliente_id: c.cliente_id, cliente_nome: null, cliente_telefone: null,
    valor_original: c.valor_original, saldo_atual: c.saldo_disponivel,
    status: STATUS_CREDITO_REMOTO_PARA_LOCAL[c.status] || 'aberto',
    origem: c.origem, observacao: c.observacao, created_date: c.created_at, updated_date: c.updated_at,
  }));
}

// Crédito de devolução. A empresa é a do terminal; `chave` se repete numa
// nova tentativa do mesmo crédito.
async function criarCreditoCliente(payload) {
  const terminal = require('./terminal');
  const r = await terminal.chamarProtegida('/api/pdv/carteira', {
    acao: 'criar_credito',
    idempotency_key: payload.chave || `credito:${uuidv4()}`,
    cliente_id: payload.cliente_id,
    valor: payload.valor_original,
    observacao: payload.observacao || null,
    operador_nome: payload.operador_nome || null,
  });
  if (!r.ok) throw new Error(r.erro || `Crédito recusado (${r.motivo})`);
  return { id: r.dados.credito_id };
}

// Crédito da loja abatendo uma conta. O valor aplicado é decidido pelo
// SERVIDOR com os saldos lidos com trava; os números da tela não decidem.
async function usarCreditoEmConta(contaId, contaValor, creditoId, creditoSaldoAtual, _formaPagamento, observacao) {
  const usuario = store.get('auth.usuario') || {};
  const terminal = require('./terminal');
  const r = await terminal.chamarProtegida('/api/pdv/carteira', {
    acao: 'usar_credito',
    // Mesma conta, mesmo crédito, mesmos saldos na tela = mesma intenção:
    // um segundo clique (ou a resposta perdida) não aplica o crédito duas vezes.
    idempotency_key: terminal.chaveDe('usar_credito', `${contaId}|${creditoId}|${contaValor}|${creditoSaldoAtual}`),
    conta_id: contaId, credito_id: creditoId,
    observacao: observacao || null, operador_nome: usuario.nome || null,
  });
  if (!r.ok) throw new Error(r.corpo?.estado ? `Crédito não aplicado (${r.corpo.estado})` : (r.erro || r.motivo));
  const d = r.dados;
  return d.quitou
    ? { quitou: true, saldoCreditoRestante: Number(d.saldo_credito_restante || 0) }
    : { quitou: false, saldoCreditoRestante: Number(d.saldo_credito_restante || 0), valorRestante: Number(d.valor_restante_conta || 0) };
}

// ─── Faltas ───────────────────────────────────────────────────────────

// Falta/encomenda registrada no balcão. O `falta.id` local nasce no SQLite
// antes de qualquer envio e é a chave de idempotência: sobrevive a queda,
// timeout e reinício sem duplicar a linha no servidor.
async function registrarFalta(falta) {
  if (!falta?.id) throw new Error('Falta sem id local — não dá para enviar com segurança');
  const terminal = require('./terminal');
  const r = await terminal.chamarProtegida('/api/pdv/faltas', {
    idempotency_key: falta.id,
    produto_id: _comoUuid(falta.produto_remote_id),
    produto_nome: falta.produto_nome,
    produto_sku: falta.produto_sku || null,
    cliente_nome: falta.cliente_nome || null,
    cliente_telefone: falta.cliente_telefone || null,
    quantidade_solicitada: falta.quantidade_solicitada || 1,
    observacao: falta.observacao || null,
    status: falta.status || 'pendente',
    origem: falta.origem || 'pdv',
    usuario_nome: falta.usuario_nome || (store.get('auth.usuario') || {}).nome || null,
    tipo: falta.tipo === 'encomenda' ? 'encomenda' : 'falta',
    prazo_desejado: falta.prazo_desejado || null,
    preco_negociado: falta.preco_negociado != null ? Number(falta.preco_negociado) : null,
    terminal_id: store.get('config.terminal_id') || null,
    versao_pdv: app_getVersion(),
  });
  if (!r.ok) throw new Error(`Rota autenticada de faltas recusou (${r.motivo}): ${r.erro}`);
  console.log(`[FALTA] Registrada pela rota autenticada${r.dados.repetido || r.dados.ja_existia ? ' (ja existia)' : ''}`);
  return { id: r.dados.falta_id };
}

async function atualizarFalta(remoteId, dados) {
  const terminal = require('./terminal');
  const r = await terminal.chamarProtegida('/api/pdv/faltas', {
    idempotency_key: terminal.chaveDe('falta_upd', `${remoteId}|${JSON.stringify(dados)}`),
    falta_id: remoteId,
    ...dados,
  }, { metodo: 'PATCH' });
  if (!r.ok) throw new Error(`Rota autenticada de faltas recusou (${r.motivo}): ${r.erro}`);
  return { ok: true };
}

async function listarFaltasRemoto() {
  let faltas;
  try {
    faltas = (await _lerDados('faltas')).faltas || [];
  } catch (e) { console.warn('[Faltas]', e.message); return []; }
  return faltas.map(f => ({ ...f, created_date: f.created_at }));
}

// ─── Orçamentos ─────────────────────────────────────────────────────
// Schema real confirmado em pdv-vargas-web/src/components/pdv/PDVClient.tsx
// (salvarOrcamento): orcamentos tem só empresa_id, cliente_id, cliente_nome,
// operador_nome, status, subtotal, desconto, total, observacao, validade —
// sem forma_pagamento/terminal_id/origem (campos do Base44 que não existem
// aqui). numero é atribuído pelo Supabase, não é enviado no insert.

function _validadeIso(validadeDias) {
  if (!validadeDias) return null;
  const d = new Date(Date.now() + validadeDias * 86400000);
  return d.toISOString().slice(0, 10);
}

// ORCAMENTO COMO COMANDO UNICO — a rota nova.
//
// Devolve um resultado RICO de proposito, porque quem chama precisa distinguir
// coisas que o caminho antigo tratava igual:
//
//   ok        gravou; `revisao` e a nova confirmada, para guardar localmente
//   conflito  409 — NAO repetir. O cliente partiu de um estado velho e
//             precisa recarregar. Repetir automaticamente aqui seria laco
//             infinito, e cair no legado seria sobrescrever a edicao de outro.
//   legado    este terminal ainda nao foi migrado
//   erro      transitorio; a fila tenta de novo com a MESMA chave
//
// A chave (`<id>:r<revisao_base>`) e montada no SERVIDOR a partir do corpo, e
// nao aqui — o cliente nao escolhe a identidade da propria tentativa.
async function salvarOrcamentoAutenticado(cmd) {
  const terminal = require('./terminal');
  const orc = cmd.orc || {};
  const r = await terminal.chamarProtegida('/api/pdv/orcamentos', {
    // Identidade EFETIVA: `remote_id ?? id_local`. Decidida pelo orquestrador,
    // nao aqui — o transporte nao escolhe identidade.
    orcamento_id: cmd.orcamento_id,
    revisao_base: cmd.revisao_base,
    idempotency_key: cmd.idempotency_key,
    acao: cmd.acao,
    cabecalho: {
      cliente_nome: orc.cliente_nome || null,
      operador_nome: orc.vendedor_nome || null,
      // Mesmo mapeamento de sync.js: 'pendente' local e 'aberto' remoto.
      status: cmd.acao === 'cancelar' ? 'cancelado'
            : (orc.status === 'pendente' ? 'aberto' : orc.status),
      subtotal: orc.subtotal, desconto: orc.desconto, total: orc.total,
      observacao: orc.observacao || null,
      validade: _validadeIso(orc.validade_dias),
    },
    itens: (cmd.itens || []).map(i => ({
      produto_remote_id: i.produto_remote_id, produto_id: i.produto_id,
      produto_nome: i.produto_nome, produto_sku: i.produto_sku || null,
      quantidade: i.quantidade, preco_unitario: i.preco_unitario,
      desconto: i.desconto || 0, total: i.total != null ? i.total : i.subtotal,
    })),
    versao_pdv: app_getVersion(),
  });

  if (r.ok) return { tipo: 'ok', dados: r.dados };
  if (r.motivo === 'sem_identidade' || r.motivo === 'rota_desligada') {
    return { tipo: 'legado', motivo: r.motivo };
  }
  if (r.motivo === 'conflito_versao' || String(r.erro || '').includes('conflito')) {
    return { tipo: 'conflito', erro: r.erro };
  }
  return { tipo: 'erro', erro: r.erro, motivo: r.motivo };
}

// FASE 0.6C.5 — snapshot de um orcamento que este terminal NAO mantem.
//
// Uma leitura, um estado logico: cabecalho, itens e revisao saem da mesma
// instrucao SQL na RPC. `getOrcamentoCloud` (abaixo) faz duas consultas
// separadas e continua existindo so como fallback para terminal sem a flag.
//
// A `revisao` devolvida aqui e o que vira `revisao_base` na gravacao seguinte.
// A RPC fala a lingua do servidor (`orcamento_id`, `validade` como data). A
// tela fala a do SQLite (`id`, `validade_dias`). A traducao mora aqui, num
// lugar so — e `revisao` vem junto, porque e ela que vira `revisao_base` na
// gravacao seguinte.
function _snapshotParaTela(s) {
  const criado = s.created_at ? new Date(s.created_at) : null;
  const validade = s.validade ? new Date(s.validade) : null;
  const dias = criado && validade
    ? Math.max(1, Math.round((validade - criado) / 86400000))
    : 7;
  return {
    id: s.orcamento_id,
    remote_id: s.orcamento_id,
    numero: s.numero,
    status: s.status,
    revisao: s.revisao,
    empresa_id: s.empresa_id,
    terminal_id: s.terminal_id,
    cliente_id: s.cliente_id || null,
    cliente_nome: s.cliente_nome || null,
    cliente_telefone: null,
    vendedor_nome: s.operador_nome || null,
    forma_pagamento: null,
    validade_dias: dias,
    subtotal: Number(s.subtotal || 0),
    desconto: Number(s.desconto || 0),
    total: Number(s.total || 0),
    observacao: s.observacao || null,
    created_at: s.created_at,
    itens: (s.itens || []).map((i) => ({
      produto_id: i.produto_id, produto_nome: i.produto_nome, produto_sku: i.produto_sku,
      quantidade: Number(i.quantidade || 0), preco_unitario: Number(i.preco_unitario || 0),
      desconto: Number(i.desconto || 0), total: Number(i.total || 0),
    })),
  };
}

async function lerOrcamentoAutenticado(orcamentoId) {
  const terminal = require('./terminal');
  const r = await terminal.chamarProtegida(
    `/api/pdv/orcamentos/${encodeURIComponent(orcamentoId)}`, null, { metodo: 'GET' });

  if (r.ok) return { tipo: 'ok', dados: _snapshotParaTela(r.dados) };
  if (r.motivo === 'sem_identidade' || r.motivo === 'rota_desligada') {
    return { tipo: 'legado', motivo: r.motivo };
  }
  // Offline e um desfecho proprio: a tela precisa dizer "sem conexao", nunca
  // "nao encontrado".
  if (r.motivo === 'rede' || r.motivo === 'url_redireciona') {
    return { tipo: 'offline', erro: r.erro };
  }
  if (r.status === 404 || r.corpo?.estado === 'nao_encontrado') {
    return { tipo: 'nao_encontrado' };
  }
  return { tipo: 'erro', motivo: r.motivo, erro: r.erro };
}

// FASE 0.6C.6A — a conversao pela rota autenticada.
//
// Substitui `atualizarStatusOrcamento(remote_id, 'convertido')`, que era
// escrita pelo `anon`, fora do orcamentoComando, sem telemetria e com o erro
// engolido. Aqui todo desfecho tem nome, e o conflito devolve QUEM ganhou.
async function converterOrcamentoAutenticado({ orcamento_id, venda_id, revisao_base }) {
  const terminal = require('./terminal');
  const r = await terminal.chamarProtegida('/api/pdv/orcamentos/converter', {
    orcamento_id, venda_id, revisao_base,
    versao_pdv: app_getVersion(),
  });

  if (r.ok) {
    const estado = r.dados?.estado;
    // 'convertido' e 'ja_convertido' sao os dois sucessos. O segundo e o retry
    // da MESMA venda, e precisa ser sucesso — senao a fila insistiria para
    // sempre numa operacao que ja aconteceu.
    return { tipo: 'ok', estado, dados: r.dados };
  }
  if (r.motivo === 'sem_identidade' || r.motivo === 'rota_desligada') {
    return { tipo: 'legado', motivo: r.motivo };
  }
  const estado = r.corpo?.estado;
  if (estado === 'conflito_conversao') {
    return { tipo: 'conflito_conversao', dados: r.corpo };
  }
  if (estado === 'conflito_versao' || estado === 'recusado_cancelado' || estado === 'nao_encontrado') {
    return { tipo: 'recusado', estado, dados: r.corpo };
  }
  return { tipo: 'erro', motivo: r.motivo, erro: r.erro };
}

function _mapOrcamentoRemoto(o) {
  return {
    id: o.id,
    remote_id: o.id,
    numero: o.numero,
    status: o.status || 'aberto',
    cliente_id: o.cliente_id || null,
    cliente_nome: o.cliente_nome || null,
    cliente_telefone: null,
    vendedor_nome: o.operador_nome || null,
    forma_pagamento: null,
    validade_dias: null,
    subtotal: o.subtotal || 0,
    desconto: o.desconto || 0,
    total: o.total || 0,
    observacao: o.observacao || null,
    created_at: o.created_at,
  };
}

async function sincronizarOrcamentos() {
  let lista;
  try {
    lista = (await _lerDados('orcamentos_abertos')).orcamentos || [];
  } catch (e) { console.warn('[Orcamentos]', e.message); return []; }
  return lista.map(_mapOrcamentoRemoto);
}

// FASE 0.6C.4 — quais dos documentos QUE ESTE TERMINAL CONHECE o servidor ja
// cancelou.
//
// Perguntar so pelas identidades locais, em vez de baixar todo cancelado que
// existe, tem tres consequencias boas: o custo fica limitado pela tabela local
// e nao cresce com o historico; nao volta tombstone que teria de ser
// descartado (cancelamento NAO cria documento); e a descida A, validada na
// 0.6C.3, nao e tocada.
//
// O filtro de UUID nao e decorativo: este terminal tem um resquicio Base44
// com `remote_id = '6a481d1dc98da82e12921a85'`, e mandar isso para uma coluna
// uuid derruba a consulta INTEIRA com 22P02 — medido. Um id de outra era nao
// pode cegar a sincronizacao dos demais.
const _UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Quais destes orçamentos o servidor diz que estão cancelados. Ids que não
// são UUID (orçamento que nunca subiu) ficam de fora. Lotes de 100.
async function orcamentosCanceladosNoServidor(identidades) {
  const uuids = [...new Set((identidades || []).filter((x) => _UUID.test(String(x))))];
  const achados = [];
  for (let i = 0; i < uuids.length; i += 100) {
    const d = await _lerDados('orcamentos_cancelados', { ids: uuids.slice(i, i + 100).join(',') });
    achados.push(...(d.orcamentos || []));
  }
  return achados;
}

async function listarOrcamentosCloud(filtros = {}) {
  let lista;
  try {
    lista = (await _lerDados('orcamentos', filtros?.status ? { status: filtros.status } : {})).orcamentos || [];
  } catch (e) { console.warn('[Orcamentos]', e.message); return []; }
  return lista.map(o => ({ ..._mapOrcamentoRemoto(o), _origem: 'cloud' }));
}

async function getOrcamentoCloud(remoteId) {
  let o;
  try {
    o = (await _lerDados('orcamento', { id: remoteId })).orcamento;
  } catch (e) { console.warn('[Orcamentos]', e.message); return null; }
  if (!o) return null;
  return {
    ..._mapOrcamentoRemoto(o),
    itens: (o.itens || []).map(i => ({
      produto_nome: i.produto_nome || '',
      quantidade: i.quantidade || 1,
      preco_unitario: i.preco_unitario || 0,
      desconto: i.desconto || 0,
      total: i.total || 0,
    })),
  };
}

// ─── Config (desconto / termômetro) ────────────────────────────────────

async function sincronizarConfigDesconto() {
  try {
    return (await _lerDados('config_desconto')).config_desconto || [];
  } catch (e) { console.warn('[ConfigDesconto]', e.message); return []; }
}

// Formato da etiqueta da balanca da loja. `undefined` = nao deu para
// perguntar (rede, servidor antigo): quem chama mantem o que tem guardado.
async function sincronizarConfigBalanca() {
  try {
    const d = await _lerDados('config_balanca');
    return d && typeof d === 'object' && 'balanca' in d ? d.balanca : undefined;
  } catch (e) { console.warn('[ConfigBalanca]', e.message); return undefined; }
}

// Tela do cliente (1.28): mostrar ou não destaque sem estoque / sem foto.
// undefined = não deu para ler (servidor antigo ou sem rede): mantém o que há.
// Devolve { semEstoque, semFoto }.
async function sincronizarConfigTelaCliente() {
  try {
    const d = await _lerDados('config_tela_cliente');
    if (!d || typeof d !== 'object' || !('mostrar_sem_estoque' in d)) return undefined;
    return { semEstoque: d.mostrar_sem_estoque === true, semFoto: d.mostrar_sem_foto !== false };
  } catch (e) { console.warn('[ConfigTelaCliente]', e.message); return undefined; }
}

// Plano da loja (1.29): no plano Básico o caixa troca de cara (modo simples).
// undefined = não deu para ler (sem rede, servidor antigo): mantém o que há.
async function sincronizarPlanoTerminal() {
  try {
    const d = await _lerDados('plano_terminal');
    if (!d || typeof d !== 'object' || !('modo_simples' in d)) return undefined;
    return { modoSimples: d.modo_simples === true, plano: typeof d.plano === 'string' ? d.plano : null };
  } catch (e) { console.warn('[PlanoTerminal]', e.message); return undefined; }
}

async function sincronizarConfigTermometro() {
  try {
    return (await _lerDados('saude_config')).saude_config || null;
  } catch (e) { console.warn('[ConfigTermometro]', e.message); return null; }
}

// Onde cada produto está no depósito deste operador (ou no principal da
// empresa). O servidor escolhe um endereço por produto — picking primeiro.
async function sincronizarEnderecosProdutos() {
  const usuario = store.get('auth.usuario') || {};
  const params = {};
  if (_comoUuid(usuario.deposito_id)) params.deposito_id = usuario.deposito_id;
  try {
    return (await _lerDados('enderecos', params)).enderecos || [];
  } catch (e) { console.warn('[Enderecos]', e.message); return []; }
}

// Envio de WhatsApp (orçamento, pedido, cupom) pelo servidor, que repassa à
// função de envio com a empresa DO TERMINAL.
async function chamarPdvProxy(_action, params) {
  const usuario = store.get('auth.usuario') || {};
  const terminal = require('./terminal');
  const r = await terminal.chamarProtegida('/api/pdv/whatsapp', { ...params, operador_nome: usuario.nome || null });
  if (!r.ok) throw new Error(r.erro || `Envio recusado (${r.motivo})`);
  return r.dados;
}

// ─── Impressão em rede (URL do tunnel do terminal-caixa) ──────────────

// O terminal-caixa publica a URL do túnel de impressão. Só pela rota: se ela
// recusar, a URL não é publicada e o motivo fica no log.
async function atualizarUrlImpressao(url) {
  const terminal = require('./terminal');
  const r = await terminal.chamarProtegida('/api/pdv/impressao', {
    print_server_url: url,
    // Mesma URL, mesma chave: republicar a mesma coisa não é operação nova.
    idempotency_key: terminal.chaveDe('impressao', url),
  });
  if (r.ok) {
    console.log('[IMPRESSAO] URL publicada pela rota autenticada' + (r.dados.repetido ? ' (repetida)' : ''));
    return;
  }
  if (r.motivo !== 'sem_identidade') console.warn(`[IMPRESSAO] Rota autenticada recusou (${r.motivo}): ${r.erro}`);
}

async function buscarUrlImpressao() {
  const terminal = require('./terminal');
  const r = await terminal.chamarProtegida('/api/pdv/impressao', null, { metodo: 'GET' });
  if (!r.ok) {
    if (r.motivo !== 'sem_identidade') console.warn('[IMPRESSAO] Erro ao buscar URL:', r.motivo, r.erro);
    return null;
  }
  return r.dados?.impressao?.print_server_url || null;
}

// A MENSAGEM DO RODAPE DO CUPOM VEM DA EMPRESA, NAO DA MAQUINA.
//
// O cupom termico e montado por quem IMPRIME, lendo o store dele: um terminal
// que manda o job para o CAIXA nao usa a propria configuracao. Com seis
// terminais, a mesma frase teria que ser digitada em cada um — e divergiria
// na primeira troca de telefone. O comprovante em PDF ja lia de
// `empresa_config_impressao` desde que a tela de Configuracoes existe.
//
// Lida do servidor, a frase e uma so, e deixa de importar quem renderiza.
//
// POR QUE PELA ROTA, E NAO DIRETO DO BANCO: `empresa_config_impressao` nao
// esta aberta ao `anon` — conferido em producao. Ler direto exigiria devolver
// um privilegio que foi retirado de proposito.
//
// O QUE ACONTECE QUANDO FALHA: devolve `undefined`, e quem chama nao mexe no
// que esta guardado. Terminal sem identidade, servidor fora do ar ou versao
// antiga da rota continuam imprimindo o rodape de sempre. Aqui, ao contrario
// de venda, cair no comportamento anterior nao cria inconsistencia nenhuma:
// nao ha escrita, nao ha dinheiro e nao ha duplicata possivel.
async function buscarMensagemCupomDaEmpresa() {
  const terminal = require('./terminal');
  const r = await terminal.chamarProtegida('/api/pdv/impressao', null, { metodo: 'GET' });
  if (!r.ok) {
    if (r.motivo !== 'sem_identidade') {
      console.warn('[CUPOM] Nao foi possivel ler a mensagem da empresa:', r.motivo, r.erro);
    }
    return undefined;
  }
  // Rota publicada antes desta mudanca responde sem o campo `cupom`. Isso nao
  // e "a empresa apagou o rodape" — e "o servidor nao sabe opinar". Sao
  // coisas diferentes, e so a segunda deixa o valor local como esta.
  if (!r.dados || typeof r.dados.cupom !== 'object' || r.dados.cupom === null) return undefined;
  const msg = r.dados.cupom.mensagem_rodape;
  if (msg === null) return null;            // empresa sem linha: nada a dizer
  if (typeof msg !== 'string') return undefined;
  return msg.slice(0, 300);
}

// ─── Politica comercial (saude da venda) ──────────────────────────────

// A POLITICA REAL, QUE O TERMINAL NUNCA VIU.
//
// A tela de venda do PDV mostra "desconto max. 12%" — numero que ninguem
// configurou, vindo de um default de codigo, porque `config_desconto` esta
// VAZIA em producao. A politica de verdade vive em `saude_faixas`, que o
// `anon` nao pode ler (conferido: has_table_privilege falso).
//
// Por isso vem pela rota autenticada. Falha devolve `undefined` e quem chama
// mantem o que tinha: politica velha e melhor que politica nenhuma, e nada
// aqui bloqueia venda.
async function buscarPoliticaSaude() {
  const terminal = require('./terminal');
  const r = await terminal.chamarProtegida('/api/pdv/saude', null, { metodo: 'GET' });
  if (!r.ok) {
    if (r.motivo !== 'sem_identidade') {
      console.warn(`[SAUDE] Nao foi possivel ler a politica: ${r.motivo} ${r.erro}`);
    }
    return undefined;
  }
  if (!r.dados || typeof r.dados !== 'object') return undefined;
  return {
    config: r.dados.config ?? null,
    faixas: Array.isArray(r.dados.faixas) ? r.dados.faixas : [],
  };
}

// ─── Compre Junto ─────────────────────────────────────────────────────

// O QUE OS CLIENTES COSTUMAM LEVAR JUNTO.
//
// O terminal ja sugeria, mas so pelas vendas DELE, no SQLite local: sem o
// historico da loja inteira e sem os ajustes de "fixar" e "ocultar" que o
// gestor faz no cadastro. Esta rota traz a mesma conta que o PDV web usa.
//
// SO IDS VOLTAM, de proposito. Nome, preco, promocao e estoque saem do
// catalogo local, com a mesma regra do resto do carrinho. Viessem daqui, a
// mesma tela teria duas fontes de preco.
//
// SEM FLAG DE ROLLOUT: a rota nao substitui caminho nenhum e a resposta e
// conselho, nunca estado. O pior que uma sugestao errada faz e nao ser
// clicada.
//
// PRAZO CURTO E FALHA MUDA: sugestao nao pode segurar o caixa. Estourou,
// recusou ou caiu a rede, devolve `null` e a tela cai no painel local em vez
// de ficar sem sugestao. Nada disso vira erro na tela do vendedor.
const COMPRE_JUNTO_TIMEOUT_MS = 2000;

async function buscarCompreJunto(remoteIds, limite = 6) {
  const ids = [...new Set((remoteIds || []).filter(Boolean))];
  // `null` e [] NAO sao a mesma resposta: null é "nao deu para perguntar" e
  // faz a tela cair no painel local; [] é "nao ha o que sugerir", e aí o
  // painel sai da tela mesmo. Trocar um pelo outro esconderia queda de rede
  // atras de "sem sugestoes".
  if (ids.length === 0) return null;
  // A rota recusa o pedido INTEIRO com 400 se um id nao for UUID — um id
  // herdado do Base44 (24 hex) e bug do terminal, e ela nao engole isso em
  // silencio. Aqui o filtro e para nao transformar um produto criado
  // offline, ainda sem remote_id resolvido, em consulta recusada.
  const uuids = ids.filter(id => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id));
  if (uuids.length === 0) return null;

  const terminal = require('./terminal');
  const qs = new URLSearchParams({ ids: uuids.slice(0, 50).join(','), limite: String(limite) });

  let encerrou = false;
  const prazo = new Promise(resolve => setTimeout(() => { encerrou = true; resolve(null); }, COMPRE_JUNTO_TIMEOUT_MS));
  const pedido = terminal.chamarProtegida(`/api/pdv/compre-junto?${qs}`, null, { metodo: 'GET' })
    .catch(err => ({ ok: false, motivo: 'rede', erro: err.message }));

  const r = await Promise.race([pedido, prazo]);
  if (encerrou || !r) return null;
  if (!r.ok) {
    // `sem_identidade` e o estado normal de um terminal ainda nao ativado.
    // Nao e novidade e nao merece linha de log a cada carrinho.
    if (r.motivo !== 'sem_identidade') {
      console.warn(`[COMPRE-JUNTO] ${r.motivo}: ${r.erro}`);
    }
    return null;
  }
  return Array.isArray(r.dados?.sugestoes) ? r.dados.sugestoes : [];
}

// ─── Incentivos ao vendedor (1.22) ────────────────────────────────────
// A ⭐ do PDV: o que rende ao vendedor hoje e o placar do mês. Leitura de
// conselho — sem resposta (offline, servidor sem o motor), o PDV segue sem
// estrela e sem travar nada.
const INCENTIVOS_TIMEOUT_MS = 8000;

async function buscarIncentivos() {
  const terminal = require('./terminal');
  let encerrou = false;
  const prazo = new Promise(resolve => setTimeout(() => { encerrou = true; resolve(null); }, INCENTIVOS_TIMEOUT_MS));
  const pedido = terminal.chamarProtegida('/api/pdv/incentivos', null, { metodo: 'GET' })
    .catch(err => ({ ok: false, motivo: 'rede', erro: err.message }));
  const r = await Promise.race([pedido, prazo]);
  if (encerrou || !r) return null;
  if (!r.ok) {
    if (r.motivo !== 'sem_identidade') console.warn(`[INCENTIVOS] ${r.motivo}: ${r.erro}`);
    return null;
  }
  return {
    incentivos: Array.isArray(r.dados?.incentivos) ? r.dados.incentivos : [],
    placar: Array.isArray(r.dados?.placar) ? r.dados.placar : [],
  };
}

// ─── Histórico do produto na devolução (1.25) ─────────────────────────
// O cliente volta sem a notinha: ao bater o -1 o PDV mostra as últimas vendas
// do produto na loja inteira (todos os caixas). Conselho, nunca trava: sem
// resposta, `null` e a devolução segue como sempre.
const HISTORICO_TIMEOUT_MS = 5000;

async function buscarHistoricoProduto(remoteId, limite = 6) {
  if (!remoteId || !UUID_RE.test(String(remoteId))) return null;
  const terminal = require('./terminal');
  const qs = new URLSearchParams({ produto_id: String(remoteId), limite: String(limite) });
  let encerrou = false;
  const prazo = new Promise(resolve => setTimeout(() => { encerrou = true; resolve(null); }, HISTORICO_TIMEOUT_MS));
  const pedido = terminal.chamarProtegida(`/api/pdv/historico-produto?${qs}`, null, { metodo: 'GET' })
    .catch(err => ({ ok: false, motivo: 'rede', erro: err.message }));
  const r = await Promise.race([pedido, prazo]);
  if (encerrou || !r) return null;
  if (!r.ok) {
    if (r.motivo !== 'sem_identidade') console.warn(`[HISTORICO] ${r.motivo}: ${r.erro}`);
    return null;
  }
  return Array.isArray(r.dados?.historico) ? r.dados.historico : [];
}

// ─── Autenticação PDV ─────────────────────────────────────────────────

// Login do operador. Desde a 1.26 quem pergunta ao banco é o SERVIDOR, e só
// para um terminal ativado: a função de login deixou de ser aberta a qualquer
// um com a chave anônima. A senha sai daqui só como hash.
//
// Sem rede (ou servidor fora), vale o login salvo deste computador, como
// sempre valeu. Senha errada NÃO cai no login salvo: é recusa de verdade.
async function autenticarPDV(login, senha) {
  const senhaHash = crypto.createHash('sha256').update(senha).digest('hex');
  const terminal = require('./terminal');
  const r = await terminal.chamarProtegida('/api/pdv/operador/login', { login, senha_hash: senhaHash });

  if (!r.ok) {
    if (r.motivo === 'credencial_invalida') return { erro: 'Operador ou senha inválidos' };
    const cache = store.get(`auth.cache.${login}`);
    if (cache) {
      if (cache.senhaHash !== senhaHash) return { erro: 'Senha incorreta (modo offline)' };
      store.set('auth.token', cache.token);
      store.set('auth.usuario', cache.usuario);
      store.set('auth.empresa_id', cache.usuario.empresa_id);
      store.set('auth.empresa_fiscal_id', cache.usuario.empresa_fiscal_id);
      store.set('auth.empresa_estoque_id', cache.usuario.empresa_estoque_id);
      store.set('auth.deposito_id', cache.usuario.deposito_id);
      return { token: cache.token, usuario: cache.usuario, offline: true };
    }
    if (r.motivo === 'sem_identidade') {
      return { erro: 'Este computador ainda não foi ativado. Ative o terminal para entrar.', precisaAtivar: true };
    }
    if (r.motivo === 'rede') return { erro: 'Sem conexão e sem login salvo. Conecte à internet para o primeiro acesso.' };
    return { erro: `Não foi possível entrar: ${r.erro || r.motivo}` };
  }

  const u = r.dados.operador || {};
  const usuario = {
    id: u.id,
    // O login não volta do servidor — usa o que o operador digitou.
    nome: u.nome || login,
    login,
    cargo: u.cargo || 'Operador',
    empresa_id: u.empresa_id,
    empresa_nome: u.empresa_nome || 'VargasNexus PDV',
    empresa_fiscal_id: u.empresa_fiscal_id || u.empresa_id,
    empresa_fiscal_nome: u.empresa_fiscal_nome || u.empresa_nome,
    empresa_estoque_id: u.empresa_estoque_id || u.empresa_id,
    empresa_estoque_nome: u.empresa_estoque_nome || u.empresa_nome,
    deposito_id: u.deposito_id || null,
    deposito_nome: u.deposito_nome || null,
    unificar_estoque: u.unificar_estoque || false,
    permissoes: u.permissoes || {},
  };

  store.set('auth.token', u.id);
  store.set('auth.usuario', usuario);
  store.set('auth.empresa_id', usuario.empresa_id);
  store.set('auth.empresa_fiscal_id', usuario.empresa_fiscal_id);
  store.set('auth.empresa_estoque_id', usuario.empresa_estoque_id);
  store.set('auth.deposito_id', usuario.deposito_id);
  store.set(`auth.cache.${login}`, { senhaHash, usuario, token: u.id });

  return { token: u.id, usuario };
}

module.exports = {
  ping,
  sincronizarProdutos,
  contarProdutosRemoto,
  atualizarProduto,
  criarProdutoRemoto,
  sincronizarEstoque,
  registrarVenda,
  editarVenda,
  cancelarVenda,
  enviarMovimentacaoEstoque,
  ajustarEstoqueRemoto: _ajustarEstoqueCAS, // usado pela fila de reparo de estoque (sync.js)
  listarVendasCloud,
  sincronizarVendedores,
  registrarCliente,
  atualizarClienteEndereco,
  sincronizarClientes,
  sincronizarClientesMesclados,
  sincronizarContasReceber,
  receberCarteira,
  _repartirRecebimento,
  getCreditosDoCliente,
  sincronizarCreditosCliente,
  criarCreditoCliente,
  usarCreditoEmConta,
  registrarFalta,
  atualizarFalta,
  listarFaltasRemoto,
  sincronizarConfigDesconto,
  sincronizarConfigTermometro,
  sincronizarConfigBalanca,
  sincronizarConfigTelaCliente,
  sincronizarPlanoTerminal,
  sincronizarEnderecosProdutos,
  atualizarUrlImpressao,
  buscarUrlImpressao,
  buscarMensagemCupomDaEmpresa,
  buscarCompreJunto,
  buscarIncentivos,
  buscarHistoricoProduto,
  buscarPoliticaSaude,
  autenticarPDV,

  // Fora do escopo desta fase — stubs
  registrarEntrega: _naoDisponivel('Entregas'),
  listarEntregasRemoto: _naoDisponivel('Entregas'),
  atualizarEntrega: _naoDisponivel('Entregas'),
  listarAnunciosRemoto: _naoDisponivel('Marketplace'),
  upsertAnuncio: _naoDisponivel('Marketplace'),
  sincronizarAnunciosBase44: _naoDisponivel('Marketplace'),
  enviarPedidoBase44: _naoDisponivel('Marketplace'),
  criarSeparacao: _naoDisponivel('Marketplace'),
  atualizarSeparacao: _naoDisponivel('Marketplace'),
  mapearAnuncioBase44: _naoDisponivel('Marketplace'),
  getIdProdutoGenerico: _naoDisponivel('Marketplace'),
  salvarOrcamentoAutenticado,
  sincronizarOrcamentos,
  orcamentosCanceladosNoServidor,
  lerOrcamentoAutenticado,
  converterOrcamentoAutenticado,
  listarOrcamentosCloud,
  getOrcamentoCloud,
  chamarPdvProxy,
  repararClienteNasVendas: _naoDisponivel('Manutenção'),
};
