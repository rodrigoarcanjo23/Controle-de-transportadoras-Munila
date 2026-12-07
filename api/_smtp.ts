// Envio de e-mail por SMTP (conta do domínio, ex.: avisoserroscte@munila.com.br no cPanel),
// sem dependências. Porta 465 = SSL direto; 587 = STARTTLS.
// Arquivo com "_" no começo: a Vercel não o publica como rota, só como módulo.
import net from 'node:net';
import tls from 'node:tls';

export interface ConfigSmtp {
  host: string;
  porta: number;
  usuario: string;
  senha: string;
  de: string;        // ex.: "MunilaLog CT-e <avisoserroscte@munila.com.br>"
  para: string[];
}

const TEMPO_LIMITE = 20000;

type Socket = net.Socket | tls.TLSSocket;

/** Lê as respostas do servidor (uma resposta pode ter várias linhas "250-..." até a final "250 ..."). */
function criarConversa(inicial: Socket) {
  let socket = inicial;
  let buffer = '';
  let pendente: { ok: (r: string) => void; falha: (e: Error) => void; timer: NodeJS.Timeout } | null = null;

  const tentar = () => {
    if (!pendente) return;
    const linhas = buffer.split('\r\n');
    for (let i = 0; i < linhas.length - 1; i++) {
      if (/^\d{3} /.test(linhas[i]) || /^\d{3}$/.test(linhas[i])) {
        const resposta = linhas.slice(0, i + 1).join('\n');
        buffer = linhas.slice(i + 1).join('\r\n');
        const p = pendente; pendente = null; clearTimeout(p.timer); p.ok(resposta);
        return;
      }
    }
  };
  const aoReceber = (d: Buffer) => { buffer += d.toString('utf8'); tentar(); };
  const aoErro = (e: Error) => { if (pendente) { const p = pendente; pendente = null; clearTimeout(p.timer); p.falha(e); } };
  const ligar = (s: Socket) => { s.on('data', aoReceber); s.on('error', aoErro); };
  ligar(socket);

  return {
    ler(): Promise<string> {
      return new Promise((ok, falha) => {
        pendente = { ok, falha, timer: setTimeout(() => aoErro(new Error('O servidor de e-mail não respondeu a tempo.')), TEMPO_LIMITE) };
        tentar();
      });
    },
    escrever(texto: string) { socket.write(texto); },
    trocar(novo: Socket) { socket.off('data', aoReceber); socket.off('error', aoErro); socket = novo; buffer = ''; ligar(novo); },
    socket: () => socket,
  };
}

async function esperar(c: ReturnType<typeof criarConversa>, comando: string | null, codigos: string[], rotulo: string) {
  if (comando !== null) c.escrever(comando + '\r\n');
  const r = await c.ler();
  if (!codigos.some((cod) => r.startsWith(cod))) throw new Error(`SMTP recusou ${rotulo}: ${r.replace(/\s+/g, ' ').slice(0, 200)}`);
  return r;
}

const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');
const emailDe = (s: string) => s.match(/<([^>]+)>/)?.[1] ?? s.trim();

export async function enviarEmailSmtp(cfg: ConfigSmtp, assunto: string, html: string): Promise<void> {
  const conectar = (): Promise<Socket> => new Promise((ok, falha) => {
    const s: Socket = cfg.porta === 465
      ? tls.connect({ host: cfg.host, port: cfg.porta, servername: cfg.host }, () => ok(s))
      : net.connect({ host: cfg.host, port: cfg.porta }, () => ok(s));
    s.once('error', falha);
    s.setTimeout(TEMPO_LIMITE, () => s.destroy(new Error('Tempo esgotado ao conectar no servidor de e-mail.')));
  });

  const inicial = await conectar();
  const c = criarConversa(inicial);
  try {
    await esperar(c, null, ['220'], 'a conexão');
    await esperar(c, 'EHLO munilalog', ['250'], 'o EHLO');

    if (cfg.porta !== 465) {
      await esperar(c, 'STARTTLS', ['220'], 'o STARTTLS');
      const seguro = await new Promise<tls.TLSSocket>((ok, falha) => {
        const t = tls.connect({ socket: c.socket() as net.Socket, servername: cfg.host }, () => ok(t));
        t.once('error', falha);
      });
      c.trocar(seguro);
      await esperar(c, 'EHLO munilalog', ['250'], 'o EHLO');
    }

    await esperar(c, 'AUTH LOGIN', ['334'], 'o login');
    await esperar(c, b64(cfg.usuario), ['334'], 'o usuário');
    await esperar(c, b64(cfg.senha), ['235'], 'a senha (confira SMTP_USUARIO e SMTP_SENHA)');

    await esperar(c, `MAIL FROM:<${emailDe(cfg.de)}>`, ['250'], 'o remetente');
    for (const p of cfg.para) await esperar(c, `RCPT TO:<${p}>`, ['250', '251'], `o destinatário ${p}`);
    await esperar(c, 'DATA', ['354'], 'o início da mensagem');

    const corpo = (b64(html).match(/.{1,76}/g) ?? []).join('\r\n');
    const mensagem = [
      `From: ${cfg.de}`,
      `To: ${cfg.para.join(', ')}`,
      `Subject: =?UTF-8?B?${b64(assunto)}?=`,
      `Date: ${new Date().toUTCString().replace('GMT', '+0000')}`,
      `Message-ID: <${Date.now()}.${Math.random().toString(36).slice(2)}@${emailDe(cfg.de).split('@')[1] ?? 'munilalog'}>`,
      'MIME-Version: 1.0',
      'Content-Type: text/html; charset=UTF-8',
      'Content-Transfer-Encoding: base64',
      '',
      corpo,
      '.',
    ].join('\r\n');
    await esperar(c, mensagem, ['250'], 'a mensagem');
    c.escrever('QUIT\r\n');
  } finally {
    setTimeout(() => c.socket().destroy(), 500);
  }
}
