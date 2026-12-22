const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const Module = require('node:module');

// TELA DO CLIENTE SEM PRODUTO ZERADO (1.28).
//
// O carrossel da segunda tela passava todo produto com a tag de destaque,
// inclusive os sem estoque. Agora eles ficam de fora, a não ser que a gestão
// marque "Mostrar produtos sem estoque na tela do cliente".
//
// Os testes de banco pulam sozinhos sob o Node do sistema (ABI do
// better-sqlite3); a prova roda com:
//
//   ELECTRON_RUN_AS_NODE=1 ./node_modules/.bin/electron --test tests/tela-cliente-estoque-1.28.test.js

describe('o caminho da opcao ate o carrossel', () => {
  const ler = (f) => fs.readFileSync(path.join(__dirname, '..', 'src', 'main', f), 'utf8');
  test('a opcao desce pelo config_tela_cliente e fica no store', () => {
    assert.match(ler('api.js'), /_lerDados\('config_tela_cliente'\)/);
    assert.match(ler('sync.js'), /await syncDownConfigTelaCliente\(\);/);
    assert.match(ler('sync.js'), /store\.set\('config\.tela_cliente_sem_estoque', cfg\.semEstoque\)/);
    assert.match(ler('sync.js'), /store\.set\('config\.tela_cliente_sem_foto', cfg\.semFoto\)/);
  });
  test('o carrossel le a opcao, e o padrao e esconder', () => {
    assert.match(ler('main.js'), /store\.get\('config\.tela_cliente_sem_estoque'\) === true/);
    assert.match(ler('main.js'), /store\.get\('config\.tela_cliente_sem_foto'\) !== false/);
    assert.match(ler('main.js'), /db\.produtos\.destaque\(tag, 20, mostrarSemEstoque, mostrarSemFoto\)/);
  });
});

let motivoSkip = null;
try {
  const Database = require('better-sqlite3');
  new Database(':memory:').close();
} catch (err) {
  const abis = String(err.message).match(/NODE_MODULE_VERSION \d+/g);
  motivoSkip = `better-sqlite3 não carrega sob este Node (${abis ? abis.join(' vs ') : err.code})`;
}
const suite = motivoSkip
  ? (nome, fn) => describe(nome, { skip: motivoSkip }, fn)
  : (nome, fn) => describe(nome, fn);

function carregarDatabase(dir) {
  const originalLoad = Module._load;
  Module._load = function (pedido) {
    if (pedido === 'electron') return { app: { getPath: () => dir } };
    return originalLoad.apply(this, arguments);
  };
  try {
    const caminho = require.resolve('../src/main/database');
    delete require.cache[caminho];
    return require(caminho);
  } finally {
    Module._load = originalLoad;
  }
}

function ambiente() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdv-tc-'));
  const db = carregarDatabase(dir);
  db.initialize();
  return db;
}

const remoto = (id, nome, estoque, extra = {}) => ({
  id, nome, sku: id.toUpperCase(), preco_venda: 10, ativo: true, disponivel_pdv: true,
  estoque, unidade: 'UN', tags: ['NOVIDADE'], ...extra,
});

suite('o carrossel no banco local', () => {
  test('sem estoque fica de fora por padrao', () => {
    const db = ambiente();
    db.produtos.upsertBatch([remoto('c1', 'Com estoque', 5), remoto('z1', 'Zerado', 0), remoto('n1', 'Negativo', -2)]);
    assert.deepEqual(db.produtos.destaque('NOVIDADE').map(p => p.nome), ['Com estoque']);
  });

  test('com a opcao ligada, aparecem todos', () => {
    const db = ambiente();
    db.produtos.upsertBatch([remoto('c1', 'Com estoque', 5), remoto('z1', 'Zerado', 0)]);
    assert.deepEqual(db.produtos.destaque('NOVIDADE', 20, true).map(p => p.nome).sort(), ['Com estoque', 'Zerado']);
  });

  test('sem foto aparece por padrao; com a opcao desligada, fica de fora', () => {
    const db = ambiente();
    db.produtos.upsertBatch([
      remoto('f1', 'Com foto', 5, { foto_url: 'https://exemplo/f1.jpg' }),
      remoto('s1', 'Sem foto', 5, { foto_url: null }),
    ]);
    assert.deepEqual(db.produtos.destaque('NOVIDADE').map(p => p.nome).sort(), ['Com foto', 'Sem foto']);
    assert.deepEqual(db.produtos.destaque('NOVIDADE', 20, false, false).map(p => p.nome), ['Com foto']);
  });

  test('sem a tag nao entra, com ou sem estoque', () => {
    const db = ambiente();
    db.produtos.upsertBatch([remoto('c1', 'Sem tag', 5, { tags: [] })]);
    assert.deepEqual(db.produtos.destaque('NOVIDADE'), []);
  });
});
