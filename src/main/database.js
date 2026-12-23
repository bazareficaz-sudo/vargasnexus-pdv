/**
 * database.js — Camada SQLite local (offline-first)
 * Otimizado para grandes volumes: índices em nome, ean, sku
 * WAL mode para escritas concorrentes rápidas
 */

const Database = require('better-sqlite3');
const path = require('path');
const { app } = require('electron');
const { v4: uuidv4 } = require('uuid');
const { normalizarGrupoSimilar } = require('./similares');
const { lerEtiquetaBalanca, quantidadeDaEtiqueta, normalizarCodigoBalanca } = require('./balanca');
const orcSql = require('./orcamentoSql');
const { exigirCriacaoReconciliada } = require('./protocoloVenda');
const { comporDaVendaLocal, validarComposicao, ehEstritamenteLocal, creditoClienteUsado } = require('./pagamentoVenda');

const DB_PATH = path.join(app.getPath('userData'), 'pdv-vargas.db');
let db;

// ─── Inicializar banco ────────────────────────────────────────────
function initialize() {
  db = new Database(DB_PATH);

  // Performance: WAL mode + cache generoso para 14k produtos
  db.pragma('journal_mode = WAL');
  db.pragma('cache_size = -32000'); // 32MB cache
  db.pragma('foreign_keys = ON');
  db.pragma('synchronous = NORMAL');
  db.pragma('temp_store = MEMORY');

  createTables();
  runMigrations();
  createIndexes();
  console.log(`[DB] SQLite inicializado em: ${DB_PATH}`);
}

function createTables() {
  db.exec(`
    -- Produtos (14k+)
    CREATE TABLE IF NOT EXISTS produtos (
      id TEXT PRIMARY KEY,
      remote_id TEXT UNIQUE,
      nome TEXT NOT NULL,
      nome_lower TEXT, -- coluna pré-processada para busca rápida
      sku TEXT,
      ean TEXT,
      preco_venda REAL NOT NULL DEFAULT 0,
      preco_custo REAL DEFAULT 0,
      unidade TEXT DEFAULT 'UN',
      categoria TEXT,
      marca TEXT,
      foto_url TEXT,
      ativo INTEGER DEFAULT 1,
      disponivel_pdv INTEGER DEFAULT 1,
      permite_fracao INTEGER DEFAULT 0,
      updated_at TEXT,
      synced_at TEXT,
      sync_status TEXT DEFAULT 'synced' -- 'synced' | 'pending' | 'conflict'
    );

    -- Estoque por depósito
    CREATE TABLE IF NOT EXISTS estoque (
      id TEXT PRIMARY KEY,
      produto_id TEXT NOT NULL,
      deposito_id TEXT,
      empresa_id TEXT,
      quantidade REAL DEFAULT 0,
      quantidade_minima REAL DEFAULT 0,
      updated_at TEXT,
      FOREIGN KEY (produto_id) REFERENCES produtos(id)
    );

    -- Clientes
    CREATE TABLE IF NOT EXISTS clientes (
      id TEXT PRIMARY KEY,
      remote_id TEXT UNIQUE,
      nome TEXT NOT NULL,
      nome_lower TEXT,
      cpf_cnpj TEXT,
      telefone TEXT,
      email TEXT,
      limite_credito REAL DEFAULT 0,
      saldo_credito REAL DEFAULT 0,   -- crédito loja (devoluções) — legado
      saldo_devedor REAL DEFAULT 0,   -- fiado/carteira: o que o cliente deve à loja
      status_credito TEXT DEFAULT 'liberado',
      permite_carteira INTEGER DEFAULT 0,
      updated_at TEXT,
      synced_at TEXT,
      sync_status TEXT DEFAULT 'synced'
    );

    -- Vendas
    CREATE TABLE IF NOT EXISTS vendas (
      id TEXT PRIMARY KEY,
      remote_id TEXT UNIQUE,
      numero INTEGER,
      cliente_id TEXT,
      empresa_id TEXT,
      deposito_id TEXT,
      operador_id TEXT,
      operador_nome TEXT,
      vendedor_id TEXT,
      vendedor_nome TEXT,
      vendedor_codigo TEXT,
      status TEXT DEFAULT 'concluida', -- concluida | cancelada | pendente
      subtotal REAL NOT NULL,
      desconto REAL DEFAULT 0,
      total REAL NOT NULL,
      forma_pagamento TEXT, -- dinheiro | pix | credito | debito | credito_cliente | misto
      valor_pago REAL,
      troco REAL DEFAULT 0,
      observacao TEXT,
      created_at TEXT NOT NULL,
      synced_at TEXT,
      sync_status TEXT DEFAULT 'pending' -- sempre pending até confirmar com servidor
    );

    -- Itens de venda
    CREATE TABLE IF NOT EXISTS venda_itens (
      id TEXT PRIMARY KEY,
      venda_id TEXT NOT NULL,
      produto_id TEXT NOT NULL,
      produto_nome TEXT,
      produto_sku TEXT,
      quantidade REAL NOT NULL,
      preco_unitario REAL NOT NULL,
      desconto REAL DEFAULT 0,
      total REAL NOT NULL,
      FOREIGN KEY (venda_id) REFERENCES vendas(id),
      FOREIGN KEY (produto_id) REFERENCES produtos(id)
    );

    -- FASE 4C.2 — os pagamentos da venda, um por linha.
    --
    -- Uma venda tem N pagamentos. Hoje a UI so produz um, mas a identidade
    -- de cada parcela precisa existir ANTES da UI multipla: o id nasce
    -- local, no momento da criacao, e é ele que torna o pagamento
    -- idempotente quando a sincronizacao V2 chegar (Checkpoint 3).
    --
    -- Duas parcelas de R$ 50 no cartao sao dois pagamentos legitimos; por
    -- isso a identidade NUNCA pode ser (venda, forma, valor).
    --
    -- FK sem cascade, igual a venda_itens: o cancelamento é soft (UPDATE de
    -- status), entao os pagamentos acompanham a venda cancelada e o
    -- historico local fica preservado.
    --
    -- Monetario em REAL por convencao do banco local; toda comparacao de
    -- invariante acontece em centavos inteiros, em pagamentoVenda.js.
    CREATE TABLE IF NOT EXISTS venda_pagamentos (
      id TEXT PRIMARY KEY,
      venda_id TEXT NOT NULL,
      forma TEXT NOT NULL,          -- dinheiro | pix | credito | debito | credito_cliente | carteira
      valor REAL NOT NULL,          -- valor APLICADO a venda
      valor_entregue REAL,          -- so em especie, e so quando a UI informou
      troco REAL,                   -- so em especie: entregue menos aplicado
      sequencia INTEGER NOT NULL DEFAULT 1,
      -- Em quantas vezes ESTE pagamento foi feito. 1 em dinheiro, pix e
      -- debito. O padrao 1 é o que toda venda gravada antes deste campo quis
      -- dizer, e é o que o servidor assume quando o terminal nao manda.
      parcelas INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      FOREIGN KEY (venda_id) REFERENCES vendas(id)
    );
    CREATE INDEX IF NOT EXISTS idx_venda_pagamentos_venda ON venda_pagamentos(venda_id);

    -- Movimentações de estoque
    CREATE TABLE IF NOT EXISTS movimentacoes_estoque (
      id TEXT PRIMARY KEY,
      remote_id TEXT UNIQUE,
      produto_id TEXT NOT NULL,
      deposito_id TEXT,
      tipo TEXT NOT NULL, -- entrada | saida | ajuste | venda | cancelamento
      quantidade REAL NOT NULL,
      quantidade_anterior REAL,
      quantidade_posterior REAL,
      referencia_id TEXT, -- venda_id ou outro
      referencia_tipo TEXT,
      operador_id TEXT,
      observacao TEXT,
      created_at TEXT NOT NULL,
      sync_status TEXT DEFAULT 'pending'
    );

    -- Pagamentos de crédito cliente
    CREATE TABLE IF NOT EXISTS credito_movimentacoes (
      id TEXT PRIMARY KEY,
      remote_id TEXT UNIQUE,
      cliente_id TEXT NOT NULL,
      venda_id TEXT,
      tipo TEXT NOT NULL, -- credito | debito
      valor REAL NOT NULL,
      saldo_anterior REAL,
      saldo_posterior REAL,
      observacao TEXT,
      created_at TEXT NOT NULL,
      sync_status TEXT DEFAULT 'pending'
    );

    -- Contas a receber do cliente (CreditoCliente do Base44)
    CREATE TABLE IF NOT EXISTS creditos_cliente (
      id TEXT PRIMARY KEY,          -- remote_id do Base44
      empresa_id TEXT,
      cliente_id TEXT,              -- remote_id do cliente
      cliente_nome TEXT,
      cliente_telefone TEXT,
      venda_origem_id TEXT,
      venda_origem_numero INTEGER,
      valor_original REAL NOT NULL DEFAULT 0,
      saldo_atual REAL DEFAULT 0,
      status TEXT DEFAULT 'aberto', -- aberto | usado_parcialmente | usado_totalmente | estornado | cancelado
      origem TEXT,                  -- troca | devolucao | ajuste_manual
      observacao TEXT,
      created_date TEXT,
      updated_date TEXT
    );

    -- Contas a Receber (fiado / carteira) — sincronizado de ContaReceber no Base44
    CREATE TABLE IF NOT EXISTS contas_receber (
      id TEXT PRIMARY KEY,        -- remote_id do Base44
      empresa_id TEXT,
      cliente_id TEXT,            -- remote_id do cliente
      cliente_nome TEXT,
      valor REAL NOT NULL DEFAULT 0,
      descricao TEXT,
      origem TEXT DEFAULT 'carteira',
      status TEXT DEFAULT 'pendente',  -- pendente | pago | cancelado
      vencimento TEXT,
      data_pagamento TEXT,
      forma_recebimento TEXT,
      referencia TEXT,
      observacao TEXT,
      created_date TEXT,
      updated_date TEXT,
      synced_at TEXT
    );

    -- Fila de sync (operações offline pendentes)
    CREATE TABLE IF NOT EXISTS sync_queue (
      id TEXT PRIMARY KEY,
      entidade TEXT NOT NULL, -- venda | estoque | credito
      operacao TEXT NOT NULL, -- create | update | delete
      payload TEXT NOT NULL, -- JSON
      tentativas INTEGER DEFAULT 0,
      erro TEXT,
      created_at TEXT NOT NULL,
      processado INTEGER DEFAULT 0
    );

    -- Baixa de estoque que o Supabase não aceitou. A venda já subiu; o que
    -- ficou faltando é o ajuste de saldo/rastro de um item dela. Fica aqui
    -- até dar certo, para que uma recusa momentânea (privilégio, rede,
    -- disputa entre caixas) não vire buraco permanente de inventário —
    -- foi exatamente isso que aconteceu entre 30/08 e 02/09/2026, quando a
    -- falha só existia como um console.warn que ninguém podia ler.
    CREATE TABLE IF NOT EXISTS estoque_reparo (
      id TEXT PRIMARY KEY,
      venda_id TEXT,                 -- id local da venda de origem (se houver)
      produto_remote_id TEXT,        -- uuid do produto no Supabase
      produto_nome TEXT,
      delta REAL NOT NULL,           -- negativo baixa, positivo devolve
      contexto TEXT NOT NULL,        -- JSON do contexto de _ajustarEstoqueCAS
      etapa TEXT,                    -- onde falhou
      motivo TEXT,                   -- o que o banco respondeu
      saldo_ja_baixado INTEGER DEFAULT 0, -- 1 = produtos.estoque já saiu; falta só espelho/rastro
      tentativas INTEGER DEFAULT 0,
      created_at TEXT NOT NULL,
      resolvido INTEGER DEFAULT 0,
      resolvido_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_estoque_reparo_pendente ON estoque_reparo (resolvido, created_at);

    -- Vendedores
    CREATE TABLE IF NOT EXISTS vendedores (
      id TEXT PRIMARY KEY,
      codigo TEXT UNIQUE NOT NULL,
      nome TEXT NOT NULL,
      comissao REAL DEFAULT 0,
      ativo INTEGER DEFAULT 1,
      updated_date TEXT
    );

    -- Faltas / Encomendas
    CREATE TABLE IF NOT EXISTS faltas (
      id TEXT PRIMARY KEY,
      remote_id TEXT UNIQUE,
      produto_id TEXT,
      produto_nome TEXT NOT NULL,
      produto_sku TEXT,
      cliente_nome TEXT,
      cliente_telefone TEXT,
      quantidade_solicitada REAL DEFAULT 1,
      observacao TEXT,
      status TEXT DEFAULT 'pendente',
      origem TEXT DEFAULT 'pdv',
      usuario_nome TEXT,
      created_at TEXT NOT NULL,
      synced_at TEXT,
      sync_status TEXT DEFAULT 'pending'
    );

    -- Entregas
    CREATE TABLE IF NOT EXISTS entregas (
      id TEXT PRIMARY KEY,
      remote_id TEXT UNIQUE,
      empresa_id TEXT,
      empresa_nome TEXT,
      venda_id TEXT,
      venda_numero INTEGER,
      terminal_id TEXT,
      numero_local TEXT,
      cliente_id TEXT,
      cliente_nome TEXT,
      cliente_telefone TEXT,
      cliente_whatsapp TEXT,
      cep TEXT,
      logradouro TEXT,
      numero TEXT,
      complemento TEXT,
      bairro TEXT,
      cidade TEXT,
      estado TEXT,
      observacao TEXT,
      data_agendada TEXT,
      turno TEXT DEFAULT 'qualquer',
      itens TEXT,
      valor_total_entrega REAL DEFAULT 0,
      status TEXT DEFAULT 'pendente',
      transportadora TEXT,
      codigo_rastreio TEXT,
      motorista_nome TEXT,
      veiculo_placa TEXT,
      observacao_entrega TEXT,
      data_saida TEXT,
      data_entrega TEXT,
      criado_por TEXT,
      created_at TEXT NOT NULL,
      synced_at TEXT,
      sync_status TEXT DEFAULT 'pending'
    );

    -- Orçamentos
    CREATE TABLE IF NOT EXISTS orcamentos (
      id TEXT PRIMARY KEY,
      remote_id TEXT UNIQUE,
      numero INTEGER,
      status TEXT DEFAULT 'pendente',
      cliente_id TEXT,
      cliente_nome TEXT,
      cliente_telefone TEXT,
      vendedor_nome TEXT,
      forma_pagamento TEXT DEFAULT 'dinheiro',
      validade_dias INTEGER DEFAULT 7,
      subtotal REAL NOT NULL DEFAULT 0,
      desconto REAL DEFAULT 0,
      total REAL NOT NULL DEFAULT 0,
      observacao TEXT,
      created_at TEXT NOT NULL,
      synced_at TEXT,
      sync_status TEXT DEFAULT 'pending'
    );

    CREATE TABLE IF NOT EXISTS orcamento_itens (
      id TEXT PRIMARY KEY,
      orcamento_id TEXT NOT NULL,
      produto_id TEXT,
      produto_nome TEXT,
      produto_sku TEXT,
      quantidade REAL NOT NULL,
      preco_unitario REAL NOT NULL,
      desconto REAL DEFAULT 0,
      total REAL NOT NULL,
      FOREIGN KEY (orcamento_id) REFERENCES orcamentos(id)
    );

    -- Config local
    CREATE TABLE IF NOT EXISTS config (
      chave TEXT PRIMARY KEY,
      valor TEXT
    );
  `);
}

