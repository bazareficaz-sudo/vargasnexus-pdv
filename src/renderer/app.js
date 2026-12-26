// ─── App Controller ────────────────────────────────────────────────
const App = (() => {
  let currentPage = 'pdv';

  // ─── Init ────────────────────────────────────────────────────
  async function init() {
    await _marcarPerfilTeste();
    // Sempre exigir login ao abrir o PDV
    renderLogin();
    return;
  }

  // PDV DE TESTE (1.30): a cópia com dados separados se anuncia em toda
  // tela, para ninguém vender de verdade nela por engano.
  async function _marcarPerfilTeste() {
    const p = await window.pdv.app.perfil?.().catch(() => null);
    window.PDV_TESTE = p?.teste === true;
    if (!window.PDV_TESTE) return;
    document.title = 'PDV DE TESTE — VargasNexus';
    const faixa = document.createElement('div');
    faixa.id = 'faixa-teste';
    faixa.textContent = 'PDV DE TESTE · dados separados do caixa da loja';
    faixa.style.cssText = 'position:fixed;top:0;left:50%;transform:translateX(-50%);z-index:10000;'
      + 'background:#B45309;color:#fff;font:700 12px/1 "DM Sans",sans-serif;letter-spacing:.5px;'
      + 'padding:6px 14px;border-radius:0 0 8px 8px;pointer-events:none';
    document.body.appendChild(faixa);
  }

  async function _initApp() {
    setupSyncListener();
    setupUpdateListener();
    await refreshSyncStatus();
    await atualizarBadgeFaltas();
    setInterval(atualizarBadgeFaltas, 60000);
  }

  async function showApp() {
    document.getElementById('login-screen').style.display = 'none';
    const usuario = await window.pdv.config.get('auth.usuario');
    window.PDV_PERMS = usuario?.permissoes || null;
    console.log('[PERMS]', JSON.stringify(window.PDV_PERMS));
    renderNavUser();
    const navCarteira = document.getElementById('nav-carteira');
    if (navCarteira) navCarteira.style.display = podePermissao('receber_contas_clientes') ? 'flex' : 'none';
    const navMarketplace = document.getElementById('nav-marketplace');
    if (navMarketplace) navMarketplace.style.display = podePermissao('ver_marketplace') ? 'flex' : 'none';
    // O Caixa aparece para quem tem QUALQUER uma das permissões de gaveta: o
    // servidor ainda confere cada operação, então esconder aqui é cortesia e
    // não autorização. Quem abre mas não fecha vê a tela com um botão só.
    const navCaixa = document.getElementById('nav-caixa');
    if (navCaixa) {
      const operaCaixa = podePermissao('abrir_caixa') || podePermissao('fechar_caixa');
      navCaixa.style.display = operaCaixa ? 'flex' : 'none';
    }
    await aplicarModoSimples(await window.pdv.config.get('config.modo_simples') === true);
    _initApp();
    // Entra direto na Frente de Caixa — o launcher (tela de módulos) fica
    // disponível pelo botão ⬡ na barra de título, não é mais o ponto de
    // entrada automático.
    document.getElementById('launcher-screen').style.display = 'none';
    document.getElementById('main-layout').style.display = 'flex';
    navigate('pdv');
  }

  // ─── Modo simples (plano Básico, 1.29) ───────────────────────
  //
  // O servidor diz o plano (sync → `config.modo_simples`). Ligado: tema
  // claro, menu lateral vira quatro abas em cima (Vender, Fiado, Caixa do
  // dia, Produtos) e a Config fica na engrenagem. O tema claro não é gravado
  // em `config.tema`: desligar o modo devolve o tema que a loja escolheu.
  async function aplicarModoSimples(ligado) {
    const antes = window.MODO_SIMPLES === true;
    window.MODO_SIMPLES = ligado === true;
    document.body.classList.toggle('modo-simples', window.MODO_SIMPLES);
    if (window.MODO_SIMPLES) document.documentElement.setAttribute('data-theme', 'light');
    else if (antes) await Theme.load();

    const abas = window.MODO_SIMPLES && typeof CaixaSimples !== 'undefined'
      ? CaixaSimples.abas(podePermissao) : null;
    document.querySelectorAll('#sidebar .nav-btn').forEach(b => {
      const pagina = b.dataset.page;
      const rotulo = b.querySelector('span:not(.nav-icon):not([id])');
      if (rotulo && b.dataset.rotulo === undefined) b.dataset.rotulo = rotulo.textContent;
      if (!abas) {
        if (rotulo) rotulo.textContent = b.dataset.rotulo;
        b.classList.remove('aba-simples-oculta');
        return;
      }
      const aba = abas.find(x => x.pagina === pagina);
      if (rotulo) rotulo.textContent = aba ? aba.rotulo : b.dataset.rotulo;
      b.classList.toggle('aba-simples-oculta', !aba && pagina !== 'config');
    });
    return window.MODO_SIMPLES !== antes;
  }

  // Depois de cada sync: o plano pode ter mudado (primeiro login, troca de
  // plano). Só redesenha a tela de venda se ela estiver aberta — o carrinho
  // fica, ele vive no PDV e não na tela.
  async function _conferirModoSimples() {
    const mudou = await aplicarModoSimples(await window.pdv.config.get('config.modo_simples') === true);
    if (!mudou) return;
    const permitido = !window.MODO_SIMPLES || CaixaSimples.PAGINAS.includes(currentPage);
    navigate(permitido ? currentPage : 'pdv');
  }

  function showLauncher() {
    document.getElementById('main-layout').style.display = 'none';
    const el = document.getElementById('launcher-screen');
    el.style.display = 'block';
    Launcher.init();
  }

  async function renderNavUser() {
    const user = await window.pdv.config.get('auth.usuario');
    const el = document.getElementById('nav-user');
    if (el && user) {
      el.innerHTML = `
        ${user.empresa_nome ? `<div style="font-size:10px;color:var(--accent);font-weight:700;letter-spacing:.5px;text-transform:uppercase;margin-bottom:2px;opacity:.85">${user.empresa_nome}</div>` : ''}
        <div class="user-name">${user.nome || 'Operador'}</div>
        <div class="user-role">${user.cargo || 'PDV'} · <span style="cursor:pointer;color:var(--accent)" onclick="App.logout()">Sair</span></div>`;
    }
    const tbEmpresa = document.getElementById('titlebar-empresa');
    if (tbEmpresa && user?.empresa_nome) tbEmpresa.textContent = user.empresa_nome;
    // Versão na titlebar
    const tbVer = document.getElementById('titlebar-version');
    if (tbVer) {
      window.pdv.app.version().then(v => { if (v) tbVer.textContent = `v${v}`; }).catch(() => {});
    }
  }

  // ─── Routing ──────────────────────────────────────────────────
  function navigate(page) {
    currentPage = page;

    // Atualizar nav
    document.querySelectorAll('.nav-btn').forEach(b => {
      b.classList.toggle('active', b.dataset.page === page);
    });

    // Atualizar titlebar
    const titles = {
      pdv: 'Frente de Caixa', clientes: 'Clientes',
      produtos: 'Produtos', vendas: 'Vendas',
      orcamentos: 'Orçamentos',
      estoque: 'Estoque', faltas: 'Faltas & Encomendas',
      carteira: 'Carteira de Clientes', entregas: 'Entregas',
      config: 'Configurações', marketplace: 'Marketplace',
      caixa: 'Caixa'
    };
    if (window.MODO_SIMPLES) Object.assign(titles, { pdv: 'Vender', carteira: 'Fiado', caixa: 'Caixa do dia' });
    document.getElementById('titlebar-page').textContent = titles[page] || '';

    // Renderizar página
    const content = document.getElementById('main-content');
    const pages = { pdv: PDV, produtos: Produtos, clientes: Clientes,
                    vendas: Vendas, orcamentos: Orcamentos, estoque: Estoque, faltas: Faltas,
                    carteira: Carteira, entregas: Entregas, config: Config,
                    marketplace: Marketplace, caixa: Caixa };
    const p = pages[page];
    if (p) {
      content.innerHTML = p.render();
      p.init && p.init();
    }
  }

  async function atualizarBadgeFaltas() {
    try {
      const total = await window.pdv.faltas.contarPendentes();
      const badge = document.getElementById('faltas-badge');
      if (badge) {
        badge.style.display = total > 0 ? 'inline-block' : 'none';
        badge.textContent = total;
      }
    } catch {}
  }

  // ─── Update UI ───────────────────────────────────────────────
  function setupUpdateListener() {
    if (!window.pdv.update) return;
    window.pdv.update.onStatus((data) => {
      if (data.evento === 'available') {
        mostrarBannerUpdate(`⬇️ Atualizando para v${data.versao}...`);
      } else if (data.evento === 'downloaded') {
        mostrarBannerUpdate(`✅ v${data.versao} pronto — <a href="#" onclick="window.pdv.update.install();return false" style="color:inherit;font-weight:700;text-decoration:underline">Reiniciar para atualizar</a>`, true);
      } else if (data.evento === 'progress') {
        mostrarBannerUpdate(`⬇️ Baixando atualização... ${data.porcentagem}% (${data.velocidade} KB/s)`);
      } else if (data.evento === 'error') {
        mostrarBannerUpdate(`⚠️ Falha ao baixar atualização — <a href="#" onclick="window.pdv.update.check();return false" style="color:inherit;font-weight:700;text-decoration:underline">tentar novamente</a>`, true);
      }
    });
  }

  function mostrarBannerUpdate(html, permanente = false) {
    let banner = document.getElementById('update-banner');
    if (!banner) {
      banner = document.createElement('div');
      banner.id = 'update-banner';
      banner.style.cssText = `
        position:fixed;bottom:0;left:0;right:0;z-index:9999;
        background:var(--accent);color:#fff;
        padding:8px 16px;font-size:12px;text-align:center;
        display:flex;align-items:center;justify-content:center;gap:12px;
        box-shadow:0 -2px 8px rgba(0,0,0,.3);
      `;
      document.body.appendChild(banner);
    }
    banner.innerHTML = html + (permanente ? '' : '');
    banner.style.display = 'flex';
  }

  // ─── Sync UI ──────────────────────────────────────────────────
  function setupSyncListener() {
    window.pdv.sync.onUpdate((status) => {
      updateSyncUI(status);
    });
  }

  async function refreshSyncStatus() {
    const status = await window.pdv.sync.status();
    updateSyncUI(status);
  }

  let _syncEraAndamento = false;

  function updateSyncUI(status) {
    const dot = document.getElementById('sync-dot');
    const label = document.getElementById('sync-label');
    const time = document.getElementById('sync-time');
    const btn = document.getElementById('sync-btn');
    const badge = document.getElementById('pending-badge');
    const count = document.getElementById('pending-count');

    if (dot) {
      dot.className = `sync-dot ${status.em_andamento ? 'syncing' : status.online ? 'online' : 'offline'}`;
    }
    if (label) {
      label.textContent = status.em_andamento ? 'Sincronizando...' : status.online ? 'Online' : 'Offline';
    }
    if (time && status.ultima_sync) {
      const d = new Date(status.ultima_sync);
      time.textContent = `Último sync: ${d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}`;
    }
    if (btn) {
      btn.classList.toggle('spinning', status.em_andamento);
    }
    if (badge && count) {
      badge.style.display = (status.pendentes > 0) ? 'flex' : 'none';
      count.textContent = status.pendentes;
    }
    if (status.progresso) {
      if (time) time.textContent = status.progresso;
    }

    // Modo (completo/incremental) e quantidade do último sync de produtos —
    // fica visível o tempo todo, não só durante o sync, pra o operador
    // conseguir perceber sozinho se o catálogo veio incompleto.
    const produtosInfo = document.getElementById('sync-produtos-info');
    if (produtosInfo) {
      if (status.ultimo_sync_produtos) {
        const { modo, total } = status.ultimo_sync_produtos;
        produtosInfo.textContent = `Produtos: ${modo} (${total} ${total === 1 ? 'item' : 'itens'})`;
        produtosInfo.style.display = '';
      } else {
        produtosInfo.style.display = 'none';
      }
    }

    // Quando sync termina, recarregar config do SaudeVenda para pegar termômetro atualizado
    if (_syncEraAndamento && !status.em_andamento) {
      if (typeof SaudeVenda !== 'undefined') SaudeVenda.init();
      _conferirModoSimples().catch(e => console.warn('[ModoSimples]', e.message));
    }
    _syncEraAndamento = status.em_andamento;
  }

  async function syncNow() {
    const btn = document.getElementById('sync-btn');
    if (btn) btn.classList.add('spinning');
    const result = await window.pdv.sync.now();
    if (result.ok) {
      Toast.show('Sincronização concluída!', 'success');
    } else {
      Toast.show(result.msg || 'Sem conexão com o servidor', 'warning');
    }
    await refreshSyncStatus();
  }

  // ─── Login ────────────────────────────────────────────────────
  async function renderLogin() {
    document.getElementById('login-screen').innerHTML = Login.render();
    // Mostrar versão na tela de login
    const ver = await window.pdv.app.version().catch(() => '');
    const el = document.getElementById('login-version');
    const foot = document.getElementById('login-version-footer');
    if (el)   el.textContent   = ver ? `v${ver}` : '';
    if (foot) foot.textContent = ver ? `VargasNexus PDV v${ver} · Sistema Vargas` : 'VargasNexus PDV · Sistema Vargas';
    // Pré-preencher terminal ID salvo
    const terminalId = await window.pdv.config.get('config.terminal_id');
    const lt = document.getElementById('l-terminal');
    if (lt && terminalId) lt.value = terminalId;
    // Terminal sem ativação não consegue entrar online desde a 1.26: o
    // código de ativação aparece aqui mesmo, antes do login.
    Login.carregarAtivacao().catch(() => {});
  }

  async function logout() {
    const ok = await window.pdv.app.confirm('Deseja realmente sair?');
    if (!ok) return;
    await window.pdv.auth.logout();
    location.reload();
  }

  return { init, navigate, syncNow, showApp, showLauncher, renderLogin, logout, atualizarBadgeFaltas, aplicarModoSimples };
})();

