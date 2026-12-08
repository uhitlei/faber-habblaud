// WebAuthn mínimo (passkey do Owner), sem dependências: só node:crypto.
//
// Cadastro (scripts/owner-passkey.ts): o navegador cria a passkey com `userVerification: "required"` e manda a chave
// pública já em SPKI (AuthenticatorAttestationResponse.getPublicKey()), o authenticatorData e o clientDataJSON; aqui
// conferimos o tipo, o desafio, a origem, o rpId ("localhost"), as flags (presença + verificação do usuário: a
// digital) e que o id da credencial é o mesmo do authenticatorData. Sem atestado (`attestation: "none"`): o que
// garante que a chave é sua é a confirmação do cadastro no seu terminal, não o fabricante do aparelho.
//
// Aprovação (server/owner/gate.ts): a assinatura cobre authenticatorData || sha256(clientDataJSON), com o desafio de
// uso único que o servidor gerou para aquele pedido. Algoritmos: ES256 (-7, o do Touch ID e das passkeys do iCloud)
// e RS256 (-257, Windows Hello).
import { createHash, createPublicKey, verify as cryptoVerify, type KeyObject } from 'node:crypto';

/** O rpId das passkeys do Owner: só o navegador em http(s)://localhost (WebAuthn não aceita IP como rpId). */
export const OWNER_RP_ID = 'localhost';
export const ALG_ES256 = -7;
export const ALG_RS256 = -257;
export const SUPPORTED_ALGS: readonly number[] = [ALG_ES256, ALG_RS256];

const FLAG_UP = 0x01;
const FLAG_UV = 0x04;
const FLAG_AT = 0x40;
/** Limites dos campos vindos do navegador (base64url). */
const MAX_FIELD = 16_384;

export class WebAuthnError extends Error {}

export function b64url(buf: Uint8Array): string {
  return Buffer.from(buf).toString('base64url');
}

/** base64url estrito (sem "=", sem espaços); lança WebAuthnError. */
export function fromB64url(s: unknown, what: string): Buffer {
  if (typeof s !== 'string' || !s || s.length > MAX_FIELD || !/^[A-Za-z0-9_-]+$/.test(s)) throw new WebAuthnError(`${what}: base64url inválido`);
  return Buffer.from(s, 'base64url');
}

export function sha256(data: Uint8Array | string): Buffer {
  return createHash('sha256').update(data).digest();
}

export interface AuthData {
  rpIdHash: Buffer;
  flags: number;
  signCount: number;
  /** Só no cadastro (flag AT). */
  credentialId?: Buffer;
}

export function parseAuthData(buf: Buffer): AuthData {
  if (buf.length < 37) throw new WebAuthnError('authenticatorData curto demais');
  const flags = buf[32];
  const out: AuthData = { rpIdHash: buf.subarray(0, 32), flags, signCount: buf.readUInt32BE(33) };
  if (flags & FLAG_AT) {
    if (buf.length < 55) throw new WebAuthnError('authenticatorData sem os dados da credencial');
    const len = buf.readUInt16BE(53);
    if (!len || buf.length < 55 + len) throw new WebAuthnError('id da credencial inválido no authenticatorData');
    out.credentialId = buf.subarray(55, 55 + len);
  }
  return out;
}

export interface ClientCheck {
  type: 'webauthn.create' | 'webauthn.get';
  /** Desafio esperado (bytes). */
  challenge: Buffer;
  /** A origem da página (ex.: "http://localhost:4747") vale? */
  origin: (origin: string) => boolean;
}

/** Confere o clientDataJSON (tipo, desafio, origem, sem iframe de outro site). */
export function checkClientData(raw: Buffer, c: ClientCheck): void {
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
  } catch {
    throw new WebAuthnError('clientDataJSON ilegível');
  }
  if (!data || typeof data !== 'object') throw new WebAuthnError('clientDataJSON ilegível');
  if (data.type !== c.type) throw new WebAuthnError(`clientDataJSON de outro tipo (${String(data.type)})`);
  let challenge: Buffer;
  try {
    challenge = fromB64url(data.challenge, 'desafio');
  } catch {
    throw new WebAuthnError('desafio ausente');
  }
  if (challenge.length !== c.challenge.length || !challenge.equals(c.challenge)) throw new WebAuthnError('desafio diferente do que o servidor gerou');
  if (typeof data.origin !== 'string' || !c.origin(data.origin)) throw new WebAuthnError(`origem não aceita (${String(data.origin)})`);
  if (data.crossOrigin === true) throw new WebAuthnError('pedido feito de dentro de outro site');
}

