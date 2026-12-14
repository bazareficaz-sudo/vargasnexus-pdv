/**
 * incentivos.js — ⭐ incentivo ao vendedor no PDV (1.22).
 *
 * A lista vem do sistema (/api/pdv/incentivos): um incentivo por produto, o
 * que vale hoje — o rápido da ficha do produto ou a regra de um plano ativo.
 * O PDV mostra a ⭐ com o valor na busca e no carrinho, a aba "Incentivos" e
 * o "+R$ X ao vendedor" debaixo do total. É assim que o vendedor fica
 * sabendo, sem ninguém precisar anunciar produto por produto.
 *
 * O valor que vale de verdade é o que o banco grava quando a venda sobe
 * (gatilho em venda_itens). Aqui é só a previsão.
 *
 * Mesmo padrão de `execucaoUnica.js`: `<script>` no renderer e `require()`
 * nos testes.
 */
(function (raiz) {
  'use strict';

  const arred = (v) => Math.round(v * 100) / 100;
  const brl = (v) => 'R$ ' + Number(v || 0).toFixed(2).replace('.', ',').replace(/\B(?=(\d{3})+(?!\d))/g, '.');

  function normalizar(r) {
    const n = (v) => (v == null || v === '' ? null : Number(v));
    return {
      produto_id: String(r.produto_id),
      sku: r.sku || null,
      nome: String(r.nome || ''),
      preco_venda: n(r.preco_venda),
      foto_url: r.foto_url || null,
      estoque: n(r.estoque),
      tipo: r.tipo === 'percentual' ? 'percentual' : 'fixo_unidade',
      valor: Number(r.valor) || 0,
      ganho_unidade: Number(r.ganho_unidade) || 0,
      valido_ate: r.valido_ate || null,
      plano_nome: r.plano_nome || null,
      so_vendedores: Array.isArray(r.so_vendedores) && r.so_vendedores.length ? r.so_vendedores : null,
    };
  }

  /** Mapa produto (id do servidor) → incentivo. */
  function mapaDe(lista) {
    const m = new Map();
    for (const r of lista || []) { const i = normalizar(r); m.set(i.produto_id, i); }
    return m;
  }

  /** "+R$ 2,00" (fixo) ou "+5% ≈ R$ 9,95" (percentual, sobre o preço de tabela). */
  function rotulo(inc) {
    if (inc.tipo === 'fixo_unidade') return '+' + brl(inc.valor);
    const pct = String(Math.round(inc.valor * 100) / 100).replace('.', ',');
    return inc.ganho_unidade > 0 ? `+${pct}% ≈ ${brl(inc.ganho_unidade)}` : `+${pct}%`;
  }

  function valeParaVendedor(inc, vendedorId) {
    if (!inc.so_vendedores || !vendedorId) return true;
    return inc.so_vendedores.includes(vendedorId);
  }

  /** Quanto a linha rende. Devolução (quantidade negativa) fica fora da previsão. */
  function ganhoDoItem(inc, quantidade, totalLinha) {
    if (!(quantidade > 0)) return 0;
    return inc.tipo === 'fixo_unidade'
      ? arred(inc.valor * quantidade)
      : arred(Math.max(0, totalLinha) * inc.valor / 100);
  }

  /** Itens do carrinho: { produto_remote_id, quantidade, total, devolucao }. */
  function ganhoDaVenda(itens, mapa, vendedorId) {
    let soma = 0;
    for (const i of itens || []) {
      if (i.devolucao) continue;
      const inc = mapa.get(i.produto_remote_id);
      if (!inc || !valeParaVendedor(inc, vendedorId)) continue;
      soma += ganhoDoItem(inc, Number(i.quantidade), Number(i.total));
    }
    return arred(soma);
  }

  /** Aba: com estoque primeiro, depois o que mais rende por unidade. */
  function ordenar(lista) {
    return [...lista].sort((a, b) =>
      Number((b.estoque || 0) > 0) - Number((a.estoque || 0) > 0)
      || b.ganho_unidade - a.ganho_unidade
      || a.nome.localeCompare(b.nome, 'pt-BR'));
  }

  const api = { normalizar, mapaDe, rotulo, valeParaVendedor, ganhoDoItem, ganhoDaVenda, ordenar, brl };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else raiz.Incentivos = api;
})(typeof window !== 'undefined' ? window : globalThis);
