/**
 * historicoDevolucao.js — devolução sem notinha (1.25).
 *
 * O cliente volta sem a notinha ("levei um nivelador ontem, quero trocar").
 * Ao bater o -1, o PDV pergunta ao sistema (/api/pdv/historico-produto) as
 * últimas vendas daquele produto na loja — quando, quem vendeu, para quem,
 * quantas, quanto foi pago — e as devoluções que ele já teve. Se o cliente
 * pagou com desconto, um clique devolve pelo valor pago, não pelo preço cheio
 * de hoje. Se não há venda nenhuma, o aviso aparece antes de aceitar.
 *
 * Mesmo padrão de `incentivos.js`: `<script>` no renderer e `require()` nos
 * testes.
 */
(function (raiz) {
  'use strict';

  const brl = (v) => 'R$ ' + Number(v || 0).toFixed(2).replace('.', ',').replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  const qtd = (v) => String(Math.round(Number(v || 0) * 1000) / 1000).replace('.', ',');
  const esc = (s) => String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

  const FORMA = {
    dinheiro: 'Dinheiro', pix: 'PIX', debito: 'Débito', credito: 'Crédito', fiado: 'Fiado',
    carteira: 'Carteira', devolucao: 'Crédito loja', multiplo: 'Misto', troca: 'Troca',
  };

  function normalizar(r) {
    const n = (v) => (v == null || v === '' ? null : Number(v));
    return {
      venda_id: String(r.venda_id),
      numero: n(r.numero),
      data: String(r.data),
      tipo: r.tipo === 'devolucao' ? 'devolucao' : 'venda',
      quantidade: n(r.quantidade) || 0,
      preco_unitario: n(r.preco_unitario) || 0,
      pago_unitario: n(r.pago_unitario),
      cliente_nome: r.cliente_nome || null,
      vendedor_nome: r.vendedor_nome || r.operador_nome || null,
      forma_pagamento: r.forma_pagamento || null,
    };
  }

  /** "hoje 15:34", "ontem 19:34", "há 3 dias", "02/11/2026" (horário do PC do caixa). */
  function quandoFoi(dataIso, agora) {
    const d = new Date(dataIso);
    if (Number.isNaN(d.getTime())) return '—';
    const ag = agora || new Date();
    const hhmm = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
    const meiaNoite = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
    const dias = Math.round((meiaNoite(ag) - meiaNoite(d)) / 86400000);
    if (dias <= 0) return 'hoje ' + hhmm;
    if (dias === 1) return 'ontem ' + hhmm;
    if (dias < 7) return 'há ' + dias + ' dias';
    return String(d.getDate()).padStart(2, '0') + '/' + String(d.getMonth() + 1).padStart(2, '0') + '/' + d.getFullYear();
  }

  /**
   * O miolo do modal. `linhas` null = ainda buscando; `semConexao` = não deu
   * para perguntar (a devolução segue como antes). `acao(preco)` devolve o
   * onclick do botão "Devolver por R$ X".
   */
  function html(linhas, opts) {
    const o = opts || {};
    if (o.semConexao) {
      return '<div style="padding:10px;color:var(--text3)">Sem conexão com o sistema: não deu para consultar as vendas deste produto. A devolução segue normalmente.</div>';
    }
    if (linhas == null) return '<div style="padding:10px;color:var(--text3)">Buscando as últimas vendas…</div>';
    const vendas = linhas.filter((l) => l.tipo === 'venda');
    const devs = linhas.filter((l) => l.tipo === 'devolucao');
    const partes = [];
    if (vendas.length === 0) {
      partes.push('<div style="padding:10px 12px;border-radius:8px;background:rgba(234,179,8,.14);color:var(--text1);font-size:13px">'
        + '⚠️ <b>Nenhuma venda deste produto na loja.</b> Confirme com o cliente onde e quando comprou antes de aceitar.</div>');
    } else {
      const linhasHtml = vendas.map((l) => {
        const pago = l.pago_unitario != null ? l.pago_unitario : l.preco_unitario;
        const comDesc = pago + 0.004 < l.preco_unitario;
        const difere = o.precoAtual != null && Math.abs(pago - o.precoAtual) >= 0.01;
        return '<tr>'
          + '<td><b>' + esc(quandoFoi(l.data, o.agora)) + '</b>' + (l.numero ? ' <span style="color:var(--text3);font-size:11px">#' + l.numero + '</span>' : '') + '</td>'
          + '<td>' + esc(l.vendedor_nome || '—') + '</td>'
          + '<td>' + (l.cliente_nome ? esc(l.cliente_nome) : '<span style="color:var(--text3)">sem cliente</span>') + '</td>'
          + '<td style="text-align:right">' + qtd(l.quantidade) + '</td>'
          + '<td style="text-align:right"><b>' + brl(pago) + '</b>'
          + (comDesc ? '<div style="font-size:10px;color:var(--accent)">tabela ' + brl(l.preco_unitario) + ' · desc.</div>' : '') + '</td>'
          + '<td>' + esc(FORMA[l.forma_pagamento] || l.forma_pagamento || '—') + '</td>'
          + '<td style="text-align:right">' + (difere && o.acao
            ? '<button class="btn btn-ghost btn-sm hist-usar" onclick="' + esc(o.acao(pago)) + '">Devolver por ' + brl(pago) + '</button>'
            : '') + '</td>'
          + '</tr>';
      }).join('');
      partes.push('<table class="hist-dev-tab" style="width:100%;border-collapse:collapse;font-size:13px">'
        + '<thead><tr style="font-size:10px;color:var(--text3);text-align:left"><th>QUANDO</th><th>VENDEDOR</th><th>CLIENTE</th>'
        + '<th style="text-align:right">QTD</th><th style="text-align:right">PAGO (UN.)</th><th>FORMA</th><th></th></tr></thead>'
        + '<tbody>' + linhasHtml + '</tbody></table>');
    }
    if (devs.length > 0) {
      partes.push('<div style="margin-top:10px;font-size:11px;font-weight:700;color:var(--red)">JÁ TEVE DEVOLUÇÃO</div>'
        + devs.map((l) => '<div style="font-size:12px;color:var(--red)">'
          + esc(quandoFoi(l.data, o.agora)) + ' · ' + qtd(l.quantidade) + ' un. por ' + brl(l.pago_unitario != null ? l.pago_unitario : l.preco_unitario)
          + (l.cliente_nome ? ' · ' + esc(l.cliente_nome) : '')
          + (l.vendedor_nome ? ' · atendido por ' + esc(l.vendedor_nome) : '') + '</div>').join(''));
    }
    if (o.precoAtual != null) {
      partes.push('<div style="margin-top:8px;font-size:11px;color:var(--text3)">Devolução no carrinho a ' + brl(o.precoAtual) + ' por unidade.</div>');
    }
    return partes.join('');
  }

  const api = { normalizar, quandoFoi, html, brl };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else raiz.HistoricoDevolucao = api;
})(typeof window !== 'undefined' ? window : globalThis);
