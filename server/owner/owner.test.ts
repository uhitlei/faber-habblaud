// Passkey do Owner: conferência WebAuthn (cadastro e aprovação), o arquivo das chaves e a página do cadastro.
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setQuiet } from '../log';
import { fakeAuthenticator, TEST_ORIGIN } from '../test/passkey';
import { OwnerKeys, readOwnerKeys, writeOwnerKeys } from './store';
import { b64url, localhostOrigin, verifyAssertion, verifyRegistration, WebAuthnError } from './webauthn';
import { startEnrollment } from '../../scripts/owner-passkey';

setQuiet(true);

const challenge = Buffer.alloc(32, 7);
const CH = b64url(challenge);
const origin = localhostOrigin(4747);

describe('localhostOrigin', () => {
  it('só localhost, na porta do servidor', () => {
    expect(origin('http://localhost:4747')).toBe(true);
    expect(origin('http://localhost:4748')).toBe(false);
    expect(origin('http://127.0.0.1:4747')).toBe(false);
    expect(origin('http://localhost.evil.com:4747')).toBe(false);
    expect(origin('http://localhost:4747/x')).toBe(false);
    expect(origin('nada')).toBe(false);
    expect(localhostOrigin()('https://localhost')).toBe(true);
  });
});

describe('verifyRegistration', () => {
  it('aceita a passkey do navegador e devolve a chave pública', () => {
    const a = fakeAuthenticator();
    expect(verifyRegistration(a.register(CH), { challenge, origin })).toEqual({ id: a.key.id, alg: -7, publicKey: a.key.publicKey });
  });

  it('recusa desafio, origem, rpId, flags e id trocados', () => {
    const a = fakeAuthenticator();
    const bad = [
      a.register(b64url(Buffer.alloc(32, 1))),
      a.register(CH, { origin: 'http://127.0.0.1:4747' }),
      a.register(CH, { rpId: 'evil.com' }),
      a.register(CH, { flags: 0x41 }), // sem verificação do usuário (UV)
      { ...a.register(CH), id: b64url(Buffer.alloc(20, 9)) },
      { ...a.register(CH), alg: -8 },
    ];
    for (const input of bad) expect(() => verifyRegistration(input, { challenge, origin })).toThrow(WebAuthnError);
  });
});

describe('verifyAssertion', () => {
  it('assinatura certa passa; qualquer troca falha', () => {
    const a = fakeAuthenticator();
    expect(verifyAssertion(a.assert(CH), a.key, { challenge, origin })).toBe(1);
    const other = fakeAuthenticator();
    const cases = [
      a.assert(b64url(Buffer.alloc(32, 2))),
      a.assert(CH, { origin: 'http://localhost:9999' }),
      a.assert(CH, { flags: 0x01 }), // toque sem a digital
      a.assert(CH, { type: 'webauthn.create' }),
      a.assert(CH, { rpId: 'example.com' }),
      { ...a.assert(CH), signature: other.assert(CH).signature },
      { ...a.assert(CH), credentialId: other.key.id },
    ];
    for (const input of cases) expect(() => verifyAssertion(input, a.key, { challenge, origin })).toThrow(WebAuthnError);
    // A chave de outro autenticador não confere a assinatura deste.
    expect(() => verifyAssertion({ ...a.assert(CH), credentialId: other.key.id }, other.key, { challenge, origin })).toThrow('assinatura inválida');
  });
});

describe('arquivo das chaves', () => {
  let dir: string;
  beforeEach(() => (dir = mkdtempSync(join(tmpdir(), 'habblaud-owner-'))));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('grava com permissão 600, relê quando muda e ignora arquivo aberto para outros', () => {
    const file = join(dir, 'owner-passkeys.json');
    const keys = new OwnerKeys(file);
    expect(keys.enabled).toBe(false);
    const a = fakeAuthenticator('MacBook');
    writeOwnerKeys(file, [a.key]);
    expect(readOwnerKeys(file)).toEqual([a.key]);
    expect(keys.list().map((k) => k.name)).toEqual(['MacBook']);
    expect(keys.get(a.key.id)?.name).toBe('MacBook');
    chmodSync(file, 0o666);
    expect(() => readOwnerKeys(file)).toThrow(/outros usuários/);
    expect(keys.enabled).toBe(false);
    writeFileSync(file, JSON.stringify({ version: 1, keys: [{ ...a.key, publicKey: 'lixo' }] }), { mode: 0o600 });
    chmodSync(file, 0o600);
    expect(() => readOwnerKeys(file)).toThrow(/inválidas/);
  });
});

function raw(port: string, path: string, headers: Record<string, string>, body?: string): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: Number(port), path, method: body ? 'POST' : 'GET', headers }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => (text += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

describe('página do cadastro', () => {
  it('só aceita a própria origem, confere a passkey e recebe uma só', async () => {
    const e = await startEnrollment({ name: 'Teste', exclude: [] });
    try {
      const port = new URL(e.url).port;
      const host = { Host: `localhost:${port}` };
      const self = `http://localhost:${port}`;
      expect((await raw(port, '/', { Host: 'evil.com' })).status).toBe(421);
      expect((await raw(port, '/', host)).text).toContain(e.code);
      const opts = JSON.parse((await raw(port, '/options', host)).text) as { challenge: string; rpId: string };
      expect(opts.rpId).toBe('localhost');
      const a = fakeAuthenticator();
      const post = (body: unknown, originHeader = self) =>
        raw(port, '/register', { ...host, Origin: originHeader, 'Content-Type': 'application/json' }, JSON.stringify(body));
      expect((await post(a.register(opts.challenge, { origin: self }), 'http://evil.com')).status).toBe(403);
      expect((await post(a.register(opts.challenge, { origin: TEST_ORIGIN }))).status).toBe(400); // origem de outra porta
      expect((await post(a.register(opts.challenge, { origin: self }))).status).toBe(200);
      expect((await e.registered).id).toBe(a.key.id);
      expect((await post(fakeAuthenticator().register(opts.challenge, { origin: self }))).status).toBe(409);
    } finally {
      e.close();
    }
  });
});
