// Função da Vercel: busca os CT-e na SEFAZ (Distribuição DF-e) e lança na tela "Registro de CTE",
// com os mesmos campos e a mesma integração de frete nas entregas que o botão "Registrar e integrar CTE".
// Agendada em vercel.json › crons. Um administrador também pode chamar na mão (GET com o token da sessão).
// Se houver erro, manda e-mail pela conta SMTP configurada.
//
// Variáveis de ambiente (Vercel › Settings › Environment Variables):
//   SUPABASE_SERVICE_ROLE_KEY   já usada pelos alertas
//   CTE_CERTIFICADO_PFX_BASE64  certificado A1 (.pfx) convertido em base64
//   CTE_CERTIFICADO_SENHA       senha do certificado
//   CTE_CNPJ                    CNPJ da empresa interessada (o mesmo do certificado)
//   CTE_UF                      UF da empresa: sigla (PE) ou código IBGE (26)
//   CTE_AMBIENTE                opcional: 1 = produção (padrão), 2 = homologação
//   CTE_SEFAZ_CA_PEM            opcional: cadeia ICP-Brasil em PEM, se o Node não reconhecer o certificado da SEFAZ
//   SMTP_HOST                   opcional, padrão mail.munila.com.br
//   SMTP_PORTA                  opcional, padrão 465
//   SMTP_USUARIO                ex.: avisoserroscte@munila.com.br
//   SMTP_SENHA                  senha dessa conta de e-mail
//   CTE_AVISOS_PARA             ex.: fiscal@munila.com.br,fiscal2@munila.com.br (erros e cancelamentos)
//   CTE_RESUMO_PARA             opcional: quem recebe o RESUMO DIÁRIO (todo dia, mesmo sem novidade)
//   CRON_SECRET                 opcional, recomendado (o mesmo dos alertas)
import https from 'node:https';
import { gunzipSync } from 'node:zlib';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { ehCte, envelopeDistribuicao, lerCte, lerEvento, lerRetornoDistribuicao, type CteLinha } from '../src/lib/cteSefaz.js';
import { atualizacoesPendentes, calcularIntegracao } from '../src/lib/integracaoCte.js';
import { formatMoney } from '../src/lib/format.js';
import type { Cte, Entrega } from '../src/types';
import { enviarEmailSmtp } from './_smtp.js';

const URL_SEFAZ = {
  '1': 'https://www1.cte.fazenda.gov.br/CTeDistribuicaoDFe/CTeDistribuicaoDFe.asmx',
  '2': 'https://hom1.cte.fazenda.gov.br/CTeDistribuicaoDFe/CTeDistribuicaoDFe.asmx',
} as const;
const ACAO_SOAP = 'http://www.portalfiscal.inf.br/cte/wsdl/CTeDistribuicaoDFe/cteDistDFeInteresse';
const UF_IBGE: Record<string, string> = {
  RO: '11', AC: '12', AM: '13', RR: '14', PA: '15', AP: '16', TO: '17', MA: '21', PI: '22', CE: '23', RN: '24', PB: '25', PE: '26', AL: '27',
  SE: '28', BA: '29', MG: '31', ES: '32', RJ: '33', SP: '35', PR: '41', SC: '42', RS: '43', MS: '50', MT: '51', GO: '52', DF: '53',
};
const USUARIO_SISTEMA = 'sistema.sefaz@munilalog';
const LIMITE_TEMPO_MS = 25000;   // para de buscar cedo: ainda faltam o rateio do frete e o e-mail, dentro dos 60 s da função
const MAX_CONSULTAS = 20;        // até 20 × 50 documentos por execução
const MAX_FALHAS_GUARDADAS = 30;

interface Falha { nsu: string; schema: string; erro: string; base64: string }
interface EstadoSefaz { ultNSU: string; falhas?: Falha[]; ultimaExecucao?: string }

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const digitos = (s?: string | null) => (s ?? '').replace(/\D/g, '');

