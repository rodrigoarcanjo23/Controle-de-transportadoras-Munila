// Vigia da rotina de CT-e: roda depois do horário da rotina (cron em vercel.json) e confere se ela
// terminou nas últimas 20 horas. Se não terminou (não rodou, travou ou estourou o tempo), manda e-mail.
// Usa as mesmas variáveis da rotina: SUPABASE_SERVICE_ROLE_KEY, SMTP_*, CTE_AVISOS_PARA, CTE_RESUMO_PARA, CRON_SECRET.
import { createClient } from '@supabase/supabase-js';
import { enviarEmailSmtp } from './_smtp.js';

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const horaBr = (iso?: string | null) => (iso ? new Date(iso).toLocaleString('pt-BR', { timeZone: 'America/Fortaleza' }) : 'nunca');

export async function GET(request: Request): Promise<Response> {
  const token = (request.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '');
  const secret = process.env.CRON_SECRET;
  const ehCron = secret ? token === secret : /vercel-cron/i.test(request.headers.get('user-agent') ?? '');
  if (!ehCron) return json(401, { erro: 'Não autorizado.' });

  const problemas: string[] = [];
  let ultimaExecucao: string | null = null;
  let rodou = false;

  try {
    const url = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
    const service = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!url || !service) throw new Error('SUPABASE_SERVICE_ROLE_KEY / VITE_SUPABASE_URL não configuradas.');
    const sb = createClient(url, service, { auth: { persistSession: false } });
    const desde = new Date(Date.now() - 20 * 3600_000).toISOString();

    const { data: logs, error } = await sb.from('logs_auditoria').select('criado_em, detalhes')
      .eq('usuario_email', 'sistema.sefaz@munilalog').like('detalhes', 'Rotina SEFAZ:%')
      .gte('criado_em', desde).order('criado_em', { ascending: false }).limit(1);
    if (error) throw new Error(`logs_auditoria: ${error.message}`);
    rodou = !!logs?.length;

    const { data: cfg } = await sb.from('configuracoes').select('valor').eq('chave', 'cte_sefaz').maybeSingle();
    ultimaExecucao = (cfg?.valor as { ultimaExecucao?: string } | null)?.ultimaExecucao ?? null;
  } catch (e) {
    problemas.push(`Não consegui conferir o banco: ${msg(e)}`);
  }

  if (rodou && !problemas.length) return json(200, { ok: true, rodou: true });

  // --- não rodou (ou não deu para conferir): avisa ---
  const para = [...new Set(`${process.env.CTE_RESUMO_PARA ?? ''},${process.env.CTE_AVISOS_PARA ?? ''}`
    .split(/[,;\s]+/).filter((x) => x.includes('@')).map((x) => x.toLowerCase()))];
  const usuario = process.env.SMTP_USUARIO; const senha = process.env.SMTP_SENHA;
  const app = process.env.APP_URL || `https://${request.headers.get('host') ?? 'controle-de-transportadoras-munila.vercel.app'}`;
  let emailEnviado = false;
  if (para.length && usuario && senha) {
    try {
      await enviarEmailSmtp(
        { host: process.env.SMTP_HOST || 'mail.munila.com.br', porta: Number(process.env.SMTP_PORTA) || 465, usuario, senha, de: `MunilaLog CT-e <${usuario}>`, para },
        '⚠ MunilaLog · a rotina de CT-e da SEFAZ NÃO rodou hoje',
        `<div style="font-family:Arial,sans-serif;font-size:14px;color:#1f2937">
<h2 style="margin:0 0 8px;color:#b91c1c">A rotina de CT-e da SEFAZ não terminou hoje</h2>
<p>A busca automática das 7h não registrou nenhuma execução concluída nas últimas 20 horas. Os CT-e de hoje <b>não</b> foram lançados.</p>
<p>Última vez que a rotina gravou o andamento: <b>${horaBr(ultimaExecucao)}</b>.</p>
${problemas.length ? `<p>Detalhe: ${problemas.map((p) => p.replace(/</g, '&lt;')).join('<br>')}</p>` : ''}
<p>Possíveis causas: falha na Vercel, SEFAZ fora do ar ou demorando, certificado vencido ou variável alterada.
Veja em Vercel › projeto › Logs (função /api/ctes-sefaz). A próxima tentativa automática é amanhã às 7h.</p>
<p><a href="${app}/ctes">Abrir o Registro de CTE</a></p></div>`,
      );
      emailEnviado = true;
    } catch (e) { problemas.push(`E-mail não enviado: ${msg(e)}`); }
  } else problemas.push('E-mail não enviado: configure CTE_RESUMO_PARA ou CTE_AVISOS_PARA, SMTP_USUARIO e SMTP_SENHA.');

  return json(200, { ok: false, rodou, ultimaExecucao, emailEnviado, problemas });
}
