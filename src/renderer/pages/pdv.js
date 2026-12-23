// ─── PDV — Frente de Caixa ────────────────────────────────────────
const PDV = (() => {
  let cart = [];
  let selectedClient = null;
  // Crédito do cliente (vale de devolução, troca, pagamento a mais) que ele
  // pode usar como pagamento. Atualizado a cada desenho da barra do cliente.
  let creditoClienteDisponivel = 0;
  let searchTimeout = null;
  let payMethod = 'dinheiro';
  // Em quantas vezes o cartao foi passado. 1 é a venda a vista, que é o
  // caso comum e o que toda venda gravada antes deste campo quis dizer.
  let payParcelas = 1;
  // As partes da venda dividida: { forma, valor, parcelas }. Vazia em toda
  // venda de forma unica, que continua sendo o caminho de sempre.
  let payComposicao = [];
  let valorPago = 0;
  let vendedorAtual = null; // { id, codigo, nome, comissao }
  // ⭐ Incentivos ao vendedor (1.22): produto (id do servidor) → incentivo.
  let _incentivos = new Map();
  let _placarIncentivos = [];
  let _timerIncentivos = null;
  let dadosEntrega = null;  // preenchido na etapa "Agendar Entrega"
  let modoEdicao = null;    // { vendaId, numero, remote_id } — null = venda nova
  // FASE 0.6C.6A — de qual orçamento este carrinho veio, e de que revisão.
  // Era `window._orcamentoParaConverter`, global do renderer: sumia num F5 e
  // com ela o vínculo entre a venda e o orçamento. Agora isto é só CONVENIÊNCIA
  // DE UI — a identidade de negócio vai dentro do objeto `venda`, e de lá para
  // a transação do SQLite.
  let _orcamentoOrigem = null;   // { id, numero, revisao_base }
  let pedidoObservacao = ''; // nota livre do pedido (ex: telefone pra ligar) — impressa no comprovante
  let _ultimaVenda = null;  // { numero, remoteId, venda } — usado pelos botões do comprovante

  // QUANDO A ATUALIZAÇÃO PODE INSTALAR SOZINHA (updater.js pergunta a cada
  // minuto). Só com o balcão parado: carrinho vazio, sem venda em edição,
  // nenhuma janela aberta e cinco minutos sem ninguém mexer. Reiniciar no
  // meio de um atendimento perderia o carrinho na frente do cliente.
  let _ultimaAtividade = Date.now();
  ['keydown', 'mousedown', 'mousemove', 'wheel', 'touchstart'].forEach(ev =>
    document.addEventListener(ev, () => { _ultimaAtividade = Date.now(); }, { passive: true, capture: true }));
  window.__pdvPodeAtualizar = () =>
    cart.length === 0 && !modoEdicao
    && !document.getElementById('modal-overlay')?.classList.contains('open')
    && Date.now() - _ultimaAtividade > 5 * 60 * 1000;

  // A política de nota da loja, lida uma vez na abertura da tela.
  //
  // O padrão é o de quem nunca configurou: o caixa não emite. Importa que
  // seja ESTE o padrão — uma política que não chegou não pode fazer nota sair
  // sozinha, e o botão que não aparece é melhor do que o botão que falha.
  let _politicaFiscal = { emissao_balcao: 'desligado', emitir_no_balcao: false, emitir_ao_fechar: false, pedir_documento: false };
  let vendasEmEspera = [];  // atendimentos pausados — persistidos em config.pdv.vendasEmEspera
  // Formas de pagamento que preservam o preço promocional — carregado de
  // config_termometro.promo_formas (mesma config de saude_config.orcamento_promo_formas
  // usada pelos orçamentos). Default local só pra não ficar sem nada antes do 1º sync.
  let formasAvista = ['pix', 'dinheiro'];
  // A FORMA DE PAGAMENTO JA FOI DITA?
  //
  // `payMethod` nasce 'dinheiro' porque o modal precisa de um valor inicial —
  // e dinheiro e forma a vista, entao o carrinho vinha com o preco
  // promocional aplicado ANTES de o cliente dizer como paga. A argamassa de
  // R$ 25,50 aparecia como R$ 25,50 na busca e virava R$ 21,99 ao entrar no
  // carrinho, com o preco cheio sobrando so num quadrinho lateral.
  //
  // A loja cobra ao contrario: pede o cheio e, conforme a forma, informa o
  // desconto. Entao o preco promocional so entra depois que alguem ESCOLHEU
  // a forma — nao por um valor inicial de variavel.
  let formaEscolhida = false;
  // DEVOLUCAO (1.24): como o cliente recebe o que a loja devolve. Antes so
  // havia credito na conta; agora tambem dinheiro da gaveta e estorno de
  // PIX/cartao. A forma gravada na venda negativa é a forma REAL do estorno:
  // o servidor tira o valor do caixa certo (gaveta, banco, maquininha) e nao
  // gera credito. So 'credito' continua gravando 'devolucao' (vira credito).
  let devolucaoModo = null;
  // "COBRAR PRECO NORMAL NESTA VENDA" (1.23) — igual ao PDV web. O vendedor
  // tira a promocao so desta venda, mesmo no Dinheiro/PIX (ex.: venda com
  // entrega). Todo item vai ao preco de tabela, em qualquer forma. Volta a
  // desligado na venda seguinte.
  let semPromocao = false;

  // ─── Render ────────────────────────────────────────────────────
  function render() {
    if (window.MODO_SIMPLES) return renderSimples();
    return `
<div class="pdv-layout">
  <!-- Coluna esquerda: busca + produto -->
  <div class="pdv-left">
    <div class="pdv-espera-bar" id="pdv-espera-bar" style="display:none"></div>
    <div class="pdv-search-wrap">
      <input class="input input-lg pdv-search" id="pdv-search"
        placeholder="🔍  F2 · Nome, SKU ou EAN do produto..."
        oninput="PDV.onSearch(this.value)"
        onkeydown="PDV.onSearchKey(event)"
        autocomplete="off" autofocus>
      <div class="pdv-search-results" id="pdv-results" style="display:none"></div>
    </div>

${_qtyPanelHtml()}    <!-- Cliente selecionado -->
    <div class="pdv-client-bar" id="pdv-client-bar">
      <span class="text-muted" style="font-size:12px">👤 Sem cliente</span>
      <button class="btn btn-ghost btn-sm" onclick="PDV.openClientSearch()">+ Selecionar</button>
    </div>

    <!-- Banner modo edição -->
    <div id="pdv-edicao-banner" style="display:none;align-items:center;justify-content:space-between;
      background:#b45309;color:#fff;padding:8px 16px;font-size:12px;font-weight:600;flex-shrink:0">
      <span id="pdv-edicao-label">✏️ Editando Venda</span>
      <button onclick="PDV.cancelarEdicao()" style="background:rgba(0,0,0,.25);border:none;color:#fff;
        padding:3px 10px;border-radius:4px;cursor:pointer;font-size:11px">✕ Cancelar Edição</button>
    </div>

    <!-- Badge entregas -->
    <div id="pdv-entrega-badge" style="display:none;align-items:center;
      background:var(--accent-bg);border-top:1px solid var(--accent);
      padding:6px 16px;font-size:12px;color:var(--accent);font-weight:600;
      flex-shrink:0"></div>

    <!-- Itens do carrinho -->
    <div class="pdv-cart" id="pdv-cart">
      <div class="empty-state" style="padding:30px 0">
        <div class="icon">🛒</div>
        <h3>Carrinho vazio</h3>
        <p>Busque ou escaneie um produto para começar</p>
      </div>
    </div>

    <!-- Sugestões de produtos (painel esquerdo, abaixo do carrinho) -->
    <div id="pdv-sugestoes-wrap" style="display:none;flex-shrink:0;padding:8px 16px 10px;border-top:1px solid var(--border)"></div>
  </div>

  <!-- Coluna direita: totais -->
  <div class="pdv-right">
    <!-- Imagem do último produto adicionado -->
    <div id="pdv-produto-img" style="display:none;flex-shrink:0;padding:12px 16px 0;text-align:center">
      <img id="pdv-produto-img-el" src="" alt=""
        style="width:100%;max-height:140px;object-fit:contain;border-radius:8px;background:var(--bg3)">
      <div id="pdv-produto-img-nome" style="font-size:11px;color:var(--text3);margin-top:4px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis"></div>
    </div>

${_totaisHtml()}    <!-- Saúde da Venda (visível quando há itens no carrinho) -->
    <div id="pdv-saude-wrap" style="display:none;overflow-y:auto;flex-shrink:0"></div>

    <!-- Dica de atalhos (visível quando carrinho vazio) -->
    <div id="pdv-atalhos-wrap" style="flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:20px">
      <div style="width:100%;max-width:260px">
        <div style="font-size:10px;text-transform:uppercase;letter-spacing:1px;color:var(--text3);margin-bottom:12px;text-align:center">Atalhos de Teclado</div>
        ${[
          ['F2', 'Buscar produto'],
          ['F3', 'Selecionar cliente'],
          ['F7', 'Colocar em espera'],
          ['F8', 'Limpar carrinho'],
          ['F9', 'Pagamento / Finalizar'],
          ['F12', 'Anotar falta (na busca)'],
          ['↑ ↓', 'Navegar resultados'],
          ['Enter', 'Selecionar / Confirmar'],
          ['Tab', 'Próximo campo'],
          ['ESC', 'Cancelar / Voltar'],
        ].map(([k, v]) => `
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:7px;font-size:12px">
          <kbd style="background:var(--bg3);border:1px solid var(--border2);border-radius:4px;padding:2px 8px;font-family:monospace;color:var(--accent);font-size:11px">${k}</kbd>
          <span style="color:var(--text3)">${v}</span>
        </div>`).join('')}
        <div style="margin-top:14px;border-top:1px solid var(--border);padding-top:10px;font-size:10px;color:var(--text3);text-align:center">
          No pagamento: <kbd style="background:var(--bg3);border:1px solid var(--border2);border-radius:3px;padding:1px 5px;font-family:monospace">1</kbd>–<kbd style="background:var(--bg3);border:1px solid var(--border2);border-radius:3px;padding:1px 5px;font-family:monospace">6</kbd> escolhem a forma
        </div>
      </div>
    </div>

    <!-- Botões de ação -->
    <div class="pdv-actions-secondary">
      <button class="btn btn-ghost pdv-action-btn" onclick="PDV.colocarEmEspera()" title="Colocar em espera (F7)">
        <span class="pdv-action-icon-el">⏸</span><span class="pdv-action-label">Espera</span>
      </button>
      <button class="btn btn-ghost pdv-action-btn" onclick="PDV._confirmarLimparCarrinho()" title="Limpar carrinho (F8)">
        <span class="pdv-action-icon-el">🗑️</span><span class="pdv-action-label">Limpar</span>
      </button>
      <button class="btn btn-ghost pdv-action-btn" id="btn-obs" onclick="PDV.abrirObservacao()" title="Observação do pedido">
        <span class="pdv-action-icon-el">🗒️</span><span class="pdv-action-label">Obs.</span>
      </button>
      <button class="btn btn-ghost pdv-action-btn" id="btn-orc" onclick="PDV.salvarComoOrcamento()" disabled title="Salvar como orçamento sem baixar estoque">
        <span class="pdv-action-icon-el">📋</span><span class="pdv-action-label">Orçamento</span>
      </button>
      <button class="btn btn-ghost pdv-action-btn" id="btn-catalogo" onclick="PDV.abrirCatalogo()" title="Catálogo visual: o cliente aponta a peça no desenho">
        <span class="pdv-action-icon-el">🧩</span><span class="pdv-action-label">Catálogo</span>
      </button>
      <button class="btn btn-ghost pdv-action-btn" id="btn-incentivos" onclick="PDV.abrirIncentivos()" style="display:none" title="Produtos que rendem incentivo ao vendedor">
        <span class="pdv-action-icon-el">⭐</span><span class="pdv-action-label">Incentivos</span>
      </button>
    </div>
    <div class="pdv-actions-main">
      <button class="btn btn-primary btn-lg" id="btn-finalizar" onclick="PDV.finalizarVenda()" disabled>
        F9 — Finalizar
      </button>
    </div>
  </div>
</div>

${_estiloPdv()}`;
  }

  // Pedaços que as duas caras do caixa (completa e simples) usam iguais —
  // os mesmos ids, para a lógica de carrinho, busca e pagamento servir às duas.
  function _qtyPanelHtml() {
    return `    <!-- Painel de confirmação Qty/Preço -->
    <div id="pdv-qty-panel" style="display:none;flex-direction:column;gap:0;flex-shrink:0;border-bottom:1px solid var(--border);background:var(--bg2)">
      <div style="padding:10px 16px 0">
        <div id="qp-nome" style="font-weight:600;font-size:14px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis"></div>
        <div id="qp-info" style="font-size:11px;color:var(--text3);margin-top:2px"></div>
        <div id="qp-promo" style="display:none;font-size:11px;font-weight:600;color:var(--accent);margin-top:4px;padding:4px 8px;background:var(--accent-bg);border-radius:6px"></div>
      </div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;padding:10px 16px">
        <div>
          <label style="font-size:10px;text-transform:uppercase;letter-spacing:1px;color:var(--text3);display:block;margin-bottom:4px">Quantidade</label>
          <input class="input" id="qp-qty" type="number" min="0.001" step="1" value="1"
            style="font-size:18px;font-weight:700;text-align:center"
            onkeydown="PDV.qpKeyDown(event,'qty')">
        </div>
        <div>
          <label style="font-size:10px;text-transform:uppercase;letter-spacing:1px;color:var(--text3);display:block;margin-bottom:4px">Preço Unit. (R$)</label>
          <input class="input" id="qp-preco" type="number" min="0" step="0.01"
            style="font-size:18px;font-weight:700;text-align:center;${podePermissao('alterar_preco_venda') ? '' : 'opacity:.45;pointer-events:none'}"
            ${podePermissao('alterar_preco_venda') ? '' : 'readonly'}
            onkeydown="PDV.qpKeyDown(event,'preco')">
        </div>
      </div>
      <div style="display:flex;gap:8px;padding:0 16px 10px">
        <button class="btn btn-ghost btn-sm" style="flex:1" onclick="PDV.fecharQtyPanel()">ESC · Cancelar</button>
        <button class="btn btn-primary" style="flex:2" onclick="PDV.confirmarQtyPreco()">↵ Enter · Adicionar ao Carrinho</button>
      </div>
    </div>

`;
  }

  function _totaisHtml() {
    return `    <div class="pdv-totals" id="pdv-totals">
      <div class="pdv-total-row">
        <span>Subtotal</span>
        <span id="pdv-subtotal">R$ 0,00</span>
      </div>
      ${podePermissao('dar_desconto_pdv') ? `
      <div class="pdv-total-row discount-row">
        <span>Desconto</span>
        <div class="flex gap-8">
          <input class="input" id="pdv-desconto" type="number" min="0" step="0.01"
            value="0" style="width:70px;padding:4px 8px;font-size:13px"
            oninput="PDV.updateTotals()">
          <select class="input" id="pdv-desconto-tipo" style="width:56px;padding:4px 6px;font-size:12px"
            onchange="PDV.updateTotals()">
            <option value="valor">R$</option>
            <option value="pct">%</option>
          </select>
        </div>
      </div>` : `<input type="hidden" id="pdv-desconto" value="0"><input type="hidden" id="pdv-desconto-tipo" value="valor">`}
      <div class="divider"></div>
      <div class="pdv-total-row total-final">
        <span>TOTAL</span>
        <span id="pdv-total" class="text-accent font-syne">R$ 0,00</span>
      </div>
      <div id="pdv-incentivo-total" style="display:none;margin-top:6px;font-size:12px;font-weight:600;color:#b45309;text-align:right"></div>
      <div id="pdv-promo-resumo" style="display:none;margin-top:8px;padding:8px 10px;background:var(--accent-bg);border:1px solid var(--border2);border-radius:8px;font-size:11px;line-height:1.6"></div>
    </div>

`;
  }

  function _estiloPdv() {
    return `<style>
.pdv-layout{display:grid;grid-template-columns:1fr 320px;height:100%;overflow:hidden}
.pdv-left{display:flex;flex-direction:column;border-right:1px solid var(--border);overflow:hidden}
.pdv-search-wrap{padding:16px 16px 0;position:relative;flex-shrink:0}
.pdv-search{border-radius:var(--radius-lg)!important;font-size:16px!important}
.pdv-search-results{
  position:absolute;left:16px;right:16px;top:calc(100% + 4px);
  background:var(--bg2);border:1px solid var(--border2);border-radius:var(--radius-lg);
  z-index:50;max-height:420px;overflow-y:auto;box-shadow:var(--shadow-lg)
}
.search-grid{width:100%;border-collapse:collapse}
.search-grid thead th{
  padding:7px 10px;font-size:10px;font-weight:600;text-transform:uppercase;
  letter-spacing:.04em;color:var(--text3);border-bottom:1px solid var(--border2);
  background:var(--bg3);position:sticky;top:0;white-space:nowrap
}
.search-item{cursor:pointer;border-bottom:1px solid var(--border);transition:background .1s}
.search-item:last-child{border-bottom:none}
.search-item:hover,.search-item.highlighted{background:var(--bg3)}
.search-item td{padding:8px 10px;font-size:13px;vertical-align:middle}
.search-item.out-of-stock{opacity:.5;cursor:not-allowed}
.si-thumb{width:36px;padding:6px 4px!important}
.si-thumb-img{width:32px;height:32px;object-fit:cover;border-radius:6px;background:var(--bg3);display:block}
.si-thumb-fallback{width:32px;height:32px;border-radius:6px;background:var(--bg3);display:flex;align-items:center;justify-content:center;font-size:16px}
.si-cod{font-size:10px;color:var(--text3);white-space:nowrap}
.si-local{font-size:10px;color:var(--accent);font-weight:600;margin-top:2px;white-space:nowrap}
.si-nome{font-weight:600;line-height:1.3}
.si-sub{font-size:10px;color:var(--text3)}
.si-marca{font-size:12px;color:var(--text2)}
.si-selo-similar{font-size:10px;font-weight:600;color:var(--accent);background:var(--accent-bg);
  border:1px solid var(--accent);border-radius:4px;padding:0 4px;margin-left:6px;white-space:nowrap}
/* Modal de similares */
.sim-linha{display:flex;align-items:center;gap:10px;padding:8px 10px;border-radius:8px;cursor:pointer;
  border:1px solid transparent}
.sim-linha.ativa{background:var(--accent-bg);border-color:var(--accent)}
.sim-num{width:20px;text-align:center;font-size:11px;font-weight:700;color:var(--text3);flex-shrink:0}
.sim-foto{width:40px;height:40px;object-fit:cover;border-radius:6px;flex-shrink:0}
.sim-foto-fb{display:flex;align-items:center;justify-content:center;background:var(--bg3);font-size:20px}
.sim-info{flex:1;min-width:0}
.sim-marca{font-size:13px;font-weight:700}
.sim-nome{font-size:12px;color:var(--text2);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.sim-sku{font-size:10px;color:var(--text3)}
.sim-direita{text-align:right;flex-shrink:0}
.sim-preco{font-size:13px;font-weight:700;color:var(--accent)}
.sim-estoque{font-size:11px;color:var(--green)}
.sim-sem-estoque{font-size:11px;color:var(--red);font-weight:600}
/* Compre Junto */
.cj-cabecalho{display:flex;align-items:baseline;gap:8px;margin-bottom:6px}
.cj-titulo{font-size:12px;font-weight:700;color:var(--orange)}
.cj-sub{font-size:11px;color:var(--text3)}
.cj-faixa{display:flex;gap:8px;overflow-x:auto;padding-bottom:4px}
.cj-card{position:relative;flex-shrink:0;width:230px;display:flex;gap:8px;align-items:center;
  background:var(--bg2);border:1px solid var(--border2);border-radius:8px;padding:6px 18px 6px 6px}
.cj-card.cj-sem-estoque{opacity:.6}
.cj-foto{width:40px;height:40px;object-fit:cover;border-radius:6px;flex-shrink:0}
.cj-foto-fb{display:flex;align-items:center;justify-content:center;background:var(--bg3);font-size:20px}
.cj-corpo{min-width:0;flex:1;cursor:pointer}
.cj-nome{font-size:12px;font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.cj-linha2{display:flex;align-items:center;gap:4px;margin-top:1px}
.cj-marca{font-size:10px;font-weight:600;color:var(--text2)}
.cj-preco{font-size:12px;font-weight:700;color:var(--accent)}
.cj-estoque{font-size:10px;color:var(--green)}
.cj-estoque-zero{font-size:10px;color:var(--red)}
.cj-motivo{font-size:10px;color:var(--orange);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.cj-x{position:absolute;top:2px;right:4px;background:none;border:none;color:var(--text3);
  font-size:14px;line-height:1;cursor:pointer;padding:0}
.cj-x:hover{color:var(--text)}
.si-estoque{text-align:center;font-size:12px;white-space:nowrap}
.si-preco{text-align:right;font-weight:700;color:var(--accent);font-family:'Syne',sans-serif;white-space:nowrap}
.si-preco-normal{color:var(--accent);font-size:12px;line-height:1.5}
.si-preco-promo{color:var(--green);font-size:12px;line-height:1.5}

.pdv-client-bar{
  display:flex;align-items:center;justify-content:space-between;
  padding:8px 16px;border-bottom:1px solid var(--border);flex-shrink:0;
  background:var(--bg2)
}

.pdv-cart{flex:1;overflow-y:auto;padding:12px 16px}
.cart-item{
  display:flex;align-items:center;gap:10px;
  background:var(--bg2);border:1px solid var(--border);
  border-radius:var(--radius-lg);padding:10px 12px;margin-bottom:8px
}
.cart-emoji{font-size:22px;flex-shrink:0}
.cart-info{flex:1;min-width:0}
.cart-name{font-weight:500;font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.cart-unit{font-size:11px;color:var(--text3)}
.cart-qty{display:flex;align-items:center;gap:6px;flex-shrink:0}
.qty-btn{
  width:24px;height:24px;border-radius:6px;
  background:var(--bg3);border:1px solid var(--border2);
  color:var(--text);cursor:pointer;font-size:14px;
  display:flex;align-items:center;justify-content:center;transition:all .1s
}
.qty-btn:hover{background:var(--accent-bg);border-color:var(--accent);color:var(--accent)}
.qty-num{font-size:14px;font-weight:600;min-width:28px;text-align:center}
.cart-price{font-family:'Syne',sans-serif;font-weight:700;color:var(--accent);white-space:nowrap;margin-left:4px}
.remove-btn{color:var(--text3);cursor:pointer;padding:4px;border-radius:4px;border:none;background:transparent;font-size:14px}
.remove-btn:hover{color:var(--red)}
.cart-item-entrega{border-color:var(--accent)!important;background:var(--accent-bg)!important}
.entrega-ativo{border-color:var(--accent)!important;background:var(--accent-bg)!important;color:var(--accent)!important}

.sugestoes-label{font-size:10px;text-transform:uppercase;letter-spacing:.8px;color:var(--text3);margin-bottom:6px}
.sugestoes-chips{display:flex;flex-wrap:wrap;gap:6px}
.sugestao-chip{
  display:flex;align-items:center;gap:6px;
  background:var(--bg3);border:1px solid var(--border2);
  border-radius:20px;padding:5px 10px 5px 8px;cursor:pointer;
  transition:all .15s;max-width:200px
}
.sugestao-chip:hover{border-color:var(--accent);background:var(--accent-bg)}
.sugestao-chip-emoji{font-size:16px;flex-shrink:0}
.sugestao-chip-info{display:flex;flex-direction:column;min-width:0;flex:1}
.sugestao-chip-nome{font-size:11px;font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.sugestao-chip-preco{font-size:10px;color:var(--accent);font-weight:700}
.sugestao-chip-add{
  width:20px;height:20px;border-radius:50%;
  background:var(--accent);color:#fff;border:none;cursor:pointer;
  font-size:14px;display:flex;align-items:center;justify-content:center;
  flex-shrink:0;transition:transform .1s
}
.sugestao-chip-add:hover{transform:scale(1.15)}

.pdv-right{display:flex;flex-direction:column;background:var(--bg2);overflow:hidden;min-height:0}
.pdv-totals{padding:18px 20px;border-bottom:1px solid var(--border);flex-shrink:0}
.pdv-total-row{display:flex;align-items:center;justify-content:space-between;margin-bottom:10px;font-size:14px}
.pdv-total-row:last-child{margin-bottom:0}
.total-final{font-family:'Syne',sans-serif;font-size:22px;font-weight:700}
.discount-row{color:var(--text2)}

.pdv-payments{padding:16px 20px;flex:1;overflow-y:auto}
.pay-label{font-size:10px;text-transform:uppercase;letter-spacing:1.5px;color:var(--text3);margin-bottom:10px}
.pay-grid{display:grid;grid-template-columns:1fr 1fr 1fr;gap:6px;margin-bottom:14px}
.pay-opt{
  padding:10px 6px;border-radius:var(--radius);
  border:1px solid var(--border2);background:var(--bg3);
  color:var(--text2);cursor:pointer;font-size:11px;font-weight:500;
  font-family:'DM Sans',sans-serif;
  display:flex;flex-direction:column;align-items:center;gap:4px;transition:all .12s
}
.pay-opt:hover{border-color:var(--border3);color:var(--text)}
.pay-opt.active{border-color:var(--accent);background:var(--accent-bg);color:var(--accent)}
.dev-opt{border-radius:var(--radius);border:1px solid var(--border2);background:var(--bg3);color:var(--text2);cursor:pointer;font-family:'DM Sans',sans-serif;transition:all .12s}
.dev-opt:hover{border-color:var(--border3);color:var(--text)}
.dev-opt.active{border-color:var(--accent);background:var(--accent-bg);color:var(--text)}
.pay-received{margin-top:4px}
.troco-display{
  margin-top:10px;padding:10px 12px;
  border-radius:var(--radius);background:var(--green-bg);
  border:1px solid var(--green-border);color:var(--green);
  font-family:'Syne',sans-serif;font-size:16px;font-weight:700;text-align:center
}

.pdv-actions-secondary{
  padding:14px 20px 0;border-top:1px solid var(--border);
  display:grid;grid-template-columns:repeat(4,1fr);gap:8px;flex-shrink:0
}
.pdv-action-btn{
  display:flex!important;flex-direction:column;align-items:center;justify-content:center;gap:3px;
  height:auto;min-width:0;padding:8px 4px!important
}
.pdv-action-icon-el{font-size:17px;line-height:1}
.pdv-action-label{font-size:10px;color:var(--text3);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:100%}
.pdv-action-btn.has-obs{background:var(--accent-bg);border-color:var(--accent)}
.pdv-action-btn.has-obs .pdv-action-label{color:var(--accent)}
.pdv-actions-main{padding:10px 20px 16px;flex-shrink:0}
.pdv-actions-main .btn-lg{width:100%;padding:14px 8px;font-size:15px}

.pdv-espera-bar{
  display:flex;gap:6px;align-items:center;flex-wrap:wrap;
  padding:8px 16px;border-bottom:1px solid var(--border);
  background:var(--bg2);flex-shrink:0
}
.pdv-espera-label{font-size:10px;text-transform:uppercase;letter-spacing:1px;color:var(--text3);margin-right:2px}
.pdv-espera-chip{
  display:flex;align-items:center;gap:6px;
  background:var(--accent-bg);border:1px solid var(--accent-border);color:var(--accent);
  border-radius:20px;padding:4px 6px 4px 12px;font-size:12px;cursor:pointer;
  transition:transform .1s
}
.pdv-espera-chip:hover{transform:translateY(-1px)}
.pdv-espera-chip .x{
  width:16px;height:16px;border-radius:50%;display:flex;align-items:center;justify-content:center;
  background:rgba(0,0,0,.15);font-size:10px;line-height:1
}
.pdv-espera-chip .x:hover{background:var(--red);color:#fff}
</style>`;
  }

  // ─── Busca de produtos ────────────────────────────────────────
  let searchHighlight = -1;
  let searchResults = [];
  let produtoSelecionado = null; // produto aguardando confirmação de qty/preço

  async function onSearch(val) {
    clearTimeout(searchTimeout);
    const box = document.getElementById('pdv-results');
    if (!val.trim()) { box.style.display = 'none'; return; }
    searchTimeout = setTimeout(async () => {
      if (await _tentarEtiquetaBalanca(val)) return;
      searchResults = await window.pdv.produtos.buscar(val);
      if (!searchResults.length) {
        const valSafe = val.replace(/'/g, "\\'");
        box.innerHTML = `<div style="padding:16px;text-align:center">
          <div style="color:var(--text3);font-size:13px;margin-bottom:12px">
            Nenhum produto encontrado para "<strong style="color:var(--text)">${val}</strong>"
          </div>
          <button class="btn btn-primary" style="font-size:12px;gap:6px"
            onclick="Faltas.abrirNovaFalta({nome:'${valSafe}'}); document.getElementById('pdv-results').style.display='none'">
            📋 Registrar como Falta / Encomenda
          </button>
        </div>`;
      } else {
        const permiteEstoqueNeg = await window.pdv.config.get('config.vender_estoque_negativo') === true;
        const rows = searchResults.map((p, i) => {
          const semEstoque = p.estoque <= 0 && !permiteEstoqueNeg;
          const estoqueHtml = p.estoque <= 0
            ? (semEstoque ? '<span style="color:var(--red);font-weight:600">❌ Sem estoque</span>' : `<span style="color:var(--yellow)">⚠️ ${p.estoque}</span>`)
            : `<span style="color:var(--green)">${p.estoque}</span>`;
          const prodJson = JSON.stringify({nome: p.nome, sku: p.sku||'', id: p.id}).replace(/"/g,'&quot;');
          const faltaBtn = semEstoque
            ? `<button class="btn btn-ghost btn-sm" style="font-size:10px;padding:2px 7px;margin-left:6px;color:var(--accent);border-color:var(--accent)"
                title="Registrar como falta/encomenda"
                onclick="event.stopPropagation();Faltas.abrirNovaFalta(${prodJson});document.getElementById('pdv-results').style.display='none'">
                📋 Anotar falta</button>` : '';
          // Miniatura só nas primeiras linhas (evita disparar dezenas de
          // downloads a cada tecla numa busca de 100 resultados) — carrega
          // sob demanda (loading="lazy") e cai pro emoji se faltar foto ou falhar.
          const thumbHtml = (p.foto_url && i < 30)
            ? `<img class="si-thumb-img" src="${p.foto_url}" loading="lazy" alt=""
                 onerror="this.style.display='none';this.nextElementSibling.style.display='flex'">
               <div class="si-thumb-fallback" style="display:none">${p.emoji || '📦'}</div>`
            : `<div class="si-thumb-fallback">${p.emoji || '📦'}</div>`;
          return `<tr class="search-item ${semEstoque ? 'out-of-stock' : ''}" id="si-${i}"
            onclick="${!semEstoque ? `PDV.escolherDaLista(${JSON.stringify(p).replace(/"/g, '&quot;')})` : ''}">
            <td class="si-thumb">${thumbHtml}</td>
            <td class="si-cod">${p.sku || '—'}${p.localizacao ? `<div class="si-local">📍 ${p.localizacao}</div>` : ''}</td>
            <td><div class="si-nome">${p.emoji ? p.emoji + ' ' : ''}${p.nome}${p.grupo_similar ? ' <span class="si-selo-similar">⇄ tem similares</span>' : ''}${_seloIncentivo(p.remote_id)}</div><div class="si-sub">${p.ean ? 'EAN: ' + p.ean : ''}</div></td>
            <td class="si-marca">${p.marca || '—'}</td>
            <td class="si-estoque" style="white-space:nowrap">${estoqueHtml}${faltaBtn}</td>
            <td class="si-preco">${promocaoVigente(p)
              ? `<span class="si-preco-normal">💳 R$ ${fmtMoney(p.preco_venda)}</span><br>
                 <span class="si-preco-promo">🏷️ R$ ${fmtMoney(p.preco_promocional)}</span>`
              : `R$ ${fmtMoney(p.preco_venda)}`}</td>
          </tr>`;
        }).join('');
        box.innerHTML = `<table class="search-grid">
          <thead><tr>
            <th style="width:36px"></th>
            <th style="width:80px">SKU</th>
            <th>Produto</th>
            <th style="width:110px">Marca</th>
            <th style="width:180px;text-align:left">Estoque</th>
            <th style="width:100px;text-align:right">Preço</th>
          </tr></thead>
          <tbody>${rows}</tbody>
        </table>`;
      }
      searchHighlight = -1;
      box.style.display = 'block';
    }, 120);
  }

  function onSearchKey(e) {
    // Se o painel de qty/preço estiver visível, redirecionar teclas para ele
    if (document.getElementById('pdv-qty-panel')?.style.display !== 'none') {
      if (e.key === 'Escape') { fecharQtyPanel(); e.preventDefault(); }
      return;
    }
    const items = document.querySelectorAll('.search-item:not(.out-of-stock)');
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      searchHighlight = Math.min(searchHighlight + 1, items.length - 1);
      items.forEach((el, i) => el.classList.toggle('highlighted', i === searchHighlight));
      items[searchHighlight]?.scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (searchHighlight <= 0) { searchHighlight = -1; items.forEach(el => el.classList.remove('highlighted')); return; }
      searchHighlight = Math.max(searchHighlight - 1, 0);
      items.forEach((el, i) => el.classList.toggle('highlighted', i === searchHighlight));
      items[searchHighlight]?.scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'Enter') {
      e.preventDefault();
      // Etiqueta da balanca: o leitor manda o Enter milissegundos depois do
      // ultimo digito, antes de a busca com espera rodar — e `searchResults`
      // ainda seria o da busca anterior. Resolve aqui, na hora.
      const valorBusca = document.getElementById('pdv-search')?.value || '';
      if (/^\d{13}$/.test(valorBusca.trim())) {
        clearTimeout(searchTimeout);
        _tentarEtiquetaBalanca(valorBusca).then(foi => { if (!foi) onSearch(valorBusca); });
        return;
      }
      if (searchHighlight >= 0 && searchResults[searchHighlight]) {
        escolherDaLista(searchResults[searchHighlight]);
      } else if (searchResults.length === 1) {
        escolherDaLista(searchResults[0]);
      }
    } else if (e.key === 'F12') {
      e.preventDefault();
      // Anotar falta do produto destacado (ou primeiro resultado)
      const idx = searchHighlight >= 0 ? searchHighlight : 0;
      if (searchResults[idx]) {
        const p = searchResults[idx];
        _abrirModalFaltaPDV({ nome: p.nome, sku: p.sku || '', id: p.id });
      } else if (document.getElementById('pdv-search')?.value.trim()) {
        _abrirModalFaltaPDV({ nome: document.getElementById('pdv-search').value.trim() });
      }
    } else if (e.key === 'Escape') {
      document.getElementById('pdv-results').style.display = 'none';
      searchHighlight = -1;
    }
  }

  // ─── Etiqueta da balança (1.27) ──────────────────────────────
  //
  // A balanca imprime um EAN-13 com o codigo do produto na balanca e o
  // preco (ou peso) da embalagem. Bipou → o produto entra no carrinho com a
  // quantidade da etiqueta, sem painel de quantidade: e assim no PDV web.
  // O formato e da loja (Configuracoes → PDV → Balanca, no sistema web).
  //
  // Duas entradas chegam aqui com o mesmo codigo — o Enter do leitor e a
  // busca com espera. A trava faz o segundo nao lancar outra embalagem.
  let _etiquetaEmCurso = null;

  async function _tentarEtiquetaBalanca(val) {
    const codigo = String(val || '').trim();
    if (!/^\d{13}$/.test(codigo) || !window.pdv.produtos.etiquetaBalanca) return false;
    if (_etiquetaEmCurso === codigo) return true;
    _etiquetaEmCurso = codigo;
    try {
      let r = null;
      try { r = await window.pdv.produtos.etiquetaBalanca(codigo); }
      catch (err) { console.warn('[BALANCA] falha ao ler etiqueta:', err.message); return false; }
      if (!r) return false;

      const campo = document.getElementById('pdv-search');
      // O operador ja digitou outra coisa enquanto o banco respondia.
      if (campo && campo.value.trim() !== codigo) return true;
      const limpar = () => {
        clearTimeout(searchTimeout);
        searchResults = [];
        searchHighlight = -1;
        document.getElementById('pdv-results').style.display = 'none';
        if (campo) { campo.value = ''; campo.focus(); }
      };

      if (!r.produto) {
        limpar();
        Toast.show(`Etiqueta da balança com código ${r.leitura.plu}, mas nenhum produto ativo tem esse código na balança. Confira o cadastro do produto.`, 'error');
        return true;
      }
      const p = r.produto;
      const qtd = Number(r.quantidade);
      if (!(qtd > 0)) {
        limpar();
        Toast.show(`${p.nome}: sem preço de venda, não dá para calcular o peso da etiqueta.`, 'error');
        return true;
      }
      const permiteNegativo = await window.pdv.config.get('config.vender_estoque_negativo') === true;
      if (!permiteNegativo && qtd > (Number(p.estoque) || 0)) {
        limpar();
        Toast.show(`Estoque insuficiente de ${p.nome}. Disponível: ${p.estoque ?? 0}`, 'error');
        return true;
      }
      limpar();
      addToCartConfirmado(p, qtd, p.preco_venda);
      const qtdTexto = qtd.toLocaleString('pt-BR', { maximumFractionDigits: 3 });
      Toast.show(`⚖️ ${qtdTexto} ${p.unidade || 'KG'} · ${p.nome}`, 'success');
      showProductImage(p);
      window.pdv.telaCliente?.produto({
        nome: p.nome, preco_venda: p.preco_venda,
        foto_url: p.foto_url || null, sku: p.sku || null,
      });
      return true;
    } finally {
      _etiquetaEmCurso = null;
    }
  }

  // ─── Modal rápido de Falta a partir do PDV ───────────────────
  //
  // Esta é a tela mais importante do módulo de compras, e a menos óbvia:
  // ela é usada com o cliente na frente, no meio de um atendimento. Se
  // custar mais de cinco segundos, o vendedor deixa de usar e a demanda
  // perdida volta a ser invisível.
  //
  // Por isso a única pergunta nova é um botão: o cliente só perguntou, ou
  // vai encomendar? É a diferença entre um sinal de demanda e uma pessoa
  // esperando — e quem sabe disso é só quem está no balcão. Depois, ninguém
  // consegue reconstruir.
  let _faltaTipo = 'falta';

  function _abrirModalFaltaPDV(produto) {
    _faltaTipo = 'falta';
    // A LISTA NAO FECHA. Anotar uma falta nao devia custar uma busca nova:
    // no balcao o vendedor percorre varios itens parecidos de uma vez, e
    // cada F12 jogava fora o resultado inteiro. O modal tem z-index 1000
    // contra 50 da lista, entao ele ja aparecia por cima de qualquer jeito.
    const p = JSON.stringify(produto).replace(/"/g, '&quot;');
    Modal.open(`
      <div style="display:flex;flex-direction:column;gap:12px;min-width:340px">
        <div style="background:var(--bg3);padding:10px 14px;border-radius:8px;font-size:13px">
          <div style="font-weight:600;color:var(--text)">${produto.nome}</div>
          ${produto.sku ? `<div style="font-size:11px;color:var(--text3);margin-top:2px">SKU: ${produto.sku}</div>` : ''}
        </div>

        <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px">
          <button type="button" id="fpdv-tipo-falta" class="btn"
            onclick="PDV._setTipoFalta('falta')"
            style="flex-direction:column;gap:1px;padding:8px">
            <span style="font-size:13px;font-weight:600">🔍 Só perguntou</span>
            <span style="font-size:10px;opacity:.75">registra a procura</span>
          </button>
          <button type="button" id="fpdv-tipo-encomenda" class="btn"
            onclick="PDV._setTipoFalta('encomenda')"
            style="flex-direction:column;gap:1px;padding:8px">
            <span style="font-size:13px;font-weight:600">📌 Vai encomendar</span>
            <span style="font-size:10px;opacity:.75">cliente esperando</span>
          </button>
        </div>

        <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
          <div>
            <label style="font-size:11px;color:var(--text3);display:block;margin-bottom:4px">Quantidade</label>
            <input id="fpdv-qty" class="input" type="number" min="1" step="1" value="1"
              style="font-size:16px;font-weight:700;text-align:center"
              onkeydown="if(event.key==='Enter'){PDV._confirmarFaltaPDV(${p})}">
          </div>
          <div>
            <label style="font-size:11px;color:var(--text3);display:block;margin-bottom:4px">WhatsApp (opcional)</label>
            <input id="fpdv-wa" class="input" placeholder="(00) 00000-0000"
              onkeydown="if(event.key==='Enter'){PDV._confirmarFaltaPDV(${p})}">
          </div>
        </div>
        <div>
          <label style="font-size:11px;color:var(--text3);display:block;margin-bottom:4px">Nome do cliente (opcional)</label>
          <input id="fpdv-nome" class="input" placeholder="Nome para contato"
            onkeydown="if(event.key==='Enter'){PDV._confirmarFaltaPDV(${p})}">
        </div>

        <div id="fpdv-encomenda-extra" style="display:none;flex-direction:column;gap:10px">
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
            <div>
              <label style="font-size:11px;color:var(--text3);display:block;margin-bottom:4px">Prazo que prometeu</label>
              <input id="fpdv-prazo" class="input" type="date">
            </div>
            <div>
              <label style="font-size:11px;color:var(--text3);display:block;margin-bottom:4px">Preço combinado</label>
              <input id="fpdv-preco" class="input" type="number" step="0.01" min="0" placeholder="0,00">
            </div>
          </div>
        </div>

        <div>
          <label style="font-size:11px;color:var(--text3);display:block;margin-bottom:4px">Observação (opcional)</label>
          <input id="fpdv-obs" class="input" placeholder="Marca, medida, detalhe que o cliente pediu"
            onkeydown="if(event.key==='Enter'){PDV._confirmarFaltaPDV(${p})}">
        </div>

        <div style="display:flex;gap:8px;margin-top:4px">
          <button class="btn btn-ghost" style="flex:1" onclick="PDV._fecharFaltaPDV()">Cancelar</button>
          <button class="btn btn-primary" style="flex:2" id="fpdv-salvar"
            onclick="PDV._confirmarFaltaPDV(${p})">
            📋 Registrar Falta
          </button>
        </div>
      </div>`, '📋 Anotar Falta / Encomenda');
    _setTipoFalta('falta');
    setTimeout(() => document.getElementById('fpdv-qty')?.select(), 50);
  }

  function _setTipoFalta(tipo) {
    _faltaTipo = tipo === 'encomenda' ? 'encomenda' : 'falta';
    const bFalta = document.getElementById('fpdv-tipo-falta');
    const bEnc = document.getElementById('fpdv-tipo-encomenda');
    const extra = document.getElementById('fpdv-encomenda-extra');
    const salvar = document.getElementById('fpdv-salvar');
    if (bFalta) bFalta.className = _faltaTipo === 'falta' ? 'btn btn-primary' : 'btn btn-ghost';
    if (bEnc) bEnc.className = _faltaTipo === 'encomenda' ? 'btn btn-primary' : 'btn btn-ghost';
    if (extra) extra.style.display = _faltaTipo === 'encomenda' ? 'flex' : 'none';
    if (salvar) salvar.textContent = _faltaTipo === 'encomenda' ? '📌 Registrar Encomenda' : '📋 Registrar Falta';
  }

  // Devolve o teclado para a lista. Sem isto ela ficaria visivel e morta —
  // as setas so funcionam com o foco no campo de busca.
  //
  // Sem `select()` de proposito: selecionar o texto faria a proxima tecla
  // apagar a busca inteira, e a lista que se quer preservar sumiria junto.
  function _voltarParaLista() {
    setTimeout(() => {
      document.getElementById('pdv-search')?.focus();
      const itens = document.querySelectorAll('.search-item:not(.out-of-stock)');
      itens.forEach((el, i) => el.classList.toggle('highlighted', i === searchHighlight));
      if (searchHighlight >= 0) itens[searchHighlight]?.scrollIntoView({ block: 'nearest' });
    }, 60);
  }

  function _fecharFaltaPDV() {
    Modal.close();
    _voltarParaLista();
  }

  async function _confirmarFaltaPDV(produto) {
    const qty = parseFloat(document.getElementById('fpdv-qty')?.value) || 1;
    const wa = document.getElementById('fpdv-wa')?.value.trim() || '';
    const nome = document.getElementById('fpdv-nome')?.value.trim() || '';
    const obs = document.getElementById('fpdv-obs')?.value.trim() || '';
    const prazo = document.getElementById('fpdv-prazo')?.value || '';
    const preco = parseFloat(document.getElementById('fpdv-preco')?.value);
    const tipo = _faltaTipo;
    Modal.close();
    _voltarParaLista();
    try {
      await window.pdv.faltas.registrar({
        produto_id: produto.id || null,
        produto_nome: produto.nome,
        produto_sku: produto.sku || '',
        // Os nomes destes dois campos estavam errados e a informação era
        // descartada em silêncio: a quantidade virava sempre 1 e o telefone
        // sempre nulo. Quinze dias de anotação do balcão foram para o banco
        // sem quantidade e sem contato por causa disso.
        quantidade_solicitada: qty,
        cliente_nome: nome || null,
        cliente_telefone: wa || null,
        observacao: obs || null,
        tipo,
        prazo_desejado: tipo === 'encomenda' && prazo ? prazo : null,
        preco_negociado: tipo === 'encomenda' && !isNaN(preco) ? preco : null,
        status: 'pendente',
      });
      Toast.show(
        tipo === 'encomenda'
          ? `Encomenda registrada: ${produto.nome}`
          : `Falta registrada: ${produto.nome}`,
        'success'
      );
      App.atualizarBadgeFaltas();
    } catch (err) {
      Toast.show('Erro ao registrar falta', 'error');
    }
    // Devolver foco ao PDV
    setTimeout(() => document.getElementById('pdv-search')?.focus(), 100);
  }

  // ─── Painel de Qty/Preço (após selecionar produto) ────────────
  function selecionarProduto(produto) {
    produtoSelecionado = produto;
    document.getElementById('pdv-results').style.display = 'none';

    const panel = document.getElementById('pdv-qty-panel');
    if (!panel) return;

    document.getElementById('qp-nome').textContent = produto.nome;
    document.getElementById('qp-info').textContent =
      `${produto.sku || ''} · Estoque: ${produto.estoque} · Preço tabela: R$ ${fmtMoney(produto.preco_venda)}`
      + (produto.localizacao ? ` · 📍 ${produto.localizacao}` : '');
    document.getElementById('qp-qty').value = _proximoDevolucao ? '-1' : '1';
    _proximoDevolucao = false;

    const emPromo = promocaoVigente(produto);
    // O campo abre no preco de TABELA. Abrir no promocional ja entregava o
    // desconto antes de o cliente dizer como paga — e o vendedor nem via que
    // tinha entregado.
    const precoInicial = emPromo && _promoValeAgora() ? Number(produto.preco_promocional) : produto.preco_venda;
    document.getElementById('qp-preco').value = precoInicial.toFixed(2);

    const elPromo = document.getElementById('qp-promo');
    if (elPromo) {
      if (emPromo) {
        elPromo.style.display = 'block';
        elPromo.textContent = `🏷️ Em promoção — à vista R$ ${fmtMoney(produto.preco_promocional)} · outras formas R$ ${fmtMoney(produto.preco_venda)}`;
      } else {
        elPromo.style.display = 'none';
      }
    }

    panel.style.display = 'flex';
    document.getElementById('qp-qty').focus();
    document.getElementById('qp-qty').select();
    showProductImage(produto);
    window.pdv.telaCliente?.produto({
      nome: produto.nome, preco_venda: produto.preco_venda,
      foto_url: produto.foto_url || null, sku: produto.sku || null,
    });
  }

  function fecharQtyPanel() {
    const panel = document.getElementById('pdv-qty-panel');
    if (panel) panel.style.display = 'none';
    produtoSelecionado = null;
    document.getElementById('pdv-search').value = '';
    document.getElementById('pdv-search').focus();
  }

  function qpKeyDown(e, campo) {
    if (e.key === 'Escape') { fecharQtyPanel(); e.preventDefault(); return; }
    if (e.key === 'Enter') {
      e.preventDefault();
      if (campo === 'qty') {
        // Tab para preço
        document.getElementById('qp-preco').focus();
        document.getElementById('qp-preco').select();
      } else {
        // Preço → confirmar
        confirmarQtyPreco();
      }
    }
    if (e.key === 'Tab' && campo === 'qty') {
      e.preventDefault();
      document.getElementById('qp-preco').focus();
      document.getElementById('qp-preco').select();
    }
    if (e.key === 'Tab' && campo === 'preco') {
      e.preventDefault();
      confirmarQtyPreco();
    }
  }

  async function confirmarQtyPreco() {
    if (!produtoSelecionado) return;
    const qty = parseFloat(document.getElementById('qp-qty')?.value);
    const preco = parseFloat(document.getElementById('qp-preco')?.value) || produtoSelecionado.preco_venda;

    if (qty === 0 || isNaN(qty)) {
      Toast.show('Quantidade inválida', 'error');
      document.getElementById('qp-qty').focus();
      return;
    }

    const eDevolucao = qty < 0;

    if (!eDevolucao) {
      // Venda normal — checar estoque
      const permiteNegativo = await window.pdv.config.get('config.vender_estoque_negativo') === true;
      if (!permiteNegativo && qty > produtoSelecionado.estoque) {
        Toast.show(`Estoque insuficiente. Disponível: ${produtoSelecionado.estoque}`, 'error');
        document.getElementById('qp-qty').focus();
        return;
      }
    }

    // Primeira devolução deste produto no carrinho → últimas vendas dele
    // (o cliente quase nunca traz a notinha). Capturado antes de fechar o
    // painel, que zera o produto selecionado.
    const prodDev = eDevolucao && !cart.some(i => i.produto_id === produtoSelecionado.id)
      ? produtoSelecionado : null;
    addToCartConfirmado(produtoSelecionado, qty, preco, eDevolucao);
    fecharQtyPanel();
    if (prodDev) _abrirHistoricoDevolucao(prodDev);
  }

  // ─── Devolução sem notinha (1.25) ─────────────────────────────
  // Últimas vendas do produto na loja inteira: quando, quem vendeu, para
  // quem, quantas e quanto foi pago — e as devoluções que ele já teve.
  // Conselho: sem conexão, a janela diz isso e a devolução segue igual.
  let _histDev = null; // { produtoId, nome, linhas, semConexao, abertoEm }

  function _abrirHistoricoDevolucao(prod) {
    if (!prod || !prod.remote_id || !window.HistoricoDevolucao || !window.pdv.historicoProduto) return;
    const h = { produtoId: prod.id, nome: prod.nome, linhas: null, semConexao: false, abertoEm: performance.now() };
    _histDev = h;
    _renderHistoricoDevolucao();
    Promise.resolve()
      .then(() => window.pdv.historicoProduto.buscar(prod.remote_id, 6))
      .catch(() => null)
      .then((r) => {
        if (_histDev !== h) return;
        if (r == null) h.semConexao = true;
        else h.linhas = r.map(HistoricoDevolucao.normalizar);
        const aberto = document.getElementById('modal-overlay')?.classList.contains('open');
        if (aberto && document.getElementById('hist-dev')) _renderHistoricoDevolucao();
      });
  }

  function _renderHistoricoDevolucao() {
    const h = _histDev;
    if (!h) return;
    const item = cart.find(i => i.produto_id === h.produtoId && i.devolucao);
    const corpo = HistoricoDevolucao.html(h.linhas, {
      semConexao: h.semConexao,
      precoAtual: item ? item.preco_unitario : null,
      acao: (preco) => `PDV._usarPrecoHistorico(${Number(preco)})`,
    });
    Modal.open(`
<div id="hist-dev" style="max-height:58vh;overflow:auto">${corpo}</div>
<div class="modal-actions" style="margin-top:14px">
  <button class="btn btn-primary" onclick="PDV._fecharHistoricoDevolucao()">↵ OK</button>
</div>`, '🔎 Últimas vendas deste produto', h.nome);
    const caixa = document.querySelector('#modal-container .modal');
    if (caixa) { caixa.style.maxWidth = '880px'; caixa.style.width = '880px'; }
  }

  function _fecharHistoricoDevolucao() {
    _histDev = null;
    Modal.close();
    setTimeout(() => {
      const s = document.getElementById('pdv-search');
      if (s) { s.focus(); s.select(); }
    }, 100);
  }

  /** Devolve pelo valor que o cliente pagou (com o desconto daquela venda). */
  function _usarPrecoHistorico(preco) {
    const h = _histDev;
    const p = Number(preco);
    if (h && Number.isFinite(p) && p > 0) {
      const item = cart.find(i => i.produto_id === h.produtoId && i.devolucao);
      if (item) {
        item.preco_unitario = p;
        item.preco_manual = true;
        item.total = item.quantidade * p;
        renderCart();
        updateTotals();
        Toast.show(`Devolução ajustada para R$ ${fmtMoney(p)} por unidade`, 'info');
      }
    }
    _fecharHistoricoDevolucao();
  }

  // ─── Carrinho ─────────────────────────────────────────────────
  function addToCartConfirmado(produto, quantidade, precoUnitario, eDevolucao = false, origemSugestao = null) {
    const precoTabela = produto.preco_venda;
    const emPromo = !eDevolucao && promocaoVigente(produto);
    const precoPromo = emPromo ? Number(produto.preco_promocional) : null;
    // Vendedor digitou um preço diferente tanto do de tabela quanto do
    // promocional — é uma decisão dele, a troca de forma de pagamento não
    // deve sobrescrever depois.
    const precoManual = Math.abs(precoUnitario - precoTabela) > 0.004 &&
      (precoPromo == null || Math.abs(precoUnitario - precoPromo) > 0.004);

    const existing = cart.find(i => i.produto_id === produto.id);
    if (existing) {
      // A origem é do PRIMEIRO lancamento e nao muda depois. Quem buscou o
      // produto e so entao clicou na sugestao para somar uma unidade nao
      // fez uma venda sugerida; sobrescrever aqui inflaria a medicao.
      const novaQty = existing.quantidade + quantidade;
      existing.quantidade = novaQty;
      existing.preco_unitario = precoUnitario;
      existing.preco_manual = precoManual;
      existing.total = novaQty * precoUnitario;
      if (novaQty === 0) cart.splice(cart.indexOf(existing), 1);
    } else {
      cart.push({
        produto_id: produto.id,
        // O servidor fala em uuid do Supabase; o id acima é o local. O
        // Compre Junto precisa mandar o remoto, e resolver isso na hora de
        // perguntar custaria uma ida ao banco por tecla.
        produto_remote_id: produto.remote_id || null,
        // `compre_junto` quando o vendedor clicou na sugestao. Null quando
        // ele mesmo buscou — e null é a verdade, nao um valor que falta.
        origem_sugestao: origemSugestao,
        produto_nome: produto.nome,
        produto_sku: produto.sku,
        emoji: produto.emoji || '📦',
        quantidade,
        preco_unitario: precoUnitario,
        preco_custo: produto.preco_custo || 0,
        preco_tabela: precoTabela,
        preco_promocional: precoPromo,
        em_promocao: emPromo,
        preco_manual: precoManual,
        desconto: 0,
        total: quantidade * precoUnitario,
        estoque_max: produto.estoque,
        devolucao: eDevolucao,
        entregar: false,
      });
    }
    if (eDevolucao) Toast.show(`Devolução de ${Math.abs(quantidade)} un. adicionada`, 'info');
    _aplicarPrecoPorFormaPagamento();
    renderCart();
    updateTotals();
  }

  function toggleEntregar(produtoId) {
    const item = cart.find(i => i.produto_id === produtoId);
    if (!item || item.devolucao) return;
    // Avisar sobre cliente ao ATIVAR entrega (não ao desativar)
    if (!item.entregar && !selectedClient) {
      Toast.show('Selecione um cliente antes de marcar entrega', 'warning');
      openClientSearch();
      return;
    }
    item.entregar = !item.entregar;
    renderCart();
    _atualizarBadgeEntregas();
  }

  function _itensParaEntrega() {
    return cart.filter(i => i.entregar && !i.devolucao);
  }

  function _atualizarBadgeEntregas() {
    const n = _itensParaEntrega().length;
    const badge = document.getElementById('pdv-entrega-badge');
    if (badge) {
      badge.style.display = n > 0 ? 'inline-flex' : 'none';
      badge.textContent = `🚚 ${n} item${n !== 1 ? 's' : ''} para entrega`;
    }
  }

  function addToCart(produto) {
    selecionarProduto(produto);
  }

  async function changeQty(produtoId, delta) {
    const item = cart.find(i => i.produto_id === produtoId);
    if (!item) return;
    const novaQty = item.quantidade + delta;
    // DEVOLUÇÃO tem quantidade negativa (-10): o "+" leva a -9, o "−" a -11,
    // como o número na tela. Antes qualquer clique dava "≤ 0" e o item sumia.
    // Chegar a zero tira o item; devolução não vira venda pelo botão, e não
    // passa pela conferência de estoque (o produto está VOLTANDO).
    if (item.devolucao) {
      if (novaQty >= 0) { removeItem(produtoId); return; }
      item.quantidade = novaQty;
      item.total = novaQty * item.preco_unitario;
      renderCart();
      updateTotals();
      return;
    }
    if (novaQty <= 0) { removeItem(produtoId); return; }
    const permiteNegativo = await window.pdv.config.get('config.vender_estoque_negativo') === true;
    if (!permiteNegativo && novaQty > item.estoque_max) {
      Toast.show(`Sem estoque suficiente. Disponível: ${item.estoque_max}`, 'warning');
      return;
    }
    item.quantidade = novaQty;
    item.total = novaQty * item.preco_unitario;
    renderCart();
    updateTotals();
  }

  // ─── Observação do pedido (impressa no comprovante/orçamento) ────
  // ─── ⭐ Incentivos ao vendedor (1.22) ─────────────────────────────
  //
  // O sistema diz quais produtos rendem algo a quem vende (ficha do produto
  // ou plano em Comercial → Incentivos). Aqui eles ganham a ⭐ com o valor na
  // busca e no carrinho, a aba "Incentivos" lista tudo com o placar do mês,
  // e o total mostra quanto a venda rende. Sem rede, nada muda: sem estrela.
  async function _carregarIncentivos() {
    const api = window.pdv.incentivos;
    if (!api) return;
    const r = await api.buscar().catch(() => null);
    if (!r) return;   // offline: mantém o que já tinha
    _incentivos = Incentivos.mapaDe(r.incentivos);
    _placarIncentivos = r.placar || [];
    const btn = document.getElementById('btn-incentivos');
    if (btn) btn.style.display = _incentivos.size ? '' : 'none';
    if (cart.length) { renderCart(); updateTotals(); }
  }

  function _seloIncentivo(remoteId) {
    const inc = remoteId ? _incentivos.get(remoteId) : null;
    if (!inc) return '';
    const titulo = `Incentivo ao vendedor: ${Incentivos.rotulo(inc)}${inc.tipo === 'fixo_unidade' ? ' por unidade' : ' do valor do item'}`
      + `${inc.plano_nome ? ' · ' + inc.plano_nome : ''}${inc.so_vendedores ? ' · só para alguns vendedores' : ''}`;
    return ` <span title="${titulo.replace(/"/g, '&quot;')}" style="display:inline-block;font-size:10px;font-weight:700;padding:1px 5px;border-radius:4px;background:#fef3c7;color:#92400e;border:1px solid #fcd34d;white-space:nowrap">⭐ ${Incentivos.rotulo(inc)}</span>`;
  }

  function _atualizarIncentivoTotal() {
    const el = document.getElementById('pdv-incentivo-total');
    if (!el) return;
    const ganho = _incentivos.size ? Incentivos.ganhoDaVenda(cart, _incentivos, vendedorAtual?.id) : 0;
    el.style.display = ganho > 0 ? 'block' : 'none';
    el.textContent = ganho > 0 ? `⭐ +${Incentivos.brl(ganho)} ao vendedor` : '';
  }

  async function abrirIncentivos() {
    await _carregarIncentivos();
    const lista = Incentivos.ordenar([..._incentivos.values()]);
    if (!lista.length) { Toast.show('Nenhum produto com incentivo agora', 'info'); return; }
    // O que dá para vender daqui: só o que este caixa tem no catálogo.
    const locais = await window.pdv.produtos.porRemoteIds(lista.map(i => i.produto_id)).catch(() => []);
    const porRemote = new Map((locais || []).map(p => [p.remote_id, p]));
    const esc = (t) => String(t ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    const fmtQtd = (n) => Number(n).toLocaleString('pt-BR', { maximumFractionDigits: 2 });

    const cards = lista.map(i => {
      const p = porRemote.get(i.produto_id);
      const estoque = Number(p?.estoque ?? i.estoque ?? 0);
      const preco = Number(p?.preco_venda ?? i.preco_venda ?? 0);
      const valor = Incentivos.rotulo(i).replace(/^\+/, '');
      const meta = [
        i.sku ? `<span style="font-family:monospace">${esc(i.sku)}</span>` : '',
        `R$ ${fmtMoney(preco)}`,
        `<span style="color:${estoque > 0 ? 'var(--green)' : 'var(--red)'};font-weight:600">${estoque > 0 ? fmtQtd(estoque) + ' em estoque' : 'sem estoque'}</span>`,
        i.valido_ate ? `até ${i.valido_ate.split('-').reverse().join('/')}` : '',
      ].filter(Boolean).join('<span style="opacity:.5"> · </span>');
      const plano = i.plano_nome
        ? `<span style="display:inline-block;margin-top:4px;font-size:10px;padding:1px 6px;border-radius:4px;background:var(--bg3);color:var(--text3)">${esc(i.plano_nome)}${i.so_vendedores ? ' · só participantes' : ''}</span>`
        : '';
      return `
<div class="inc-card" data-busca="${esc(((p?.nome || i.nome) + ' ' + (i.sku || '')).toLowerCase())}"
  style="display:flex;align-items:center;gap:12px;padding:10px 12px;border:1px solid var(--border);border-radius:10px;background:var(--bg2)">
  <div style="flex:1;min-width:0">
    <div style="font-size:13px;font-weight:600;line-height:1.3;color:var(--text)">${esc(p?.nome || i.nome)}</div>
    <div style="font-size:11px;color:var(--text3);margin-top:2px">${meta}</div>
    ${plano}
  </div>
  <div style="text-align:center;flex-shrink:0;background:#fef3c7;border:1px solid #fcd34d;border-radius:8px;padding:4px 10px;min-width:84px">
    <div style="font-size:15px;font-weight:800;color:#b45309;white-space:nowrap">⭐ ${valor}</div>
    <div style="font-size:10px;color:#92400e">${i.tipo === 'fixo_unidade' ? 'por unidade' : 'do valor do item'}</div>
  </div>
  <div style="flex-shrink:0;width:104px;text-align:right">${p
    ? `<button class="btn btn-primary btn-sm" style="width:100%" onclick="PDV._adicionarIncentivo('${p.id}')">+ Adicionar</button>`
    : '<span style="font-size:10px;color:var(--text3)">fora deste caixa</span>'}</div>
</div>`;
    }).join('');

    const medalhas = ['🥇', '🥈', '🥉'];
    const placar = _placarIncentivos.length
      ? _placarIncentivos.map((p, k) => `
<span style="display:inline-flex;align-items:center;gap:6px;background:var(--bg2);border:1px solid #fde68a;border-radius:999px;padding:3px 10px;font-size:12px;white-space:nowrap">
  ${medalhas[k] || (k + 1) + 'º'} ${esc(p.vendedor_nome)} <strong style="color:#b45309">${Incentivos.brl(p.total)}</strong>
</span>`).join('')
      : '<span style="font-size:12px;color:var(--text3)">Ninguém pontuou ainda este mês. A primeira venda com ⭐ abre o placar.</span>';

    Modal.open(`
<p style="font-size:12px;color:var(--text2);margin:0 0 12px">Vendendo estes produtos você ganha o valor indicado. Vale a venda concluída com o seu código.</p>
<div style="background:#fffbeb;border:1px solid #fde68a;border-radius:10px;padding:8px 12px;margin-bottom:12px;display:flex;align-items:center;gap:8px;flex-wrap:wrap">
  <span style="font-size:11px;font-weight:700;color:#92400e;margin-right:4px">🏆 PLACAR DO MÊS</span>
  ${placar}
</div>
${lista.length > 6 ? `<input class="input" id="inc-filtro" placeholder="Filtrar por nome ou código…" style="margin-bottom:10px"
  oninput="document.querySelectorAll('.inc-card').forEach(c => { c.style.display = c.dataset.busca.includes(this.value.trim().toLowerCase()) ? 'flex' : 'none' })">` : ''}
<div style="display:flex;flex-direction:column;gap:8px;max-height:52vh;overflow-y:auto;padding-right:2px">${cards}</div>
<div class="modal-actions"><button class="btn btn-ghost" onclick="Modal.close()">Fechar</button></div>`, '⭐ Incentivos ao vendedor');
    // Esta janela precisa de mais largura que o padrão (560px) para o nome
    // do produto caber numa linha. O próximo Modal.open recria o elemento.
    const caixa = document.querySelector('#modal-container .modal');
    if (caixa) { caixa.style.width = 'min(720px, 94vw)'; caixa.style.maxWidth = 'none'; }
  }

  async function _adicionarIncentivo(produtoId) {
    Modal.close();
    await adicionarSugestao(produtoId, 'incentivo');
  }

  // Catálogo visual (1.20): sem segundo monitor, abre direto a janela no
  // caixa; com ele, pergunta onde mostrar.
  async function abrirCatalogo() {
    const api = window.pdv.catalogo;
    if (!api) { Toast.show('Atualize o PDV para usar o catálogo visual', 'warning'); return; }
    const st = await api.status().catch(() => ({ temSegundoMonitor: false, noCliente: false }));
    if (!st.temSegundoMonitor) { await api.abrir(); return; }
    Modal.open(`
<p style="font-size:13px;color:var(--text2);margin:0 0 12px">Onde mostrar o catálogo?</p>
<div style="display:grid;gap:8px">
  <button class="btn btn-primary" onclick="PDV._catalogoAqui()">🖥 Aqui no caixa</button>
  <button class="btn btn-ghost" onclick="PDV._catalogoNoCliente(${st.noCliente ? 'false' : 'true'})">
    ${st.noCliente ? '✕ Tirar do monitor do cliente' : '👀 No monitor do cliente (toque)'}
  </button>
</div>
<div class="modal-actions"><button class="btn btn-ghost" onclick="Modal.close()">Fechar</button></div>`, 'Catálogo visual');
  }

  async function _catalogoAqui() {
    Modal.close();
    await window.pdv.catalogo.abrir();
  }

  async function _catalogoNoCliente(ligar) {
    Modal.close();
    const r = await window.pdv.catalogo.noCliente(ligar).catch(e => ({ ok: false, erro: e.message }));
    if (!r?.ok) Toast.show(r?.erro || 'Não foi possível abrir no monitor do cliente', 'error');
    else Toast.show(ligar ? 'Catálogo no monitor do cliente' : 'Catálogo retirado do monitor do cliente', 'info');
  }

  function abrirObservacao() {
    Modal.open(`
<textarea class="input" id="pdv-obs-texto" rows="3" maxlength="300"
  placeholder="Ex: ligar para (21) 99999-8888 antes de entregar"
  style="width:100%;resize:vertical;font-size:13px;font-family:inherit"
  onkeydown="if(event.key==='Enter' && event.ctrlKey) PDV._salvarObservacao()"
>${pedidoObservacao || ''}</textarea>
<div class="modal-actions">
  <button class="btn btn-ghost" onclick="Modal.close()">Cancelar</button>
  <button class="btn btn-primary" onclick="PDV._salvarObservacao()">Salvar</button>
</div>`, 'Observação do pedido');
    setTimeout(() => document.getElementById('pdv-obs-texto')?.focus(), 80);
  }

  function _salvarObservacao() {
    pedidoObservacao = document.getElementById('pdv-obs-texto')?.value.trim() || '';
    Modal.close();
    _atualizarBotaoObservacao();
    Toast.show(pedidoObservacao ? 'Observação salva' : 'Observação removida', 'info');
  }

  function _atualizarBotaoObservacao() {
    const btn = document.getElementById('btn-obs');
    if (!btn) return;
    btn.classList.toggle('has-obs', !!pedidoObservacao);
    btn.title = pedidoObservacao ? `Observação: ${pedidoObservacao}` : 'Observação do pedido';
  }

  function removeItem(produtoId) {
    cart = cart.filter(i => i.produto_id !== produtoId);
    renderCart();
    updateTotals();
  }

  // Limpar carrinho apaga o atendimento inteiro sem volta — confirma antes
  // quando há algo a perder, pra não ser um clique acidental (era um dos
  // botõezinhos sem legenda ao lado de "Colocar em espera").
  async function _confirmarLimparCarrinho() {
    if (cart.length > 0) {
      const ok = await window.pdv.dialog.confirm('Limpar o carrinho? Todos os itens desse atendimento serão perdidos.');
      if (!ok) return;
    }
    clearCart();
  }

  function clearCart() {
    // LIMPAR A TELA é mais do que esvaziar o carrinho: tira cliente,
    // vendedor, desconto, observacao e entrega junto. A condicao antiga
    // olhava so o carrinho, entao com o carrinho vazio e um cliente
    // selecionado — ou um desconto digitado — a tecla F8 nao fazia nada e
    // parecia quebrada. Nao havia o que limpar segundo o codigo; havia
    // segundo o operador.
    const descontoDigitado = Number(document.getElementById('pdv-desconto')?.value || 0) !== 0;
    const temAlgoALimpar = cart.length > 0 || modoEdicao || selectedClient || vendedorAtual
      || dadosEntrega || pedidoObservacao || descontoDigitado;
    if (!temAlgoALimpar) return;
    cart = [];
    // Dispensar é "nesta venda, nao". Na proxima a sugestao volta.
    _dispensadas = new Set();
    selectedClient = null;
    vendedorAtual = null;
    dadosEntrega = null;
    modoEdicao = null;
    payMethod = 'dinheiro';
    devolucaoModo = null;
    // Carrinho novo, ninguem disse ainda como paga: volta a cobrar o cheio.
    formaEscolhida = false;
    semPromocao = false;
    payParcelas = 1;
    payComposicao = [];
    valorPago = 0;
    pedidoObservacao = '';
    _atualizarBotaoObservacao();
    const banner = document.getElementById('pdv-edicao-banner');
    if (banner) banner.style.display = 'none';
    document.getElementById('pdv-desconto').value = 0;
    const elDescTipo = document.getElementById('pdv-desconto-tipo');
    if (elDescTipo) elDescTipo.value = 'valor';
    const imgWrap = document.getElementById('pdv-produto-img');
    if (imgWrap) imgWrap.style.display = 'none';
    window.pdv.telaCliente?.idle();
    renderCart();
    updateTotals();
    renderClientBar();
  }

  // ─── Vendas em espera (pausar atendimento sem perder o pedido) ────
  function _snapshotEspera(label, numero) {
    return {
      id: 'espera_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7),
      numero, label,
      cart: JSON.parse(JSON.stringify(cart)),
      selectedClient, vendedorAtual, dadosEntrega, payMethod, payParcelas, payComposicao,
      // Guardado junto com a forma: sem ele, o atendimento que voltasse do
      // espera nao saberia se o preco do carrinho ja e o da forma escolhida.
      formaEscolhida,
      semPromocao,
      valorPago, modoEdicao,
      observacao: pedidoObservacao,
      desconto: getDesconto(),
      criadoEm: new Date().toISOString(),
    };
  }

  async function _persistirEsperas() {
    try { await window.pdv.config.set('pdv.vendasEmEspera', vendasEmEspera); } catch {}
  }

  async function carregarEsperas() {
    try { vendasEmEspera = (await window.pdv.config.get('pdv.vendasEmEspera')) || []; } catch { vendasEmEspera = []; }
    renderEspera();
  }

  async function colocarEmEspera(silencioso = false) {
    if (cart.length === 0) {
      if (!silencioso) Toast.show('Carrinho vazio — nada para colocar em espera', 'warning');
      return;
    }
    const numero = vendasEmEspera.reduce((max, v) => Math.max(max, v.numero || 0), 0) + 1;
    vendasEmEspera.push(_snapshotEspera(`Atendimento ${numero}`, numero));
    await _persistirEsperas();
    clearCart();
    renderEspera();
    if (!silencioso) Toast.show('Atendimento colocado em espera', 'info');
  }

  function renderEspera() {
    const bar = document.getElementById('pdv-espera-bar');
    if (!bar) return;
    if (vendasEmEspera.length === 0) { bar.style.display = 'none'; bar.innerHTML = ''; return; }
    bar.style.display = 'flex';
    bar.innerHTML = `<span class="pdv-espera-label">⏸ Em espera</span>` + vendasEmEspera.map(v => `
      <span class="pdv-espera-chip" onclick="PDV.retomarEspera('${v.id}')" title="Retomar ${v.label}">
        ${v.label}${v.selectedClient ? ' · ' + v.selectedClient.nome.split(' ')[0] : ''}
        <span class="x" onclick="event.stopPropagation();PDV.descartarEspera('${v.id}')" title="Descartar">✕</span>
      </span>`).join('');
  }

  async function retomarEspera(id) {
    const v = vendasEmEspera.find(x => x.id === id);
    if (!v) return;
    // Guarda o atendimento atual em espera também, se houver, em vez de perdê-lo
    if (cart.length > 0) await colocarEmEspera(true);
    vendasEmEspera = vendasEmEspera.filter(x => x.id !== id);
    await _persistirEsperas();

    cart = v.cart || [];
    selectedClient = v.selectedClient || null;
    vendedorAtual = v.vendedorAtual || null;
    dadosEntrega = v.dadosEntrega || null;
    payMethod = v.payMethod || 'dinheiro';
    // ATENDIMENTO EM ESPERA NAO FOI PAGO. Ele parou antes do pagamento, entao
    // volta como parou: cobrando o cheio, ate alguem escolher a forma. Herdar
    // `true` aqui devolveria o atendimento ja com o desconto dado.
    formaEscolhida = v.formaEscolhida === true;
    semPromocao = v.semPromocao === true;
    // Venda em espera guardada antes deste campo volta como a vista, que é o
    // que ela era: o PDV nao tinha como registrar outra coisa.
    payParcelas = v.payParcelas || 1;
    payComposicao = Array.isArray(v.payComposicao) ? v.payComposicao : [];
    valorPago = v.valorPago || 0;
    modoEdicao = v.modoEdicao || null;
    pedidoObservacao = v.observacao || '';
    _atualizarBotaoObservacao();

    const elDesc = document.getElementById('pdv-desconto');
    if (elDesc) elDesc.value = v.desconto || 0;

    const banner = document.getElementById('pdv-edicao-banner');
    const label  = document.getElementById('pdv-edicao-label');
    if (modoEdicao) {
      if (banner) banner.style.display = 'flex';
      if (label)  label.textContent = `✏️ Editando Venda #${modoEdicao.numero}`;
    } else if (banner) {
      banner.style.display = 'none';
    }

    renderCart();
    updateTotals();
    renderClientBar();
    renderEspera();
    Toast.show(`${v.label} retomado`, 'success');
  }

  async function descartarEspera(id) {
    const v = vendasEmEspera.find(x => x.id === id);
    if (!v) return;
    const ok = await window.pdv.dialog.confirm(`Descartar "${v.label}"? Os itens desse atendimento serão perdidos.`);
    if (!ok) return;
    vendasEmEspera = vendasEmEspera.filter(x => x.id !== id);
    await _persistirEsperas();
    renderEspera();
  }

  function renderCart() {
    const el = document.getElementById('pdv-cart');
    if (!el) return;
    renderSugestoes();
    if (window.MODO_SIMPLES) { _renderCartSimples(el); _atualizarBadgeEntregas(); return; }
    if (cart.length === 0) {
      el.innerHTML = `<div class="empty-state" style="padding:30px 0">
        <div class="icon">🛒</div><h3>Carrinho vazio</h3>
        <p>Busque ou escaneie um produto para começar</p></div>`;
      _atualizarBadgeEntregas();
      return;
    }
    el.innerHTML = cart.map(item => `
      <div class="cart-item ${item.entregar ? 'cart-item-entrega' : ''}"
        ${!item.devolucao ? `onclick="PDV.abrirEditarItem('${item.produto_id}')" style="cursor:pointer" title="Clique para editar quantidade, preço e desconto"` : ''}>
        <div class="cart-emoji">${item.emoji}</div>
        <div class="cart-info">
          <div class="cart-name">${item.produto_nome}${item.devolucao ? ' <span style="color:var(--red);font-size:10px">DEV</span>' : ''}${item.em_promocao && !item.preco_manual && !semPromocao ? ' <span style="color:var(--accent);font-size:10px">🏷️ PROMOÇÃO</span>' : ''}${item.devolucao ? '' : _seloIncentivo(item.produto_remote_id)}</div>
          <div class="cart-unit">R$ ${fmtMoney(item.preco_unitario)} × ${item.quantidade}</div>
        </div>
        <div class="cart-qty">
          <button class="qty-btn" onclick="event.stopPropagation();PDV.changeQty('${item.produto_id}',-1)">−</button>
          <span class="qty-num">${item.quantidade}</span>
          <button class="qty-btn" onclick="event.stopPropagation();PDV.changeQty('${item.produto_id}',1)">+</button>
        </div>
        <div class="cart-price">R$ ${fmtMoney(item.total)}</div>
        ${!item.devolucao ? `
        <button class="qty-btn ${item.entregar ? 'entrega-ativo' : ''}"
          title="${item.entregar ? 'Remover entrega' : 'Marcar para entrega'}"
          onclick="event.stopPropagation();PDV.toggleEntregar('${item.produto_id}')"
          style="width:28px;height:28px;font-size:13px">🚚</button>` : ''}
        <button class="remove-btn" onclick="event.stopPropagation();PDV.removeItem('${item.produto_id}')">✕</button>
      </div>`).join('');
    _atualizarBadgeEntregas();
  }

  // ─── Editar item do carrinho (quantidade / preço / desconto) ──────
  //
  // O vendedor clica na linha do carrinho e resolve ali o que antes exigia
  // apagar o item e lançar de novo: a quantidade ("não quero 10 parafusos,
  // quero 150"), o preço e o desconto.
  //
  // O modal também RESPONDE a pergunta que obrigava a procurar o produto
  // outra vez na busca — quanto sai à vista, quanto é o cheio, quanto está
  // sendo cobrado e quanto dá a linha inteira. Num orçamento de dez itens,
  // achar de novo o produto pelo código custava mais que a conta.
  //
  // Custo e markup só aparecem para quem tem `ver_lucro_margem`, a mesma
  // permissão que governa esses números no resto do PDV.
  //
  // Devolução não abre este modal: a linha do carrinho só chama para venda.

  let _edicaoItem = null;   // { produtoId, permiteEstoqueNegativo } com o modal aberto

  // Núcleo da edição, sem DOM: recebe o item e o que foi digitado, devolve a
  // linha nova ou a recusa.
  //
  // O desconto da linha é acumulado POR UNIDADE. Guardá-lo como total, como
  // era antes, fazia com que mudar a quantidade depois de dar desconto
  // deixasse no pedido um desconto calculado para a quantidade antiga.
  function calcularEdicaoItem({ item, novoPreco, novaQuantidade, permiteEstoqueNegativo = false }) {
    if (!item) return { ok: false, erro: 'Item não encontrado' };
    const preco = Number(novoPreco);
    const qtd = Number(novaQuantidade);
    if (!isFinite(preco) || preco < 0) return { ok: false, erro: 'Preço inválido' };
    if (!isFinite(qtd) || qtd <= 0) {
      return { ok: false, erro: 'Quantidade inválida — para tirar o item, use o ✕ da linha' };
    }
    const estoque = Number(item.estoque_max);
    if (!permiteEstoqueNegativo && isFinite(estoque) && qtd > estoque) {
      return { ok: false, erro: `Sem estoque suficiente. Disponível: ${estoque}` };
    }

    const qtdAntes = Number(item.quantidade) || 0;
    const precoAntes = Number(item.preco_unitario) || 0;
    const mudouPreco = Math.abs(preco - precoAntes) > 0.004;
    const precoFinal = mudouPreco ? preco : precoAntes;

    const descontoUnitAntes = qtdAntes > 0 ? (Number(item.desconto) || 0) / qtdAntes : 0;
    const descontoUnit = Math.max(0, descontoUnitAntes + (precoAntes - precoFinal));

    return {
      ok: true,
      quantidade: qtd,
      preco_unitario: precoFinal,
      total: qtd * precoFinal,
      desconto: Math.round(descontoUnit * qtd * 100) / 100,
      // Preço mexido na mão não deve ser sobrescrito pela troca de forma de
      // pagamento — e quem já era manual continua sendo.
      preco_manual: item.preco_manual === true || mudouPreco,
    };
  }

  // Markup = lucro / custo (mesma conta do painel de saúde da venda).
  // Sem custo cadastrado não há markup — e `null` diz isso melhor que 0.
  function markupDoItem(precoUnitario, precoCusto) {
    const custo = Number(precoCusto) || 0;
    if (custo <= 0) return null;
    return ((Number(precoUnitario) - custo) / custo) * 100;
  }

  async function abrirEditarItem(produtoId) {
    const item = cart.find(i => i.produto_id === produtoId);
    if (!item) return;
    const podeAlterarPreco = podePermissao('alterar_preco_venda');
    const podeDesconto = podePermissao('dar_desconto_pdv');
    const podeVerCusto = podePermissao('ver_lucro_margem');
    const permiteEstoqueNegativo =
      await window.pdv.config.get('config.vender_estoque_negativo') === true;
    _edicaoItem = { produtoId, permiteEstoqueNegativo };

    const precoTabela = Number(item.preco_tabela ?? item.preco_unitario) || 0;
    const temPromo = item.em_promocao && item.preco_promocional != null;

    Modal.open(`
<div style="margin-bottom:12px">
  <div style="font-weight:600;font-size:14px">${item.emoji || '📦'} ${item.produto_nome}</div>
  <div style="font-size:11px;color:var(--text3);margin-top:2px">
    ${item.produto_sku ? item.produto_sku + ' · ' : ''}Estoque: ${item.estoque_max}
  </div>
</div>

<div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:12px">
  <div>
    <label style="font-size:10px;text-transform:uppercase;letter-spacing:1px;color:var(--text3);display:block;margin-bottom:4px">Quantidade</label>
    <div style="display:flex;gap:4px;align-items:center">
      <button class="btn btn-ghost" style="flex:0 0 38px;padding:0;font-size:20px;line-height:1" onclick="PDV._passoQtdItem(-1)">−</button>
      <input class="input" id="ei-qtd" type="number" min="0.001" step="1" value="${item.quantidade}"
        style="flex:1;min-width:0;font-size:18px;font-weight:700;text-align:center"
        oninput="PDV._previewEdicaoItem()"
        onkeydown="if(event.key==='Enter'){event.preventDefault();PDV._salvarEdicaoItem('${produtoId}')}">
      <button class="btn btn-ghost" style="flex:0 0 38px;padding:0;font-size:20px;line-height:1" onclick="PDV._passoQtdItem(1)">+</button>
    </div>
  </div>
  <div>
    <label style="font-size:10px;text-transform:uppercase;letter-spacing:1px;color:var(--text3);display:block;margin-bottom:4px">Preço unitário (R$)</label>
    <input class="input" id="ei-preco" type="number" min="0" step="0.01" value="${Number(item.preco_unitario).toFixed(2)}"
      style="font-size:18px;font-weight:700;text-align:center;${podeAlterarPreco ? '' : 'opacity:.45;pointer-events:none'}"
      ${podeAlterarPreco ? '' : 'readonly'}
      oninput="PDV._previewEdicaoItem()"
      onkeydown="if(event.key==='Enter'){event.preventDefault();PDV._salvarEdicaoItem('${produtoId}')}">
  </div>
</div>

<div style="background:var(--bg2);border-radius:8px;padding:10px 12px;margin-bottom:12px;font-size:12px">
  <div style="display:flex;justify-content:space-between;padding:2px 0;color:var(--text3)">
    <span>Preço cheio (tabela)</span><span>R$ ${fmtMoney(precoTabela)}</span>
  </div>
  ${temPromo ? `
  <div style="display:flex;justify-content:space-between;padding:2px 0;color:var(--accent);font-weight:600">
    <span>🏷️ À vista (promoção)</span><span>R$ ${fmtMoney(item.preco_promocional)}</span>
  </div>` : ''}
  <div style="display:flex;justify-content:space-between;padding:2px 0">
    <span>Cobrando agora</span><span id="ei-cobrando" style="font-weight:700">R$ ${fmtMoney(item.preco_unitario)}</span>
  </div>
  <div id="ei-economia" style="display:none;justify-content:space-between;padding:2px 0;color:var(--green)">
    <span>Desconto nesta linha</span><span id="ei-economia-valor"></span>
  </div>
  <div style="display:flex;justify-content:space-between;padding:6px 0 0;margin-top:4px;border-top:1px solid var(--border)">
    <span>Total da linha</span><span id="ei-total" style="font-weight:700;font-size:14px">R$ ${fmtMoney(item.total)}</span>
  </div>
  ${podeVerCusto ? `
  <div id="ei-margem" style="margin-top:6px;padding-top:6px;border-top:1px solid var(--border);color:var(--text3);font-size:11px"></div>` : ''}
</div>

<div id="ei-aviso" style="display:none;font-size:11px;color:var(--orange,#e08a2e);margin-bottom:10px"></div>

${podeDesconto ? `
<div style="margin-bottom:14px;padding:10px;background:var(--bg2);border-radius:8px">
  <label style="font-size:10px;text-transform:uppercase;letter-spacing:1px;color:var(--text3);display:block;margin-bottom:6px">Aplicar desconto sobre o preço acima</label>
  <div style="display:flex;gap:8px">
    <input class="input" id="ei-desc-valor" type="number" min="0" step="0.01" value="0" style="flex:1" placeholder="0,00"
      onkeydown="if(event.key==='Enter'){event.preventDefault();PDV._aplicarDescontoItem()}">
    <select class="input" id="ei-desc-tipo" style="width:64px">
      <option value="valor">R$</option>
      <option value="pct">%</option>
    </select>
    <button class="btn btn-ghost btn-sm" onclick="PDV._aplicarDescontoItem()">Aplicar</button>
  </div>
</div>` : (podeAlterarPreco ? '' : `
<div style="font-size:11px;color:var(--text3);margin-bottom:14px">Sem permissão para alterar preço ou dar desconto neste item.</div>`)}
<div class="modal-actions">
  <button class="btn btn-ghost" onclick="Modal.close()">Cancelar</button>
  <button class="btn btn-primary" onclick="PDV._salvarEdicaoItem('${produtoId}')">Salvar</button>
</div>`, 'Editar item do carrinho');

    _previewEdicaoItem();
    setTimeout(() => {
      const campo = document.getElementById('ei-qtd');
      campo?.focus();
      campo?.select();
    }, 80);
  }

  // Os números do painel acompanham o que está sendo digitado. Sem isto o
  // vendedor só descobriria o total da linha depois de salvar.
  function _previewEdicaoItem() {
    if (!_edicaoItem) return;
    const item = cart.find(i => i.produto_id === _edicaoItem.produtoId);
    if (!item) return;
    const preco = parseFloat(document.getElementById('ei-preco')?.value);
    const qtd = parseFloat(document.getElementById('ei-qtd')?.value);
    const precoOk = isFinite(preco) && preco >= 0 ? preco : 0;
    const qtdOk = isFinite(qtd) && qtd > 0 ? qtd : 0;
    const precoTabela = Number(item.preco_tabela ?? item.preco_unitario) || 0;

    const elCobrando = document.getElementById('ei-cobrando');
    if (elCobrando) elCobrando.textContent = `R$ ${fmtMoney(precoOk)}`;
    const elTotal = document.getElementById('ei-total');
    if (elTotal) elTotal.textContent = `R$ ${fmtMoney(precoOk * qtdOk)}`;

    const economia = (precoTabela - precoOk) * qtdOk;
    const elEco = document.getElementById('ei-economia');
    if (elEco) {
      elEco.style.display = economia > 0.004 ? 'flex' : 'none';
      const elEcoValor = document.getElementById('ei-economia-valor');
      if (elEcoValor) elEcoValor.textContent = `- R$ ${fmtMoney(economia)}`;
    }

    const elMargem = document.getElementById('ei-margem');
    if (elMargem) {
      const markup = markupDoItem(precoOk, item.preco_custo);
      elMargem.textContent = markup === null
        ? 'Custo não cadastrado — sem markup para calcular'
        : `Custo R$ ${fmtMoney(item.preco_custo)} · Markup ${markup.toFixed(1)}%`
          + ` · Lucro R$ ${fmtMoney((precoOk - (Number(item.preco_custo) || 0)) * qtdOk)}`;
    }

    // Aviso, não bloqueio: quem decide se a venda passa do estoque é o Salvar.
    const elAviso = document.getElementById('ei-aviso');
    if (elAviso) {
      const estoque = Number(item.estoque_max);
      const estoura = !_edicaoItem.permiteEstoqueNegativo && isFinite(estoque) && qtdOk > estoque;
      elAviso.style.display = estoura ? 'block' : 'none';
      if (estoura) elAviso.textContent = `⚠️ Estoque disponível: ${estoque}`;
    }
  }

  function _passoQtdItem(delta) {
    const campo = document.getElementById('ei-qtd');
    if (!campo) return;
    const atual = parseFloat(campo.value);
    const base = isFinite(atual) ? atual : 0;
    campo.value = Math.max(0.001, Math.round((base + delta) * 1000) / 1000);
    _previewEdicaoItem();
  }

  function _aplicarDescontoItem() {
    const base = parseFloat(document.getElementById('ei-preco')?.value) || 0;
    const valor = parseFloat(document.getElementById('ei-desc-valor')?.value) || 0;
    const tipo = document.getElementById('ei-desc-tipo')?.value || 'valor';
    const desconto = tipo === 'pct' ? base * (valor / 100) : valor;
    const campoPreco = document.getElementById('ei-preco');
    if (campoPreco) campoPreco.value = Math.max(0, base - desconto).toFixed(2);
    _previewEdicaoItem();
  }

  function _salvarEdicaoItem(produtoId) {
    const item = cart.find(i => i.produto_id === produtoId);
    if (!item) return;
    const novo = calcularEdicaoItem({
      item,
      novoPreco: parseFloat(document.getElementById('ei-preco')?.value),
      novaQuantidade: parseFloat(document.getElementById('ei-qtd')?.value),
      permiteEstoqueNegativo: _edicaoItem?.permiteEstoqueNegativo === true,
    });
    if (!novo.ok) { Toast.show(novo.erro, 'warning'); return; }

    item.quantidade = novo.quantidade;
    item.preco_unitario = novo.preco_unitario;
    item.total = novo.total;
    item.desconto = novo.desconto;
    item.preco_manual = novo.preco_manual;

    _edicaoItem = null;
    Modal.close();
    renderCart();
    updateTotals();
    Toast.show('Item atualizado', 'success');
  }

  // ─── Produtos similares ───────────────────────────────────────
  //
  // O gestor agrupa no cadastro os produtos que sao o MESMO item de marcas
  // diferentes (`produtos.grupo_similar`). Quando o vendedor escolhe um deles
  // PELA LISTA DA BUSCA, o PDV mostra as marcas antes de lancar: "disjuntor
  // mono 32A" sem marca nao é um produto, é uma prateleira.
  //
  // LEITOR E SKU NAO PASSAM POR AQUI. Quem bipou o codigo de barras ou digitou
  // o SKU ja disse qual marca quer; parar o caixa nesse caso so atrasaria.
  // Como aqui a busca é um campo so (diferente do web, que tem entrada
  // separada), a distincao é feita pelo TERMO: se ele é exatamente o EAN ou o
  // SKU do produto, a marca ja foi identificada.
  //
  // O modal NUNCA segura a venda. Grupo de um produto so, consulta vazia ou
  // erro: segue direto com o que o vendedor escolheu.
  let _similares = null;   // { opcoes, idx } enquanto o modal esta aberto

  function _termoIdentificaMarca(produto, termo) {
    const t = String(termo || '').trim().toLowerCase();
    if (!t) return false;
    const ean = String(produto.ean || '').trim().toLowerCase();
    const sku = String(produto.sku || '').trim().toLowerCase();
    return (!!ean && t === ean) || (!!sku && t === sku);
  }

  async function escolherDaLista(produto) {
    if (!produto) return;
    const termo = document.getElementById('pdv-search')?.value || '';
    if (!produto.grupo_similar || _termoIdentificaMarca(produto, termo)) {
      selecionarProduto(produto);
      return;
    }

    let opcoes = [];
    try {
      opcoes = await window.pdv.produtos.similares(produto.grupo_similar) || [];
    } catch (err) {
      console.warn('[SIMILARES] falha ao consultar:', err.message);
      selecionarProduto(produto);
      return;
    }
    // Menos de dois é "nao ha escolha a fazer".
    if (opcoes.length < 2) { selecionarProduto(produto); return; }
    if (!opcoes.some(o => o.id === produto.id)) opcoes.unshift(produto);

    document.getElementById('pdv-results').style.display = 'none';
    _similares = { opcoes, idx: Math.max(0, opcoes.findIndex(o => o.id === produto.id)) };
    _abrirModalSimilares();
  }

  function _abrirModalSimilares() {
    if (!_similares) return;
    Modal.open(`
<div style="font-size:11px;color:var(--text3);margin-bottom:10px">
  ↑ ↓ para escolher · <b>Enter</b> confirma · <b>1-9</b> escolhe direto · <b>Esc</b> volta para a busca
</div>
<div id="sim-lista" style="max-height:52vh;overflow:auto">${_linhasSimilares()}</div>`,
      'Produtos similares — confira a marca');
    document.addEventListener('keydown', _onSimilaresKey, true);
    setTimeout(() => _rolarParaSimilarAtivo(), 30);
  }

  function _linhasSimilares() {
    return _similares.opcoes.map((p, i) => {
      const ativo = i === _similares.idx;
      const estoque = Number(p.estoque || 0);
      const preco = promocaoVigente(p) && _promoValeAgora()
        ? Number(p.preco_promocional) : Number(p.preco_venda || 0);
      const thumb = p.foto_url
        ? `<img src="${p.foto_url}" class="sim-foto" alt=""
             onerror="this.style.display='none';this.nextElementSibling.style.display='flex'">
           <div class="sim-foto sim-foto-fb" style="display:none">${p.emoji || '📦'}</div>`
        : `<div class="sim-foto sim-foto-fb">${p.emoji || '📦'}</div>`;
      return `<div class="sim-linha${ativo ? ' ativa' : ''}" id="sim-${i}"
        onmouseenter="PDV._realcarSimilar(${i})" onclick="PDV._confirmarSimilar(${i})">
        <div class="sim-num">${i < 9 ? i + 1 : '·'}</div>
        ${thumb}
        <div class="sim-info">
          <div class="sim-marca">${p.marca || 'sem marca'}</div>
          <div class="sim-nome">${p.nome}</div>
          <div class="sim-sku">${p.sku || '—'}</div>
        </div>
        <div class="sim-direita">
          <div class="sim-preco">R$ ${fmtMoney(preco)}</div>
          <div class="${estoque > 0 ? 'sim-estoque' : 'sim-sem-estoque'}">
            ${estoque > 0 ? `${estoque} ${p.unidade || 'UN'}` : 'Sem estoque'}
          </div>
        </div>
      </div>`;
    }).join('');
  }

  function _realcarSimilar(i) {
    if (!_similares || i === _similares.idx) return;
    _similares.idx = i;
    const lista = document.getElementById('sim-lista');
    if (lista) lista.innerHTML = _linhasSimilares();
  }

  function _rolarParaSimilarAtivo() {
    document.getElementById(`sim-${_similares?.idx ?? 0}`)
      ?.scrollIntoView({ block: 'nearest' });
  }

  function _confirmarSimilar(i) {
    const escolhido = _similares?.opcoes[i];
    _fecharSimilares();
    if (escolhido) selecionarProduto(escolhido);
  }

  function _fecharSimilares() {
    document.removeEventListener('keydown', _onSimilaresKey, true);
    _similares = null;
    Modal.close();
  }

  function _onSimilaresKey(e) {
    if (!_similares) return;
    const { opcoes, idx } = _similares;
    if (e.key === 'ArrowDown') {
      e.preventDefault(); e.stopPropagation();
      _realcarSimilar(Math.min(idx + 1, opcoes.length - 1)); _rolarParaSimilarAtivo();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault(); e.stopPropagation();
      _realcarSimilar(Math.max(idx - 1, 0)); _rolarParaSimilarAtivo();
    } else if (e.key === 'Enter') {
      e.preventDefault(); e.stopPropagation();
      _confirmarSimilar(idx);
    } else if (/^[1-9]$/.test(e.key) && opcoes[Number(e.key) - 1]) {
      e.preventDefault(); e.stopPropagation();
      _confirmarSimilar(Number(e.key) - 1);
    } else if (e.key === 'Escape') {
      e.preventDefault(); e.stopPropagation();
      _fecharSimilares();
      setTimeout(() => document.getElementById('pdv-search')?.focus(), 30);
    }
  }

  // ─── Compre Junto ─────────────────────────────────────────────
  //
  // O que os clientes costumam levar junto, calculado no servidor sobre o
  // historico da loja INTEIRA, mais o que o gestor fixou e menos o que ele
  // ocultou no cadastro. O painel local antigo via so as vendas deste
  // terminal.
  //
  // SO IDS VOLTAM DO SERVIDOR. Nome, preco, promocao e estoque saem do
  // catalogo local, com a mesma regra do resto do carrinho — senao a mesma
  // tela teria duas fontes de preco.
  //
  // RESERVA, e nao sumico: sem internet, com erro ou estouro de prazo, cai no
  // painel local em vez de desaparecer. O vendedor nao fica sem sugestao
  // quando a internet oscila. Resposta boa e VAZIA é outra coisa — significa
  // "nao ha o que sugerir", e aí o painel sai da tela mesmo.
  let _dispensadas = new Set();   // zeradas a cada venda nova
  let _compreJuntoToken = 0;

  async function renderSugestoes() {
    const wrap = document.getElementById('pdv-sugestoes-wrap');
    if (!wrap) return;
    // Devolucao nao entra: quem esta devolvendo nao esta comprando.
    const base = cart.filter(i => !i.devolucao);
    if (base.length === 0) { wrap.style.display = 'none'; return; }

    const token = ++_compreJuntoToken;
    const remoteIds = [...new Set(base.map(i => i.produto_remote_id).filter(Boolean))];
    const sugestoes = remoteIds.length
      ? await window.pdv.compreJunto.buscar(remoteIds, 10)
      : null;
    // Carrinho mudou enquanto a resposta vinha: a desta chamada ja nao vale.
    if (token !== _compreJuntoToken) return;

    if (sugestoes === null) { await _renderSugestoesLocais(); return; }
    const cards = await _montarCardsCompreJunto(sugestoes, base);
    if (cards.length === 0) { wrap.style.display = 'none'; return; }

    wrap.style.display = 'block';
    wrap.innerHTML = `
      <div class="cj-cabecalho">
        <span class="cj-titulo">💡 Ofereça também</span>
        <span class="cj-sub">o que os clientes costumam levar junto com estes itens</span>
      </div>
      <div class="cj-faixa">${cards.join('')}</div>`;
  }

  async function _montarCardsCompreJunto(sugestoes, base) {
    const visiveis = sugestoes.filter(s => !_dispensadas.has(s.produto_id));
    if (visiveis.length === 0) return [];

    const produtos = await window.pdv.produtos.porRemoteIds(visiveis.map(s => s.produto_id));
    const porRemote = new Map(produtos.map(p => [p.remote_id, p]));
    const nomeBase = new Map(base.map(i => [i.produto_remote_id, i.produto_nome]));
    // Ja no carrinho nao é sugestao: é o que o vendedor acabou de lancar.
    const noCarrinho = new Set(base.map(i => i.produto_remote_id));

    const lista = [];
    for (const s of visiveis) {
      if (noCarrinho.has(s.produto_id)) continue;
      const p = porRemote.get(s.produto_id);
      if (!p) continue;   // inativo, fora do PDV ou ainda nao sincronizado
      lista.push({ ...p, vezes: s.vezes, fixo: s.fixo, baseNome: nomeBase.get(s.base_id) || '' });
    }
    // Com estoque primeiro: oferecer o que nao tem para entregar so frustra o
    // cliente. Sem estoque continua visivel, no fim, porque pode haver
    // encomenda ou o cadastro estar atrasado.
    lista.sort((a, b) => Number(b.estoque > 0) - Number(a.estoque > 0));

    return lista.slice(0, 6).map(s => {
      const estoque = Number(s.estoque || 0);
      const preco = promocaoVigente(s) && _promoValeAgora()
        ? Number(s.preco_promocional) : Number(s.preco_venda || 0);
      const motivo = s.fixo ? '★ indicado' : `junto em ${s.vezes} vendas`;
      const thumb = s.foto_url
        ? `<img src="${s.foto_url}" class="cj-foto" alt="" loading="lazy"
             onerror="this.style.display='none';this.nextElementSibling.style.display='flex'">
           <div class="cj-foto cj-foto-fb" style="display:none">${s.emoji || '📦'}</div>`
        : `<div class="cj-foto cj-foto-fb">${s.emoji || '📦'}</div>`;
      return `<div class="cj-card${estoque > 0 ? '' : ' cj-sem-estoque'}">
        ${thumb}
        <div class="cj-corpo" title="Adicionar 1 ${s.unidade || 'UN'} à venda"
             onclick="PDV.adicionarSugestao('${s.id}')">
          <div class="cj-nome">${s.nome}</div>
          <div class="cj-linha2">
            ${s.marca ? `<span class="cj-marca">${s.marca}</span>` : ''}
            <span class="cj-preco">R$ ${fmtMoney(preco)}</span>
            <span class="${estoque > 0 ? 'cj-estoque' : 'cj-estoque-zero'}">
              ${estoque > 0 ? `· ${estoque} ${s.unidade || 'UN'}` : '· sem estoque'}
            </span>
          </div>
          <div class="cj-motivo">${motivo}${s.baseNome ? ` · ${s.baseNome}` : ''}</div>
        </div>
        <button class="cj-x" title="Dispensar nesta venda"
          onclick="event.stopPropagation();PDV._dispensarSugestao('${s.remote_id}')">×</button>
      </div>`;
    });
  }

  function _dispensarSugestao(remoteId) {
    _dispensadas.add(remoteId);
    renderSugestoes();
  }

  // ─── Sugestões ────────────────────────────────────────────────
  // RESERVA. Vale quando o servidor nao respondeu — sem internet, erro ou
  // prazo estourado. Ve so as vendas DESTE terminal, mas tem duas coisas que
  // o Compre Junto nao tem: o historico do cliente selecionado e o "mais
  // vendidos" quando nao ha associacao nenhuma.
  async function _renderSugestoesLocais() {
    const wrap = document.getElementById('pdv-sugestoes-wrap');
    if (!wrap) return;
    if (cart.length === 0) { wrap.style.display = 'none'; return; }

    const ids = cart.filter(i => !i.devolucao).map(i => i.produto_id);
    const clienteId = selectedClient?.id || null;

    const [porCarrinho, porCliente] = await Promise.all([
      window.pdv.sugestoes.porCarrinho(ids),
      clienteId ? window.pdv.sugestoes.porCliente(clienteId, ids) : Promise.resolve([]),
    ]);

    // Mescla: prioriza comprados pelo cliente, complementa com associação de carrinho
    const vistos = new Set(ids);
    const merged = [];
    for (const s of [...porCliente, ...porCarrinho]) {
      if (!vistos.has(s.id)) { merged.push(s); vistos.add(s.id); }
      if (merged.length >= 6) break;
    }

    // Fallback: produtos mais vendidos no geral
    let label = '💡 Frequentemente levam junto';
    let fonte = merged;
    if (merged.length === 0) {
      fonte = await window.pdv.sugestoes.maisVendidos(ids);
      label = clienteId && porCliente.length === 0
        ? `⭐ Mais vendidos — ${selectedClient.nome.split(' ')[0]} ainda não tem histórico`
        : '⭐ Mais vendidos';
    } else if (clienteId && porCliente.length > 0) {
      label = `💡 ${selectedClient.nome.split(' ')[0]} costuma levar`;
    }

    if (fonte.length === 0) { wrap.style.display = 'none'; return; }

    wrap.style.display = 'block';
    wrap.innerHTML = `
      <div class="sugestoes-label">${label}</div>
      <div class="sugestoes-chips">
        ${fonte.map(s => `
          <div class="sugestao-chip" onclick="PDV.adicionarSugestao('${s.id}')" title="${s.nome}">
            <span class="sugestao-chip-emoji">${s.emoji || '📦'}</span>
            <div class="sugestao-chip-info">
              <span class="sugestao-chip-nome">${s.nome}</span>
              <span class="sugestao-chip-preco">R$ ${fmtMoney(s.preco)}</span>
            </div>
            <button class="sugestao-chip-add" onclick="event.stopPropagation();PDV.adicionarSugestao('${s.id}')">+</button>
          </div>`).join('')}
      </div>`;
  }

  // Um clique, uma unidade. Nao abre o painel de quantidade: a sugestao so
  // vale a pena se custar menos que buscar o produto na mao.
  async function adicionarSugestao(produtoId, origem = 'compre_junto') {
    const produto = await window.pdv.produtos.getById(produtoId);
    if (!produto) return;
    const emPromo = promocaoVigente(produto) && _promoValeAgora();
    const preco = emPromo ? Number(produto.preco_promocional) : produto.preco_venda;
    addToCartConfirmado(produto, 1, preco, false, origem);
  }

  // ─── Promoção ─────────────────────────────────────────────────
  // Mesma regra de vigência de pdv-vargas-web/src/lib/produtos/promocao.ts
  // (promocaoVigente) — precisa ligar, preço promocional > 0 e menor que o
  // normal, e a data de hoje dentro da janela (data ausente = sem limite).
  function promocaoVigente(produto, agora = new Date()) {
    if (!produto?.promocao_ativa) return false;
    const promo = Number(produto.preco_promocional ?? 0);
    if (!(promo > 0)) return false;
    const normal = Number(produto.preco_venda ?? 0);
    if (normal > 0 && promo >= normal) return false;
    const inicio = produto.promocao_inicio ? new Date(produto.promocao_inicio) : null;
    if (inicio && !isNaN(inicio) && agora < inicio) return false;
    const fim = produto.promocao_fim ? new Date(produto.promocao_fim) : null;
    if (fim && !isNaN(fim) && agora > fim) return false;
    return true;
  }

  // "À vista" = forma configurada em saude_config.orcamento_promo_formas
  // (padrão Pix + Dinheiro) — mesma definição usada nos orçamentos, pra não
  // ter duas regras diferentes de "à vista" convivendo no sistema.
  function _formaEhAvista(forma) {
    return formasAvista.includes(forma);
  }

  /**
   * O preco promocional vale NESTE momento?
   *
   * Duas condicoes, e a segunda e a que faltava: a forma tem de ser a vista
   * E alguem tem de ter escolhido essa forma. Enquanto ninguem escolheu, o
   * preco e o de tabela — que e o que a loja cobra "a principio".
   *
   * Toda decisao de preco promocional passa por aqui. Antes eram quatro
   * lugares perguntando `_formaEhAvista(payMethod)` por conta propria, e
   * quatro lugares e onde uma regra comeca a divergir de si mesma.
   */
  function _promoValeAgora() {
    return !semPromocao && formaEscolhida && _formaEhAvista(payMethod);
  }

  /** O carrinho tem item em promocao (com ou sem a promocao ligada). */
  function _temPromoNoCarrinho() {
    return cart.some(i => !i.devolucao && i.em_promocao && !i.preco_manual && i.preco_promocional != null);
  }

  /** O carrinho tem item em promocao que ainda pode mudar de preco. */
  function _temItemEmPromocao() {
    return !semPromocao && _temPromoNoCarrinho();
  }

  /**
   * Liga/desliga "cobrar preco normal nesta venda" e reprecifica o carrinho
   * na hora. Com o pagamento aberto, ele e redesenhado com o total novo (e,
   * ao desligar sem forma escolhida, volta a pedir a forma).
   */
  function _alternarSemPromocao(ligar, reabrirPagamento = false) {
    semPromocao = !!ligar;
    _aplicarPrecoPorFormaPagamento();
    renderCart();
    updateTotals();
    if (reabrirPagamento) abrirPagamento();
  }

  // Rótulo curto pro resumo de promoção na lateral (ex: "Din/Pix")
  const _NOMES_FORMA_CURTO = {
    pix: 'Pix', dinheiro: 'Din', debito: 'Débito',
    credito_vista: 'Créd. à vista', credito_parc: 'Créd. parc.',
    carteira: 'Carteira', fiado: 'Fiado', credito_cliente: 'Créd. cliente',
  };
  function _labelFormasAvista() {
    return formasAvista.map(f => _NOMES_FORMA_CURTO[f] || f).join('/');
  }

  // Recalcula preco_unitario/total dos itens em promoção conforme a forma
  // de pagamento atual: à vista mantém o preço promocional, qualquer outra
  // forma (cartão, carteira, misto) cobra o preço de tabela — é a regra que
  // já existe pros orçamentos (supabase-orcamento-promo-estrategia.sql),
  // agora valendo pra venda direta também. Item com preço editado manualmente
  // pelo vendedor (preco_manual) fica de fora — decisão dele prevalece.
  function _aplicarPrecoPorFormaPagamento() {
    const avista = _promoValeAgora();
    for (const item of cart) {
      if (item.devolucao || item.preco_manual || !item.em_promocao) continue;
      const precoCerto = avista ? item.preco_promocional : item.preco_tabela;
      if (precoCerto == null) continue;
      if (Math.abs(item.preco_unitario - precoCerto) > 0.004) {
        item.preco_unitario = precoCerto;
        item.total = item.quantidade * precoCerto;
      }
    }
  }

  // Totais dos dois cenários (à vista com promoção / cartão preço cheio)
  // pro vendedor conseguir oferecer o valor certo antes do cliente escolher
  // como paga — não depende da forma de pagamento selecionada agora.
  function calcularTotaisPromocao() {
    let totalAvista = 0, totalCartao = 0, temPromo = false;
    for (const item of cart) {
      if (item.devolucao) continue;
      const elegivel = !semPromocao && item.em_promocao && !item.preco_manual && item.preco_promocional != null;
      if (elegivel) temPromo = true;
      totalAvista += item.quantidade * (elegivel ? item.preco_promocional : item.preco_unitario);
      totalCartao += item.quantidade * (elegivel ? item.preco_tabela : item.preco_unitario);
    }
    const desconto = getDesconto();
    return {
      temPromo,
      totalAvista: Math.max(0, totalAvista - desconto),
      totalCartao: Math.max(0, totalCartao - desconto),
    };
  }

  // ─── Totais ───────────────────────────────────────────────────
  function getSubtotal() { return cart.reduce((a, i) => a + i.total, 0); }
  function getDesconto() {
    const valor = parseFloat(document.getElementById('pdv-desconto')?.value || 0);
    const tipo = document.getElementById('pdv-desconto-tipo')?.value || 'valor';
    if (tipo === 'pct') return Math.max(0, getSubtotal() * (valor / 100));
    return valor;
  }
  // Total pode ser negativo (devolução maior que compra)
  function getTotal() { return getSubtotal() - getDesconto(); }
  function temDevolucao() { return cart.some(i => i.quantidade < 0); }
  function totalNegativo() { return getTotal() < 0; }

  function updateTotals() {
    const sub = getSubtotal();
    const total = getTotal();
    const negativo = total < 0;
    const el_sub = document.getElementById('pdv-subtotal');
    const el_total = document.getElementById('pdv-total');
    const btn = document.getElementById('btn-finalizar');
    if (el_sub) el_sub.textContent = `R$ ${fmtMoney(sub)}`;
    if (el_total) {
      el_total.textContent = negativo
        ? `- R$ ${fmtMoney(Math.abs(total))}`
        : `R$ ${fmtMoney(total)}`;
      el_total.style.color = negativo ? 'var(--red)' : 'var(--accent)';
    }
    // Label do botão indica devolução quando negativo
    if (btn) {
      btn.disabled = cart.length === 0;
      btn.textContent = window.MODO_SIMPLES
        ? (negativo ? 'Devolver · F10' : 'Finalizar venda · F10')
        : (negativo ? 'F9 — Devolver' : 'F9 — Finalizar');
    }
    const btnOrc = document.getElementById('btn-orc');
    if (btnOrc) btnOrc.disabled = cart.length === 0;
    _atualizarIncentivoTotal();

    const elPromoResumo = document.getElementById('pdv-promo-resumo');
    if (elPromoResumo) {
      const { temPromo, totalAvista, totalCartao } = calcularTotaisPromocao();
      if (temPromo && !negativo) {
        elPromoResumo.style.display = 'block';
        elPromoResumo.innerHTML = `
          <div style="font-weight:700;margin-bottom:6px">🏷️ Tem item em promoção — ofereça ao cliente:</div>
          <div style="display:flex;justify-content:space-between;align-items:center;padding:3px 0">
            <span style="color:var(--text2)">💳 Pgto Normal</span>
            <strong style="color:var(--accent);font-size:17px">R$ ${fmtMoney(totalCartao)}</strong>
          </div>
          <div style="display:flex;justify-content:space-between;align-items:center;padding:3px 0">
            <span style="color:var(--text2)">${_labelFormasAvista()}</span>
            <strong style="color:var(--green);font-size:17px">R$ ${fmtMoney(totalAvista)}</strong>
          </div>`;
      } else if (semPromocao && _temPromoNoCarrinho() && !negativo) {
        elPromoResumo.style.display = 'block';
        elPromoResumo.innerHTML = `
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px">
            <span style="font-weight:700;color:#b45309">🏷️ Sem promoção nesta venda</span>
            <button class="btn btn-ghost btn-sm" onclick="PDV._alternarSemPromocao(false)" title="Voltar a aplicar a promoção">✕ Desfazer</button>
          </div>
          <div style="color:var(--text3)">Todos os itens no preço normal, em qualquer forma de pagamento.</div>`;
      } else {
        elPromoResumo.style.display = 'none';
      }
    }

    calcTroco();
    SaudeVenda.atualizar(cart, getDesconto(), payMethod);
  }

  // ─── Fluxo F9: Pagamento → Vendedor → Finalizar ───────────────

  // Etapa 1: modal de forma de pagamento (ou confirmação de devolução)
  async function abrirPagamento() {
    if (cart.length === 0) { Toast.show('Carrinho vazio', 'warning'); return; }
    const total = getTotal();

    // Se há itens de entrega e ainda não agendou, abre tela de entrega primeiro
    if (_itensParaEntrega().length > 0 && !dadosEntrega) {
      _abrirModalEntrega();
      return;
    }

    // Devolução com saldo a favor do cliente: ele escolhe como recebe.
    if (total < 0) {
      _abrirModalDevolucao();
      return;
    }

    const payOpts = [
      { key: 'dinheiro', icon: '💵', label: 'Dinheiro',  num: '1' },
      { key: 'pix',      icon: '◉',  label: 'PIX',       num: '2' },
      { key: 'credito',  icon: '💳', label: 'Crédito',   num: '3' },
      { key: 'debito',   icon: '💳', label: 'Débito',    num: '4' },
      { key: 'carteira', icon: '👤', label: 'Carteira',  num: '5' },
      { key: 'misto',    icon: '⊕',  label: 'Misto',     num: '6' },
    ];
    // CRÉDITO DO CLIENTE: só aparece com cliente escolhido e saldo. O saldo é
    // lido de novo aqui, e não só na barra, porque o carrinho pode ter mudado
    // de cliente sem a barra redesenhar.
    await _lerCreditoCliente();
    if (selectedClient && creditoClienteDisponivel > 0) {
      payOpts.push({ key: 'credito_cliente', icon: '🎫', label: 'Créd. cliente', num: '7' });
    }

    // NENHUMA FORMA ACESA ENQUANTO NINGUEM ESCOLHEU, quando ha promocao no
    // carrinho. Acender "Dinheiro" por ser o valor inicial da variavel diria
    // ao operador que a escolha ja foi feita — e o preco na tela seria o de
    // uma forma que o cliente nunca disse.
    const exigirEscolha = !formaEscolhida && _temItemEmPromocao();

    Modal.open(`
<div style="text-align:center;margin-bottom:20px">
  <div style="font-size:13px;color:var(--text3)">TOTAL A PAGAR</div>
  <div id="modal-total-pagar" class="font-syne" style="font-size:36px;font-weight:800;color:var(--accent)">R$ ${fmtMoney(total)}</div>
  <div id="modal-total-promo-aviso" style="display:none;font-size:11px;color:var(--text3);margin-top:4px"></div>
  ${exigirEscolha ? `<div style="font-size:12px;color:var(--accent);font-weight:600;margin-top:6px">
    🏷️ Tem item em promoção — escolha a forma para ver o valor final</div>` : ''}
</div>
${_temPromoNoCarrinho() ? `
<label style="display:flex;align-items:flex-start;gap:10px;cursor:pointer;user-select:none;border:1px solid ${semPromocao ? '#fcd34d' : 'var(--border)'};background:${semPromocao ? '#fffbeb' : 'var(--bg3)'};border-radius:8px;padding:10px 12px;margin-bottom:12px">
  <input type="checkbox" id="modal-sem-promocao" ${semPromocao ? 'checked' : ''} onchange="PDV._alternarSemPromocao(this.checked, true)" style="margin-top:2px;width:16px;height:16px;accent-color:#d97706">
  <span style="font-size:12px;line-height:1.4">
    <b style="display:block;color:var(--text)">Cobrar preço normal nesta venda (sem promoção)</b>
    <span style="color:${semPromocao ? '#92400e' : 'var(--text3)'}">${semPromocao
      ? 'Promoção desligada: todos os itens no preço normal, em qualquer forma de pagamento.'
      : 'Ex.: venda com entrega. Vale só para esta venda.'}</span>
  </span>
</label>` : ''}
${selectedClient && creditoClienteDisponivel > 0 ? `
<div style="display:flex;align-items:center;gap:10px;background:var(--bg3);border:1px solid var(--green);border-radius:8px;padding:10px 12px;margin-bottom:12px">
  <span style="font-size:20px">🎫</span>
  <div style="flex:1;font-size:13px">
    <b>${selectedClient.nome}</b> tem <b style="color:var(--green)">R$ ${fmtMoney(creditoClienteDisponivel)}</b> de crédito
    <div style="font-size:11px;color:var(--text3)">${creditoClienteDisponivel >= total
      ? 'Cobre a compra inteira.'
      : `Cobre parte: o resto, R$ ${fmtMoney(total - creditoClienteDisponivel)}, em outra forma.`}</div>
  </div>
  <button class="btn btn-primary btn-sm" onclick="PDV._usarCredito()">Usar crédito</button>
</div>` : ''}
<div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:8px;margin-bottom:16px">
  ${payOpts.map(o => `
  <button class="pay-opt ${!exigirEscolha && payMethod === o.key ? 'active' : ''}" data-pay="${o.key}"
    onclick="PDV._selectPay('${o.key}',this)" style="padding:14px 8px;font-size:13px;position:relative">
    <span style="position:absolute;top:4px;right:6px;font-size:9px;color:var(--text3);font-family:monospace">${o.num}</span>
    <span style="font-size:20px">${o.icon}</span><span>${o.label}</span>
  </button>`).join('')}
</div>
<div id="modal-pay-extra" style="margin-bottom:12px">${exigirEscolha ? '' : _extraHtml(payMethod, total)}</div>
<div class="modal-actions">
  <button class="btn btn-ghost" onclick="Modal.close()">ESC · Cancelar</button>
  <button class="btn btn-primary btn-lg" onclick="PDV._confirmarPagamento()">↵ Enter · Confirmar</button>
</div>`, dadosEntrega ? 'Pagamento — Etapa 2 de 3' : 'Pagamento — F9');
  }

  // ATE QUANTAS VEZES A LISTA OFERECE.
  //
  // Nao é o limite da loja: o limite de verdade é `parcelas_max` no cadastro
  // da forma, que vive no servidor e o terminal ainda nao sincroniza. Deixar
  // 12 aqui nao autoriza nada -- ver o comentario de `_parcelasHtml`.
  const PARCELAS_MAX = 12;

  // EM QUANTAS VEZES — e quanto fica cada uma.
  //
  // ESTE CAMPO REGISTRA O QUE A MAQUININHA FEZ. Ele nao decide o que ela
  // oferece nem autoriza parcelamento nenhum: o operador acabou de ver a
  // tela da maquininha e sabe o numero certo. Por isso a lista é generosa e
  // nao consulta cadastro -- um cadastro desatualizado no terminal impediria
  // de registrar uma venda que JA aconteceu, e aí o custo voltaria a ser
  // calculado como se fosse a vista, que é exatamente o defeito que este
  // campo existe para corrigir.
  //
  // O valor por parcela é informativo. Quem cobra juro, e quanto, é a
  // adquirente; o custo de cada degrau mora no cadastro da loja.
  function _parcelasHtml(total) {
    const botoes = [];
    for (let n = 1; n <= PARCELAS_MAX; n++) {
      botoes.push(`
  <button class="pay-opt ${n === payParcelas ? 'active' : ''}" data-parcela="${n}"
    onclick="PDV._setParcelas(${n},this)" style="padding:8px 4px;font-size:12px;line-height:1.3">
    <span style="font-weight:700">${n}x</span>
    <span style="font-size:10px;color:var(--text3)">${fmtMoney(total / n)}</span>
  </button>`);
    }
    return `
<div style="background:var(--bg3);border-radius:8px;padding:12px">
  <label class="form-label">Em quantas vezes passou no cartão</label>
  <div style="display:grid;grid-template-columns:repeat(6,1fr);gap:6px;margin-top:6px">
    ${botoes.join('')}
  </div>
  <div style="margin-top:8px;font-size:11px;color:var(--text3);text-align:center">
    O valor de cada parcela é informativo — quem cobra é a maquininha.
  </div>
</div>`;
  }

  function _setParcelas(n, btn) {
    payParcelas = n;
    document.querySelectorAll('[data-parcela]').forEach(b => b.classList.remove('active'));
    btn?.classList.add('active');
  }

  // O campo extra de cada forma, num lugar so: a montagem do modal e a troca
  // de forma tinham a mesma condicao escrita duas vezes, e acrescentar o
  // credito deixaria as duas livres para divergir.
  function _extraHtml(method, total) {
    if (method === 'dinheiro') return _trocoHtml(total);
    if (method === 'credito') return _parcelasHtml(total);
    if (method === 'misto') return _mistoHtml(total);
    return '';
  }

  // ── A VENDA DIVIDIDA ───────────────────────────────────────────
  //
  // O botao Misto existia e NAO PERGUNTAVA NADA: gravava a venda com a forma
  // "misto" e seguia. Venda assim nao entra em gaveta nenhuma nem na
  // maquininha, porque o sistema nao sabe quanto foi de cada coisa -- tres
  // delas em producao, R$ 50,44, sem divisao em lugar nenhum, nem no SQLite
  // do terminal nem no servidor. Era pior que nao ter o botao.
  //
  // A SOMA É CONFERIDA EM CENTAVOS INTEIROS. R$ 0,1 + R$ 0,2 em ponto
  // flutuante nao da R$ 0,3, e uma venda que "nao fecha por um centavo"
  // trava o balcao com cliente na frente. Mesma regra de `pagamentoVenda`,
  // que confere de novo na gravacao: esta tela adianta o erro, nao o
  // substitui.

  const ROTULO_FORMA = {
    dinheiro: 'Dinheiro', pix: 'PIX', credito: 'Crédito',
    debito: 'Débito', carteira: 'Carteira', credito_cliente: 'Crédito do cliente',
  };

  const cent = v => Math.round(Number(v || 0) * 100);

  function _mistoFalta(total) {
    return cent(total) - payComposicao.reduce((s, p) => s + cent(p.valor), 0);
  }

  function _mistoHtml(total) {
    const falta = _mistoFalta(total);
    const linhas = payComposicao.map((p, i) => `
  <div style="display:flex;align-items:center;gap:8px;padding:6px 10px;background:var(--bg2);border-radius:6px">
    <span style="flex:1;font-size:13px">${ROTULO_FORMA[p.forma] || p.forma}${
      p.parcelas > 1 ? ` <span style="color:var(--text3)">· ${p.parcelas}x</span>` : ''}</span>
    <span style="font-weight:700;font-size:13px">R$ ${fmtMoney(p.valor)}</span>
    <button class="btn btn-ghost" style="padding:2px 8px;font-size:11px"
      onclick="PDV._mistoRemove(${i})">remover</button>
  </div>`).join('');

    const opcoes = Object.entries(ROTULO_FORMA)
      .filter(([k]) => k !== 'credito_cliente' || (selectedClient && creditoClienteDisponivel > 0))
      .map(([k, r]) => `<option value="${k}">${r}</option>`).join('');
    const parcelas = [];
    for (let n = 1; n <= PARCELAS_MAX; n++) parcelas.push(`<option value="${n}">${n}x</option>`);

    return `
<div style="background:var(--bg3);border-radius:8px;padding:12px">
  <label class="form-label">Como o cliente dividiu</label>
  ${linhas ? `<div style="display:flex;flex-direction:column;gap:6px;margin:8px 0">${linhas}</div>` : ''}

  <div style="display:grid;grid-template-columns:1.2fr 1fr auto auto;gap:6px;margin-top:8px">
    <select class="input" id="misto-forma" onchange="PDV._mistoFormaMudou()">${opcoes}</select>
    <input class="input" id="misto-valor" type="number" step="0.01" min="0.01"
      placeholder="0,00" value="${falta > 0 ? (falta / 100).toFixed(2) : ''}"
      onkeydown="if(event.key==='Enter'){event.preventDefault();PDV._mistoAdd();}">
    <select class="input" id="misto-parcelas" style="display:none">${parcelas}</select>
    <button class="btn btn-primary" style="padding:8px 14px" onclick="PDV._mistoAdd()">Somar</button>
  </div>

  <div style="margin-top:10px;text-align:center;font-family:'Syne',sans-serif;font-weight:700;font-size:15px;color:${
    falta === 0 ? 'var(--green)' : (falta > 0 ? 'var(--text3)' : 'var(--red, #d33)')}">
    ${falta === 0
      ? 'Fecha exatamente.'
      : (falta > 0
          ? `Falta R$ ${fmtMoney(falta / 100)}`
          : `Passou R$ ${fmtMoney(-falta / 100)}`)}
  </div>
</div>`;
  }

  function _mistoFormaMudou() {
    const forma = document.getElementById('misto-forma')?.value;
    const sel = document.getElementById('misto-parcelas');
    if (sel) sel.style.display = forma === 'credito' ? '' : 'none';
  }

  function _mistoAdd() {
    const forma = document.getElementById('misto-forma')?.value;
    const valor = Number(document.getElementById('misto-valor')?.value || 0);
    const parcelas = forma === 'credito'
      ? Number(document.getElementById('misto-parcelas')?.value || 1) : 1;

    if (!forma || cent(valor) <= 0) {
      Toast.show('Informe um valor maior que zero', 'warning');
      return;
    }
    payComposicao.push({ forma, valor: cent(valor) / 100, parcelas });
    const extra = document.getElementById('modal-pay-extra');
    if (extra) extra.innerHTML = _mistoHtml(getTotal());
    setTimeout(() => document.getElementById('misto-valor')?.focus(), 30);
  }

  // "USAR CRÉDITO": cobre tudo → forma Créd. cliente; cobre parte → Misto com
  // a parte do crédito já somada, e o campo pronto para o resto.
  function _usarCredito() {
    const total = getTotal();
    if (!selectedClient || creditoClienteDisponivel <= 0) return;
    if (cent(creditoClienteDisponivel) >= cent(total)) {
      const btn = document.querySelector('.pay-opt[data-pay="credito_cliente"]');
      if (btn) _selectPay('credito_cliente', btn);
      return;
    }
    const btn = document.querySelector('.pay-opt[data-pay="misto"]');
    if (!btn) return;
    _selectPay('misto', btn);
    payComposicao = [{ forma: 'credito_cliente', valor: cent(creditoClienteDisponivel) / 100, parcelas: 1 }];
    const extra = document.getElementById('modal-pay-extra');
    if (extra) extra.innerHTML = _mistoHtml(total);
    setTimeout(() => document.getElementById('misto-valor')?.focus(), 30);
  }

  /** Quanto desta venda está sendo pago com o crédito do cliente. */
  function _creditoNaVenda(total) {
    if (payMethod === 'credito_cliente') return cent(total) / 100;
    if (payMethod === 'misto') {
      return payComposicao.filter(p => p.forma === 'credito_cliente').reduce((s, p) => s + cent(p.valor), 0) / 100;
    }
    return 0;
  }

  function _mistoRemove(i) {
    payComposicao.splice(i, 1);
    const extra = document.getElementById('modal-pay-extra');
    if (extra) extra.innerHTML = _mistoHtml(getTotal());
  }

  function _trocoHtml(total) {
    return `
<div style="background:var(--bg3);border-radius:8px;padding:12px">
  <label class="form-label">Valor recebido (R$)</label>
  <input class="input" id="modal-valor-pago" type="number" step="0.01" min="${total.toFixed(2)}"
    value="${total.toFixed(2)}" oninput="PDV._calcTrocoModal(${total})">
  <div id="modal-troco" style="margin-top:8px;font-family:'Syne',sans-serif;font-size:18px;font-weight:700;color:var(--green);text-align:center"></div>
</div>`;
  }

  function _selectPay(method, btn) {
    const temPromoAntes = calcularTotaisPromocao().temPromo;
    payMethod = method;
    // O CLIQUE E A ESCOLHA. A partir daqui o preco promocional pode valer --
    // e e por isso que o desconto so aparece agora, que e como a loja vende.
    formaEscolhida = true;
    // Item em promoção cobra o preço certo pra CADA forma — recalcula e
    // já reflete no total exibido no próprio modal, sem precisar fechar.
    if (temPromoAntes) {
      _aplicarPrecoPorFormaPagamento();
      renderCart();
      const elModalTotal = document.getElementById('modal-total-pagar');
      const elAviso = document.getElementById('modal-total-promo-aviso');
      const novoTotal = getTotal();
      if (elModalTotal) elModalTotal.textContent = `R$ ${fmtMoney(novoTotal)}`;
      if (elAviso) {
        if (_formaEhAvista(method)) {
          elAviso.style.display = 'none';
        } else {
          elAviso.style.display = 'block';
          elAviso.textContent = '🏷️ Sem o preço promocional — vale só à vista (' + formasAvista.join('/') + ')';
        }
      }
    }
    document.querySelectorAll('.pay-opt').forEach(b => b.classList.remove('active'));
    btn?.classList.add('active');
    // Trocar de forma zera a parcela e a divisao: 3x escolhido no credito
    // nao pode sobreviver a uma troca para debito e ir parar na venda, e
    // partes somadas no Misto nao podem sobrar numa venda de forma unica.
    payParcelas = 1;
    payComposicao = [];
    const extra = document.getElementById('modal-pay-extra');
    if (extra) extra.innerHTML = _extraHtml(method, getTotal());
    // Focar campo de valor para dinheiro; manter foco fora de input para outros métodos
    if (method === 'dinheiro') {
      setTimeout(() => document.getElementById('modal-valor-pago')?.focus(), 30);
    } else {
      document.activeElement?.blur?.();
    }
  }

  function _calcTrocoModal(total) {
    const vp = parseFloat(document.getElementById('modal-valor-pago')?.value || 0);
    const troco = vp - total;
    const el = document.getElementById('modal-troco');
    if (el) el.textContent = troco > 0 ? `Troco: R$ ${fmtMoney(troco)}` : '';
  }

  // Etapa 2: após confirmar pagamento, checar saúde e pedir código do vendedor
  // ─── Devolução: como o cliente recebe (1.24) ───────────────────
  //
  // `forma` é o que vai em `vendas.forma_pagamento` da venda negativa. Com
  // forma real (dinheiro/pix/debito/credito) o servidor lança a SAÍDA no
  // caixa daquela forma — gaveta, banco ou maquininha — e não cria crédito.
  // 'devolucao' é o crédito na conta, como sempre foi.
  const MODOS_DEVOLUCAO = [
    { key: 'credito',        num: '1', icon: '🎫', label: 'Crédito na loja',  forma: 'devolucao', ajuda: 'Fica na conta do cliente para a próxima compra', precisaCliente: true },
    { key: 'dinheiro',       num: '2', icon: '💵', label: 'Dinheiro',         forma: 'dinheiro',  ajuda: 'Sai da gaveta agora' },
    { key: 'pix',            num: '3', icon: '◉',  label: 'Estornar PIX',     forma: 'pix',       ajuda: 'Devolva o PIX pelo banco ou pela maquininha' },
    { key: 'debito',         num: '4', icon: '💳', label: 'Estornar débito',  forma: 'debito',    ajuda: 'Faça o estorno na maquininha' },
    { key: 'credito_cartao', num: '5', icon: '💳', label: 'Estornar crédito', forma: 'credito',   ajuda: 'Faça o estorno na maquininha' },
  ];

  /** O que a venda negativa grava para o modo escolhido. Sem modo = crédito, como antes. */
  function _destinoDevolucao(modo, valorDevolver) {
    const m = MODOS_DEVOLUCAO.find(x => x.key === modo) || MODOS_DEVOLUCAO[0];
    return {
      modo: m.key,
      forma: m.forma,
      geraCredito: m.forma === 'devolucao',
      // Troco só tem sentido em espécie: é o dinheiro que sai da mão do
      // operador. No crédito fica o valor, como sempre ficou.
      troco: (m.forma === 'devolucao' || m.forma === 'dinheiro') ? valorDevolver : 0,
    };
  }

  /** Como a devolução foi paga, em palavras, para o comprovante e o aviso. */
  function _rotuloDevolucao(forma) {
    return ({
      devolucao: 'Crédito na carteira',
      dinheiro:  'Devolvido em dinheiro',
      pix:       'Estornado no PIX',
      debito:    'Estornado no débito',
      credito:   'Estornado no crédito',
    })[forma] || 'Devolvido';
  }

  function _abrirModalDevolucao() {
    const valorDevolver = Math.abs(getTotal());
    if (!devolucaoModo) devolucaoModo = selectedClient ? 'credito' : 'dinheiro';
    const opcoes = MODOS_DEVOLUCAO.map(m => {
      const semCliente = m.precisaCliente && !selectedClient;
      return `
  <button type="button" class="dev-opt${devolucaoModo === m.key ? ' active' : ''}" data-dev="${m.key}"
    onclick="PDV._selectDevolucao('${m.key}')"
    style="display:flex;align-items:center;gap:10px;text-align:left;padding:10px 12px;width:100%">
    <span style="font-size:20px;width:26px;text-align:center">${m.icon}</span>
    <span style="flex:1">
      <span style="display:block;font-weight:700;font-size:14px">${m.label}</span>
      <span style="display:block;font-size:11px;color:var(--text3)">${semCliente ? 'Escolha o cliente para deixar crédito' : m.ajuda}</span>
    </span>
    <span style="font-size:11px;color:var(--text3)">[${m.num}]</span>
  </button>`;
    }).join('');
    const aviso = (devolucaoModo === 'pix' || devolucaoModo === 'debito' || devolucaoModo === 'credito_cartao')
      ? `<div style="margin-top:10px;padding:8px 10px;border-radius:8px;background:rgba(234,179,8,.12);color:var(--text2);font-size:12px">
           ⚠️ Faça o estorno ${devolucaoModo === 'pix' ? 'do PIX' : 'na maquininha'} <b>antes</b> de confirmar.
         </div>`
      : devolucaoModo === 'dinheiro'
        ? `<div style="margin-top:10px;font-size:12px;color:var(--text3)">O valor sai da gaveta deste caixa.</div>`
        : '';
    Modal.open(`
<div style="text-align:center;margin-bottom:14px">
  <div style="font-size:13px;color:var(--text3)">VALOR A DEVOLVER AO CLIENTE</div>
  <div class="font-syne" style="font-size:34px;font-weight:800;color:var(--red)">R$ ${fmtMoney(valorDevolver)}</div>
  <div style="font-size:12px;color:var(--text3);margin-top:4px">Cliente: <strong>${selectedClient ? selectedClient.nome : '— sem cliente —'}</strong></div>
</div>
<div style="font-size:12px;font-weight:700;color:var(--text3);margin-bottom:6px">COMO O CLIENTE RECEBE</div>
<div style="display:flex;flex-direction:column;gap:6px">${opcoes}</div>
${aviso}
<div class="modal-actions" style="margin-top:14px">
  <button class="btn btn-ghost" onclick="Modal.close()">ESC · Cancelar</button>
  <button class="btn btn-danger btn-lg" onclick="PDV._confirmarDevolucao()">↵ Confirmar Devolução</button>
</div>`, 'Confirmar Devolução');
  }

  function _selectDevolucao(modo) {
    if (!MODOS_DEVOLUCAO.some(m => m.key === modo)) return;
    devolucaoModo = modo;
    _abrirModalDevolucao();
  }

  async function _confirmarDevolucao() {
    const modo = devolucaoModo || (selectedClient ? 'credito' : 'dinheiro');
    if (modo === 'credito' && !selectedClient) {
      Modal.close();
      Toast.show('Selecione o cliente para deixar o crédito na conta dele', 'warning');
      openClientSearch();
      return;
    }
    devolucaoModo = modo;
    // Prejuízo na troca pede autorização, como em qualquer venda.
    const saudeAtual = SaudeVenda.getUltimoResultado();
    if (SaudeVenda.precisaAutorizacao(saudeAtual)) {
      const autorizado = await SaudeVenda.verificarAutorizacao();
      if (!autorizado) return;
    }
    valorPago = 0;
    _abrirModalVendedor();
  }

  async function _confirmarPagamento() {
    // COM ITEM EM PROMOCAO, A FORMA TEM DE SER DITA.
    //
    // `payMethod` tem um valor inicial ('dinheiro') que ninguem escolheu.
    // Confirmar sem clicar gravaria a venda com a forma que a variavel
    // trouxe de fabrica — e, pior, pelo preco errado: cheio quando o cliente
    // pagou a vista e merecia o desconto. Cobrar a mais em silencio e briga
    // no balcao.
    //
    // So exige quando ha o que mudar de preco. Venda sem promocao continua
    // fechando no mesmo numero de cliques de sempre.
    if (!formaEscolhida && _temItemEmPromocao()) {
      Toast.show('Escolha a forma de pagamento — o preço muda conforme ela', 'warning');
      return;
    }

    const total = getTotal();

    // A VENDA DIVIDIDA SO PASSA SE FECHAR. Deixar passar sem fechar gravaria
    // outra vez uma venda "misto" sem divisao -- o defeito que esta tela
    // existe para acabar. A conferencia é em centavos; `validarComposicao`
    // confere de novo na gravacao, e esta aqui so antecipa a recusa para
    // antes de o operador perder a tela.
    if (payMethod === 'misto') {
      if (payComposicao.length === 0) {
        Toast.show('Some as partes: quanto foi em cada forma', 'warning');
        return;
      }
      const falta = _mistoFalta(total);
      if (falta !== 0) {
        Toast.show(falta > 0
          ? `Ainda falta R$ ${fmtMoney(falta / 100)} para fechar a venda`
          : `As partes passam R$ ${fmtMoney(-falta / 100)} do total`, 'warning');
        return;
      }
    }

    // Verificar autorização se venda em prejuízo
    const saudeAtual = SaudeVenda.getUltimoResultado();
    if (SaudeVenda.precisaAutorizacao(saudeAtual)) {
      const autorizado = await SaudeVenda.verificarAutorizacao();
      if (!autorizado) return;
    }

    // O CRÉDITO DO CLIENTE não pode passar do saldo dele.
    const creditoUsado = _creditoNaVenda(total);
    if (creditoUsado > 0) {
      if (!selectedClient) { Toast.show('Selecione o cliente para usar o crédito dele', 'warning'); return; }
      // A edição de venda já gravada não passa pela baixa do crédito no
      // servidor; usar crédito é só em venda nova.
      if (modoEdicao) { Toast.show('Crédito do cliente só pode ser usado numa venda nova', 'warning'); return; }
      await _lerCreditoCliente();
      if (cent(creditoUsado) > cent(creditoClienteDisponivel)) {
        Toast.show(payMethod === 'credito_cliente'
          ? `O crédito (R$ ${fmtMoney(creditoClienteDisponivel)}) não cobre a compra. Use "Usar crédito" ou Misto para pagar o resto.`
          : `Crédito usado (R$ ${fmtMoney(creditoUsado)}) maior que o saldo do cliente (R$ ${fmtMoney(creditoClienteDisponivel)})`, 'error');
        return;
      }
    }

    if (payMethod === 'carteira') {
      if (!selectedClient) { Toast.show('Selecione um cliente para usar Carteira', 'warning'); return; }
      // Em aberto é o fiado (`saldo_devedor`), não o crédito do cliente.
      const emAberto = Math.max(0, Number(selectedClient.saldo_devedor || 0));
      const disponivel = Math.max(0, (selectedClient.limite_credito || 0) - emAberto);
      if (disponivel < total) {
        Toast.show(`Crédito insuficiente. Disponível: R$ ${fmtMoney(disponivel)}`, 'error'); return;
      }
    }

    valorPago = payMethod === 'dinheiro'
      ? parseFloat(document.getElementById('modal-valor-pago')?.value || total)
      : total;

    dadosEntrega = dadosEntrega || null;
    _abrirModalVendedor();
  }

  // Etapa 2b (condicional): Agendar Entrega
  function _abrirModalEntrega() {
    if (!selectedClient) {
      Modal.close();
      Toast.show('⚠️ Selecione um cliente antes de agendar entrega', 'warning');
      setTimeout(() => openClientSearch(), 150);
      return;
    }
    const c = selectedClient;
    const itens = _itensParaEntrega();
    const totalEnt = itens.reduce((s, i) => s + i.total, 0);
    const cep        = c.cep        || '';
    const logradouro = c.logradouro || c.endereco || '';
    const numero     = c.numero     || '';
    const complemento= c.complemento|| '';
    const bairro     = c.bairro     || '';
    const cidade     = c.cidade     || '';
    const estado     = c.estado     || '';
    const telefone   = c.telefone   || c.whatsapp || '';
    const hoje       = new Date().toISOString().split('T')[0];

    const itensList = itens.map(i =>
      `<div style="display:flex;justify-content:space-between;padding:6px 0;border-bottom:1px solid var(--border)">
        <span style="font-size:12px">${i.quantidade}x ${i.produto_nome}</span>
        <span style="font-size:12px;font-weight:600">R$ ${fmtMoney(i.total)}</span>
      </div>`
    ).join('');

    Modal.open(`
<div style="margin-bottom:14px;padding-bottom:10px;border-bottom:1px solid var(--border)">
  <div style="display:flex;align-items:center;gap:8px;margin-bottom:6px">
    <span style="background:var(--accent-bg);color:var(--accent);border-radius:20px;padding:2px 10px;font-size:11px;font-weight:700">ETAPA 1 DE 3</span>
    <span style="font-size:11px;color:var(--text3)">🚚 Entrega → Pagamento → Vendedor</span>
  </div>
  <div style="background:var(--surface2);border-radius:8px;padding:10px;margin-bottom:8px">
    ${itensList}
    <div style="display:flex;justify-content:space-between;padding-top:6px;font-weight:700;font-size:13px">
      <span>${itens.length} item${itens.length > 1 ? 's' : ''} para entrega</span>
      <span style="color:var(--accent)">R$ ${fmtMoney(totalEnt)}</span>
    </div>
  </div>
</div>

<!-- Cliente -->
<div style="background:var(--accent-bg);border:1px solid var(--accent);border-radius:8px;padding:10px;margin-bottom:14px">
  <div style="font-size:11px;font-weight:700;color:var(--accent);margin-bottom:6px;text-transform:uppercase">📋 Dados do Cliente</div>
  <div style="font-size:13px;font-weight:600;margin-bottom:6px">👤 ${c.nome}</div>
  <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px">
    <div>
      <label class="form-label" style="font-size:10px">Telefone / WhatsApp *</label>
      <input class="input" id="ent-telefone" value="${telefone}" placeholder="(99) 99999-9999" style="font-size:13px">
    </div>
    <div>
      <label class="form-label" style="font-size:10px">CPF / Documento</label>
      <input class="input" id="ent-doc" value="${c.cpf || c.documento || ''}" placeholder="Opcional" style="font-size:13px">
    </div>
  </div>
</div>

<!-- Endereço -->
<div style="font-size:11px;font-weight:700;color:var(--text2);text-transform:uppercase;margin-bottom:8px">📍 Endereço de Entrega</div>
<div style="display:grid;grid-template-columns:130px 1fr;gap:10px;margin-bottom:10px">
  <div>
    <label class="form-label">CEP</label>
    <input class="input" id="ent-cep" value="${cep}" placeholder="00000-000" maxlength="9"
      oninput="PDV._buscarCep(this.value)" style="font-size:13px">
  </div>
  <div>
    <label class="form-label">Logradouro *</label>
    <input class="input" id="ent-logradouro" value="${logradouro}" placeholder="Rua, Avenida, Estrada..." style="font-size:13px">
  </div>
</div>
<div style="display:grid;grid-template-columns:80px 1fr 1fr;gap:10px;margin-bottom:10px">
  <div>
    <label class="form-label">Número *</label>
    <input class="input" id="ent-numero" value="${numero}" placeholder="Nº" style="font-size:13px">
  </div>
  <div>
    <label class="form-label">Complemento</label>
    <input class="input" id="ent-complemento" value="${complemento}" placeholder="Apto, Bloco, Casa..." style="font-size:13px">
  </div>
  <div>
    <label class="form-label">Bairro *</label>
    <input class="input" id="ent-bairro" value="${bairro}" placeholder="Bairro" style="font-size:13px">
  </div>
</div>
<div style="display:grid;grid-template-columns:1fr 70px;gap:10px;margin-bottom:10px">
  <div>
    <label class="form-label">Cidade *</label>
    <input class="input" id="ent-cidade" value="${cidade}" placeholder="Cidade" style="font-size:13px">
  </div>
  <div>
    <label class="form-label">UF *</label>
    <input class="input" id="ent-estado" value="${estado}" placeholder="RJ" maxlength="2" style="font-size:13px;text-transform:uppercase">
  </div>
</div>
<div class="form-group" style="margin-bottom:10px">
  <label class="form-label">Ponto de Referência</label>
  <input class="input" id="ent-referencia" value="${c.referencia || ''}" placeholder="Ex: Próximo ao mercado João, portão azul..." style="font-size:13px">
</div>
<div class="form-group" style="margin-bottom:14px">
  <label class="form-label">Instrução de Entrega / Observação</label>
  <textarea class="input" id="ent-obs" rows="2" placeholder="Ex: Ligar antes de chegar, entregar no portão lateral..."
    style="font-size:13px;resize:none">${c.obs_entrega || ''}</textarea>
</div>

<!-- Agendamento -->
<div style="font-size:11px;font-weight:700;color:var(--text2);text-transform:uppercase;margin-bottom:8px">📅 Agendamento</div>
<div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:10px">
  <div>
    <label class="form-label">Data de Entrega *</label>
    <input class="input" id="ent-data" type="date" min="${hoje}" value="${hoje}" style="font-size:13px">
  </div>
  <div>
    <label class="form-label">Período preferencial *</label>
    <div style="display:flex;gap:4px;margin-top:4px" id="ent-turno-wrap">
      ${['Qualquer','Manhã','Tarde','Noite'].map((t,i) => {
        const val = ['qualquer','manha','tarde','noite'][i];
        const active = i === 0;
        return `<button onclick="PDV._selecionarTurno('${val}',this)" data-turno="${val}"
          style="flex:1;padding:6px 2px;font-size:11px;border-radius:6px;border:1px solid var(--border);cursor:pointer;
            background:${active?'var(--accent)':'var(--surface2)'};color:${active?'#fff':'var(--text2)'};font-weight:${active?'700':'400'}">${t}</button>`;
      }).join('')}
    </div>
    <input type="hidden" id="ent-turno" value="qualquer">
  </div>
</div>

<div class="modal-actions" style="flex-wrap:wrap;gap:8px">
  <button class="btn btn-ghost" onclick="PDV._voltarParaPagamento()">← Voltar ao Carrinho</button>
  <button class="btn btn-secondary" onclick="PDV._imprimirEntregaModal()" style="gap:6px">🖨️ Imprimir</button>
  <button class="btn btn-primary btn-lg" onclick="PDV._confirmarEntrega()">Confirmar → Pagamento</button>
</div>`, 'Agendar Entrega 🚚');
  }

  function _selecionarTurno(val, btn) {
    document.getElementById('ent-turno').value = val;
    document.querySelectorAll('#ent-turno-wrap button').forEach(b => {
      b.style.background = 'var(--surface2)';
      b.style.color = 'var(--text2)';
      b.style.fontWeight = '400';
    });
    btn.style.background = 'var(--accent)';
    btn.style.color = '#fff';
    btn.style.fontWeight = '700';
  }

  async function _buscarCep(cep) {
    const limpo = cep.replace(/\D/g, '');
    if (limpo.length !== 8) return;
    try {
      const r = await fetch(`https://viacep.com.br/ws/${limpo}/json/`);
      const d = await r.json();
      if (d.erro) return;
      const set = (id, v) => { const el = document.getElementById(id); if (el && v) el.value = v; };
      set('ent-logradouro', d.logradouro);
      set('ent-bairro', d.bairro);
      set('ent-cidade', d.localidade);
      set('ent-estado', d.uf);
      document.getElementById('ent-numero')?.focus();
    } catch {}
  }

  function _voltarParaPagamento() {
    Modal.close();
  }

  async function _imprimirEntregaModal() {
    const c = selectedClient || {};
    const itens = _itensParaEntrega();
    const dados = {
      empresa_nome:     (await window.pdv.config.get('auth.usuario'))?.empresa_nome || 'VargasNexus PDV',
      cliente_nome:     c.nome || document.getElementById('ent-telefone')?.value || '',
      cliente_telefone: document.getElementById('ent-telefone')?.value || '',
      cliente_doc:      document.getElementById('ent-doc')?.value || '',
      cep:              document.getElementById('ent-cep')?.value || '',
      logradouro:       document.getElementById('ent-logradouro')?.value || '',
      numero:           document.getElementById('ent-numero')?.value || '',
      complemento:      document.getElementById('ent-complemento')?.value || '',
      bairro:           document.getElementById('ent-bairro')?.value || '',
      cidade:           document.getElementById('ent-cidade')?.value || '',
      estado:           document.getElementById('ent-estado')?.value || '',
      referencia:       document.getElementById('ent-referencia')?.value || '',
      obs:              document.getElementById('ent-obs')?.value || '',
      data_entrega:     document.getElementById('ent-data')?.value || '',
      turno:            document.getElementById('ent-turno')?.value || 'qualquer',
      itens: itens.map(i => ({ produto_nome: i.produto_nome, quantidade: i.quantidade, total: i.total })),
      total_entrega:    itens.reduce((s, i) => s + i.total, 0),
      emitido_em:       new Date().toISOString(),
    };
    try {
      const r = lerDesfechoDaImpressao(await window.pdv.print.entrega(dados));
      if (r.ok) Toast.show('Comprovante de entrega enviado para impressão', 'success');
      else Toast.show('Impressão: ' + r.erro, 'warning', 8000);
    } catch(e) {
      Toast.show('Erro ao imprimir: ' + e.message, 'error');
    }
  }

  async function _confirmarEntrega() {
    const telefone   = document.getElementById('ent-telefone')?.value.trim();
    const logradouro = document.getElementById('ent-logradouro')?.value.trim();
    const numero     = document.getElementById('ent-numero')?.value.trim();
    const bairro     = document.getElementById('ent-bairro')?.value.trim();
    const cidade     = document.getElementById('ent-cidade')?.value.trim();
    const estado     = document.getElementById('ent-estado')?.value.trim();
    const data       = document.getElementById('ent-data')?.value;

    if (!telefone) {
      Toast.show('Informe o telefone / WhatsApp do cliente', 'warning');
      document.getElementById('ent-telefone')?.focus();
      return;
    }
    if (!logradouro || !numero || !bairro || !cidade || !estado || !data) {
      Toast.show('Preencha: logradouro, número, bairro, cidade, estado e data', 'warning');
      return;
    }

    const itens = _itensParaEntrega();
    const telLimpo = telefone.replace(/\D/g, '');
    dadosEntrega = {
      cliente_id:       selectedClient?.remote_id || selectedClient?.id || null,
      cliente_nome:     selectedClient?.nome || null,
      cliente_telefone: telefone,
      cliente_whatsapp: telLimpo ? '55' + telLimpo : null,
      cliente_documento:document.getElementById('ent-doc')?.value.trim() || null,
      cep:              document.getElementById('ent-cep')?.value.trim() || null,
      logradouro, numero,
      complemento:      document.getElementById('ent-complemento')?.value.trim() || null,
      bairro, cidade, estado,
      referencia:       document.getElementById('ent-referencia')?.value.trim() || null,
      observacao:       document.getElementById('ent-obs')?.value.trim() || null,
      data_agendada:    data,
      turno:            document.getElementById('ent-turno')?.value || 'qualquer',
      itens: itens.map(i => ({
        produto_id:    i.produto_id,
        produto_nome:  i.produto_nome,
        produto_sku:   i.produto_sku || null,
        quantidade:    i.quantidade,
        preco_unitario:i.preco_unitario,
        subtotal:      i.total,
      })),
      valor_total_entrega: itens.reduce((s, i) => s + i.total, 0),
    };

    // Atualiza endereço no cadastro do cliente (em background, sem bloquear).
    // Sempre o id LOCAL — inclusive pra cliente recém-cadastrado nesta
    // mesma venda, que ainda não tem remote_id nesse momento (a fila de
    // sync cuida de mandar pro Supabase assim que ele tiver um).
    if (selectedClient?.id) {
      window.pdv.clientes.atualizarEndereco(selectedClient.id, {
        telefone:    dadosEntrega.cliente_telefone || null,
        whatsapp:    dadosEntrega.cliente_whatsapp || null,
        cep:         dadosEntrega.cep || null,
        logradouro:  dadosEntrega.logradouro || null,
        numero:      dadosEntrega.numero || null,
        complemento: dadosEntrega.complemento || null,
        bairro:      dadosEntrega.bairro || null,
        cidade:      dadosEntrega.cidade || null,
        estado:      dadosEntrega.estado || null,
        referencia:  dadosEntrega.referencia || null,
        obs_entrega: dadosEntrega.observacao || null,
      }).catch(e => console.warn('[ENTREGA] Erro ao atualizar cliente:', e.message));
    }

    // Entrega confirmada → seguir para pagamento
    await abrirPagamento();
  }

  // Etapa 3: modal do código do vendedor
  // VENDEDOR OBRIGATÓRIO? No caixa completo, sim, a menos que a loja
  // desligue. No modo simples (mercearia: quem vende é quem está no caixa),
  // só se a loja ligar de propósito.
  async function _exigeVendedor() {
    const v = await window.pdv.config.get('config.exigir_vendedor');
    return window.MODO_SIMPLES ? v === true : v !== false;
  }

  async function _abrirModalVendedor() {
    if (window.MODO_SIMPLES && !vendedorAtual && !(await _exigeVendedor())) {
      _finalizarComVendedor();
      return;
    }
    const ultimoCodigo = vendedorAtual?.codigo || '';
    Modal.open(`
<div style="text-align:center;margin-bottom:20px">
  <div style="font-size:40px;margin-bottom:8px">👤</div>
  <div style="font-size:14px;color:var(--text2)">Informe o código do vendedor</div>
</div>
<input class="input" id="modal-vendedor-codigo" type="text" placeholder="Código do vendedor"
  value="${ultimoCodigo}"
  style="text-align:center;font-size:22px;letter-spacing:4px;font-family:'Syne',sans-serif"
  onkeydown="if(event.key==='Enter'){ if(PDV._vendedorAtualValido()) PDV._finalizarComVendedor(); else PDV._validarVendedor(); }">
<div id="modal-vendedor-nome" style="text-align:center;margin-top:10px;font-size:14px;color:var(--green);min-height:20px">
  ${vendedorAtual ? vendedorAtual.nome : ''}
</div>
<div class="modal-actions">
  <button class="btn btn-ghost" onclick="Modal.close()">Cancelar</button>
  <button class="btn btn-ghost" onclick="PDV._validarVendedor()">Verificar</button>
  <button class="btn btn-primary btn-lg" onclick="PDV._finalizarComVendedor()">✓ Finalizar</button>
</div>`, 'Código do Vendedor');
    setTimeout(() => {
      const inp = document.getElementById('modal-vendedor-codigo');
      if (inp) { inp.focus(); inp.select(); }
    }, 80);
  }

  function _vendedorAtualValido() {
    const codigo = document.getElementById('modal-vendedor-codigo')?.value?.trim();
    return vendedorAtual && vendedorAtual.codigo === codigo;
  }

  async function _validarVendedor() {
    const codigo = document.getElementById('modal-vendedor-codigo')?.value?.trim();
    if (!codigo) return;
    const v = await window.pdv.vendedores.getByCodigo(codigo);
    const nomeEl = document.getElementById('modal-vendedor-nome');
    if (v) {
      vendedorAtual = v;
      if (nomeEl) nomeEl.innerHTML = `<span style="color:var(--green)">✓ ${v.nome}</span>`;
    } else {
      vendedorAtual = null;
      if (nomeEl) nomeEl.innerHTML = `<span style="color:var(--red)">Vendedor não encontrado</span>`;
    }
  }

  // Etapa 4: finalizar de verdade
  // FASE 0.6D.1 — TRAVA DE FINALIZAÇÃO.
  //
  // Três entradas chamam esta função: o `onkeydown` do input do código
  // (~:1667), o botão "✓ Finalizar" (~:1674) e o atalho global de teclado
  // (~:2361). O listener global é de BOLHA e o handler do input não chama
  // `stopPropagation` — então UM único Enter, com o vendedor já validado,
  // percorre os dois e invoca esta função DUAS vezes, no mesmo despacho.
  //
  // Como ela tem `await` na primeira linha, antes do `Modal.close()`, a
  // segunda entrava com o carrinho ainda intacto: duas vendas locais, dois
  // UUIDs, dois números, estoque baixado duas vezes.
  //
  // Desabilitar o botão não resolve — o Enter não passa pelo botão. A trava
  // fica na função, que é o funil por onde as três entradas passam.
  //
  // O que ela NÃO é: idempotência. Reenvio depois de restart é protegido por
  // outra coisa — o `id` explícito em `montarInsert` (0.6C.6A) e o portão de
  // arbitragem (0.6C.6A.1).
  const _travaFinalizacao = ExecucaoUnica.criarExecucaoUnica();

  async function _finalizarComVendedor() {
    const { entrou, promise } = _travaFinalizacao(() => _finalizarComVendedorReal());
    if (!entrou) {
      console.warn('[PDV] Finalização ignorada — já existe uma em andamento');
      return;
    }
    return promise;
  }

  async function _finalizarComVendedorReal() {
    const codigo = document.getElementById('modal-vendedor-codigo')?.value?.trim();
    const exigirVendedor = await _exigeVendedor();

    if (codigo && !vendedorAtual) {
      await _validarVendedor();
      if (!vendedorAtual) { Toast.show('Código de vendedor inválido', 'error'); return; }
    }
    if (exigirVendedor && !vendedorAtual) {
      Toast.show('Informe o código do vendedor', 'warning');
      document.getElementById('modal-vendedor-codigo')?.focus();
      return;
    }

    Modal.close();
    const total = getTotal();
    const desconto = getDesconto();
    const eDevolucao = total < 0;
    const valorDevolver = eDevolucao ? Math.abs(total) : 0;
    const destinoDev = eDevolucao ? _destinoDevolucao(devolucaoModo, valorDevolver) : null;
    const cfgAll = await window.pdv.config.getAll();

    const venda = {
      // O vínculo entra AQUI, no comando de venda, e não numa variável global
      // lida depois. `db.vendas.registrar` o grava dentro da mesma transação
      // que cria a venda, baixa o estoque e enfileira — tudo ou nada.
      orcamento_id:            _orcamentoOrigem?.id ?? null,
      orcamento_revisao_base:  _orcamentoOrigem?.revisao_base ?? null,
      cliente_id:   selectedClient?.id   || null,
      cliente_nome: selectedClient?.nome || null,
      // Empresa de estoque (movimentação de saldo)
      empresa_id:          cfgAll?.['auth.usuario']?.empresa_estoque_id  || cfgAll?.['auth.empresa_id'] || null,
      deposito_id:         cfgAll?.['auth.usuario']?.deposito_id          || null,
      // Empresa fiscal (emissão de NFC-e / NF-e)
      empresa_fiscal_id:   cfgAll?.['auth.usuario']?.empresa_fiscal_id   || cfgAll?.['auth.empresa_id'] || null,
      empresa_fiscal_nome: cfgAll?.['auth.usuario']?.empresa_fiscal_nome  || null,
      operador_id: cfgAll?.['auth.usuario']?.id || null,
      operador_nome: cfgAll?.['auth.usuario']?.nome || 'Operador',
      vendedor_id: vendedorAtual?.id || null,
      vendedor_nome: vendedorAtual?.nome || null,
      vendedor_codigo: vendedorAtual?.codigo || null,
      subtotal: getSubtotal(),
      desconto,
      total,
      forma_pagamento: eDevolucao ? destinoDev.forma : payMethod,
      // Em quantas vezes passou. So o credito oferece a escolha; o resto é 1,
      // e devolucao nao é pagamento. `comporDaVendaLocal` le este campo e
      // `validarPagamento` recusa parcela em dinheiro, entao o 1 explicito
      // aqui é a resposta certa e nao um valor de enchimento.
      parcelas: (!eDevolucao && payMethod === 'credito') ? payParcelas : 1,
      // As partes da venda dividida. So viaja no Misto, e so com partes
      // somadas -- `registrar` usa esta lista quando ela existe e cai no
      // adaptador de forma unica quando nao. Os ids nascem na gravacao, no
      // SQLite, que é onde a identidade idempotente de cada pagamento mora.
      pagamentos: (!eDevolucao && payMethod === 'misto' && payComposicao.length)
        ? payComposicao.map((p, i) => ({ ...p, sequencia: i + 1 }))
        : undefined,
      valor_pago: eDevolucao ? 0 : valorPago,
      troco: eDevolucao ? destinoDev.troco : (payMethod === 'dinheiro' ? Math.max(0, valorPago - total) : 0),
      // Pagou (no todo ou em parte) com o CRÉDITO DO CLIENTE. Carteira (fiado)
      // não é uso de crédito — até a 1.18 este campo misturava os dois.
      usa_credito: !eDevolucao && _creditoNaVenda(total) > 0,
      devolucao: eDevolucao,
      valor_devolvido: valorDevolver,
      observacao: pedidoObservacao || null,
      itens: cart.map(i => ({
        produto_id: i.produto_id,
        produto_nome: i.produto_nome,
        produto_sku: i.produto_sku,
        quantidade: i.quantidade,
        preco_unitario: i.preco_unitario,
        desconto: i.desconto,
        total: i.total,
        origem_sugestao: i.origem_sugestao || null,
      }))
    };

    try {
      let result;
      const emEdicao = modoEdicao;

      if (emEdicao) {
        // ── MODO EDIÇÃO: atualizar venda existente ────────────────
        result = await window.pdv.vendas.editar(emEdicao.vendaId, venda.itens, {
          subtotal:        venda.subtotal,
          desconto:        desconto,
          total:           total,
          forma_pagamento: venda.forma_pagamento,
          valor_pago:      venda.valor_pago,
          troco:           venda.troco,
        });
        result = result || { numero: emEdicao.numero };
        Toast.show(`Venda #${emEdicao.numero} atualizada!`, 'success');
      } else if (eDevolucao) {
        result = await window.pdv.vendas.registrar(venda);
        if (destinoDev.geraCredito && selectedClient) {
          const remoteId = selectedClient.remote_id || selectedClient.id;
          await window.pdv.creditos.criarCredito(remoteId, selectedClient.nome,
            selectedClient.telefone || null, valorDevolver,
            `Devolução PDV #${result.numero}`);
        }
        Toast.show(`Devolução #${result.numero} — ${_rotuloDevolucao(destinoDev.forma)}: R$ ${fmtMoney(valorDevolver)}`, 'success');
      } else {
        const creditoUsadoVenda = _creditoNaVenda(total);
        const saldoAntes = creditoClienteDisponivel;
        result = await window.pdv.vendas.registrar(venda);
        Toast.show(`Venda #${result.numero} — ${vendedorAtual?.nome || 'OK'}`, 'success');
        // ⭐ O vendedor vê na hora o que ganhou com esta venda.
        const ganhoIncentivo = _incentivos.size ? Incentivos.ganhoDaVenda(cart, _incentivos, vendedorAtual?.id) : 0;
        if (ganhoIncentivo > 0) {
          Toast.show(`⭐ ${vendedorAtual?.nome ? vendedorAtual.nome.split(' ')[0] + ', você' : 'Você'} ganhou ${Incentivos.brl(ganhoIncentivo)} de incentivo nesta venda!`, 'success', 6000);
        }
        if (creditoUsadoVenda > 0) {
          Toast.show(`🎫 R$ ${fmtMoney(creditoUsadoVenda)} pagos com crédito · saldo do cliente: R$ ${fmtMoney(Math.max(0, saldoAntes - creditoUsadoVenda))}`, 'success');
        }
      }

      // Registrar entrega se houver dados agendados (apenas em venda nova, não edição)
      if (dadosEntrega && !eDevolucao && !emEdicao) {
        try {
          const cfgAll = await window.pdv.config.getAll();
          await window.pdv.entregas.salvar({
            ...dadosEntrega,
            venda_id:       result.remote_id || null,
            // 1.21: a entrega sobe ao sistema depois da venda, pelo id local.
            venda_local_id: result.id,
            venda_numero:   result.numero,
            numero_local:   String(result.numero),
            empresa_id:     cfgAll?.auth?.empresa_id || '',
            empresa_nome:   cfgAll?.auth?.usuario?.empresa_nome || '',
            created_at:     new Date().toISOString(),
          });
          Toast.show('Entrega agendada!', 'success');
        } catch (eErr) {
          console.warn('[ENTREGA] Erro ao salvar entrega:', eErr.message);
          Toast.show('Venda OK — entrega salva offline', 'warning');
        }
      }

      // A ENTREGA PRECISA SER GUARDADA ANTES DE `clearCart()`.
      //
      // `clearCart` zera `dadosEntrega` junto com o resto da tela — e ele roda
      // ANTES da impressao. Quem fosse ler `dadosEntrega` dentro de
      // `_enviarImpressao` leria `null`, e foi por isso que o cupom de uma
      // venda com entrega nunca teve endereco nenhum.
      //
      // Guardado dentro de `_ultimaVenda` tambem, e nao so passado adiante:
      // assim o botao Imprimir do comprovante reimprime o cupom COM o
      // endereco, em vez de uma segunda via pior que a primeira.
      const entregaDoCupom = (dadosEntrega && !eDevolucao) ? { ...dadosEntrega } : null;

      clearCart();
      _ultimaVenda = { id: result.id, numero: result.numero, remoteId: result.remote_id || null, venda, entrega: entregaDoCupom };

      // 0.6C.6A — a conversão JÁ ACONTECEU, dentro da transação da venda.
      //
      // Aqui não há mais nada a gravar: o orçamento saiu convertido e o item da
      // fila para avisar o servidor foi criado no mesmo COMMIT. O que sobrou é
      // limpar a tela.
      //
      // O que existia neste ponto era `marcarConvertido(...).catch(() => {})` —
      // uma chamada solta, pelo `anon`, com o erro engolido em duas camadas.
      // Se ela falhasse, a venda entrava e o orçamento continuava aberto sem
      // ninguém saber.
      if (_orcamentoOrigem) {
        _orcamentoOrigem = null;
        window._orcamentoParaConverter = null;
        const banner = document.getElementById('pdv-edicao-banner');
        if (banner) banner.style.display = 'none';
      }

      Modal.open(renderComprovante(result.numero, venda, result.remote_id), eDevolucao ? 'Comprovante de Devolução' : 'Comprovante');
      _setupComprovanteKeys();
      _enviarImpressao(result.numero, venda, entregaDoCupom);
      // Solta, de propósito: em "emitir em toda venda" a nota é um efeito da
      // venda, não um passo dela. A venda já está registrada e o comprovante
      // já está na tela — travar o caixa esperando a SEFAZ seria transformar
      // a automação no gargalo. Quem acompanha o desfecho é o Toast.
      _emitirAoFechar();
    } catch (err) {
      Toast.show('Erro ao registrar: ' + err.message, 'error');
    }
  }

  // ─── Atalhos teclado comprovante ──────────────────────────────────────
  //
  // O handler anterior é removido ANTES de registrar o novo, e isso não é
  // zelo: o comprovante passou a ser redesenhado no meio da vida (pedir CPF
  // da nota, voltar depois de emitir). O handler antigo só se auto-remove no
  // próximo keydown, então sem isto dois handlers ficariam vivos ao mesmo
  // tempo e um [F] viraria dois cliques — duas tentativas de emissão.
  let _handlerComprovante = null;

  function _setupComprovanteKeys() {
    _desligarComprovanteKeys();
    function handler(e) {
      if (!document.getElementById('btn-comprovante-nova')) { _desligarComprovanteKeys(); return; }
      const tag = (e.target || {}).tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;
      const k = e.key;
      if (k === 'Enter' || k === 'n' || k === 'N') { e.preventDefault(); document.getElementById('btn-comprovante-nova')?.click(); }
      else if (k === 'p' || k === 'P') { e.preventDefault(); document.getElementById('btn-comprovante-imprimir')?.click(); }
      else if (k === 'f' || k === 'F') { e.preventDefault(); document.getElementById('btn-comprovante-nfce')?.click(); }
      else if (k === 'Escape') { _desligarComprovanteKeys(); }
    }
    _handlerComprovante = handler;
    document.addEventListener('keydown', handler, true);
  }

  function _desligarComprovanteKeys() {
    if (!_handlerComprovante) return;
    document.removeEventListener('keydown', _handlerComprovante, true);
    _handlerComprovante = null;
  }

  // ─── NFC-e ──────────────────────────────────────────────────────────
  //
  // Quem emite é o servidor (`src/main/nfce.js` → /api/pdv/nfce). Esta tela
  // só decide QUANDO perguntar e o que dizer depois.
  //
  // O que havia aqui antes: emissão montada no terminal pela Focus, com
  // consulta de status em `setTimeout(5000)` e espelho no Base44. Nada disso
  // funcionava desde a migração — o token não existia mais em terminal nenhum
  // e `_autoEmitirNFCe` não era chamada de lugar nenhum.

  /** A nota sai sozinha ao fechar a venda? Só quando o gestor escolheu isso. */
  async function _emitirAoFechar() {
    if (!_politicaFiscal.emitir_ao_fechar) return;
    // Sem documento: em "emitir em toda venda" a nota é automática, e parar o
    // caixa para perguntar CPF em cada venda transformaria a automação em
    // atrito. Cliente com documento cadastrado sai identificado de todo jeito,
    // porque o servidor resolve isso pela venda.
    await _emitirEImprimirNota(null);
  }

  /**
   * [F] no comprovante. Três caminhos, nesta ordem:
   *   nota já emitida  → reimprime, não emite de novo
   *   política pede CPF → pergunta primeiro
   *   caso contrário    → emite direto
   */
  async function _emitirNFCeComprovante() {
    const uv = _ultimaVenda;
    if (!uv) { Toast.show('Nenhuma venda ativa', 'warning'); return; }

    if (uv.nfce?.numero) { await imprimirNotaDaVenda(uv.id); return; }
    if (!_politicaFiscal.emitir_no_balcao) {
      Toast.show('A emissão de nota pelo caixa está desligada para esta loja', 'warning', 7000);
      return;
    }
    if (_politicaFiscal.pedir_documento) { _abrirModalDocumentoNota(); return; }
    await _emitirEImprimirNota(null);
  }

  function _abrirModalDocumentoNota() {
    Modal.open(
      htmlDocumentoDaNota('PDV._confirmarDocumentoNota()', 'PDV._voltarAoComprovante()'),
      'Emitir NFC-e',
      'Venda #' + (_ultimaVenda?.numero ?? ''),
    );
    setTimeout(() => document.getElementById('nota-doc')?.focus(), 100);
  }

  async function _confirmarDocumentoNota() {
    const informado = documentoInformadoNaTela();
    if (!informado) return;   // o próprio campo já disse o que falta
    _voltarAoComprovante();
    await _emitirEImprimirNota(informado.digitos, informado.clienteId);
  }

  /** Volta à tela do comprovante sem perder o que já aconteceu nela. */
  function _voltarAoComprovante() {
    const uv = _ultimaVenda;
    if (!uv) { Modal.close(); return; }
    Modal.open(renderComprovante(uv.numero, uv.venda), 'Comprovante');
    _setupComprovanteKeys();
  }

  async function _emitirEImprimirNota(cpfCnpj, clienteId) {
    const uv = _ultimaVenda;
    if (!uv) return;

    const r = await emitirNotaDaVenda(uv.id, cpfCnpj, clienteId);
    if (!r.ok) return;

    uv.nfce = { numero: r.numero || null, serie: r.serie || null, chave: r.chave || null };

    // Redesenha para o botão virar "reimprimir" e o número da nota aparecer.
    // Só quando o comprovante ainda está aberto: em "emitir em toda venda" a
    // nota pode terminar depois de o operador já ter aberto outra venda, e
    // reabrir o comprovante dele por cima disso seria roubar a tela.
    if (document.getElementById('btn-comprovante-nova')) _voltarAoComprovante();

    await imprimirNotaDaVenda(uv.id);
  }

  async function _reimprimir(numero) {
    const uv = _ultimaVenda;
    if (!uv) return;
    const ok = await _enviarImpressao(uv.numero, uv.venda, uv.entrega || null, { forcar: true });
    // Só o sucesso é anunciado aqui. A falha já foi avisada COM O MOTIVO por
    // `_enviarImpressao`; repetir um "não foi possível" genérico por cima
    // apagaria a única informação útil da tela.
    if (ok) Toast.show('Enviado para impressão', 'success');
  }

  async function _enviarImpressao(numero, venda, entrega = null, { forcar = false } = {}) {
    try {
      const auto = await window.pdv.config.get('config.imprimir_automatico');
      // `forcar` e o clique no botao Imprimir. O automatico decide se imprime
      // SOZINHA ao fechar a venda; nao decide se a loja pode imprimir.
      if (!auto && !forcar) return false;
      const dados = {
        numero,
        empresa_nome: (await window.pdv.config.get('auth.usuario'))?.empresa_nome || 'VargasNexus PDV',
        vendedor_nome: venda.vendedor_nome || null,
        cliente_nome: venda.cliente_nome || null,
        // O endereco entra no cupom da venda. Antes so existia no comprovante
        // de entrega, que e outro documento e outro botao — quem imprimia o
        // cupom nao tinha para onde mandar a mercadoria.
        entrega: entrega || null,
        itens: (venda.itens || []).map(i => ({
          produto_nome: i.produto_nome,
          quantidade: i.quantidade,
          preco_unitario: i.preco_unitario,
          subtotal: i.total,
        })),
        subtotal: venda.subtotal,
        desconto: venda.desconto || 0,
        total: venda.total,
        forma_pagamento: venda.forma_pagamento,
        valor_pago: venda.valor_pago,
        troco: venda.troco || 0,
        observacao: venda.observacao || null,
        created_at: venda.created_at || new Date().toISOString(),
      };
      // A mesma regra dos outros documentos, decidida no main — e agora no
      // MESMO despachante que a tela de Vendas usa (`imprimirCupom`, em
      // app.js). Duas cópias da escolha eram duas respostas possíveis para a
      // mesma pergunta, e no terminal que hospeda o servidor de impressão
      // elas respondiam diferente.
      const r = await imprimirCupom(dados);
      if (!r.ok) { _avisarFalhaImpressao(r.erro); return false; }
      return true;
    } catch (e) {
      console.warn('[PRINT] Erro ao enviar impressão:', e.message);
      _avisarFalhaImpressao(e.message);
      return false;
    }
  }

  // O motivo entra no aviso. "Não foi possível imprimir" sozinho manda o
  // operador adivinhar entre impressora desligada, nome errado e servidor
  // fora do ar — e foi justamente essa adivinhação que custou a descoberta
  // deste defeito.
  function _avisarFalhaImpressao(motivo) {
    Toast.show('Impressão: ' + (motivo || 'não foi possível imprimir'), 'warning', 8000);
  }

  // Mantido para compatibilidade (não usado mais na UI mas chamado internamente)
  function setPayment(method) { payMethod = method; }
  function calcTroco() {}
  async function finalizarVenda() {
    if (cart.length === 0) { Toast.show('Carrinho vazio', 'warning'); return; }
    // Se há itens para entrega → confirmar entrega ANTES do pagamento
    if (_itensParaEntrega().length > 0) {
      _abrirModalEntrega();
    } else {
      await abrirPagamento();
    }
  }

  /**
   * O botão da nota, nos três estados que ele pode ter.
   *
   * Loja que não emite pelo caixa não ganha botão nenhum: oferecer [F] para
   * depois recusar é pior do que não oferecer. Venda que já tem nota troca
   * "emitir" por "reimprimir", porque apertar [F] duas vezes não pode virar
   * duas notas — e o número da nota aparece ali para o operador poder dizer
   * ao cliente.
   */
  function _botaoDaNota() {
    const nota = _ultimaVenda?.nfce;
    if (nota?.numero) {
      return `
  <button id="btn-comprovante-nfce" class="btn btn-ghost" style="color:var(--green)" onclick="PDV._emitirNFCeComprovante()"
    title="Chave: ${nota.chave || ''}">
    🧾 Reimprimir NFC-e ${nota.numero} <span style="font-size:10px;opacity:.6">[F]</span>
  </button>`;
    }
    if (!_politicaFiscal.emitir_no_balcao) return '';
    return `
  <button id="btn-comprovante-nfce" class="btn btn-ghost" onclick="PDV._emitirNFCeComprovante()">
    📄 Emitir NFC-e <span style="font-size:10px;opacity:.6">[F]</span>
  </button>`;
  }

  function renderComprovante(numero, venda) {
    const itensVenda = venda.itens.filter(i => i.quantidade > 0);
    const itensDevol = venda.itens.filter(i => i.quantidade < 0);
    const totalVenda = itensVenda.reduce((s, i) => s + i.total, 0);
    const totalDevol = itensDevol.reduce((s, i) => s + i.total, 0); // negativo

    const linhaItem = (i, cor) => `
    <div style="display:flex;justify-content:space-between;margin-bottom:4px${cor ? ';color:' + cor : ''}">
      <span>${i.produto_nome} × ${Math.abs(i.quantidade)}</span>
      <span>R$ ${fmtMoney(Math.abs(i.total))}</span>
    </div>`;

    const secaoVendas = itensVenda.length ? `
  <div style="font-size:10px;font-weight:700;color:var(--text3);letter-spacing:1px;margin-bottom:4px">VENDAS</div>
  ${itensVenda.map(i => linhaItem(i)).join('')}
  <div style="display:flex;justify-content:space-between;color:var(--text2);margin-top:2px;padding-top:4px;border-top:1px dotted var(--border2)">
    <span>Subtotal vendas</span><span>R$ ${fmtMoney(totalVenda)}</span>
  </div>` : '';

    const secaoDevol = itensDevol.length ? `
  <div style="font-size:10px;font-weight:700;color:var(--red);letter-spacing:1px;margin:10px 0 4px">DEVOLUÇÕES</div>
  ${itensDevol.map(i => linhaItem(i, 'var(--red)')).join('')}
  <div style="display:flex;justify-content:space-between;color:var(--red);margin-top:2px;padding-top:4px;border-top:1px dotted var(--border2)">
    <span>Total devoluções</span><span>- R$ ${fmtMoney(Math.abs(totalDevol))}</span>
  </div>` : '';

    return `
<div style="font-family:monospace;font-size:13px;line-height:1.6;max-width:360px;margin:0 auto">
  <div style="text-align:center;margin-bottom:16px">
    <div style="font-family:'Syne',sans-serif;font-size:18px;font-weight:800">PDV VARGAS</div>
    <div style="color:var(--text2);font-size:12px">Venda #${numero} — ${new Date().toLocaleString('pt-BR')}</div>
    ${venda.vendedor_nome ? `<div style="font-size:11px;color:var(--text3)">Vendedor: ${venda.vendedor_nome}</div>` : ''}
    ${venda.cliente_nome || (venda.cliente_id ? 'Cliente' : '') ? `<div style="font-size:11px;color:var(--text3)">Cliente: ${venda.cliente_nome || '-'}</div>` : ''}
  </div>
  <div style="border-top:1px dashed var(--border2);border-bottom:1px dashed var(--border2);padding:10px 0;margin:10px 0">
    ${secaoVendas}
    ${secaoDevol}
  </div>
  ${venda.desconto > 0 ? `<div style="display:flex;justify-content:space-between;color:var(--green)"><span>Desconto</span><span>- R$ ${fmtMoney(venda.desconto)}</span></div>` : ''}
  <div style="display:flex;justify-content:space-between;font-family:'Syne',sans-serif;font-size:18px;font-weight:700;margin-top:10px;border-top:1px dashed var(--border2);padding-top:10px">
    <span>TOTAL</span><span style="color:${venda.total < 0 ? 'var(--red)' : 'var(--accent)'}">R$ ${fmtMoney(Math.abs(venda.total))}</span>
  </div>
  ${venda.total < 0
    ? `<div style="margin-top:10px;color:var(--green);font-size:13px;font-weight:700">${_rotuloDevolucao(venda.forma_pagamento)}: R$ ${fmtMoney(Math.abs(venda.total))}</div>`
    : `<div style="margin-top:10px;color:var(--text2);font-size:12px">Pagamento: ${venda.forma_pagamento === 'credito_cliente' ? 'CRÉDITO DO CLIENTE' : String(venda.forma_pagamento || '').toUpperCase()}</div>
  ${venda.troco > 0 ? `<div style="color:var(--green)">Troco: R$ ${fmtMoney(venda.troco)}</div>` : ''}`}
</div>
<div class="modal-actions" style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:8px;margin-top:16px">
  <button id="btn-comprovante-nova" class="btn btn-primary btn-lg" onclick="Modal.close()" style="grid-column:1/-1;font-size:15px">
    🛒 Nova Venda <span style="font-size:11px;opacity:.7;font-weight:400">[Enter]</span>
  </button>
  <button id="btn-comprovante-imprimir" class="btn btn-ghost" onclick="PDV._reimprimir(${numero})">
    🖨️ Imprimir <span style="font-size:10px;opacity:.6">[P]</span>
  </button>
  ${_botaoDaNota()}
  <button id="btn-comprovante-fechar" class="btn btn-ghost" style="font-size:11px;color:var(--text3)" onclick="Modal.close()">
    Fechar <span style="font-size:10px;opacity:.6">[ESC]</span>
  </button>
</div>`;
  }

  // ─── Cliente ──────────────────────────────────────────────────
  async function openClientSearch() {
    const html = `
<input class="input" id="client-search" placeholder="Nome, CPF ou telefone..."
  oninput="PDV.searchClientes(this.value)" autocomplete="off">
<div id="client-results" style="margin-top:12px;max-height:300px;overflow-y:auto"></div>
<div class="modal-actions">
  <button class="btn btn-ghost" onclick="Modal.close()">Cancelar</button>
  ${podePermissao('cadastrar_cliente_pdv') ? `<button class="btn btn-ghost btn-sm" onclick="PDV._abrirNovoCliente()">+ Novo Cliente</button>` : ''}
  ${selectedClient ? `<button class="btn btn-danger btn-sm" onclick="PDV.clearClient()">Remover</button>` : ''}
</div>`;
    Modal.open(html, 'Selecionar Cliente', 'Busque pelo nome ou CPF');
    setTimeout(() => document.getElementById('client-search')?.focus(), 100);
  }

  async function _abrirNovoCliente() {
    Modal.open(`
<div class="form-group"><label class="form-label">Nome *</label>
  <input class="input" id="nc-nome" placeholder="Nome completo"></div>
<div class="form-group"><label class="form-label">CPF / CNPJ</label>
  <input class="input" id="nc-cpf" placeholder="000.000.000-00"></div>
<div class="form-group"><label class="form-label">Telefone</label>
  <input class="input" id="nc-tel" placeholder="(00) 00000-0000"></div>
<div class="modal-actions">
  <button class="btn btn-ghost" onclick="PDV.openClientSearch()">Voltar</button>
  <button class="btn btn-primary" onclick="PDV._salvarNovoCliente()">Cadastrar</button>
</div>`, 'Novo Cliente');
    setTimeout(() => document.getElementById('nc-nome')?.focus(), 100);
  }

  async function _salvarNovoCliente() {
    const nome     = document.getElementById('nc-nome')?.value.trim();
    const cpf_cnpj = document.getElementById('nc-cpf')?.value.trim() || null;
    const telefone = document.getElementById('nc-tel')?.value.trim() || null;
    if (!nome) { Toast.show('Informe o nome do cliente', 'warning'); return; }
    try {
      const id = await window.pdv.clientes.salvar({ nome, cpf_cnpj, telefone });
      // salvar retorna apenas o id — montar objeto completo para selectedClient
      selectedClient = { id, nome, cpf_cnpj, telefone, limite_credito: 0, saldo_credito: 0, saldo_devedor: 0 };
      renderClientBar();
      Modal.close();
      Toast.show(`Cliente "${nome}" cadastrado`, 'success');
    } catch (e) {
      Toast.show('Erro ao cadastrar: ' + e.message, 'error');
    }
  }

  async function searchClientes(val) {
    const clientes = await window.pdv.clientes.buscar(val);
    const el = document.getElementById('client-results');
    if (!el) return;
    el.innerHTML = clientes.map(c => `
      <div class="search-item" onclick="PDV.selectClient(${JSON.stringify(c).replace(/"/g, '&quot;')})">
        <div class="search-item-emoji">👤</div>
        <div class="search-item-info">
          <div class="search-item-name">${c.nome}</div>
          <div class="search-item-sku">${c.cpf_cnpj || ''} ${c.telefone || ''}</div>
        </div>
        <div style="text-align:right;font-size:12px">
          <div style="color:var(--text3)">Limite: R$ ${fmtMoney(c.limite_credito || 0)}</div>
        </div>
      </div>`).join('') || '<div class="empty-state" style="padding:20px 0"><p>Nenhum cliente encontrado</p></div>';
  }

  function selectClient(c) {
    selectedClient = c;
    renderClientBar();
    renderSugestoes();
    Modal.close();
    _avisarCreditoDoCliente(c);
    if (window.MODO_SIMPLES && _fiadoPendente) setTimeout(() => _pagarSimples('fiado'), 150);
  }

  // O CRÉDITO DO CLIENTE NA HORA EM QUE ELE É ESCOLHIDO. Primeiro o servidor
  // (um crédito lançado no painel agora há pouco já aparece); sem internet,
  // vale o que o terminal tem. Com saldo, o vendedor é avisado — é o momento
  // de oferecer: "o senhor tem R$ 23,06 de crédito, quer usar?".
  async function _avisarCreditoDoCliente(c) {
    const remoteId = c?.remote_id || c?.id;
    if (!remoteId) return;
    await window.pdv.creditos.atualizarDoCliente?.(remoteId)?.catch?.(() => null);
    if (selectedClient !== c) return; // trocou de cliente enquanto buscava
    await renderClientBar();
    if (creditoClienteDisponivel > 0) {
      Toast.show(`🎫 ${c.nome} tem R$ ${fmtMoney(creditoClienteDisponivel)} de crédito — ofereça para usar nesta compra`, 'success');
    }
  }

  async function _lerCreditoCliente() {
    if (!selectedClient) { creditoClienteDisponivel = 0; return 0; }
    const remoteId = selectedClient.remote_id || selectedClient.id;
    const r = await window.pdv.creditos.resumo(remoteId).catch(() => null);
    creditoClienteDisponivel = Math.max(0, Math.round(Number(r?.total_saldo || 0) * 100) / 100);
    return creditoClienteDisponivel;
  }

  function clearClient() {
    selectedClient = null;
    renderClientBar();
    Modal.close();
  }

  function showProductImage(produto) {
    const wrap = document.getElementById('pdv-produto-img');
    const img  = document.getElementById('pdv-produto-img-el');
    const nome = document.getElementById('pdv-produto-img-nome');
    if (!wrap || !img) return;
    if (produto.foto_url) {
      img.src = produto.foto_url;
      img.onerror = () => { wrap.style.display = 'none'; };
      img.onload  = () => { wrap.style.display = 'block'; };
      if (nome) nome.textContent = produto.nome;
    } else {
      wrap.style.display = 'none';
    }
  }

  async function renderClientBar() {
    const el = document.getElementById('pdv-client-bar');
    if (!el) return;
    if (selectedClient) {
      // EM ABERTO é o fiado: o que o cliente DEVE (`saldo_devedor`, que o
      // servidor calcula das contas a receber). O CRÉDITO é o contrário: o
      // que a loja deve a ele. Até a 1.18 os dois vinham da mesma tabela e o
      // crédito aparecia em vermelho, como dívida, e ainda comia o limite.
      const emAberto = Math.max(0, Number(selectedClient.saldo_devedor || 0));
      const disponivel = Math.max(0, (selectedClient.limite_credito || 0) - emAberto);
      const credito = await _lerCreditoCliente();
      el.innerHTML = `
        <div style="display:flex;align-items:center;gap:8px">
          <span>👤</span>
          <div>
            <div style="font-weight:500;font-size:13px">${selectedClient.nome}</div>
            <div style="font-size:11px;color:var(--text2)">
              Limite: R$ ${fmtMoney(selectedClient.limite_credito || 0)} ·
              Em aberto: <span style="color:${emAberto > 0 ? 'var(--red)' : 'var(--text2)'}">R$ ${fmtMoney(emAberto)}</span> ·
              Disponível: <span style="color:${disponivel > 0 ? 'var(--green)' : 'var(--red)'}">R$ ${fmtMoney(disponivel)}</span>
              ${credito > 0 ? ` · <span style="color:var(--green);font-weight:700">🎫 Crédito: R$ ${fmtMoney(credito)}</span>` : ''}
            </div>
          </div>
        </div>
        <div class="flex gap-8">
          ${credito > 0 ? `<button class="btn btn-ghost btn-sm" style="color:var(--green)" onclick="PDV.verContaCliente()">Ver créditos</button>` : ''}
          <button class="btn btn-ghost btn-sm" onclick="PDV.openClientSearch()">Trocar</button>
        </div>`;
    } else {
      creditoClienteDisponivel = 0;
      el.innerHTML = `
        <span class="text-muted" style="font-size:12px">👤 Sem cliente</span>
        <button class="btn btn-ghost btn-sm" onclick="PDV.openClientSearch()">+ Selecionar</button>`;
    }
  }

  // OS CRÉDITOS DO CLIENTE — o que a loja deve a ele, para usar em compras.
  // Só consulta: usar é pela forma de pagamento "Créd. cliente". Até a 1.18
  // esta tela tratava o crédito como dívida e tinha um botão "Receber", que
  // dava baixa no vale como se o cliente estivesse pagando.
  async function verContaCliente() {
    if (!selectedClient) return;
    const remoteId = selectedClient.remote_id || selectedClient.id;
    const creditos = await window.pdv.creditos.getAbertos(remoteId).catch(() => []);
    const total = creditos.reduce((s, c) => s + Number(c.saldo_atual || 0), 0);
    const ORIGEM = { devolucao: 'Devolução', troca: 'Troca', adiantamento: 'Adiantamento',
      pagamento_excedente: 'Pagamento a mais', ajuste: 'Ajuste', manual: 'Manual' };

    const lista = !creditos.length
      ? '<div style="color:var(--text3);text-align:center;padding:24px">Nenhum crédito disponível</div>'
      : creditos.map(cr => `
<div style="background:var(--bg3);border:1px solid var(--border);border-radius:8px;padding:10px 12px;margin-bottom:6px" class="flex-between">
  <div>
    <div style="font-size:12px;font-weight:600">${ORIGEM[cr.origem] || 'Crédito'}${cr.venda_origem_numero ? ' · Venda #' + cr.venda_origem_numero : ''}</div>
    <div style="font-size:11px;color:var(--text3)">${cr.created_date ? new Date(cr.created_date).toLocaleDateString('pt-BR') : ''}${cr.observacao ? ' · ' + cr.observacao : ''}</div>
  </div>
  <div style="text-align:right">
    <div style="font-size:11px;color:var(--text3)">de R$ ${fmtMoney(cr.valor_original)}</div>
    <div style="font-weight:700;color:var(--green)">R$ ${fmtMoney(cr.saldo_atual)}</div>
  </div>
</div>`).join('');

    Modal.open(`
<div style="background:var(--bg3);border-radius:8px;padding:12px;text-align:center;margin-bottom:12px">
  <div style="font-size:10px;color:var(--text3)">CRÉDITO DISPONÍVEL PARA USAR EM COMPRAS</div>
  <div class="font-syne" style="font-size:24px;font-weight:800;color:var(--green)">R$ ${fmtMoney(total)}</div>
  <div style="font-size:11px;color:var(--text3);margin-top:4px">Para usar: no pagamento (F9), escolha 🎫 Créd. cliente — ou "Usar crédito", que divide sozinho quando o crédito não cobre tudo.</div>
</div>
<div style="max-height:320px;overflow:auto">${lista}</div>
<div class="modal-actions"><button class="btn btn-ghost" onclick="Modal.close()">Fechar</button></div>
`, `Créditos — ${selectedClient.nome}`);
  }

  // ─── Cursor invisível ao digitar ─────────────────────────────
  function initCursorHide() {
    let _cursorHideTimer = null;
    let _cursorHidden = false;
    document.addEventListener('keydown', (e) => {
      // Apenas teclas que produzem texto ou são de navegação do PDV
      if (e.ctrlKey || e.altKey || e.metaKey) return;
      if (!_cursorHidden) {
        document.body.style.cursor = 'none';
        _cursorHidden = true;
      }
    });
    document.addEventListener('mousemove', () => {
      if (_cursorHidden) {
        document.body.style.cursor = '';
        _cursorHidden = false;
      }
    });
  }

  // ─── Atalhos globais de teclado ──────────────────────────────
  function initKeyboard() {
    document.addEventListener('keydown', (e) => {
      if (!document.getElementById('pdv-search')) return; // PDV não está ativo

      const modalAberto = document.getElementById('modal-overlay')?.classList.contains('open');
      const tag = e.target.tagName;
      const emInput = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';

      if (_teclaSimples(e, modalAberto)) return;

      // ── F2: foco na busca ──────────────────────────────────────
      if (e.key === 'F2') {
        e.preventDefault();
        fecharQtyPanel();
        const s = document.getElementById('pdv-search');
        if (s) { s.focus(); s.select(); }
        return;
      }

      // ── F9: pagamento ──────────────────────────────────────────
      if (e.key === 'F9') {
        e.preventDefault();
        if (!modalAberto) finalizarVenda();
        return;
      }

      // ── F3: buscar cliente ─────────────────────────────────────
      if (e.key === 'F3') {
        e.preventDefault();
        if (!modalAberto) openClientSearch();
        return;
      }

      // ── F8: limpar carrinho ────────────────────────────────────
      if (e.key === 'F8') {
        e.preventDefault();
        if (!modalAberto) _confirmarLimparCarrinho();
        return;
      }

      // ── F7: colocar em espera ──────────────────────────────────
      if (e.key === 'F7') {
        e.preventDefault();
        if (!modalAberto) colocarEmEspera();
        return;
      }

      // ── Histórico da devolução: ENTER ou ESC fecham ───────────
      // A tecla que bateu o -1 (ENTER na quantidade) chega aqui com a janela
      // já aberta; o carimbo de tempo impede que ela mesma a feche.
      if (modalAberto && _histDev && document.getElementById('hist-dev')
          && (e.key === 'Enter' || e.key === 'Escape')) {
        e.preventDefault();
        if (e.timeStamp > _histDev.abertoEm && !e.repeat) _fecharHistoricoDevolucao();
        return;
      }

      // ── ESC no modal de falta: fecha e devolve o teclado a lista ──
      if (e.key === 'Escape' && modalAberto && document.getElementById('fpdv-qty')) {
        e.preventDefault();
        _fecharFaltaPDV();
        return;
      }

      // ── ESC no pedido de CPF da nota: volta ao comprovante ────
      //
      // Antes do ESC genérico: o modal da nota tem `btn-primary` próprio
      // (emitir), então o seletor de baixo não o reconhece — e fechar tudo
      // faria o operador perder o comprovante por desistir de informar CPF.
      if (e.key === 'Escape' && modalAberto && document.getElementById('nota-doc')) {
        e.preventDefault();
        _voltarAoComprovante();
        return;
      }

      // ── ESC no comprovante: fecha e volta para busca ──────────
      if (e.key === 'Escape' && modalAberto) {
        const temComprovante = document.querySelector('.modal-actions .btn-primary[onclick="Modal.close()"]');
        if (temComprovante) {
          e.preventDefault();
          Modal.close();
          setTimeout(() => {
            const s = document.getElementById('pdv-search');
            if (s) { s.focus(); s.select(); }
          }, 100);
          return;
        }
      }

      // ── Qualquer letra/número fora de input → foca na busca ───
      if (!modalAberto && !emInput) {
        const isPrintable = e.key.length === 1 && !e.ctrlKey && !e.altKey && !e.metaKey;
        if (isPrintable) {
          const s = document.getElementById('pdv-search');
          if (s && document.activeElement !== s) {
            s.focus();
            // não preventDefault para o caractere cair no input
          }
        }
      }

      // ── Devolução: 1-5 escolhem como o cliente recebe ─────────
      if (modalAberto && !emInput && document.querySelector('.dev-opt')) {
        const devMap = { '1': 'credito', '2': 'dinheiro', '3': 'pix', '4': 'debito', '5': 'credito_cartao' };
        if (devMap[e.key]) { e.preventDefault(); PDV._selectDevolucao(devMap[e.key]); return; }
        if (e.key === 'Enter') { e.preventDefault(); PDV._confirmarDevolucao(); return; }
      }

      // ── Enter na janela de pagamento do modo simples = confirmar
      if (modalAberto && e.key === 'Enter' && document.getElementById('ps-dlg')) {
        e.preventDefault();
        PDV._confirmarSimples();
        return;
      }

      // ── Atalhos numéricos no modal de pagamento (1-6) ─────────
      if (modalAberto && !emInput) {
        const payMap = { '1':'dinheiro','2':'pix','3':'credito','4':'debito','5':'carteira','6':'misto','7':'credito_cliente' };
        if (payMap[e.key] && document.querySelector('.pay-opt')) {
          e.preventDefault();
          const btn = document.querySelector(`.pay-opt[data-pay="${payMap[e.key]}"]`);
          if (btn) { PDV._selectPay(payMap[e.key], btn); }
          return;
        }
        // Enter no modal de pagamento = confirmar
        if (e.key === 'Enter' && document.querySelector('.pay-opt')) {
          e.preventDefault();
          PDV._confirmarPagamento();
          return;
        }
        // Enter no modal de vendedor = validar/finalizar
        if (e.key === 'Enter' && document.getElementById('modal-vendedor-codigo')) {
          e.preventDefault();
          PDV._finalizarComVendedor();
          return;
        }
      }
    });
  }

  function entrarModoEdicao(venda) {
    // Limpar estado atual
    cart = [];
    dadosEntrega = null;
    vendedorAtual = null;
    payMethod = venda.forma_pagamento || 'dinheiro';
    // Venda JA PAGA que volta para edicao: a forma e conhecida, foi registrada
    // com ela. Reabrir cobrando o cheio mudaria o preco de uma venda que o
    // cliente ja pagou.
    formaEscolhida = true;
    semPromocao = false;
    // A venda que volta para edicao nao traz parcela: o servidor nao a
    // devolve neste caminho. Reabrir em 1 e deixar o operador reinformar é
    // melhor que herdar um numero que pode nao ser o daquela venda.
    payParcelas = 1;
    payComposicao = [];
    valorPago = 0;
    // Edição de venda não altera observação (a tela de edição não manda
    // esse campo pro servidor) — evita mostrar no botão uma nota antiga
    // sem relação com o pedido em edição, ou dar a entender que dá pra
    // trocar a observação por aqui.
    pedidoObservacao = '';
    _atualizarBotaoObservacao();

    // Guardar referência da venda original
    modoEdicao = { vendaId: venda.id, numero: venda.numero, remote_id: venda.remote_id || null };

    // Carregar itens no carrinho
    for (const item of (venda.itens || [])) {
      cart.push({
        produto_id:     item.produto_id,
        produto_nome:   item.produto_nome,
        produto_sku:    item.produto_sku || '',
        emoji:          '📦',
        quantidade:     item.quantidade,
        preco_unitario: item.preco_unitario,
        preco_custo:    0,
        desconto:       item.desconto || 0,
        total:          item.total,
        estoque_max:    9999,
        devolucao:      item.quantidade < 0,
        entregar:       false,
      });
    }

    // Carregar cliente se existir
    if (venda.cliente_id) {
      window.pdv.clientes.getById(venda.cliente_id).then(c => {
        if (c) { selectedClient = c; renderClientBar(); }
      }).catch(() => {});
    }

    // Atualizar desconto
    const elDesc = document.getElementById('pdv-desconto');
    if (elDesc) elDesc.value = venda.desconto || 0;

    // Mostrar banner
    const banner = document.getElementById('pdv-edicao-banner');
    const label  = document.getElementById('pdv-edicao-label');
    if (banner) banner.style.display = 'flex';
    if (label)  label.textContent = `✏️ Editando Venda #${venda.numero}`;

    renderCart();
    updateTotals();
    Toast.show(`Venda #${venda.numero} carregada para edição`, 'info');
  }

  function cancelarEdicao() {
    modoEdicao = null;
    const banner = document.getElementById('pdv-edicao-banner');
    if (banner) banner.style.display = 'none';
    clearCart();
    Toast.show('Edição cancelada', 'warning');
  }

  // Salva carrinho atual como orçamento (sem baixar estoque, sem financeiro)
  async function salvarComoOrcamento() {
    if (!cart.length) { Toast.show('Carrinho vazio', 'warning'); return; }

    const subtotal = getSubtotal();
    const desconto = getDesconto();
    const total = Math.max(0, subtotal - desconto);
    const usuario = await window.pdv.config.get('auth.usuario') || {};

    const orc = {
      cliente_id:       selectedClient?.id || null,
      cliente_nome:     selectedClient?.nome || null,
      cliente_telefone: selectedClient?.telefone || null,
      vendedor_nome:    vendedorAtual?.nome || usuario.nome || null,
      forma_pagamento:  payMethod || 'dinheiro',
      validade_dias:    7,
      subtotal, desconto, total,
      observacao:       pedidoObservacao || null,
      itens: cart.filter(i => i.quantidade > 0).map(i => ({
        produto_id:     i.produto_id,
        produto_nome:   i.produto_nome,
        produto_sku:    i.produto_sku || null,
        quantidade:     i.quantidade,
        preco_unitario: i.preco_unitario,
        desconto:       i.desconto || 0,
        total:          i.total,
      })),
    };

    try {
      const result = await window.pdv.orcamentos.registrar(orc);
      // O CARRINHO SAI DA TELA DEPOIS DE GRAVAR.
      //
      // Ele ficava, e a ideia era boa no papel: o cliente aceita na hora e o
      // orcamento vira venda sem redigitar. So que no balcao o que vem depois
      // de um orcamento e o PROXIMO cliente -- quem pediu orcamento saiu com
      // o papel para pensar. Com os itens parados ali, o operador tinha que
      // apagar linha por linha antes de atender.
      //
      // O caminho de converter em venda nao se perde: continua na tela de
      // Orcamentos, que carrega o carrinho de volta pelo numero.
      clearCart();
      Toast.show(
        `Orçamento #${result.numero} salvo. Carrinho limpo — para virar venda, abra Orçamentos e use Converter em venda.`,
        'success', 7000,
      );
    } catch (err) {
      Toast.show('Erro ao salvar orçamento: ' + err.message, 'error');
    }
  }

  // Carrega itens de um orçamento no carrinho (vindo de Orcamentos.converterEmVenda)
  async function carregarDoOrcamento(orc) {
    clearCart();
    modoEdicao = null;

    for (const item of (orc.itens || [])) {
      // Busca o produto local pelo produto_id ou sku para pegar emoji/unidade
      let prod = null;
      if (item.produto_id) {
        try { prod = await window.pdv.produtos.getById(item.produto_id); } catch {}
      }
      cart.push({
        produto_id:     item.produto_id || null,
        produto_nome:   item.produto_nome,
        produto_sku:    item.produto_sku || null,
        preco_unitario: item.preco_unitario,
        quantidade:     item.quantidade,
        desconto:       item.desconto || 0,
        total:          item.total,
        unidade:        prod?.unidade || 'UN',
        emoji:          prod?.emoji   || '📦',
        estoque_max:    9999,
        devolucao:      false,
        entregar:       false,
      });
    }

    if (orc.cliente_id) {
      try {
        const c = await window.pdv.clientes.getById(orc.cliente_id);
        if (c) { selectedClient = c; renderClientBar(); }
      } catch {}
    }

    const elDesc = document.getElementById('pdv-desconto');
    if (elDesc) elDesc.value = orc.desconto || 0;

    // Mostra banner de orçamento
    const banner = document.getElementById('pdv-edicao-banner');
    const label  = document.getElementById('pdv-edicao-label');
    if (banner) banner.style.display = 'flex';
    if (label)  label.textContent = `📝 Orçamento #${orc.numero} → converter em venda`;

    renderCart();
    updateTotals();

    // Quando venda for finalizada, marcar orçamento como convertido
    _orcamentoOrigem = {
      id: orc.id,
      numero: orc.numero,
      // `revisao` vem do snapshot autenticado (documento alheio); `revisao_base`
      // é o que o documento próprio guarda. Um dos dois existe.
      revisao_base: orc.revisao ?? orc.revisao_base ?? null,
    };
    window._orcamentoParaConverter = orc.id;   // só para o banner da UI
  }

  async function init() {
    SaudeVenda.init();
    // ⭐ Incentivos: agora e a cada 5 minutos (um intervalo só, mesmo com
    // init chamado de novo ao voltar para a tela).
    _carregarIncentivos();
    if (!_timerIncentivos) _timerIncentivos = setInterval(_carregarIncentivos, 5 * 60 * 1000);
    initKeyboard();
    initCursorHide();
    renderClientBar();
    carregarEsperas();
    _atualizarBotaoObservacao();
    const politica = await window.pdv.nfce.politica();
    if (politica && typeof politica.emissao_balcao === 'string') _politicaFiscal = politica;
    const termometro = await window.pdv.config.get('config_termometro');
    if (Array.isArray(termometro?.promo_formas) && termometro.promo_formas.length) {
      formasAvista = termometro.promo_formas;
    }
    if (window.MODO_SIMPLES) {
      _carregarBotoesSimples();
      renderCart();
      updateTotals();
    }
    // Restaurar carrinho se houver itens da sessão anterior
    if (cart.length > 0) {
      renderCart();
      updateTotals();
    }
  }

  // ══════════════════════════════════════════════════════════════════
  // CAIXA SIMPLES (plano Básico, 1.29)
  //
  // A mesma venda do caixa completo com outra cara: busca grande, carrinho em
  // tabela, botões de produto (os do dono + os mais vendidos, e um grupo por
  // categoria), e quatro formas de pagamento nas teclas F1–F4. Tudo o que
  // grava — carrinho, promoção, saúde da venda, limite do fiado, crédito,
  // finalização — é o código de sempre: os ids da tela são os mesmos.
  // ══════════════════════════════════════════════════════════════════

  let _simplesForma = 'dinheiro';   // forma acesa no painel
  let _simplesBotoes = { meus: [], grupos: [] };
  let _simplesGrupo = null;         // null = "Mais vendidos"; texto = categoria
  let _simplesProdutos = [];        // os botões que estão na tela
  let _proximoDevolucao = false;    // "Devolução" → o próximo produto entra negativo
  let _fiadoPendente = false;       // Fiado sem cliente → escolhe e continua

  function renderSimples() {
    const formas = CaixaSimples.FORMAS;
    const podeDesconto = podePermissao('dar_desconto_pdv');
    return `
<div class="ps-layout">
  <div class="ps-esq">
    <div class="pdv-espera-bar" id="pdv-espera-bar" style="display:none"></div>
    <div class="pdv-search-wrap ps-busca-wrap">
      <input class="input ps-busca" id="pdv-search"
        placeholder="🔍  Bipe o código de barras ou digite o nome do produto"
        oninput="PDV.onSearch(this.value)"
        onkeydown="PDV.onSearchKey(event)"
        autocomplete="off" autofocus>
      <div class="pdv-search-results" id="pdv-results" style="display:none"></div>
    </div>
${_qtyPanelHtml()}
    <div class="pdv-client-bar" id="pdv-client-bar">
      <span class="text-muted" style="font-size:12px">👤 Sem cliente</span>
      <button class="btn btn-ghost btn-sm" onclick="PDV.openClientSearch()">+ Selecionar</button>
    </div>
    <div id="pdv-edicao-banner" style="display:none"><span id="pdv-edicao-label"></span></div>
    <div id="pdv-entrega-badge" style="display:none"></div>

    <div class="ps-cart-head"><span>Produto</span><span>Qtd.</span><span>Preço</span><span>Total</span><span></span></div>
    <div class="pdv-cart ps-cart" id="pdv-cart"></div>
    <div id="pdv-sugestoes-wrap" style="display:none"></div>

    <div class="ps-botoes">
      <div class="ps-grupos" id="ps-grupos"></div>
      <div class="ps-grade" id="ps-grade"></div>
    </div>
  </div>

  <div class="ps-dir">
    <div class="ps-total-box" id="pdv-totals">
      <div class="ps-total-rot">TOTAL DA COMPRA</div>
      <div class="ps-total" id="pdv-total">R$ 0,00</div>
      <div class="ps-sub">Subtotal <span id="pdv-subtotal">R$ 0,00</span></div>
      <div class="ps-desc" id="ps-desc-row" style="display:none">
        <span>Desconto</span>
        <input class="input" id="pdv-desconto" type="number" min="0" step="0.01" value="0" oninput="PDV.updateTotals()">
        <select class="input" id="pdv-desconto-tipo" onchange="PDV.updateTotals()">
          <option value="valor">R$</option><option value="pct">%</option>
        </select>
      </div>
      <div id="pdv-incentivo-total" style="display:none"></div>
    </div>
    <div id="pdv-promo-resumo" style="display:none;margin:0 16px 8px;padding:8px 10px;background:var(--accent-bg);border:1px solid var(--border2);border-radius:8px;font-size:12px;line-height:1.6"></div>
    <div id="pdv-saude-wrap" style="display:none;overflow-y:auto;flex-shrink:0;max-height:120px"></div>

    <div class="ps-pergunta">Como o cliente vai pagar?</div>
    <div class="ps-formas">
      ${formas.map(f => `
      <button class="ps-forma ps-forma-${f.chave} ${f.chave === _simplesForma ? 'ativa' : ''}" data-forma="${f.chave}"
        onclick="PDV._pagarSimples('${f.chave}')">
        <span class="ps-forma-ico">${f.icone}</span>
        <span class="ps-forma-rot">${f.rotulo}</span>
        <span class="ps-tecla">${f.tecla}</span>
      </button>`).join('')}
    </div>
    <div class="ps-acoes">
      ${podeDesconto ? `<button class="btn btn-ghost" onclick="PDV._descontoSimples()">🏷️ Dar desconto</button>` : ''}
      <button class="btn btn-ghost" onclick="PDV._devolucaoSimples()">↩️ Devolução</button>
      <button class="btn btn-ghost" onclick="PDV.clearCart()" title="F8">🗑️ Limpar</button>
    </div>
    <div class="ps-final">
      <button class="ps-finalizar" id="btn-finalizar" onclick="PDV._pagarSimples()" disabled>Finalizar venda · F10</button>
    </div>
  </div>
</div>
${_estiloPdv()}
${_estiloSimples()}`;
  }

  function _estiloSimples() {
    return `<style>
.ps-layout{display:grid;grid-template-columns:1fr minmax(320px,400px);height:100%;overflow:hidden;background:#F4F6F8}
.ps-esq{display:flex;flex-direction:column;min-height:0;overflow:hidden;padding:14px 16px 12px;gap:10px}
.ps-busca-wrap{padding:0 !important;border:none !important;background:none !important}
.ps-busca{height:64px;font-size:20px !important;border:2px solid #1D4ED8 !important;border-radius:12px !important;background:#fff !important;padding:0 18px !important}
.ps-esq .pdv-client-bar{border-radius:10px;background:#fff;border:1px solid var(--border)}
.ps-cart-head{display:grid;grid-template-columns:1fr 130px 90px 100px 36px;gap:8px;padding:0 12px;font-size:11px;font-weight:700;color:var(--text3);text-transform:uppercase;letter-spacing:.5px}
.ps-cart{flex:1;min-height:120px;overflow-y:auto;background:#fff;border:1px solid var(--border);border-radius:12px;padding:0 !important}
.ps-linha{display:grid;grid-template-columns:1fr 130px 90px 100px 36px;gap:8px;align-items:center;padding:10px 12px;border-bottom:1px solid var(--border);font-size:15px;cursor:pointer}
.ps-linha:hover{background:#F8FAFC}
.ps-linha .ps-nome{font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ps-linha .ps-qtd{display:flex;align-items:center;gap:6px}
.ps-linha .ps-qtd b{min-width:38px;text-align:center}
.ps-linha .ps-tot{font-weight:700;text-align:right}
.ps-linha.dev{color:var(--red)}
.ps-vazio{padding:28px 0;text-align:center;color:var(--text3);font-size:14px}
.ps-botoes{flex-shrink:0;background:#fff;border:1px solid var(--border);border-radius:12px;padding:10px}
.ps-grupos{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px;align-items:center}
.ps-grupo{border:1px solid var(--border2);background:#fff;border-radius:999px;padding:6px 14px;font-size:13px;font-weight:600;cursor:pointer;color:var(--text2)}
.ps-grupo.ativo{background:#0F172A;border-color:#0F172A;color:#fff}
.ps-escolher{margin-left:auto;border:none;background:none;color:#1D4ED8;font-size:12px;font-weight:600;cursor:pointer}
.ps-grade{display:grid;grid-template-columns:repeat(4,1fr);gap:8px;max-height:212px;overflow-y:auto}
.ps-prod{height:96px;border:1px solid var(--border2);border-radius:10px;background:#F8FAFC;cursor:pointer;display:flex;flex-direction:column;justify-content:space-between;padding:10px;text-align:left;font-family:inherit}
.ps-prod:hover{border-color:#1D4ED8;background:#EFF6FF}
.ps-prod .n{font-size:14px;font-weight:600;color:var(--text);line-height:1.25;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}
.ps-prod .p{font-size:15px;font-weight:800;color:#15803D}
.ps-prod .p small{font-weight:500;color:var(--text3);font-size:11px}
.ps-prod.fix{border-color:#93C5FD}
.ps-dica{grid-column:1/-1;font-size:12px;color:var(--text3);padding:6px 2px}
/* A saúde da venda continua calculando (prejuízo pede autorização), mas o
   margem/lucro não fica na tela que o cliente vê do balcão. */
.ps-dir #pdv-saude-wrap{display:none !important}
.ps-dir{display:flex;flex-direction:column;background:#fff;border-left:1px solid var(--border);min-height:0;overflow-y:auto}
.ps-total-box{margin:16px;padding:16px 18px;background:#0F172A;color:#fff;border-radius:14px}
.ps-total-rot{font-size:11px;letter-spacing:1.5px;opacity:.7;font-weight:700}
.ps-total{font-size:50px;font-weight:800;line-height:1.1;margin-top:4px;color:#fff !important}
.ps-sub{font-size:12px;opacity:.7;margin-top:4px}
.ps-desc{display:flex;align-items:center;gap:6px;margin-top:10px;font-size:13px}
.ps-desc .input{width:80px;padding:4px 8px;font-size:14px;background:#1E293B;color:#fff;border-color:#334155}
.ps-desc select.input{width:60px}
.ps-pergunta{padding:4px 16px 8px;font-size:14px;font-weight:700;color:var(--text)}
.ps-formas{display:grid;grid-template-columns:1fr 1fr;gap:10px;padding:0 16px}
.ps-forma{position:relative;height:84px;border-radius:12px;border:2px solid var(--border2);background:#fff;cursor:pointer;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:4px;font-family:inherit}
.ps-forma-ico{font-size:24px}
.ps-forma-rot{font-size:16px;font-weight:700;color:var(--text)}
.ps-tecla{position:absolute;top:6px;right:8px;font-size:10px;font-weight:700;color:var(--text3);font-family:monospace}
.ps-forma-dinheiro.ativa{border-color:#15803D;background:#F0FDF4}
.ps-forma-pix.ativa{border-color:#1D4ED8;background:#EFF6FF}
.ps-forma-cartao.ativa{border-color:#475569;background:#F1F5F9}
.ps-forma-fiado.ativa{border-color:#B45309;background:#FFF7ED}
.ps-acoes{display:flex;gap:6px;padding:12px 16px 0;flex-wrap:wrap}
.ps-acoes .btn{flex:1;justify-content:center}
.ps-final{padding:12px 16px 16px;margin-top:auto}
.ps-finalizar{width:100%;height:68px;border:none;border-radius:14px;background:#15803D;color:#fff;font-size:20px;font-weight:800;cursor:pointer;font-family:inherit}
.ps-finalizar:disabled{opacity:.45;cursor:default}
.ps-dlg-total{text-align:center;margin-bottom:14px}
.ps-dlg-total div:first-child{font-size:12px;color:var(--text3);font-weight:700;letter-spacing:1px}
.ps-dlg-total div:last-child{font-size:34px;font-weight:800}
.ps-notas{display:grid;grid-template-columns:repeat(5,1fr);gap:6px;margin:10px 0}
.ps-notas button{height:44px;border-radius:10px;border:1px solid var(--border2);background:#fff;font-size:14px;font-weight:700;cursor:pointer}
.ps-notas button:hover{border-color:#15803D;background:#F0FDF4}
.ps-troco{border-radius:14px;padding:14px;text-align:center;background:#F0FDF4;border:2px solid #15803D}
.ps-troco div:first-child{font-size:12px;font-weight:700;color:#15803D;letter-spacing:1px}
.ps-troco div:last-child{font-size:44px;font-weight:800;color:#15803D;line-height:1.1}
.ps-troco.falta{background:#FEF2F2;border-color:#DC2626}
.ps-troco.falta div{color:#DC2626 !important}
.ps-cartao{display:grid;grid-template-columns:1fr 1fr;gap:10px}
.ps-cartao button{height:70px;border-radius:12px;border:2px solid var(--border2);background:#fff;font-size:17px;font-weight:700;cursor:pointer}
.ps-cartao button.ativa{border-color:#1D4ED8;background:#EFF6FF;color:#1D4ED8}
</style>`;
  }

  // ── Carrinho em tabela ───────────────────────────────────────────
  function _renderCartSimples(el) {
    if (cart.length === 0) {
      el.innerHTML = `<div class="ps-vazio">🛒 Nenhum produto ainda — bipe, digite ou toque num botão abaixo</div>`;
      return;
    }
    el.innerHTML = cart.map(item => `
      <div class="ps-linha ${item.devolucao ? 'dev' : ''}"
        ${!item.devolucao ? `onclick="PDV.abrirEditarItem('${item.produto_id}')" title="Toque para mudar quantidade ou preço"` : ''}>
        <div class="ps-nome">${item.produto_nome}${item.devolucao ? ' <small>(devolução)</small>' : ''}${item.em_promocao && !item.preco_manual && !semPromocao ? ' <small style="color:var(--accent)">🏷️</small>' : ''}</div>
        <div class="ps-qtd">
          <button class="qty-btn" onclick="event.stopPropagation();PDV.changeQty('${item.produto_id}',-1)">−</button>
          <b>${item.quantidade}</b>
          <button class="qty-btn" onclick="event.stopPropagation();PDV.changeQty('${item.produto_id}',1)">+</button>
        </div>
        <div>R$ ${fmtMoney(item.preco_unitario)}</div>
        <div class="ps-tot">R$ ${fmtMoney(item.total)}</div>
        <button class="remove-btn" title="Tirar da compra" onclick="event.stopPropagation();PDV.removeItem('${item.produto_id}')">✕</button>
      </div>`).join('');
    el.scrollTop = el.scrollHeight;
  }

  // ── Botões de produto ────────────────────────────────────────────
  async function _carregarBotoesSimples() {
    const fixados = await window.pdv.config.get('simples.botoes') || [];
    try {
      _simplesBotoes = await window.pdv.produtos.botoesCaixa(fixados) || { meus: [], grupos: [] };
    } catch (e) {
      console.warn('[CaixaSimples] botões:', e.message);
      _simplesBotoes = { meus: [], grupos: [] };
    }
    await _mostrarGrupoSimples(_simplesGrupo);
  }

  async function _mostrarGrupoSimples(grupo) {
    _simplesGrupo = grupo || null;
    if (_simplesGrupo && !_simplesBotoes.grupos.includes(_simplesGrupo)) _simplesGrupo = null;
    _simplesProdutos = _simplesGrupo
      ? await window.pdv.produtos.daCategoria(_simplesGrupo).catch(() => [])
      : _simplesBotoes.meus;
    const elG = document.getElementById('ps-grupos');
    const elP = document.getElementById('ps-grade');
    if (!elG || !elP) return;
    const pill = (rotulo, idx) => `<button class="ps-grupo ${(_simplesBotoes.grupos[idx] || null) === _simplesGrupo ? 'ativo' : ''}"
      onclick="PDV._grupoSimples(${idx})">${rotulo}</button>`;
    elG.innerHTML = pill('⭐ Mais vendidos', -1)
      + _simplesBotoes.grupos.map((g, i) => pill(_esc(g), i)).join('')
      + `<button class="ps-escolher" onclick="PDV._escolherBotoesSimples()">✏️ Escolher botões</button>`;
    if (_simplesProdutos.length === 0) {
      elP.innerHTML = `<div class="ps-dica">${_simplesGrupo
        ? 'Nenhum produto neste grupo.'
        : 'Os produtos que mais saem aparecem aqui sozinhos depois das primeiras vendas. Para escolher os seus, toque em “Escolher botões”.'}</div>`;
      return;
    }
    const temPeso = _simplesProdutos.some(p => CaixaSimples.ehPorPeso(p));
    elP.innerHTML = _simplesProdutos.map((p, i) => {
      const un = CaixaSimples.ehPorPeso(p) ? ` <small>/ ${_esc(String(p.unidade || 'kg').toLowerCase())}</small>` : '';
      return `<button class="ps-prod ${p.fixado ? 'fix' : ''}" onclick="PDV._tocarProdutoSimples(${i})" title="${_esc(p.nome)}">
        <span class="n">${_esc(p.nome)}</span>
        <span class="p">R$ ${fmtMoney(p.preco_venda)}${un}</span>
      </button>`;
    }).join('') + (temPeso ? `<div class="ps-dica">⚖️ Produto vendido por peso: toque e digite o peso (ex.: 0,350).</div>` : '');
  }

  function _esc(t) {
    return String(t == null ? '' : t).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  async function _tocarProdutoSimples(i) {
    const p = _simplesProdutos[i];
    if (!p) return;
    // O botão guarda o produto de quando a grade foi montada; o estoque e o
    // preço valem os de agora.
    const produto = await window.pdv.produtos.getById(p.id).catch(() => null) || p;
    selecionarProduto(produto);
    // Por peso ou devolução: o operador digita. O resto entra com 1 na hora.
    if (CaixaSimples.ehPorPeso(produto) || Number(document.getElementById('qp-qty')?.value) < 0) return;
    await confirmarQtyPreco();
  }

  async function _escolherBotoesSimples(busca) {
    const fixados = await window.pdv.config.get('simples.botoes') || [];
    const lista = await window.pdv.produtos.buscar(busca || '').catch(() => []);
    const marcado = new Set(fixados);
    Modal.open(`
<div style="font-size:13px;color:var(--text2);margin-bottom:10px">
  Toque nos produtos que devem ter botão no caixa (até 24). Os mais vendidos completam o resto sozinhos.
</div>
<input class="input" id="ps-escolher-busca" placeholder="🔍 Procurar produto" value="${_esc(busca || '')}"
  onkeydown="if(event.key==='Enter')PDV._escolherBotoesSimples(this.value)" style="margin-bottom:10px">
<div style="max-height:46vh;overflow-y:auto;border:1px solid var(--border);border-radius:8px">
  ${lista.slice(0, 60).map(p => `
  <label style="display:flex;align-items:center;gap:10px;padding:8px 12px;border-bottom:1px solid var(--border);cursor:pointer">
    <input type="checkbox" ${marcado.has(p.id) ? 'checked' : ''} onchange="PDV._alternarBotaoSimples('${p.id}', this)" style="width:18px;height:18px">
    <span style="flex:1">${_esc(p.nome)}</span>
    <span style="color:var(--text3)">R$ ${fmtMoney(p.preco_venda)}</span>
  </label>`).join('') || '<div style="padding:16px;color:var(--text3)">Nenhum produto encontrado.</div>'}
</div>
<div style="font-size:12px;color:var(--text3);margin-top:8px">${fixados.length} de 24 escolhidos</div>
<div class="modal-actions">
  <button class="btn btn-primary" onclick="Modal.close();PDV._grupoSimples(-1)">Pronto</button>
</div>`, 'Botões do caixa');
    setTimeout(() => document.getElementById('ps-escolher-busca')?.focus(), 60);
  }

  async function _alternarBotaoSimples(id, chk) {
    const antes = await window.pdv.config.get('simples.botoes') || [];
    const depois = CaixaSimples.alternarBotao(antes, id);
    if (chk && chk.checked && !depois.includes(id)) {
      chk.checked = false;
      Toast.show('Já tem 24 botões escolhidos — tire um para pôr outro', 'warning');
      return;
    }
    await window.pdv.config.set('simples.botoes', depois);
    _carregarBotoesSimples();
  }

  // ── Desconto e devolução ─────────────────────────────────────────
  function _descontoSimples() {
    const row = document.getElementById('ps-desc-row');
    if (!row) return;
    row.style.display = 'flex';
    const inp = document.getElementById('pdv-desconto');
    if (inp) { inp.focus(); inp.select(); }
  }

  function _devolucaoSimples() {
    _proximoDevolucao = true;
    Toast.show('Devolução: bipe ou escolha o produto que o cliente está trazendo', 'info');
    const s = document.getElementById('pdv-search');
    if (s) { s.focus(); s.select(); }
  }

  // ── Pagamento ────────────────────────────────────────────────────
  function _acenderFormaSimples(chave) {
    _simplesForma = chave;
    document.querySelectorAll('.ps-forma').forEach(b => b.classList.toggle('ativa', b.dataset.forma === chave));
  }

  async function _pagarSimples(chave) {
    if (cart.length === 0) { Toast.show('Nenhum produto na compra ainda', 'warning'); return; }
    const f = CaixaSimples.formaPorChave(chave || _simplesForma) || CaixaSimples.FORMAS[0];
    _acenderFormaSimples(f.chave);
    // Devolução (total negativo) e entrega seguem a janela de sempre.
    if (getTotal() < 0 || _itensParaEntrega().length > 0) { await abrirPagamento(); return; }

    if (f.chave === 'fiado' && !selectedClient) {
      _fiadoPendente = true;
      Toast.show('Fiado: escolha o cliente', 'info');
      openClientSearch();
      return;
    }
    _fiadoPendente = false;
    _selectPay(f.chave === 'cartao' ? (payMethod === 'credito' ? 'credito' : 'debito') : f.forma, null);
    _abrirJanelaSimples(f);
  }

  function _abrirJanelaSimples(f) {
    const total = getTotal();
    const cabeca = `<div class="ps-dlg-total" id="ps-dlg"><div>TOTAL</div><div>R$ ${fmtMoney(total)}</div></div>`;
    const botoes = `
<div class="modal-actions">
  <button class="btn btn-ghost btn-lg" onclick="Modal.close()">Voltar · Esc</button>
  <button class="btn btn-primary btn-lg" style="background:#15803D;border-color:#15803D" onclick="PDV._confirmarSimples()">✓ Confirmar · Enter</button>
</div>`;
    let corpo = '';
    if (f.chave === 'dinheiro') {
      corpo = `
<label class="form-label" style="font-size:14px">Quanto o cliente deu?</label>
<input class="input" id="modal-valor-pago" type="number" step="0.01" min="0" value="${total.toFixed(2)}"
  style="font-size:28px;font-weight:800;text-align:center;height:60px"
  oninput="PDV._calcTrocoSimples()">
<div class="ps-notas">
  ${CaixaSimples.notasSugeridas(total).map((v, i) => `<button onclick="PDV._notaSimples(${v})">${i === 0 ? 'Exato' : 'R$ ' + fmtMoney(v).replace(/,00$/, '')}</button>`).join('')}
</div>
<div class="ps-troco" id="ps-troco"><div>TROCO</div><div id="ps-troco-valor">R$ 0,00</div></div>`;
    } else if (f.chave === 'cartao') {
      corpo = `
<div style="font-size:14px;font-weight:600;margin-bottom:8px">Passou no débito ou no crédito?</div>
<div class="ps-cartao">
  <button data-cartao="debito" class="${payMethod === 'debito' ? 'ativa' : ''}" onclick="PDV._cartaoSimples('debito')">Débito</button>
  <button data-cartao="credito" class="${payMethod === 'credito' ? 'ativa' : ''}" onclick="PDV._cartaoSimples('credito')">Crédito</button>
</div>
<div style="font-size:12px;color:var(--text3);margin-top:10px;text-align:center">Confirme depois que a maquininha aprovar.</div>`;
    } else if (f.chave === 'pix') {
      corpo = `<div style="font-size:14px;text-align:center;color:var(--text2)">Confirme quando o PIX cair na conta da loja.</div>`;
    } else {
      const emAberto = Math.max(0, Number(selectedClient?.saldo_devedor || 0));
      const disponivel = Math.max(0, (selectedClient?.limite_credito || 0) - emAberto);
      corpo = `
<div style="border:2px solid #B45309;background:#FFF7ED;border-radius:12px;padding:12px 14px;font-size:14px;line-height:1.6">
  <div style="font-weight:700;font-size:16px">📒 ${_esc(selectedClient?.nome || '')}</div>
  <div>Já deve: <b>R$ ${fmtMoney(emAberto)}</b></div>
  <div>Pode comprar até: <b style="color:${disponivel >= total ? '#15803D' : '#DC2626'}">R$ ${fmtMoney(disponivel)}</b></div>
  <div style="margin-top:6px">Vai ficar devendo: <b>R$ ${fmtMoney(emAberto + total)}</b></div>
</div>`;
    }
    Modal.open(cabeca + corpo + botoes, f.rotulo);
    if (f.chave === 'dinheiro') {
      _calcTrocoSimples();
      setTimeout(() => { const i = document.getElementById('modal-valor-pago'); if (i) { i.focus(); i.select(); } }, 60);
    } else {
      document.activeElement?.blur?.();
    }
  }

  function _calcTrocoSimples() {
    const total = getTotal();
    const v = parseFloat(document.getElementById('modal-valor-pago')?.value || 0);
    const t = CaixaSimples.troco(total, v);
    const box = document.getElementById('ps-troco');
    const el = document.getElementById('ps-troco-valor');
    if (!box || !el) return;
    box.classList.toggle('falta', t < 0);
    box.firstElementChild.textContent = t < 0 ? 'FALTA' : 'TROCO';
    el.textContent = `R$ ${fmtMoney(Math.abs(t))}`;
  }

  function _notaSimples(v) {
    const i = document.getElementById('modal-valor-pago');
    if (i) i.value = Number(v).toFixed(2);
    _calcTrocoSimples();
  }

  function _cartaoSimples(forma) {
    _selectPay(forma, null);
    document.querySelectorAll('[data-cartao]').forEach(b => b.classList.toggle('ativa', b.dataset.cartao === forma));
  }

  async function _confirmarSimples() {
    if (payMethod === 'dinheiro') {
      const v = parseFloat(document.getElementById('modal-valor-pago')?.value || 0);
      if (CaixaSimples.troco(getTotal(), v) < 0) {
        Toast.show('O valor recebido é menor que o total', 'warning');
        document.getElementById('modal-valor-pago')?.focus();
        return;
      }
    }
    await _confirmarPagamento();
  }

  // Tecla do modo simples: F1–F4 formas, F10 finaliza. Devolve true se tratou.
  function _teclaSimples(e, modalAberto) {
    if (!window.MODO_SIMPLES) return false;
    const f = CaixaSimples.formaPorTecla(e.key);
    if (f) {
      e.preventDefault();
      if (!modalAberto) _pagarSimples(f.chave);
      return true;
    }
    if (e.key === 'F10') {
      e.preventDefault();
      if (!modalAberto) _pagarSimples();
      return true;
    }
    return false;
  }

  function _grupoSimples(idx) { return _mostrarGrupoSimples(_simplesBotoes.grupos[idx] || null); }

  return { _pagarSimples, _confirmarSimples, _calcTrocoSimples, _notaSimples, _cartaoSimples,
    _tocarProdutoSimples, _grupoSimples, _escolherBotoesSimples, _alternarBotaoSimples,
    _descontoSimples, _devolucaoSimples,
    render, init, onSearch, onSearchKey, _abrirModalFaltaPDV, _confirmarFaltaPDV, _setTipoFalta,
    _fecharFaltaPDV,
    selecionarProduto, fecharQtyPanel, qpKeyDown, confirmarQtyPreco,
    addToCart, changeQty, removeItem, clearCart, _confirmarLimparCarrinho, adicionarSugestao,
    escolherDaLista, _confirmarSimilar, _fecharSimilares, _dispensarSugestao, _realcarSimilar,
    abrirEditarItem, _aplicarDescontoItem, _salvarEdicaoItem,
    _previewEdicaoItem, _passoQtdItem, calcularEdicaoItem, markupDoItem,
    toggleEntregar, _selecionarTurno, entrarModoEdicao, cancelarEdicao,
    setPayment, calcTroco, finalizarVenda, abrirPagamento, updateTotals,
    _selectPay, _setParcelas, _calcTrocoModal, _confirmarPagamento,
    _selectDevolucao, _confirmarDevolucao, _usarPrecoHistorico, _fecharHistoricoDevolucao,
    _mistoAdd, _mistoRemove, _mistoFormaMudou,
    _abrirModalEntrega, _buscarCep, _voltarParaPagamento, _confirmarEntrega, _imprimirEntregaModal,
    _abrirModalVendedor, _validarVendedor, _finalizarComVendedor, _vendedorAtualValido,
    openClientSearch, searchClientes, selectClient, clearClient,
    _abrirNovoCliente, _salvarNovoCliente,
    _reimprimir, _enviarImpressao,
    _emitirNFCeComprovante, _confirmarDocumentoNota, _voltarAoComprovante,
    verContaCliente, _usarCredito,
    salvarComoOrcamento, carregarDoOrcamento,
    colocarEmEspera, retomarEspera, descartarEspera,
    abrirObservacao, _salvarObservacao, abrirCatalogo, _catalogoAqui, _catalogoNoCliente,
    abrirIncentivos, _adicionarIncentivo, _alternarSemPromocao };
})();
