const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

// 1.29 — CAIXA SIMPLES (plano Básico).
//
// O servidor diz o plano; no Básico o caixa troca de cara (tema claro, abas
// em cima, botões de produto, F1–F4). A venda continua pela lógica de
// sempre: estes testes cobrem as regras novas da tela e as costuras com o
// caixa completo, que não pode mudar.

const CS = require('../src/renderer/lib/caixaSimples');
// No Windows (CI) o checkout vem com CRLF: as buscas abaixo usam \n.
const ler = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8').replace(/\r\n/g, '\n');

describe('regras do caixa simples', () => {
  test('quatro formas nas teclas F1–F4; Fiado é a Carteira', () => {
    assert.deepEqual(CS.FORMAS.map(f => f.tecla), ['F1', 'F2', 'F3', 'F4']);
    assert.equal(CS.formaPorTecla('F1').forma, 'dinheiro');
    assert.equal(CS.formaPorTecla('F2').forma, 'pix');
    assert.equal(CS.formaPorTecla('F4').forma, 'carteira');
    assert.equal(CS.formaPorTecla('F9'), null);
    assert.equal(CS.formaPorChave('cartao').rotulo, 'Cartão');
  });

  test('notas sugeridas: exato e as próximas somas redondas, sem repetir', () => {
    assert.deepEqual(CS.notasSugeridas(63.4), [63.4, 65, 70, 80, 100]);
    assert.deepEqual(CS.notasSugeridas(22.97), [22.97, 25, 30, 40, 50]);
    // Total já redondo: a próxima nota é a de cima, não a mesma.
    assert.deepEqual(CS.notasSugeridas(50), [50, 55, 60, 100, 200]);
    assert.deepEqual(CS.notasSugeridas(0), []);
    assert.deepEqual(CS.notasSugeridas(-5), []);
  });

  test('troco em centavos certos; negativo quando falta', () => {
    assert.equal(CS.troco(22.97, 30), 7.03);
    assert.equal(CS.troco(0.1 + 0.2, 0.3), 0);
    assert.equal(CS.troco(10, 9.5), -0.5);
  });

  test('produto por peso pede o peso; por unidade entra direto', () => {
    assert.equal(CS.ehPorPeso({ unidade: 'KG' }), true);
    assert.equal(CS.ehPorPeso({ unidade: 'kg' }), true);
    assert.equal(CS.ehPorPeso({ unidade: 'UN', permite_fracao: 1 }), true);
    assert.equal(CS.ehPorPeso({ unidade: 'UN', permite_fracao: 0 }), false);
    assert.equal(CS.ehPorPeso(null), false);
  });

  test('escolher botões: liga, desliga, mantém a ordem e respeita o limite', () => {
    assert.deepEqual(CS.alternarBotao([], 'a'), ['a']);
    assert.deepEqual(CS.alternarBotao(['a', 'b'], 'a'), ['b']);
    assert.deepEqual(CS.alternarBotao(['a'], 'b'), ['a', 'b']);
    assert.deepEqual(CS.alternarBotao(['a', 'b'], 'c', 2), ['a', 'b']);
    assert.deepEqual(CS.alternarBotao(null, 'a'), ['a']);
    assert.deepEqual(CS.alternarBotao(['a', 7, null], 'b'), ['a', 'b']);
  });

  test('abas seguem as permissões do menu do caixa completo', () => {
    const todas = CS.abas(() => true).map(a => a.rotulo);
    assert.deepEqual(todas, ['Vender', 'Fiado', 'Caixa do dia', 'Produtos']);
    const so = (perm) => (k) => k === perm;
    assert.deepEqual(CS.abas(so('nada')).map(a => a.pagina), ['pdv', 'produtos']);
    assert.deepEqual(CS.abas(so('fechar_caixa')).map(a => a.pagina), ['pdv', 'caixa', 'produtos']);
    assert.deepEqual(CS.abas(so('receber_contas_clientes')).map(a => a.pagina), ['pdv', 'carteira', 'produtos']);
  });
});

