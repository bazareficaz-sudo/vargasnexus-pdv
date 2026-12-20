const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

// RECEBER CARTEIRA PELO SERVIDOR (1.26).
//
// Até a 1.25 o terminal lia as contas e chamava `receber_contas_em_lote_v1`
// com a chave anônima. Agora quem lê, reparte e grava é o SERVIDOR
// (/api/pdv/carteira, ação 'receber'), para a empresa do terminal. O que
// fica aqui e precisa estar certo: (1) o pedido que sai, com o lote como
// chave, (2) a tradução da resposta para o formato que a tela já usa e
// (3) rede fora LANÇA — quem chama tenta de novo com o MESMO lote.

const terminalPath = require.resolve('../src/main/terminal');
const apiPath = require.resolve('../src/main/api');

function instalar(responder) {
  const chamadas = [];
  const fake = {
    async chamarProtegida(rota, corpo, opts) {
      chamadas.push({ rota, corpo, opts });
      return responder(rota, corpo);
    },
    chaveDe: (p, c) => `${p}:${c}`,
  };
  require.cache[terminalPath] = { id: terminalPath, filename: terminalPath, loaded: true, exports: fake };
  delete require.cache[apiPath];
  return { api: require('../src/main/api'), chamadas };
}

const conta = (id, original, recebido, doc = id) => ({
  id, numero_doc: doc, valor_original: original, valor_recebido: recebido,
});

describe('repartição do valor entre as contas (prévia da tela)', () => {
  const { api } = instalar(() => ({ ok: true, dados: {} }));

  test('quita da mais antiga para a mais nova e a última fica parcial', () => {
    const r = api._repartirRecebimento([conta('a', 50, 0), conta('b', 30, 10), conta('c', 40, 0)], 75);
    assert.deepEqual(r.itens.map(i => [i.contaId, i.valor, i.quitou, i.restanteConta]), [
      ['a', 50, true, 0], ['b', 20, true, 0], ['c', 5, false, 35],
    ]);
    assert.equal(r.sobra, 0);
  });

  test('valor acima do total em aberto vira sobra, não é aplicado', () => {
    const r = api._repartirRecebimento([conta('a', 10, 0)], 15);
    assert.equal(r.itens[0].valor, 10);
    assert.equal(r.sobra, 5);
  });
});

describe('receberCarteira', () => {
  test('um pedido só, com o lote como chave, e devolve o resumo no formato da tela', async () => {
    const { api, chamadas } = instalar(() => ({ ok: true, dados: {
      ok: true, estado: 'aplicado', total: 60, sobra: 0, aberto_antes: 80,
      itens: [
        { conta_id: 'a', doc: 'CART-A', valor: 50, quitou: true, restante_conta: 0 },
        { conta_id: 'b', doc: 'CART-B', valor: 10, quitou: false, restante_conta: 20 },
      ],
    } }));
    const r = await api.receberCarteira({ clienteId: 'cli1', valor: 60, forma: 'pix', observacao: null, loteId: 'L1' });

    assert.equal(chamadas.length, 1);
    assert.equal(chamadas[0].rota, '/api/pdv/carteira');
    const c = chamadas[0].corpo;
    assert.equal(c.acao, 'receber');
    assert.equal(c.idempotency_key, 'L1');
    assert.equal(c.lote_id, 'L1');
    assert.equal(c.forma, 'pix');
    assert.equal(c.empresa_id, undefined, 'a empresa é a do terminal, nunca do corpo');

    assert.equal(r.ok, true);
    assert.equal(r.jaRegistrado, false);
    assert.equal(r.total, 60);
    assert.equal(r.abertoAntes, 80);
    assert.equal(r.abertoDepois, 20);
    assert.deepEqual(r.itens.map(i => [i.contaId, i.doc, i.valor, i.quitou]), [
      ['a', 'CART-A', 50, true], ['b', 'CART-B', 10, false],
    ]);
  });

  test('conta individual: só as contas escolhidas vão no pedido', async () => {
    const { api, chamadas } = instalar(() => ({ ok: true, dados: { estado: 'aplicado', itens: [], total: 0, aberto_antes: 0 } }));
    await api.receberCarteira({ clienteId: 'cli1', valor: 30, contaIds: ['b'], forma: 'dinheiro', loteId: 'L2' });
    assert.deepEqual(chamadas[0].corpo.conta_ids, ['b']);
  });

  test('recusa do servidor volta como recusa, sem fingir que entrou', async () => {
    const { api } = instalar(() => ({
      ok: false, motivo: 'recusado', erro: 'HTTP 409', status: 409,
      corpo: { ok: false, estado: 'recusado', recusa: { estado: 'conta_indisponivel', motivo: 'a conta ja foi quitada' } },
    }));
    const r = await api.receberCarteira({ clienteId: 'cli1', valor: 50, forma: 'dinheiro', loteId: 'L3' });
    assert.equal(r.ok, false);
    assert.equal(r.recusa.estado, 'conta_indisponivel');
  });

  test('sem contas em aberto: recusa com o motivo', async () => {
    const { api } = instalar(() => ({
      ok: false, motivo: 'recusado', erro: 'Nenhuma conta em aberto para este cliente.', status: 409,
      corpo: { ok: false, estado: 'sem_contas', erro: 'Nenhuma conta em aberto para este cliente.' },
    }));
    const r = await api.receberCarteira({ clienteId: 'cli1', valor: 50, forma: 'dinheiro', loteId: 'L3b' });
    assert.equal(r.ok, false);
    assert.equal(r.recusa.estado, 'sem_contas');
  });

  test('sem internet lança erro (quem chama avisa que nada foi registrado)', async () => {
    const { api } = instalar(() => ({ ok: false, motivo: 'rede', erro: 'fetch failed' }));
    await assert.rejects(() => api.receberCarteira({ clienteId: 'cli1', valor: 10, forma: 'dinheiro', loteId: 'L4' }));
  });

  test('erro 5xx também lança — pode ter gravado, a nova tentativa usa o mesmo lote', async () => {
    const { api } = instalar(() => ({ ok: false, motivo: 'recusado', erro: 'Falha', status: 500, corpo: { ok: false, erro: 'Falha' } }));
    await assert.rejects(() => api.receberCarteira({ clienteId: 'cli1', valor: 10, forma: 'dinheiro', loteId: 'L4b' }));
  });

  test('lote que já entrou volta como já registrado', async () => {
    const { api } = instalar(() => ({ ok: true, dados: {
      ok: true, estado: 'ja_registrado', total: 50, sobra: 0, aberto_antes: 90,
      itens: [{ conta_id: 'a', doc: null, valor: 50, quitou: true, restante_conta: null }],
    } }));
    const r = await api.receberCarteira({ clienteId: 'cli1', valor: 50, forma: 'dinheiro', loteId: 'L5' });
    assert.equal(r.ok, true);
    assert.equal(r.jaRegistrado, true);
    assert.equal(r.total, 50);
    assert.equal(r.abertoDepois, 40);
  });
});
