// ENTREGA AGENDADA NO CAIXA → SISTEMA WEB (1.21).
//
// Até a 1.20 a entrega ficava só no SQLite deste computador: o envio dela
// para o servidor nunca foi migrado (`api.registrarEntrega` era um stub). A
// venda subia sem nada de entrega, a tela de Entregas do sistema não via os
// pedidos do caixa, e o aviso no WhatsApp (grupo da expedição + cliente)
// não tinha como saber deles.
//
// Agora, depois que a VENDA sobe, a entrega vai por
// `/api/pdv/entregas/registrar` (token do terminal). O servidor grava nas
// colunas da venda e dispara o aviso, se a empresa o tiver ligado.
//
// Ordem: a entrega precisa do id da venda NO SERVIDOR. Enquanto a venda não
// subiu, a entrega espera — e é tentada de novo a cada envio da fila e a
// cada sync completo. A chave de idempotência é o id local da entrega: a
// mesma na primeira tentativa e na décima.

const ROTA = '/api/pdv/entregas/registrar';
// Entregas mais velhas que isto não sobem sozinhas: são as que já existiam
// antes da 1.21 (o caixa não as enviava) e já foram resolvidas no balcão.
const JANELA_DIAS = 3;

function montarCorpo(entrega, vendaRemoteId) {
  return {
    idempotency_key: `entrega:${entrega.id}`,
    venda_id: vendaRemoteId,
    data_agendada: entrega.data_agendada || null,
    turno: entrega.turno || 'qualquer',
    telefone: entrega.cliente_telefone || entrega.cliente_whatsapp || null,
    logradouro: entrega.logradouro || null,
    numero: entrega.numero || null,
    complemento: entrega.complemento || null,
    bairro: entrega.bairro || null,
    cidade: entrega.cidade || null,
    estado: entrega.estado || null,
    referencia: entrega.referencia || null,
    observacao: entrega.observacao || null,
  };
}

/** O que fazer com a resposta do servidor para esta entrega. */
function desfecho(r) {
  if (r && r.ok) return { status: 'synced', aviso: textoDoAviso(r.dados && r.dados.aviso) };
  // Venda ainda não chegou, rede, token renovando: tentar de novo depois.
  // 404: servidor ainda sem a rota (publicação em andamento) — não desistir.
  if (!r || r.motivo === 'rede' || r.status === 409 || r.status === 404 || !r.status || r.status >= 500) return { status: 'pending' };
  // 4xx de verdade (payload inválido, terminal recusado): repetir não muda.
  return { status: 'erro', aviso: String(r.erro || r.motivo || 'recusado').slice(0, 300) };
}

function textoDoAviso(a) {
  if (!a) return null;
  if (a.ok === false) return `erro: ${a.erro || ''}`.slice(0, 300);
  if (a.enviado) return [a.grupo && 'grupo', a.cliente && 'cliente'].filter(Boolean).join(' + ') || 'enviado';
  return a.motivo ? String(a.motivo).slice(0, 300) : null;
}

/**
 * Sobe as entregas pendentes cuja venda já está no servidor.
 * `deps`: { sql (better-sqlite3), chamarProtegida, agora? }
 */
async function enviarPendentes(deps) {
  const { sql, chamarProtegida } = deps;
  const agora = deps.agora ? deps.agora() : new Date();
  const desde = new Date(agora.getTime() - JANELA_DIAS * 86400000).toISOString();

  const pendentes = sql.prepare(`
    SELECT e.*, v.remote_id AS venda_remote_id, v.status AS venda_status
      FROM entregas e
      JOIN vendas v ON v.id = COALESCE(e.venda_local_id,
        (SELECT v2.id FROM vendas v2 WHERE v2.numero = e.venda_numero ORDER BY v2.created_at DESC LIMIT 1))
     WHERE e.sync_status = 'pending' AND e.remote_id IS NULL AND e.created_at >= ?
     ORDER BY e.created_at
     LIMIT 20`).all(desde);

  const resumo = { enviadas: 0, aguardando: 0, erros: 0 };
  for (const e of pendentes) {
    if (!e.venda_remote_id) { resumo.aguardando++; continue; }
    const r = await chamarProtegida(ROTA, montarCorpo(e, e.venda_remote_id));
    const d = desfecho(r);
    if (d.status === 'pending') { resumo.aguardando++; continue; }
    sql.prepare('UPDATE entregas SET sync_status = ?, synced_at = ?, aviso = ? WHERE id = ?')
      .run(d.status, new Date().toISOString(), d.aviso || null, e.id);
    if (d.status === 'synced') resumo.enviadas++; else resumo.erros++;
  }
  return resumo;
}

let emAndamento = null;
/** Uma rodada por vez: fila, sync completo e o salvar podem chamar juntos. */
function enviarPendentesUmaVez(deps) {
  if (emAndamento) return emAndamento;
  emAndamento = enviarPendentes(deps)
    .catch(err => { console.warn('[ENTREGA] envio ao servidor:', err.message); return null; })
    .finally(() => { emAndamento = null; });
  return emAndamento;
}

module.exports = { ROTA, JANELA_DIAS, montarCorpo, desfecho, textoDoAviso, enviarPendentes, enviarPendentesUmaVez };
