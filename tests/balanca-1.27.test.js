const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const Module = require('node:module');

// ETIQUETA DE BALANCA NO PDV DESKTOP (1.27).
//
// A regra e a mesma do PDV web (sistema-vargas/src/lib/pdv/balanca.ts) e
// estes casos sao os mesmos de la — mudou um, muda o outro.
//
// Os testes de banco exercitam `database.js` de verdade. Sob `npm test` (Node
// do sistema) pulam sozinhos por ABI; a prova roda com:
//
//   ELECTRON_RUN_AS_NODE=1 ./node_modules/.bin/electron --test tests/balanca-1.27.test.js

const {
  BALANCA_PADRAO, normalizarConfigBalanca, digitoEan13, lerEtiquetaBalanca,
  quantidadeDaEtiqueta, exemploEtiqueta, normalizarCodigoBalanca,
} = require('../src/main/balanca');

const com = (doze) => doze + digitoEan13(doze);

describe('a leitura da etiqueta', () => {
  test('preco total, 4 digitos de codigo (o padrao)', () => {
    assert.deepEqual(lerEtiquetaBalanca(com('200120001235'), BALANCA_PADRAO), { plu: 12, tipo: 'preco', valor: 12.35 });
  });

  test('5 digitos de codigo', () => {
    const cfg = { ...BALANCA_PADRAO, digitosCodigo: 5 };
    assert.deepEqual(lerEtiquetaBalanca(com('200123001235'), cfg), { plu: 123, tipo: 'preco', valor: 12.35 });
  });

  test('etiqueta de peso', () => {
    const cfg = { ...BALANCA_PADRAO, tipoValor: 'peso' };
    assert.deepEqual(lerEtiquetaBalanca(com('200120000750'), cfg), { plu: 12, tipo: 'peso', valor: 0.75 });
  });

  test('sem configuracao vale o padrao', () => {
    assert.equal(lerEtiquetaBalanca(com('200120001235'), undefined).plu, 12);
  });

  test('recusa o que nao e etiqueta', () => {
    const ok = com('200120001235');
    const digitoErrado = ok.slice(0, 12) + ((Number(ok[12]) + 1) % 10);
    assert.equal(lerEtiquetaBalanca(digitoErrado, BALANCA_PADRAO), null, 'verificador errado');
    assert.equal(lerEtiquetaBalanca(com('789123456789'), BALANCA_PADRAO), null, 'prefixo de produto comum');
    assert.equal(lerEtiquetaBalanca('20012000123', BALANCA_PADRAO), null, 'curto');
    assert.equal(lerEtiquetaBalanca(com('200000001235'), BALANCA_PADRAO), null, 'codigo zero');
    assert.equal(lerEtiquetaBalanca(com('200120000000'), BALANCA_PADRAO), null, 'valor zero');
    assert.equal(lerEtiquetaBalanca(com('200120001235'), { ...BALANCA_PADRAO, ativo: false }), null, 'desligada');
  });

  test('outro prefixo so quando configurado', () => {
    const c = com('300120001235');
    assert.equal(lerEtiquetaBalanca(c, BALANCA_PADRAO), null);
    assert.equal(lerEtiquetaBalanca(c, { ...BALANCA_PADRAO, prefixos: ['2', '3'] }).plu, 12);
  });
});

describe('a quantidade que entra no carrinho', () => {
  test('preco ÷ preco do quilo, em gramas inteiras', () => {
    assert.equal(quantidadeDaEtiqueta({ plu: 1, tipo: 'preco', valor: 12.35 }, 29.9), 0.413);
  });
  test('peso e o proprio peso', () => {
    assert.equal(quantidadeDaEtiqueta({ plu: 1, tipo: 'peso', valor: 0.75 }, 0), 0.75);
  });
  test('produto sem preco nao vira quantidade', () => {
    assert.equal(quantidadeDaEtiqueta({ plu: 1, tipo: 'preco', valor: 12.35 }, 0), null);
  });
});

describe('a configuracao', () => {
  test('valor estranho cai no padrao', () => {
    assert.deepEqual(normalizarConfigBalanca({ prefixos: ['x', 22], digitosCodigo: 9, tipoValor: 'kg' }), BALANCA_PADRAO);
    assert.deepEqual(normalizarConfigBalanca(null), BALANCA_PADRAO);
  });
  test('o exemplo da tela le de volta', () => {
    for (const cfg of [BALANCA_PADRAO, { ...BALANCA_PADRAO, digitosCodigo: 6, tipoValor: 'peso' }]) {
      const l = lerEtiquetaBalanca(exemploEtiqueta(cfg), cfg);
      assert.equal(l.plu, 12);
    }
  });
  test('codigo de balanca do cadastro', () => {
    assert.equal(normalizarCodigoBalanca(12), 12);
    assert.equal(normalizarCodigoBalanca('12'), 12);
    assert.equal(normalizarCodigoBalanca(0), null);
    assert.equal(normalizarCodigoBalanca(1000000), null);
    assert.equal(normalizarCodigoBalanca(null), null);
    assert.equal(normalizarCodigoBalanca(1.5), null);
  });
});