// ─── Toast ────────────────────────────────────────────────────────
const Toast = {
  show(msg, type = 'success', duration = 3000) {
    const icons = { success: '✅', error: '❌', warning: '⚠️', info: 'ℹ️' };
    const el = document.createElement('div');
    el.className = `toast ${type}`;
    el.innerHTML = `<span>${icons[type] || '•'}</span><span>${msg}</span>`;
    document.getElementById('toasts').appendChild(el);
    setTimeout(() => { el.style.opacity = '0'; el.style.transition = 'opacity .3s'; setTimeout(() => el.remove(), 300); }, duration);
  }
};

// ─── Modal ────────────────────────────────────────────────────────
const Modal = {
  open(html, title = '', subtitle = '') {
    const overlay = document.getElementById('modal-overlay');
    const container = document.getElementById('modal-container');
    container.innerHTML = `
      <div class="modal">
        ${title ? `<div class="modal-title">${title}</div>` : ''}
        ${subtitle ? `<div class="modal-sub">${subtitle}</div>` : ''}
        ${html}
      </div>`;
    overlay.classList.add('open');
    // Tirar foco de qualquer input externo para atalhos de teclado funcionarem no modal
    if (document.activeElement && document.activeElement !== document.body) {
      document.activeElement.blur();
    }
  },
  close() {
    document.getElementById('modal-overlay').classList.remove('open');
    // Limpar conteúdo para evitar que elementos como modal-vendedor-codigo
    // permaneçam no DOM e disparem atalhos de teclado indevidamente
    setTimeout(() => {
      if (!document.getElementById('modal-overlay').classList.contains('open')) {
        document.getElementById('modal-container').innerHTML = '';
      }
    }, 200);
  },
  closeOnBackdrop(e) {
    if (e.target === document.getElementById('modal-overlay')) this.close();
  }
};

