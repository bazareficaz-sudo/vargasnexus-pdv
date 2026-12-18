'use strict';
// 1.25 — Devolução sem notinha: ao bater o -1, as últimas vendas do produto
// na loja (quando, quem vendeu, para quem, quantas, quanto foi pago) e as
// devoluções que ele já teve.
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const H = require('../src/renderer/lib/historicoDevolucao.js');

const agora = new Date(2026, 11, 18, 17, 0);
const venda = (o) => H.normalizar(Object.assign({
  venda_id: 'v1', numero: 204961, data: new Date(2026, 11, 18, 15, 34).toISOString(), tipo: 'venda',
  quantidade: '1.000', preco_unitario: '12.75', pago_unitario: '12.75', cliente_nome: null,
  vendedor_nome: 'Eliane', forma_pagamento: 'pix',
}, o));

describe('quando foi', () => {
  test('hoje, ontem, dias, data', () => {
    assert.equal(H.quandoFoi(new Date(2026, 11, 18, 15, 34).toISOString(), agora), 'hoje 15:34');
    assert.equal(H.quandoFoi(new Date(2026, 11, 17, 19, 5).toISOString(), agora), 'ontem 19:05');
    assert.equal(H.quandoFoi(new Date(2026, 11, 15, 9, 0).toISOString(), agora), 'há 3 dias');
    assert.equal(H.quandoFoi(new Date(2026, 10, 2, 9, 0).toISOString(), agora), '02/11/2026');
  });
});

describe('o miolo da janela', () => {
  test('sem nenhuma venda: aviso para confirmar com o cliente', () => {
    const h = H.html([], { agora });
    assert.match(h, /Nenhuma venda deste produto/);
  });

  test('carregando e sem conexão', () => {
    assert.match(H.html(null, {}), /Buscando/);
    assert.match(H.html(null, { semConexao: true }), /Sem conexão/);
  });

  test('venda com desconto: mostra o pago e oferece devolver por ele', () => {
    const l = venda({ pago_unitario: '11.50' });
    const h = H.html([l], { agora, precoAtual: 12.75, acao: (p) => `PDV._usarPrecoHistorico(${p})` });
    assert.match(h, /hoje 15:34/);
    assert.match(h, /Eliane/);
    assert.match(h, /R\$ 11,50/);
    assert.match(h, /tabela R\$ 12,75/);
    assert.match(h, /PDV\._usarPrecoHistorico\(11\.5\)/);
  });

  test('pago igual ao do carrinho: sem botão', () => {
    const h = H.html([venda({})], { agora, precoAtual: 12.75, acao: (p) => `x(${p})` });
    assert.doesNotMatch(h, /Devolver por/);
  });

  test('devoluções anteriores aparecem em separado', () => {
    const d = venda({ tipo: 'devolucao', cliente_nome: 'Nicolas', forma_pagamento: 'devolucao' });
    const h = H.html([venda({}), d], { agora });
    assert.match(h, /JÁ TEVE DEVOLUÇÃO/);
    assert.match(h, /Nicolas/);
  });

  test('nome com HTML não quebra a janela', () => {
    const h = H.html([venda({ cliente_nome: '<b>x</b>' })], { agora });
    assert.match(h, /&lt;b&gt;x&lt;\/b&gt;/);
  });
});

describe('ligação no PDV', () => {
  const pdv = fs.readFileSync(path.resolve(__dirname, '../src/renderer/pages/pdv.js'), 'utf8');
  const api = fs.readFileSync(path.resolve(__dirname, '../src/main/api.js'), 'utf8');
  const html = fs.readFileSync(path.resolve(__dirname, '../src/renderer/index.html'), 'utf8');
  test('abre na primeira devolução do produto, pela rota do sistema', () => {
    assert.match(pdv, /if \(prodDev\) _abrirHistoricoDevolucao\(prodDev\)/);
    assert.match(api, /\/api\/pdv\/historico-produto\?/);
    assert.match(html, /lib\/historicoDevolucao\.js/);
  });
  test('o ENTER que bateu o -1 não fecha a janela', () => {
    assert.match(pdv, /e\.timeStamp > _histDev\.abertoEm/);
  });
});
