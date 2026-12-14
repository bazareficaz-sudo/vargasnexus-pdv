// CATÁLOGO VISUAL NO PDV (1.20) — atalho para a tela do sistema web.
//
// O catálogo (vista explodida: o cliente aponta a peça no desenho e aparecem
// os produtos) mora no sistema web, em /dashboard/catalogo-visual. Aqui o PDV
// só o abre: numa janela no caixa, ou no monitor do cliente.
//
// A janela usa uma sessão própria e persistente do Electron: entra-se no
// sistema uma vez nela e o PDV lembra. A do monitor do cliente usa a MESMA
// sessão — por isso fica TRAVADA no catálogo (modo quiosque na página e
// navegação bloqueada aqui): o cliente toca na tela, e a sessão é de um
// usuário do sistema. Sair do catálogo ali levaria a vendas, financeiro…

const URL_PADRAO = 'https://www.sistemavargas.com.br';
const CAMINHO = '/dashboard/catalogo-visual';
const PARTICAO = 'persist:sistema-web';

/** Base do sistema web, sem barra no fim (mesma regra de terminal.js). */
function baseDoSistema(webUrlConfigurada) {
  return String(webUrlConfigurada || URL_PADRAO).trim().replace(/\/+$/, '');
}

/** Endereço do catálogo; no monitor do cliente, em modo cliente e travado. */
function urlDoCatalogo(base, noMonitorDoCliente) {
  return `${base}${CAMINHO}${noMonitorDoCliente ? '?cliente=1&quiosque=1' : ''}`;
}

function _url(u) {
  try { return new URL(u); } catch { return null; }
}

/** Mesmo site do sistema (com ou sem www — o sistema redireciona entre os dois). */
function mesmaOrigem(url, base) {
  const a = _url(url), b = _url(base);
  if (!a || !b) return false;
  const host = (h) => h.replace(/^www\./, '');
  return a.protocol === b.protocol && host(a.hostname) === host(b.hostname);
}

function ehLogin(url) {
  const u = _url(url);
  return !!u && /^\/(login|auth)(\/|$)/.test(u.pathname);
}

/**
 * Pode navegar para `url`? Na janela do caixa: qualquer página do sistema.
 * No monitor do cliente: só o catálogo (e o login, que o main trata).
 */
function navegacaoPermitida(url, base, noMonitorDoCliente) {
  if (!mesmaOrigem(url, base)) return false;
  if (!noMonitorDoCliente) return true;
  const u = _url(url);
  return !!u && (u.pathname === CAMINHO || u.pathname.startsWith(`${CAMINHO}/`) || ehLogin(url));
}

module.exports = { URL_PADRAO, CAMINHO, PARTICAO, baseDoSistema, urlDoCatalogo, mesmaOrigem, ehLogin, navegacaoPermitida };