function runMigrations() {
  // Adiciona colunas novas sem quebrar banco existente
  const migrations = [
    'ALTER TABLE produtos ADD COLUMN disponivel_pdv INTEGER DEFAULT 1',
    'ALTER TABLE vendas ADD COLUMN vendedor_id TEXT',
    'ALTER TABLE vendas ADD COLUMN vendedor_nome TEXT',
    'ALTER TABLE vendas ADD COLUMN vendedor_codigo TEXT',
    `CREATE TABLE IF NOT EXISTS faltas (
      id TEXT PRIMARY KEY, remote_id TEXT UNIQUE,
      produto_id TEXT, produto_nome TEXT NOT NULL, produto_sku TEXT,
      cliente_nome TEXT, cliente_telefone TEXT,
      quantidade_solicitada REAL DEFAULT 1, observacao TEXT,
      status TEXT DEFAULT 'pendente', origem TEXT DEFAULT 'pdv',
      usuario_nome TEXT, created_at TEXT NOT NULL,
      synced_at TEXT, sync_status TEXT DEFAULT 'pending'
    )`,
    'ALTER TABLE clientes ADD COLUMN saldo_devedor REAL DEFAULT 0',
    'ALTER TABLE clientes ADD COLUMN status_credito TEXT DEFAULT \'liberado\'',
    'ALTER TABLE clientes ADD COLUMN permite_carteira INTEGER DEFAULT 0',
    `CREATE TABLE IF NOT EXISTS contas_receber (
      id TEXT PRIMARY KEY, empresa_id TEXT, cliente_id TEXT, cliente_nome TEXT,
      valor REAL NOT NULL DEFAULT 0, descricao TEXT, origem TEXT DEFAULT 'carteira',
      status TEXT DEFAULT 'pendente', vencimento TEXT, data_pagamento TEXT,
      forma_recebimento TEXT, referencia TEXT, observacao TEXT,
      created_date TEXT, updated_date TEXT, synced_at TEXT
    )`,
    'ALTER TABLE vendas ADD COLUMN updated_at TEXT',
    'ALTER TABLE entregas ADD COLUMN referencia TEXT',
    'ALTER TABLE entregas ADD COLUMN cliente_documento TEXT',
    // 1.21 — a entrega sobe para o servidor depois da venda (entregaServidor.js)
    'ALTER TABLE entregas ADD COLUMN venda_local_id TEXT',
    'ALTER TABLE entregas ADD COLUMN aviso TEXT',
    'ALTER TABLE produtos ADD COLUMN emoji TEXT DEFAULT \'📦\'',
    'ALTER TABLE clientes ADD COLUMN whatsapp TEXT',
    'ALTER TABLE clientes ADD COLUMN cep TEXT',
    'ALTER TABLE clientes ADD COLUMN logradouro TEXT',
    'ALTER TABLE clientes ADD COLUMN numero TEXT',
    'ALTER TABLE clientes ADD COLUMN complemento TEXT',
    'ALTER TABLE clientes ADD COLUMN bairro TEXT',
    'ALTER TABLE clientes ADD COLUMN cidade TEXT',
    'ALTER TABLE clientes ADD COLUMN estado TEXT',
    'ALTER TABLE clientes ADD COLUMN referencia TEXT',
    'ALTER TABLE clientes ADD COLUMN obs_entrega TEXT',
    'ALTER TABLE produtos ADD COLUMN ncm TEXT',
    'ALTER TABLE produtos ADD COLUMN cfop TEXT DEFAULT \'5102\'',
    'ALTER TABLE produtos ADD COLUMN icms_cst TEXT DEFAULT \'400\'',
    'ALTER TABLE produtos ADD COLUMN icms_origem INTEGER DEFAULT 0',
    'ALTER TABLE produtos ADD COLUMN pis_cst TEXT DEFAULT \'07\'',
    'ALTER TABLE produtos ADD COLUMN cofins_cst TEXT DEFAULT \'07\'',
    'ALTER TABLE produtos ADD COLUMN tags TEXT', // JSON — array de strings (ex: ["NOVIDADE"]), usado pelo carrossel da Tela do Cliente
    'ALTER TABLE produtos ADD COLUMN preco_promocional REAL',
    'ALTER TABLE produtos ADD COLUMN promocao_ativa INTEGER DEFAULT 0',
    'ALTER TABLE produtos ADD COLUMN promocao_inicio TEXT',
    'ALTER TABLE produtos ADD COLUMN promocao_fim TEXT',
    `CREATE TABLE IF NOT EXISTS entregas (
      id TEXT PRIMARY KEY, remote_id TEXT UNIQUE,
      empresa_id TEXT, empresa_nome TEXT, venda_id TEXT, venda_numero INTEGER,
      terminal_id TEXT, numero_local TEXT, cliente_id TEXT, cliente_nome TEXT,
      cliente_telefone TEXT, cliente_whatsapp TEXT, cliente_documento TEXT,
      cep TEXT, logradouro TEXT, numero TEXT, complemento TEXT,
      bairro TEXT, cidade TEXT, estado TEXT, referencia TEXT, observacao TEXT,
      data_agendada TEXT, turno TEXT DEFAULT 'qualquer', itens TEXT,
      valor_total_entrega REAL DEFAULT 0,
      status TEXT DEFAULT 'pendente', transportadora TEXT, codigo_rastreio TEXT,
      motorista_nome TEXT, veiculo_placa TEXT, observacao_entrega TEXT,
      data_saida TEXT, data_entrega TEXT, criado_por TEXT,
      created_at TEXT NOT NULL, synced_at TEXT, sync_status TEXT DEFAULT 'pending'
    )`,
    `CREATE TABLE IF NOT EXISTS marketplace_anuncios (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      conta_id TEXT NOT NULL,
      canal TEXT NOT NULL DEFAULT 'shopee',
      item_id TEXT NOT NULL,
      nome TEXT,
      status TEXT DEFAULT 'NORMAL',
      preco REAL,
      estoque INTEGER,
      vendas INTEGER DEFAULT 0,
      rating REAL,
      imagem_url TEXT,
      dados_json TEXT,
      sincronizado_em TEXT,
      criado_em TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(conta_id, item_id)
    )`,
    'CREATE INDEX IF NOT EXISTS idx_mkt_anuncios_conta ON marketplace_anuncios(conta_id)',
    'CREATE INDEX IF NOT EXISTS idx_mkt_anuncios_nome ON marketplace_anuncios(nome)',
    // Colunas de mapeamento (migrations seguras)
    'ALTER TABLE marketplace_anuncios ADD COLUMN produto_id TEXT',
    'ALTER TABLE marketplace_anuncios ADD COLUMN produto_nome TEXT',
    'ALTER TABLE marketplace_anuncios ADD COLUMN produto_sku TEXT',
    'ALTER TABLE marketplace_anuncios ADD COLUMN status_mapeamento TEXT DEFAULT \'pendente_mapeamento\'',
    'ALTER TABLE marketplace_anuncios ADD COLUMN base44_id TEXT',
    'ALTER TABLE marketplace_anuncios ADD COLUMN mapeado_em TEXT',
    `CREATE TABLE IF NOT EXISTS marketplace_pedidos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      conta_id TEXT NOT NULL,
      canal TEXT NOT NULL DEFAULT 'shopee',
      pedido_id TEXT NOT NULL,
      status_shopee TEXT,
      status_pagamento TEXT,
      cliente_nome TEXT,
      cliente_telefone TEXT,
      endereco_entrega TEXT,
      cliente_cidade TEXT,
      cliente_estado TEXT,
      valor_total REAL,
      valor_produtos REAL,
      valor_frete REAL,
      valor_desconto REAL,
      transportadora TEXT,
      metodo_envio TEXT,
      codigo_rastreio TEXT,
      shipping_id TEXT,
      data_pedido TEXT,
      data_prazo_envio TEXT,
      itens_json TEXT,
      dados_json TEXT,
      base44_id TEXT,
      base44_status TEXT DEFAULT 'pendente',
      importado_em TEXT NOT NULL DEFAULT (datetime('now')),
      atualizado_em TEXT,
      UNIQUE(conta_id, pedido_id)
    )`,
    'CREATE INDEX IF NOT EXISTS idx_mkt_pedidos_conta ON marketplace_pedidos(conta_id)',
    'CREATE INDEX IF NOT EXISTS idx_mkt_pedidos_base44 ON marketplace_pedidos(base44_status)',
    'ALTER TABLE vendas ADD COLUMN nfce_emitida INTEGER DEFAULT 0',
    'ALTER TABLE vendas ADD COLUMN nfce_chave TEXT',
    'ALTER TABLE vendas ADD COLUMN nfce_numero TEXT',
    'ALTER TABLE vendas ADD COLUMN nfce_serie TEXT',
    'ALTER TABLE vendas ADD COLUMN nfce_url_pdf TEXT',
    'ALTER TABLE vendas ADD COLUMN nfce_referencia TEXT',
    `CREATE TABLE IF NOT EXISTS orcamentos (
      id TEXT PRIMARY KEY, remote_id TEXT UNIQUE, numero INTEGER,
      status TEXT DEFAULT 'pendente', cliente_id TEXT,
      cliente_nome TEXT, cliente_telefone TEXT, vendedor_nome TEXT,
      forma_pagamento TEXT DEFAULT 'dinheiro', validade_dias INTEGER DEFAULT 7,
      subtotal REAL NOT NULL DEFAULT 0, desconto REAL DEFAULT 0, total REAL NOT NULL DEFAULT 0,
      observacao TEXT, created_at TEXT NOT NULL, synced_at TEXT, sync_status TEXT DEFAULT 'pending'
    )`,
    `CREATE TABLE IF NOT EXISTS orcamento_itens (
      id TEXT PRIMARY KEY, orcamento_id TEXT NOT NULL,
      produto_id TEXT, produto_nome TEXT, produto_sku TEXT,
      quantidade REAL NOT NULL, preco_unitario REAL NOT NULL,
      desconto REAL DEFAULT 0, total REAL NOT NULL,
      FOREIGN KEY (orcamento_id) REFERENCES orcamentos(id)
    )`,
    'ALTER TABLE vendas ADD COLUMN cliente_nome TEXT',
    // Faltas e encomendas — espelha supabase-faltas-encomendas.sql.
    // Sem `tipo`, "o cliente perguntou" e "o cliente encomendou" viravam a
    // mesma linha, e a encomenda sumia dentro de uma lista genérica.
    'ALTER TABLE faltas ADD COLUMN tipo TEXT DEFAULT \'falta\'',
    'ALTER TABLE faltas ADD COLUMN prazo_desejado TEXT',
    'ALTER TABLE faltas ADD COLUMN preco_negociado REAL',
    'ALTER TABLE faltas ADD COLUMN quantidade_atendida REAL DEFAULT 0',
    'ALTER TABLE faltas ADD COLUMN terminal_id TEXT',
    // FASE 0.6C — a revisao CONFIRMADA pelo servidor. O cliente nunca a
    // incrementa: ele so guarda o que o servidor devolveu, para mandar como
    // `revisao_base` na proxima edicao. Nasce 0 = "o servidor ainda nao
    // conhece este orcamento".
    'ALTER TABLE orcamentos ADD COLUMN revisao_base INTEGER DEFAULT 0',
    // Conflito nao pode virar retry infinito nem sumir calado: vira estado
    // visivel, para alguem recarregar e refazer.
    'ALTER TABLE orcamentos ADD COLUMN conflito_em TEXT',
    // FASE 0.6C.1 — a chave da operacao em voo, PERSISTIDA antes da primeira
    // tentativa de rede. Nao e derivada na hora do envio: se fosse, um
    // timeout seguido de reinicio poderia remonta-la diferente. Nao-nula
    // significa "existe uma operacao ainda nao confirmada com esta chave".
    'ALTER TABLE orcamentos ADD COLUMN op_chave TEXT',
    // FASE 0.6C.6A — o vinculo orcamento <-> venda, que ate aqui so existia em
    // `window._orcamentoParaConverter`, memoria do renderer que sumia num F5.
    'ALTER TABLE vendas ADD COLUMN orcamento_id TEXT',
    'ALTER TABLE orcamentos ADD COLUMN venda_id TEXT',
    // A perdedora de uma corrida entre terminais nao pode ficar parecendo uma
    // venda que so nao subiu por falta de internet. Guarda o caso INTEIRO, em
    // JSON: quem ganhou, quando, e por que esta aqui.
    'ALTER TABLE vendas ADD COLUMN conflito_conversao TEXT',
    // PROTECAO LOCAL — e so isso que ela e.
    //
    // Impede duplo clique, retry local e crash/restart criarem DUAS vendas para
    // o mesmo orcamento NESTE terminal. Como ela vive dentro da transacao de
    // `vendas.registrar`, a violacao desfaz tambem o estoque e a movimentacao:
    // o segundo clique nao baixa nada.
    //
    // Ela NAO resolve dois terminais. Cada um tem seu SQLite, e o indice de um
    // nao enxerga o banco do outro: offline, A e B vao commitar os dois. A
    // arbitragem entre terminais e do Postgres, em `orcamentos.venda_id`.
    `CREATE UNIQUE INDEX IF NOT EXISTS vendas_orcamento_unico
       ON vendas (orcamento_id) WHERE orcamento_id IS NOT NULL`,
    // Endereçamento de estoque — só o endereço de picking (ou o de maior
    // quantidade) do produto no depósito deste terminal, pro vendedor achar
    // a mercadoria. Tabela pequena e substituída inteira a cada sync (ver
    // sync.js/syncDownEnderecos) — não precisa de upsert incremental porque
    // é só um espelho de leitura, nada grava aqui localmente.
    `CREATE TABLE IF NOT EXISTS produto_localizacao (
      produto_id TEXT PRIMARY KEY,
      codigo_legivel TEXT NOT NULL
    )`,
    // FASE 0.6D.3 — QUAL PROTOCOLO ESTA VENDA USA.
    //
    // Nulo = ainda não decidido. 'v1' = sincronização transacional.
    // 'legado' = o caminho de sempre.
    //
    // Por que PERSISTIR em vez de reler a flag a cada tentativa: a flag
    // controla QUAIS VENDAS NOVAS entram no protocolo novo. Se um retry
    // relesse a flag, uma venda que já tentou o v1 — e que pode ter
    // commitado no servidor sem a resposta chegar — voltaria pelo legado
    // depois de o administrador desligar a flag. Aí sim nasceria a
    // duplicata: o legado não conhece `pdv_venda_sync` e mandaria tudo de
    // novo. A decisão é tomada UMA vez, antes do primeiro byte remoto, e
    // vale para sempre naquela venda.
    'ALTER TABLE vendas ADD COLUMN sync_protocolo TEXT',

    // A parcela do cartao. Terminal que ja tem banco criado ganha a coluna
    // aqui; banco novo ja nasce com ela no CREATE TABLE acima. Padrao 1 —
    // nenhuma venda ja gravada muda de significado.
    'ALTER TABLE venda_pagamentos ADD COLUMN parcelas INTEGER NOT NULL DEFAULT 1',
  ];
  for (const sql of migrations) {
    try { db.exec(sql); } catch { /* coluna já existe */ }
  }

  // COMPRE JUNTO E SIMILARES — colunas aditivas.
  //
  // Explicitas, e nao no array de ALTER acima, por um motivo:
  // la o `catch` engole a falha. Uma coluna ausente aqui nao daria erro —
  // daria uma funcionalidade que simplesmente nunca aparece, sem nada a
  // investigar.
  const colunasDe = (t) => new Set(db.prepare(`PRAGMA table_info(${t})`).all().map(c => c.name));

  if (!colunasDe('produtos').has('grupo_similar')) {
    db.exec('ALTER TABLE produtos ADD COLUMN grupo_similar TEXT');
  }
  // Indice PARCIAL: quase nenhum dos 28.676 produtos tem grupo, e a consulta
  // so acontece com um rotulo em maos. Indexar as dezenas de milhares de
  // linhas nulas seria peso de escrita em todo sync por nada.
  db.exec('CREATE INDEX IF NOT EXISTS idx_produtos_grupo_similar ON produtos(grupo_similar) WHERE grupo_similar IS NOT NULL');

  // ETIQUETA DE BALANCA (1.27) — o codigo do produto na balanca (PLU). Mesmo
  // motivo do grupo_similar para ser explicito: sem a coluna, a etiqueta
  // simplesmente nunca acharia produto.
  if (!colunasDe('produtos').has('codigo_balanca')) {
    db.exec('ALTER TABLE produtos ADD COLUMN codigo_balanca INTEGER');
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_produtos_codigo_balanca ON produtos(codigo_balanca) WHERE codigo_balanca IS NOT NULL');

  // De onde veio o item: `compre_junto` quando o vendedor clicou na sugestao.
  // Null em tudo o que ja existe, que e a verdade — nao da para saber de
  // onde vieram os itens de antes, e inventar 'manual' seria afirmar isso.
  if (!colunasDe('venda_itens').has('origem_sugestao')) {
    db.exec('ALTER TABLE venda_itens ADD COLUMN origem_sugestao TEXT');
  }

  // 0.6D.3B: migration local aditiva. Não mascarar falha de disco/schema:
  // sem a coluna não é seguro iniciar uma nova tentativa V1.
  if (!colunasDe('vendas').has('sync_payload_v1')) {
    db.exec('ALTER TABLE vendas ADD COLUMN sync_payload_v1 TEXT');
  }

  limparProdutosBase44Legado();
  corrigirClientesRemoteIdBase44Legado();
  deduplicarClientesLocal();
}

// Máquinas que já tiveram o PDV Vargas (Base44) instalado antes deste app
// compartilham o mesmo arquivo de banco local — isso deixa produtos
// duplicados: a linha antiga (id do Base44, 24 caracteres hex, preço
// desatualizado) convivendo com a linha nova do Supabase (UUID, 36
// caracteres). O sync normal nunca limpa isso sozinho, porque só faz
// upsert por remote_id, nunca remove o que sobrou de outro sistema.
// Idempotente: depois da primeira limpeza não sobra nenhuma linha de
// 24 caracteres, então roda sem custo real nas próximas inicializações.
function limparProdutosBase44Legado() {
  const antigos = db.prepare(`SELECT id FROM produtos WHERE LENGTH(remote_id) = 24`).all();
  if (!antigos.length) return;

  const ids = antigos.map(a => a.id);
  const placeholders = ids.map(() => '?').join(',');
  const referenciados = new Set(
    db.prepare(`SELECT DISTINCT produto_id FROM venda_itens WHERE produto_id IN (${placeholders})`)
      .all(...ids)
      .map(r => r.produto_id)
  );

  const semHistorico = ids.filter(id => !referenciados.has(id));
  const comHistorico = ids.filter(id => referenciados.has(id));

  const delEstoque = db.prepare('DELETE FROM estoque WHERE produto_id = ?');
  const delProduto = db.prepare('DELETE FROM produtos WHERE id = ?');
  // Produto vendido antes (tem venda_itens local apontando pra ele) — não dá
  // pra apagar sem quebrar o histórico dessa venda, então só desativa.
  const desativarProduto = db.prepare('UPDATE produtos SET ativo = 0, disponivel_pdv = 0 WHERE id = ?');

  const limpar = db.transaction(() => {
    for (const id of semHistorico) { delEstoque.run(id); delProduto.run(id); }
    for (const id of comHistorico) { delEstoque.run(id); desativarProduto.run(id); }
  });
  limpar();

  console.log(`[DB] Limpeza catálogo legado Base44: ${semHistorico.length} removidos, ${comHistorico.length} desativados (histórico preservado)`);
}

// Mesma contaminação de limparProdutosBase44Legado(), só que em clientes:
// um remote_id herdado do Base44 (ObjectId de 24 caracteres hex) não é um
// UUID válido do Supabase. Diferente de produto, aqui não há linha
// duplicada pra limpar — é a MESMA linha do cliente, só que apontando pro
// sistema errado. Qualquer venda desse cliente falha pra sempre com
// "invalid input syntax for type uuid" (o valor nunca muda entre
// tentativas, então nunca destrava sozinho). Corrige limpando o remote_id
// e reenfileirando o cliente pra ser criado de novo no Supabase — o
// próximo sync ou venda desse cliente resolve um remote_id de verdade.
// Idempotente: depois da primeira correção não sobra remote_id de 24
// caracteres, então roda sem custo real nas próximas inicializações.
function corrigirClientesRemoteIdBase44Legado() {
  const antigos = db.prepare(`SELECT id, nome FROM clientes WHERE LENGTH(remote_id) = 24`).all();
  if (!antigos.length) return;

  const limparRemoteId = db.prepare(`UPDATE clientes SET remote_id = NULL, sync_status = 'pending' WHERE id = ?`);
  const enfileirar = db.prepare(`INSERT INTO sync_queue (id, entidade, operacao, payload, created_at) VALUES (?,?,?,?,?)`);
  const jaNaFila = db.prepare("SELECT id FROM sync_queue WHERE entidade='cliente' AND payload LIKE ? AND processado=0");

  const corrigir = db.transaction(() => {
    for (const c of antigos) {
      limparRemoteId.run(c.id);
      if (!jaNaFila.get(`%${c.id}%`)) {
        enfileirar.run(uuidv4(), 'cliente', 'create', JSON.stringify({ cliente_id: c.id }), new Date().toISOString());
      }
    }
  });
  corrigir();

  console.log(`[DB] Corrigidos ${antigos.length} clientes com remote_id herdado do Base44 (id inválido pro Supabase) — serão recriados no próximo sync`);
}

// clientes.upsertBatch() tinha um bug (corrigido nesta mesma versão) que
// nunca resolvia o id local existente ao receber clientes do Supabase —
// cada sync incremental gerava um id novo e, ao colidir com o UNIQUE de
// remote_id da linha antiga, o SQLite apagava a antiga e ficava com as
// duas soltas, uma órfã. Terminais que já sincronizaram clientes antes
// desta correção têm essas cópias na base local mesmo depois do bug
// parar de criar novas. Agrupa por (nome, telefone), mantém a linha com
// mais referência local (venda ou movimentação de crédito) — empate, a
// mais antiga — remapeia as referências das outras pra ela e apaga o
// resto. Idempotente: sem duplicata sobrando, não faz nada.
//
// Agrupava por (nome, telefone) — e era essa a brecha por onde a duplicata
// sobrevivia: a linha do cliente sem telefone ficava num grupo só dela,
// nunca era unificada, e como ela também não casava por remote_id acabava
// subindo pro Supabase como cadastro novo a cada limpeza de remote_id.
// Agora agrupa só por nome e separa dentro do grupo apenas quando os DOIS
// lados têm telefone e são diferentes (aí é gente diferente de verdade).
function deduplicarClientesLocal() {
  const todos = db.prepare('SELECT id, nome_lower, telefone FROM clientes ORDER BY rowid ASC').all();
  const porNome = {};
  for (const c of todos) {
    const nome = (c.nome_lower || '').replace(/\s+/g, ' ').trim();
    if (!nome) continue;
    (porNome[nome] = porNome[nome] || []).push(c);
  }

  // Dentro de um nome, junta quem tem o mesmo telefone; quem não tem
  // telefone entra no grupo que já existe (se houver um só) em vez de
  // virar grupo próprio.
  const grupos = [];
  for (const linhas of Object.values(porNome)) {
    const porTelefone = {};
    const semTelefone = [];
    for (const c of linhas) {
      const tel = (c.telefone || '').replace(/\D/g, '');
      if (tel) (porTelefone[tel] = porTelefone[tel] || []).push(c.id);
      else semTelefone.push(c.id);
    }
    const telefones = Object.keys(porTelefone);
    if (telefones.length === 1) {
      // Um telefone só no nome inteiro: as linhas sem telefone são o
      // mesmo cliente cadastrado às pressas. Junta tudo.
      grupos.push([...porTelefone[telefones[0]], ...semTelefone]);
    } else if (telefones.length === 0) {
      grupos.push(semTelefone);
    } else {
      // Vários telefones sob o mesmo nome: ambíguo. Une cada telefone
      // entre si e deixa as linhas sem telefone quietas — adivinhar aqui
      // fundiria pessoas diferentes, que é pior que uma cópia.
      telefones.forEach(t => grupos.push(porTelefone[t]));
    }
  }

  const duplicados = grupos.filter(ids => ids.length > 1);
  if (!duplicados.length) return;

  const contarRefs = db.prepare(`
    SELECT (SELECT COUNT(*) FROM vendas WHERE cliente_id = ?) +
           (SELECT COUNT(*) FROM credito_movimentacoes WHERE cliente_id = ?) AS refs
  `);
  const repointVendas = db.prepare('UPDATE vendas SET cliente_id = ? WHERE cliente_id = ?');
  const repointCredito = db.prepare('UPDATE credito_movimentacoes SET cliente_id = ? WHERE cliente_id = ?');
  const delCliente = db.prepare('DELETE FROM clientes WHERE id = ?');

  const pegarDados = db.prepare('SELECT id, remote_id, telefone, cpf_cnpj FROM clientes WHERE id = ?');
  const herdar = db.prepare('UPDATE clientes SET remote_id = ?, telefone = COALESCE(telefone, ?), cpf_cnpj = COALESCE(cpf_cnpj, ?) WHERE id = ?');

  let totalApagados = 0;
  const limpar = db.transaction(() => {
    for (const ids of duplicados) {
      let manter = ids[0], melhorRefs = -1;
      for (const id of ids) {
        const { refs } = contarRefs.get(id, id);
        if (refs > melhorRefs) { melhorRefs = refs; manter = id; }
      }

      // O vencedor herda o remote_id (e o telefone/CPF que só a cópia
      // tinha) antes das outras sumirem. Sem isso a linha que fica pode
      // ser justamente a que nunca foi ao Supabase, e o próximo sync a
      // recadastra lá como cliente novo — o vazamento que essa
      // deduplicação existe pra fechar. O remote_id da perdedora sai
      // primeiro porque a coluna é UNIQUE.
      const dadosManter = pegarDados.get(manter);
      let remoteIdFinal = dadosManter?.remote_id || null;
      let telefoneExtra = dadosManter?.telefone || null;
      let docExtra = dadosManter?.cpf_cnpj || null;
      for (const id of ids) {
        if (id === manter) continue;
        const d = pegarDados.get(id);
        if (!remoteIdFinal && d?.remote_id) remoteIdFinal = d.remote_id;
        if (!telefoneExtra && d?.telefone) telefoneExtra = d.telefone;
        if (!docExtra && d?.cpf_cnpj) docExtra = d.cpf_cnpj;
      }

      for (const id of ids) {
        if (id === manter) continue;
        repointVendas.run(manter, id);
        repointCredito.run(manter, id);
        delCliente.run(id);
        totalApagados++;
      }
      herdar.run(remoteIdFinal, telefoneExtra, docExtra, manter);
    }
  });
  limpar();

  console.log(`[DB] Deduplicação local de clientes: ${duplicados.length} grupos, ${totalApagados} linhas removidas (referências remapeadas pro registro mantido)`);
}

function createIndexes() {
  db.exec(`
    -- Índices críticos para busca de 14k produtos em <50ms
    CREATE INDEX IF NOT EXISTS idx_produtos_nome_lower ON produtos(nome_lower);
    CREATE INDEX IF NOT EXISTS idx_produtos_ean ON produtos(ean);
    CREATE INDEX IF NOT EXISTS idx_produtos_sku ON produtos(sku);
    CREATE INDEX IF NOT EXISTS idx_produtos_ativo ON produtos(ativo);
    CREATE INDEX IF NOT EXISTS idx_produtos_categoria ON produtos(categoria);

    -- Índices clientes
    CREATE INDEX IF NOT EXISTS idx_clientes_nome_lower ON clientes(nome_lower);
    CREATE INDEX IF NOT EXISTS idx_clientes_cpf ON clientes(cpf_cnpj);
    CREATE INDEX IF NOT EXISTS idx_creditos_cliente_id ON creditos_cliente(cliente_id);
    CREATE INDEX IF NOT EXISTS idx_creditos_status ON creditos_cliente(status);

    -- Índices estoque
    CREATE INDEX IF NOT EXISTS idx_estoque_produto ON estoque(produto_id);

    -- Índices vendas
    CREATE INDEX IF NOT EXISTS idx_vendas_created ON vendas(created_at);
    CREATE INDEX IF NOT EXISTS idx_vendas_sync ON vendas(sync_status);
    CREATE INDEX IF NOT EXISTS idx_vendas_cliente ON vendas(cliente_id);

    -- Fila sync
    CREATE INDEX IF NOT EXISTS idx_queue_processado ON sync_queue(processado);
  `);
}

// ─── PRODUTOS ─────────────────────────────────────────────────────
const produtos = {
  // Busca full-text otimizada — retorna max 100 resultados
  buscar(query) {
    // Apenas produtos ativos E disponíveis no PDV
    const filtroBase = 'p.ativo = 1 AND p.disponivel_pdv = 1';

    if (!query || query.trim() === '') {
      return db.prepare(`
        SELECT p.*, e.quantidade as estoque, pl.codigo_legivel as localizacao
        FROM produtos p
        LEFT JOIN estoque e ON e.produto_id = p.id
        LEFT JOIN produto_localizacao pl ON pl.produto_id = p.id
        WHERE ${filtroBase}
        ORDER BY p.nome LIMIT 100
      `).all();
    }
    const q = query.trim().toLowerCase();
    // Busca por EAN primeiro (digitação de código de barras)
    if (/^\d{8,14}$/.test(query.trim())) {
      const byEan = db.prepare(`
        SELECT p.*, e.quantidade as estoque, pl.codigo_legivel as localizacao
        FROM produtos p
        LEFT JOIN estoque e ON e.produto_id = p.id
        LEFT JOIN produto_localizacao pl ON pl.produto_id = p.id
        WHERE p.ean = ? AND ${filtroBase} LIMIT 1
      `).get(query.trim());
      if (byEan) return [byEan];
    }
    // Quebrar em palavras e exigir que o nome contenha TODAS elas
    const palavras = q.split(/\s+/).filter(Boolean);

    if (palavras.length <= 1) {
      return db.prepare(`
        SELECT p.*, e.quantidade as estoque, pl.codigo_legivel as localizacao
        FROM produtos p
        LEFT JOIN estoque e ON e.produto_id = p.id
        LEFT JOIN produto_localizacao pl ON pl.produto_id = p.id
        WHERE ${filtroBase} AND (
          p.nome_lower LIKE ? OR
          p.sku LIKE ? OR
          p.ean LIKE ? OR
          p.marca LIKE ?
        )
        ORDER BY
          CASE WHEN p.nome_lower LIKE ? THEN 0 ELSE 1 END,
          p.nome
        LIMIT 100
      `).all(`%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`, `${q}%`);
    }

    // Busca multi-palavra: monta condição AND para cada palavra no nome
    // Cada palavra no NOME ou na MARCA. Antes so o nome contava, e por isso
    // "cabo philips" nao achava nada: exigia as duas palavras no nome. Marca
    // e parte de como o vendedor nomeia o produto no balcao.
    const nomeConditions = palavras.map(() => `(p.nome_lower LIKE ? OR LOWER(p.marca) LIKE ?)`).join(' AND ');
    const nomeParams = palavras.flatMap(p => [`%${p}%`, `%${p}%`]);

    const sql = `
      SELECT p.*, e.quantidade as estoque, pl.codigo_legivel as localizacao
      FROM produtos p
      LEFT JOIN estoque e ON e.produto_id = p.id
      LEFT JOIN produto_localizacao pl ON pl.produto_id = p.id
      WHERE ${filtroBase} AND (
        (${nomeConditions}) OR
        p.sku LIKE ? OR
        p.ean LIKE ?
      )
      ORDER BY
        CASE WHEN p.nome_lower LIKE ? THEN 0 ELSE 1 END,
        p.nome
      LIMIT 100
    `;
    return db.prepare(sql).all(...nomeParams, `%${q}%`, `%${q}%`, `${palavras[0]}%`);
  },

  // OS SIMILARES DE UM PRODUTO — as outras marcas do mesmo item.
  //
  // Do maior estoque para o menor: o vendedor atende mais rapido oferecendo
  // o que esta na prateleira. Sem estoque continua na lista, no fim, porque
  // pode haver encomenda ou o cadastro estar atrasado.
  //
  // DIVERGE DO WEB NUM PONTO, de proposito: la o filtro é so `ativo`. Aqui
  // entra tambem `disponivel_pdv`, o mesmo de `buscar`. Mostrar no modal uma
  // marca que a busca desta mesma tela nunca devolveria seria oferecer o que
  // este balcao nao vende.
  similares(grupo, limite = 30) {
    const g = normalizarGrupoSimilar(grupo);
    if (!g) return [];
    return db.prepare(`
      SELECT p.*, e.quantidade as estoque, pl.codigo_legivel as localizacao
      FROM produtos p
      LEFT JOIN estoque e ON e.produto_id = p.id
      LEFT JOIN produto_localizacao pl ON pl.produto_id = p.id
      WHERE p.ativo = 1 AND p.disponivel_pdv = 1 AND p.grupo_similar = ?
      ORDER BY COALESCE(e.quantidade, 0) DESC, p.nome
      LIMIT ?
    `).all(g, limite);
  },

  // CATALOGO LOCAL POR LISTA DE IDS.
  //
  // A rota do Compre Junto devolve so `produto_id`, de proposito: nome, preco,
  // promocao e estoque saem daqui, com a mesma regra do resto do carrinho. Se
  // viessem do servidor, a mesma tela teria duas fontes de preco.
  //
  // `remote_id` e nao `id`: o servidor fala em uuid do Supabase; o id local é
  // outro. Confundir os dois devolveria lista vazia sem erro nenhum.
  // Por id LOCAL. O orcamento guarda o id local nos itens, e a negociacao
  // precisa de custo e preco cheio para calcular margem e promocao — nenhum
  // dos dois viaja no item, nem no carrinho nem no documento salvo.
  porIds(ids) {
    const lista = [...new Set((ids || []).filter(Boolean))];
    if (lista.length === 0) return [];
    const marcas = lista.map(() => '?').join(',');
    return db.prepare(`
      SELECT id, remote_id, nome, preco_venda, preco_custo, unidade,
             preco_promocional, promocao_ativa, promocao_inicio, promocao_fim
      FROM produtos WHERE id IN (${marcas})
    `).all(...lista);
  },

  porRemoteIds(remoteIds) {
    const ids = [...new Set((remoteIds || []).filter(Boolean))];
    if (ids.length === 0) return [];
    const marcas = ids.map(() => '?').join(',');
    return db.prepare(`
      SELECT p.*, e.quantidade as estoque, pl.codigo_legivel as localizacao
      FROM produtos p
      LEFT JOIN estoque e ON e.produto_id = p.id
      LEFT JOIN produto_localizacao pl ON pl.produto_id = p.id
      WHERE p.remote_id IN (${marcas}) AND p.ativo = 1 AND p.disponivel_pdv = 1
    `).all(...ids);
  },

  // ── Botões de produto do caixa simples (plano Básico, 1.29) ─────────
  //
  // O que aparece na grade de botões. "Meus botões" é a lista que o dono
  // escolheu (ids locais, na ordem dele) completada pelos mais vendidos
  // deste terminal nos últimos 30 dias, até `limite`. Os grupos são as
  // categorias com mais produtos. Tudo do SQLite: funciona sem internet.
  botoesCaixa(fixados = [], limite = 24) {
    const base = `SELECT p.*, e.quantidade as estoque, pl.codigo_legivel as localizacao
      FROM produtos p
      LEFT JOIN estoque e ON e.produto_id = p.id
      LEFT JOIN produto_localizacao pl ON pl.produto_id = p.id`;
    const ativos = 'p.ativo = 1 AND p.disponivel_pdv = 1';
    const ids = (Array.isArray(fixados) ? fixados : []).filter(x => typeof x === 'string').slice(0, limite);
    const escolhidos = [];
    if (ids.length) {
      const linhas = db.prepare(`${base} WHERE ${ativos} AND p.id IN (${ids.map(() => '?').join(',')})`).all(...ids);
      const porId = new Map(linhas.map(l => [l.id, l]));
      for (const id of ids) if (porId.has(id)) escolhidos.push({ ...porId.get(id), fixado: 1 });
    }
    const desde = new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString();
    const vendidos = db.prepare(`${base}
      JOIN (SELECT vi.produto_id, COUNT(*) AS vezes FROM venda_itens vi
              JOIN vendas v ON v.id = vi.venda_id
             WHERE v.created_at >= ? AND v.status != 'cancelada' AND vi.quantidade > 0
             GROUP BY vi.produto_id) mv ON mv.produto_id = p.id
      WHERE ${ativos}
      ORDER BY mv.vezes DESC, p.nome
      LIMIT ?`).all(desde, limite + ids.length);
    const ja = new Set(escolhidos.map(p => p.id));
    const meus = escolhidos.concat(vendidos.filter(p => !ja.has(p.id))).slice(0, limite);
    const grupos = db.prepare(`SELECT p.categoria AS nome, COUNT(*) AS n FROM produtos p
      WHERE ${ativos} AND p.categoria IS NOT NULL AND TRIM(p.categoria) != ''
      GROUP BY p.categoria ORDER BY n DESC, p.categoria LIMIT 8`).all().map(g => g.nome);
    return { meus, grupos };
  },

  daCategoria(categoria, limite = 24) {
    return db.prepare(`
      SELECT p.*, e.quantidade as estoque, pl.codigo_legivel as localizacao
      FROM produtos p
      LEFT JOIN estoque e ON e.produto_id = p.id
      LEFT JOIN produto_localizacao pl ON pl.produto_id = p.id
      WHERE p.ativo = 1 AND p.disponivel_pdv = 1 AND p.categoria = ?
      ORDER BY p.nome LIMIT ?
    `).all(String(categoria || ''), limite);
  },

  getById(id) {
    return db.prepare(`
      SELECT p.*, e.quantidade as estoque, e.quantidade_minima, pl.codigo_legivel as localizacao
      FROM produtos p
      LEFT JOIN estoque e ON e.produto_id = p.id
      LEFT JOIN produto_localizacao pl ON pl.produto_id = p.id
      WHERE p.id = ?
    `).get(id);
  },

  // ETIQUETA DE BALANCA (1.27). O codigo bipado nao e de produto nenhum, mas
  // carrega o codigo na balanca (PLU) e o preco (ou peso) da embalagem.
  //
  //   null                       → nao e etiqueta (ou e EAN de um produto):
  //                                a busca normal segue
  //   { leitura, produto: null } → e etiqueta, mas nenhum produto ativo tem
  //                                esse codigo na balanca
  //   { leitura, produto, quantidade }
  //
  // O EAN exato vem antes de proposito — codigo interno tambem comeca com 2.
  porEtiquetaBalanca(codigo, cfg) {
    const c = String(codigo ?? '').trim();
    const leitura = lerEtiquetaBalanca(c, cfg);
    if (!leitura) return null;
    const filtroBase = 'p.ativo = 1 AND p.disponivel_pdv = 1';
    const temEan = db.prepare(`SELECT 1 FROM produtos p WHERE p.ean = ? AND ${filtroBase} LIMIT 1`).get(c);
    if (temEan) return null;
    const produto = db.prepare(`
      SELECT p.*, e.quantidade as estoque, pl.codigo_legivel as localizacao
      FROM produtos p
      LEFT JOIN estoque e ON e.produto_id = p.id
      LEFT JOIN produto_localizacao pl ON pl.produto_id = p.id
      WHERE p.codigo_balanca = ? AND ${filtroBase} LIMIT 1
    `).get(leitura.plu) || null;
    return {
      leitura,
      produto,
      quantidade: produto ? quantidadeDaEtiqueta(leitura, produto.preco_venda) : null,
    };
  },

  getByEan(ean) {
    return db.prepare(`
      SELECT p.*, e.quantidade as estoque, pl.codigo_legivel as localizacao
      FROM produtos p
      LEFT JOIN estoque e ON e.produto_id = p.id
      LEFT JOIN produto_localizacao pl ON pl.produto_id = p.id
      WHERE p.ean = ? AND p.ativo = 1 LIMIT 1
    `).get(ean);
  },

  // Busca para tela de gestão — inclui produtos fora do PDV
  buscarGestao(query) {
    const filtro = 'p.ativo = 1';
    if (!query || query.trim() === '') {
      return db.prepare(`
        SELECT p.*, e.quantidade as estoque
        FROM produtos p
        LEFT JOIN estoque e ON e.produto_id = p.id
        WHERE ${filtro}
        ORDER BY p.nome LIMIT 500
      `).all();
    }
    const q = query.trim().toLowerCase();
    const palavras = q.split(/\s+/).filter(Boolean);
    if (palavras.length <= 1) {
      return db.prepare(`
        SELECT p.*, e.quantidade as estoque
        FROM produtos p
        LEFT JOIN estoque e ON e.produto_id = p.id
        WHERE ${filtro} AND (p.nome_lower LIKE ? OR p.sku LIKE ? OR p.ean LIKE ? OR p.marca LIKE ?)
        ORDER BY CASE WHEN p.nome_lower LIKE ? THEN 0 ELSE 1 END, p.nome LIMIT 500
      `).all(`%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`, `${q}%`);
    }
    const conds = palavras.map(() => `p.nome_lower LIKE ?`).join(' AND ');
    const params = palavras.map(w => `%${w}%`);
    return db.prepare(`
      SELECT p.*, e.quantidade as estoque
      FROM produtos p
      LEFT JOIN estoque e ON e.produto_id = p.id
      WHERE ${filtro} AND ${conds}
      ORDER BY p.nome LIMIT 500
    `).all(...params);
  },

  total() {
    return db.prepare('SELECT COUNT(*) as total FROM produtos WHERE ativo = 1').get().total;
  },

  salvar(produto) {
    const id = produto.id || uuidv4();
    const now = new Date().toISOString();
    db.prepare(`
      INSERT OR REPLACE INTO produtos
      (id, remote_id, nome, nome_lower, sku, ean, preco_venda, preco_custo,
       unidade, categoria, marca, foto_url, ativo, permite_fracao, updated_at, sync_status)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      id, produto.remote_id || null,
      produto.nome, produto.nome?.toLowerCase(),
      produto.sku || null, produto.ean || null,
      produto.preco_venda || 0, produto.preco_custo || 0,
      produto.unidade || 'UN', produto.categoria || null,
      produto.marca || null, produto.foto_url || null,
      produto.ativo !== false ? 1 : 0,
      produto.permite_fracao ? 1 : 0,
      now, 'pending'
    );
    return id;
  },

  atualizar(id, dados) {
    const sets = Object.keys(dados).map(k => `${k} = ?`).join(', ');
    const vals = Object.values(dados);
    if (dados.nome) { vals.push(dados.nome.toLowerCase()); }
    db.prepare(`UPDATE produtos SET ${sets}${dados.nome ? ', nome_lower = ?' : ''}, updated_at = ?, sync_status = 'pending' WHERE id = ?`)
      .run(...vals, new Date().toISOString(), id);
    return true;
  },

  // Upsert em lote para sync
  upsertBatch(lista) {
    const stmtInsert = db.prepare(`
      INSERT OR IGNORE INTO produtos
      (id, remote_id, nome, nome_lower, sku, ean, preco_venda, preco_custo,
       unidade, categoria, marca, foto_url, ativo, disponivel_pdv, permite_fracao,
       ncm, cfop, icms_cst, icms_origem, pis_cst, cofins_cst, tags,
       preco_promocional, promocao_ativa, promocao_inicio, promocao_fim, grupo_similar,
       codigo_balanca, updated_at, synced_at, sync_status)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `);
    // UPDATE que preserva campos fiscais locais quando pendentes
    const stmtUpdate = db.prepare(`
      UPDATE produtos SET
        nome = ?, nome_lower = ?, sku = ?, ean = ?,
        preco_venda = ?, preco_custo = ?, unidade = ?,
        categoria = ?, marca = ?, foto_url = ?,
        ativo = ?, disponivel_pdv = ?, permite_fracao = ?,
        ncm        = CASE WHEN sync_status = 'pending' THEN ncm        ELSE ? END,
        cfop       = CASE WHEN sync_status = 'pending' THEN cfop       ELSE ? END,
        icms_cst   = CASE WHEN sync_status = 'pending' THEN icms_cst   ELSE ? END,
        icms_origem= CASE WHEN sync_status = 'pending' THEN icms_origem ELSE ? END,
        pis_cst    = CASE WHEN sync_status = 'pending' THEN pis_cst    ELSE ? END,
        cofins_cst = CASE WHEN sync_status = 'pending' THEN cofins_cst ELSE ? END,
        tags       = ?,
        preco_promocional = ?, promocao_ativa = ?, promocao_inicio = ?, promocao_fim = ?,
        grupo_similar = ?,
        codigo_balanca = ?,
        updated_at = ?, synced_at = ?,
        sync_status = CASE WHEN sync_status = 'pending' THEN 'pending' ELSE 'synced' END
      WHERE remote_id = ?
    `);
    const stmtEst = db.prepare(`
      INSERT OR REPLACE INTO estoque (id, produto_id, quantidade, quantidade_minima, updated_at)
      VALUES (
        COALESCE((SELECT id FROM estoque WHERE produto_id = ?), ?),
        ?, ?, ?, ?
      )
    `);
    const stmtGetId = db.prepare('SELECT id FROM produtos WHERE remote_id = ?');

    const transaction = db.transaction((items) => {
      for (const p of items) {
        const existing = stmtGetId.get(p.id);
        const localId = existing?.id || uuidv4();
        const now = new Date().toISOString();
        const ncm     = p.ncm       || null;
        const cfop    = p.cfop      || null;
        const icmsCst = p.icms_cst  || null;
        const icmsOri = p.icms_origem !== undefined ? p.icms_origem : 0;
        const pisCst  = p.pis_cst   || null;
        const cofCst  = p.cofins_cst|| null;
        const tagsJson = JSON.stringify(Array.isArray(p.tags) ? p.tags : []);
        const precoPromo = p.preco_promocional != null ? Number(p.preco_promocional) : null;
        const promoAtiva = p.promocao_ativa ? 1 : 0;
        const promoInicio = p.promocao_inicio || null;
        const promoFim = p.promocao_fim || null;
        // Rotulo canonico, mesma regra de normalizarGrupoSimilar do web: um
        // espaco a mais digitado no cadastro nao pode separar o produto dos
        // seus similares sem ninguem perceber.
        const grupoSimilar = normalizarGrupoSimilar(p.grupo_similar);
        const codigoBalanca = normalizarCodigoBalanca(p.codigo_balanca);

        stmtInsert.run(
          localId, p.id,
          p.nome, p.nome?.toLowerCase(),
          p.sku || null, p.ean || null,
          p.preco_venda || 0, p.preco_custo || 0,
          p.unidade || 'UN', p.categoria || null,
          p.marca || null, p.foto_url || null,
          p.ativo !== false ? 1 : 0,
          p.disponivel_pdv !== false ? 1 : 0,
          p.permite_fracao ? 1 : 0,
          ncm, cfop, icmsCst, icmsOri, pisCst, cofCst, tagsJson,
          precoPromo, promoAtiva, promoInicio, promoFim, grupoSimilar,
          codigoBalanca, p.updated_at || now, now, 'synced'
        );

        stmtUpdate.run(
          p.nome, p.nome?.toLowerCase(),
          p.sku || null, p.ean || null,
          p.preco_venda || 0, p.preco_custo || 0,
          p.unidade || 'UN', p.categoria || null,
          p.marca || null, p.foto_url || null,
          p.ativo !== false ? 1 : 0,
          p.disponivel_pdv !== false ? 1 : 0,
          p.permite_fracao ? 1 : 0,
          ncm, cfop, icmsCst, icmsOri, pisCst, cofCst, tagsJson,
          precoPromo, promoAtiva, promoInicio, promoFim, grupoSimilar,
          codigoBalanca,
          p.updated_at || now, now,
          p.id
        );

        if (p.estoque !== undefined && p.estoque !== null) {
          const pid = stmtGetId.get(p.id)?.id || localId;
          stmtEst.run(pid, uuidv4(), pid, p.estoque, p.estoque_minimo || 0, now);
        }
      }
    });
    transaction(lista);
  },

  // Produtos com a tag de destaque (ex: "NOVIDADE") — carrossel da Tela do
  // Cliente enquanto ociosa. tags é armazenado como JSON local; o LIKE
  // busca a string exata entre aspas, então "NOVO" não confunde com "NOVIDADE".
  //
  // (1.28) Sem estoque fica de fora, a não ser que a gestão marque
  // "Mostrar produtos sem estoque na tela do cliente" (Configurações → PDV).
  // Vitrine do que não dá para vender só gera "tem esse?" — "acabou".
  // Soma por depósito: o estoque local tem uma linha por depósito.
  //
  // Produto sem foto aparece (ícone no lugar da imagem), a não ser que a
  // gestão desmarque "Mostrar produtos sem foto".
  destaque(tag, limite = 20, mostrarSemEstoque = false, mostrarSemFoto = true) {
    if (!tag) return [];
    const filtroEstoque = mostrarSemEstoque
      ? ''
      : 'AND (SELECT COALESCE(SUM(e.quantidade), 0) FROM estoque e WHERE e.produto_id = produtos.id) > 0';
    const filtroFoto = mostrarSemFoto ? '' : "AND COALESCE(TRIM(foto_url), '') <> ''";
    return db.prepare(`
      SELECT nome, sku, preco_venda, foto_url
      FROM produtos
      WHERE ativo = 1 AND disponivel_pdv = 1 AND tags LIKE ?
        ${filtroEstoque}
        ${filtroFoto}
      ORDER BY updated_at DESC LIMIT ?
    `).all(`%"${tag}"%`, limite);
  },
};

// ─── CLIENTES ─────────────────────────────────────────────────────
const clientes = {
  buscar(query) {
    if (!query) return db.prepare('SELECT * FROM clientes ORDER BY nome LIMIT 50').all();
    const q = query.toLowerCase();
    return db.prepare(`
      SELECT * FROM clientes
      WHERE nome_lower LIKE ? OR cpf_cnpj LIKE ? OR telefone LIKE ?
      ORDER BY nome LIMIT 50
    `).all(`%${q}%`, `%${q}%`, `%${q}%`);
  },

  getById(id) {
    return db.prepare('SELECT * FROM clientes WHERE id = ?').get(id);
  },

  getCredito(clienteId) {
    const cliente = db.prepare('SELECT limite_credito, saldo_credito FROM clientes WHERE id = ?').get(clienteId);
    const movs = db.prepare('SELECT * FROM credito_movimentacoes WHERE cliente_id = ? ORDER BY created_at DESC LIMIT 20').all(clienteId);
    return { ...cliente, movimentacoes: movs };
  },

  // Cadastro novo que já existe: o operador não acha o cliente na busca
  // (digitou o nome com acento diferente, ou o cadastro veio sem
  // telefone) e cadastra de novo. Isso nascia como uma segunda linha
  // local e, no sync, virava um segundo cadastro no sistema web. Aqui a
  // linha existente é REAPROVEITADA — o cadastro vira uma atualização, e
  // o que o operador acabou de digitar completa o que faltava.
  //
  // Só reaproveita quando nada desmente: telefone e CPF iguais, ou um dos
  // lados vazio. Mesmo critério do Supabase (impedir_cliente_duplicado)
  // e do api.registrarCliente — os três precisam concordar.
  _acharEquivalente(cliente) {
    const soDigitos = v => (v || '').replace(/\D/g, '');
    const nomeLower = cliente.nome?.replace(/\s+/g, ' ').trim().toLowerCase();
    if (!nomeLower) return null;
    const tel = soDigitos(cliente.telefone);
    const doc = soDigitos(cliente.cpf_cnpj);

    if (doc) {
      const porDoc = db.prepare(
        "SELECT * FROM clientes WHERE cpf_cnpj IS NOT NULL AND replace(replace(replace(replace(cpf_cnpj,'.',''),'-',''),'/',''),' ','') = ? LIMIT 1"
      ).get(doc);
      if (porDoc) return porDoc;
    }

    const candidatos = db.prepare('SELECT * FROM clientes WHERE nome_lower = ?').all(nomeLower);
    return candidatos.find(c => {
      const t = soDigitos(c.telefone), d = soDigitos(c.cpf_cnpj);
      if (tel && t && tel !== t) return false;
      if (doc && d && doc !== d) return false;
      return true;
    }) || null;
  },

  salvar(cliente) {
    // Num cadastro novo (sem id), reaproveita a linha equivalente se ela
    // já estiver aqui, em vez de abrir outra.
    if (!cliente.id) {
      const equivalente = clientes._acharEquivalente(cliente);
      if (equivalente) {
        cliente = {
          ...cliente,
          id: equivalente.id,
          telefone: cliente.telefone || equivalente.telefone,
          cpf_cnpj: cliente.cpf_cnpj || equivalente.cpf_cnpj,
          email: cliente.email || equivalente.email,
          limite_credito: cliente.limite_credito ?? equivalente.limite_credito,
          saldo_credito: cliente.saldo_credito ?? equivalente.saldo_credito,
          saldo_devedor: cliente.saldo_devedor ?? equivalente.saldo_devedor,
          status_credito: cliente.status_credito || equivalente.status_credito,
          permite_carteira: cliente.permite_carteira ?? equivalente.permite_carteira,
        };
        console.log(`[DB] Cliente "${cliente.nome}" já existia localmente (${equivalente.id}) — cadastro tratado como atualização`);
      }
    }

    const id = cliente.id || uuidv4();
    const existente = cliente.id
      ? db.prepare('SELECT remote_id FROM clientes WHERE id = ?').get(cliente.id)
      : null;
    const remoteId = cliente.remote_id || existente?.remote_id || null;

    db.prepare(`
      INSERT OR REPLACE INTO clientes
      (id, remote_id, nome, nome_lower, cpf_cnpj, telefone, email, limite_credito, saldo_credito,
       saldo_devedor, status_credito, permite_carteira, updated_at, sync_status)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      id, remoteId,
      cliente.nome, cliente.nome?.toLowerCase(),
      cliente.cpf_cnpj || null, cliente.telefone || null, cliente.email || null,
      cliente.limite_credito || 0, cliente.saldo_credito || 0,
      cliente.saldo_devedor || 0, cliente.status_credito || 'liberado', cliente.permite_carteira ? 1 : 0,
      new Date().toISOString(), remoteId ? 'synced' : 'pending'
    );

    // Agendar upload para Base44 se ainda não tem remote_id
    if (!remoteId) {
      const jaNaFila = db.prepare(
        "SELECT id FROM sync_queue WHERE entidade='cliente' AND payload LIKE ? AND processado=0"
      ).get(`%${id}%`);
      if (!jaNaFila) {
        db.prepare(`INSERT INTO sync_queue (id, entidade, operacao, payload, created_at) VALUES (?,?,?,?,?)`)
          .run(uuidv4(), 'cliente', 'create', JSON.stringify({ cliente_id: id }), new Date().toISOString());
      }
    }

    return id;
  },

  upsertBatch(lista) {
    const stmt = db.prepare(`
      INSERT OR REPLACE INTO clientes
      (id, remote_id, nome, nome_lower, cpf_cnpj, telefone, whatsapp, email,
       cep, logradouro, numero, complemento, bairro, cidade, estado, referencia, obs_entrega,
       limite_credito, saldo_credito, saldo_devedor, status_credito, permite_carteira,
       updated_at, synced_at, sync_status)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `);
    // remote_id é UNIQUE na tabela local — sem resolver o id local
    // existente (por remote_id) antes do INSERT OR REPLACE, cada rodada de
    // sync gerava um id novo aleatório; ao colidir com o UNIQUE de
    // remote_id da linha antiga, o SQLite apagava essa linha em vez de
    // atualizá-la, órfão de qualquer venda/referência que apontava pro id
    // local antigo. Mesmo padrão de resolução já usado em produtos.upsertBatch.
    const stmtGetId = db.prepare('SELECT id FROM clientes WHERE remote_id = ?');
    // Segundo nível de resolução, por nome+telefone: cobre o terminal que
    // já tinha uma linha local desse cliente com um remote_id desatualizado
    // (ex: sobrou de uma limpeza de duplicatas feita direto no Supabase,
    // onde o sobrevivente escolhido lá não é o mesmo que sobrou localmente)
    // — sem isso, essa linha nunca é encontrada por remote_id e o próximo
    // sync completo cria uma segunda linha local pro mesmo cliente.
    // Telefone IGUAL era exigência demais: o terminal que tem a linha do
    // cliente sem telefone (cadastro rápido no balcão) não casava com a
    // linha remota que tem telefone, e o sync criava uma SEGUNDA linha
    // local pro mesmo cliente — a semente da duplicata que depois subia
    // pro Supabase como cadastro novo. Casa quando o telefone bate OU
    // quando um dos lados está vazio; telefone diferente nos dois lados
    // continua sendo gente diferente.
    const stmtGetIdPorNome = db.prepare(
      "SELECT id, telefone FROM clientes WHERE nome_lower = ?"
    );
    const soDigitos = v => (v || '').replace(/\D/g, '');
    const acharPorNome = (nomeLower, telefone) => {
      const tel = soDigitos(telefone);
      const candidatos = stmtGetIdPorNome.all(nomeLower);
      const exato = candidatos.find(c => soDigitos(c.telefone) === tel);
      if (exato) return exato;
      return candidatos.find(c => !soDigitos(c.telefone) || !tel);
    };
    const t = db.transaction(items => {
      for (const c of items) {
        const nomeLower = c.nome?.toLowerCase() || null;
        const telefone = c.telefone || null;
        const localId = stmtGetId.get(c.id)?.id
          || acharPorNome(nomeLower, telefone)?.id
          || uuidv4();
        stmt.run(
          localId, c.id, c.nome, c.nome?.toLowerCase(),
          c.cpf_cnpj || null, c.telefone || null, c.whatsapp || null, c.email || null,
          c.cep || null, c.logradouro || null, c.numero || null, c.complemento || null,
          c.bairro || null, c.cidade || null, c.estado || null, c.referencia || null, c.obs_entrega || null,
          c.limite_credito || 0, c.saldo_credito || 0,
          c.saldo_devedor || 0, c.status_credito || 'liberado', c.permite_carteira ? 1 : 0,
          c.updated_at || new Date().toISOString(), new Date().toISOString(), 'synced'
        );
      }
    });
    t(lista);
  },

  // Segue a unificação feita no sistema web. Recebe [{id, mesclado_em}] e
  // aponta a linha local do cadastro que virou cópia para o remote_id do
  // sobrevivente. Sem isso o terminal fica com o id de um cliente morto:
  // não dá erro (o banco redireciona a venda por gatilho), mas o cadastro
  // local nunca mais recebe atualização, e é dessa linha esquecida que
  // nasce a próxima cópia.
  //
  // Se as DUAS linhas existem aqui — a da cópia e a do sobrevivente — a da
  // cópia é apagada e suas referências passam pro sobrevivente, senão
  // sobrariam duas fichas do mesmo cliente na busca do balcão.
  aplicarMesclagens(pares) {
    if (!pares?.length) return 0;
    const porRemote = db.prepare('SELECT id FROM clientes WHERE remote_id = ?');
    const trocarRemote = db.prepare("UPDATE clientes SET remote_id = ?, sync_status = 'synced' WHERE id = ?");
    const repointVendas = db.prepare('UPDATE vendas SET cliente_id = ? WHERE cliente_id = ?');
    const repointCredito = db.prepare('UPDATE credito_movimentacoes SET cliente_id = ? WHERE cliente_id = ?');
    const apagar = db.prepare('DELETE FROM clientes WHERE id = ?');

    let aplicadas = 0;
    const rodar = db.transaction(() => {
      for (const { id: copiaRemote, mesclado_em: vivoRemote } of pares) {
        const copia = porRemote.get(copiaRemote);
        if (!copia) continue;                       // terminal nunca viu essa cópia
        const vivo = porRemote.get(vivoRemote);

        if (!vivo) {
          // Só a cópia existe aqui: reaproveita a linha, trocando o id.
          trocarRemote.run(vivoRemote, copia.id);
        } else if (vivo.id !== copia.id) {
          repointVendas.run(vivo.id, copia.id);
          repointCredito.run(vivo.id, copia.id);
          apagar.run(copia.id);
        }
        aplicadas++;
      }
    });
    rodar();
    if (aplicadas) console.log(`[DB] Unificações do sistema web aplicadas localmente: ${aplicadas}`);
    return aplicadas;
  },

  // id é o id LOCAL do cliente — não remote_id. Um cliente recém-cadastrado
  // na mesma venda (tela de entrega pede endereço logo após cadastrar)
  // ainda não tem remote_id nesse momento (registro no Supabase acontece
  // depois, em background); casar por remote_id aqui fazia essa atualização
  // não bater em linha nenhuma, local nem remota — endereço se perdia toda
  // vez que era um cliente novo. sync_status='pending' + fila garantem que
  // o Supabase recebe o endereço assim que o cliente tiver um remote_id.
  atualizarEndereco(id, dados) {
    const campos = ['telefone','whatsapp','cep','logradouro','numero','complemento','bairro','cidade','estado','referencia','obs_entrega'];
    const sets = campos.filter(c => dados[c]).map(c => `${c} = ?`).join(', ');
    const vals = campos.filter(c => dados[c]).map(c => dados[c]);
    if (!sets) return;
    vals.push(id);
    db.prepare(`UPDATE clientes SET ${sets}, sync_status = 'pending' WHERE id = ?`).run(...vals);

    const jaNaFila = db.prepare(
      "SELECT id FROM sync_queue WHERE entidade='cliente' AND operacao='update_endereco' AND payload LIKE ? AND processado=0"
    ).get(`%${id}%`);
    if (!jaNaFila) {
      db.prepare(`INSERT INTO sync_queue (id, entidade, operacao, payload, created_at) VALUES (?,?,?,?,?)`)
        .run(uuidv4(), 'cliente', 'update_endereco', JSON.stringify({ cliente_id: id }), new Date().toISOString());
    }
  }
};

// ─── VENDEDORES ───────────────────────────────────────────────────
const vendedores = {
  upsertBatch(lista) {
    const stmt = db.prepare(`
      INSERT OR REPLACE INTO vendedores (id, codigo, nome, comissao, ativo, updated_date)
      VALUES (?,?,?,?,?,?)
    `);
    const t = db.transaction(items => {
      for (const v of items) {
        stmt.run(v.id, v.codigo, v.nome, v.comissao || 0, v.ativo !== false ? 1 : 0, v.updated_date || null);
      }
    });
    t(lista);
  },

  getByCodigo(codigo) {
    return db.prepare('SELECT * FROM vendedores WHERE codigo = ? AND ativo = 1').get(codigo);
  },

  listar() {
    return db.prepare('SELECT * FROM vendedores WHERE ativo = 1 ORDER BY nome').all();
  }
};

// ─── CONTAS A RECEBER (Fiado / Carteira) ─────────────────────────
const contasReceber = {
  limparTodos() {
    db.prepare(`DELETE FROM contas_receber`).run();
  },

  upsertBatch(lista) {
    const stmt = db.prepare(`
      INSERT OR REPLACE INTO contas_receber
      (id, empresa_id, cliente_id, cliente_nome, valor, descricao,
       origem, status, vencimento, data_pagamento, forma_recebimento,
       referencia, observacao, created_date, updated_date, synced_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `);
    const t = db.transaction(items => {
      for (const c of items) {
        // Base44 pode retornar cliente_id como objeto {id, nome} ou string UUID
        const clienteId = c.cliente_id
          ? (typeof c.cliente_id === 'object' ? c.cliente_id.id : c.cliente_id)
          : null;
        stmt.run(
          c.id, c.empresa_id || null,
          clienteId, c.cliente_nome || null,
          c.valor || 0, c.descricao || null,
          c.origem || 'carteira', c.status || 'pendente',
          c.vencimento || null, c.data_pagamento || null, c.forma_recebimento || null,
          c.referencia || null, c.observacao || null,
          c.created_date || null, c.updated_date || null,
          new Date().toISOString()
        );
      }
    });
    t(lista);
  },

  // Contas pendentes de um cliente
  getContasAbertas(clienteRemoteId) {
    return db.prepare(`
      SELECT id, valor, descricao, origem, status, vencimento, data_pagamento, referencia, observacao, created_date
      FROM contas_receber
      WHERE cliente_id = ? AND status NOT IN ('pago', 'cancelado', 'quitado')
      ORDER BY vencimento ASC, created_date ASC
    `).all(clienteRemoteId);
  },

  // Marcar como pago localmente
  marcarPago(id, formaPagamento, obs) {
    db.prepare(`
      UPDATE contas_receber
      SET status = 'pago', data_pagamento = ?, forma_recebimento = ?, observacao = ?, updated_date = ?
      WHERE id = ?
    `).run(new Date().toISOString().split('T')[0], formaPagamento || 'dinheiro', obs || null, new Date().toISOString(), id);
  },

  // Atualizar valor para pagamento parcial (mantém como pendente)
  atualizarValor(id, novoValor, obs) {
    db.prepare(`
      UPDATE contas_receber SET valor = ?, observacao = ?, updated_date = ? WHERE id = ?
    `).run(novoValor, obs || null, new Date().toISOString(), id);
  }
};

// ─── CRÉDITOS CLIENTE (Crédito Loja / Devoluções) ─────────────────
const creditosCliente = {
  limparTodos() {
    // Usado no re-sync forçado: remove registros obsoletos antes de re-inserir
    db.prepare(`DELETE FROM creditos_cliente`).run();
  },

  upsertBatch(lista) {
    const stmt = db.prepare(`
      INSERT OR REPLACE INTO creditos_cliente
      (id, empresa_id, cliente_id, cliente_nome, cliente_telefone,
       venda_origem_id, venda_origem_numero,
       valor_original, saldo_atual, status, origem, observacao, created_date, updated_date)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `);
    const t = db.transaction(items => {
      for (const c of items) {
        const clienteId = c.cliente_id
          ? (typeof c.cliente_id === 'object' ? c.cliente_id.id : c.cliente_id)
          : null;
        stmt.run(
          c.id, c.empresa_id || null,
          clienteId, c.cliente_nome || null, c.cliente_telefone || null,
          c.venda_origem_id || null, c.venda_origem_numero || null,
          c.valor_original || 0, c.saldo_atual ?? c.valor_original ?? 0,
          c.status || 'aberto', c.origem || null, c.observacao || null,
          c.created_date || null, c.updated_date || null
        );
      }
    });
    t(lista);
  },

  // Retorna todos os créditos abertos de um cliente (remote_id)
  getAbertosDoCliente(clienteRemoteId) {
    return db.prepare(`
      SELECT * FROM creditos_cliente
      WHERE cliente_id = ? AND status IN ('aberto', 'usado_parcialmente')
      ORDER BY created_date ASC
    `).all(clienteRemoteId);
  },

  // Baixa local do crédito usado numa venda: do mais antigo para o mais novo,
  // a mesma ordem da baixa no servidor. Devolve quanto foi baixado.
  baixarLocal(clienteRemoteId, valor) {
    let resta = Math.round(Number(valor || 0) * 100);
    if (!clienteRemoteId || resta <= 0) return 0;
    const abertos = this.getAbertosDoCliente(clienteRemoteId);
    const agora = new Date().toISOString();
    const upd = db.prepare('UPDATE creditos_cliente SET saldo_atual = ?, status = ?, updated_date = ? WHERE id = ?');
    let baixado = 0;
    for (const c of abertos) {
      if (resta <= 0) break;
      const saldo = Math.round(Number(c.saldo_atual || 0) * 100);
      if (saldo <= 0) continue;
      const usar = Math.min(resta, saldo);
      const novo = saldo - usar;
      upd.run(novo / 100, novo <= 0 ? 'usado_totalmente' : 'usado_parcialmente', agora, c.id);
      resta -= usar;
      baixado += usar;
    }
    return baixado / 100;
  },

  // Este cliente tem venda paga com crédito que ainda não subiu? Então o
  // servidor ainda não baixou o crédito dela, e trocar o saldo local pelo do
  // servidor faria o crédito parecer disponível de novo.
  temVendaComCreditoPendente(clienteRemoteId) {
    const row = db.prepare(`
      SELECT COUNT(*) AS n FROM vendas v JOIN clientes c ON c.id = v.cliente_id
       WHERE c.remote_id = ? AND COALESCE(v.sync_status, 'pending') <> 'synced'
         AND v.forma_pagamento IN ('credito_cliente', 'misto')
    `).get(clienteRemoteId);
    return (row?.n || 0) > 0;
  },

  // Os créditos de UM cliente, trazidos agora do servidor, no lugar dos que
  // estavam no terminal. Usado ao escolher o cliente no balcão: um crédito
  // lançado no painel há cinco minutos já aparece, sem esperar o sync geral.
  substituirDoCliente(clienteRemoteId, lista) {
    if (!clienteRemoteId || !Array.isArray(lista)) return;
    const t = db.transaction(() => {
      db.prepare('DELETE FROM creditos_cliente WHERE cliente_id = ?').run(clienteRemoteId);
      this.upsertBatch(lista.map(c => ({ ...c, cliente_id: clienteRemoteId })));
    });
    t();
  },

  // Zerar crédito localmente após uso
  marcarUsado(creditoId) {
    db.prepare(`UPDATE creditos_cliente SET saldo_atual = 0, status = 'usado_totalmente' WHERE id = ?`).run(creditoId);
  },

  // Resumo de créditos por cliente para mostrar na lista
  resumoPorCliente(clienteRemoteId) {
    return db.prepare(`
      SELECT
        COUNT(*) as total_registros,
        SUM(saldo_atual) as total_saldo,
        SUM(valor_original) as total_original
      FROM creditos_cliente
      WHERE cliente_id = ? AND status IN ('aberto', 'usado_parcialmente')
    `).get(clienteRemoteId) || { total_registros: 0, total_saldo: 0, total_original: 0 };
  },

  // Atualizar saldo local após recebimento
  atualizarSaldo(remoteId, novoSaldo, novoStatus) {
    db.prepare(`
      UPDATE creditos_cliente SET saldo_atual = ?, status = ?, updated_date = ? WHERE id = ?
    `).run(novoSaldo, novoStatus, new Date().toISOString(), remoteId);
  },

  // ─── Carteira de Clientes ────────────────────────────────────────
  // Resumo geral para o header
  resumoGeral() {
    const totais = db.prepare(`
      SELECT
        COUNT(DISTINCT cliente_id) as total_clientes,
        COALESCE(SUM(valor), 0)    as total_a_receber
      FROM contas_receber
      WHERE status = 'pendente'
    `).get() || { total_clientes: 0, total_a_receber: 0 };

    // Vencido: clientes com dívida e prazo ultrapassado 30 dias (simplificado)
    const vencido = db.prepare(`
      SELECT COALESCE(SUM(cr.saldo_atual), 0) as total_vencido
      FROM creditos_cliente cr
      WHERE cr.status IN ('aberto', 'usado_parcialmente')
        AND julianday('now') - julianday(cr.created_date) > 30
    `).get()?.total_vencido || 0;

    // Crédito loja: soma dos CreditoCliente abertos (devoluções)
    const credito_loja = db.prepare(`
      SELECT COALESCE(SUM(saldo_atual), 0) as total
      FROM creditos_cliente
      WHERE status IN ('aberto', 'usado_parcialmente')
    `).get()?.total || 0;

    return { ...totais, total_vencido: vencido, credito_loja };
  },

  // Lista clientes com dívidas ou limite de crédito configurado
  listarCarteira(query = '') {
    const q = query.trim().toLowerCase();
    const filtroNome = q ? `AND (c.nome_lower LIKE '%${q}%' OR c.cpf_cnpj LIKE '%${q}%' OR c.telefone LIKE '%${q}%')` : '';
    return db.prepare(`
      SELECT
        c.remote_id,
        c.nome,
        c.telefone,
        c.cpf_cnpj,
        c.limite_credito,
        COALESCE(cr.total_a_receber, 0)      AS total_a_receber,
        COALESCE(cred.credito_loja, 0)       AS saldo_credito,
        COALESCE(cr.pendentes, 0)            AS pendentes,
        cr.vencimento_mais_antigo            AS credito_mais_antigo,
        cr.ultimo_vencimento                 AS ultimo_movimento
      FROM clientes c
      LEFT JOIN (
        SELECT
          cliente_id,
          SUM(valor)            AS total_a_receber,
          COUNT(*)              AS pendentes,
          MIN(vencimento)       AS vencimento_mais_antigo,
          MAX(vencimento)       AS ultimo_vencimento
        FROM contas_receber
        WHERE status NOT IN ('pago', 'cancelado', 'quitado')
        GROUP BY cliente_id
      ) cr ON cr.cliente_id = c.remote_id
      LEFT JOIN (
        SELECT
          cliente_id,
          SUM(saldo_atual)      AS credito_loja
        FROM creditos_cliente
        WHERE status IN ('aberto', 'usado_parcialmente')
        GROUP BY cliente_id
      ) cred ON cred.cliente_id = c.remote_id
      WHERE c.remote_id IS NOT NULL
        AND (COALESCE(cr.total_a_receber, 0) > 0 OR c.limite_credito > 0 OR COALESCE(cred.credito_loja, 0) > 0)
        ${filtroNome}
      ORDER BY COALESCE(cr.total_a_receber, 0) DESC
    `).all();
  },

  // Último pagamento registrado para o cliente (venda com forma carteira/fiado)
  ultimoPagamento(clienteRemoteId) {
    return db.prepare(`
      SELECT created_at, total, forma_pagamento
      FROM vendas
      WHERE cliente_id = (SELECT id FROM clientes WHERE remote_id = ?)
        AND forma_pagamento IN ('carteira','fiado','credito_cliente')
        AND status != 'cancelada'
      ORDER BY created_at DESC LIMIT 1
    `).get(clienteRemoteId);
  }
};

// ─── VENDAS ───────────────────────────────────────────────────────
const vendas = {
  /**
   * FASE 0.6C.6A — a venda perdedora de uma corrida entre terminais.
   *
   * Nao apaga, nao desfaz estoque, nao tenta de novo. Guarda o caso inteiro e
   * deixa visivel. Desfazer os efeitos locais e decisao comercial, e a
   * compensacao automatica nao foi provada segura — entao nao acontece.
   *
   * O que muda e o `sync_status`: sai de 'pending', que significa "ainda vou
   * subir", para 'conflito_orcamento', que significa "nao vou subir, e este e
   * o motivo". Sem isso ela ficaria indistinguivel de uma venda esperando
   * internet.
   */
  marcarConflitoConversao(vendaId, detalhe) {
    db.prepare(`UPDATE vendas SET sync_status = 'conflito_orcamento',
                   conflito_conversao = ? WHERE id = ?`)
      .run(JSON.stringify({ ...detalhe, ocorrido_em: new Date().toISOString() }), vendaId);
  },

  registrar(venda) {
    const id = uuidv4();
    const now = new Date().toISOString();

    // Número sequencial com base no terminal (evita colisão entre terminais)
    const base = venda._numero_base || 0;
    const ultimoGlobal = db.prepare('SELECT MAX(numero) as num FROM vendas').get();
    const proximo = Math.max(base + 1, (ultimoGlobal?.num || 0) + 1);
    const numero = proximo;

    const registrarVenda = db.transaction(() => {
      // Inserir venda
      db.prepare(`
        INSERT INTO vendas
        (id, numero, cliente_id, cliente_nome, empresa_id, deposito_id, operador_id, operador_nome,
         vendedor_id, vendedor_nome, vendedor_codigo,
         status, subtotal, desconto, total, forma_pagamento, valor_pago, troco, observacao, created_at, sync_status,
         orcamento_id)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      `).run(id, numero,
        venda.cliente_id || null, venda.cliente_nome || null, venda.empresa_id || null,
        venda.deposito_id || null, venda.operador_id || null, venda.operador_nome || null,
        venda.vendedor_id || null, venda.vendedor_nome || null, venda.vendedor_codigo || null,
        'concluida', venda.subtotal, venda.desconto || 0, venda.total,
        venda.forma_pagamento, venda.valor_pago || venda.total,
        venda.troco || 0, venda.observacao || null, now, 'pending',
        // O vinculo nasce COM a venda, dentro da mesma transacao. Se o indice
        // unico recusar, todo o resto — itens, estoque, movimentacao — desfaz
        // junto. E o que impede o duplo clique de baixar estoque duas vezes.
        venda.orcamento_id || null
      );

      // FASE 4C.2 — os pagamentos, dentro da MESMA transacao.
      //
      // Fica aqui, logo depois da venda, porque a FK exige a venda existindo
      // — e porque se qualquer coisa abaixo falhar (item, estoque, fila,
      // orcamento), estes pagamentos desfazem junto. Nao ha segunda
      // transacao: ou grava tudo, ou nao grava nada.
      //
      // `venda.pagamentos` só vem preenchido por quem ja sabe compor. A UI
      // multipla é do Checkpoint 3; por enquanto o adaptador deriva UM
      // pagamento da forma unica, e devolve vazio para `misto` sem
      // decomposicao — zero pagamentos é o resultado CORRETO ali.
      const composicao = Array.isArray(venda.pagamentos) && venda.pagamentos.length
        ? venda.pagamentos
        : comporDaVendaLocal(venda);

      if (composicao.length) {
        const conferida = validarComposicao(composicao, venda.total);
        if (!conferida.ok) {
          const erro = new Error(conferida.erro);
          erro.codigo = 'composicao_pagamento_invalida';
          throw erro;
        }
        for (const pag of conferida.valor) {
          db.prepare(`
            INSERT INTO venda_pagamentos
            (id, venda_id, forma, valor, valor_entregue, troco, sequencia, parcelas, created_at)
            VALUES (?,?,?,?,?,?,?,?,?)
          `).run(uuidv4(), id, pag.forma, pag.valor, pag.valor_entregue, pag.troco, pag.sequencia, pag.parcelas, now);
        }
      }

      // Inserir itens e baixar estoque
      for (const item of venda.itens) {
        db.prepare(`
          INSERT INTO venda_itens (id, venda_id, produto_id, produto_nome, produto_sku, quantidade, preco_unitario, desconto, total, origem_sugestao)
          VALUES (?,?,?,?,?,?,?,?,?,?)
        `).run(uuidv4(), id, item.produto_id, item.produto_nome, item.produto_sku || null,
          item.quantidade, item.preco_unitario, item.desconto || 0, item.total,
          item.origem_sugestao || null);

        // Baixar estoque local
        const estoqueAtual = db.prepare('SELECT quantidade FROM estoque WHERE produto_id = ?').get(item.produto_id);
        const qtdAnterior = estoqueAtual?.quantidade || 0;
        const qtdPosterior = qtdAnterior - item.quantidade;

        db.prepare('UPDATE estoque SET quantidade = ? WHERE produto_id = ?')
          .run(qtdPosterior, item.produto_id);

        // Registrar movimentação
        db.prepare(`
          INSERT INTO movimentacoes_estoque
          (id, produto_id, deposito_id, tipo, quantidade, quantidade_anterior, quantidade_posterior, referencia_id, referencia_tipo, created_at, sync_status)
          VALUES (?,?,?,?,?,?,?,?,?,?,?)
        `).run(uuidv4(), item.produto_id, venda.deposito_id || null,
          'venda', item.quantidade, qtdAnterior, qtdPosterior, id, 'venda', now, 'pending');
      }

      // CRÉDITO DO CLIENTE (vale de devolução, troca, pagamento a mais) usado
      // como pagamento. Só o valor pago em crédito — numa venda Misto é a
      // parte `credito_cliente`, não o total. Carteira (fiado) não entra aqui:
      // fiado é dívida nova, não uso de crédito.
      //
      // A baixa de verdade é no servidor, na mesma transação que grava a
      // venda (`sincronizar_venda_pdv_v1`). Esta é a local, para o próximo
      // atendimento no balcão já ver o saldo que sobrou, com ou sem internet.
      const creditoUsado = creditoClienteUsado(venda);
      if (creditoUsado > 0 && venda.cliente_id) {
        const cli = db.prepare('SELECT remote_id, saldo_credito FROM clientes WHERE id = ?').get(venda.cliente_id);
        if (cli) {
          const saldoAnterior = Number(cli.saldo_credito || 0);
          const saldoPosterior = Math.max(0, Math.round((saldoAnterior - creditoUsado) * 100) / 100);
          db.prepare('UPDATE clientes SET saldo_credito = ? WHERE id = ?').run(saldoPosterior, venda.cliente_id);
          if (cli.remote_id) creditosCliente.baixarLocal(cli.remote_id, creditoUsado);
          db.prepare(`
            INSERT INTO credito_movimentacoes
            (id, cliente_id, venda_id, tipo, valor, saldo_anterior, saldo_posterior, created_at, sync_status)
            VALUES (?,?,?,?,?,?,?,?,?)
          `).run(uuidv4(), venda.cliente_id, id, 'debito', creditoUsado, saldoAnterior, saldoPosterior, now, 'pending');
        }
      }

      // Enfileirar para sync com Base44
      db.prepare(`
        INSERT INTO sync_queue (id, entidade, operacao, payload, created_at)
        VALUES (?,?,?,?,?)
      `).run(uuidv4(), 'venda', 'create', JSON.stringify({ venda_id: id }), now);

      // FASE 0.6C.6A — a conversao, quando houver, fecha AQUI DENTRO.
      //
      // O orcamento vira convertido e ganha o vinculo na MESMA transacao da
      // venda. Se qualquer coisa acima falhar, nada disso existiu; e se tudo
      // passou, um crash logo depois do COMMIT nao perde a conversao, porque
      // ela esta em disco e a fila tem o item para reenviar.
      //
      // Era exatamente o que `window._orcamentoParaConverter` nao dava: memoria
      // do renderer, que sumia num F5.
      if (venda.orcamento_id) {
        db.prepare(`UPDATE orcamentos SET status = 'convertido', venda_id = ?,
                       sync_status = 'pending' WHERE id = ?`).run(id, venda.orcamento_id);
        db.prepare(`
          INSERT INTO sync_queue (id, entidade, operacao, payload, created_at)
          VALUES (?,?,?,?,?)
        `).run(uuidv4(), 'orcamento_converter', 'converter',
               JSON.stringify({
                 orcamento_id: venda.orcamento_id,
                 venda_id: id,
                 revisao_base: venda.orcamento_revisao_base ?? null,
               }), now);
      }
    });

    registrarVenda();
    return { id, numero };
  },

  editar(id, novosItens, novosDados) {
    const venda = this.getById(id);
    if (!venda || venda.status === 'cancelada') throw new Error('Venda não encontrada ou cancelada');

    // FASE 0.6D.3A — GATE: venda v1 em voo não pode ser editada.
    //
    // `sync_protocolo='v1'` ou 'negociando_v1' com `remote_id` nulo:
    // a venda foi (ou
    // está sendo) enviada pela operação transacional e AINDA NÃO SABEMOS o
    // que aconteceu no servidor. Ela pode estar commitada lá, com a resposta
    // perdida — é exatamente o cenário que o retry por UUID resolve.
    //
    // Editar aqui regeneraria todos os `venda_itens.id` (o DELETE+INSERT
    // abaixo), e o próximo retry mandaria o MESMO `venda_id` com um payload
    // diferente. O servidor, que guardou o fingerprint da criação, responderia
    // `conflito_payload` — e a venda ficaria travada, sem caminho de volta.
    //
    // Pior: se a criação NÃO tivesse commitado, o retry aplicaria o payload
    // editado como se fosse a venda original, misturando criação com edição
    // numa operação que se chama "sincronizar criação".
    //
    // Por isso o bloqueio é até a RECONCILIAÇÃO, não para sempre: assim que o
    // retry confirmar (`remote_id` preenchido), editar volta a ser possível
    // pelo caminho de edição — que é operação própria, com RPC própria.
    exigirCriacaoReconciliada(venda);

    // FASE 4C.2 — editar reescreve total, forma_pagamento, valor_pago e
    // troco. Os pagamentos normalizados da versao anterior deixariam de ser
    // verdade: uma venda de 150 que virou 120 nao pode continuar com
    // pagamentos somando 150.
    //
    // Enquanto a venda é ESTRITAMENTE LOCAL eles fazem parte do estado
    // editavel e sao substituidos na mesma transacao, mais abaixo.
    //
    // Depois que a venda chegou ao servidor, reescrever apagaria
    // rastreabilidade — e nao existe fluxo de estorno ainda. Entao bloqueia,
    // sem alteracao parcial de nada.
    //
    // O portao protege o que NAO da para reconstruir.
    //
    // Composicao MULTIPLA carrega uma decisao do operador — como ele repartiu
    // os R$ 150 entre dinheiro e cartao. Nada no sistema sabe refazer isso, e
    // reescrever por cima apagaria o unico registro dessa escolha. Se a venda
    // ja saiu do terminal, bloqueia.
    //
    // Composicao de UM pagamento é inteiramente derivavel de forma_pagamento
    // e total: recria-la nao perde informacao nenhuma. Bloquear aqui
    // desligaria a edicao de venda confirmada para TODA venda comum, que é um
    // recurso que ja funciona e que a 0.6D.3A homologou explicitamente
    // ("o bloqueio é ate a reconciliacao, nao para sempre").
    //
    // Venda historica nao tem pagamento normalizado (nao houve backfill),
    // entao para ela o comportamento de edicao continua identico.
    const pagamentosExistentes = db.prepare(
      'SELECT count(*) AS n FROM venda_pagamentos WHERE venda_id = ?').get(id).n;

    if (pagamentosExistentes > 1 && !ehEstritamenteLocal(venda)) {
      const erro = new Error(
        'Esta venda ja saiu do terminal e foi paga com mais de uma forma. Alterar os itens '
        + 'reescreveria como o pagamento foi repartido, e essa divisao nao tem como ser '
        + 'refeita. Cancele a venda e refaca, ou ajuste pelo fluxo de estorno.');
      erro.codigo = 'venda_sincronizada_com_pagamentos';
      throw erro;
    }

    const now = new Date().toISOString();

    const editarTx = db.transaction(() => {
      // 1. Estornar estoque dos itens ORIGINAIS
      for (const item of venda.itens) {
        db.prepare('UPDATE estoque SET quantidade = quantidade + ? WHERE produto_id = ?')
          .run(item.quantidade, item.produto_id);
      }
      // 2. Substituir itens
      db.prepare('DELETE FROM venda_itens WHERE venda_id = ?').run(id);
      for (const item of novosItens) {
        db.prepare(`
          INSERT INTO venda_itens (id, venda_id, produto_id, produto_nome, produto_sku, quantidade, preco_unitario, desconto, total, origem_sugestao)
          VALUES (?,?,?,?,?,?,?,?,?,?)
        `).run(uuidv4(), id, item.produto_id, item.produto_nome, item.produto_sku || null,
          item.quantidade, item.preco_unitario, item.desconto || 0, item.total,
          item.origem_sugestao || null);
        // 3. Baixar estoque dos itens NOVOS
        db.prepare('UPDATE estoque SET quantidade = quantidade - ? WHERE produto_id = ?')
          .run(item.quantidade, item.produto_id);
      }
      // 4. Recalcular totais e marcar para re-sync
      const subtotal = novosItens.reduce((s, i) => s + i.total, 0);
      const desconto = novosDados.desconto || 0;
      const total = subtotal - desconto;
      db.prepare(`
        UPDATE vendas SET subtotal=?, desconto=?, total=?, forma_pagamento=?,
          valor_pago=?, troco=?, sync_status='pending', updated_at=?
        WHERE id=?
      `).run(subtotal, desconto, total,
        novosDados.forma_pagamento || venda.forma_pagamento,
        novosDados.valor_pago || total, novosDados.troco || 0, now, id);

      // FASE 4C.2 — a composicao acompanha a edicao, na MESMA transacao.
      //
      // Substituicao total, nao merge: os pagamentos antigos descrevem um
      // total que nao existe mais. Se a nova forma for `misto` sem
      // decomposicao, o resultado correto é ZERO pagamentos normalizados —
      // nao os antigos sobrevivendo como se ainda fossem verdade, e nao uma
      // divisao inventada.
      db.prepare('DELETE FROM venda_pagamentos WHERE venda_id = ?').run(id);

      const formaNova = novosDados.forma_pagamento || venda.forma_pagamento;
      const composicaoNova = Array.isArray(novosDados.pagamentos) && novosDados.pagamentos.length
        ? novosDados.pagamentos
        : comporDaVendaLocal({ forma_pagamento: formaNova, total, valor_pago: novosDados.valor_pago });

      if (composicaoNova.length) {
        const conferida = validarComposicao(composicaoNova, total);
        if (!conferida.ok) {
          const erro = new Error(conferida.erro);
          erro.codigo = 'composicao_pagamento_invalida';
          throw erro;
        }
        for (const pag of conferida.valor) {
          db.prepare(`
            INSERT INTO venda_pagamentos
            (id, venda_id, forma, valor, valor_entregue, troco, sequencia, parcelas, created_at)
            VALUES (?,?,?,?,?,?,?,?,?)
          `).run(uuidv4(), id, pag.forma, pag.valor, pag.valor_entregue, pag.troco, pag.sequencia, pag.parcelas, now);
        }
      }
    });

    editarTx();
    return this.getById(id);
  },

  listar(filtros = {}) {
    let where = '1=1';
    const params = [];
    if (filtros.data_inicio) { where += ' AND v.created_at >= ?'; params.push(filtros.data_inicio); }
    if (filtros.data_fim) { where += ' AND v.created_at <= ?'; params.push(filtros.data_fim + 'T23:59:59'); }
    if (filtros.cliente_id) { where += ' AND v.cliente_id = ?'; params.push(filtros.cliente_id); }
    if (filtros.status) { where += ' AND v.status = ?'; params.push(filtros.status); }
    if (filtros.produto) {
      where += ' AND EXISTS (SELECT 1 FROM venda_itens vi WHERE vi.venda_id = v.id AND vi.produto_nome LIKE ?)';
      params.push(`%${filtros.produto}%`);
    }

    return db.prepare(`
      SELECT v.*, c.nome as cliente_nome, c.telefone as cliente_telefone, c.whatsapp as cliente_whatsapp
      FROM vendas v
      LEFT JOIN clientes c ON c.id = v.cliente_id
      WHERE ${where}
      ORDER BY v.created_at DESC
      LIMIT ${filtros.limit || 200}
    `).all(...params);
  },

  getById(id) {
    // `orcamento_remote_id` segue a mesma regra de cliente e produto: o id em
    // `vendas.orcamento_id` é LOCAL, e o servidor conhece o documento por
    // `remote_id`. Os dois coincidem na maioria dos casos e NÃO em todos — no
    // Escritório, 56 de 58 coincidem. Mandar o local nos outros dois faria a
    // arbitragem responder `nao_encontrado` e a venda legítima ser marcada
    // como perdida.
    //
    // É `o.remote_id` puro, sem COALESCE para o id local: nulo aqui significa
    // "o servidor não conhece este orçamento", e esse caso tem tratamento
    // próprio (espera, não conflito). Um COALESCE mandaria o id local como se
    // fosse remoto e o servidor responderia `nao_encontrado` — uma venda boa
    // marcada como perdida por causa de um id que nunca existiu lá.
    const venda = db.prepare(`
      SELECT v.*, c.remote_id as cliente_remote_id, c.nome as cliente_nome, c.telefone as cliente_telefone,
             o.remote_id as orcamento_remote_id,
             o.numero    as orcamento_numero
      FROM vendas v
      LEFT JOIN clientes c ON c.id = v.cliente_id
      LEFT JOIN orcamentos o ON o.id = v.orcamento_id
      WHERE v.id = ?
    `).get(id);
    if (!venda) return null;
    // produto_id em venda_itens é o id local (SQLite) — resolve o remote_id real
    // do produto (Supabase) aqui, do mesmo jeito que já é feito para cliente_remote_id
    // acima e para orcamentos.getById mais abaixo neste arquivo.
    venda.itens = db.prepare(`
      SELECT vi.*, p.remote_id as produto_remote_id
      FROM venda_itens vi
      LEFT JOIN produtos p ON p.id = vi.produto_id
      WHERE vi.venda_id = ?
    `).all(id);
    // FASE 4C.2. Nao entra no payload V1: `payloadVendaV1` monta por lista
    // explicita de campos, entao acrescentar aqui nao muda o que vai para o
    // servidor. O protocolo continua V1.
    venda.pagamentos = db.prepare(
      'SELECT * FROM venda_pagamentos WHERE venda_id = ? ORDER BY sequencia, created_at'
    ).all(id);
    return venda;
  },

  atualizarCliente(id, clienteId, nome, telefone) {
    try { db.prepare(`UPDATE vendas SET cliente_telefone=?, sync_status='pending' WHERE id=?`).run(telefone || null, id); } catch (e) { console.warn('[DB] vendas.atualizarCliente:', e.message); }
  },

  cancelar(id, motivo) {
    const venda = this.getById(id);
    if (!venda || venda.status === 'cancelada') return false;
    exigirCriacaoReconciliada(venda);

    const cancelar = db.transaction(() => {
      db.prepare("UPDATE vendas SET status = 'cancelada', observacao = ?, sync_status = 'pending' WHERE id = ?")
        .run(motivo, id);

      // Estornar estoque
      for (const item of venda.itens) {
        db.prepare('UPDATE estoque SET quantidade = quantidade + ? WHERE produto_id = ?')
          .run(item.quantidade, item.produto_id);
        db.prepare(`
          INSERT INTO movimentacoes_estoque
          (id, produto_id, tipo, quantidade, referencia_id, referencia_tipo, observacao, created_at, sync_status)
          VALUES (?,?,'cancelamento',?,?,?,'Cancelamento de venda',?,?)
        `).run(uuidv4(), item.produto_id, item.quantidade, id, 'cancelamento', new Date().toISOString(), 'pending');
      }

      db.prepare(`INSERT INTO sync_queue (id, entidade, operacao, payload, created_at) VALUES (?,?,?,?,?)`)
        .run(uuidv4(), 'venda', 'update', JSON.stringify({ venda_id: id, status: 'cancelada', motivo }), new Date().toISOString());
    });
    cancelar();
    return true;
  },

  totaisHoje() {
    const hoje = new Date().toISOString().split('T')[0];
    return db.prepare(`
      SELECT
        COUNT(*) as total_vendas,
        SUM(total) as total_valor,
        SUM(CASE WHEN forma_pagamento = 'dinheiro' THEN total ELSE 0 END) as dinheiro,
        SUM(CASE WHEN forma_pagamento = 'pix' THEN total ELSE 0 END) as pix,
        SUM(CASE WHEN forma_pagamento IN ('credito','debito') THEN total ELSE 0 END) as cartao,
        SUM(CASE WHEN status = 'cancelada' THEN 1 ELSE 0 END) as canceladas
      FROM vendas
      WHERE created_at LIKE ? AND status != 'cancelada'
    `).get(`${hoje}%`);
  },

  atualizarNfce(id, dados) {
    db.prepare(`
      UPDATE vendas SET
        nfce_emitida = 1,
        nfce_chave = ?,
        nfce_numero = ?,
        nfce_serie = ?,
        nfce_url_pdf = ?,
        nfce_referencia = ?
      WHERE id = ?
    `).run(
      dados.chave || null,
      dados.numero ? String(dados.numero) : null,
      dados.serie ? String(dados.serie) : null,
      dados.url_pdf || null,
      dados.referencia || null,
      id
    );
  }
};

// ─── ESTOQUE ──────────────────────────────────────────────────────
const estoque = {
  get(produtoId) {
    return db.prepare('SELECT * FROM estoque WHERE produto_id = ?').get(produtoId);
  },

  movimentar(mov) {
    const atual = db.prepare('SELECT quantidade FROM estoque WHERE produto_id = ?').get(mov.produto_id);
    const qtdAnterior = atual?.quantidade || 0;
    const qtdPosterior = mov.tipo === 'entrada' ? qtdAnterior + mov.quantidade : qtdAnterior - mov.quantidade;

    db.prepare('UPDATE estoque SET quantidade = ? WHERE produto_id = ?').run(qtdPosterior, mov.produto_id);
    const id = uuidv4();
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO movimentacoes_estoque
      (id, produto_id, tipo, quantidade, quantidade_anterior, quantidade_posterior, observacao, created_at, sync_status)
      VALUES (?,?,?,?,?,?,?,?,?)
    `).run(id, mov.produto_id, mov.tipo, mov.quantidade, qtdAnterior, qtdPosterior, mov.observacao || null, now, 'pending');
    db.prepare('INSERT INTO sync_queue (id, entidade, operacao, payload, created_at) VALUES (?,?,?,?,?)')
      .run(uuidv4(), 'estoque', 'create', JSON.stringify({ mov_id: id }), now);
    return { id, quantidade_posterior: qtdPosterior };
  },

  alertas() {
    return db.prepare(`
      SELECT p.id, p.nome, p.sku, e.quantidade, e.quantidade_minima
      FROM estoque e
      JOIN produtos p ON p.id = e.produto_id
      WHERE e.quantidade <= e.quantidade_minima AND p.ativo = 1
      ORDER BY e.quantidade ASC LIMIT 50
    `).all();
  },

  upsertBatch(lista) {
    const stmt = db.prepare(`
      INSERT OR REPLACE INTO estoque (id, produto_id, deposito_id, empresa_id, quantidade, quantidade_minima, updated_at)
      VALUES (?,?,?,?,?,?,?)
    `);
    const t = db.transaction(items => {
      for (const e of items) {
        // Buscar id local pelo produto remote_id
        const prod = db.prepare('SELECT id FROM produtos WHERE remote_id = ?').get(e.produto_id);
        if (!prod) continue;
        const existing = db.prepare('SELECT id FROM estoque WHERE produto_id = ?').get(prod.id);
        stmt.run(existing?.id || uuidv4(), prod.id, e.deposito_id || null, e.empresa_id || null,
          e.quantidade || 0, e.quantidade_minima || 0, e.updated_at || new Date().toISOString());
      }
    });
    t(lista);
  }
};

// ─── LOCALIZAÇÃO DE PRODUTOS (endereçamento de estoque) ────────────
// Espelho de leitura, sem upsert incremental — substitui a tabela inteira a
// cada sync (o conjunto é pequeno: só produtos endereçados no depósito
// deste terminal) pra nunca sobrar um endereço velho depois que o produto
// foi transferido/desendereçado no painel web.
const produtoLocalizacao = {
  substituirTudo(lista) {
    const t = db.transaction(items => {
      db.prepare('DELETE FROM produto_localizacao').run();
      const stmt = db.prepare('INSERT INTO produto_localizacao (produto_id, codigo_legivel) VALUES (?,?)');
      for (const l of items) {
        const prod = db.prepare('SELECT id FROM produtos WHERE remote_id = ?').get(l.produto_id);
        if (!prod || !l.codigo_legivel) continue;
        stmt.run(prod.id, l.codigo_legivel);
      }
    });
    t(lista);
  }
};

// ─── FALTAS / ENCOMENDAS ─────────────────────────────────────────
const faltas = {
  // Duas telas chamam esta função com nomes de campo diferentes: o modal
  // rápido do PDV mandava `quantidade` e `cliente_whatsapp`, a tela de
  // Faltas manda `quantidade_solicitada` e `cliente_telefone`. Só a segunda
  // batia com o que era gravado — por isso as 11 primeiras faltas foram
  // parar no banco todas com quantidade 1 e sem telefone nenhum, mesmo
  // quando o vendedor digitou 10 e anotou o WhatsApp do cliente.
  //
  // Aqui os dois nomes passam a valer. Não é indulgência com bagunça: é
  // que a informação já foi perdida uma vez, e a tela é o lado que não
  // pode falhar em silêncio.
  registrar(falta) {
    const id = uuidv4();
    const qtd = Number(falta.quantidade_solicitada ?? falta.quantidade) || 1;
    const tel = falta.cliente_telefone || falta.cliente_whatsapp || null;

    db.prepare(`
      INSERT INTO faltas
      (id, produto_id, produto_nome, produto_sku, cliente_nome, cliente_telefone,
       quantidade_solicitada, observacao, status, origem, usuario_nome, created_at, sync_status,
       tipo, prazo_desejado, preco_negociado, terminal_id)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      id, falta.produto_id || null, falta.produto_nome, falta.produto_sku || null,
      falta.cliente_nome || null, tel,
      qtd, falta.observacao || null,
      falta.status || 'pendente', falta.origem || 'pdv',
      falta.usuario_nome || null, new Date().toISOString(), 'pending',
      falta.tipo === 'encomenda' ? 'encomenda' : 'falta',
      falta.prazo_desejado || null,
      falta.preco_negociado != null ? Number(falta.preco_negociado) : null,
      falta.terminal_id || null
    );
    db.prepare(`INSERT INTO sync_queue (id, entidade, operacao, payload, created_at) VALUES (?,?,?,?,?)`)
      .run(uuidv4(), 'falta', 'create', JSON.stringify({ falta_id: id }), new Date().toISOString());
    return id;
  },

  listar(filtros = {}) {
    let where = '1=1';
    const params = [];
    if (filtros.status) { where += ' AND status = ?'; params.push(filtros.status); }
    if (filtros.tipo) { where += ' AND COALESCE(tipo, \'falta\') = ?'; params.push(filtros.tipo); }
    if (filtros.busca) {
      where += ' AND (produto_nome LIKE ? OR cliente_nome LIKE ?)';
      params.push(`%${filtros.busca}%`, `%${filtros.busca}%`);
    }
    return db.prepare(`
      SELECT * FROM faltas WHERE ${where}
      ORDER BY created_at DESC LIMIT ${filtros.limit || 200}
    `).all(...params);
  },

  atualizarStatus(id, status) {
    db.prepare("UPDATE faltas SET status = ?, sync_status = 'pending' WHERE id = ?").run(status, id);
    const falta = db.prepare('SELECT remote_id FROM faltas WHERE id = ?').get(id);
    if (falta?.remote_id) {
      db.prepare(`INSERT INTO sync_queue (id, entidade, operacao, payload, created_at) VALUES (?,?,?,?,?)`)
        .run(uuidv4(), 'falta', 'update', JSON.stringify({ falta_id: id, status }), new Date().toISOString());
    }
  },

  upsertFromRemote(lista) {
    const stmt = db.prepare(`
      INSERT OR REPLACE INTO faltas
      (id, remote_id, produto_id, produto_nome, produto_sku, cliente_nome, cliente_telefone,
       quantidade_solicitada, observacao, status, origem, usuario_nome, created_at, synced_at, sync_status,
       tipo, prazo_desejado, preco_negociado, quantidade_atendida)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `);
    const t = db.transaction(items => {
      for (const f of items) {
        const localId = db.prepare('SELECT id FROM faltas WHERE remote_id = ?').get(f.id)?.id || uuidv4();
        stmt.run(localId, f.id, f.produto_id || null, f.produto_nome, f.produto_sku || null,
          f.cliente_nome || null, f.cliente_telefone || null,
          f.quantidade_solicitada || 1, f.observacao || null,
          f.status || 'pendente', f.origem || 'pdv', f.usuario_nome || null,
          f.created_date || new Date().toISOString(), new Date().toISOString(), 'synced',
          f.tipo || 'falta', f.prazo_desejado || null,
          f.preco_negociado != null ? Number(f.preco_negociado) : null,
          Number(f.quantidade_atendida) || 0);
      }
    });
    t(lista);
  },

  // O badge conta o que espera alguém do balcão fazer alguma coisa —
  // e isso inclui `recebido`. Quando a mercadoria chega, quem precisa
  // agir é o vendedor, ligando para o cliente que encomendou. Se o
  // badge só contasse `pendente`, a encomenda que chegou não apareceria
  // em lugar nenhum e o cliente continuaria esperando com o produto na
  // prateleira.
  contarPendentes() {
    return db.prepare(
      "SELECT COUNT(*) as total FROM faltas WHERE status IN ('pendente', 'recebido')"
    ).get().total;
  },
};

