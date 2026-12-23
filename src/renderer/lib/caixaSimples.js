/**
 * caixaSimples.js — as regras do caixa simples (plano Básico, 1.29).
 *
 * No plano Básico (mercearia, mini mercado) o PDV troca de cara: tema claro,
 * quatro abas em cima (Vender, Fiado, Caixa do dia, Produtos) e uma tela de
 * venda com botões de produto e quatro formas de pagamento nas teclas F1–F4.
 * Quem decide é o servidor (`plano_terminal` → `config.modo_simples`); a
 * venda continua passando pela mesma lógica do caixa completo — aqui ficam só
 * as contas e escolhas da tela, sem DOM, para os testes alcançarem.
 *
 * Mesmo padrão de `incentivos.js`: `<script>` no renderer e `require()` nos
 * testes.
 */
(function (raiz) {
  'use strict';

  // As quatro formas, na ordem dos botões e das teclas. `forma` é o valor que
  // vai em `vendas.forma_pagamento`; Fiado é a Carteira do caixa completo, e
  // Cartão pergunta débito ou crédito na janela.
  const FORMAS = [
    { tecla: 'F1', chave: 'dinheiro', forma: 'dinheiro', rotulo: 'Dinheiro', icone: '💵' },
    { tecla: 'F2', chave: 'pix',      forma: 'pix',      rotulo: 'PIX',      icone: '◉' },
    { tecla: 'F3', chave: 'cartao',   forma: 'debito',   rotulo: 'Cartão',   icone: '💳' },
    { tecla: 'F4', chave: 'fiado',    forma: 'carteira', rotulo: 'Fiado',    icone: '📒' },
  ];

  function formaPorTecla(tecla) {
    return FORMAS.find(f => f.tecla === tecla) || null;
  }

  function formaPorChave(chave) {
    return FORMAS.find(f => f.chave === chave) || null;
  }

  const cent = (v) => Math.round(Number(v || 0) * 100);

  /**
   * As notas que o cliente costuma dar para esse total: o valor exato e as
   * próximas somas "redondas" acima dele (5, 10, 20, 50, 100, 200), sem
   * repetir, até `max` botões. R$ 63,40 → Exato, 65, 70, 80, 100.
   */
  function notasSugeridas(total, max = 5) {
    const t = cent(total);
    if (!(t > 0)) return [];
    const sugestoes = [t / 100];
    for (const passo of [500, 1000, 2000, 5000, 10000, 20000]) {
      const acima = Math.ceil(t / passo) * passo;
      const valor = (acima === t ? acima + passo : acima) / 100;
      if (!sugestoes.includes(valor)) sugestoes.push(valor);
      if (sugestoes.length >= max) break;
    }
    return sugestoes.sort((a, b) => a - b).slice(0, max);
  }

  /** Troco em reais, em centavos certos. Negativo quando falta dinheiro. */
  function troco(total, recebido) {
    return (cent(recebido) - cent(total)) / 100;
  }

  /** Produto vendido por peso: o botão abre o campo para digitar o peso. */
  function ehPorPeso(produto) {
    if (!produto) return false;
    const un = String(produto.unidade || '').trim().toUpperCase();
    return un === 'KG' || un === 'G' || un === 'GR' || un === 'L' || Number(produto.permite_fracao) === 1 || produto.permite_fracao === true;
  }

  /**
   * Liga ou desliga um produto nos botões fixos do dono. A ordem é a da
   * escolha; passar de `max` não acrescenta (a grade tem lugar contado).
   */
  function alternarBotao(lista, id, max = 24) {
    const atual = Array.isArray(lista) ? lista.filter(x => typeof x === 'string') : [];
    if (!id) return atual;
    if (atual.includes(id)) return atual.filter(x => x !== id);
    if (atual.length >= max) return atual;
    return atual.concat(id);
  }

  /**
   * As abas de cima, na ordem, para quem está logado. A permissão é a mesma
   * que mostra o item no menu do caixa completo: esconder é cortesia, o
   * servidor ainda confere cada operação.
   */
  function abas(pode) {
    const p = typeof pode === 'function' ? pode : () => true;
    const lista = [{ pagina: 'pdv', rotulo: 'Vender', icone: '🛒' }];
    if (p('receber_contas_clientes')) lista.push({ pagina: 'carteira', rotulo: 'Fiado', icone: '📒' });
    if (p('abrir_caixa') || p('fechar_caixa')) lista.push({ pagina: 'caixa', rotulo: 'Caixa do dia', icone: '💵' });
    lista.push({ pagina: 'produtos', rotulo: 'Produtos', icone: '📦' });
    return lista;
  }

  // As páginas que o modo simples mostra; a engrenagem leva à Config.
  const PAGINAS = ['pdv', 'carteira', 'caixa', 'produtos', 'config'];

  const api = { FORMAS, PAGINAS, formaPorTecla, formaPorChave, notasSugeridas, troco, ehPorPeso, alternarBotao, abas };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else raiz.CaixaSimples = api;
})(typeof window !== 'undefined' ? window : globalThis);
