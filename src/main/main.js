// Antes de tudo: o PDV de teste troca a pasta de dados (ver perfil.js), e o
// log, o banco e os stores leem essa pasta ao carregar.
const perfil = require('./perfil');
// Depois: liga o log em arquivo antes que qualquer outro módulo escreva a
// primeira linha (ver log.js).
require('./log');

const { app, BrowserWindow, ipcMain, Menu, Tray, dialog, nativeTheme, shell, screen } = require('electron');
const path = require('path');
const Store = require('electron-store');

const store = new Store();
let mainWindow;
let tray;
let clienteWindow = null; // "Tela do Cliente" — vitrine no segundo monitor, ver abrirTelaCliente()

// ─── Imports internos ───────────────────────────────────────────
const db = require('./database');
const sync = require('./sync');
const api = require('./api');
const printServer = require('./print-server');
const tunnel = require('./tunnel');
const envioImpressao = require('./envioImpressao');
const updater = require('./updater');
const nfce = require('./nfce');
const ia       = require('./ia');
const shopee   = require('./shopee');
const tiktok   = require('./tiktok');
const terminal = require('./terminal');
const catalogoVisual = require('./catalogoVisual');
const { criarComandoOrcamento } = require('./orcamentoComando');

// UM orquestrador para orcamento, usado pelos tres caminhos imediatos e pela
// fila. A fila e transporte/reexecucao da MESMA operacao, nao uma segunda
// implementacao da regra — ver o cabecalho de orcamentoComando.js.
const orcamentoCmd = criarComandoOrcamento({ db, api, terminal });

// Roteador: retorna o módulo certo conforme o canal da conta
function _mkt(contaId) {
  const conta = shopee.getConta(contaId) || tiktok.getConta(contaId);
  if (!conta) return shopee; // fallback
  return conta.canal === 'tiktok' ? tiktok : shopee;
}

nativeTheme.themeSource = 'dark';

// ─── Criar janela principal ──────────────────────────────────────
function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 1024,
    minHeight: 640,
    backgroundColor: '#0f0f0f',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'));

  mainWindow.once('ready-to-show', () => {
    // Migrar campos empresa_fiscal_id/empresa_estoque_id de permissoes para o usuário
    _migrarEmpresasUsuario();
    _iniciarPollingPedidos();
    sync.startAutoSync(mainWindow);
    // Auto-iniciar servidor de impressão se configurado como CAIXA
    if (store.get('config.print_server_ativo') === true && !perfil.ehTeste) {
      const porta = store.get('config.print_server_porta') || 3001;
      printServer.start(porta);

      // O TÚNEL TAMBÉM, e este é o ponto: o Quick Tunnel ganha uma URL
      // nova a cada reinício, então alguém no CAIXA abria as Configurações
      // e clicava em "Ativar Tunnel" TODO DIA. Enquanto não clicava, os
      // outros terminais imprimiam em lugar nenhum.
      //
      // Sem await de propósito: o primeiro uso baixa o cloudflared (~30MB),
      // e a tela não pode esperar por isso para abrir. A URL é publicada
      // pelo callback quando ficar pronta.
      if (store.get('config.tunnel_auto') !== false) {
        iniciarTunnel(porta)
          .then((r) => console.log('[TUNNEL] Ativado no boot:', r?.url || '(sem url)'))
          .catch((e) => console.warn('[TUNNEL] Falha ao ativar no boot:', e.message));
      }
    }
    // Tela do Cliente: se já está ligada neste terminal, abre direto. Senão,
    // se detectar um segundo monitor pela primeira vez, pergunta uma única
    // vez (config.tela_cliente_pergunta_feita evita perguntar de novo depois
    // de recusado — fica disponível pra ligar manualmente nas Configurações).
    if (perfil.ehTeste) {
      // PDV de teste: o segundo monitor é do caixa de verdade.
    } else if (store.get('config.tela_cliente_ativa') === true) {
      abrirTelaCliente();
    } else if (screen.getAllDisplays().length > 1 && !store.get('config.tela_cliente_pergunta_feita')) {
      store.set('config.tela_cliente_pergunta_feita', true);
      const resp = dialog.showMessageBoxSync(mainWindow, {
        type: 'question',
        buttons: ['Ativar', 'Agora não'],
        defaultId: 0,
        title: 'Segundo monitor detectado',
        message: 'Detectamos um segundo monitor conectado. Deseja ativar a Tela do Cliente nele (mostra foto e preço do produto selecionado para o cliente)?',
      });
      if (resp === 0) {
        store.set('config.tela_cliente_ativa', true);
        abrirTelaCliente();
      }
    }
    // Atualização automática (só em produção — não no dev)
    if (app.isPackaged && !perfil.ehTeste) {
      updater.init(mainWindow);
    }
  });

  mainWindow.on('closed', () => { mainWindow = null; });
}