// ─── Formatação ───────────────────────────────────────────────────
function fmtMoney(v) {
  return (v || 0).toFixed(2).replace('.', ',');
}

// ─── Impressão de cupom ───────────────────────────────────────────
//
// UM lugar que decide para onde o cupom vai, e UM lugar que sabe dizer se ele
// saiu. Antes eram dois, e eles discordavam:
//
//   - o comprovante do PDV perguntava ao main (`print:destino`);
//   - a tela de Vendas lia `config.print_server_ip` por conta propria.
//
// No terminal que HOSPEDA o servidor de impressao (`print_server_ativo`), o
// main responde 'local' — imprimir na propria maquina em vez de dar a volta
// pelo tunel ate ela mesma. A tela de Vendas nao sabia disso e mandava pelo
// tunel. Resultado: pela tela de Vendas o cupom saia; pelo comprovante, nao.
//
// E a rota 'local' mentia. `print.local` era disparado sem `await` e sem
// olhar a resposta, entao o "Enviado para impressao" aparecia mesmo quando a
// impressora nao existia. Agora o desfecho vem de volta (ver
// `adicionarNaFila` em print-server.js) e quem chama recebe o motivo.
//
// Devolve { ok, erro } — nunca lanca.
async function imprimirCupom(dados) {
  try {
    const destino = await window.pdv.print.destino();
    const res = destino === 'servidor'
      ? await window.pdv.print.servidor(dados)
      : await window.pdv.print.local(dados);
    return lerDesfechoDaImpressao(res);
  } catch (e) {
    return { ok: false, erro: e.message };
  }
}