// ─── ENTREGAS ────────────────────────────────────────────────────
const entregas = {
  salvar(e) {
    const id = e.id || uuidv4();
    const now = new Date().toISOString();
    db.prepare(`
      INSERT OR REPLACE INTO entregas (
        id, remote_id, empresa_id, empresa_nome, venda_id, venda_numero,
        terminal_id, numero_local, cliente_id, cliente_nome,
        cliente_telefone, cliente_whatsapp, cliente_documento,
        cep, logradouro, numero, complemento, bairro, cidade, estado,
        referencia, observacao, data_agendada, turno, itens, valor_total_entrega,
        status, criado_por, created_at, sync_status, venda_local_id
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      id, e.remote_id || null, e.empresa_id || null, e.empresa_nome || null,
      e.venda_id || null, e.venda_numero || null, e.terminal_id || null, e.numero_local || null,
      e.cliente_id || null, e.cliente_nome || null,
      e.cliente_telefone || null, e.cliente_whatsapp || null, e.cliente_documento || null,
      e.cep || null, e.logradouro || null, e.numero || null, e.complemento || null,
      e.bairro || null, e.cidade || null, e.estado || null,
      e.referencia || null, e.observacao || null, e.data_agendada || null, e.turno || 'qualquer',
      typeof e.itens === 'string' ? e.itens : JSON.stringify(e.itens || []),
      e.valor_total_entrega || 0, e.status || 'pendente',
      e.criado_por || null, e.created_at || now, 'pending', e.venda_local_id || null
    );
    return { ...e, id };
  },

  getById(id) {
    const r = db.prepare('SELECT * FROM entregas WHERE id = ?').get(id);
    if (r && r.itens) { try { r.itens = JSON.parse(r.itens); } catch {} }
    return r;
  },

  listar(filtros = {}) {
    let where = '1=1';
    const params = [];
    if (filtros.empresa_id) { where += ' AND empresa_id = ?'; params.push(filtros.empresa_id); }
    if (filtros.status)     { where += ' AND status = ?';     params.push(filtros.status); }
    const rows = db.prepare(`SELECT * FROM entregas WHERE ${where} ORDER BY created_at DESC LIMIT 200`).all(...params);
    return rows.map(r => { try { r.itens = JSON.parse(r.itens); } catch {} return r; });
  },

  atualizar(id, dados) {
    const sets = Object.keys(dados).map(k => `${k} = ?`).join(', ');
    db.prepare(`UPDATE entregas SET ${sets} WHERE id = ?`).run(...Object.values(dados), id);
  },

  upsertRemote(remote) {
    const existing = db.prepare('SELECT id FROM entregas WHERE remote_id = ?').get(remote.id);
    if (existing) {
      db.prepare(`UPDATE entregas SET status=?, transportadora=?, codigo_rastreio=?,
        motorista_nome=?, veiculo_placa=?, data_saida=?, data_entrega=?, synced_at=?
        WHERE remote_id=?`).run(
        remote.status, remote.transportadora||null, remote.codigo_rastreio||null,
        remote.motorista_nome||null, remote.veiculo_placa||null,
        remote.data_saida||null, remote.data_entrega||null,
        new Date().toISOString(), remote.id
      );
    } else {
      this.salvar({ ...remote, id: uuidv4(), remote_id: remote.id, created_at: remote.created_date || new Date().toISOString() });
    }
  },
};

// ─── SYNC QUEUE ──────────────────────────────────────────────────
const syncQueue = {
  // FASE 0.6C.1 — sucesso imediato encerra o item da fila.
  //
  // Sem isto, a chamada imediata grava (revisao 1), a fila roda depois, monta
  // a chave da revisao seguinte e cria uma REVISAO FANTASMA com o mesmo
  // conteudo. A fila e retry, nao um segundo caminho.
  concluirPendentesDeOrcamento(orcamentoId) {
    return db.prepare(`
      UPDATE sync_queue SET processado = 1
       WHERE entidade = 'orcamento' AND processado = 0 AND payload LIKE ?
    `).run(`%"orcamento_id":"${orcamentoId}"%`).changes;
  },

  getPendentes() {
    // A ORDEM: dependência antes de dependente.
    //
    // Cliente primeiro porque a venda referencia o cliente. Orçamento antes
    // da venda porque, numa venda originada de orçamento, a arbitragem do
    // orçamento é PRECONDIÇÃO da venda — e arbitrar exige que o documento já
    // exista no servidor.
    //
    // Antes, `venda` vinha antes de tudo que não fosse cliente, inclusive de
    // `orcamento_converter`. O terminal perdedor subia a venda e só depois
    // descobria que havia perdido o orçamento: duas vendas remotas para um
    // orçamento, cada uma baixando estoque.
    //
    // ESTA ORDEM NÃO É A PROTEÇÃO. Ela é o que faz o caminho normal passar de
    // primeira. A proteção é o portão em `_sincronizarVendaCreate`, que
    // confere a arbitragem mesmo se esta cláusula regredir amanhã — e há
    // teste que entrega a fila de propósito na ordem errada para provar isso.
    return db.prepare(`
      SELECT * FROM sync_queue WHERE processado = 0
      ORDER BY
        CASE
          WHEN entidade = 'cliente'       THEN 0
          WHEN entidade LIKE 'orcamento%' THEN 1
          WHEN entidade = 'venda'         THEN 2
          ELSE 3
        END ASC,
        created_at ASC
      LIMIT 50
    `).all();
  },
  marcarProcessado(id) {
    db.prepare('UPDATE sync_queue SET processado = 1 WHERE id = ?').run(id);
  },
  marcarErro(id, erro, tentativas) {
    db.prepare('UPDATE sync_queue SET erro = ?, tentativas = ? WHERE id = ?').run(erro, tentativas, id);
  }
};

// ─── REPARO DE ESTOQUE ───────────────────────────────────────────
// Fila do que o Supabase recusou na hora de mexer no estoque. Ver a tabela
// estoque_reparo no schema para o porquê de ela existir.
const estoqueReparo = {
  registrar({ vendaId, produtoRemoteId, produtoNome, delta, contexto, etapa, motivo, saldoJaBaixado }) {
    // Não duplica: a mesma pendência (mesma venda, produto e etapa) pode ser
    // relatada de novo numa retentativa da venda inteira.
    const existente = db.prepare(`
      SELECT id FROM estoque_reparo
      WHERE resolvido = 0 AND IFNULL(venda_id,'') = IFNULL(?,'')
        AND IFNULL(produto_remote_id,'') = IFNULL(?,'') AND IFNULL(etapa,'') = IFNULL(?,'')
    `).get(vendaId || null, produtoRemoteId || null, etapa || null);
    if (existente) {
      db.prepare('UPDATE estoque_reparo SET motivo = ? WHERE id = ?').run(motivo || null, existente.id);
      return existente.id;
    }

    const id = uuidv4();
    db.prepare(`
      INSERT INTO estoque_reparo (id, venda_id, produto_remote_id, produto_nome, delta,
        contexto, etapa, motivo, saldo_ja_baixado, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)
    `).run(id, vendaId || null, produtoRemoteId || null, produtoNome || null, delta,
      JSON.stringify(contexto || {}), etapa || null, motivo || null,
      saldoJaBaixado ? 1 : 0, new Date().toISOString());
    return id;
  },

  getPendentes(limite = 50) {
    return db.prepare(`
      SELECT * FROM estoque_reparo WHERE resolvido = 0 ORDER BY created_at ASC LIMIT ?
    `).all(limite);
  },

  contarPendentes() {
    return db.prepare('SELECT COUNT(*) AS n FROM estoque_reparo WHERE resolvido = 0').get().n;
  },

  marcarResolvido(id) {
    db.prepare('UPDATE estoque_reparo SET resolvido = 1, resolvido_at = ? WHERE id = ?')
      .run(new Date().toISOString(), id);
  },

  marcarTentativa(id, motivo) {
    db.prepare('UPDATE estoque_reparo SET tentativas = tentativas + 1, motivo = ? WHERE id = ?')
      .run(motivo || null, id);
  },
};

// ─── Marketplace Pedidos ───────────────────────────────────────────
const mktPedidos = {
  salvar(contaId, canal, pedido) {
    const stmt = db.prepare(`
      INSERT INTO marketplace_pedidos (
        conta_id, canal, pedido_id, status_shopee, status_pagamento,
        cliente_nome, cliente_telefone, endereco_entrega, cliente_cidade, cliente_estado,
        valor_total, valor_produtos, valor_frete, valor_desconto,
        transportadora, metodo_envio, codigo_rastreio, shipping_id,
        data_pedido, data_prazo_envio, itens_json, dados_json, atualizado_em
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,datetime('now'))
      ON CONFLICT(conta_id, pedido_id) DO UPDATE SET
        status_shopee=excluded.status_shopee, status_pagamento=excluded.status_pagamento,
        cliente_nome=excluded.cliente_nome, valor_total=excluded.valor_total,
        codigo_rastreio=excluded.codigo_rastreio, itens_json=excluded.itens_json,
        dados_json=excluded.dados_json, atualizado_em=excluded.atualizado_em
    `);
    stmt.run(
      contaId, canal, String(pedido.pedido_id),
      pedido.status_shopee || null, pedido.status_pagamento || null,
      pedido.cliente_nome || null, pedido.cliente_telefone || null,
      pedido.endereco_entrega || null, pedido.cliente_cidade || null, pedido.cliente_estado || null,
      pedido.valor_total || 0, pedido.valor_produtos || 0, pedido.valor_frete || 0, pedido.valor_desconto || 0,
      pedido.transportadora || null, pedido.metodo_envio || null,
      pedido.codigo_rastreio || null, pedido.shipping_id || null,
      pedido.data_pedido || null, pedido.data_prazo_envio || null,
      JSON.stringify(pedido.itens || []), JSON.stringify(pedido.dados_raw || {})
    );
  },

  salvarLote(contaId, canal, pedidos) {
    const tx = db.transaction(list => list.forEach(p => this.salvar(contaId, canal, p)));
    tx(pedidos);
    return pedidos.length;
  },

  listar(contaId, filtros = {}, pagina = 0, porPagina = 50) {
    const conds = ['conta_id = ?'];
    const params = [contaId];
    if (filtros.status)  { conds.push('status_shopee = ?'); params.push(filtros.status); }
    if (filtros.busca)   { conds.push('(cliente_nome LIKE ? OR pedido_id LIKE ?)'); params.push(`%${filtros.busca}%`, `%${filtros.busca}%`); }
    if (filtros.base44)  { conds.push('base44_status = ?'); params.push(filtros.base44); }
    const where = `WHERE ${conds.join(' AND ')}`;
    const total = db.prepare(`SELECT COUNT(*) as n FROM marketplace_pedidos ${where}`).get(...params).n;
    const rows  = db.prepare(`SELECT * FROM marketplace_pedidos ${where} ORDER BY data_pedido DESC LIMIT ? OFFSET ?`).all(...params, porPagina, pagina * porPagina);
    return { rows, total, pagina, porPagina, totalPaginas: Math.ceil(total / porPagina) };
  },

  getPendentesBase44(contaId) {
    return db.prepare(`SELECT * FROM marketplace_pedidos WHERE conta_id = ? AND base44_status != 'enviado' ORDER BY data_pedido ASC`).all(contaId);
  },

  marcarEnviadoBase44(id, base44Id) {
    db.prepare(`UPDATE marketplace_pedidos SET base44_id = ?, base44_status = 'enviado', atualizado_em = datetime('now') WHERE id = ?`).run(base44Id, id);
  },

  marcarErroBase44(id, erro) {
    db.prepare(`UPDATE marketplace_pedidos SET base44_status = 'erro', atualizado_em = datetime('now') WHERE id = ?`).run(id);
  },

  getUltimaData(contaId) {
    const r = db.prepare(`SELECT MAX(data_pedido) as ultima FROM marketplace_pedidos WHERE conta_id = ?`).get(contaId);
    return r?.ultima || null;
  },

  getById(contaId, pedidoId) {
    return db.prepare('SELECT * FROM marketplace_pedidos WHERE conta_id = ? AND pedido_id = ?').get(contaId, String(pedidoId));
  },

  atualizarItens(contaId, pedidoId, itensJson, base44Status = 'pendente') {
    db.prepare(`UPDATE marketplace_pedidos SET itens_json = ?, base44_status = ?, atualizado_em = datetime('now') WHERE conta_id = ? AND pedido_id = ?`)
      .run(itensJson, base44Status, contaId, String(pedidoId));
  },
};

// ─── Marketplace Anúncios ──────────────────────────────────────────
const mktAnuncios = {
  salvarLote(contaId, canal, items) {
    const stmt = db.prepare(`
      INSERT INTO marketplace_anuncios (conta_id, canal, item_id, nome, status, preco, estoque, vendas, rating, imagem_url, dados_json, sincronizado_em)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
      ON CONFLICT(conta_id, item_id) DO UPDATE SET
        nome=excluded.nome, status=excluded.status, preco=excluded.preco,
        estoque=excluded.estoque, vendas=excluded.vendas, rating=excluded.rating,
        imagem_url=excluded.imagem_url, dados_json=excluded.dados_json, sincronizado_em=excluded.sincronizado_em
    `);
    const upsertMany = db.transaction(list => list.forEach(i => stmt.run(
      contaId, canal, String(i.item_id),
      i.item_name || i.nome || null,
      i.item_status || i.status || null,
      i.price_info?.[0]?.current_price ?? i.price_info?.[0]?.original_price ?? i.preco ?? null,
      i.stock_info_v2?.summary_info?.total_available_stock ?? i.estoque ?? null,
      i.sales ?? i.vendas ?? 0,
      i.item_rating?.rating_star ?? i.rating ?? null,
      i.image?.image_url_list?.[0] ?? i.imagem_url ?? null,
      JSON.stringify(i)
    )));
    upsertMany(items);
    return items.length;
  },

  listar(contaId, busca = '', status = '', pagina = 0, porPagina = 50) {
    const conds = ['conta_id = ?'];
    const params = [contaId];
    if (status) { conds.push('status = ?'); params.push(status); }
    if (busca)  { conds.push('nome LIKE ?'); params.push(`%${busca}%`); }
    const where = `WHERE ${conds.join(' AND ')}`;
    const total = db.prepare(`SELECT COUNT(*) as n FROM marketplace_anuncios ${where}`).get(...params).n;
    const rows  = db.prepare(`SELECT * FROM marketplace_anuncios ${where} ORDER BY nome LIMIT ? OFFSET ?`).all(...params, porPagina, pagina * porPagina);
    return { rows, total, pagina, porPagina, totalPaginas: Math.ceil(total / porPagina) };
  },

  getByItemId(contaId, itemId) {
    return db.prepare('SELECT * FROM marketplace_anuncios WHERE conta_id = ? AND item_id = ?').get(contaId, String(itemId));
  },

  salvarUm(contaId, canal, item) {
    return this.salvarLote(contaId, canal, [item]);
  },

  total(contaId) {
    return db.prepare('SELECT COUNT(*) as total, MAX(sincronizado_em) as ultima_sync FROM marketplace_anuncios WHERE conta_id = ?').get(contaId);
  },

  itemIdsExistentes(contaId) {
    return db.prepare('SELECT item_id FROM marketplace_anuncios WHERE conta_id = ?').all(contaId).map(r => r.item_id);
  },

  salvarBase44Id(contaId, itemId, base44Id) {
    db.prepare('UPDATE marketplace_anuncios SET base44_id = ? WHERE conta_id = ? AND item_id = ?').run(base44Id, contaId, String(itemId));
  },

  mapear(contaId, itemId, produtoId, produtoNome, produtoSku) {
    db.prepare(`UPDATE marketplace_anuncios SET
      produto_id = ?, produto_nome = ?, produto_sku = ?,
      status_mapeamento = 'mapeado', mapeado_em = datetime('now')
      WHERE conta_id = ? AND item_id = ?`
    ).run(produtoId, produtoNome, produtoSku || null, contaId, String(itemId));
  },

  getMapeamento(contaId, itemId) {
    return db.prepare('SELECT produto_id, produto_nome, produto_sku, status_mapeamento FROM marketplace_anuncios WHERE conta_id = ? AND item_id = ?').get(contaId, String(itemId));
  },

  getMapeamentoPorItemIds(contaId, itemIds) {
    if (!itemIds.length) return {};
    const placeholders = itemIds.map(() => '?').join(',');
    const rows = db.prepare(`SELECT item_id, produto_id, produto_nome, produto_sku, status_mapeamento FROM marketplace_anuncios WHERE conta_id = ? AND item_id IN (${placeholders})`).all(contaId, ...itemIds.map(String));
    const map = {};
    rows.forEach(r => { map[r.item_id] = r; });
    return map;
  },
};

// ─── ORÇAMENTOS ───────────────────────────────────────────────────
const orcamentos = {
  registrar(orc) {
    const id = uuidv4();
    const now = new Date().toISOString();
    // Numero PROVISORIO. O oficial nasce no servidor (`nextval`), que aceita
    // buracos por desenho — entao este palpite pode errar, e erra. Ele existe
    // so para a tela nao ficar sem referencia enquanto o sync nao volta;
    // `confirmarSincronizacao` o substitui pelo oficial.
    const ultimo = db.prepare('SELECT MAX(numero) as n FROM orcamentos').get();
    const numero = (ultimo?.n || 0) + 1;

    db.transaction(() => {
      db.prepare(`
        INSERT INTO orcamentos
        (id, numero, status, cliente_id, cliente_nome, cliente_telefone,
         vendedor_nome, forma_pagamento, validade_dias, subtotal, desconto, total, observacao, created_at, sync_status)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      `).run(
        id, numero, 'pendente',
        orc.cliente_id || null, orc.cliente_nome || null, orc.cliente_telefone || null,
        orc.vendedor_nome || null, orc.forma_pagamento || 'dinheiro', orc.validade_dias || 7,
        orc.subtotal || 0, orc.desconto || 0, orc.total || 0,
        orc.observacao || null, now, 'pending'
      );
      for (const item of (orc.itens || [])) {
        db.prepare(`
          INSERT INTO orcamento_itens
          (id, orcamento_id, produto_id, produto_nome, produto_sku, quantidade, preco_unitario, desconto, total)
          VALUES (?,?,?,?,?,?,?,?,?)
        `).run(
          uuidv4(), id,
          item.produto_id || null, item.produto_nome, item.produto_sku || null,
          item.quantidade, item.preco_unitario, item.desconto || 0, item.total
        );
      }
      db.prepare(`INSERT INTO sync_queue (id, entidade, operacao, payload, created_at) VALUES (?,?,?,?,?)`)
        .run(uuidv4(), 'orcamento', 'create', JSON.stringify({ orcamento_id: id }), now);
    })();

    return { id, numero };
  },

  // ── FASE 0.6C.1 — estado da operacao autenticada ────────────────────
  //
  // A chave nasce AQUI, antes de qualquer rede, e so morre quando o servidor
  // confirma. Enquanto ela existir, toda tentativa — imediata, retry da fila,
  // depois de reiniciar — usa a MESMA, e o servidor reconhece o replay.
  marcarOperacaoPendente(id, chave) {
    db.prepare('UPDATE orcamentos SET op_chave = ? WHERE id = ? AND op_chave IS NULL').run(chave, id);
  },

  // Confirmado pelo servidor: guarda o que ele decidiu e encerra a operacao.
  // `revisao`, `remote_id` e `numero` sao dele; o `id` local NAO muda — as
  // tres identidades (local, remota, numero comercial) seguem separadas.
  //
  // FASE 0.6C.2 — o `numero` passou a ser gravado aqui. Antes o servidor
  // devolvia o numero oficial e o cliente o descartava, ficando com o palpite
  // `MAX(numero)+1` para sempre. Quando o palpite errava (a sequencia do
  // servidor tem buracos, por desenho), o mesmo documento aparecia duas vezes
  // na tela: uma pelo numero local, outra pelo numero oficial vindo do cloud.
  confirmarSincronizacao(id, dados = {}) {
    db.prepare(orcSql.SQL_CONFIRMAR_SINCRONIZACAO)
      .run(...orcSql.paramsConfirmar(id, dados, new Date().toISOString()));
  },

  // Conflito de versao: nao repete, nao cai no legado, nao some. Fica visivel.
  marcarConflito(id) {
    db.prepare("UPDATE orcamentos SET sync_status = 'conflito', conflito_em = ?, op_chave = NULL WHERE id = ?")
      .run(new Date().toISOString(), id);
  },

  // Garante retry via fila caso a tentativa imediata (feita por quem chamou)
  // falhe ou o terminal esteja offline no momento da ação.
  _enfileirarUpdate(id) {
    const jaNaFila = db.prepare(
      "SELECT id FROM sync_queue WHERE entidade='orcamento' AND operacao='update' AND payload LIKE ? AND processado=0"
    ).get(`%"orcamento_id":"${id}"%`);
    if (!jaNaFila) {
      db.prepare(`INSERT INTO sync_queue (id, entidade, operacao, payload, created_at) VALUES (?,?,?,?,?)`)
        .run(uuidv4(), 'orcamento', 'update', JSON.stringify({ orcamento_id: id }), new Date().toISOString());
    }
  },

  listar(filtros = {}) {
    let where = '1=1';
    const params = [];
    if (filtros.status) { where += ' AND status = ?'; params.push(filtros.status); }
    if (filtros.busca) {
      const q = `%${filtros.busca.toLowerCase()}%`;
      where += ' AND (LOWER(cliente_nome) LIKE ? OR CAST(numero AS TEXT) LIKE ?)';
      params.push(q, q);
    }
    return db.prepare(`
      SELECT * FROM orcamentos WHERE ${where} ORDER BY created_at DESC LIMIT 200
    `).all(...params);
  },

  // Importa orçamentos de outros terminais vindos do cloud.
  //
  // FASE 0.6C.3 — a identidade é resolvida ANTES de escrever, e cada linha
  // vai no seu SAVEPOINT. Antes era um upsert por `ON CONFLICT(id)` dentro de
  // uma transação única: um orçamento nascido no legado (id local != id
  // remoto) virava INSERT, batia em `remote_id UNIQUE` e o rollback levava o
  // lote inteiro. Devolve o resumo para quem chamou poder contar.
  upsertBatch(orcamentos) {
    const now = new Date().toISOString();
    return db.transaction((items) => orcSql.reconciliarDoCloud(db, items, now))(orcamentos);
  },

  // FASE 0.6C.5 — operacao sobre documento que este terminal NAO mantem.
  //
  // Grava a OPERACAO, nunca o DOCUMENTO: nada entra em `orcamentos` nem em
  // `orcamento_itens`. A chave nasce aqui, em disco, antes da primeira
  // tentativa — e e ela que faz imediata + retry darem um efeito so.
  enfileirarOperacaoAlheia(op) {
    const chave = op.op_chave || `${op.orcamento_id}:r${Number(op.revisao_base || 0)}:${op.acao}`;
    const jaNaFila = db.prepare(
      "SELECT id FROM sync_queue WHERE entidade='orcamento_alheio' AND payload LIKE ? AND processado=0"
    ).get(`%"op_chave":"${chave}"%`);
    if (jaNaFila) return { id: jaNaFila.id, op_chave: chave, repetida: true };

    const id = uuidv4();
    db.prepare(`INSERT INTO sync_queue (id, entidade, operacao, payload, created_at) VALUES (?,?,?,?,?)`)
      .run(id, 'orcamento_alheio', op.acao, JSON.stringify({ ...op, op_chave: chave }),
           new Date().toISOString());
    return { id, op_chave: chave, repetida: false };
  },

  // FASE 0.6C.4 — as identidades que este terminal conhece, na forma como o
  // SERVIDOR as conhece (`remote_id ?? id`). E o que limita a busca por
  // cancelamentos ao que pode ser aplicado aqui.
  identidadesConhecidas(limite = 200) {
    return db.prepare(`SELECT COALESCE(remote_id, id) ident FROM orcamentos
       ORDER BY created_at DESC LIMIT ?`).all(limite).map((r) => r.ident);
  },

  // Cancelamento vindo do servidor. Estado terminal, nunca exclusao.
  aplicarCancelamentos(tombstones) {
    const now = new Date().toISOString();
    return db.transaction((itens) => orcSql.aplicarCancelamentosDoCloud(db, itens, now))(tombstones);
  },

  getById(id) {
    const orc = db.prepare('SELECT * FROM orcamentos WHERE id = ?').get(id);
    if (!orc) return null;
    orc.itens = db.prepare('SELECT * FROM orcamento_itens WHERE orcamento_id = ? ORDER BY rowid').all(id);
    return orc;
  },

  cancelar(id) {
    db.prepare(`UPDATE orcamentos SET status = 'cancelado', sync_status = 'pending' WHERE id = ?`).run(id);
    this._enfileirarUpdate(id);
  },

  atualizarRemoteId(id, remoteId) {
    db.prepare(`UPDATE orcamentos SET remote_id = ?, synced_at = ?, sync_status = 'synced' WHERE id = ?`)
      .run(remoteId, new Date().toISOString(), id);
  },

  atualizarCliente(id, clienteId, nome, telefone) {
    db.prepare(`UPDATE orcamentos SET cliente_id=?, cliente_nome=?, cliente_telefone=?, sync_status='pending' WHERE id=?`)
      .run(clienteId || null, nome || null, telefone || null, id);
    this._enfileirarUpdate(id);
  },

  marcarConvertido(id) {
    db.prepare(`UPDATE orcamentos SET status = 'convertido', sync_status = 'pending' WHERE id = ?`).run(id);
    this._enfileirarUpdate(id);
  },

  atualizar(id, dados) {
    db.prepare(`
      UPDATE orcamentos SET
        cliente_id = ?, cliente_nome = ?, cliente_telefone = ?,
        forma_pagamento = ?, validade_dias = ?,
        subtotal = ?, desconto = ?, total = ?,
        observacao = ?, sync_status = 'pending'
      WHERE id = ?
    `).run(
      dados.cliente_id || null, dados.cliente_nome || null, dados.cliente_telefone || null,
      dados.forma_pagamento || null, dados.validade_dias || 7,
      dados.subtotal || 0, dados.desconto || 0, dados.total || 0,
      dados.observacao || null, id
    );
    // Substituir itens
    db.prepare('DELETE FROM orcamento_itens WHERE orcamento_id = ?').run(id);
    const ins = db.prepare(`INSERT INTO orcamento_itens
      (id, orcamento_id, produto_id, produto_nome, produto_sku, quantidade, preco_unitario, desconto, total)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const item of (dados.itens || [])) {
      ins.run(uuidv4(), id, item.produto_id || null, item.produto_nome, item.produto_sku || null,
        item.quantidade, item.preco_unitario, item.desconto || 0, item.total);
    }
    this._enfileirarUpdate(id);
  },

  // Monta payload de sync resolvendo remote_ids dos produtos
  payloadSync(id) {
    const orc = this.getById(id);
    if (!orc) return null;
    return {
      ...orc,
      itens: orc.itens.map(i => {
        const prod = i.produto_id
          ? db.prepare('SELECT remote_id FROM produtos WHERE id = ?').get(i.produto_id)
          : null;
        return { ...i, produto_remote_id: prod?.remote_id || null };
      }),
    };
  },
};

