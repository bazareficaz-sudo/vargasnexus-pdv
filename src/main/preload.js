const { contextBridge, ipcRenderer } = require('electron');

// Expõe API segura para o renderer (sem acesso direto ao Node)
contextBridge.exposeInMainWorld('pdv', {

  // Config
  config: {
    get: (key) => ipcRenderer.invoke('config:get', key),
    set: (key, val) => ipcRenderer.invoke('config:set', key, val),
    getAll: () => ipcRenderer.invoke('config:getAll'),
  },

  // Tela do Cliente (vitrine no segundo monitor)
  telaCliente: {
    produto: (p) => ipcRenderer.invoke('telaCliente:produto', p),
    idle: () => ipcRenderer.invoke('telaCliente:idle'),
    status: () => ipcRenderer.invoke('telaCliente:status'),
    ativar: () => ipcRenderer.invoke('telaCliente:ativar'),
    desativar: () => ipcRenderer.invoke('telaCliente:desativar'),
  },

  // Catálogo visual (1.20): a tela do sistema web numa janela no caixa ou no
  // monitor do cliente (travada no catálogo). Ver src/main/catalogoVisual.js.
  catalogo: {
    abrir: () => ipcRenderer.invoke('catalogo:abrir'),
    noCliente: (ligar) => ipcRenderer.invoke('catalogo:noCliente', !!ligar),
    status: () => ipcRenderer.invoke('catalogo:status'),
  },

  // Sugestões de produtos
  // A negociação do orçamento: condições, saúde por condição e avisos.
  // Calculada no processo principal — a tela só exibe.
  orcamento_negociacao: {
    calcular: (dados) => ipcRenderer.invoke('orcamento:negociar', dados),
  },

  // Compre Junto: so ids voltam do servidor; o catalogo local completa.
  compreJunto: {
    buscar: (ids, limite) => ipcRenderer.invoke('compreJunto:buscar', ids, limite),
  },
  // ⭐ Incentivos ao vendedor (1.22)
  incentivos: {
    buscar: () => ipcRenderer.invoke('incentivos:buscar'),
  },
  // Devolução sem notinha (1.25)
  historicoProduto: {
    buscar: (remoteId, limite) => ipcRenderer.invoke('historicoProduto:buscar', remoteId, limite),
  },
  sugestoes: {
    porCarrinho:  (ids) => ipcRenderer.invoke('sugestoes:porCarrinho', ids),
    porCliente:   (clienteId, ids) => ipcRenderer.invoke('sugestoes:porCliente', clienteId, ids),
    maisVendidos: (ids) => ipcRenderer.invoke('sugestoes:maisVendidos', ids),
  },

  // Produtos
  produtos: {
    buscar: (query) => ipcRenderer.invoke('produtos:buscar', query),
    buscarGestao: (query) => ipcRenderer.invoke('produtos:buscarGestao', query),
    getById: (id) => ipcRenderer.invoke('produtos:getById', id),
    getByEan: (ean) => ipcRenderer.invoke('produtos:getByEan', ean),
    etiquetaBalanca: (codigo) => ipcRenderer.invoke('produtos:etiquetaBalanca', codigo),
    // As outras marcas do mesmo item, do SQLite — por isso funciona offline.
    similares: (grupo) => ipcRenderer.invoke('produtos:similares', grupo),
    // O Compre Junto devolve so ids; o catalogo local completa o resto.
    porRemoteIds: (ids) => ipcRenderer.invoke('produtos:porRemoteIds', ids),
    total: () => ipcRenderer.invoke('produtos:total'),
    botoesCaixa: (fixados) => ipcRenderer.invoke('produtos:botoesCaixa', fixados),
    daCategoria: (categoria) => ipcRenderer.invoke('produtos:daCategoria', categoria),
    salvar: (p) => ipcRenderer.invoke('produtos:salvar', p),
    atualizar: (id, dados) => ipcRenderer.invoke('produtos:atualizar', id, dados),
  },

  // Clientes
  clientes: {
    buscar: (query) => ipcRenderer.invoke('clientes:buscar', query),
    getById: (id) => ipcRenderer.invoke('clientes:getById', id),
    salvar: (c) => ipcRenderer.invoke('clientes:salvar', c),
    credito: (id) => ipcRenderer.invoke('clientes:credito', id),
    syncForcar: () => ipcRenderer.invoke('clientes:syncForcar'),
    atualizarEndereco: (remoteId, dados) => ipcRenderer.invoke('clientes:atualizarEndereco', remoteId, dados),
  },

  // Vendedores
  vendedores: {
    getByCodigo: (codigo) => ipcRenderer.invoke('vendedores:getByCodigo', codigo),
    listar: () => ipcRenderer.invoke('vendedores:listar'),
  },

  // Créditos Cliente (Contas a Receber)
  creditos: {
    getAbertos: (clienteRemoteId) => ipcRenderer.invoke('creditos:getAbertos', clienteRemoteId),
    resumo: (clienteRemoteId) => ipcRenderer.invoke('creditos:resumo', clienteRemoteId),
    atualizarDoCliente: (clienteRemoteId) => ipcRenderer.invoke('creditos:atualizarDoCliente', clienteRemoteId),
    criarCredito: (clienteRemoteId, nome, tel, valor, obs) =>
      ipcRenderer.invoke('creditos:criar', clienteRemoteId, nome, tel, valor, obs),
  },

  // Vendas
  vendas: {
    registrar: (v) => ipcRenderer.invoke('vendas:registrar', v),
    listar: (f) => ipcRenderer.invoke('vendas:listar', f),
    getById: (id) => ipcRenderer.invoke('vendas:getById', id),
    cancelar: (id, motivo) => ipcRenderer.invoke('vendas:cancelar', id, motivo),
    retentarSync: (id) => ipcRenderer.invoke('vendas:retentarSync', id),
    editar:   (id, itens, dados) => ipcRenderer.invoke('vendas:editar', id, itens, dados),
    atualizarNfce: (id, dados) => ipcRenderer.invoke('vendas:atualizarNfce', id, dados),
    totaisHoje: () => ipcRenderer.invoke('vendas:totaisHoje'),
    listarCloud: (data) => ipcRenderer.invoke('vendas:listarCloud', data),
    atualizarCliente: (id, clienteId, nome, tel) => ipcRenderer.invoke('vendas:atualizarCliente', id, clienteId, nome, tel),
    repararClientes: (cb) => { ipcRenderer.on('vendas:reparo-progresso', (_, d) => cb && cb(d)); return ipcRenderer.invoke('vendas:repararClientes'); },
  },

  // Orçamentos
  orcamentos: {
    registrar:       (orc)        => ipcRenderer.invoke('orcamentos:registrar', orc),
    listar:          (filtros)    => ipcRenderer.invoke('orcamentos:listar', filtros),
    getById:         (id)         => ipcRenderer.invoke('orcamentos:getById', id),
    cancelar:        (id)         => ipcRenderer.invoke('orcamentos:cancelar', id),
    marcarConvertido:(id)         => ipcRenderer.invoke('orcamentos:marcarConvertido', id),
    atualizarCliente:(id, clienteId, nome, tel) => ipcRenderer.invoke('orcamentos:atualizarCliente', id, clienteId, nome, tel),
    listarCloud:     (filtros)    => ipcRenderer.invoke('orcamentos:listarCloud', filtros),
    getByIdCloud:    (remoteId)   => ipcRenderer.invoke('orcamentos:getByIdCloud', remoteId),
    lerAlheio:       (id)         => ipcRenderer.invoke('orcamentos:lerAlheio', id),
    acaoAlheia:      (op)         => ipcRenderer.invoke('orcamentos:acaoAlheia', op),
    atualizar:       (id, dados)  => ipcRenderer.invoke('orcamentos:atualizar', id, dados),
  },

  // Estoque
  estoque: {
    get: (id) => ipcRenderer.invoke('estoque:get', id),
    movimentar: (m) => ipcRenderer.invoke('estoque:movimentar', m),
    alertas: () => ipcRenderer.invoke('estoque:alertas'),
  },

  // Faltas
  // Caixa — abrir, registrar saída e fechar. Só online, por desenho.
  caixa: {
    estado: ()  => ipcRenderer.invoke('caixa:estado'),
    saida:  (p) => ipcRenderer.invoke('caixa:saida', p),
    abrir:  (p) => ipcRenderer.invoke('caixa:abrir', p),
    fechar: (p) => ipcRenderer.invoke('caixa:fechar', p),
    arredondar: (p) => ipcRenderer.invoke('caixa:arredondar', p),
    corrigirPagamento: (p) => ipcRenderer.invoke('caixa:corrigirPagamento', p),
  },

  faltas: {
    registrar: (f) => ipcRenderer.invoke('faltas:registrar', f),
    listar: (filtros) => ipcRenderer.invoke('faltas:listar', filtros),
    atualizarStatus: (id, status) => ipcRenderer.invoke('faltas:atualizarStatus', id, status),
    contarPendentes: () => ipcRenderer.invoke('faltas:contarPendentes'),
  },

  // Sync
  sync: {
    status: () => ipcRenderer.invoke('sync:status'),
    now: () => ipcRenderer.invoke('sync:now'),
    fullProdutos: () => ipcRenderer.invoke('sync:fullProdutos'),
    pendentes: () => ipcRenderer.invoke('sync:pendentes'),
    onUpdate: (cb) => ipcRenderer.on('sync:update', (_, data) => cb(data)),
  },

  // Auth
  auth: {
    login: (u, s) => ipcRenderer.invoke('auth:login', u, s),
    logout: () => ipcRenderer.invoke('auth:logout'),
  },

  // Carteira de Clientes
  carteira: {
    sincronizar:   ()                                    => ipcRenderer.invoke('carteira:sincronizar'),
    diagnostico:   ()                                    => ipcRenderer.invoke('carteira:diagnostico'),
    resumo:        ()                                    => ipcRenderer.invoke('carteira:resumo'),
    listar:        (query)                               => ipcRenderer.invoke('carteira:listar', query),
    ultimoPgto:    (id)                                  => ipcRenderer.invoke('carteira:ultimoPgto', id),
    contasAbertas: (clienteId)                           => ipcRenderer.invoke('carteira:contasAbertas', clienteId),
    usarCredito:   (contaId, contaValor, creditoId, creditoSaldo, obs) => ipcRenderer.invoke('carteira:usarCredito', contaId, contaValor, creditoId, creditoSaldo, obs),
    receber:       (pedido)                              => ipcRenderer.invoke('carteira:receber', pedido),
  },

  // Entregas
  entregas: {
    salvar:   (e)         => ipcRenderer.invoke('entregas:salvar', e),
    listar:   (filtros)   => ipcRenderer.invoke('entregas:listar', filtros),
    atualizar:(id, dados) => ipcRenderer.invoke('entregas:atualizar', id, dados),
    getById:  (id)        => ipcRenderer.invoke('entregas:getById', id),
  },

  // Impressão
  print: {
    local:         (dados)  => ipcRenderer.invoke('print:local', dados),
    servidor:      (dados)  => ipcRenderer.invoke('print:servidor', dados),
    entrega:       (dados)  => ipcRenderer.invoke('print:entrega', dados),
    comprovanteCarteira: (dados) => ipcRenderer.invoke('print:comprovante-carteira', dados),
    serverStart:   (porta)  => ipcRenderer.invoke('print:server:start', porta),
    serverStop:    ()       => ipcRenderer.invoke('print:server:stop'),
    serverStatus:  ()       => ipcRenderer.invoke('print:server:status'),
    listar:        ()       => ipcRenderer.invoke('print:listar'),
    // Para onde vai a impressão: uma pergunta só, respondida no main.
    destino:       ()       => ipcRenderer.invoke('print:destino'),
    mensagemCupom: ()       => ipcRenderer.invoke('print:mensagem-cupom'),
    ping:          (url)   => ipcRenderer.invoke('print:ping', url),
    orcamento:     (orc)   => ipcRenderer.invoke('print:orcamento', orc),
  },

  // Cloudflare Tunnel
  tunnel: {
    start:    (porta) => ipcRenderer.invoke('tunnel:start', porta),
    stop:     ()      => ipcRenderer.invoke('tunnel:stop'),
    status:   ()      => ipcRenderer.invoke('tunnel:status'),
    onStatus: (cb)    => ipcRenderer.on('tunnel:status', (_, data) => cb(data)),
  },

  // Atualização
  update: {
    check:   () => ipcRenderer.invoke('update:check'),
    install: () => ipcRenderer.invoke('update:install'),
    onStatus: (cb) => ipcRenderer.on('update:status', (_, data) => cb(data)),
  },

  // NFC-e
  // NFC-e. A emissão é do servidor: daqui vai o id da venda e, se o cliente
  // pediu, o documento dele. Token, provedor e payload fiscal nunca chegam
  // nesta camada.
  nfce: {
    emitir:   (id, cpfCnpj, clienteId) => ipcRenderer.invoke('nfce:emitir', id, cpfCnpj, clienteId),
    cupom:    (id)          => ipcRenderer.invoke('nfce:cupom', id),
    politica: ()            => ipcRenderer.invoke('nfce:politica'),
  },

  // IA
  ia: {
    fiscal:        (nome, cat, un) => ipcRenderer.invoke('ia:fiscal', nome, cat, un),
    descricao:     (nome, cat, marca, un) => ipcRenderer.invoke('ia:descricao', nome, cat, marca, un),
    lote:          (produtos) => ipcRenderer.invoke('ia:lote', produtos),
    status:        () => ipcRenderer.invoke('ia:status'),
    buscarImagem:  (nome, ean) => ipcRenderer.invoke('ia:buscarImagem', nome, ean),
  },

  // Marketplace multi-conta
  mkt: {
    listarContas:  (canal)        => ipcRenderer.invoke('mkt:listarContas', canal),
    getConta:      (id)           => ipcRenderer.invoke('mkt:getConta', id),
    salvarConta:   (dados)        => ipcRenderer.invoke('mkt:salvarConta', dados),
    removerConta:  (id)           => ipcRenderer.invoke('mkt:removerConta', id),
    conectar:      (id)           => ipcRenderer.invoke('mkt:conectar', id),
    desconectar:   (id)           => ipcRenderer.invoke('mkt:desconectar', id),
    shopInfo:      (id)           => ipcRenderer.invoke('mkt:shopInfo', id),
    anuncios:      (id, page)     => ipcRenderer.invoke('mkt:anuncios', id, page),
    pedidos:       (id, status)   => ipcRenderer.invoke('mkt:pedidos', id, status),
    trocarCodigo:  (id, code, shopId) => ipcRenderer.invoke('mkt:trocarCodigo', id, code, shopId),
    anunciosLocal: {
      listar:          (contaId, busca, status, pagina) => ipcRenderer.invoke('mkt:anuncios:listar', contaId, busca, status, pagina),
      total:           (contaId)             => ipcRenderer.invoke('mkt:anuncios:total', contaId),
      importar:        (contaId)             => ipcRenderer.invoke('mkt:anuncios:importar', contaId),
      sincronizarUm:   (contaId, itemId)     => ipcRenderer.invoke('mkt:anuncios:sincronizarUm', contaId, itemId),
      verificarNovos:  (contaId)             => ipcRenderer.invoke('mkt:anuncios:verificarNovos', contaId),
      onProgresso:     (cb)                  => ipcRenderer.on('mkt:anuncios:progresso', (_, d) => cb(d)),
      enviarBase44:    (contaId)             => ipcRenderer.invoke('mkt:anuncios:enviarBase44', contaId),
      mapear:          (contaId, itemId, produto) => ipcRenderer.invoke('mkt:anuncios:mapear', contaId, itemId, produto),
      onBase44Progresso: (cb)               => ipcRenderer.on('mkt:anuncios:base44progresso', (_, d) => cb(d)),
    },
    pedidosLocal: {
      listar:       (contaId, filtros, pagina) => ipcRenderer.invoke('mkt:pedidos:listar', contaId, filtros, pagina),
      importar:     (contaId, dias)            => ipcRenderer.invoke('mkt:pedidos:importar', contaId, dias),
      buscarNovos:  (contaId)                  => ipcRenderer.invoke('mkt:pedidos:buscarNovos', contaId),
      enviarBase44: (contaId)                  => ipcRenderer.invoke('mkt:pedidos:enviarBase44', contaId),
      onNovos:      (cb)                       => ipcRenderer.on('mkt:pedidos:novos', (_, d) => cb(d)),
      atualizarItem:(contaId, pedidoId, itemIdx, produto) => ipcRenderer.invoke('mkt:pedidos:atualizarItem', contaId, pedidoId, itemIdx, produto),
    },
  },

  // WhatsApp
  whatsapp: {
    enviar: (tipo, id, telefone, dadosExtras) => ipcRenderer.invoke('whatsapp:enviar', tipo, id, telefone, dadosExtras),
  },

  // Identidade do terminal — só estado e ativação. O token não passa por aqui.
  terminal: {
    estado:   () => ipcRenderer.invoke('terminal:estado'),
    ativar:   (codigo) => ipcRenderer.invoke('terminal:ativar', codigo),
    esquecer: () => ipcRenderer.invoke('terminal:esquecer'),
  },

  // App
  app: {
    version: () => ipcRenderer.invoke('app:version'),
    perfil: () => ipcRenderer.invoke('app:perfil'),
    abrirTeste: () => ipcRenderer.invoke('app:abrirTeste'),
    atalhoTeste: () => ipcRenderer.invoke('app:atalhoTeste'),
    reload: () => ipcRenderer.invoke('app:reload'),
    minimize: () => ipcRenderer.invoke('app:minimize'),
    maximize: () => ipcRenderer.invoke('app:maximize'),
    close: () => ipcRenderer.invoke('app:close'),
    confirm: (msg) => ipcRenderer.invoke('dialog:confirm', msg),
    openExternal: (url) => ipcRenderer.invoke('app:openExternal', url),
  }
});