/**
 * Traduz as DUAS formas de resposta de impressao que existem no sistema:
 * `{ erro }` da rota pelo servidor e `{ success, failureReason }` da rota
 * local. Quem imprime so quer saber se saiu, e por que nao.
 *
 * Silencio NAO e recusa. Enquanto os outros terminais nao forem atualizados,
 * `print:local` continua respondendo `undefined` e o servidor antigo responde
 * `{ ok: true }` antes mesmo de imprimir. Inventar uma falha nesses casos
 * assustaria o operador com um cupom que saiu.
 */
function lerDesfechoDaImpressao(res) {
  if (res && res.erro) return { ok: false, erro: res.erro };
  if (res && res.success === false) {
    return { ok: false, erro: res.failureReason || 'a impressora não respondeu' };
  }
  return { ok: true };
}

// ─── NFC-e: o que as duas telas fazem igual ──────────────────────────────
//
// O comprovante do PDV e a lista de Vendas emitem a mesma nota, pela mesma
// rota, e precisam dizer a mesma coisa quando ela dá certo e quando não dá.
// Duas cópias dessa decisão é o defeito que esta base já pagou antes — a tela
// de pendências fiscais recalculando por conta própria o que a emissão
// decidia, e anunciando "nenhuma pendência" sobre item que a emissão recusava.

