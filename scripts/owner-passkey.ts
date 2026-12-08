// Passkey do Owner: cadastrar, listar e remover a passkey (Touch ID) que aprova os gates humanos do Faber pelo
// escritório.
//
//   npm run owner:passkey add [-- --name "MacBook do Will"]   cadastra (abre o navegador; confirma aqui no terminal)
//   npm run owner:passkey list                                lista as cadastradas
//   npm run owner:passkey remove <número>                     remove (confirma aqui no terminal)
//
// Por que no terminal: o agente roda com o seu usuário e alcança o Habblaud por localhost. Se ele pudesse cadastrar
// uma chave, aprovaria os próprios gates. Então o cadastro:
// - só roda num terminal de verdade (stdin e stdout TTY: a ferramenta Bash dos agentes não é);
// - abre uma página própria, temporária, em http://localhost:<porta aleatória> (o rpId "localhost" vale em qualquer
//   porta, então a passkey criada aqui serve no escritório), onde você cria a passkey com a digital;
// - só grava depois que você digita aqui o código que a página mostra;
// - e o guarda-vidas do Faber (h1-bash-guard.sh, regra 10) não deixa os agentes rodarem este comando nem mexerem
//   em owner-passkeys.json.
// O arquivo (<HABBLAUD_DATA_DIR ou ~/.habblaud>/owner-passkeys.json, permissão 600) guarda só chaves públicas.
import { spawn } from 'node:child_process';
import { randomBytes, randomInt } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { homedir, hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';
import { MAX_KEYS, ownerKeysPath, readOwnerKeys, writeOwnerKeys, type OwnerKey } from '../server/owner/store';
import { b64url, localhostOrigin, OWNER_RP_ID, verifyRegistration, WebAuthnError, type RegisteredKey } from '../server/owner/webauthn';

const ENROLL_MS = 180_000;
const MAX_BODY = 64_000;

export function dataDir(env: NodeJS.ProcessEnv = process.env): string {
  return resolve(env.HABBLAUD_DATA_DIR?.trim() || join(env.HOME || homedir(), '.habblaud'));
}

/** Página do cadastro: cria a passkey e mostra o código para digitar no terminal. */
export function enrollPage(code: string): string {
  return `<!doctype html>
<html lang="pt-BR"><head><meta charset="utf-8"><title>Habblaud · passkey do Owner</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
  body{font:15px/1.5 system-ui,-apple-system,sans-serif;background:#1d1b22;color:#f4ece4;display:grid;place-items:center;min-height:100vh;margin:0}
  main{max-width:440px;padding:28px;border-radius:16px;background:#2a2630;box-shadow:0 10px 40px #0006}
  h1{font-size:19px;margin:0 0 8px} p{margin:8px 0;color:#d9cfc6}
  .code{font:600 30px/1 ui-monospace,Menlo,monospace;letter-spacing:6px;color:#ffb48f;margin:14px 0}
  button{font:inherit;font-weight:600;padding:10px 16px;border-radius:10px;border:0;background:#D97757;color:#fff;cursor:pointer}
  button:disabled{opacity:.5;cursor:default} #msg{min-height:3em} .err{color:#ff8f8f}
</style></head><body><main>
<h1>Passkey do Owner (fábrica Faber)</h1>
<p>Esta passkey aprova os gates humanos <b>G1, G6 e G8</b> pelo escritório do Habblaud, com a sua digital.</p>
<p>Código deste cadastro:</p><div class="code" id="code">${code}</div>
<button id="go" type="button">Criar passkey com Touch ID</button>
<p id="msg"></p>
</main><script>
const enc = (b) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'');
const dec = (s) => Uint8Array.from(atob(s.replace(/-/g,'+').replace(/_/g,'/') + '='.repeat((4 - s.length % 4) % 4)), (c) => c.charCodeAt(0));
const msg = document.getElementById('msg'), go = document.getElementById('go');
const say = (t, err) => { msg.textContent = t; msg.className = err ? 'err' : ''; };
go.onclick = async () => {
  go.disabled = true; say('Confirme com o Touch ID…');
  try {
    const o = await (await fetch('/options')).json();
    const cred = await navigator.credentials.create({ publicKey: {
      rp: { id: o.rpId, name: 'Habblaud · Owner Faber' },
      user: { id: dec(o.userId), name: 'owner-faber', displayName: o.name },
      challenge: dec(o.challenge),
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
      authenticatorSelection: { authenticatorAttachment: 'platform', userVerification: 'required', residentKey: 'preferred' },
      excludeCredentials: o.exclude.map((id) => ({ type: 'public-key', id: dec(id) })),
      attestation: 'none', timeout: o.timeoutMs,
    }});
    const r = cred.response;
    const pk = typeof r.getPublicKey === 'function' ? r.getPublicKey() : null;
    if (!pk) throw new Error('este navegador não entrega a chave pública (atualize o Chrome ou o Safari)');
    const body = { id: enc(cred.rawId), clientDataJSON: enc(r.clientDataJSON), authenticatorData: enc(r.getAuthenticatorData()), publicKey: enc(pk), alg: r.getPublicKeyAlgorithm() };
    const res = await fetch('/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(j.error || ('erro ' + res.status));
    say('Passkey criada. Agora volte ao terminal e digite o código ' + document.getElementById('code').textContent + ' para salvar.');
  } catch (e) {
    go.disabled = false; say((e && e.name === 'NotAllowedError') ? 'Cancelado ou o tempo acabou. Tente de novo.' : 'Não deu: ' + (e && e.message || e), true);
  }
};
</script></body></html>`;
}

function send(res: ServerResponse, status: number, body: unknown, type = 'application/json; charset=utf-8'): void {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' });
  res.end(text);
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((ok, fail) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        fail(new Error('corpo grande demais'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => ok(Buffer.concat(chunks).toString('utf8')));
    req.on('error', fail);
  });
}

export interface Enrollment {
  url: string;
  code: string;
  /** A passkey verificada que a página mandou (a primeira; depois disso a página não aceita outra). */
  registered: Promise<RegisteredKey>;
  close: () => void;
}

/** Sobe a página temporária do cadastro em 127.0.0.1 (e ::1, se der) numa porta livre. */
export async function startEnrollment(opts: { name: string; exclude: string[]; port?: number }): Promise<Enrollment> {
  const challenge = randomBytes(32);
  const userId = randomBytes(16);
  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  let port = 0;
  let done = false;
  let resolveReg!: (k: RegisteredKey) => void;
  const registered = new Promise<RegisteredKey>((ok) => (resolveReg = ok));

  const handler = (req: IncomingMessage, res: ServerResponse) => {
    // Só a própria página: Host localhost/127.0.0.1/[::1] desta porta (contra DNS rebinding) e Origin igual nos POST.
    const host = (req.headers.host ?? '').toLowerCase();
    if (![`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`].includes(host)) return send(res, 421, { error: 'host inválido' });
    const path = (req.url ?? '/').split('?')[0];
    if (req.method === 'GET' && path === '/') return send(res, 200, enrollPage(code), 'text/html; charset=utf-8');
    if (req.method === 'GET' && path === '/options') {
      return send(res, 200, { rpId: OWNER_RP_ID, challenge: b64url(challenge), userId: b64url(userId), name: opts.name, exclude: opts.exclude, timeoutMs: 120_000 });
    }
    if (req.method === 'POST' && path === '/register') {
      if (req.headers.origin !== `http://localhost:${port}`) return send(res, 403, { error: 'abra a página por http://localhost' });
      if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) return send(res, 415, { error: 'esperado JSON' });
      if (done) return send(res, 409, { error: 'este cadastro já recebeu uma passkey' });
      readBody(req)
        .then((text) => {
          const body = JSON.parse(text) as Record<string, unknown>;
          const key = verifyRegistration(
            { id: String(body.id), clientDataJSON: String(body.clientDataJSON), authenticatorData: String(body.authenticatorData), publicKey: String(body.publicKey), alg: Number(body.alg) },
            { challenge, origin: localhostOrigin(port) },
          );
          if (opts.exclude.includes(key.id)) throw new WebAuthnError('esta passkey já está cadastrada');
          done = true;
          resolveReg(key);
          send(res, 200, { ok: true });
        })
        .catch((err) => send(res, 400, { error: err instanceof WebAuthnError ? err.message : 'pedido inválido' }));
      return;
    }
    send(res, 404, { error: 'rota desconhecida' });
  };

  const servers: Server[] = [];
  const listen = (host: string, p: number) =>
    new Promise<Server>((ok, fail) => {
      const s = createServer(handler);
      s.once('error', fail);
      s.listen(p, host, () => ok(s));
    });
  const first = await listen('127.0.0.1', opts.port ?? 0);
  servers.push(first);
  port = (first.address() as { port: number }).port;
  try {
    servers.push(await listen('::1', port));
  } catch {
    // Sem IPv6 local: o navegador cai no 127.0.0.1.
  }
  return { url: `http://localhost:${port}/`, code, registered, close: () => servers.forEach((s) => s.close()) };
}

