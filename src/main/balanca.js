// ETIQUETA DE BALANÇA (EAN-13 de circulação restrita, prefixo 2).
//
// A balança da loja (Toledo, Filizola, Urano...) imprime um código de barras
// que carrega o código do produto na balança (PLU) e o PREÇO TOTAL ou o PESO
// da embalagem:
//
//     2 CCCC VVVVVVV D        2 = prefixo, C = código, V = valor, D = verificador
//
// Quantos dígitos são de código (4, 5 ou 6) e se o valor é preço ou peso é
// configuração da loja (Configurações → PDV → Balança, no sistema web), que
// desce para o terminal no sync.
//
// A MESMA REGRA está em sistema-vargas/src/lib/pdv/balanca.ts (PDV web).
// Mudou lá, muda aqui — os testes dos dois conferem os mesmos casos.

const BALANCA_PADRAO = Object.freeze({ ativo: true, prefixos: ['2'], digitosCodigo: 4, tipoValor: 'preco' });

// Qualquer coisa que venha do servidor ou do store vira uma configuração
// válida: valor estranho cai no padrão, nunca num quarto formato.
function normalizarConfigBalanca(bruto) {
  const b = bruto && typeof bruto === 'object' ? bruto : {};
  const prefixos = Array.isArray(b.prefixos)
    ? [...new Set(b.prefixos.map(String).filter(p => /^\d$/.test(p)))]
    : [];
  const d = Number(b.digitosCodigo);
  return {
    ativo: b.ativo === undefined ? BALANCA_PADRAO.ativo : b.ativo === true,
    prefixos: prefixos.length ? prefixos : [...BALANCA_PADRAO.prefixos],
    digitosCodigo: d === 5 ? 5 : d === 6 ? 6 : 4,
    tipoValor: b.tipoValor === 'peso' ? 'peso' : 'preco',
  };
}

function digitoEan13(doze) {
  let soma = 0;
  for (let i = 0; i < 12; i++) soma += Number(doze[i]) * (i % 2 === 0 ? 1 : 3);
  return (10 - (soma % 10)) % 10;
}

// { plu, tipo: 'preco'|'peso', valor } — valor em reais ou em quilos.
// null quando o código não é etiqueta de balança neste formato.
function lerEtiquetaBalanca(codigo, cfgBruta) {
  const cfg = normalizarConfigBalanca(cfgBruta);
  if (!cfg.ativo) return null;
  const c = String(codigo ?? '').trim();
  if (!/^\d{13}$/.test(c)) return null;
  if (!cfg.prefixos.includes(c[0])) return null;
  if (digitoEan13(c.slice(0, 12)) !== Number(c[12])) return null;
  const fim = 1 + cfg.digitosCodigo;
  const plu = Number(c.slice(1, fim));
  const bruto = Number(c.slice(fim, 12));
  if (!plu || !bruto) return null;
  return cfg.tipoValor === 'peso'
    ? { plu, tipo: 'peso', valor: bruto / 1000 }
    : { plu, tipo: 'preco', valor: bruto / 100 };
}

// Quantidade que entra no carrinho. Etiqueta de peso: o próprio peso.
// Etiqueta de preço: preço ÷ preço do quilo, em gramas inteiras — a diferença
// para o valor impresso fica em, no máximo, meio grama de produto.
function quantidadeDaEtiqueta(l, precoUnitario) {
  if (!l) return null;
  if (l.tipo === 'peso') return Math.round(l.valor * 1000) / 1000;
  const preco = Number(precoUnitario);
  if (!(preco > 0)) return null;
  const q = Math.round((l.valor / preco) * 1000) / 1000;
  return q > 0 ? q : null;
}

function exemploEtiqueta(cfgBruta, plu = 12, valor) {
  const cfg = normalizarConfigBalanca(cfgBruta);
  const v = valor ?? (cfg.tipoValor === 'peso' ? 0.5 : 12.35);
  const n = cfg.tipoValor === 'peso' ? Math.round(v * 1000) : Math.round(v * 100);
  const doze = cfg.prefixos[0] + String(plu).padStart(cfg.digitosCodigo, '0') + String(n).padStart(11 - cfg.digitosCodigo, '0');
  return doze + digitoEan13(doze);
}

// Código de balança do cadastro (1..999999) ou null — o que vier diferente
// disso do servidor não entra no SQLite.
function normalizarCodigoBalanca(v) {
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 && n <= 999999 ? n : null;
}

module.exports = {
  BALANCA_PADRAO,
  normalizarConfigBalanca,
  digitoEan13,
  lerEtiquetaBalanca,
  quantidadeDaEtiqueta,
  exemploEtiqueta,
  normalizarCodigoBalanca,
};