/**
 * O documento digitado serve para emitir?
 *
 * Em branco serve: é o caso mais comum no balcão, e a nota sai como consumidor
 * não identificado. Pela metade NÃO serve — emitir calado como não
 * identificado entregaria ao cliente justamente a nota que ele pediu para não
 * receber. A mesma recusa existe na rota, que é onde ela vale; aqui ela existe
 * para o operador corrigir com o cliente na frente dele.
 */
function conferirDocumentoDaNota(bruto) {
  const texto = String(bruto ?? '').trim();
  if (texto === '') return { ok: true, digitos: null };
  const digitos = texto.replace(/\D/g, '');
  if (digitos.length !== 11 && digitos.length !== 14) {
    return {
      ok: false,
      erro: `Faltam dígitos (${digitos.length} de 11 para CPF ou 14 para CNPJ). Apague tudo para emitir sem identificação.`,
    };
  }
  return { ok: true, digitos };
}

/**
 * O CLIENTE ESCOLHIDO NO MODAL DA NOTA.
 *
 * Mora fora do HTML porque o modal e desenhado por string: guardar o escolhido
 * num campo escondido significaria reler e confiar no DOM, e esta parte do DOM
 * e reescrita a cada tecla da busca.
 *
 * `remoto` e o id NA NUVEM. O banco local tem id proprio, e a venda no
 * servidor aponta para o remoto — mandar o local seria mandar um id que nao
 * existe la, e a rota recusaria com "cliente nao encontrado nesta loja".
 */