/** Presença (toque) e verificação do usuário (digital, rosto ou senha do aparelho) e o rpId certo. */
function checkAuthData(a: AuthData, rpId: string): void {
  if (!a.rpIdHash.equals(sha256(rpId))) throw new WebAuthnError('passkey de outro site (rpId)');
  if (!(a.flags & FLAG_UP)) throw new WebAuthnError('sem presença do usuário');
  if (!(a.flags & FLAG_UV)) throw new WebAuthnError('sem verificação do usuário (Touch ID / senha do aparelho)');
}

/** "http://localhost:4747" e afins: hostname localhost, sem caminho. */
export function localhostOrigin(port?: number): (origin: string) => boolean {
  return (origin) => {
    let u: URL;
    try {
      u = new URL(origin);
    } catch {
      return false;
    }
    if (u.hostname !== OWNER_RP_ID || (u.protocol !== 'http:' && u.protocol !== 'https:') || u.origin !== origin) return false;
    return port === undefined || Number(u.port || (u.protocol === 'https:' ? 443 : 80)) === port;
  };
}

/** Chave pública aceita (ES256 em P-256 ou RS256 com pelo menos 2048 bits) a partir do SPKI. */
export function importKey(spki: Buffer, alg: number): KeyObject {
  let key: KeyObject;
  try {
    key = createPublicKey({ key: spki, format: 'der', type: 'spki' });
  } catch {
    throw new WebAuthnError('chave pública ilegível');
  }
  if (alg === ALG_ES256) {
    if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') throw new WebAuthnError('ES256 exige uma chave EC P-256');
  } else if (alg === ALG_RS256) {
    if (key.asymmetricKeyType !== 'rsa' || (key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) throw new WebAuthnError('RS256 exige uma chave RSA de 2048 bits ou mais');
  } else {
    throw new WebAuthnError(`algoritmo não suportado (${alg})`);
  }
  return key;
}

export interface RegistrationInput {
  /** rawId da credencial (base64url). */
  id: string;
  clientDataJSON: string;
  authenticatorData: string;
  /** getPublicKey(): SPKI DER (base64url). */
  publicKey: string;
  /** getPublicKeyAlgorithm(). */
  alg: number;
}

export interface RegisteredKey {
  id: string;
  alg: number;
  publicKey: string;
}

export function verifyRegistration(input: RegistrationInput, check: { challenge: Buffer; origin: (o: string) => boolean; rpId?: string }): RegisteredKey {
  const rawId = fromB64url(input.id, 'id');
  const client = fromB64url(input.clientDataJSON, 'clientDataJSON');
  const auth = parseAuthData(fromB64url(input.authenticatorData, 'authenticatorData'));
  checkClientData(client, { type: 'webauthn.create', challenge: check.challenge, origin: check.origin });
  checkAuthData(auth, check.rpId ?? OWNER_RP_ID);
  if (!auth.credentialId || !auth.credentialId.equals(rawId)) throw new WebAuthnError('id da credencial não bate com o authenticatorData');
  const spki = fromB64url(input.publicKey, 'chave pública');
  importKey(spki, input.alg);
  return { id: b64url(rawId), alg: input.alg, publicKey: b64url(spki) };
}

export interface AssertionInput {
  /** rawId da credencial usada (base64url). */
  credentialId: string;
  clientDataJSON: string;
  authenticatorData: string;
  signature: string;
}

/** Confere uma aprovação com a passkey `key`; devolve o contador de assinaturas (informativo). Lança WebAuthnError. */
export function verifyAssertion(input: AssertionInput, key: RegisteredKey, check: { challenge: Buffer; origin: (o: string) => boolean; rpId?: string }): number {
  if (input.credentialId !== key.id) throw new WebAuthnError('passkey diferente da cadastrada');
  const client = fromB64url(input.clientDataJSON, 'clientDataJSON');
  const authRaw = fromB64url(input.authenticatorData, 'authenticatorData');
  const sig = fromB64url(input.signature, 'assinatura');
  checkClientData(client, { type: 'webauthn.get', challenge: check.challenge, origin: check.origin });
  const auth = parseAuthData(authRaw);
  checkAuthData(auth, check.rpId ?? OWNER_RP_ID);
  const pub = importKey(fromB64url(key.publicKey, 'chave pública'), key.alg);
  const data = Buffer.concat([authRaw, sha256(client)]);
  const ok = key.alg === ALG_ES256 ? cryptoVerify('sha256', data, { key: pub, dsaEncoding: 'der' }, sig) : cryptoVerify('sha256', data, pub, sig);
  if (!ok) throw new WebAuthnError('assinatura inválida');
  return auth.signCount;
}