function openBrowser(url: string): void {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  try {
    spawn(cmd, args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
  } catch {
    // Sem navegador para abrir: o endereço está no terminal.
  }
}

function requireTty(what: string): void {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.error(`${what} só no seu terminal (stdin e stdout precisam ser um terminal de verdade). Agentes não cadastram nem removem a passkey do Owner.`);
    process.exit(1);
  }
}

function argValue(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
}

async function add(file: string, argv: string[]): Promise<void> {
  requireTty('O cadastro da passkey do Owner');
  const keys = readOwnerKeys(file) ?? [];
  if (keys.length >= MAX_KEYS) throw new Error(`já há ${MAX_KEYS} passkeys; remova uma antes`);
  const name = (argValue(argv, 'name') ?? hostname().replace(/\.local$/, '')).trim().slice(0, 80) || 'Owner';
  const e = await startEnrollment({ name, exclude: keys.map((k) => k.id) });
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const timer = setTimeout(() => {
    console.error('\nTempo esgotado: nada foi gravado.');
    process.exit(1);
  }, ENROLL_MS);
  try {
    console.log(`\nCadastro da passkey do Owner ("${name}").`);
    console.log(`Abrindo ${e.url} — crie a passkey lá com o Touch ID (use o Chrome ou o Safari).`);
    openBrowser(e.url);
    const key = await e.registered;
    console.log('\nA página criou a passkey.');
    const typed = (await rl.question(`Para salvar, digite o código que a página mostra (${'•'.repeat(6)}): `)).trim();
    if (typed !== e.code) {
      console.error('Código diferente: nada foi gravado.');
      process.exitCode = 1;
      return;
    }
    const owner: OwnerKey = { ...key, name, createdAt: Date.now() };
    writeOwnerKeys(file, [...keys, owner]);
    console.log(`Passkey "${name}" salva em ${file}. O Habblaud passa a aceitar a sua digital nos gates G1, G6 e G8 (sem reiniciar).`);
    console.log('Abra o escritório por http://localhost:<porta> (não 127.0.0.1) para aprovar com o Touch ID.');
  } finally {
    clearTimeout(timer);
    rl.close();
    e.close();
  }
}

