const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

// O CATÁLOGO SAI DE BAIXO DA CHAVE ANÔNIMA.
//
// MEDIDO EM 13/09/2026: 28.676 produtos legíveis com a chave `anon`, sem
// login nenhum, COM `preco_custo`. É a maior exposição das três tabelas
// auditadas — não é um id que vaza, é a margem da loja inteira.
//
// Por que esta etapa cabe agora, mesmo com a 0.6D pausada: o CAS de estoque
// escreve em UMA coluna de `produtos`, a `estoque`. Todo o resto que o PDV
// faz com a tabela é catálogo, e catálogo não depende do `registrarVenda`.
//
// Testes ESTRUTURAIS: estas funções falam com a rede em quase toda linha. O
// que fica travado é a PROPRIEDADE, não o retorno.

const RAIZ = path.join(__dirname, '..', 'src', 'main');

// O working tree deste repositório fica em CRLF no Windows; um marcador
// escrito com LF não casaria, e o teste mediria o formato do arquivo em vez
// do código.
const LF = String.fromCharCode(10);
const CR = String.fromCharCode(13);
const api = fs.readFileSync(path.join(RAIZ, 'api.js'), 'utf8').split(CR + LF).join(LF);

function corpoDe(nome) {
  const inicio = api.indexOf('async function ' + nome + '(');
  assert.ok(inicio > 0, 'função ' + nome + ' não encontrada');
  const fim = api.indexOf(LF + '}' + LF, inicio);
  assert.ok(fim > inicio, 'não achei o fim de ' + nome);
  return api.slice(inicio, fim);
}

const MIGRADAS = ['sincronizarProdutos', 'contarProdutosRemoto', 'atualizarProduto'];

describe('só a rota autenticada — sem caminho pela chave anônima (1.26)', () => {
  for (const nome of [...MIGRADAS, 'criarProdutoRemoto']) {
    test(nome + ' chama a rota e não tem plano B', () => {
      const fn = corpoDe(nome);
      assert.ok(fn.includes('chamarProtegida'), nome + ' não chama a rota autenticada');
      assert.ok(!/supabase\./.test(fn), nome + ' voltou a falar direto com o Supabase');
      assert.ok(!/registrarFallback|_reportarFallbackDiario|rolloutNormal/.test(fn), nome + ' ainda tem fallback');
      assert.match(fn, /if \(!r\.ok\) throw new Error/);
    });
  }
});

describe('o saldo de estoque tem um escritor só', () => {
  test('ATUALIZARPRODUTO NUNCA MANDA ESTOQUE', () => {
    // `produtos.estoque` é movida pelo CAS de `_ajustarEstoqueCAS`, junto com
    // `produto_estoque.quantidade` e `estoque_movimentacoes`. Um segundo
    // caminho gravando a mesma coluna sem CAS, sem movimentação e sem espelho
    // no depósito é literalmente como nasceu a divergência de 13/09/2026 — a
    // que custou a reconciliação de 472 produtos.
    const fn = corpoDe('atualizarProduto');
    assert.ok(!/payload\.estoque/.test(fn), 'atualizarProduto voltou a mexer em estoque');
    assert.ok(!/payload\.estoque_minimo/.test(fn));
  });

  test('a edição tem chave estável pelo conteúdo', () => {
    // Uma UPDATE não tem id próprio. Mesmo conteúdo = mesma chave = replay
    // sem segunda escrita; campo editado = chave nova = atualização.
    assert.match(corpoDe('atualizarProduto'), /chaveDe\('produto'/);
  });
});

describe('a carga completa continua entrando lote a lote', () => {
  test('o caminho da rota preserva o onBatch', () => {
    // São 28.676 produtos. Sem o `onBatch`, a carga completa vira um array
    // único na memória do processo principal do Electron antes de chegar ao
    // SQLite — e o caminho novo não pode ser o que introduz isso.
    const fn = corpoDe('sincronizarProdutos');
    const rota = fn.indexOf('chamarProtegida');
    const trecho = fn.slice(rota);
    assert.match(trecho, /if \(onBatch\) onBatch\(/);
  });

  test('a paginação para pelo sinal do servidor', () => {
    assert.match(corpoDe('sincronizarProdutos'), /r\.dados\.tem_mais/);
  });
});

describe('o que NÃO foi migrado, e por quê', () => {
  test('GETPRODUTO FOI REMOVIDO, não migrado', () => {
    // Era `select('*')` por id — a linha inteira, `preco_custo` incluso. E
    // não tinha um único chamador.
    assert.ok(!/async function getProduto\(/.test(api));
    assert.ok(!/^\s{2}getProduto,$/m.test(api), 'ainda exportado');
  });

  test('o ajuste de estoque vai pelo servidor, numa transação, com chave', () => {
    // As três tabelas (produtos.estoque, produto_estoque, estoque_movimentacoes)
    // andam juntas em `pdv_ajustar_estoque_v1`. A chave impede que reenviar o
    // mesmo ajuste mova o estoque duas vezes.
    const fn = corpoDe('_ajustarEstoqueCAS');
    assert.match(fn, /\/api\/pdv\/estoque\/movimentar/);
    assert.match(fn, /idempotency_key: chave/);
    assert.ok(!/supabase\./.test(fn));
  });
});
