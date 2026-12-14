'use strict';
// 1.22 — ⭐ incentivo ao vendedor no PDV externo.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const Inc = require('../src/renderer/lib/incentivos.js');

const ler = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

const lista = [
  { produto_id: 'p-alicate', sku: '25965', nome: 'ALICATE PRESSAO', preco_venda: 29.9, estoque: 4, tipo: 'fixo_unidade', valor: 2, ganho_unidade: 2 },
  { produto_id: 'p-trena', sku: '111', nome: 'TRENA', preco_venda: 50, estoque: 0, tipo: 'percentual', valor: 5, ganho_unidade: 2.5, so_vendedores: ['v-ana'] },
];

test('rótulo: fixo e percentual', () => {
  const m = Inc.mapaDe(lista);
  assert.strictEqual(Inc.rotulo(m.get('p-alicate')), '+R$ 2,00');
  assert.strictEqual(Inc.rotulo(m.get('p-trena')), '+5% ≈ R$ 2,50');
});

test('ganho da venda: soma fixo × quantidade e percentual do total, ignora devolução', () => {
  const m = Inc.mapaDe(lista);
  const cart = [
    { produto_remote_id: 'p-alicate', quantidade: 3, total: 89.7 },
    { produto_remote_id: 'p-trena', quantidade: 1, total: 45 },
    { produto_remote_id: 'p-alicate', quantidade: -1, total: -29.9, devolucao: true },
    { produto_remote_id: 'outro', quantidade: 1, total: 10 },
  ];
  assert.strictEqual(Inc.ganhoDaVenda(cart, m, 'v-ana'), 8.25);
  // A trena só vale para a Ana.
  assert.strictEqual(Inc.ganhoDaVenda(cart, m, 'v-joao'), 6);
  // Sem vendedor escolhido ainda: mostra a previsão cheia.
  assert.strictEqual(Inc.ganhoDaVenda(cart, m, null), 8.25);
});

test('aba: com estoque primeiro', () => {
  const ord = Inc.ordenar([...Inc.mapaDe(lista).values()]);
  assert.strictEqual(ord[0].produto_id, 'p-alicate');
});

test('ponte: api → ipc → preload → script', () => {
  assert.match(ler('src/main/api.js'), /\/api\/pdv\/incentivos/);
  assert.match(ler('src/main/main.js'), /ipcMain\.handle\('incentivos:buscar'/);
  assert.match(ler('src/main/preload.js'), /incentivos:\s*\{[\s\S]*?incentivos:buscar/);
  assert.match(ler('src/renderer/index.html'), /<script src="lib\/incentivos\.js"><\/script>/);
});

test('pdv.js: estrela na busca e no carrinho, aba, total e aviso pós-venda', () => {
  const s = ler('src/renderer/pages/pdv.js');
  assert.match(s, /si-nome[^\n]*_seloIncentivo\(p\.remote_id\)/);
  assert.match(s, /item\.devolucao \? '' : _seloIncentivo\(item\.produto_remote_id\)/);
  assert.match(s, /id="btn-incentivos"[^>]*onclick="PDV\.abrirIncentivos\(\)"/);
  assert.match(s, /id="pdv-incentivo-total"/);
  assert.match(s, /_atualizarIncentivoTotal\(\);/);
  assert.match(s, /adicionarSugestao\(produtoId, 'incentivo'\)/);
  assert.match(s, /abrirIncentivos, _adicionarIncentivo[,} ]/);
  // O aviso do ganho é calculado antes de o carrinho ser limpo.
  const iGanho = s.indexOf('const ganhoIncentivo');
  const iLimpa = s.indexOf('clearCart();', iGanho);
  assert.ok(iGanho > 0 && iLimpa > iGanho);
  // Um intervalo só, mesmo que init() rode de novo.
  assert.match(s, /if \(!_timerIncentivos\) _timerIncentivos = setInterval/);
});

test('monitor do cliente não carrega incentivos', () => {
  const dir = path.join(__dirname, '..', 'src', 'renderer');
  for (const f of fs.readdirSync(dir)) {
    if (/cliente|customer|display/i.test(f) && f.endsWith('.html')) {
      assert.doesNotMatch(fs.readFileSync(path.join(dir, f), 'utf8'), /incentivos\.js/);
    }
  }
});
