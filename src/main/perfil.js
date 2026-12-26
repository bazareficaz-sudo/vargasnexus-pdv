/**
 * perfil.js — o PDV DE TESTE (1.30).
 *
 * Aberto com `--perfil=teste`, o programa usa OUTRA pasta de dados: outro
 * banco local, outro login, outra ativação de terminal, outras
 * configurações. É uma segunda cópia completa no mesmo computador, que pode
 * ficar aberta ao lado do caixa de verdade sem tocar em nada dele — para
 * testar outra empresa (ex.: o plano Básico) num computador da loja.
 *
 * Precisa ser o PRIMEIRO require do main.js: o banco, o log e cada
 * `new Store()` leem a pasta de dados na hora em que carregam.
 *
 * No perfil de teste o programa não se atualiza sozinho (quem atualiza é o
 * caixa de verdade, e o programa instalado é o mesmo), não liga o servidor
 * de impressão nem a tela do cliente.
 */
const { app } = require('electron');
const path = require('path');

const ARG = '--perfil=teste';
const ehTeste = process.argv.includes(ARG);

if (ehTeste) {
  app.setPath('userData', path.join(app.getPath('appData'), 'VargasNexus PDV - Teste'));
}

module.exports = { ehTeste, ARG };
