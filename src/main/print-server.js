/**
 * print-server.js — Servidor de impressão local em rede
 *
 * CAIXA: inicia servidor HTTP na porta configurada, recebe jobs e imprime localmente.
 * Terminais de venda: POST /imprimir para o IP do CAIXA.
 */

const http = require('http');
const { BrowserWindow } = require('electron');
const Store = require('electron-store');
const fetch = require('node-fetch');

const store = new Store();

let server = null;
const fila = [];
let imprimindo = false;

// A mensagem do rodape é digitada pelo operador e entra direto no HTML do
// cupom. Sem escapar, um `<` perdido quebraria o layout impresso.
function escaparHtml(txt) {
  return String(txt)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// ─── Geração do HTML do cupom ────────────────────────────────────────────────

// Configurações por layout
const LAYOUTS = {
  // Compacto: fonte menor, ideal para 58mm ou quem quer economizar papel
  compacto: { largura: '72mm', fonteBase: '8pt', fonteSm: '7pt', fonteLg: '11pt', fonteTotal: '11pt', margem: '3mm 2mm' },
  // Padrão: equilibrado, 72mm
  padrao:   { largura: '72mm', fonteBase: '9.5pt', fonteSm: '8pt', fonteLg: '13pt', fonteTotal: '12pt', margem: '4mm 3mm' },
  // Grande: fonte maior, mais fácil de ler
  grande:   { largura: '72mm', fonteBase: '12pt', fonteSm: '10pt', fonteLg: '16pt', fonteTotal: '15pt', margem: '4mm 3mm' },
};

// QUEM MANDA NA MENSAGEM DO RODAPE, EM ORDEM.
//
// 1. `config.cupom_mensagem` — a sobreposicao DESTE terminal, quando tem
//    texto. Campo em branco e "nao configurei aqui", nao "quero cupom sem
//    rodape": existe UM lugar para desligar o rodape, e e o da empresa.
//    Duas formas de desligar a mesma coisa so produzem duvida depois.
// 2. `config.cupom_mensagem_empresa` — o que o sync trouxe do servidor. E a
//    mesma linha que alimenta o comprovante em PDF, entao papel e PDF saem
//    iguais. String vazia AQUI desliga o rodape, porque e decisao da empresa.
// 3. o texto de sempre, para quem nunca configurou em lugar nenhum.
//
// A empresa vem antes do padrao e depois do local de proposito: o valor
// central e o normal, a excecao e local e tem que ser deliberada.
function mensagemDoCupom() {
  const local = store.get('config.cupom_mensagem');
  if (typeof local === 'string' && local.trim() !== '') return local;
  const empresa = store.get('config.cupom_mensagem_empresa');
  if (typeof empresa === 'string') return empresa;
  return 'Obrigado pela preferencia!';
}

/**
 * O bloco de entrega dentro do cupom de VENDA.
 *
 * Existia o `gerarHtmlCupomEntrega`, um documento separado, impresso por um
 * botao dentro do modal de entrega. Quem fechava a venda e mandava imprimir o
 * cupom recebia o cupom normal — sem nome, sem telefone, sem endereco —, e
 * entao nao tinha papel nenhum para mandar junto com a mercadoria.
 *
 * Aqui o endereco entra no proprio cupom da venda. O comprovante de entrega
 * continua existindo para quem quer a via assinada pelo entregador; este bloco
 * resolve o caso comum, que e "imprimi o cupom e preciso saber para onde vai".
 */
function blocoDeEntrega(e, L) {
  if (!e) return '';
  const esc = (v) => escaparHtml(String(v ?? '').trim());
  const linha1 = [e.logradouro, e.numero].filter(Boolean).join(', ');
  const linha2 = [e.complemento, e.bairro].filter(Boolean).join(' - ');
  const linha3 = [e.cidade, e.estado, e.cep].filter(Boolean).join(' - ');

  // Sem nenhuma das tres linhas nao ha endereco: imprimir o titulo sozinho
  // daria a impressao de que o dado existe e esta em branco.
  if (!linha1 && !linha2 && !linha3) return '';

  const turnos = { manha: 'Manha', tarde: 'Tarde', noite: 'Noite', qualquer: 'Qualquer periodo' };
  const turno = turnos[e.turno] || e.turno || '';
  const data = e.data_agendada || e.data_entrega
    ? new Date(String(e.data_agendada || e.data_entrega) + 'T12:00:00').toLocaleDateString('pt-BR')
    : '';
  const quando = [data, turno].filter(Boolean).join(' - ');

  return `
  <hr class="sep">
  <div class="rotulo">Entregar em</div>
  ${linha1 ? `<div class="bold" style="font-size:${L.fonteBase}">${esc(linha1)}</div>` : ''}
  ${linha2 ? `<div>${esc(linha2)}</div>` : ''}
  ${linha3 ? `<div>${esc(linha3)}</div>` : ''}
  ${e.referencia ? `<div class="sm">Ref.: ${esc(e.referencia)}</div>` : ''}
  ${e.cliente_telefone ? `<div>Tel.: ${esc(e.cliente_telefone)}</div>` : ''}
  ${quando ? `<div class="bold" style="margin-top:3px">Entrega: ${esc(quando)}</div>` : ''}
  ${e.observacao ? `<div class="sm" style="margin-top:2px">${esc(e.observacao)}</div>` : ''}`;
}

// Devolução (venda negativa): a forma gravada diz como o cliente recebeu.
// 'devolucao' é crédito na conta; as outras são saída real do caixa (1.24).
function rotuloDevolucao(forma) {
  return ({
    devolucao: 'CRÉDITO NA CARTEIRA DO CLIENTE',
    dinheiro:  'DEVOLVIDO EM DINHEIRO',
    pix:       'ESTORNADO NO PIX',
    debito:    'ESTORNADO NO DÉBITO',
    credito:   'ESTORNADO NO CRÉDITO',
  })[forma] || 'DEVOLUÇÃO';
}

function gerarHtmlCupom(dados) {
  const { numero, empresa_nome, vendedor_nome, cliente_nome, itens = [],
          subtotal = 0, desconto = 0, total = 0, forma_pagamento = '',
          valor_pago = 0, troco = 0, created_at, observacao = '',
          entrega = null } = dados;

  const layoutNome = store.get('config.cupom_layout') || 'padrao';
  const L = LAYOUTS[layoutNome] || LAYOUTS.padrao;

  // Mensagem de rodape configuravel (Configuracoes > Impressao).
  //
  // Fica no store do terminal, do lado de `cupom_layout`. Se um dia for
  // centralizada por empresa, muda so a origem desta linha — o cupom ja le
  // de um lugar so.
  //
  // Sem configuracao, vale o texto de sempre: quem nunca abriu a tela nao
  // perde o rodape que ja tinha.
  const mensagem = String(mensagemDoCupom()).trim();

  const fmt = (v) => Number(v || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const data = created_at ? new Date(created_at).toLocaleString('pt-BR') : new Date().toLocaleString('pt-BR');

  const linhas = itens.map(i => {
    const qtd = Number(i.quantidade || 0);
    const preco = Number(i.preco_unitario || 0);
    const sub = Number(i.subtotal || i.total || 0);
    return `
      <tr>
        <td colspan="2" style="padding-top:5px;font-weight:bold">${escaparHtml(i.produto_nome ?? '')}</td>
      </tr>
      <tr>
        <td style="color:#555">${Math.abs(qtd)} x R$ ${fmt(preco)}</td>
        <td style="text-align:right;font-weight:bold">R$ ${fmt(Math.abs(sub))}</td>
      </tr>`;
  }).join('');

  // O RABICHO DE PAPEL, em numero de linhas em branco no fim.
  //
  // Uma venda de um item so saia com uns quatro centimetros de papel — curto
  // demais para o cliente guardar e, em impressora sem serrilha, curto demais
  // para destacar sem puxar o proximo cupom junto. Zero por padrao: quem nao
  // configurou nada continua recebendo o cupom do mesmo tamanho de sempre.
  const extras = Math.max(0, Math.min(12, Number(store.get('config.cupom_linhas_extras') || 0)));

  return `<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8">
<style>
  @page { size: ${L.largura} auto; margin: ${L.margem}; }
  * { box-sizing: border-box; }
  body {
    font-family: 'Courier New', Courier, monospace;
    font-size: ${L.fonteBase};
    color: #000;
    background: #fff;
    width: ${L.largura};
    margin: 0; padding: 0;
  }
  .center { text-align: center; }
  .right  { text-align: right; }
  .bold   { font-weight: bold; }
  .sm     { font-size: ${L.fonteSm}; }
  .lg     { font-size: ${L.fonteLg}; }
  .sep    { border: none; border-top: 1px dashed #000; margin: 6px 0; }
  table   { width: 100%; border-collapse: collapse; }
  td      { vertical-align: top; padding: 1px 0; }
  .total-row td { font-size: ${L.fonteTotal}; font-weight: bold; padding-top: 6px; }
  /* O rotulo do bloco: pequeno e discreto, porque quem precisa ser lido e o
     dado embaixo dele, nao a palavra "Cliente". */
  .rotulo { font-size: ${L.fonteSm}; color: #555; text-transform: uppercase; }
</style>
</head>
<body>
  <div class="center bold lg">${escaparHtml(empresa_nome || 'PDV VARGAS')}</div>
  <div class="center sm">Venda #${numero}</div>
  <div class="center sm">${data}</div>
  ${vendedor_nome ? `<div class="center sm">Vendedor: ${escaparHtml(vendedor_nome)}</div>` : ''}

  ${cliente_nome ? `
  <hr class="sep">
  <div class="rotulo">Cliente</div>
  <div class="bold">${escaparHtml(cliente_nome)}</div>` : ''}

  ${blocoDeEntrega(entrega, L)}

  <hr class="sep">

  <table>${linhas}</table>
  <hr class="sep">

  ${desconto > 0 ? `
  <table><tr>
    <td>Subtotal</td><td class="right">R$ ${fmt(subtotal)}</td>
  </tr><tr>
    <td>Desconto</td><td class="right">- R$ ${fmt(desconto)}</td>
  </tr></table>` : ''}

  <table class="total-row"><tr>
    <td>${Number(total) < 0 ? 'DEVOLVIDO' : 'TOTAL'}</td><td class="right">R$ ${fmt(Math.abs(total))}</td>
  </tr></table>

  ${Number(total) < 0 ? `
  <div style="margin-top:6px;font-size:${L.fonteSm}">
    <strong>${escaparHtml(rotuloDevolucao(forma_pagamento))}</strong>
  </div>` : `
  <div style="margin-top:6px;font-size:${L.fonteSm}">
    Pagamento: <strong>${({ credito_cliente: 'CRÉDITO DO CLIENTE', carteira: 'CARTEIRA' }[forma_pagamento] || (forma_pagamento || '').toUpperCase())}</strong>
    ${valor_pago > 0 ? `<br>Recebido: R$ ${fmt(valor_pago)}` : ''}
    ${troco > 0     ? `<br>Troco: R$ ${fmt(troco)}`         : ''}
  </div>`}

  ${observacao ? `<hr class="sep"><div class="sm">📝 ${escaparHtml(observacao)}</div>` : ''}

  ${mensagem ? `<hr class="sep">
  <div class="center sm" style="margin-top:4px;white-space:pre-line">${escaparHtml(mensagem)}</div>` : ''}
  ${'<br>'.repeat(extras)}
</body>
</html>`;
}

// ─── Cupom de Entrega ────────────────────────────────────────────────────────

function gerarHtmlCupomEntrega(dados) {
  const {
    empresa_nome = 'PDV VARGAS',
    cliente_nome, cliente_telefone, cliente_doc,
    logradouro, numero, complemento, bairro, cidade, estado, cep,
    referencia, obs,
    data_entrega, turno,
    itens = [],
    total_entrega = 0,
    numero_venda,
    emitido_em,
  } = dados;

  const fmt = (v) => Number(v || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const agora = emitido_em ? new Date(emitido_em).toLocaleString('pt-BR') : new Date().toLocaleString('pt-BR');

  const turnoLabel = { manha: 'Manhã', tarde: 'Tarde', noite: 'Noite', qualquer: 'Qualquer período' }[turno] || turno || '';

  const dataFmt = data_entrega
    ? new Date(data_entrega + 'T12:00:00').toLocaleDateString('pt-BR', { weekday: 'long', day: '2-digit', month: '2-digit', year: 'numeric' })
    : '—';

  const enderecoLinha1 = [logradouro, numero].filter(Boolean).join(', ');
  const enderecoLinha2 = [complemento, bairro].filter(Boolean).join(' — ');
  const enderecoLinha3 = [cidade, estado, cep].filter(Boolean).join(' - ');

  const linhasItens = itens.map(i => `
    <tr>
      <td colspan="2" style="padding-top:5px;font-weight:bold">${i.produto_nome}</td>
    </tr>
    <tr>
      <td style="color:#555">${Math.abs(i.quantidade || 1)} un</td>
      <td style="text-align:right">R$ ${fmt(Math.abs(i.total || 0))}</td>
    </tr>`).join('');

  return `<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8">
<style>
  @page { size: 72mm auto; margin: 4mm 3mm; }
  * { box-sizing: border-box; }
  body {
    font-family: 'Courier New', Courier, monospace;
    font-size: 9.5pt;
    color: #000;
    background: #fff;
    width: 72mm;
    margin: 0;
    padding: 0;
  }
  .center { text-align: center; }
  .right  { text-align: right; }
  .bold   { font-weight: bold; }
  .sm     { font-size: 8pt; }
  .lg     { font-size: 13pt; }
  .xl     { font-size: 15pt; }
  .sep    { border: none; border-top: 1px dashed #000; margin: 6px 0; }
  .sep2   { border: none; border-top: 2px solid #000; margin: 6px 0; }
  table   { width: 100%; border-collapse: collapse; }
  td      { vertical-align: top; padding: 1px 0; }
  .bloco  { margin-bottom: 8px; }
  .label  { font-size: 7.5pt; color: #555; text-transform: uppercase; margin-bottom: 1px; }
  .val    { font-size: 9.5pt; }
  .agenda-box {
    border: 2px solid #000;
    border-radius: 2px;
    padding: 6px 8px;
    margin: 8px 0;
    text-align: center;
  }
</style>
</head>
<body>

  <div class="center bold lg">${empresa_nome}</div>
  <div class="center bold" style="font-size:11pt;letter-spacing:1px;margin-top:2px">COMPROVANTE DE ENTREGA</div>
  <div class="center sm">${agora}</div>
  ${numero_venda ? `<div class="center sm">Pedido #${numero_venda}</div>` : ''}

  <hr class="sep2">

  <div class="bloco">
    <div class="label">Cliente</div>
    <div class="val bold">${cliente_nome || '—'}</div>
    ${cliente_telefone ? `<div class="val">Tel: ${cliente_telefone}</div>` : ''}
    ${cliente_doc ? `<div class="val sm">Doc: ${cliente_doc}</div>` : ''}
  </div>

  <hr class="sep">

  <div class="bloco">
    <div class="label">Endereco de Entrega</div>
    <div class="val bold">${enderecoLinha1 || '—'}</div>
    ${enderecoLinha2 ? `<div class="val">${enderecoLinha2}</div>` : ''}
    ${enderecoLinha3 ? `<div class="val">${enderecoLinha3}</div>` : ''}
  </div>

  ${referencia ? `
  <div class="bloco">
    <div class="label">Ponto de Referencia</div>
    <div class="val">${referencia}</div>
  </div>` : ''}

  ${obs ? `
  <div class="bloco">
    <div class="label">Observacao / Instrucao</div>
    <div class="val sm">${obs}</div>
  </div>` : ''}

  <div class="agenda-box">
    <div class="label" style="color:#000">Agendamento</div>
    <div class="bold xl">${dataFmt}</div>
    ${turnoLabel ? `<div class="bold" style="margin-top:3px;font-size:11pt">Periodo: ${turnoLabel}</div>` : ''}
  </div>

  <hr class="sep">

  <div class="label">Itens para Entrega</div>
  <table>${linhasItens}</table>
  <hr class="sep">

  <table>
    <tr>
      <td class="bold" style="font-size:11pt">TOTAL ENTREGA</td>
      <td class="right bold" style="font-size:11pt">R$ ${fmt(total_entrega)}</td>
    </tr>
  </table>

  <hr class="sep">
  <div class="center sm" style="margin-top:6px">Obrigado pela preferencia!</div>
  <div class="center sm" style="margin-top:2px">_____________________________</div>
  <div class="center sm" style="margin-top:2px">Assinatura do Entregador</div>
  <div class="center sm" style="margin-top:10px">_____________________________</div>
  <div class="center sm" style="margin-top:2px">Assinatura / Ciencia do Cliente</div>
  <br><br>
</body>
</html>`;
}

// ─── Comprovante de pagamento de carteira ────────────────────────────────────
//
// O cliente sai com o papel na mão: quanto pagou, em quê, quais contas
// quitou e quanto ficou devendo. Acaba o "eu paguei dia 5" sem prova de
// nenhum dos lados — o código do lote no rodapé é o mesmo que fica gravado
// no sistema.

const ROTULO_FORMA = { dinheiro: 'Dinheiro', pix: 'PIX', debito: 'Débito', credito: 'Crédito', credito_loja: 'Crédito da loja' };

function gerarHtmlComprovanteCarteira(dados) {
  const {
    empresa_nome = 'PDV VARGAS', cliente_nome, forma, operador, itens = [],
    total = 0, abertoAntes = 0, abertoDepois = 0, loteId, emitidoEm,
  } = dados;
  const fmt = (v) => Number(v || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const quando = new Date(emitidoEm || Date.now()).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' });

  const linhas = itens.map(i => `
    <tr>
      <td>${escaparHtml(i.doc || 'Conta')}${i.quitou ? '' : `<br><span class="sm">parcial${i.restanteConta != null ? ` · resta R$ ${fmt(i.restanteConta)}` : ''}</span>`}</td>
      <td class="right">R$ ${fmt(i.valor)}</td>
    </tr>`).join('');

  return `<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8">
<style>
  @page { size: 72mm auto; margin: 4mm 3mm; }
  * { box-sizing: border-box; }
  body { font-family: 'Courier New', Courier, monospace; font-size: 9.5pt; color: #000; background: #fff; width: 72mm; margin: 0; padding: 0; }
  .center { text-align: center; } .right { text-align: right; } .bold { font-weight: bold; }
  .sm { font-size: 8pt; } .lg { font-size: 13pt; }
  .sep { border: none; border-top: 1px dashed #000; margin: 6px 0; }
  .sep2 { border: none; border-top: 2px solid #000; margin: 6px 0; }
  table { width: 100%; border-collapse: collapse; } td { vertical-align: top; padding: 1px 0; }
</style>
</head>
<body>
  <div class="center bold lg">${escaparHtml(empresa_nome)}</div>
  <div class="center bold" style="font-size:11pt;letter-spacing:1px;margin-top:2px">COMPROVANTE DE PAGAMENTO</div>
  <div class="center sm">${quando}</div>
  <hr class="sep2">
  <div><span class="sm">CLIENTE</span><br><span class="bold">${escaparHtml(cliente_nome || '')}</span></div>
  <div style="margin-top:4px"><span class="sm">FORMA</span><br>${escaparHtml(ROTULO_FORMA[forma] || forma || '')}</div>
  ${operador ? `<div style="margin-top:4px"><span class="sm">RECEBIDO POR</span><br>${escaparHtml(operador)}</div>` : ''}
  <hr class="sep">
  <div class="sm bold">CONTAS PAGAS</div>
  <table>${linhas}</table>
  <hr class="sep2">
  <table>
    <tr><td class="bold lg">TOTAL PAGO</td><td class="right bold lg">R$ ${fmt(total)}</td></tr>
  </table>
  <hr class="sep">
  <table>
    <tr><td>Devia antes</td><td class="right">R$ ${fmt(abertoAntes)}</td></tr>
    <tr><td class="bold">Saldo em aberto</td><td class="right bold">R$ ${fmt(abertoDepois)}</td></tr>
  </table>
  <hr class="sep">
  ${loteId ? `<div class="center sm">Código ${escaparHtml(String(loteId).slice(0, 8).toUpperCase())}</div>` : ''}
  <div class="center sm" style="margin-top:4px">Guarde este comprovante.</div>
  <br><br>
</body>
</html>`;
}

// ─── Impressão local (via Electron) ─────────────────────────────────────────

async function imprimirLocal(dados) {
  return new Promise((resolve) => {
    const win = new BrowserWindow({
      show: false,
      width: 320,
      height: 800,
      webPreferences: { nodeIntegration: false, contextIsolation: true },
    });

    const html = dados._html || gerarHtmlCupom(dados);
    win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));

    win.webContents.once('did-finish-load', () => {
      const nomePrinter = store.get('config.impressora_nome') || '';
      const opts = {
        silent: true,
        printBackground: false,
        color: false,
        margins: { marginType: 'none' },
        pageSize: { width: 72000, height: 999000 }, // microns — 72mm × comprimento auto
        scaleFactor: 100,
      };
      if (nomePrinter) opts.deviceName = nomePrinter;

      win.webContents.print(opts, (success, failureReason) => {
        win.destroy();
        if (success) {
          console.log('[PRINT] Impresso com sucesso');
        } else {
          console.warn('[PRINT] Falha:', failureReason);
        }
        resolve({ success, failureReason: failureReason || null });
      });
    });

    win.webContents.once('did-fail-load', (_, code, desc) => {
      win.destroy();
      resolve({ success: false, failureReason: desc });
    });
  });
}

// ─── Fila de impressão ───────────────────────────────────────────────────────

async function processarFila() {
  if (imprimindo || fila.length === 0) return;
  imprimindo = true;
  const job = fila.shift();
  let desfecho;
  try {
    desfecho = await imprimirLocal(job.dados);
  } catch (e) {
    console.warn('[PRINT] Erro no job:', e.message);
    desfecho = { success: false, failureReason: e.message };
  }
  imprimindo = false;
  job.resolve(desfecho || { success: false, failureReason: 'sem resposta da impressora' });
  if (fila.length > 0) setImmediate(processarFila);
}

// A fila existe para nao abrir duas janelas de impressao ao mesmo tempo. O que
// ela NAO pode fazer e engolir o desfecho: `imprimirLocal` ja sabe se o cupom
// saiu (`webContents.print` devolve `success` e `failureReason`), e antes esse
// resultado morria aqui dentro. Quem chamou recebia `undefined` e nao tinha
// como distinguir impresso de nao impresso -- foi assim que a tela passou a
// avisar "Enviado para impressao" sem nada ter saido.
function adicionarNaFila(dados) {
  return new Promise((resolve) => {
    fila.push({ dados, resolve });
    processarFila();
  });
}

// ─── Servidor HTTP (modo CAIXA) ──────────────────────────────────────────────

function start(port) {
  if (server) return { ok: true, ja_rodando: true };
  port = port || store.get('config.print_server_porta') || 3001;

  server = http.createServer((req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Content-Type', 'application/json');

    if (req.method === 'GET' && req.url === '/ping') {
      res.writeHead(200);
      res.end(JSON.stringify({ ok: true, fila: fila.length, imprimindo }));
      return;
    }

    if (req.method === 'POST' && req.url === '/imprimir') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', async () => {
        try {
          const dados = JSON.parse(body);
          // Responder antes de imprimir era prometer pelo outro. O terminal
          // que vendeu recebia `ok: true` e avisava "Enviado para impressao"
          // enquanto, aqui, o job podia falhar calado. Agora a resposta
          // espera o desfecho.
          //
          // Com teto: impressora travada nao pode prender o balcao. Estourou
          // o teto, a resposta e honesta tambem — `pendente`, nem sucesso
          // nem fracasso, e sem `erro` para nao acusar o que nao se sabe.
          const TETO_MS = 8000;
          const desfecho = await Promise.race([
            adicionarNaFila(dados),
            new Promise(r => setTimeout(() => r(null), TETO_MS)),
          ]);
          res.writeHead(200);
          if (!desfecho) {
            res.end(JSON.stringify({ ok: true, pendente: true, posicao_fila: fila.length }));
          } else if (desfecho.success) {
            res.end(JSON.stringify({ ok: true }));
          } else {
            res.end(JSON.stringify({ ok: false, erro: desfecho.failureReason || 'a impressora nao respondeu' }));
          }
        } catch (e) {
          res.writeHead(400);
          res.end(JSON.stringify({ erro: e.message }));
        }
      });
      return;
    }

    res.writeHead(404);
    res.end(JSON.stringify({ erro: 'Rota não encontrada' }));
  });

  server.on('error', (err) => {
    console.error('[PRINT SERVER] Erro ao iniciar:', err.message);
    server = null;
  });

  server.listen(port, '0.0.0.0', () => {
    console.log(`[PRINT SERVER] Ativo em 0.0.0.0:${port}`);
  });

  return { ok: true, porta: port };
}

function stop() {
  if (!server) return;
  server.close(() => console.log('[PRINT SERVER] Encerrado'));
  server = null;
}

function isRunning() { return !!server; }

// ─── Envio para servidor remoto (terminais de venda) ─────────────────────────

async function enviarParaServidor(dados) {
  const ip = store.get('config.print_server_ip') || '';
  if (!ip) throw new Error('IP do servidor de impressão não configurado');
  // Aceita URL completa (tunnel Cloudflare) ou IP:porta local
  const url = ip.startsWith('http://') || ip.startsWith('https://')
    ? ip.replace(/\/$/, '') + '/imprimir'
    : `http://${ip}/imprimir`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(dados),
    // Maior que o teto de 8s que o servidor usa para esperar o desfecho do
    // job. Menor, e o lado de ca desistiria no exato instante em que o outro
    // ia contar se o cupom saiu.
    timeout: 12000,
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`Servidor retornou ${res.status}: ${txt}`);
  }
  return res.json();
}

async function listarImpressoras(win) {
  if (!win) return [];
  try {
    const lista = await win.webContents.getPrintersAsync();
    return lista.map(p => ({ name: p.name, descricao: p.description || p.name, padrao: p.isDefault }));
  } catch {
    return [];
  }
}

// ─── HTML de orçamento — mesmo formato térmico do cupom de venda ────────────
// (o antigo era em layout A4/Arial, impresso numa impressora térmica de 80mm
// — o driver espremia tudo pra caber e ficava ilegível)

function gerarHtmlOrcamento(dados) {
  const { numero, empresa_nome = '', vendedor_nome = '', cliente_nome = '',
          cliente_telefone = '', forma_pagamento = '', validade_dias = 7,
          subtotal = 0, desconto = 0, total = 0, observacao = '',
          itens = [], created_at, negociacao = null } = dados;

  const fmt   = v => Number(v || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const data  = created_at ? new Date(created_at).toLocaleDateString('pt-BR') : new Date().toLocaleDateString('pt-BR');
  const venc  = (() => {
    const d = created_at ? new Date(created_at) : new Date();
    d.setDate(d.getDate() + (validade_dias || 7));
    return d.toLocaleDateString('pt-BR');
  })();
  const formaMap = { dinheiro:'Dinheiro', pix:'PIX', credito:'Cartão de Crédito',
    debito:'Cartão de Débito', boleto:'Boleto', outros:'A Combinar', carteira:'Crédito Loja',
    credito_cliente:'Crédito do cliente' };
  const formaTxt = formaMap[forma_pagamento] || forma_pagamento || '—';
  const descItens = itens.reduce((s, i) => s + (Number(i.desconto) || 0), 0);

  // Quando a negociacao esta junto, o item sai pelo preco CHEIO e a promocao
  // reaparece no bloco de condicoes. A marca aponta de onde vem o desconto
  // sem repetir numero — numero repetido convida o cliente a refazer a conta
  // e a achar um erro que nao existe.
  const porProduto = new Map((negociacao?.itens || []).map(i => [i.produto_id, i]));

  const linhasItens = itens.map(i => {
    const qtd  = Number(i.quantidade || 0);
    const neg = porProduto.get(i.produto_id);
    const exibido = (negociacao?.aplicaEstrategia && neg) ? Number(neg.precoCheio) : Number(i.preco_unitario || 0);
    const unit = exibido;
    // O total da linha acompanha o unitario. Mostrar "1 × R$ 300,00" com total
    // de R$ 270,00 na linha de baixo é o tipo de incoerencia que o cliente
    // acha em dois segundos e usa para desconfiar do resto do papel.
    //
    // Desconto por item nao entra quando a estrategia aplica — mesma escolha
    // do web em `totalItemExibido`: o desconto do item ja esta refletido no
    // preco praticado, e some dentro do desconto a vista.
    const tot  = (negociacao?.aplicaEstrategia && neg) ? exibido * qtd : Number(i.total || 0);
    return `
      <tr><td colspan="2" class="prod-nome">${i.produto_nome || ''}</td></tr>
      <tr>
        <td class="prod-calc">${qtd} × R$ ${fmt(unit)}${Number(i.desconto) > 0 ? `<br><span class="desc-tag">desconto: − R$ ${fmt(i.desconto)}</span>` : ''}</td>
        <td class="right prod-total">R$ ${fmt(tot)}</td>
      </tr>
      ${(negociacao?.aplicaEstrategia && neg?.temPromo) ? `
      <tr><td colspan="2" class="prod-avista">★ à vista R$ ${fmt(neg.precoPraticado * qtd)} — economiza R$ ${fmt(tot - neg.precoPraticado * qtd)}</td></tr>` : ''}`;
  }).join('');

  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="UTF-8">
<style>
  @page { size: 72mm auto; margin: 4mm 3mm; }
  * { box-sizing: border-box; }
  body {
    font-family: 'Courier New', Courier, monospace;
    font-size: 12pt; color: #000; background: #fff;
    width: 72mm; margin: 0; padding: 0;
  }
  .center { text-align: center; }
  .right  { text-align: right; }
  .bold   { font-weight: bold; }
  .sm     { font-size: 10pt; }
  .lg     { font-size: 17pt; }
  .sep    { border: none; border-top: 1px dashed #000; margin: 8px 0; }
  .sep2   { border: none; border-top: 2px solid #000; margin: 8px 0; }
  table   { width: 100%; border-collapse: collapse; }
  td      { vertical-align: top; padding: 2px 0; }
  .prod-nome  { font-size: 13pt; font-weight: bold; padding-top: 8px; }
  .prod-calc  { font-size: 11pt; color: #333; }
  .prod-total { font-size: 13pt; font-weight: bold; }
  .desc-tag   { color: #c0392b; font-size: 10pt; }
  .label-row td { font-size: 11pt; padding-top: 3px; }
  .total-row td { font-size: 18pt; font-weight: bold; padding-top: 10px; }
  /* A negociação. Corpo grande de propósito: é o que o cliente leva para
     comparar, e o que ele compara é o número, não o nome da loja. */
  .promo-mark  { font-size: 11pt; }
  .prod-avista { font-size: 10.5pt; font-weight: bold; padding-top: 1px; }
  .cond-box   { border: 2px solid #000; border-radius: 4px;
                padding: 8px 10px; margin-top: 10px; }
  .cond-titulo{ text-align: center; font-size: 11pt; font-weight: bold;
                letter-spacing: 1px; margin-bottom: 6px; }
  .cond-item  { margin-top: 8px; }
  .cond-item:first-of-type { margin-top: 0; }
  .cond-rotulo{ font-size: 11pt; font-weight: bold; letter-spacing: .5px; }
  .cond-valor { font-size: 19pt; font-weight: bold; line-height: 1.15; }
  .cond-obs   { font-size: 10pt; }
  .cond-sep   { border: none; border-top: 1px dashed #000; margin: 8px 0; }
</style>
</head>
<body>
  <div class="center bold lg">${empresa_nome || 'ORÇAMENTO'}</div>
  <div class="center bold" style="font-size:14pt;letter-spacing:1px;margin-top:4px">ORÇAMENTO #${numero}</div>
  <div class="center sm" style="margin-top:4px">Emitido em ${data} · Válido até ${venc}</div>
  ${vendedor_nome ? `<div class="center sm">Vendedor: ${vendedor_nome}</div>` : ''}
  ${cliente_nome  ? `<div class="center sm">Cliente: ${cliente_nome}</div>` : ''}
  ${cliente_telefone ? `<div class="center sm">${cliente_telefone}</div>` : ''}

  <hr class="sep2">

  <table>${linhasItens}</table>

  <hr class="sep">

  <table>
    ${(descItens > 0 || Number(desconto) > 0) ? `
    <tr class="label-row"><td>Subtotal</td><td class="right">R$ ${fmt(subtotal)}</td></tr>
    ${descItens > 0 ? `<tr class="label-row"><td>Desconto nos itens</td><td class="right desc-tag">− R$ ${fmt(descItens)}</td></tr>` : ''}
    ${Number(desconto) > 0 ? `<tr class="label-row"><td>Desconto geral</td><td class="right desc-tag">− R$ ${fmt(desconto)}</td></tr>` : ''}
    ` : ''}
    <tr class="total-row"><td>TOTAL</td><td class="right">R$ ${fmt(negociacao ? negociacao.totalExibido : total)}</td></tr>
  </table>

  <hr class="sep">

  ${negociacao && negociacao.linhas.length > 0 ? `
  <div class="cond-box">
    <div class="cond-titulo">COMO VOCÊ PODE PAGAR</div>

    ${negociacao.condicoes.parcelasMax > 1 ? `
    <div class="cond-item">
      <div class="cond-rotulo">NO CARTÃO</div>
      <div class="cond-valor">${negociacao.condicoes.parcelasMax}x de
        R$ ${fmt(negociacao.totalExibido / negociacao.condicoes.parcelasMax)}</div>
      <div class="cond-obs">${negociacao.condicoes.parcelasSemJuros ? 'sem juros · ' : ''}total R$ ${fmt(negociacao.totalExibido)}</div>
    </div>` : ''}

    ${negociacao.condicoes.descontoAvistaPct > 0 ? `
    ${negociacao.condicoes.parcelasMax > 1 ? '<hr class="cond-sep">' : ''}
    <div class="cond-item">
      <div class="cond-rotulo">${(negociacao.condicoes.avistaFormas || [])
        .map(f => ({pix:'PIX',dinheiro:'DINHEIRO',debito:'DÉBITO',transferencia:'TRANSFERÊNCIA'}[f] || String(f).toUpperCase()))
        .join(' OU ')}</div>
      <div class="cond-valor">R$ ${fmt(negociacao.totalAvista)}</div>
      <div class="cond-obs">você economiza R$ ${fmt(negociacao.totalExibido - negociacao.totalAvista)}</div>
    </div>` : ''}
  </div>` : `
  <div class="sm" style="margin-top:2px">
    <strong>Forma de pagamento:</strong> ${formaTxt}
  </div>`}

  <div class="center sm" style="margin-top:8px">
    <strong>Esta proposta vale até ${venc}</strong>
  </div>

  ${observacao ? `<hr class="sep"><div class="sm">📝 ${observacao}</div>` : ''}

  <hr class="sep">
  <div class="center sm" style="margin-top:6px">Sujeito a alteração de preços sem aviso prévio.</div>
  <div class="center bold" style="margin-top:6px;white-space:pre-line;font-size:13pt">${escaparHtml(String(mensagemDoCupom()).trim())}</div>
</body>
</html>`;
}

module.exports = {
  start, stop, isRunning,
  imprimirLocal, adicionarNaFila,
  enviarParaServidor,
  listarImpressoras,
  gerarHtmlCupom,
  mensagemDoCupom,
  gerarHtmlCupomEntrega,
  gerarHtmlComprovanteCarteira,
  gerarHtmlOrcamento,
};
