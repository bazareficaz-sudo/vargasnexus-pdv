'use strict';
// 1.23 — "Cobrar preço normal nesta venda (sem promoção)", igual ao PDV web.
//
// O vendedor tira a promoção só desta venda, mesmo no Dinheiro/PIX (ex.:
// venda com entrega). As funções de preço saem do fonte e rodam de verdade.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const FONTE = fs.readFileSync(path.resolve(__dirname, '../src/renderer/pages/pdv.js'), 'utf8');

function extrair(assinatura) {
  const i = FONTE.indexOf(assinatura);
  assert.notEqual(i, -1, `nao achei: ${assinatura}`);
  let abre = FONTE.indexOf('{', i), nivel = 0, j = abre;
  for (; j < FONTE.length; j++) {
    if (FONTE[j] === '{') nivel++;
    else if (FONTE[j] === '}') { nivel--; if (nivel === 0) break; }
  }
  return FONTE.slice(i, j + 1);
}

function pdv({ cart, payMethod = 'pix', formaEscolhida = true, semPromocao = false }) {
  const chamadas = [];
  const ctx = {
    cart, payMethod, formaEscolhida, semPromocao, formasAvista: ['pix', 'dinheiro'],
    getDesconto: () => 0, Math,
    renderCart: () => chamadas.push('renderCart'),
    updateTotals: () => chamadas.push('updateTotals'),
    abrirPagamento: () => chamadas.push('abrirPagamento'),
    chamadas,
  };
  vm.createContext(ctx);
  for (const fn of [
    'function _formaEhAvista(', 'function _promoValeAgora(', 'function _temPromoNoCarrinho(',
    'function _temItemEmPromocao(', 'function _aplicarPrecoPorFormaPagamento(',
    'function calcularTotaisPromocao(', 'function _alternarSemPromocao(',
  ]) vm.runInContext(extrair(fn), ctx);
  return ctx;
}

const alicate = (preco) => ({
  produto_nome: 'ALICATE PRESSAO', quantidade: 2, preco_unitario: preco, total: 2 * preco,
  preco_tabela: 29.9, preco_promocional: 24.9, em_promocao: true, preco_manual: false, devolucao: false,
});

test('ligado no PIX: volta ao preço normal na hora', () => {
  const p = pdv({ cart: [alicate(24.9)] });
  p._alternarSemPromocao(true);
  assert.equal(p.cart[0].preco_unitario, 29.9);
  assert.equal(p.cart[0].total, 59.8);
  assert.deepEqual([...p.chamadas], ['renderCart', 'updateTotals']);
});

test('desligado de novo no PIX: a promoção volta', () => {
  const p = pdv({ cart: [alicate(29.9)], semPromocao: true });
  p._alternarSemPromocao(false, true);
  assert.equal(p.cart[0].preco_unitario, 24.9);
  // Com o pagamento aberto, o modal é redesenhado com o total novo.
  assert.ok(p.chamadas.includes('abrirPagamento'));
});

test('ligado: a forma não muda mais o preço, e não precisa escolher forma', () => {
  const p = pdv({ cart: [alicate(29.9)], semPromocao: true, formaEscolhida: false });
  assert.equal(p._promoValeAgora(), false);
  assert.equal(p._temItemEmPromocao(), false, 'não exige escolher a forma');
  assert.equal(p._temPromoNoCarrinho(), true, 'o interruptor continua à vista no pagamento');
  assert.equal(p.calcularTotaisPromocao().temPromo, false, 'some o quadro "ofereça ao cliente"');
});

test('preço digitado pelo vendedor não é tocado', () => {
  const item = { ...alicate(20), preco_manual: true };
  const p = pdv({ cart: [item] });
  p._alternarSemPromocao(true);
  assert.equal(p.cart[0].preco_unitario, 20);
});

test('fiação: zera na venda seguinte, guarda no espera, interruptor no pagamento', () => {
  assert.match(FONTE, /formaEscolhida = false;\r?\n\s*semPromocao = false;/);
  assert.match(FONTE, /formaEscolhida,\r?\n\s*semPromocao,/);
  assert.match(FONTE, /semPromocao = v\.semPromocao === true;/);
  assert.match(FONTE, /id="modal-sem-promocao"[^>]*onchange="PDV\._alternarSemPromocao\(this\.checked, true\)"/);
  assert.match(FONTE, /Cobrar preço normal nesta venda \(sem promoção\)/);
  assert.match(FONTE, /PDV\._alternarSemPromocao\(false\)/);
  assert.match(FONTE, /_adicionarIncentivo, _alternarSemPromocao \}/);
});