let _clienteDaNota = null;

const NotaCliente = {
  _timer: null,

  /** Zera o escolhido. Chamado toda vez que o modal e montado. */
  reiniciar() {
    _clienteDaNota = null;
  },

  escolhido() {
    return _clienteDaNota;
  },

  /** Busca com folga de digitacao: o balcao digita o nome inteiro de uma vez. */
  aoDigitar(valor) {
    clearTimeout(this._timer);
    const q = String(valor || '').trim();
    if (q.length < 2) { this._pintarResultados([]); return; }
    this._timer = setTimeout(async () => {
      try {
        const achados = await window.pdv.clientes.buscar(q);
        this._pintarResultados((achados || []).slice(0, 6));
      } catch (e) {
        console.warn('[NOTA] busca de cliente falhou:', e.message);
        this._pintarResultados([]);
      }
    }, 250);
  },

  /** Enter na busca pega o primeiro da lista, em vez de emitir sem ninguem. */
  aoTeclar(ev) {
    if (ev.key !== 'Enter') return false;
    ev.preventDefault();
    const primeiro = document.querySelector('#nota-cliente-lista [data-cli]');
    if (primeiro) primeiro.click();
    return true;
  },

  _pintarResultados(lista) {
    const caixa = document.getElementById('nota-cliente-lista');
    if (!caixa) return;
    if (!lista.length) { caixa.innerHTML = ''; return; }
    caixa.innerHTML = lista.map((c, i) => {
      const dados = encodeURIComponent(JSON.stringify({
        local: c.id, remoto: c.remote_id || null, nome: c.nome || '', cpf: c.cpf_cnpj || '',
      }));
      const doc = c.cpf_cnpj ? ' \u00b7 ' + c.cpf_cnpj : '';
      const tel = c.telefone ? ' \u00b7 ' + c.telefone : '';
      return `<button type="button" data-cli="${i}" class="btn btn-ghost btn-sm"
        style="display:block;width:100%;text-align:left;padding:6px 8px"
        onclick="NotaCliente.escolher('${dados}')">
        <span style="font-weight:600">${c.nome || '(sem nome)'}</span><span style="color:var(--text3);font-size:11px">${doc}${tel}</span>
      </button>`;
    }).join('');
  },

  escolher(encodado) {
    const c = JSON.parse(decodeURIComponent(encodado));
    _clienteDaNota = c;

    // O cadastro sem documento nao identifica a nota sozinho: o destinatario
    // precisa de CPF ou CNPJ. Entao o campo do documento continua aberto, e o
    // aviso diz por que ele ainda importa.
    const campo = document.getElementById('nota-doc');
    if (campo && c.cpf) campo.value = c.cpf;

    this._pintarResultados([]);
    const busca = document.getElementById('nota-cliente-busca');
    if (busca) busca.value = '';
    this._pintarEscolhido();
  },

  limpar() {
    _clienteDaNota = null;
    this._pintarEscolhido();
  },

  _pintarEscolhido() {
    const alvo = document.getElementById('nota-cliente-escolhido');
    if (!alvo) return;
    const c = _clienteDaNota;
    if (!c) { alvo.innerHTML = ''; return; }

    // Cliente criado neste terminal e ainda nao sincronizado nao tem id na
    // nuvem. A nota ainda sai no CPF dele; o que nao da para fazer e ligar a
    // venda ao cadastro — e isso se diz agora, nao depois.
    const semNuvem = !c.remoto
      ? `<div style="font-size:11px;color:#b45309;margin-top:4px">
           Este cadastro ainda nao sincronizou. A nota sai no CPF, mas a venda nao fica ligada a ficha dele.
         </div>` : '';
    const semDoc = !c.cpf
      ? `<div style="font-size:11px;color:#b45309;margin-top:4px">
           Este cadastro esta sem CPF. Informe o documento abaixo, ou a nota sai sem identificacao.
         </div>` : '';

    alvo.innerHTML = `
      <div style="display:flex;align-items:center;gap:8px;background:var(--bg2);border:1px solid var(--border);border-radius:6px;padding:6px 8px">
        <span style="font-size:13px;font-weight:600;flex:1">${c.nome || '(sem nome)'}</span>
        <button type="button" class="btn btn-ghost btn-sm" onclick="NotaCliente.limpar()" title="Tirar o cliente">\u2715</button>
      </div>${semNuvem}${semDoc}`;
  },
};

