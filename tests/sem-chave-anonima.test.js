const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

// 1.26 — O PDV EXTERNO SEM A CHAVE ANÔNIMA.
//
// Até a 1.25 o terminal carregava a chave `anon` do Supabase e, com ela,
// lia e gravava direto em várias tabelas (estoque, carteira, créditos,
// orçamentos, login do operador). Quem tivesse a chave fazia o mesmo, de
// qualquer lugar. Agora tudo passa pelo servidor, com a identidade do
// terminal, e a empresa é sempre a do terminal.

const raiz = path.join(__dirname, '..');
const lerTodos = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
  const p = path.join(dir, e.name);
  return e.isDirectory() ? lerTodos(p) : p.endsWith('.js') ? [p] : [];
});

describe('a chave anônima saiu do aplicativo', () => {
  test('o cliente Supabase não existe mais', () => {
    assert.ok(!fs.existsSync(path.join(raiz, 'src', 'main', 'supabaseClient.js')));
    const pkg = JSON.parse(fs.readFileSync(path.join(raiz, 'package.json'), 'utf8'));
    assert.ok(!pkg.dependencies?.['@supabase/supabase-js'], 'a biblioteca do Supabase voltou ao pacote');
  });

  test('nenhum arquivo do app fala direto com o Supabase', () => {
    for (const arq of lerTodos(path.join(raiz, 'src'))) {
      const s = fs.readFileSync(arq, 'utf8');
      const rel = path.relative(raiz, arq);
      assert.ok(!/require\(['"][^'"]*supabaseClient['"]\)/.test(s), `${rel} exige o cliente Supabase`);
      assert.ok(!/@supabase\/supabase-js/.test(s), `${rel} usa a biblioteca do Supabase`);
      assert.ok(!/eyJhbGciOi/.test(s), `${rel} tem um token JWT embutido`);
      assert.ok(!/\.supabase\.co/.test(s), `${rel} aponta direto para o Supabase`);
    }
  });

  test('não sobrou fallback para o caminho antigo', () => {
    const api = fs.readFileSync(path.join(raiz, 'src', 'main', 'api.js'), 'utf8');
    assert.ok(!/registrarFallback|_reportarFallbackDiario|rolloutNormal/.test(api));
    const cmd = fs.readFileSync(path.join(raiz, 'src', 'main', 'orcamentoComando.js'), 'utf8');
    assert.ok(!/pelaRotaAntiga|registrarFallback/.test(cmd));
  });

  test('nenhuma chamada manda empresa_id como ordem ao servidor nas rotas novas', () => {
    // A empresa vem do token do terminal. O único lugar que ainda manda
    // empresa_id é o cadastro de cliente, onde o servidor CONFERE e recusa
    // divergência (nunca obedece).
    const api = fs.readFileSync(path.join(raiz, 'src', 'main', 'api.js'), 'utf8');
    // (As linhas `empresa_id: c.` / `u.` / `s.` só traduzem a RESPOSTA.)
    const ocorrencias = api.split('\n').filter(l => /^\s+empresa_id:/.test(l) && !/empresa_id: [csu]\./.test(l));
    assert.equal(ocorrencias.length, 1, ocorrencias.join('\n'));
  });
});

// ─── Comportamento, com o terminal trocado por um falso ───────────────
const terminalPath = require.resolve('../src/main/terminal');
const apiPath = require.resolve('../src/main/api');
const storePath = require.resolve('electron-store');

function instalar(responder) {
  const chamadas = [];
  const dados = new Map();
  class StoreFalso { get(k) { return dados.get(k); } set(k, v) { dados.set(k, v); } delete(k) { dados.delete(k); } }
  require.cache[storePath] = { id: storePath, filename: storePath, loaded: true, exports: StoreFalso };
  require.cache[terminalPath] = { id: terminalPath, filename: terminalPath, loaded: true, exports: {
    async chamarProtegida(rota, corpo, opts) { chamadas.push({ rota, corpo, opts }); return responder(rota, corpo); },
    chaveDe: (p, c) => `${p}:${c}`,
  } };
  delete require.cache[apiPath];
  return { api: require('../src/main/api'), chamadas, dados };
}

