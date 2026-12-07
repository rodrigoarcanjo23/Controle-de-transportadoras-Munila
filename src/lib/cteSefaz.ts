/**
 * Leitura de XML do CT-e no SERVIDOR (função api/ctes-sefaz.ts), onde não existe DOMParser.
 * Preenche exatamente os mesmos campos da tela "Registro de CTE" (parseCteXml em lib/xml.ts),
 * mais a chave do próprio CT-e. Também lê a resposta da Distribuição DF-e da SEFAZ e eventos.
 * Sem dependências: só texto, para funcionar igual no navegador e no Node.
 */
import { formatCnpj } from './format.js';

const PREFIXO = '(?:[\\w-]+:)?';

function decodificar(s: string) {
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)))
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Conteúdo de todas as tags <nome>…</nome> (nome exato, com ou sem prefixo de namespace). */
export function blocos(xml: string | null | undefined, nome: string): string[] {
  if (!xml) return [];
  const re = new RegExp(`<${PREFIXO}${nome}(?:\\s[^>]*)?>([\\s\\S]*?)</${PREFIXO}${nome}>`, 'g');
  return [...xml.matchAll(re)].map((m) => m[1]);
}

const bloco = (xml: string | null | undefined, nome: string) => blocos(xml, nome)[0];

/** Texto de uma tag folha ('' quando não existe), como o tag() de lib/xml.ts. */
export function valor(xml: string | null | undefined, nome: string): string {
  const b = bloco(xml, nome);
  return b === undefined ? '' : decodificar(b);
}

const digitos = (s: string) => s.replace(/\D/g, '');

// ---------------------------------------------------------------- CT-e

/** Linha pronta para a tabela `ctes`, com os mesmos campos que a tela grava. */
export interface CteLinha {
  chave_cte: string;
  numero_documento: string;
  chave_acesso: string;          // chaves das NF-e separadas por vírgula (igual à tela)
  razao_social_emitente: string; // em maiúsculas (igual à tela)
  cnpj_emitente: string;         // formatado
  cfop: string;
  valor_total_servico: number;
  data_emissao: string | null;   // AAAA-MM-DD
  observacao: string;
  situacao: 'ABERTO';
  origem: 'SEFAZ';
}

export const ehCte = (xml: string) => new RegExp(`<${PREFIXO}(CTe|CTeOS)[\\s>]`).test(xml);

export function lerCte(xml: string): CteLinha {
  if (!ehCte(xml)) throw new Error('O XML não é de um CT-e.');
  const inf = bloco(xml, 'infCte') ?? '';
  const chave =
    xml.match(new RegExp(`<${PREFIXO}infCte\\b[^>]*\\bId="CTe(\\d{44})"`))?.[1] ??
    digitos(valor(bloco(xml, 'infProt'), 'chCTe'));
  if (chave.length !== 44) throw new Error('Não foi possível ler a chave de acesso do CT-e.');

  const ide = bloco(inf, 'ide');
  const emit = bloco(inf, 'emit');
  const cnpj = valor(emit, 'CNPJ') || valor(emit, 'CPF');

  // NF-e transportadas (mesma regra da tela: infNFe/chave; se não houver, chNFe ou chCTe)
  const chaves = [...new Set(blocos(inf, 'infNFe').map((b) => digitos(valor(b, 'chave'))).filter(Boolean))];
  if (!chaves.length) {
    const chNFe = valor(inf, 'chNFe');
    const chCTe = valor(inf, 'chCTe') || valor(inf, 'chCte');
    if (chNFe) chaves.push(digitos(chNFe));
    else if (chCTe) chaves.push(digitos(chCTe));
  }

  const vTPrest = Number(valor(bloco(inf, 'vPrest'), 'vTPrest') || 0);
  const dhEmi = valor(ide, 'dhEmi') || valor(ide, 'dEmi');

  return {
    chave_cte: chave,
    numero_documento: valor(ide, 'nCT') || String(Number(chave.slice(25, 34))),
    chave_acesso: chaves.join(','),
    razao_social_emitente: valor(emit, 'xNome').toUpperCase(),
    cnpj_emitente: cnpj.length === 14 ? formatCnpj(cnpj) : cnpj,
    cfop: valor(ide, 'CFOP'),
    valor_total_servico: Number.isFinite(vTPrest) ? Math.round(vTPrest * 100) / 100 : 0,
    data_emissao: dhEmi ? dhEmi.split('T')[0] : null,
    observacao: valor(bloco(inf, 'compl'), 'xObs'),
    situacao: 'ABERTO',
    origem: 'SEFAZ',
  };
}