/**
 * O corpo do modal que identifica a nota, igual nas duas telas.
 *
 * DUAS PERGUNTAS, E ELAS NAO SAO A MESMA.
 *
 * O CPF identifica o DESTINATARIO da nota — e so isso. Quem digita o
 * documento e nada mais entrega ao cliente a nota que ele pediu e deixa a
 * venda orfa: a compra nao entra na ficha de ninguem, e a nota sai sem nome.
 *
 * O cadastro identifica os DOIS: a nota passa a sair com nome, e a venda
 * passa a pertencer aquele cliente. Por isso a busca vem primeiro, e o
 * documento fica para quem nao e cadastrado — que continua sendo a maioria.
 *
 * A busca le o banco DESTA maquina. Nao ha ida a rede no meio do caixa.
 */
function htmlDocumentoDaNota(aoConfirmar, aoCancelar) {
  NotaCliente.reiniciar();
  return `
<div class="form-group">
  <label class="form-label">Cliente cadastrado (opcional)</label>
  <input class="input" id="nota-cliente-busca" placeholder="Nome, CPF ou telefone"
    oninput="NotaCliente.aoDigitar(this.value)"
    onkeydown="NotaCliente.aoTeclar(event)">
  <div id="nota-cliente-lista" style="max-height:170px;overflow:auto;margin-top:4px"></div>
  <div id="nota-cliente-escolhido" style="margin-top:6px"></div>
  <div style="font-size:11px;color:var(--text3);margin-top:6px">
    Com o cadastro, a nota sai no nome dele e a compra entra na ficha do cliente.
  </div>
</div>
<div class="form-group">
  <label class="form-label">CPF ou CNPJ do cliente</label>
  <input class="input" id="nota-doc" inputmode="numeric" placeholder="Deixe em branco se o cliente não quiser"
    onkeydown="if(event.key==='Enter'){event.preventDefault();${aoConfirmar}}">
  <div style="font-size:11px;color:var(--text3);margin-top:6px">
    Sem documento, a nota sai como consumidor não identificado — e vale do mesmo jeito.
  </div>
  <div id="nota-doc-erro" style="font-size:11px;color:var(--red);margin-top:6px"></div>
</div>
<div class="modal-actions" style="display:grid;grid-template-columns:1fr 1fr;gap:8px">
  <button class="btn btn-ghost" onclick="${aoCancelar}">Cancelar [ESC]</button>
  <button class="btn btn-primary" onclick="${aoConfirmar}">Emitir nota [Enter]</button>
</div>`;
}

/**
 * Le o modal inteiro; devolve `null` quando ele proprio ja reclamou na tela.
 *
 * `clienteId` so sai preenchido com o id DA NUVEM. Cadastro feito neste
 * terminal e ainda nao sincronizado nao tem um, e mandar o id local produziria
 * uma recusa do servidor no meio do caixa — o modal ja avisou, e o que sobra
 * dele (o CPF) continua valendo.
 */