function consultarSefaz(url: string, corpo: string, pfx: Buffer, senha: string, ca?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = https.request(url, {
      method: 'POST', pfx, passphrase: senha, ...(ca ? { ca } : {}), timeout: 20000,
      headers: { 'Content-Type': `application/soap+xml; charset=utf-8; action="${ACAO_SOAP}"`, 'Content-Length': Buffer.byteLength(corpo) },
    }, (res) => {
      const partes: Buffer[] = [];
      res.on('data', (d: Buffer) => partes.push(d));
      res.on('end', () => {
        const texto = Buffer.concat(partes).toString('utf8');
        if ((res.statusCode ?? 500) >= 400 && !texto.includes('retDistDFeInt')) reject(new Error(`SEFAZ respondeu HTTP ${res.statusCode}: ${texto.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 300)}`));
        else resolve(texto);
      });
    });
    req.on('timeout', () => req.destroy(new Error('A SEFAZ não respondeu em 20 segundos.')));
    req.on('error', (e: NodeJS.ErrnoException) => {
      if (/mac verify|bad decrypt|unsupported pkcs12|PKCS12/i.test(e.message)) reject(new Error('Não foi possível abrir o certificado: confira CTE_CERTIFICADO_SENHA e CTE_CERTIFICADO_PFX_BASE64.'));
      else if (/certificate|self.signed|issuer/i.test(e.message) && !/client/i.test(e.message)) reject(new Error(`O servidor da SEFAZ usa certificado ICP-Brasil que o Node não reconheceu (${e.message}). Cadastre a cadeia ICP-Brasil em CTE_SEFAZ_CA_PEM.`));
      else reject(e);
    });
    req.end(corpo);
  });
}

async function lerEstado(sb: SupabaseClient): Promise<EstadoSefaz> {
  const { data, error } = await sb.from('configuracoes').select('valor').eq('chave', 'cte_sefaz').maybeSingle();
  if (error) throw new Error(`configuracoes: ${error.message}`);
  const v = (data?.valor ?? {}) as Partial<EstadoSefaz>;
  return { ultNSU: v.ultNSU || '000000000000000', falhas: Array.isArray(v.falhas) ? v.falhas : [] };
}

async function salvarEstado(sb: SupabaseClient, estado: EstadoSefaz) {
  const { error } = await sb.from('configuracoes').upsert({ chave: 'cte_sefaz', valor: estado, updated_at: new Date().toISOString() });
  if (error) throw new Error(`Não foi possível salvar o último NSU: ${error.message}`);
}

async function log(sb: SupabaseClient, acao: string, detalhes: string) {
  try { await sb.from('logs_auditoria').insert({ usuario_email: USUARIO_SISTEMA, acao, modulo: 'CTES', detalhes }); } catch { /* log não interrompe */ }
}

interface Resumo {
  novos: { id: string; linha: CteLinha }[];
  jaExistiam: number;
  vinculadosManuais: string[];
  cancelados: string[];
  ignorados: number;
  erros: string[];
  nfsNaoEncontradas: string[];
  entregasAtualizadas: number;
  consultas: number;
}

