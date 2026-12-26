const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

// 1.30 — PDV DE TESTE: uma segunda cópia do programa, com a pasta de dados
// separada, para testar outra empresa num computador da loja sem tocar no
// caixa de verdade.

const ler = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8').replace(/\r\n/g, '\n');

function carregarPerfil(argv) {
  const chamadas = [];
  const app = {
    getPath: (n) => (n === 'appData' ? '/dados' : '/dados/VargasNexus PDV'),
    setPath: (n, v) => chamadas.push([n, v]),
  };
  const original = Module._load;
  const argvOriginal = process.argv;
  process.argv = argv;
  Module._load = function (pedido) {
    if (pedido === 'electron') return { app };
    return original.apply(this, arguments);
  };
  try {
    const c = require.resolve('../src/main/perfil');
    delete require.cache[c];
    return { perfil: require(c), chamadas };
  } finally {
    Module._load = original;
    process.argv = argvOriginal;
  }
}

describe('perfil de teste', () => {
  test('com --perfil=teste, a pasta de dados é outra', () => {
    const { perfil, chamadas } = carregarPerfil(['electron', '.', '--perfil=teste']);
    assert.equal(perfil.ehTeste, true);
    assert.deepEqual(chamadas, [['userData', path.join('/dados', 'VargasNexus PDV - Teste')]]);
  });

  test('sem o argumento, nada muda', () => {
    const { perfil, chamadas } = carregarPerfil(['electron', '.']);
    assert.equal(perfil.ehTeste, false);
    assert.deepEqual(chamadas, []);
  });
});

describe('o caixa de verdade não é afetado', () => {
  const main = ler('src/main/main.js');

  test('perfil carrega antes do log, do banco e dos stores', () => {
    const iPerfil = main.indexOf("require('./perfil')");
    assert.ok(iPerfil > 0);
    for (const outro of ["require('./log')", "require('./database')", "new Store()", "require('electron-store')"]) {
      assert.ok(iPerfil < main.indexOf(outro), `${outro} antes do perfil`);
    }
  });

  test('no teste: sem atualização, sem servidor de impressão, sem tela do cliente', () => {
    assert.match(main, /if \(app\.isPackaged && !perfil\.ehTeste\) \{\n\s+updater\.init/);
    assert.match(main, /print_server_ativo'\) === true && !perfil\.ehTeste/);
    assert.match(main, /if \(perfil\.ehTeste\) \{\n\s+\/\/ PDV de teste: o segundo monitor é do caixa de verdade\./);
  });

  test('o PDV de teste não abre outro PDV de teste', () => {
    assert.match(main, /if \(perfil\.ehTeste\) return \{ ok: false, erro: 'Este já é o PDV de teste\.' \};/);
  });

  test('a tela avisa que é o PDV de teste', () => {
    const app = ler('src/renderer/app.js');
    assert.ok(app.includes("await _marcarPerfilTeste();"));
    assert.ok(app.includes('PDV DE TESTE · dados separados do caixa da loja'));
  });
});