// ---------------------------------------------------------------- Eventos

export interface EventoCte { chave: string; tipo: string; descricao: string }

/** Evento de CT-e (<procEventoCTe>/<eventoCTe>). 110111 = cancelamento. Null se não for evento. */
export function lerEvento(xml: string): EventoCte | null {
  if (!new RegExp(`<${PREFIXO}(procEventoCTe|eventoCTe)[\\s>]`).test(xml)) return null;
  const inf = bloco(bloco(xml, 'eventoCTe') ?? xml, 'infEvento');
  const chave = digitos(valor(inf, 'chCTe'));
  if (chave.length !== 44) return null;
  return { chave, tipo: valor(inf, 'tpEvento'), descricao: valor(inf, 'descEvento') };
}

// ---------------------------------------------------------------- Resposta da SEFAZ

export interface DocZip { nsu: string; schema: string; base64: string }
export interface RetornoDistribuicao {
  cStat: string;
  xMotivo: string;
  ultNSU: string;
  maxNSU: string;
  docs: DocZip[];
}

/** Lê o <retDistDFeInt> devolvido pelo webservice CTeDistribuicaoDFe. */
export function lerRetornoDistribuicao(soap: string): RetornoDistribuicao {
  const ret = bloco(soap, 'retDistDFeInt');
  if (!ret) {
    const falha = valor(soap, 'Text') || valor(soap, 'faultstring') || soap.slice(0, 300);
    throw new Error(`Resposta inesperada da SEFAZ: ${falha}`);
  }
  const docs: DocZip[] = [];
  const re = new RegExp(`<${PREFIXO}docZip\\b([^>]*)>([\\s\\S]*?)</${PREFIXO}docZip>`, 'g');
  for (const m of ret.matchAll(re)) {
    docs.push({
      nsu: m[1].match(/\bNSU="(\d+)"/)?.[1] ?? '',
      schema: m[1].match(/\bschema="([^"]+)"/)?.[1] ?? '',
      base64: m[2].replace(/\s+/g, ''),
    });
  }
  return { cStat: valor(ret, 'cStat'), xMotivo: valor(ret, 'xMotivo'), ultNSU: valor(ret, 'ultNSU'), maxNSU: valor(ret, 'maxNSU'), docs };
}

/** Envelope SOAP 1.2 da consulta por NSU. */
export function envelopeDistribuicao(p: { tpAmb: '1' | '2'; cUF: string; cnpj: string; ultNSU: string }) {
  const ns = 'http://www.portalfiscal.inf.br/cte/wsdl/CTeDistribuicaoDFe';
  return '<?xml version="1.0" encoding="utf-8"?>' +
    '<soap12:Envelope xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:soap12="http://www.w3.org/2003/05/soap-envelope">' +
    `<soap12:Header><cteCabecMsg xmlns="${ns}"><cUF>${p.cUF}</cUF><versaoDados>1.00</versaoDados></cteCabecMsg></soap12:Header>` +
    `<soap12:Body><cteDistDFeInteresse xmlns="${ns}"><cteDadosMsg>` +
    '<distDFeInt versao="1.00" xmlns="http://www.portalfiscal.inf.br/cte">' +
    `<tpAmb>${p.tpAmb}</tpAmb><cUFAutor>${p.cUF}</cUFAutor><CNPJ>${digitos(p.cnpj)}</CNPJ>` +
    `<distNSU><ultNSU>${digitos(p.ultNSU).padStart(15, '0')}</ultNSU></distNSU>` +
    '</distDFeInt></cteDadosMsg></cteDistDFeInteresse></soap12:Body></soap12:Envelope>';
}
