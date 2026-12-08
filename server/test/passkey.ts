// Autenticador falso para os testes da passkey do Owner: gera uma chave ES256 e monta o que o navegador mandaria
// (cadastro e aprovação), com as flags e a origem que cada teste quiser.
import { generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import type { OwnerKey } from '../owner/store';
import { b64url, OWNER_RP_ID, sha256, type AssertionInput, type RegistrationInput } from '../owner/webauthn';

export const TEST_ORIGIN = 'http://localhost:4747';

export interface FakeAuthenticator {
  id: Buffer;
  privateKey: KeyObject;
  key: OwnerKey;
  register(challenge: string, opts?: { origin?: string; flags?: number; rpId?: string }): RegistrationInput;
  assert(challenge: string, opts?: { origin?: string; flags?: number; rpId?: string; type?: string }): AssertionInput;
}

export function fakeAuthenticator(name = 'Teste'): FakeAuthenticator {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const id = randomBytes(20);
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const key: OwnerKey = { id: b64url(id), alg: -7, publicKey: b64url(spki), name, createdAt: 1 };
  const client = (type: string, challenge: string, origin: string) => Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
  let counter = 0;
  return {
    id,
    privateKey,
    key,
    register(challenge, o = {}) {
      const len = Buffer.alloc(2);
      len.writeUInt16BE(id.length);
      const auth = Buffer.concat([sha256(o.rpId ?? OWNER_RP_ID), Buffer.from([o.flags ?? 0x45]), Buffer.alloc(4), Buffer.alloc(16), len, id, Buffer.from([0xa0])]);
      return { id: b64url(id), clientDataJSON: b64url(client('webauthn.create', challenge, o.origin ?? TEST_ORIGIN)), authenticatorData: b64url(auth), publicKey: b64url(spki), alg: -7 };
    },
    assert(challenge, o = {}) {
      const count = Buffer.alloc(4);
      count.writeUInt32BE(++counter);
      const auth = Buffer.concat([sha256(o.rpId ?? OWNER_RP_ID), Buffer.from([o.flags ?? 0x05]), count]);
      const cd = client(o.type ?? 'webauthn.get', challenge, o.origin ?? TEST_ORIGIN);
      const signature = sign('sha256', Buffer.concat([auth, sha256(cd)]), { key: privateKey, dsaEncoding: 'der' });
      return { credentialId: b64url(id), clientDataJSON: b64url(cd), authenticatorData: b64url(auth), signature: b64url(signature) };
    },
  };
}
