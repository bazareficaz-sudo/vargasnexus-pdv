const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { DatabaseSync } = require('node:sqlite')
const es = require('../src/main/entregaServidor')

const AGORA = new Date('2026-12-15T15:00:00Z')

function banco() {
  const sql = new DatabaseSync(':memory:')
  sql.exec(`CREATE TABLE vendas (id TEXT PRIMARY KEY, numero INTEGER, remote_id TEXT, status TEXT, created_at TEXT);
    CREATE TABLE entregas (id TEXT PRIMARY KEY, remote_id TEXT, venda_id TEXT, venda_numero INTEGER, venda_local_id TEXT,
      cliente_telefone TEXT, cliente_whatsapp TEXT, logradouro TEXT, numero TEXT, complemento TEXT, bairro TEXT, cidade TEXT,
      estado TEXT, referencia TEXT, observacao TEXT, data_agendada TEXT, turno TEXT, created_at TEXT,
      synced_at TEXT, sync_status TEXT DEFAULT 'pending', aviso TEXT)`)
  return sql
}
const entrega = (sql, o) => sql.prepare(`INSERT INTO entregas (id, venda_local_id, venda_numero, cliente_telefone, logradouro, numero, bairro, cidade, estado, data_agendada, turno, created_at)
  VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(o.id, o.venda_local_id ?? null, o.venda_numero ?? null, '51999990000', 'Rua A', '10', 'Centro', 'Canoas', 'RS', '2026-12-16', 'manha', o.created_at ?? AGORA.toISOString())
const status = (sql, id) => ({ ...sql.prepare('SELECT sync_status, aviso FROM entregas WHERE id = ?').get(id) })

test('corpo: chave pelo id local, venda pelo id do servidor, endereço e turno', () => {
  const c = es.montarCorpo({ id: 'e1', data_agendada: '2026-12-16', turno: 'tarde', cliente_telefone: '51999990000', logradouro: 'Rua A', numero: '10' }, 'uuid-venda')
  assert.equal(c.idempotency_key, 'entrega:e1')
  assert.equal(c.venda_id, 'uuid-venda')
  assert.equal(c.turno, 'tarde')
  assert.equal(c.telefone, '51999990000')
})

test('espera a venda subir; depois envia uma vez e guarda o resultado do aviso', async () => {
  const sql = banco()
  sql.prepare('INSERT INTO vendas VALUES (?,?,?,?,?)').run('v1', 100123, null, 'concluida', AGORA.toISOString())
  entrega(sql, { id: 'e1', venda_local_id: 'v1' })
  const chamadas = []
  const chamarProtegida = async (rota, corpo) => { chamadas.push({ rota, corpo }); return { ok: true, dados: { ok: true, aviso: { ok: true, enviado: true, grupo: true, cliente: true } } } }

  let r = await es.enviarPendentes({ sql, chamarProtegida, agora: () => AGORA })
  assert.deepEqual(r, { enviadas: 0, aguardando: 1, erros: 0 })
  assert.equal(chamadas.length, 0, 'sem id do servidor, não chama')

  sql.prepare("UPDATE vendas SET remote_id = 'v1' WHERE id = 'v1'").run()
  r = await es.enviarPendentes({ sql, chamarProtegida, agora: () => AGORA })
  assert.equal(r.enviadas, 1)
  assert.equal(chamadas[0].rota, '/api/pdv/entregas/registrar')
  assert.deepEqual(status(sql, 'e1'), { sync_status: 'synced', aviso: 'grupo + cliente' })

  await es.enviarPendentes({ sql, chamarProtegida, agora: () => AGORA })
  assert.equal(chamadas.length, 1, 'já enviada não sobe de novo')
})

test('409 (venda ainda não chegou) e rede: fica pendente; 400: para de tentar', async () => {
  const sql = banco()
  sql.prepare('INSERT INTO vendas VALUES (?,?,?,?,?)').run('v1', 1, 'v1', 'concluida', AGORA.toISOString())
  sql.prepare('INSERT INTO vendas VALUES (?,?,?,?,?)').run('v2', 2, 'v2', 'concluida', AGORA.toISOString())
  entrega(sql, { id: 'e1', venda_local_id: 'v1' })
  entrega(sql, { id: 'e2', venda_local_id: 'v2' })
  const chamarProtegida = async (_rota, corpo) => corpo.venda_id === 'v1'
    ? { ok: false, status: 409, motivo: 'recusado', erro: 'A venda ainda não chegou' }
    : { ok: false, status: 400, motivo: 'recusado', erro: 'venda_id inválido' }
  const r = await es.enviarPendentes({ sql, chamarProtegida, agora: () => AGORA })
  assert.deepEqual(r, { enviadas: 0, aguardando: 1, erros: 1 })
  assert.equal(status(sql, 'e1').sync_status, 'pending')
  assert.equal(status(sql, 'e2').sync_status, 'erro')
  assert.equal(es.desfecho({ ok: false, motivo: 'rede' }).status, 'pending')
  assert.equal(es.desfecho({ ok: false, status: 503 }).status, 'pending')
  assert.equal(es.desfecho({ ok: false, status: 404 }).status, 'pending')
})

test('entrega antiga (antes da 1.21) acha a venda pelo número, e as velhas demais ficam de fora', async () => {
  const sql = banco()
  sql.prepare('INSERT INTO vendas VALUES (?,?,?,?,?)').run('v9', 100900, 'v9', 'concluida', AGORA.toISOString())
  entrega(sql, { id: 'recente', venda_numero: 100900 })
  entrega(sql, { id: 'velha', venda_numero: 100900, created_at: '2026-12-01T10:00:00Z' })
  const ids = []
  await es.enviarPendentes({ sql, chamarProtegida: async (_r, c) => { ids.push(c.idempotency_key); return { ok: true, dados: { ok: true } } }, agora: () => AGORA })
  assert.deepEqual(ids, ['entrega:recente'])
})

test('texto do aviso para o caixa', () => {
  assert.equal(es.textoDoAviso({ ok: true, enviado: false, motivo: 'aviso desligado' }), 'aviso desligado')
  assert.equal(es.textoDoAviso({ ok: true, enviado: true, grupo: true }), 'grupo')
  assert.equal(es.textoDoAviso(null), null)
})

test('fiação: salvar dispara o envio; fila e sync completo mandam depois das vendas', () => {
  const main = fs.readFileSync(path.join(__dirname, '../src/main/main.js'), 'utf8')
  const sync = fs.readFileSync(path.join(__dirname, '../src/main/sync.js'), 'utf8')
  const pdv = fs.readFileSync(path.join(__dirname, '../src/renderer/pages/pdv.js'), 'utf8')
  assert.match(main, /entregas:salvar[\s\S]{0,700}sync\.enviarEntregas\(\)/)
  assert.doesNotMatch(main, /api\.registrarEntrega/)
  assert.equal((sync.match(/await processarFilaSync\(\);\s*(\/\/[^\n]*\n\s*)?await enviarEntregas\(\);/g) || []).length, 2)
  assert.match(pdv, /venda_local_id: result\.id/)
})