function documentoInformadoNaTela() {
  const campo = document.getElementById('nota-doc');
  const r = conferirDocumentoDaNota(campo?.value);
  if (!r.ok) {
    const erro = document.getElementById('nota-doc-erro');
    if (erro) erro.textContent = r.erro;
    campo?.focus();
    return null;
  }
  const cliente = NotaCliente.escolhido();
  return { digitos: r.digitos, clienteId: cliente?.remoto || null };
}

/**
 * Pede a nota ao servidor e anuncia o desfecho — com o motivo, sempre.
 *
 * O motivo vem inteiro: rejeição da SEFAZ, cadastro fiscal do produto,
 * política desligada, venda que ainda não subiu. Um "erro na emissão"
 * genérico manda o operador adivinhar com o cliente esperando.
 */
async function emitirNotaDaVenda(id, cpfCnpj, clienteId) {
  Toast.show('Emitindo NFC-e...', 'info', 9000);
  const r = await window.pdv.nfce.emitir(id, cpfCnpj, clienteId || null);

  if (!r || !r.ok) {
    Toast.show('NFC-e: ' + ((r && r.erro) || 'não foi autorizada'), 'error', 12000);
    return r || { ok: false };
  }

  Toast.show(r.jaEstava
    ? `NFC-e ${r.numero || ''} já estava emitida para esta venda`
    : `NFC-e ${r.numero || ''} autorizada`, 'success', 6000);
  return r;
}

/**
 * Imprime o cupom da nota.
 *
 * O HTML vem do servidor já ajustado para a bobina — é o DANFE que a SEFAZ
 * autorizou, com QR Code e chave de acesso, não um cupom remontado aqui. Vai
 * pela mesma porta do comprovante de entrega, então respeita o destino
 * configurado e diz o motivo quando a impressora não responde.
 */
async function imprimirNotaDaVenda(id) {
  const c = await window.pdv.nfce.cupom(id);
  if (!c || !c.ok) {
    Toast.show('Nota emitida, mas o cupom não veio: ' + ((c && c.erro) || 'sem detalhe'), 'warning', 10000);
    return { ok: false };
  }
  if (c.html) {
    const r = await imprimirCupom({ _html: c.html });
    if (r.ok) Toast.show('Cupom da nota enviado para impressão', 'success');
    else Toast.show('Impressão da nota: ' + r.erro, 'warning', 10000);
    return r;
  }
  // Nota antiga, guardada como endereço externo: não dá para imprimir na
  // bobina, mas dá para abrir.
  if (c.url) { window.open(c.url, '_blank'); return { ok: true }; }
  Toast.show('A nota está autorizada, mas sem cupom para imprimir', 'warning', 8000);
  return { ok: false };
}

function fmtDate(iso) {
  if (!iso) return '-';
  const d = new Date(iso);
  return d.toLocaleDateString('pt-BR') + ' ' + d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
}

// ─── Tema ─────────────────────────────────────────────────────────
const Theme = {
  async apply(tema) {
    document.documentElement.setAttribute('data-theme', tema || 'dark');
    await window.pdv.config.set('config.tema', tema || 'dark');
  },
  async load() {
    const tema = await window.pdv.config.get('config.tema') || 'dark';
    document.documentElement.setAttribute('data-theme', tema);
  }
};

// ─── Permissões ───────────────────────────────────────────────────────
// null = offline/admin = tudo liberado
window.PDV_PERMS = null;
function podePermissao(key) {
  if (window.PDV_PERMS === null) return true;
  if (window.PDV_PERMS[key] === true) return true;
  // Aliases entre nomes usados no código e nomes configurados no Base44
  const aliases = {
    editar_venda:    ['editar_pedido'],
    editar_pedido:   ['editar_venda'],
    ver_marketplace: ['marketplace', 'acesso_marketplace', 'visualizar_marketplace'],
  };
  return (aliases[key] || []).some(alt => window.PDV_PERMS[alt] === true);
}

// Alias global para compatibilidade com Faltas e outros módulos
function appToast(msg, type) { Toast.show(msg, type); }
App.toast = appToast;

// ─── Inicializar ──────────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', async () => {
  await Theme.load();
  App.init();
});