/** Grava um CT-e na tabela `ctes`, sem duplicar. */
async function gravarCte(sb: SupabaseClient, linha: CteLinha, r: Resumo) {
  const faltando = [
    !linha.numero_documento && 'Nº documento fiscal', !linha.razao_social_emitente && 'Razão social do emitente',
    !Number.isFinite(linha.valor_total_servico) && 'Valor total do serviço', !linha.data_emissao && 'Data de emissão',
  ].filter(Boolean);
  if (faltando.length) throw new Error(`CT-e ${linha.chave_cte} sem campo obrigatório: ${faltando.join(', ')}.`);

  const { data: existe, error: e1 } = await sb.from('ctes').select('id').eq('chave_cte', linha.chave_cte).limit(1);
  if (e1) throw new Error(`ctes: ${e1.message}${/chave_cte/.test(e1.message) ? ' (rode supabase/ctes_sefaz.sql no Supabase)' : ''}`);
  if (existe?.length) { r.jaExistiam++; return; }

  // Já lançado à mão pela tela (sem chave_cte)? Mesmo número e mesmo CNPJ → só grava a chave nele.
  const { data: manuais, error: e2 } = await sb.from('ctes').select('id, cnpj_emitente, razao_social_emitente')
    .is('chave_cte', null).eq('numero_documento', linha.numero_documento);
  if (e2) throw new Error(`ctes: ${e2.message}`);
  const manual = (manuais ?? []).find((c) => digitos(c.cnpj_emitente) === digitos(linha.cnpj_emitente)
    || (!digitos(c.cnpj_emitente) && (c.razao_social_emitente ?? '').toUpperCase() === linha.razao_social_emitente));
  if (manual) {
    const { error } = await sb.from('ctes').update({ chave_cte: linha.chave_cte }).eq('id', manual.id);
    if (error) throw new Error(`ctes: ${error.message}`);
    r.vinculadosManuais.push(linha.numero_documento);
    return;
  }

  const { data, error } = await sb.from('ctes').insert([linha]).select('id').single();
  if (error) {
    if (error.code === '23505') { r.jaExistiam++; return; } // outra execução gravou ao mesmo tempo
    throw new Error(`ctes: ${error.message}`);
  }
  r.novos.push({ id: data.id as string, linha });
  await log(sb, 'CRIOU', `Registrou um novo CTE Nº ${linha.numero_documento} (${linha.razao_social_emitente}) — automático pela SEFAZ`);
}

async function cancelarCte(sb: SupabaseClient, chave: string, r: Resumo) {
  const { data, error } = await sb.from('ctes').select('id, numero_documento, razao_social_emitente, observacao, situacao').eq('chave_cte', chave).limit(1);
  if (error) throw new Error(`ctes: ${error.message}`);
  const c = data?.[0];
  if (!c || /CANCELADO NA SEFAZ/.test(c.observacao ?? '')) return;
  const observacao = [c.observacao, 'CANCELADO NA SEFAZ'].filter(Boolean).join(' | ');
  const { error: e2 } = await sb.from('ctes').update({ situacao: 'OUTROS', observacao }).eq('id', c.id);
  if (e2) throw new Error(`ctes: ${e2.message}`);
  r.cancelados.push(`${c.numero_documento} (${c.razao_social_emitente ?? ''})`);
  await log(sb, 'EDITOU', `CTE Nº ${c.numero_documento} (${c.razao_social_emitente}) cancelado na SEFAZ — situação alterada para OUTROS`);
}

/** Abre um documento da SEFAZ e grava. Lança erro se não conseguir. */
async function processarDoc(sb: SupabaseClient, base64: string, schema: string, r: Resumo) {
  const xml = gunzipSync(Buffer.from(base64, 'base64')).toString('utf8');
  if (/^procCTe|^procCTeOS/i.test(schema) || ehCte(xml)) return gravarCte(sb, lerCte(xml), r);
  const ev = lerEvento(xml);
  if (ev) { if (ev.tipo === '110111') await cancelarCte(sb, ev.chave, r); else r.ignorados++; return; }
  r.ignorados++; // resumos e outros tipos de documento
}

/**
 * Rateia o frete nas entregas e, em seguida, faz o mesmo que o botão "Sincronizar histórico":
 * confere TODAS as entregas ligadas a CT-e (inclusive NFs lançadas no Painel depois do CT-e) e corrige as pendentes.
 */