function list(file: string): void {
  const keys = readOwnerKeys(file) ?? [];
  if (!keys.length) {
    console.log(`Nenhuma passkey do Owner (${file}). Gates humanos do Faber: só no terminal. Cadastre com: npm run owner:passkey add`);
    return;
  }
  keys.forEach((k, i) => console.log(`${i + 1}. ${k.name} · ${k.alg === -7 ? 'ES256' : 'RS256'} · cadastrada em ${new Date(k.createdAt).toLocaleString()} · ${k.id.slice(0, 12)}…`));
}

async function remove(file: string, which: string | undefined): Promise<void> {
  requireTty('Remover a passkey do Owner');
  const keys = readOwnerKeys(file) ?? [];
  const n = Number(which);
  const idx = Number.isInteger(n) && n >= 1 && n <= keys.length ? n - 1 : keys.findIndex((k) => which && k.id.startsWith(which));
  if (idx < 0) throw new Error('qual? Use o número de npm run owner:passkey list');
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const typed = (await rl.question(`Remover "${keys[idx].name}"? Digite REMOVER para confirmar: `)).trim();
    if (typed !== 'REMOVER') return void console.log('Nada foi removido.');
  } finally {
    rl.close();
  }
  writeOwnerKeys(file, keys.filter((_, i) => i !== idx));
  console.log(`Removida. ${keys.length - 1 ? '' : 'Sem passkeys: os gates humanos voltam a ser só no terminal.'}`);
}

async function main(argv = process.argv.slice(2)): Promise<void> {
  const file = ownerKeysPath(dataDir());
  const [cmd, arg] = argv;
  if (cmd === 'add') return add(file, argv);
  if (cmd === 'list' || !cmd) return list(file);
  if (cmd === 'remove') return remove(file, arg);
  console.error('uso: npm run owner:passkey [add [-- --name <nome>] | list | remove <número>]');
  process.exitCode = 2;
}

function isMain(): boolean {
  try {
    return !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  main().catch((err) => {
    console.error(`owner:passkey: ${err instanceof Error ? err.message : err}`);
    process.exit(1);
  });
}
