'use strict';
// 1.24 — Devolução: além do crédito na conta, devolver em dinheiro da gaveta
// ou estornar PIX/cartão. A venda negativa passa a gravar a forma REAL do
// estorno; o servidor tira o valor do caixa daquela forma e não gera crédito.
// Só "crédito na loja" continua gravando 'devolucao'.
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Module = require('node:module');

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

function extrairLista(assinatura) {
  const i = FONTE.indexOf(assinatura);
  assert.notEqual(i, -1, `nao achei: ${assinatura}`);
  const fim = FONTE.indexOf('];', i);
  return FONTE.slice(i, fim + 2);
}

const ctx = {};
vm.createContext(ctx);
vm.runInContext(extrairLista('const MODOS_DEVOLUCAO = [').replace('const ', 'var '), ctx);
vm.runInContext(extrair('function _destinoDevolucao('), ctx);
vm.runInContext(extrair('function _rotuloDevolucao('), ctx);

describe('o que a venda negativa grava', () => {
  test('crédito na loja continua como sempre: forma devolucao e gera crédito', () => {
    const d = ctx._destinoDevolucao('credito', 12.9);
    assert.deepEqual({ ...d }, { modo: 'credito', forma: 'devolucao', geraCredito: true, troco: 12.9 });
  });

  test('sem escolha (terminal antigo, edição) = crédito, como antes', () => {
    assert.equal(ctx._destinoDevolucao(null, 5).forma, 'devolucao');
    assert.equal(ctx._destinoDevolucao('qualquer', 5).forma, 'devolucao');
  });

  test('dinheiro: sai da gaveta, sem crédito', () => {
    const d = ctx._destinoDevolucao('dinheiro', 30);
    assert.equal(d.forma, 'dinheiro');
    assert.equal(d.geraCredito, false);
    assert.equal(d.troco, 30);
  });

  test('PIX e cartão: estorno na forma certa, sem crédito e sem troco', () => {
    for (const [modo, forma] of [['pix', 'pix'], ['debito', 'debito'], ['credito_cartao', 'credito']]) {
      const d = ctx._destinoDevolucao(modo, 40);
      assert.equal(d.forma, forma, modo);
      assert.equal(d.geraCredito, false, modo);
      assert.equal(d.troco, 0, modo);
    }
  });

  test('só o crédito na loja exige cliente', () => {
    const exigem = ctx.MODOS_DEVOLUCAO.filter(m => m.precisaCliente).map(m => m.key);
    assert.deepEqual([...exigem], ['credito']);
  });

  test('rótulos do comprovante', () => {
    assert.equal(ctx._rotuloDevolucao('devolucao'), 'Crédito na carteira');
    assert.equal(ctx._rotuloDevolucao('dinheiro'), 'Devolvido em dinheiro');
    assert.equal(ctx._rotuloDevolucao('pix'), 'Estornado no PIX');
    assert.equal(ctx._rotuloDevolucao('credito'), 'Estornado no crédito');
  });
});

describe('o fluxo', () => {
  test('o crédito na conta só é criado quando o modo gera crédito', () => {
    const fin = extrair('async function _finalizarComVendedorReal(');
    assert.match(fin, /if \(destinoDev\.geraCredito && selectedClient\)/);
    assert.match(fin, /forma_pagamento: eDevolucao \? destinoDev\.forma : payMethod/);
  });

  test('a devolução não exige mais cliente antes de abrir a escolha', () => {
    const abrir = extrair('async function abrirPagamento(');
    assert.doesNotMatch(abrir, /Selecione um cliente para registrar a devolução/);
    assert.match(abrir, /_abrirModalDevolucao\(\)/);
  });

  test('carrinho novo esquece a escolha da devolução anterior', () => {
    assert.match(extrair('function clearCart('), /devolucaoModo = null/);
  });
});

describe('o cupom impresso', () => {
  function carregar() {
    const filename = path.resolve(__dirname, '../src/main/print-server.js');
    const req = Module.createRequire(filename);
    const mod = { exports: {} };
    const mocks = {
      'electron-store': class { get() { return undefined; } set() {} },
      electron: { app: { getPath: () => require('node:os').tmpdir(), isPackaged: false },
                  BrowserWindow: class {}, ipcMain: { handle() {}, on() {} } },
    };
    const exec = vm.runInThisContext(Module.wrap(fs.readFileSync(filename, 'utf8')), { filename });
    exec(mod.exports, n => Object.hasOwn(mocks, n) ? mocks[n] : req(n), mod, filename, path.dirname(filename));
    return mod.exports;
  }
  const base = {
    numero: 1, empresa_nome: 'Bazar Eficaz', itens: [{ produto_nome: 'NIVELADOR', quantidade: -1, preco_unitario: 21.96, subtotal: -21.96 }],
    subtotal: -21.96, desconto: 0, total: -21.96, valor_pago: 0, created_at: '2026-12-18T12:00:00Z',
  };

  test('devolução em dinheiro: diz que foi devolvido, sem "Troco"', () => {
    const html = carregar().gerarHtmlCupom({ ...base, forma_pagamento: 'dinheiro', troco: 21.96 });
    assert.match(html, /DEVOLVIDO EM DINHEIRO/);
    assert.match(html, /<td>DEVOLVIDO<\/td>/);
    assert.doesNotMatch(html, /Troco:/);
  });

  test('estorno no PIX e crédito na carteira', () => {
    const s = carregar();
    assert.match(s.gerarHtmlCupom({ ...base, forma_pagamento: 'pix', troco: 0 }), /ESTORNADO NO PIX/);
    assert.match(s.gerarHtmlCupom({ ...base, forma_pagamento: 'devolucao', troco: 21.96 }), /CRÉDITO NA CARTEIRA DO CLIENTE/);
  });

  test('venda normal não muda', () => {
    const html = carregar().gerarHtmlCupom({ ...base, itens: [{ produto_nome: 'X', quantidade: 1, preco_unitario: 7, subtotal: 7 }], total: 7, subtotal: 7, forma_pagamento: 'dinheiro', valor_pago: 10, troco: 3 });
    assert.match(html, /<td>TOTAL<\/td>/);
    assert.match(html, /Troco: R\$ 3,00/);
  });
});