describe('o caminho do codigo ate o terminal', () => {
  const ler = (f) => fs.readFileSync(path.join(__dirname, '..', 'src', 'main', f), 'utf8');
  test('o sync pede campos=v3 e mapeia codigo_balanca', () => {
    assert.match(ler('api.js'), /campos: 'v3'/);
    assert.match(ler('sync.js'), /codigo_balanca: p\.codigo_balanca \?\? null/);
    assert.match(ler('sync.js'), /sync\.produtos_codigo_balanca_backfill_v1/);
  });
  test('o formato desce pelo config_balanca e fica no store', () => {
    assert.match(ler('api.js'), /_lerDados\('config_balanca'\)/);
    assert.match(ler('sync.js'), /store\.set\('config\.balanca'/);
    assert.match(ler('main.js'), /porEtiquetaBalanca\(codigo, store\.get\('config\.balanca'\)\)/);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// O BANCO LOCAL
// ─────────────────────────────────────────────────────────────────────────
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdv-bal-'));
  const db = carregarDatabase(dir);
  db.initialize();
  return { db, bruto: db.db() };
}

const remoto = (id, nome, extra = {}) => ({
  id, nome, sku: nome.replace(/\s+/g, '-').toUpperCase(), preco_venda: 29.9,
  ativo: true, disponivel_pdv: true, estoque: 50, unidade: 'KG', permite_fracao: true, ...extra,
});

suite('o banco local e a etiqueta', () => {
  test('a coluna e o indice existem', () => {
    const { bruto } = ambiente();
    const colunas = bruto.prepare('PRAGMA table_info(produtos)').all().map(c => c.name);
    assert.ok(colunas.includes('codigo_balanca'));
    const indices = bruto.prepare('PRAGMA index_list(produtos)').all().map(i => i.name);
    assert.ok(indices.includes('idx_produtos_codigo_balanca'));
  });

  test('o codigo chega e acompanha a atualizacao', () => {
    const { db, bruto } = ambiente();
    db.produtos.upsertBatch([remoto('r1', 'Queijo mussarela', { codigo_balanca: 12 })]);
    assert.equal(bruto.prepare('SELECT codigo_balanca FROM produtos WHERE remote_id = ?').get('r1').codigo_balanca, 12);
    db.produtos.upsertBatch([remoto('r1', 'Queijo mussarela', { codigo_balanca: null })]);
    assert.equal(bruto.prepare('SELECT codigo_balanca FROM produtos WHERE remote_id = ?').get('r1').codigo_balanca, null);
  });

  test('bipou a etiqueta → produto e quantidade', () => {
    const { db } = ambiente();
    db.produtos.upsertBatch([remoto('r1', 'Queijo mussarela', { codigo_balanca: 12 })]);
    const r = db.produtos.porEtiquetaBalanca(com('200120001235'), BALANCA_PADRAO);
    assert.equal(r.produto.remote_id, 'r1');
    assert.equal(r.quantidade, 0.413);
  });

  test('etiqueta sem produto cadastrado avisa, nao some', () => {
    const { db } = ambiente();
    const r = db.produtos.porEtiquetaBalanca(com('200990001235'), BALANCA_PADRAO);
    assert.equal(r.produto, null);
    assert.equal(r.leitura.plu, 99);
  });

  test('EAN interno que comeca com 2 continua sendo o produto dele', () => {
    const { db } = ambiente();
    const ean = com('200120001235');
    db.produtos.upsertBatch([remoto('r2', 'Kit interno', { ean, unidade: 'UN' })]);
    assert.equal(db.produtos.porEtiquetaBalanca(ean, BALANCA_PADRAO), null);
  });

  test('produto inativo ou fora do PDV nao e achado pela etiqueta', () => {
    const { db } = ambiente();
    db.produtos.upsertBatch([remoto('r1', 'Queijo', { codigo_balanca: 12, ativo: false })]);
    assert.equal(db.produtos.porEtiquetaBalanca(com('200120001235'), BALANCA_PADRAO).produto, null);
  });
});