describe('costuras com o caixa completo', () => {
  const pdv = ler('src/renderer/pages/pdv.js');

  test('a tela completa só troca quando o modo simples está ligado', () => {
    assert.match(pdv, /function render\(\) \{\n {4}if \(window\.MODO_SIMPLES\) return renderSimples\(\);/);
  });

  test('a tela simples usa os mesmos ids que a lógica de venda lê', () => {
    const ini = pdv.indexOf('function renderSimples()');
    const fim = pdv.indexOf('function _estiloSimples()');
    const tela = pdv.slice(ini, fim);
    for (const id of ['pdv-search', 'pdv-results', 'pdv-cart', 'pdv-total', 'pdv-subtotal',
      'pdv-desconto', 'pdv-desconto-tipo', 'pdv-client-bar', 'btn-finalizar', 'pdv-saude-wrap']) {
      assert.ok(tela.includes(`id="${id}"`), `falta #${id}`);
    }
    assert.ok(tela.includes('_qtyPanelHtml()'), 'painel de quantidade compartilhado');
  });

  test('vendedor: obrigatório no completo (a menos que desliguem), opcional no simples', () => {
    assert.match(pdv, /return window\.MODO_SIMPLES \? v === true : v !== false;/);
    assert.match(pdv, /const exigirVendedor = await _exigeVendedor\(\);/);
  });

  test('pagamento simples passa pela confirmação de sempre (limite do fiado, saúde, crédito)', () => {
    const ini = pdv.indexOf('async function _confirmarSimples()');
    const corpo = pdv.slice(ini, pdv.indexOf('\n  }\n', ini));
    assert.ok(corpo.includes('await _confirmarPagamento();'));
  });

  test('F1–F4 e F10 só valem no modo simples e antes dos atalhos do completo', () => {
    const iTecla = pdv.indexOf('if (_teclaSimples(e, modalAberto)) return;');
    const iF2 = pdv.indexOf("if (e.key === 'F2') {");
    assert.ok(iTecla > 0 && iTecla < iF2);
    assert.match(pdv, /function _teclaSimples\(e, modalAberto\) \{\n {4}if \(!window\.MODO_SIMPLES\) return false;/);
  });

  test('a saúde da venda continua calculando, mas não aparece no balcão', () => {
    assert.ok(pdv.includes('.ps-dir #pdv-saude-wrap{display:none !important}'));
  });
});

describe('o plano chega do servidor', () => {
  test('api lê plano_terminal e devolve undefined quando não consegue', () => {
    const api = ler('src/main/api.js');
    assert.match(api, /_lerDados\('plano_terminal'\)/);
    assert.match(api, /sincronizarPlanoTerminal,/);
  });

  test('sync grava config.modo_simples e só quando a leitura deu certo', () => {
    const sync = ler('src/main/sync.js');
    assert.match(sync, /await syncDownPlanoTerminal\(\);/);
    assert.match(sync, /if \(plano === undefined\) return;/);
    assert.match(sync, /store\.set\('config\.modo_simples', plano\.modoSimples\)/);
  });

  test('a regra da tela carrega antes do PDV', () => {
    const html = ler('src/renderer/index.html');
    assert.ok(html.indexOf('lib/caixaSimples.js') > 0);
    assert.ok(html.indexOf('lib/caixaSimples.js') < html.indexOf('pages/pdv.js'));
  });

  test('o tema claro do modo simples não sobrescreve o tema escolhido', () => {
    const app = ler('src/renderer/app.js');
    const ini = app.indexOf('async function aplicarModoSimples');
    const corpo = app.slice(ini, app.indexOf('\n  }\n', ini));
    assert.ok(corpo.includes("setAttribute('data-theme', 'light')"));
    assert.ok(!corpo.includes("config.set('config.tema'"));
  });
});

// ── Botões de produto no SQLite de verdade ─────────────────────────────
// Como em duplo-registro-sqlite: `better-sqlite3` é compilado para o
// Electron e pula sob o Node do sistema. Para rodar:
//   ELECTRON_RUN_AS_NODE=1 ./node_modules/.bin/electron --test tests/caixa-simples-1.29.test.js
let motivoSkip = null;
try {
  const D = require('better-sqlite3');
  new D(':memory:').close();
} catch (err) {
  motivoSkip = 'better-sqlite3 não carrega sob este Node';
}

function carregarDatabase(dir) {
  const original = Module._load;
  Module._load = function (pedido) {
    if (pedido === 'electron') return { app: { getPath: () => dir } };
    return original.apply(this, arguments);
  };
  try {
    const c = require.resolve('../src/main/database');
    delete require.cache[c];
    return require(c);
  } finally {
    Module._load = original;
  }
}

const suiteOuPulo = motivoSkip
  ? (nome, fn) => describe(nome, { skip: motivoSkip }, fn)
  : (nome, fn) => describe(nome, fn);

suiteOuPulo('botões do caixa no SQLite', () => {
  test('fixados primeiro, na ordem do dono; depois os mais vendidos; grupos por categoria', () => {
    const db = carregarDatabase(fs.mkdtempSync(path.join(os.tmpdir(), 'pdv-1.29-')));
    db.initialize();
    const b = db.db();
    const prod = b.prepare(`INSERT INTO produtos (id, nome, nome_lower, preco_venda, ativo, disponivel_pdv, categoria)
                            VALUES (?, ?, lower(?), 5, ?, 1, ?)`);
    prod.run('a', 'Arroz', 'Arroz', 1, 'Mercearia');
    prod.run('f', 'Feijão', 'Feijão', 1, 'Mercearia');
    prod.run('l', 'Leite', 'Leite', 1, 'Frios');
    prod.run('x', 'Inativo', 'Inativo', 0, 'Frios');
    const agora = new Date().toISOString();
    const venda = b.prepare(`INSERT INTO vendas (id, subtotal, total, created_at, status) VALUES (?, 5, 5, ?, ?)`);
    const item = b.prepare(`INSERT INTO venda_itens (id, venda_id, produto_id, quantidade, preco_unitario, total)
                            VALUES (?, ?, ?, 1, 5, 5)`);
    venda.run('v1', agora, 'concluida'); item.run('i1', 'v1', 'l');
    venda.run('v2', agora, 'concluida'); item.run('i2', 'v2', 'l');
    venda.run('v3', agora, 'concluida'); item.run('i3', 'v3', 'a');
    venda.run('v4', agora, 'cancelada'); item.run('i4', 'v4', 'f');
    venda.run('v5', agora, 'concluida'); item.run('i5', 'v5', 'x');

    const r = db.produtos.botoesCaixa(['f', 'nao-existe']);
    assert.deepEqual(r.meus.map(p => p.id), ['f', 'l', 'a'], 'fixado, depois mais vendidos; cancelada e inativo fora');
    assert.equal(r.meus[0].fixado, 1);
    assert.deepEqual(r.grupos, ['Mercearia', 'Frios']);
    assert.deepEqual(db.produtos.daCategoria('Frios').map(p => p.id), ['l']);
  });
});