async function integrarFretes(sb: SupabaseClient, r: Resumo) {
  const todas = async <T,>(tabela: string, select: string) => {
    const out: T[] = [];
    for (let de = 0; ; de += 1000) {
      const { data, error } = await sb.from(tabela).select(select).range(de, de + 999);
      if (error) throw new Error(`${tabela}: ${error.message}`);
      out.push(...((data ?? []) as T[]));
      if (!data || data.length < 1000) return out;
    }
  };
  const [ctes, entregas] = await Promise.all([
    todas<Cte>('ctes', 'id, numero_documento, chave_acesso, valor_total_servico, situacao'),
    todas<Entrega>('entregas', 'id, nota_fiscal, valor_frete_real, frete_confirmado, status, cliente_id'),
  ]);
  const calc = calcularIntegracao(ctes, entregas);
  for (const n of r.novos) {
    const res = calc.porCte.get(n.id);
    if (res?.faltando.length) r.nfsNaoEncontradas.push(`CTE ${n.linha.numero_documento}: NF ${res.faltando.join(', ')}`);
  }
  // sem filtro = igual ao "Sincronizar histórico" (só grava o que está diferente)
  const pend = atualizacoesPendentes(calc, entregas);
  const linhas: string[] = [];
  for (let i = 0; i < pend.length; i += 8) {
    const lote = pend.slice(i, i + 8);
    const res = await Promise.all(lote.map((u) => sb.from('entregas').update({ valor_frete_real: u.valor, frete_confirmado: true }).eq('id', u.id)));
    res.forEach(({ error }, j) => {
      const u = lote[j];
      if (error) r.erros.push(`Frete da NF ${u.nota_fiscal} não gravado: ${error.message}`);
      else { r.entregasAtualizadas++; linhas.push(`NF ${u.nota_fiscal} = ${formatMoney(u.valor)}`); }
    });
  }
  for (let i = 0; i < linhas.length; i += 30) {
    await sb.from('logs_auditoria').insert({ usuario_email: USUARIO_SISTEMA, acao: 'EDITOU', modulo: 'ENTREGAS', detalhes: `Frete real aplicado pela rotina SEFAZ (lançamento + sincronização): ${linhas.slice(i, i + 30).join('; ')}` });
  }
  if (linhas.length) await log(sb, 'EDITOU', `Rotina SEFAZ executou a sincronização dos CTEs (${linhas.length} entregas atualizadas no Painel Principal)`);
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const lista = (titulo: string, itens: string[]) => itens.length
  ? `<h3 style="margin:18px 0 6px">${titulo}</h3><ul>${itens.slice(0, 50).map((i) => `<li>${esc(i)}</li>`).join('')}${itens.length > 50 ? `<li>… e mais ${itens.length - 50}</li>` : ''}</ul>` : '';

function emailHtml(r: Resumo, app: string) {
  return `<div style="font-family:Arial,sans-serif;font-size:14px;color:#1f2937">
<h2 style="margin:0 0 8px">MunilaLog · rotina de CT-e da SEFAZ</h2>
<p>CT-e novos lançados: <b>${r.novos.length}</b> · já existentes: ${r.jaExistiam} · entregas com frete atualizado: ${r.entregasAtualizadas}</p>
${lista('Erros', r.erros)}
${lista('CT-e cancelados na SEFAZ (o frete já aplicado nas entregas não foi desfeito — confira)', r.cancelados)}
<p style="margin-top:18px"><a href="${app}/ctes">Abrir o Registro de CTE</a></p></div>`;
}

const dataBr = (d?: string | null) => (d ? d.split('-').reverse().join('/') : '');

/** Pontos que merecem conferência num CT-e novo. */
function alertasCte(l: CteLinha): string[] {
  const out: string[] = [];
  if (l.valor_total_servico < 5) out.push(`valor muito baixo (${formatMoney(l.valor_total_servico)})`);
  if (/vinculad[oa] ao documento|substitu|complement|anula/i.test(l.observacao ?? '')) out.push('corrige/complementa outro CT-e — confira se o frete não ficou em dobro');
  return out;
}

/** Resumo diário: tudo o que a rotina fez, mesmo quando não houve novidade. */
function emailResumoHtml(r: Resumo, app: string) {
  const td = 'style="padding:4px 8px;border-bottom:1px solid #e5e7eb"';
  const total = r.novos.reduce((s, n) => s + (n.linha.valor_total_servico || 0), 0);
  const linhas = r.novos.map(({ linha: l }) => {
    const a = alertasCte(l);
    return `<tr${a.length ? ' style="background:#fef3c7"' : ''}><td ${td}>${esc(l.numero_documento)}</td><td ${td}>${esc(l.razao_social_emitente)}</td><td ${td}>${dataBr(l.data_emissao)}</td><td ${td} align="right">${formatMoney(l.valor_total_servico)}</td><td ${td}>${esc(a.join('; '))}</td></tr>`;
  }).join('');
  const tabela = r.novos.length
    ? `<table style="border-collapse:collapse;font-size:13px;margin-top:6px"><tr style="background:#f3f4f6"><th ${td} align="left">CT-e</th><th ${td} align="left">Transportadora</th><th ${td} align="left">Emissão</th><th ${td} align="right">Valor</th><th ${td} align="left">Conferir</th></tr>${linhas}<tr><td ${td} colspan="3"><b>Total</b></td><td ${td} align="right"><b>${formatMoney(total)}</b></td><td ${td}></td></tr></table>`
    : '<p>Nenhum CT-e novo hoje.</p>';
  const situacao = r.erros.length ? `<p style="color:#b91c1c"><b>⚠ A rotina rodou com ${r.erros.length} erro(s).</b></p>` : '<p style="color:#15803d"><b>✔ A rotina rodou sem erros.</b></p>';
  return `<div style="font-family:Arial,sans-serif;font-size:14px;color:#1f2937">
<h2 style="margin:0 0 8px">MunilaLog · resumo diário dos CT-e</h2>
${situacao}
<p>CT-e novos: <b>${r.novos.length}</b> (${formatMoney(total)}) · ligados a lançamentos manuais: ${r.vinculadosManuais.length} · cancelados: ${r.cancelados.length} · entregas com frete atualizado: ${r.entregasAtualizadas}</p>
${tabela}
${lista('Erros', r.erros)}
${lista('CT-e cancelados na SEFAZ (o frete já aplicado nas entregas não foi desfeito — confira)', r.cancelados)}
${lista('NF dos CT-e novos que não estão no Painel de Entregas', r.nfsNaoEncontradas)}
<p style="margin-top:18px"><a href="${app}/ctes">Abrir o Registro de CTE</a></p></div>`;
}

export async function GET(request: Request): Promise<Response> {
  const url = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
  const service = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !service) return json(500, { erro: 'Configure SUPABASE_SERVICE_ROLE_KEY (e VITE_SUPABASE_URL) na Vercel.' });
  const sb = createClient(url, service, { auth: { persistSession: false } });

  // --- quem está chamando? (cron da Vercel ou administrador logado) ---
  const token = (request.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '');
  const secret = process.env.CRON_SECRET;
  const ehCron = secret ? token === secret : /vercel-cron/i.test(request.headers.get('user-agent') ?? '');
  if (!ehCron) {
    if (!token) return json(401, { erro: 'Não autorizado.' });
    const { data: u } = await sb.auth.getUser(token);
    const email = u.user?.email?.toLowerCase();
    if (!email) return json(401, { erro: 'Sessão inválida. Entre novamente no sistema.' });
    const { data: perfis } = await sb.from('perfis').select('email, nivel_acesso');
    if (!perfis?.some((p) => p.email?.toLowerCase() === email && p.nivel_acesso === 'Administrador')) return json(403, { erro: 'Somente administradores.' });
  }

  const r: Resumo = { novos: [], jaExistiam: 0, vinculadosManuais: [], cancelados: [], ignorados: 0, erros: [], nfsNaoEncontradas: [], entregasAtualizadas: 0, consultas: 0 };
  const inicio = Date.now();
  let estado: EstadoSefaz | null = null;

  try {
    const pfxB64 = process.env.CTE_CERTIFICADO_PFX_BASE64;
    const senha = process.env.CTE_CERTIFICADO_SENHA ?? '';
    const cnpj = digitos(process.env.CTE_CNPJ);
    const ufEnv = (process.env.CTE_UF ?? '').trim().toUpperCase();
    const cUF = UF_IBGE[ufEnv] ?? (/^\d{2}$/.test(ufEnv) ? ufEnv : '');
    const tpAmb = process.env.CTE_AMBIENTE === '2' ? '2' : '1';
    const faltam = [!pfxB64 && 'CTE_CERTIFICADO_PFX_BASE64', !senha && 'CTE_CERTIFICADO_SENHA', cnpj.length !== 14 && 'CTE_CNPJ', !cUF && 'CTE_UF'].filter(Boolean);
    if (faltam.length) throw new Error(`Configure na Vercel: ${faltam.join(', ')}.`);
    const pfx = Buffer.from(pfxB64!, 'base64');
    const ca = process.env.CTE_SEFAZ_CA_PEM || undefined;

    estado = await lerEstado(sb);

    // 1) tenta de novo os documentos que falharam em execuções anteriores
    const aindaFalhando: Falha[] = [];
    for (const f of estado.falhas ?? []) {
      try { await processarDoc(sb, f.base64, f.schema, r); } catch (e) { aindaFalhando.push({ ...f, erro: msg(e) }); r.erros.push(`NSU ${f.nsu} (nova tentativa): ${msg(e)}`); }
    }
    estado.falhas = aindaFalhando;

    // 2) consulta a SEFAZ a partir do último NSU
    for (let i = 0; i < MAX_CONSULTAS && Date.now() - inicio < LIMITE_TEMPO_MS; i++) {
      const soap = await consultarSefaz(URL_SEFAZ[tpAmb], envelopeDistribuicao({ tpAmb, cUF, cnpj, ultNSU: estado.ultNSU }), pfx, senha, ca);
      const ret = lerRetornoDistribuicao(soap);
      r.consultas++;
      if (ret.cStat === '137') { if (ret.ultNSU) estado.ultNSU = ret.ultNSU; break; } // nenhum documento novo
      if (ret.cStat !== '138') throw new Error(`SEFAZ recusou a consulta (${ret.cStat}): ${ret.xMotivo}`);

      for (const d of ret.docs) {
        try { await processarDoc(sb, d.base64, d.schema, r); } catch (e) {
          r.erros.push(`NSU ${d.nsu}: ${msg(e)}`);
          estado.falhas = [...(estado.falhas ?? []), { nsu: d.nsu, schema: d.schema, erro: msg(e), base64: d.base64 }].slice(-MAX_FALHAS_GUARDADAS);
        }
      }
      if (ret.ultNSU) estado.ultNSU = ret.ultNSU;
      await salvarEstado(sb, { ...estado, ultimaExecucao: new Date().toISOString() });
      if (!ret.ultNSU || ret.ultNSU >= ret.maxNSU) break;
    }

    // 3) aplica o frete nas entregas
    await integrarFretes(sb, r);
  } catch (e) {
    r.erros.push(msg(e));
  }

  if (estado) {
    try { await salvarEstado(sb, { ...estado, ultimaExecucao: new Date().toISOString() }); } catch (e) { r.erros.push(msg(e)); }
  }

  await log(sb, 'CRIOU', `Rotina SEFAZ: ${r.novos.length} CTE(s) novo(s), ${r.jaExistiam} já existente(s), ${r.vinculadosManuais.length} vinculado(s) a lançamento manual, ${r.cancelados.length} cancelado(s), ${r.entregasAtualizadas} entrega(s) com frete atualizado${r.erros.length ? `, ${r.erros.length} erro(s)` : ''}.`);

  // --- e-mail de aviso: só quando houver erro ou cancelamento ---
  let emailEnviado = false;
  if (r.erros.length || r.cancelados.length) {
    const para = (process.env.CTE_AVISOS_PARA ?? '').split(/[,;\s]+/).filter((x) => x.includes('@'));
    const usuario = process.env.SMTP_USUARIO; const senhaSmtp = process.env.SMTP_SENHA;
    if (para.length && usuario && senhaSmtp) {
      const app = process.env.APP_URL || `https://${request.headers.get('host') ?? 'controle-de-transportadoras-munila.vercel.app'}`;
      try {
        await enviarEmailSmtp(
          { host: process.env.SMTP_HOST || 'mail.munila.com.br', porta: Number(process.env.SMTP_PORTA) || 465, usuario, senha: senhaSmtp, de: `MunilaLog CT-e <${usuario}>`, para },
          `MunilaLog · CT-e SEFAZ · ${r.erros.length ? `${r.erros.length} erro(s)` : ''}${r.erros.length && r.cancelados.length ? ' · ' : ''}${r.cancelados.length ? `${r.cancelados.length} cancelado(s)` : ''}`,
          emailHtml(r, app),
        );
        emailEnviado = true;
      } catch (e) { r.erros.push(`E-mail de aviso não enviado: ${msg(e)}`); }
    } else r.erros.push('E-mail de aviso não enviado: configure CTE_AVISOS_PARA, SMTP_USUARIO e SMTP_SENHA na Vercel.');
  }

  // --- resumo diário: na execução do cron (ou pedindo ?resumo=1), para CTE_RESUMO_PARA ---
  let resumoEnviado = false;
  const paraResumo = (process.env.CTE_RESUMO_PARA ?? '').split(/[,;\s]+/).filter((x) => x.includes('@'));
  const pediuResumo = new URL(request.url).searchParams.get('resumo') === '1';
  if (paraResumo.length && (ehCron || pediuResumo) && process.env.SMTP_USUARIO && process.env.SMTP_SENHA) {
    const usuario = process.env.SMTP_USUARIO;
    const senhaResumo = process.env.SMTP_SENHA;
    const app = process.env.APP_URL || `https://${request.headers.get('host') ?? 'controle-de-transportadoras-munila.vercel.app'}`;
    const total = r.novos.reduce((s, n) => s + (n.linha.valor_total_servico || 0), 0);
    const conferir = r.novos.filter((n) => alertasCte(n.linha).length).length;
    try {
      await enviarEmailSmtp(
        { host: process.env.SMTP_HOST || 'mail.munila.com.br', porta: Number(process.env.SMTP_PORTA) || 465, usuario, senha: senhaResumo, de: `MunilaLog CT-e <${usuario}>`, para: paraResumo },
        `MunilaLog · Resumo CT-e ${new Date().toLocaleDateString('pt-BR', { timeZone: 'America/Fortaleza' })} · ${r.novos.length} novo(s), ${formatMoney(total)}${r.erros.length ? ` · ${r.erros.length} ERRO(S)` : ''}${conferir ? ` · ${conferir} para conferir` : ''}`,
        emailResumoHtml(r, app),
      );
      resumoEnviado = true;
    } catch (e) { r.erros.push(`Resumo diário não enviado: ${msg(e)}`); }
  }

  return json(r.erros.length ? 207 : 200, {
    ok: !r.erros.length, consultas: r.consultas, novos: r.novos.map((n) => n.linha.numero_documento), jaExistiam: r.jaExistiam,
    vinculadosManuais: r.vinculadosManuais, cancelados: r.cancelados, ignorados: r.ignorados, entregasAtualizadas: r.entregasAtualizadas,
    nfsNaoEncontradas: r.nfsNaoEncontradas, erros: r.erros, emailEnviado, resumoEnviado, ultNSU: estado?.ultNSU,
  });
}