describe('login do operador pelo servidor', () => {
  const OPERADOR = { id: 'u1', nome: 'Eliane', empresa_id: 'e1', empresa_nome: 'Bazar', deposito_id: 'd1',
    deposito_nome: 'Loja', unificar_estoque: true, permissoes: { vender: true } };

  test('manda só o hash da senha e guarda o login para uso sem internet', async () => {
    const { api, chamadas, dados } = instalar(() => ({ ok: true, dados: { ok: true, operador: OPERADOR } }));
    const r = await api.autenticarPDV('eliane', 'segredo');
    assert.equal(chamadas[0].rota, '/api/pdv/operador/login');
    assert.equal(chamadas[0].corpo.login, 'eliane');
    assert.match(chamadas[0].corpo.senha_hash, /^[0-9a-f]{64}$/);
    assert.ok(!JSON.stringify(chamadas[0].corpo).includes('segredo'), 'a senha em texto saiu da máquina');
    assert.equal(r.usuario.nome, 'Eliane');
    assert.equal(r.usuario.deposito_nome, 'Loja');
    assert.equal(r.usuario.unificar_estoque, true);
    assert.ok(dados.get('auth.cache.eliane'), 'login salvo para o modo sem internet');
  });

  test('senha errada é recusa — NÃO cai no login salvo', async () => {
    const { api, dados } = instalar(() => ({ ok: true, dados: { ok: true, operador: OPERADOR } }));
    await api.autenticarPDV('eliane', 'segredo');
    // Agora o servidor recusa (senha trocada no sistema web).
    require.cache[terminalPath].exports.chamarProtegida = async () => (
      { ok: false, motivo: 'credencial_invalida', erro: 'Operador ou senha inválidos', status: 401 });
    const r = await api.autenticarPDV('eliane', 'segredo');
    assert.equal(r.erro, 'Operador ou senha inválidos');
    assert.equal(r.token, undefined);
    assert.ok(dados.get('auth.cache.eliane'));
  });

  test('sem internet usa o login salvo, com a mesma senha', async () => {
    const { api } = instalar(() => ({ ok: true, dados: { ok: true, operador: OPERADOR } }));
    await api.autenticarPDV('eliane', 'segredo');
    require.cache[terminalPath].exports.chamarProtegida = async () => ({ ok: false, motivo: 'rede', erro: 'fetch failed' });
    const ok = await api.autenticarPDV('eliane', 'segredo');
    assert.equal(ok.offline, true);
    const errada = await api.autenticarPDV('eliane', 'outra');
    assert.match(errada.erro, /Senha incorreta/);
  });

  test('computador não ativado e sem login salvo pede a ativação', async () => {
    const { api } = instalar(() => ({ ok: false, motivo: 'sem_identidade', erro: 'Terminal não ativado' }));
    const r = await api.autenticarPDV('novo', 'x');
    assert.equal(r.precisaAtivar, true);
    assert.match(r.erro, /ativado/);
  });
});

describe('estoque e cancelamento pelo servidor', () => {
  test('ajuste de estoque manda chave e devolve o formato antigo', async () => {
    const { api, chamadas } = instalar(() => ({ ok: true, dados: { ok: true, estoque_anterior: 7, estoque_novo: 5 } }));
    const r = await api.ajustarEstoqueRemoto('11111111-1111-4111-8111-111111111111', -2, { chave: 'reparo:9', tipo: 'venda' });
    assert.equal(chamadas[0].rota, '/api/pdv/estoque/movimentar');
    assert.equal(chamadas[0].corpo.idempotency_key, 'reparo:9');
    assert.equal(chamadas[0].corpo.delta, -2);
    assert.deepEqual([r.ok, r.estoqueAnterior, r.estoqueNovo, r.pendencias.length], [true, 7, 5, 0]);
  });

  test('ajuste recusado volta ok:false com o motivo (a fila de reparo tenta de novo)', async () => {
    const { api } = instalar(() => ({ ok: false, motivo: 'recusado', erro: 'HTTP 409', status: 409,
      corpo: { ok: false, etapa: 'produto', motivo: 'produto fora do grupo' } }));
    const r = await api.ajustarEstoqueRemoto('11111111-1111-4111-8111-111111111111', 1, {});
    assert.equal(r.ok, false);
    assert.equal(r.etapa, 'produto');
    assert.match(r.motivo, /fora do grupo/);
  });

  test('cancelar: a chave é a venda, e venda já cancelada não devolve estoque de novo', async () => {
    const { api, chamadas } = instalar(() => ({ ok: true, dados: { ok: true, estado: 'ja_cancelada' } }));
    const r = await api.cancelarVenda('v-1', 'cliente desistiu');
    assert.equal(chamadas[0].rota, '/api/pdv/vendas/cancelar');
    assert.equal(chamadas[0].corpo.idempotency_key, 'cancelar:v-1');
    assert.equal(r.jaCancelada, true);
  });

  test('cancelar com rede fora lança — a fila tenta de novo', async () => {
    const { api } = instalar(() => ({ ok: false, motivo: 'rede', erro: 'fetch failed' }));
    await assert.rejects(() => api.cancelarVenda('v-1', null));
  });
});

describe('leituras pela rota de dados', () => {
  test('clientes do grupo quando o operador unifica estoque', async () => {
    const { api, chamadas, dados } = instalar(() => ({ ok: true, dados: { ok: true, clientes: [], tem_mais: false } }));
    dados.set('auth.usuario', { unificar_estoque: true });
    await api.sincronizarClientes();
    assert.match(chamadas[0].rota, /grupo=1/);
    dados.set('auth.usuario', { unificar_estoque: false });
    await api.sincronizarClientes();
    assert.doesNotMatch(chamadas[1].rota, /grupo=1/);
  });

  test('créditos: erro é "não sei" (null), nunca lista vazia', async () => {
    const { api } = instalar(() => ({ ok: false, motivo: 'rede', erro: 'x' }));
    assert.equal(await api.getCreditosDoCliente('c1'), null);
  });

  test('vendedores e contas vêm pela rota de dados, sem empresa no pedido', async () => {
    const { api, chamadas } = instalar((rota) => ({ ok: true, dados: rota.includes('vendedores')
      ? { ok: true, vendedores: [{ id: 'v' }] } : { ok: true, contas: [{ id: 'k', status: 'parcial', valor_aberto: 3 }] } }));
    assert.deepEqual(await api.sincronizarVendedores(), [{ id: 'v' }]);
    const contas = await api.sincronizarContasReceber();
    assert.equal(contas[0].status, 'pendente');
    assert.equal(contas[0].valor, 3);
    for (const c of chamadas) {
      assert.match(c.rota, /^\/api\/pdv\/dados\?tipo=/);
      assert.doesNotMatch(c.rota, /empresa/);
    }
  });
});