// ─── SUGESTÕES DE PRODUTOS ────────────────────────────────────────
const sugestoes = {
  // Produtos frequentemente comprados junto com os itens do carrinho
  porCarrinho(produtoIds) {
    if (!produtoIds || produtoIds.length === 0) return [];
    const placeholders = produtoIds.map(() => '?').join(',');
    return db.prepare(`
      SELECT p.id, p.nome, p.emoji, p.preco_venda as preco,
             COUNT(*) as frequencia
      FROM venda_itens vi
      JOIN vendas v ON v.id = vi.venda_id
      JOIN venda_itens vi2 ON vi2.venda_id = v.id
      JOIN produtos p ON p.id = vi2.produto_id
      WHERE vi.produto_id IN (${placeholders})
        AND vi2.produto_id NOT IN (${placeholders})
        AND v.status = 'finalizada'
        AND p.ativo = 1
      GROUP BY vi2.produto_id
      ORDER BY frequencia DESC
      LIMIT 6
    `).all(...produtoIds, ...produtoIds);
  },

  // Produtos que o cliente costuma comprar (não estão no carrinho)
  porCliente(clienteId, produtoIdsNoCarrinho) {
    if (!clienteId) return [];
    const excluir = produtoIdsNoCarrinho || [];
    const placeholders = excluir.length > 0 ? excluir.map(() => '?').join(',') : "'__nenhum__'";
    return db.prepare(`
      SELECT p.id, p.nome, p.emoji, p.preco_venda as preco,
             COUNT(*) as frequencia
      FROM venda_itens vi
      JOIN vendas v ON v.id = vi.venda_id
      JOIN produtos p ON p.id = vi.produto_id
      WHERE v.cliente_id = ?
        AND vi.produto_id NOT IN (${placeholders})
        AND v.status = 'finalizada'
        AND p.ativo = 1
      GROUP BY vi.produto_id
      ORDER BY frequencia DESC
      LIMIT 6
    `).all(clienteId, ...excluir);
  },

  // Fallback: produtos mais vendidos no geral (excluindo os do carrinho)
  maisVendidos(produtoIdsNoCarrinho) {
    const excluir = produtoIdsNoCarrinho || [];
    const placeholders = excluir.length > 0 ? excluir.map(() => '?').join(',') : "'__nenhum__'";
    return db.prepare(`
      SELECT p.id, p.nome, p.emoji, p.preco_venda as preco,
             COUNT(*) as frequencia
      FROM venda_itens vi
      JOIN vendas v ON v.id = vi.venda_id
      JOIN produtos p ON p.id = vi.produto_id
      WHERE vi.produto_id NOT IN (${placeholders})
        AND v.status = 'finalizada'
        AND p.ativo = 1
      GROUP BY vi.produto_id
      ORDER BY frequencia DESC
      LIMIT 6
    `).all(...excluir);
  },
};

module.exports = {
  initialize,
  db: () => db,
  produtos,
  clientes,
  sugestoes,
  vendedores,
  contasReceber,
  creditosCliente,
  vendas,
  estoque,
  produtoLocalizacao,
  faltas,
  entregas,
  orcamentos,
  sync: syncQueue,
  estoqueReparo,
  mktAnuncios,
  mktPedidos,
};
