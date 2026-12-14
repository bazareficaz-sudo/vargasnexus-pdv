const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const cv = require('../src/main/catalogoVisual')

const BASE = 'https://www.sistemavargas.com.br'

test('base do sistema: padrão com www, sem barra no fim', () => {
  assert.equal(cv.baseDoSistema(undefined), BASE)
  assert.equal(cv.baseDoSistema('https://teste.exemplo.com/// '), 'https://teste.exemplo.com')
})

test('endereço: no caixa o catálogo; no monitor do cliente, modo cliente travado', () => {
  assert.equal(cv.urlDoCatalogo(BASE, false), `${BASE}/dashboard/catalogo-visual`)
  assert.equal(cv.urlDoCatalogo(BASE, true), `${BASE}/dashboard/catalogo-visual?cliente=1&quiosque=1`)
})

test('janela do caixa: qualquer página do sistema (com ou sem www), nada de fora', () => {
  assert.equal(cv.navegacaoPermitida(`${BASE}/dashboard/produtos`, BASE, false), true)
  assert.equal(cv.navegacaoPermitida('https://sistemavargas.com.br/login', BASE, false), true)
  assert.equal(cv.navegacaoPermitida('https://golpe.exemplo.com/', BASE, false), false)
  assert.equal(cv.navegacaoPermitida('http://www.sistemavargas.com.br/', BASE, false), false)
})

test('monitor do cliente: só o catálogo e o login — vendas, financeiro etc. barrados', () => {
  assert.equal(cv.navegacaoPermitida(`${BASE}/dashboard/catalogo-visual?cliente=1&quiosque=1`, BASE, true), true)
  assert.equal(cv.navegacaoPermitida(`${BASE}/login?next=x`, BASE, true), true)
  assert.equal(cv.navegacaoPermitida(`${BASE}/dashboard/vendas`, BASE, true), false)
  assert.equal(cv.navegacaoPermitida(`${BASE}/dashboard/catalogo-visualx`, BASE, true), false)
  assert.equal(cv.navegacaoPermitida('https://golpe.exemplo.com/dashboard/catalogo-visual', BASE, true), false)
})

test('reconhece a tela de login', () => {
  assert.equal(cv.ehLogin(`${BASE}/login`), true)
  assert.equal(cv.ehLogin(`${BASE}/auth/callback`), true)
  assert.equal(cv.ehLogin(`${BASE}/dashboard`), false)
  assert.equal(cv.ehLogin('lixo'), false)
})

test('PDV tem o botão Catálogo e a ponte para o processo principal', () => {
  const raiz = path.join(__dirname, '..')
  const pdv = fs.readFileSync(path.join(raiz, 'src/renderer/pages/pdv.js'), 'utf8')
  const preload = fs.readFileSync(path.join(raiz, 'src/main/preload.js'), 'utf8')
  const main = fs.readFileSync(path.join(raiz, 'src/main/main.js'), 'utf8')
  assert.match(pdv, /id="btn-catalogo"[^>]*onclick="PDV\.abrirCatalogo\(\)"/)
  assert.match(pdv, /abrirCatalogo, _catalogoAqui, _catalogoNoCliente/)
  for (const canal of ['catalogo:abrir', 'catalogo:noCliente', 'catalogo:status']) {
    assert.ok(preload.includes(`'${canal}'`), `preload sem ${canal}`)
    assert.ok(main.includes(`'${canal}'`), `main sem ${canal}`)
  }
  // As janelas do catálogo não ganham Node nem o preload do PDV.
  assert.match(main, /partition: catalogoVisual\.PARTICAO, contextIsolation: true, nodeIntegration: false, sandbox: true/)
})