// ─── Tela do Cliente (vitrine no segundo monitor) ─────────────────
// Único precedente de segunda BrowserWindow no projeto (print:orcamento) é
// oculta e efêmera, só pra gerar impressão. Esta é visível e persistente —
// mostra o produto que o vendedor acabou de selecionar no carrinho (foto,
// nome, preço) pro cliente ver, e volta pra logo quando não há produto em
// foco. Só um terminal tem o segundo monitor hoje; os outros ganham aos
// poucos — por isso é opt-in (per-terminal, via config local).
function abrirTelaCliente() {
  if (clienteWindow) return; // já aberta
  const displays = screen.getAllDisplays();
  const principal = screen.getPrimaryDisplay();
  const externo = displays.find(d => d.id !== principal.id);
  if (!externo) {
    console.warn('[TELA-CLIENTE] Nenhum segundo monitor encontrado — não abriu');
    return;
  }

  clienteWindow = new BrowserWindow({
    x: externo.bounds.x,
    y: externo.bounds.y,
    width: externo.bounds.width,
    height: externo.bounds.height,
    fullscreen: true,
    frame: false,
    backgroundColor: '#0f0f0f',
    webPreferences: {
      preload: path.join(__dirname, 'preload-cliente.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  clienteWindow.setMenuBarVisibility(false);
  clienteWindow.loadFile(path.join(__dirname, '../renderer/tela-cliente.html'));
  clienteWindow.on('closed', () => { clienteWindow = null; });
  clienteWindow.webContents.once('did-finish-load', () => {
    clienteWindow?.webContents.send('cliente:idle', _dadosIdleTelaCliente());
  });
}

function fecharTelaCliente() {
  if (clienteWindow) { clienteWindow.close(); clienteWindow = null; }
}

// ─── Catálogo visual (1.20) — atalho para a tela do sistema web ────
// Ver src/main/catalogoVisual.js: janela no caixa ou no monitor do cliente,
// com a sessão do sistema guardada. A do cliente fica travada no catálogo.
let catalogoWindow = null;
let catalogoClienteWindow = null;

function _protegerJanelaDoCatalogo(win, base, noMonitorDoCliente) {
  // Nada de janelas novas: link externo vai para o navegador do Windows (só
  // na janela do caixa — no monitor do cliente, simplesmente não abre).
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (!noMonitorDoCliente && /^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  const barrar = (e, url) => {
    if (catalogoVisual.navegacaoPermitida(url, base, noMonitorDoCliente)) return;
    e.preventDefault();
    if (!noMonitorDoCliente && /^https?:/i.test(url)) shell.openExternal(url);
  };
  win.webContents.on('will-navigate', barrar);
  win.webContents.on('will-redirect', barrar);
}

function abrirCatalogo() {
  if (catalogoWindow) { catalogoWindow.show(); catalogoWindow.focus(); return { ok: true }; }
  const base = catalogoVisual.baseDoSistema(store.get('config.web_url'));
  catalogoWindow = new BrowserWindow({
    width: 1200, height: 820, minWidth: 800, minHeight: 560,
    title: 'Catálogo visual', backgroundColor: '#ffffff', autoHideMenuBar: true,
    webPreferences: { partition: catalogoVisual.PARTICAO, contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  _protegerJanelaDoCatalogo(catalogoWindow, base, false);
  // Depois do login o sistema leva para o painel; volta para o catálogo.
  let veioDoLogin = false;
  catalogoWindow.webContents.on('did-navigate', (_e, url) => {
    if (catalogoVisual.ehLogin(url)) { veioDoLogin = true; return; }
    if (veioDoLogin) {
      veioDoLogin = false;
      if (!url.includes(catalogoVisual.CAMINHO)) catalogoWindow?.loadURL(catalogoVisual.urlDoCatalogo(base, false));
    }
  });
  catalogoWindow.loadURL(catalogoVisual.urlDoCatalogo(base, false));
  catalogoWindow.on('closed', () => { catalogoWindow = null; });
  return { ok: true };
}

function abrirCatalogoNoCliente() {
  if (catalogoClienteWindow) { catalogoClienteWindow.show(); return { ok: true, aberto: true }; }
  const principal = screen.getPrimaryDisplay();
  const externo = screen.getAllDisplays().find(d => d.id !== principal.id);
  if (!externo) return { ok: false, erro: 'Nenhum segundo monitor conectado a este caixa.' };
  const base = catalogoVisual.baseDoSistema(store.get('config.web_url'));
  catalogoClienteWindow = new BrowserWindow({
    x: externo.bounds.x, y: externo.bounds.y, width: externo.bounds.width, height: externo.bounds.height,
    fullscreen: true, frame: false, backgroundColor: '#ffffff',
    webPreferences: { partition: catalogoVisual.PARTICAO, contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  catalogoClienteWindow.setMenuBarVisibility(false);
  _protegerJanelaDoCatalogo(catalogoClienteWindow, base, true);
  // Sem login guardado ainda: o monitor do cliente não é lugar de digitar
  // senha. Fecha e abre a janela do caixa para entrar ali uma vez.
  catalogoClienteWindow.webContents.on('did-navigate', (_e, url) => {
    if (!catalogoVisual.ehLogin(url)) return;
    fecharCatalogoNoCliente();
    abrirCatalogo();
    dialog.showMessageBox(mainWindow, {
      type: 'info', title: 'Catálogo visual',
      message: 'Entre no sistema uma vez na janela do catálogo. Depois o monitor do cliente abre direto.',
    });
  });
  catalogoClienteWindow.loadURL(catalogoVisual.urlDoCatalogo(base, true));
  catalogoClienteWindow.on('closed', () => { catalogoClienteWindow = null; });
  return { ok: true, aberto: true };
}

function fecharCatalogoNoCliente() {
  if (catalogoClienteWindow) { catalogoClienteWindow.close(); catalogoClienteWindow = null; }
}

// Produtos com a tag de destaque (config.tela_cliente_tag_destaque, padrão
// "NOVIDADE") pro carrossel da Tela do Cliente enquanto ociosa — ver
// db.produtos.destaque(). Falha em buscar não deve derrubar a tela, só
// cai pra lista vazia (a tela mostra a logo em vez do carrossel).
function _dadosIdleTelaCliente() {
  const tag = store.get('config.tela_cliente_tag_destaque') || 'NOVIDADE';
  const intervaloSeg = store.get('config.tela_cliente_intervalo_segundos') || 8;
  let produtos = [];
  // Sem estoque só entra se a gestão permitir (Configurações → PDV → Tela do
  // cliente). Desce pelo sync em `config.tela_cliente_*`.
  const mostrarSemEstoque = store.get('config.tela_cliente_sem_estoque') === true;
  // Sem foto aparece, a não ser que a gestão desmarque (padrão de sempre).
  const mostrarSemFoto = store.get('config.tela_cliente_sem_foto') !== false;
  try { produtos = db.produtos.destaque(tag, 20, mostrarSemEstoque, mostrarSemFoto); } catch (e) { console.warn('[TELA-CLIENTE] Erro ao buscar produtos de destaque:', e.message); }
  return { produtos, intervaloSeg, tag };
}

// ─── Migrar campos de empresa do usuário logado ─────────────────
function _migrarEmpresasUsuario() {
  const usuario = store.get('auth.usuario');
  if (!usuario) return;
  const perms = usuario.permissoes || {};
  let alterado = false;

  if (!usuario.empresa_fiscal_id && perms.empresa_emissao_fiscal_id) {
    usuario.empresa_fiscal_id = perms.empresa_emissao_fiscal_id;
    alterado = true;
  }
  if (!usuario.empresa_estoque_id && perms.estoque_empresa_id) {
    usuario.empresa_estoque_id = perms.estoque_empresa_id;
    alterado = true;
  }
  if (!usuario.deposito_id && perms.estoque_deposito_id) {
    usuario.deposito_id = perms.estoque_deposito_id;
    alterado = true;
  }
  if (!usuario.unificar_estoque && perms.unificar_estoque) {
    usuario.unificar_estoque = perms.unificar_estoque;
    alterado = true;
  }

  if (alterado) {
    store.set('auth.usuario', usuario);
    console.log('[AUTH] Empresas migradas de permissoes:',
      'fiscal:', usuario.empresa_fiscal_id,
      'estoque:', usuario.empresa_estoque_id,
      'deposito:', usuario.deposito_id);
  }
}

// ─── System Tray ────────────────────────────────────────────────
function createTray() {
  const iconPath = path.join(__dirname, '../../assets/icon.png');
  const fs = require('fs');
  if (!fs.existsSync(iconPath)) return;
  tray = new Tray(iconPath);
  const menu = Menu.buildFromTemplate([
    { label: 'VargasNexus PDV', enabled: false },
    { type: 'separator' },
    { label: 'Abrir PDV', click: () => mainWindow?.show() },
    { label: 'Sincronizar agora', click: () => sync.syncNow(mainWindow) },
    { type: 'separator' },
    { label: 'Sair', click: () => app.quit() }
  ]);
  tray.setToolTip('VargasNexus PDV');
  tray.setContextMenu(menu);
  tray.on('double-click', () => mainWindow?.show());
}

// ─── App lifecycle ───────────────────────────────────────────────
// ─── Deep Link: protocolo vargas:// ──────────────────────────────
const GOT_LOCK = app.requestSingleInstanceLock();
if (!GOT_LOCK) { app.quit(); }

// Em modo dev (electron . ) precisa passar o script como argumento extra
if (process.defaultApp && process.argv.length >= 2) {
  app.setAsDefaultProtocolClient('vargas', process.execPath, [path.resolve(process.argv[1])]);
} else {
  app.setAsDefaultProtocolClient('vargas');
}

function handleDeepLink(url) {
  if (!url || !url.startsWith('vargas://shopee-auth')) return;
  try {
    const u      = new URL(url);
    const code   = u.searchParams.get('code');
    const shopId = u.searchParams.get('shop_id');
    if (code && shopId) shopee.receberCallback(code, shopId);
  } catch (e) { console.error('[DeepLink] Erro:', e.message); }
}

app.on('second-instance', (_, argv) => {
  const deepUrl = argv.find(a => a.startsWith('vargas://'));
  if (deepUrl) handleDeepLink(deepUrl);
  if (mainWindow) { if (mainWindow.isMinimized()) mainWindow.restore(); mainWindow.focus(); }
});

app.on('open-url', (_, url) => handleDeepLink(url)); // macOS

app.whenReady().then(() => {
  db.initialize();
  createWindow();
  createTray();
  // Captura deep link se o app foi aberto pelo protocolo vargas://
  const deepUrl = process.argv.find(a => a.startsWith('vargas://'));
  if (deepUrl) setTimeout(() => handleDeepLink(deepUrl), 2000);
  // Identidade do terminal: só faz algo em terminal já ativado, e falhar aqui
  // não impede venda nenhuma. Ver o cabeçalho de terminal.js.
  terminal.iniciarRenovacao();
  // Sinal de vida, separado da renovação — ver `iniciarHeartbeat`.
  terminal.iniciarHeartbeat();
  app.on('activate', () => { if (!mainWindow) createWindow(); });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

// ─── IPC Handlers ────────────────────────────────────────────────

// Config / Auth
ipcMain.handle('config:get', (_, key) => store.get(key));
ipcMain.handle('config:set', (_, key, val) => store.set(key, val));
ipcMain.handle('config:getAll', () => store.store);

// Tela do Cliente (vitrine no segundo monitor) — ver abrirTelaCliente() acima
ipcMain.handle('telaCliente:produto', (_, produto) => {
  clienteWindow?.webContents.send('cliente:produto', produto);
});
ipcMain.handle('telaCliente:idle', () => {
  clienteWindow?.webContents.send('cliente:idle', _dadosIdleTelaCliente());
});
ipcMain.handle('telaCliente:status', () => ({
  ativa: !!clienteWindow,
  disponivel: screen.getAllDisplays().length > 1,
}));
ipcMain.handle('telaCliente:ativar', () => {
  store.set('config.tela_cliente_ativa', true);
  abrirTelaCliente();
  return { ok: true, ativa: !!clienteWindow };
});
ipcMain.handle('telaCliente:desativar', () => {
  store.set('config.tela_cliente_ativa', false);
  fecharTelaCliente();
  return { ok: true };
});

// Catálogo visual (1.20) — ver abrirCatalogo() acima
ipcMain.handle('catalogo:abrir', () => abrirCatalogo());
ipcMain.handle('catalogo:noCliente', (_, ligar) => (ligar ? abrirCatalogoNoCliente() : (fecharCatalogoNoCliente(), { ok: true, aberto: false })));
ipcMain.handle('catalogo:status', () => ({
  aberto: !!catalogoWindow,
  noCliente: !!catalogoClienteWindow,
  temSegundoMonitor: screen.getAllDisplays().length > 1,
}));

// Sugestões
// A NEGOCIAÇÃO DO ORÇAMENTO É CALCULADA AQUI, NÃO NA TELA.
//
// A tela mostra o que este handler devolve e mais nada. Se ela
// recalculasse, bastaria uma das duas mudar para a tela passar a mentir
// sobre o que vai sair impresso — e o papel é o que vai para a mão do
// cliente.
ipcMain.handle('orcamento:negociar', (_, dados) => {
  const negociacao = require('./negociacaoOrcamento');
  return negociacao.calcular({
    itens: dados?.itens || [],
    descontoManualPct: dados?.descontoManualPct || 0,
    politica: store.get('saude_politica') || null,
    buscarProdutos: (ids) => db.produtos.porIds(ids),
  });
});
ipcMain.handle('produtos:similares', (_, grupo) => db.produtos.similares(grupo));
ipcMain.handle('produtos:porRemoteIds', (_, ids) => db.produtos.porRemoteIds(ids));
ipcMain.handle('compreJunto:buscar', (_, ids, limite) => api.buscarCompreJunto(ids, limite));
// ⭐ Incentivos ao vendedor (1.22): lista vigente + placar do mês.
ipcMain.handle('incentivos:buscar', () => api.buscarIncentivos());
// Devolução sem notinha (1.25): últimas vendas do produto na loja.
ipcMain.handle('historicoProduto:buscar', (_, remoteId, limite) => api.buscarHistoricoProduto(remoteId, limite));
ipcMain.handle('sugestoes:porCarrinho', (_, ids) => db.sugestoes.porCarrinho(ids));
ipcMain.handle('sugestoes:porCliente', (_, clienteId, ids) => db.sugestoes.porCliente(clienteId, ids));
ipcMain.handle('sugestoes:maisVendidos', (_, ids) => db.sugestoes.maisVendidos(ids));

// Produtos
ipcMain.handle('produtos:buscar', (_, query) => db.produtos.buscar(query));
// Etiqueta da balanca (1.27). O formato vem do store (desce no sync): o bip
// e reconhecido sem ir a rede.
ipcMain.handle('produtos:etiquetaBalanca', (_, codigo) => db.produtos.porEtiquetaBalanca(codigo, store.get('config.balanca')));
ipcMain.handle('produtos:buscarGestao', (_, query) => db.produtos.buscarGestao(query));
ipcMain.handle('produtos:getById', (_, id) => db.produtos.getById(id));
ipcMain.handle('produtos:getByEan', (_, ean) => db.produtos.getByEan(ean));
ipcMain.handle('produtos:total', () => db.produtos.total());
// Caixa simples (plano Básico): a grade de botões de produto.
ipcMain.handle('produtos:botoesCaixa', (_, fixados) => db.produtos.botoesCaixa(fixados));
ipcMain.handle('produtos:daCategoria', (_, categoria) => db.produtos.daCategoria(categoria));
ipcMain.handle('produtos:salvar', (_, produto) => db.produtos.salvar(produto));
ipcMain.handle('produtos:atualizar', (_, id, dados) => db.produtos.atualizar(id, dados));

// Clientes
ipcMain.handle('clientes:buscar', (_, query) => db.clientes.buscar(query));
ipcMain.handle('clientes:getById', (_, id) => db.clientes.getById(id));
ipcMain.handle('clientes:salvar', (_, cliente) => db.clientes.salvar(cliente));
ipcMain.handle('clientes:credito', (_, clienteId) => db.clientes.getCredito(clienteId));
ipcMain.handle('clientes:syncForcar', async () => {
  try {
    return await sync.syncForcarClientes();
  } catch(e) {
    return { erro: e.message };
  }
});
ipcMain.handle('clientes:atualizarEndereco', async (_, id, dados) => {
  // id é o id LOCAL do cliente (ver comentário em database.js). Local
  // sempre salva; o envio pro Supabase é best-effort aqui — se o cliente
  // ainda não tiver remote_id (acabou de ser cadastrado) ou estiver
  // offline, a fila de sync tenta de novo depois (mesmo padrão de
  // vendas/faltas), então não é perdido.
  try {
    db.clientes.atualizarEndereco(id, dados);
    const cliente = db.clientes.getById(id);
    if (cliente?.remote_id) {
      try {
        await api.atualizarClienteEndereco(cliente.remote_id, dados);
        db.db().prepare("UPDATE clientes SET sync_status = 'synced' WHERE id = ?").run(id);
      } catch (e) {
        console.warn('[ENTREGA] Endereço salvo localmente; envio imediato falhou, fila tenta de novo:', e.message);
      }
    }
    return { ok: true };
  } catch(e) {
    return { erro: e.message };
  }
});

// Vendedores
ipcMain.handle('vendedores:getByCodigo', (_, codigo) => db.vendedores.getByCodigo(codigo));
ipcMain.handle('vendedores:listar', () => db.vendedores.listar());

// Créditos Cliente (Contas a Receber)
ipcMain.handle('creditos:getAbertos', (_, clienteRemoteId) =>
  db.creditosCliente.getAbertosDoCliente(clienteRemoteId)
);
ipcMain.handle('creditos:resumo', (_, clienteRemoteId) =>
  db.creditosCliente.resumoPorCliente(clienteRemoteId)
);
// Créditos do cliente direto do servidor, ao escolher o cliente no balcão.
// Sem internet (ou com erro), fica o que o terminal já tinha — o resumo
// local continua respondendo.
ipcMain.handle('creditos:atualizarDoCliente', async (_, clienteRemoteId) => {
  if (!clienteRemoteId) return { ok: false };
  if (db.creditosCliente.temVendaComCreditoPendente(clienteRemoteId)) return { ok: false, motivo: 'venda_pendente' };
  try {
    const lista = await api.getCreditosDoCliente(clienteRemoteId);
    if (!Array.isArray(lista)) return { ok: false };
    db.creditosCliente.substituirDoCliente(clienteRemoteId, lista);
    return { ok: true, resumo: db.creditosCliente.resumoPorCliente(clienteRemoteId) };
  } catch (e) {
    return { ok: false, erro: e.message };
  }
});
ipcMain.handle('creditos:criar', async (_, clienteRemoteId, clienteNome, clienteTelefone, valor, observacao) => {
  const usuario = store.get('auth.usuario') || {};
  const payload = {
    empresa_id: usuario.empresa_estoque_id || usuario.empresa_id || store.get('auth.empresa_id'),
    cliente_id: clienteRemoteId,
    cliente_nome: clienteNome || null,
    cliente_telefone: clienteTelefone || null,
    valor_original: valor,
    saldo_atual: valor,
    status: 'aberto',
    origem: 'devolucao',
    operador_nome: usuario.nome || null,
    observacao: observacao || null,
  };
  try {
    const res = await api.criarCreditoCliente(payload);
    if (res?.id) db.creditosCliente.upsertBatch([{ ...payload, id: res.id }]);
    return res;
  } catch (err) {
    console.error('[CREDITO] Erro ao criar crédito de devolução:', err.message);
    // Salva local mesmo se Supabase falhar
    db.creditosCliente.upsertBatch([{ ...payload, id: require('uuid').v4() }]);
  }
});

// Vendas
ipcMain.handle('vendas:registrar', (_, venda) => {
  const terminalId = store.get('config.terminal_id') || '';
  const match = terminalId.match(/(\d+)$/);
  const terminalNum = match ? parseInt(match[1], 10) : 0;
  venda._numero_base = terminalNum * 100000; // PDV-001 → 100000, PDV-002 → 200000
  const result = db.vendas.registrar(venda);
  // Enviar só a fila — sem re-baixar catálogo inteiro
  setImmediate(() => sync.syncFila(mainWindow));
  return result;
});
ipcMain.handle('vendas:listar', (_, filtros) => db.vendas.listar(filtros));
ipcMain.handle('vendas:getById', (_, id) => db.vendas.getById(id));
ipcMain.handle('vendas:cancelar', (_, id, motivo) => db.vendas.cancelar(id, motivo));
// Retry manual de venda travada em "Pendente" (ex: falha silenciosa na fila
// depois de esgotar as tentativas automáticas) — ao contrário da fila, essa
// chamada propaga o erro de verdade pro operador ver o motivo.
ipcMain.handle('vendas:retentarSync', async (_, id) => {
  try {
    return await sync.retentarVendaManual(id);
  } catch (err) {
    return { ok: false, erro: err.message };
  }
});
ipcMain.handle('vendas:editar', async (_, id, novosItens, novosDados) => {
  const vendaAtualizada = db.vendas.editar(id, novosItens, novosDados);
  // Re-sincronizar com Base44 se tiver remote_id
  if (vendaAtualizada?.remote_id) {
    try {
      await api.editarVenda(vendaAtualizada.remote_id, vendaAtualizada.itens, novosDados, novosDados.forma_pagamento);
    } catch (err) {
      console.warn('[VENDA] Erro ao sincronizar edição:', err.message);
    }
  }
  setImmediate(() => sync.syncFila(mainWindow));
  return vendaAtualizada;
});
ipcMain.handle('vendas:totaisHoje', () => db.vendas.totaisHoje());
ipcMain.handle('vendas:listarCloud', (_, data) => api.listarVendasCloud(data));

// Orçamentos
ipcMain.handle('orcamentos:registrar', async (_, orc) => {
  const result = db.orcamentos.registrar(orc);
  // Tenta enviar já — se falhar (offline, etc.), a fila de sync (sync_queue,
  // enfileirada por db.orcamentos.registrar) garante o reenvio automático
  // quando a conexão voltar.
  setImmediate(async () => {
    try {
      await orcamentoCmd.executar(result.id, 'salvar');
    } catch (err) {
      console.warn('[ORC] Sync imediato falhou, será reenviado pela fila:', err.message);
    }
  });
  return result;
});
ipcMain.handle('orcamentos:listar', (_, filtros) => db.orcamentos.listar(filtros));
ipcMain.handle('orcamentos:listarCloud', async (_, filtros) => {
  try { return await api.listarOrcamentosCloud(filtros); } catch(e) { return []; }
});
ipcMain.handle('orcamentos:getByIdCloud', async (_, remoteId) => {
  try { return await api.getOrcamentoCloud(remoteId); } catch(e) { return null; }
});

// FASE 0.6C.5 — SNAPSHOT DE DOCUMENTO ALHEIO.
//
// Devolve o TIPO do desfecho, nunca `null`. Foi por devolver `null` que a tela
// dizia "Orçamento não encontrado" quando o problema era falta de rede — uma
// mentira sobre um documento que existe.
//
// Nada disto grava no SQLite: o documento alheio continua alheio.
ipcMain.handle('orcamentos:lerAlheio', async (_, orcamentoId) => {
  const r = await api.lerOrcamentoAutenticado(orcamentoId);

  if (r.tipo === 'ok') return { tipo: 'ok', dados: r.dados, origem: 'autenticada' };
  if (r.tipo === 'offline' || r.tipo === 'nao_encontrado') return r;

  if (r.tipo === 'legado') {
    // Sem ativação ou sem a rota liberada. Desde a 1.26 não há leitura pelo
    // caminho antigo: a tela diz que não deu, em vez de ler pela chave anônima.
    return { tipo: 'erro', erro: 'Este terminal não tem acesso aos orçamentos do servidor' };
  }
  return { tipo: 'erro', erro: r.erro || 'Falha ao carregar o orçamento' };
});

// FASE 0.6C.5 — AGIR SOBRE DOCUMENTO ALHEIO.
//
// A operacao entra na fila ANTES da primeira tentativa (a chave nasce em
// disco) e e executada em seguida. Se a rede cair no meio, o retry usa a mesma
// chave e o servidor reconhece o replay — um efeito so.
//
// `revisao_base` vem do snapshot que a tela leu. Se alguem editou no intervalo,
// o servidor responde conflito e NADA e sobrescrito.
ipcMain.handle('orcamentos:acaoAlheia', async (_, op) => {
  const fila = db.orcamentos.enfileirarOperacaoAlheia(op);
  const { criarComandoOrcamento } = require('./orcamentoComando');
  const cmd = criarComandoOrcamento({ db, api, terminal });
  const r = await cmd.executarAlheio({ ...op, op_chave: fila.op_chave });

  // Sucesso, conflito e indisponivel encerram o item: repetir nao muda nada.
  // 'erro' e transitorio e fica na fila, com a MESMA chave.
  if (r.tipo !== 'erro') db.sync.marcarProcessado(fila.id);
  return { ...r, op_chave: fila.op_chave };
});
ipcMain.handle('orcamentos:getById', (_, id) => db.orcamentos.getById(id));
ipcMain.handle('orcamentos:cancelar', async (_, id) => {
  db.orcamentos.cancelar(id);
  // Cancelamento tem CHAVE PROPRIA (`:cancelar`), separada da de salvar: sao
  // intencoes diferentes, e um replay de uma nao pode ser confundido com a
  // outra. Cancelar duas vezes pela mesma chave e um efeito so.
  try {
    await orcamentoCmd.executar(id, 'cancelar');
  } catch (e) { console.warn('[ORC] Erro ao cancelar na nuvem:', e.message); }
  return { ok: true };
});
// FASE 0.6C.6A — ESTE CAMINHO FOI DESATIVADO, e de proposito nao foi apagado.
//
// Ele era o quinto caminho de escrita de orcamento: fora do orcamentoComando,
// pelo `anon`, sem registrarFallback, e com o erro engolido em DUAS camadas.
// A venda entrava e o orcamento podia continuar aberto, em silencio.
//
// A conversao agora acontece dentro da transacao de `vendas.registrar` e sobe
// pela rota autenticada `orcamentos.converter`, que arbitra no servidor.
//
// Fica aqui recusando em vez de sumir: se algum caminho ainda chamar isto, e
// melhor que apareca um erro do que voltar a gravar pelo `anon` calado.
ipcMain.handle('orcamentos:marcarConvertido', async () => {
  const msg = 'orcamentos:marcarConvertido foi removido na 0.6C.6A — a conversao '
    + 'acontece na transacao da venda e sobe por orcamentos.converter.';
  console.warn('[CONV]', msg);
  return { ok: false, erro: msg, motivo: 'caminho_desativado' };
});
ipcMain.handle('orcamentos:atualizar', async (_, id, dados) => {
  db.orcamentos.atualizar(id, dados);
  try {
    await orcamentoCmd.executar(id, 'salvar');
  } catch (e) { console.warn('[ORC] Erro ao atualizar cloud:', e.message); }
  return { ok: true };
});

// WhatsApp via Edge Function enviar-whatsapp-pdv (Z-API server-side —
// ver comentário em api.js/chamarPdvProxy sobre por que não dá pra chamar
// o Z-API ou a rota do painel direto do terminal)
ipcMain.handle('whatsapp:enviar', async (_, tipo, id, telefone, dadosExtras) => {
  const params = { tipo, telefone: telefone || null };
  const fmtBRL = v => 'R$ ' + Number(v || 0).toFixed(2).replace('.', ',');
  const empresaNome = store.get('auth.usuario.empresa_nome') || 'Vargas';

  if (tipo === 'catalogo') {
    const { produtos, opcoes } = dadosExtras || {};
    if (!produtos || !produtos.length) throw new Error('Nenhum produto para enviar');

    const comFoto = [];
    const semFotoLinhas = [];
    for (const p of produtos) {
      const partes = [];
      if (opcoes?.nome  !== false) partes.push(`*${p.nome}*`);
      if (opcoes?.preco !== false) partes.push(fmtBRL(p.preco_venda || 0));
      if (opcoes?.desc  && p.descricao) partes.push(p.descricao);
      const legenda = partes.join('\n');
      const fotoUrl = opcoes?.foto !== false ? (p.foto_url || '') : '';
      if (fotoUrl) comFoto.push({ url: fotoUrl, caption: legenda });
      else semFotoLinhas.push(legenda);
    }
    // Texto só para produtos sem foto (ou intro, se todos têm foto — as
    // fotos já levam nome/preço na legenda de cada uma)
    if (semFotoLinhas.length) {
      params.mensagem = `🏪 *${empresaNome}*\n\n` + semFotoLinhas.join('\n─────────────\n\n');
    } else if (!comFoto.length) {
      params.mensagem = `🏪 *${empresaNome}*`;
    }
    if (comFoto.length) params.fotos = comFoto;
    console.log('[WA] catalogo fotos:', comFoto.length, '| semFoto:', semFotoLinhas.length);

  } else if (tipo === 'orcamento') {
    const orc = db.orcamentos.getById(id);
    if (!orc) throw new Error('Orçamento não encontrado');
    const itensOrc = Array.isArray(orc.itens) ? orc.itens : [];
    const linhasItens = itensOrc.map(i => {
      const unitario = i.preco_unitario || i.preco || i.preco_venda || i.valor_unitario
                       || (i.total && i.quantidade ? i.total / Math.max(i.quantidade, 1) : 0);
      const subtotal = i.subtotal || i.total || (unitario * Math.max(i.quantidade || 1, 1));
      return `• ${i.produto_nome}\n  ${i.quantidade}x ${fmtBRL(unitario)} = ${fmtBRL(subtotal)}`;
    }).join('\n');
    const totalOrc = orc.total || orc.valor_total || itensOrc.reduce((s, i) => s + (i.subtotal || i.total || 0), 0);
    const validadeTexto = orc.validade ? `\n📅 Válido até: ${orc.validade}` : '';
    const obsTexto = orc.observacao ? `\n📝 ${orc.observacao}` : '';
    params.mensagem = `🏪 *${empresaNome}*\n📋 *Orçamento #${orc.numero}*\n\n${linhasItens}\n\n💰 *Total: ${fmtBRL(totalOrc)}*${validadeTexto}${obsTexto}`;
    params.cliente_id = orc.cliente_id || null;
    params.cliente_nome = orc.cliente_nome || null;
    params.referencia_tipo = 'orcamento';
    params.referencia_id = orc.id;

  } else if (tipo === 'mensagem_direta') {
    const mensagem = dadosExtras?.mensagem_texto;
    if (!mensagem) throw new Error('mensagem_texto obrigatório para mensagem_direta');
    params.tipo = 'manual';
    params.mensagem = mensagem;

  } else {
    // Cupom de venda — dadosExtras tem prioridade (vendas de outros
    // terminais não existem no banco local)
    const venda = dadosExtras || db.vendas.getById(id);
    if (!venda) throw new Error('Venda não encontrada');
    try {
      const itens = typeof venda.itens === 'string' ? JSON.parse(venda.itens) : (venda.itens || []);
      const html = printServer.gerarHtmlCupom({
        numero: venda.numero, empresa_nome: empresaNome,
        vendedor_nome: venda.vendedor_nome, cliente_nome: venda.cliente_nome,
        itens, subtotal: venda.subtotal || venda.total,
        desconto: venda.desconto || 0, total: venda.total,
        forma_pagamento: venda.forma_pagamento, valor_pago: venda.valor_recebido || venda.total,
        troco: venda.troco || 0, created_at: venda.created_at, observacao: venda.observacao || '',
      });
      const htmlForPdf = html.replace('</head>', `<style>
        @page { size: A4; margin: 15mm 20mm; }
        body { width: 100% !important; max-width: 100% !important; font-size: 13pt !important; }
        .sm { font-size: 11pt !important; }
        .lg { font-size: 18pt !important; }
        .total-row td { font-size: 16pt !important; }
        .sep { margin: 10px 0 !important; }
        td { padding: 3px 0 !important; }
      </style></head>`);
      const tmpWin = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: false, contextIsolation: true } });
      await new Promise((resolve, reject) => {
        tmpWin.webContents.once('did-finish-load', resolve);
        tmpWin.webContents.once('did-fail-load', (_, code, desc) => reject(new Error(`load failed: ${desc}`)));
        tmpWin.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(htmlForPdf));
      });
      const pdfBuf = await tmpWin.webContents.printToPDF({ printBackground: true, pageSize: 'A4' });
      tmpWin.close();
      params.pdf_base64 = pdfBuf.toString('base64');
      params.pdf_filename = `cupom-${venda.numero}.pdf`;
      params.pdf_caption = `🧾 Aqui está o comprovante da sua compra #${venda.numero}!`;
      console.log('[WA] PDF gerado:', params.pdf_filename, 'bytes:', pdfBuf.length);
    } catch (e) {
      console.error('[WA] PDF gen error:', e.message);
      throw new Error('Falha ao gerar PDF do comprovante: ' + e.message);
    }
    params.cliente_id = venda.cliente_id || null;
    params.cliente_nome = venda.cliente_nome || null;
    params.referencia_tipo = 'venda';
    params.referencia_id = venda.id;

    // Após envio do cupom, verificar se tem NF-Ce e enviar após 10s
    if (venda.nfce_emitida && venda.nfce_url_pdf && params.telefone) {
      setTimeout(async () => {
        try {
          const fetch = require('node-fetch');
          const resp = await fetch(venda.nfce_url_pdf);
          if (!resp.ok) throw new Error(`NF-Ce fetch falhou: ${resp.status}`);
          const pdfBuffer = Buffer.from(await resp.arrayBuffer());
          await api.chamarPdvProxy('enviarWhatsApp', {
            tipo: 'venda',
            telefone: params.telefone,
            pdf_base64: pdfBuffer.toString('base64'),
            pdf_filename: `NFCe-${venda.nfce_numero || venda.numero}.pdf`,
            pdf_caption: '📄 Nota Fiscal do Consumidor (NFC-e)',
            cliente_id: venda.cliente_id || null,
            cliente_nome: venda.cliente_nome || null,
            referencia_tipo: 'venda', referencia_id: venda.id,
          });
          console.log('[WA] NF-Ce PDF enviado para:', params.telefone);
        } catch (e) { console.error('[WA] NF-Ce send error:', e.message); }
      }, 10000);
    }
  }
  return api.chamarPdvProxy('enviarWhatsApp', params);
});

// Atualizar cliente em venda/orçamento
ipcMain.handle('vendas:atualizarCliente', (_, id, clienteId, nome, telefone) => {
  db.vendas.atualizarCliente(id, clienteId, nome, telefone);
  return { ok: true };
});
ipcMain.handle('orcamentos:atualizarCliente', (_, id, clienteId, nome, telefone) => {
  db.orcamentos.atualizarCliente(id, clienteId, nome, telefone);
  return { ok: true };
});

// Estoque
ipcMain.handle('estoque:get', (_, produtoId) => db.estoque.get(produtoId));
ipcMain.handle('estoque:movimentar', (_, mov) => db.estoque.movimentar(mov));
ipcMain.handle('estoque:alertas', () => db.estoque.alertas());

// Faltas
ipcMain.handle('faltas:registrar', (_, falta) => db.faltas.registrar(falta));
ipcMain.handle('faltas:listar', (_, filtros) => db.faltas.listar(filtros));
ipcMain.handle('faltas:atualizarStatus', (_, id, status) => db.faltas.atualizarStatus(id, status));
ipcMain.handle('faltas:contarPendentes', () => db.faltas.contarPendentes());

// Caixa — a gaveta, pelo terminal.
//
// SÓ ONLINE e sem fila: `caixaRemoto` fala com o servidor e devolve a recusa
// traduzida. Nada aqui encosta no caminho da venda, que continua offline.
const caixaRemoto = require('./caixaRemoto');
ipcMain.handle('caixa:estado', () => caixaRemoto.estado());
ipcMain.handle('caixa:saida', (_, p) => caixaRemoto.registrarSaida(p));
ipcMain.handle('caixa:abrir', (_, p) => caixaRemoto.abrir(p));
ipcMain.handle('caixa:fechar', (_, p) => caixaRemoto.fechar(p));
ipcMain.handle('caixa:arredondar', (_, p) => caixaRemoto.arredondar(p));
ipcMain.handle('caixa:corrigirPagamento', (_, p) => caixaRemoto.corrigirPagamento(p));

// IA
ipcMain.handle('ia:fiscal', async (_, nome, categoria, unidade) => ia.sugerirFiscal(nome, categoria, unidade));
ipcMain.handle('ia:descricao', async (_, nome, categoria, marca, unidade) => ia.gerarDescricao(nome, categoria, marca, unidade));
ipcMain.handle('ia:lote', async (_, produtos) => ia.enriquecerLote(produtos));
ipcMain.handle('ia:status', () => ({ configurado: !!ia.getApiKey() }));
ipcMain.handle('ia:buscarImagem', async (_, nome, ean) => ia.buscarImagemProduto(nome, ean));

ipcMain.handle('vendas:repararClientes', async (event) => {
  return api.repararClienteNasVendas(db, (n, total, numero, nome) => {
    event.sender.send('vendas:reparo-progresso', { n, total, numero, nome });
  });
});

// ─── Marketplace (multi-conta, multi-canal) ────────────────────────
ipcMain.handle('mkt:listarContas', (_, canal) => {
  const shopeeContas = shopee.listarContas(canal === 'tiktok' ? null : canal) || [];
  const tiktokContas = tiktok.listarContas() || [];
  const todas = [...shopeeContas, ...tiktokContas];
  return canal ? todas.filter(c => c.canal === canal) : todas;
});
ipcMain.handle('mkt:getConta',     (_, id) => shopee.getConta(id) || tiktok.getConta(id));
ipcMain.handle('mkt:salvarConta',  (_, dados) => {
  if (!dados.id) dados.id = require('crypto').randomUUID();
  return dados.canal === 'tiktok' ? tiktok.salvarConta(dados) : shopee.salvarConta(dados);
});
ipcMain.handle('mkt:removerConta', (_, id) => { shopee.removerConta(id); return { ok: true }; });
ipcMain.handle('mkt:conectar',     async (_, id) => {
  try { return { ok: true, ...( await _mkt(id).conectar(id) ) }; }
  catch(e) { return { ok: false, erro: e.message }; }
});
ipcMain.handle('mkt:desconectar',  async (_, id) => { try { await shopee.desconectar(id); } catch {} return { ok: true }; });
ipcMain.handle('mkt:shopInfo',     async (_, id) => { try { return await _mkt(id).getShopInfo(id); } catch(e) { return { erro: e.message }; } });
ipcMain.handle('mkt:anuncios',     async (_, id, page) => { try { return await shopee.getAnuncios(id, page); } catch(e) { return { erro: e.message }; } });
ipcMain.handle('mkt:pedidos',      async (_, id, status) => { try { return await shopee.getPedidos(id, status); } catch(e) { return { erro: e.message }; } });
ipcMain.handle('mkt:trocarCodigo', async (_, id, code, shopId) => {
  const conta = shopee.getConta(id) || tiktok.getConta(id);
  if (conta?.canal === 'tiktok') return tiktok.trocarCodigo(id, code);
  return shopee.trocarCodigo(id, code, shopId);
});
ipcMain.handle('mkt:anuncios:listar',   (_, contaId, busca, status, pagina) => db.mktAnuncios.listar(contaId, busca, status, pagina));
ipcMain.handle('mkt:anuncios:total',    (_, contaId)               => db.mktAnuncios.total(contaId));
ipcMain.handle('mkt:anuncios:importar', async (_, contaId) => {
  try {
    const resultado = await _mkt(contaId).importarTodosAnuncios(contaId, (n, t) => {
      mainWindow?.webContents.send('mkt:anuncios:progresso', { n, t });
    });
    return { ok: true, ...resultado };
  } catch(e) { return { ok: false, erro: e.message }; }
});
ipcMain.handle('mkt:anuncios:sincronizarUm', async (_, contaId, itemId) => {
  try {
    const item = await shopee.getItemDetalhe(contaId, itemId);
    if (item) db.mktAnuncios.salvarUm(contaId, 'shopee', item);
    return { ok: true, item };
  } catch(e) { return { ok: false, erro: e.message }; }
});
ipcMain.handle('mkt:anuncios:verificarNovos', async (_, contaId) => {
  try { return { ok: true, ...(await shopee.verificarNovosAnuncios(contaId)) }; }
  catch(e) { return { ok: false, erro: e.message }; }
});

ipcMain.handle('mkt:anuncios:mapear', async (_, contaId, itemId, produto) => {
  try {
    // Salva mapeamento local
    db.mktAnuncios.mapear(contaId, itemId, produto.id, produto.nome, produto.sku);

    // Busca base44_id do anúncio e atualiza no Base44
    const anuncio = db.mktAnuncios.getByItemId(contaId, itemId);
    const store = require('electron-store');
    const s = new store();
    const usuario = s.get('auth.usuario') || {};
    if (anuncio?.base44_id) {
      await api.mapearAnuncioBase44(anuncio.base44_id, produto.id, produto.nome, produto.sku, usuario.nome || 'PDV');
    } else {
      // Tenta buscar o Anuncio no Base44 pelo item_id e atualiza
      try {
        const remotos = await api.listarAnunciosRemoto(contaId);
        const remoto = remotos.find(r => r.marketplace_anuncio_id === String(itemId));
        if (remoto?._id) {
          db.mktAnuncios.salvarBase44Id(contaId, itemId, remoto._id);
          await api.mapearAnuncioBase44(remoto._id, produto.id, produto.nome, produto.sku, usuario.nome || 'PDV');
        }
      } catch {}
    }
    return { ok: true };
  } catch(e) { return { ok: false, erro: e.message }; }
});

ipcMain.handle('mkt:anuncios:enviarBase44', async (_, contaId) => {
  try {
    const conta = shopee.getConta(contaId);
    if (!conta) return { ok: false, erro: 'Conta não encontrada' };

    // listar sem filtro retorna todos (sem paginação quando não tem status/busca)
    const { rows: anuncios } = db.mktAnuncios.listar(contaId, '', '', 0, 99999);
    if (!anuncios.length) return { ok: false, erro: 'Nenhum anúncio no banco. Importe primeiro.' };

    // Usa empresa_id e marketplace_config_id da conta ou do usuário logado
    const store = require('electron-store');
    const s = new store();
    const usuario = s.get('auth.usuario') || {};
    const contaInfo = {
      ...conta,
      empresa_id: conta.empresa_id || usuario.empresa_id || null,
      empresa_nome: conta.empresa_nome || usuario.empresa_nome || null,
      marketplace_config_id: conta.marketplace_config_id || contaId,
    };

    const res = await api.sincronizarAnunciosBase44(contaInfo, anuncios, (n, t) => {
      if (mainWindow) mainWindow.webContents.send('mkt:anuncios:base44progresso', { n, t });
    });
    return { ok: true, ...res };
  } catch(e) { return { ok: false, erro: e.message }; }
});

// ─── Pedidos Marketplace ──────────────────────────────────────────────
ipcMain.handle('mkt:pedidos:listar', (_, contaId, filtros, pagina) =>
  db.mktPedidos.listar(contaId, filtros || {}, pagina || 0));

ipcMain.handle('mkt:pedidos:importar', async (_, contaId, diasAtras) => {
  try {
    const res = await _mkt(contaId).importarPedidos(contaId, diasAtras || 30);
    await _enviarPedidosPendentesBase44(contaId);
    return { ok: true, ...res };
  } catch(e) { return { ok: false, erro: e.message }; }
});

ipcMain.handle('mkt:pedidos:buscarNovos', async (_, contaId) => {
  try {
    const res = await _mkt(contaId).buscarPedidosNovos(contaId);
    if (res.novos > 0) await _enviarPedidosPendentesBase44(contaId);
    return { ok: true, ...res };
  } catch(e) { return { ok: false, erro: e.message }; }
});

ipcMain.handle('mkt:pedidos:enviarBase44', async (_, contaId) => {
  try {
    const n = await _enviarPedidosPendentesBase44(contaId);
    return { ok: true, enviados: n };
  } catch(e) { return { ok: false, erro: e.message }; }
});

// Atualiza um item do pedido (mapeamento manual no modal) e re-envia ao Base44
ipcMain.handle('mkt:pedidos:atualizarItem', async (_, contaId, pedidoId, itemIdx, produto) => {
  try {
    const pedido = db.mktPedidos.getById(contaId, pedidoId);
    if (!pedido) return { ok: false, erro: 'Pedido não encontrado' };

    const itens = JSON.parse(pedido.itens_json || '[]');
    if (itemIdx < 0 || itemIdx >= itens.length) return { ok: false, erro: 'Item inválido' };

    itens[itemIdx] = {
      ...itens[itemIdx],
      produto_id:    produto.id,
      produto_nome:  produto.nome,
      produto_sku:   produto.sku || '',
      nao_mapeado:   false,
    };

    // Se o anúncio tem item_id, salva mapeamento permanente no cadastro de anúncios
    const itemId = itens[itemIdx].marketplace_anuncio_id;
    if (itemId) {
      db.mktAnuncios.mapear(contaId, itemId, produto.id, produto.nome, produto.sku || '');
    }

    // Verifica se ainda tem itens não mapeados
    const aindaTemBloqueio = itens.some(i => i.nao_mapeado);
    const novoStatus = aindaTemBloqueio ? pedido.status_shopee : pedido.status_shopee;

    // Atualiza itens_json no banco
    db.mktPedidos.atualizarItens(contaId, pedidoId, JSON.stringify(itens), aindaTemBloqueio ? 'pendente' : 'pendente');

    // Re-envia ao Base44
    const Store = require('electron-store');
    const s = new Store();
    const usuario = s.get('auth.usuario') || {};
    const conta = shopee.getConta(contaId);
    const contaInfo = { ...conta, empresa_id: conta?.empresa_id || usuario.empresa_id, empresa_nome: conta?.empresa_nome || usuario.empresa_nome };
    const pedidoAtual = db.mktPedidos.getById(contaId, pedidoId);
    const res = await api.enviarPedidoBase44(pedidoAtual, contaInfo);
    db.mktPedidos.marcarEnviadoBase44(pedidoAtual.id, res._id || res.id || '');

    return { ok: true, aindaTemBloqueio };
  } catch(e) { return { ok: false, erro: e.message }; }
});

async function _enviarPedidosPendentesBase44(contaId) {
  const conta = shopee.getConta(contaId);
  if (!conta) return 0;
  const Store = require('electron-store');
  const s = new Store();
  const usuario = s.get('auth.usuario') || {};
  const contaInfo = {
    ...conta,
    empresa_id: conta.empresa_id || usuario.empresa_id || null,
    empresa_nome: conta.empresa_nome || usuario.empresa_nome || null,
    marketplace_config_id: conta.marketplace_config_id || contaId,
  };
  const pendentes = db.mktPedidos.getPendentesBase44(contaId);
  let enviados = 0;
  for (const p of pendentes) {
    try {
      const res = await api.enviarPedidoBase44(p, contaInfo);
      db.mktPedidos.marcarEnviadoBase44(p.id, res._id || res.id || '');
      enviados++;
    } catch(e) {
      db.mktPedidos.marcarErroBase44(p.id, e.message);
      console.warn('[Pedidos] Erro ao enviar para Base44:', p.pedido_id, e.message);
    }
  }
  if (enviados > 0 && mainWindow) {
    mainWindow.webContents.send('mkt:pedidos:novos', { contaId, enviados });
  }
  return enviados;
}

// Polling automático a cada 5 minutos para todas as contas conectadas
function _iniciarPollingPedidos() {
  const INTERVALO = 5 * 60 * 1000;
  const _poll = async () => {
    const contas = [
      ...shopee.listarContas().filter(c => c.conectado && c.access_token),
      ...tiktok.listarContas().filter(c => c.conectado && c.access_token),
    ];
    for (const c of contas) {
      try {
        const res = await _mkt(c.id).buscarPedidosNovos(c.id);
        if (res.novos > 0) {
          console.log(`[Pedidos] ${res.novos} novo(s) pedido(s) para conta ${c.nome}`);
          await _enviarPedidosPendentesBase44(c.id);
        }
      } catch(e) { console.warn('[Pedidos] Polling erro:', c.nome, e.message); }
    }
  };
  setTimeout(() => { _poll(); setInterval(_poll, INTERVALO); }, 10000); // começa 10s após o app abrir
}

// Sync
ipcMain.handle('sync:status', () => sync.getStatus());
ipcMain.handle('sync:now', async () => {
  const result = await sync.syncNow(mainWindow);
  return result;
});
ipcMain.handle('sync:fullProdutos', async () => {
  await sync.syncUpProdutos();
  return await sync.syncForcarProdutos();
});
ipcMain.handle('sync:pendentes', () => db.sync.getPendentes());

// Auth
ipcMain.handle('auth:login', async (_, login, senha) => {
  return await api.autenticarPDV(login, senha);
});
ipcMain.handle('auth:logout', () => {
  store.delete('auth.token');
  store.delete('auth.usuario');
});

// Impressão
// PARA ONDE VAI A IMPRESSÃO.
//
// Até aqui cada documento decidia sozinho, e decidia diferente:
//
//   cupom de venda   IP preenchido -> servidor
//   entrega          IP preenchido -> servidor, com queda para local
//   ORÇAMENTO        sempre local  <- o defeito relatado pelo balcão
//
// O CAIXA recebia o cupom de venda e não recebia o orçamento, e não
// havia onde olhar para entender por quê: a escolha estava espalhada em
// três lugares, um deles no renderer.
//
// Agora é uma pergunta só, respondida aqui.
//
// QUEM É O SERVIDOR IMPRIME EM CASA. Mandar o job para si mesmo pela
// internet seria dar a volta ao mundo para chegar na impressora ao lado
// — e falharia junto com o túnel, que é justamente o que mais cai.
//
// Sem escolha salva, deduz do que já estava configurado: terminal com IP
// de CAIXA preenchido já mandava para lá. Assim ninguém acorda com a
// impressão em outro lugar depois de atualizar.
// Ver src/main/envioImpressao.js: a regra da segunda tentativa mora la, com
// as dependencias entrando por parametro, para poder ser testada sem
// Electron, sem rede e sem um CAIXA do outro lado.
function enviarParaServidorComRefresco(dados) {
  return envioImpressao.enviarComRefresco(dados, {
    enviar: (d) => printServer.enviarParaServidor(d),
    lerUrlAtual: () => store.get('config.print_server_ip'),
    buscarUrlNova: () => api.buscarUrlImpressao(),
    salvarUrl: (url) => store.set('config.print_server_ip', url),
    log: (url) => console.log('[IMPRESSAO] O CAIXA mudou de endereço; tentando de novo em', url),
  });
}
function destinoImpressao() {
  if (store.get('config.print_server_ativo') === true) return 'local';
  const escolhido = store.get('config.destino_impressao');
  if (escolhido === 'local' || escolhido === 'servidor') return escolhido;
  return String(store.get('config.print_server_ip') || '').trim() ? 'servidor' : 'local';
}

ipcMain.handle('print:destino', () => destinoImpressao());

ipcMain.handle('print:local', async (_, dados) => {
  return printServer.adicionarNaFila(dados);
});
ipcMain.handle('print:orcamento', async (_, orc) => {
  const html = printServer.gerarHtmlOrcamento({
    ...orc,
    empresa_nome: store.get('auth.usuario.empresa_nome') || '',
    vendedor_nome: orc.vendedor_nome || store.get('auth.usuario.nome') || '',
  });

  // O defeito relatado: o orçamento nunca chegava ao CAIXA. Agora segue a
  // mesma regra dos outros documentos.
  //
  // Cair para local quando o envio falha é de propósito: o cliente está na
  // frente esperando o papel, e um orçamento impresso na máquina errada é
  // melhor que orçamento nenhum.
  if (destinoImpressao() === 'servidor') {
    try { return await enviarParaServidorComRefresco({ ...orc, _html: html }); }
    catch (e) { console.warn('[ORCAMENTO] Servidor de impressão falhou, imprimindo local:', e.message); }
  }

  return new Promise((resolve, reject) => {
    const win = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: false } });
    win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
    win.webContents.once('did-finish-load', () => {
      win.webContents.print({ silent: false, printBackground: true }, (success, reason) => {
        win.destroy();
        if (success) resolve({ ok: true });
        else resolve({ ok: false, reason });
      });
    });
    win.webContents.once('did-fail-load', (_, code, desc) => {
      win.destroy();
      reject(new Error(desc));
    });
  });
});
ipcMain.handle('print:entrega', async (_, dados) => {
  const html = printServer.gerarHtmlCupomEntrega(dados);
  if (destinoImpressao() === 'servidor') {
    try { return await enviarParaServidorComRefresco({ ...dados, _html: html }); }
    catch { /* cai no local */ }
  }
  return printServer.imprimirLocal({ ...dados, _html: html });
});
ipcMain.handle('print:comprovante-carteira', async (_, dados) => {
  const html = printServer.gerarHtmlComprovanteCarteira({
    ...dados,
    empresa_nome: store.get('auth.usuario.empresa_nome') || dados.empresa_nome || '',
  });
  if (destinoImpressao() === 'servidor') {
    try { return await enviarParaServidorComRefresco({ ...dados, _html: html }); }
    catch { /* cai no local */ }
  }
  return printServer.imprimirLocal({ ...dados, _html: html });
});
ipcMain.handle('print:servidor', async (_, dados) => {
  try {
    return await enviarParaServidorComRefresco(dados);
  } catch (err) {
    return { erro: err.message };
  }
});
ipcMain.handle('print:server:start', (_, porta) => {
  const p = porta || store.get('config.print_server_porta') || 3001;
  return printServer.start(p);
});
ipcMain.handle('print:server:stop', () => {
  printServer.stop();
  return { ok: true };
});
ipcMain.handle('print:server:status', () => ({
  rodando: printServer.isRunning(),
  porta: store.get('config.print_server_porta') || 3001,
}));
// A TELA NAO REIMPLEMENTA A REGRA.
//
// A ordem local > empresa > padrao vive em print-server.js, junto de quem
// monta o papel. Se a tela calculasse por conta propria, bastaria uma das
// duas mudar para ela passar a mentir sobre o que vai sair impresso.
ipcMain.handle('print:mensagem-cupom', () => printServer.mensagemDoCupom());
ipcMain.handle('print:listar', async () => {
  return printServer.listarImpressoras(mainWindow);
});
ipcMain.handle('print:ping', async (_, url) => {
  try {
    const pingUrl = url.startsWith('http://') || url.startsWith('https://')
      ? url.replace(/\/$/, '') + '/ping'
      : `http://${url}/ping`;
    const res = await require('node-fetch')(pingUrl, { timeout: 5000 });
    return { ok: res.ok, status: res.status };
  } catch (err) {
    return { ok: false, erro: err.message };
  }
});

// Carteira de Clientes
ipcMain.handle('carteira:sincronizar', async () => sync.syncForcarCarteira());
ipcMain.handle('carteira:diagnostico', () => {
  const total = db.db().prepare("SELECT COUNT(*) as n, SUM(valor) as s FROM contas_receber WHERE status='pendente'").get();
  const porCliente = db.db().prepare("SELECT cliente_id, cliente_nome, COUNT(*) as n, SUM(valor) as s FROM contas_receber WHERE status='pendente' GROUP BY cliente_id ORDER BY s DESC LIMIT 20").all();
  const clientes = db.db().prepare('SELECT remote_id, nome FROM clientes WHERE remote_id IS NOT NULL').all();
  return { total, porCliente, clientes };
});
ipcMain.handle('carteira:resumo', () => db.creditosCliente.resumoGeral());
ipcMain.handle('carteira:listar', (_, query) => db.creditosCliente.listarCarteira(query || ''));
ipcMain.handle('carteira:ultimoPgto', (_, remoteId) => db.creditosCliente.ultimoPagamento(remoteId));
ipcMain.handle('carteira:contasAbertas', (_, clienteRemoteId) => db.contasReceber.getContasAbertas(clienteRemoteId));
// Receber pagamento de carteira (uma conta ou várias): ver api.receberCarteira.
//
// SEM INTERNET NÃO FINGE QUE DEU CERTO. Antes o caixa marcava as contas como
// pagas só aqui e respondia "ok", e a baixa nunca chegava ao sistema. Agora a
// resposta diz que nada foi registrado e devolve o `loteId`: a nova tentativa
// usa o mesmo, e o banco não grava duas vezes se a primeira tiver entrado.
ipcMain.handle('carteira:receber', async (_, pedido) => {
  const loteId = (pedido && pedido.loteId) || require('uuid').v4();
  try {
    const r = await api.receberCarteira({ ...pedido, loteId });
    if (r.ok) {
      for (const i of r.itens) {
        if (i.quitou) db.contasReceber.marcarPago(i.contaId, pedido.forma, pedido.observacao);
        else if (i.restanteConta != null) {
          db.contasReceber.atualizarValor(i.contaId, i.restanteConta,
            `Pgto parcial R$ ${i.valor.toFixed(2)} (${pedido.forma || 'dinheiro'})`);
        }
      }
    }
    return { ...r, loteId };
  } catch (err) {
    console.warn('[CARTEIRA] Recebimento não registrado:', err.message);
    return { ok: false, offline: true, loteId, motivo: err.message };
  }
});

ipcMain.handle('carteira:usarCredito', async (_, contaId, contaValor, creditoId, creditoSaldo, obs) => {
  try {
    const resultado = await api.usarCreditoEmConta(contaId, contaValor, creditoId, creditoSaldo, 'credito_loja', obs);
    if (resultado.quitou) {
      db.contasReceber.marcarPago(contaId, 'credito_loja', obs || 'Pago com crédito loja');
    } else {
      db.contasReceber.atualizarValor(contaId, resultado.valorRestante, `Crédito loja aplicado`);
    }
    // Atualizar saldo do crédito localmente
    if (resultado.saldoCreditoRestante <= 0) {
      db.creditosCliente.marcarUsado(creditoId);
    }
    return { ok: true, ...resultado };
  } catch (err) {
    return { ok: false, erro: err.message };
  }
});

// Entregas
ipcMain.handle('entregas:salvar', async (_, entrega) => {
  const cfgAll = store.store;
  const usuario = cfgAll?.auth?.usuario;
  entrega.empresa_id = entrega.empresa_id || cfgAll?.auth?.empresa_id || '';
  entrega.terminal_id = entrega.terminal_id || store.get('config.terminal_id') || 'PDV-001';
  entrega.criado_por = entrega.criado_por || usuario?.nome || 'operador';
  const local = db.entregas.salvar(entrega);
  // Sobe para o sistema assim que a venda tiver subido (ver entregaServidor.js).
  // Se a venda ainda está na fila, a própria fila manda a entrega depois dela.
  setImmediate(() => sync.enviarEntregas());
  return { ok: true, id: local.id };
});

ipcMain.handle('entregas:listar', async (_, filtros) => {
  const empresa_id = store.get('auth.empresa_id') || '';
  try {
    const remotas = await api.listarEntregasRemoto(empresa_id, filtros?.status || null);
    for (const r of remotas) db.entregas.upsertRemote(r);
  } catch {}
  return db.entregas.listar({ empresa_id, ...(filtros || {}) });
});

ipcMain.handle('entregas:atualizar', async (_, id, dados) => {
  db.entregas.atualizar(id, dados);
  const entrega = db.entregas.getById(id);
  if (entrega?.remote_id) {
    try { await api.atualizarEntrega(entrega.remote_id, dados); } catch {}
  }
  return { ok: true };
});

ipcMain.handle('entregas:getById', (_, id) => db.entregas.getById(id));

// Cloudflare Tunnel
// O TÚNEL, NUM LUGAR SÓ.
//
// Mesma função para o botão e para o boot. Duas cópias divergiriam, e a
// que esquecesse de publicar a URL deixaria a loja inteira apontando para
// um endereço morto — o Quick Tunnel troca de URL a cada reinício.
function iniciarTunnel(porta) {
  return tunnel.start(porta || store.get('config.print_server_porta') || 3001, (status) => {
    mainWindow?.webContents.send('tunnel:status', status);
    // Publica a URL nova pro Supabase — os terminais de venda consultam
    // isso a cada sincronização e se auto-configuram, sem digitar nada.
    if (status.estado === 'ativo' && status.url) {
      api.atualizarUrlImpressao(status.url).catch(() => {});
    }
  });
}

ipcMain.handle('tunnel:start', async (_, porta) => iniciarTunnel(porta));
ipcMain.handle('tunnel:stop', () => { tunnel.stop(); return { ok: true }; });
ipcMain.handle('tunnel:status', () => tunnel.getStatus());

// ─── NFC-e ──────────────────────────────────────────────────────────────
//
// A emissão mora no servidor (ver `nfce.js`). Aqui só passa recado: o
// renderer nunca vê token, provedor nem payload fiscal.
//
// `nfce:consultar`, `nfce:cancelar` e `nfce:registrarBase44` saíram junto com
// o `focusnfe.js`. Consultar não existe mais porque a rota já devolve o
// desfecho da SEFAZ; cancelar nota autorizada é ato do sistema web, com
// justificativa e registro; e Base44 não é mais o servidor deste PDV desde a
// migração.
ipcMain.handle('nfce:emitir', async (_, id, cpfCnpj, clienteId) => {
  try {
    return await nfce.emitir(id, cpfCnpj, clienteId);
  } catch (err) {
    console.warn('[nfce:emitir]', err.message);
    return { ok: false, estado: 'excecao', erro: err.message };
  }
});

ipcMain.handle('nfce:cupom', async (_, id) => {
  try {
    return await nfce.cupom(id);
  } catch (err) {
    console.warn('[nfce:cupom]', err.message);
    return { ok: false, erro: err.message };
  }
});

// A política é lida do que o sincronismo guardou. Perguntar ao servidor a
// cada abertura de comprovante poria uma ida à rede no meio do caixa, e a
// resposta mudaria uma vez por mês.
ipcMain.handle('nfce:politica', () => {
  const guardada = store.get('config_fiscal');
  if (guardada && typeof guardada.emissao_balcao === 'string') {
    // `terminal_liberado` passou a existir depois que este cache ja rodava
    // nas maquinas. Numa politica guardada pela versao anterior o campo nao
    // existe, e a tela leria `undefined` ate o proximo sincronismo.
    //
    // A derivacao e segura no sentido que importa: `emitir_no_balcao` so e
    // verdadeiro quando o servidor ja confirmou o rollout deste terminal,
    // entao poder emitir IMPLICA estar liberado. O contrario nao vale — uma
    // loja com a emissao desligada e o terminal liberado cai em `false` ate
    // o sincronismo trazer a politica inteira. Errar para o lado de esconder
    // um botao e menos grave do que oferecer o que responde 409.
    return ('terminal_liberado' in guardada)
      ? guardada
      : { ...guardada, terminal_liberado: guardada.emitir_no_balcao === true };
  }
  // Sem nada guardado, o padrão é o de quem nunca configurou: o caixa não
  // emite. Nunca o contrário — uma política ausente não pode fazer nota
  // sair sozinha.
  return { emissao_balcao: 'desligado', terminal_liberado: false, emitir_no_balcao: false, emitir_ao_fechar: false, pedir_documento: false };
});

ipcMain.handle('vendas:atualizarNfce', (_, id, dados) => {
  try { db.vendas.atualizarNfce(id, dados); return { ok: true }; }
  catch (err) { console.warn('[vendas:atualizarNfce]', err.message); return { ok: false }; }
});

// Identidade do terminal (Etapa A — convive com o modo antigo)
ipcMain.handle('terminal:estado',   () => terminal.estado());
ipcMain.handle('terminal:ativar',   (_, codigo) => terminal.ativar(codigo));
ipcMain.handle('terminal:esquecer', () => terminal.esquecer());
// De propósito NÃO existe um `terminal:token`: o token é do processo
// principal. Expor no renderer seria devolver a credencial justamente para o
// lado que esta etapa está tirando de circulação.

// Atualização
ipcMain.handle('update:check', () => updater.checarAgora());
ipcMain.handle('update:install', () => updater.instalarAgora());

// Sistema
ipcMain.handle('app:version', () => app.getVersion());

// ─── PDV de teste (1.30) ──────────────────────────────────────────
ipcMain.handle('app:perfil', () => ({ teste: perfil.ehTeste }));

function _argsDoTeste() {
  // Instalado, o executável é o próprio programa; no desenvolvimento é o
  // Electron, que precisa saber qual app abrir.
  return app.isPackaged ? [perfil.ARG] : [app.getAppPath(), perfil.ARG];
}

ipcMain.handle('app:abrirTeste', () => {
  if (perfil.ehTeste) return { ok: false, erro: 'Este já é o PDV de teste.' };
  try {
    const { spawn } = require('child_process');
    spawn(process.execPath, _argsDoTeste(), { detached: true, stdio: 'ignore' }).unref();
    return { ok: true };
  } catch (e) {
    return { ok: false, erro: e.message };
  }
});

ipcMain.handle('app:atalhoTeste', () => {
  if (process.platform !== 'win32') return { ok: false, erro: 'O atalho só é criado no Windows.' };
  const destino = path.join(app.getPath('desktop'), 'VargasNexus PDV (Teste).lnk');
  const args = _argsDoTeste().map(a => (/\s/.test(a) ? `"${a}"` : a)).join(' ');
  const ok = shell.writeShortcutLink(destino, {
    target: process.execPath,
    args,
    description: 'VargasNexus PDV — cópia de teste, com dados separados',
    icon: process.execPath,
    iconIndex: 0,
  });
  return ok ? { ok: true, caminho: destino } : { ok: false, erro: 'O Windows não deixou criar o atalho.' };
});
ipcMain.handle('app:openExternal', (_, url) => { shell.openExternal(url); return true; });
ipcMain.handle('app:reload', () => mainWindow?.reload());
ipcMain.handle('app:minimize', () => mainWindow?.minimize());
ipcMain.handle('app:maximize', () => {
  if (mainWindow?.isMaximized()) mainWindow.unmaximize();
  else mainWindow?.maximize();
});
ipcMain.handle('app:close', () => mainWindow?.close());

ipcMain.handle('dialog:confirm', async (_, msg) => {
  const res = await dialog.showMessageBox(mainWindow, {
    type: 'question', buttons: ['Cancelar', 'Confirmar'],
    title: 'Confirmação', message: msg
  });
  return res.response === 1;
});
