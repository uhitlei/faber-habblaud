// Passkey do Owner no navegador: aprovar um gate humano do Faber com Touch ID (navigator.credentials.get).
// O servidor gera o desafio de uso único para o pedido e confere a assinatura (server/owner/); aqui só pedimos a
// digital e mandamos a resposta em base64url. Só funciona em http(s)://localhost (o rpId das passkeys do Owner):
// WebAuthn não aceita IP, então 127.0.0.1 e o celular (outro endereço) ficam com o terminal.
import type { OwnerChallenge, OwnerProof } from '../../../shared/types';
import { tr } from '../../../shared/i18n';

export const OWNER_RP_ID = 'localhost';

function toB64url(buf: ArrayBuffer): string {
  let s = '';
  for (const b of new Uint8Array(buf)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromB64url(s: string): Uint8Array<ArrayBuffer> {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Por que esta página não consegue usar a passkey do Owner (undefined = consegue). */
export function passkeyBlocker(loc: Pick<Location, 'hostname' | 'port' | 'protocol'> = location): string | undefined {
  if (typeof window === 'undefined' || !('PublicKeyCredential' in window) || !navigator.credentials) return tr('Este navegador não aceita passkeys: aprove no terminal.');
  if (loc.hostname !== OWNER_RP_ID) {
    const port = loc.port ? `:${loc.port}` : '';
    return tr('Para aprovar com Touch ID, abra o Habblaud em {0}. Daqui, aprove no terminal.', [`${loc.protocol}//localhost${port}`]);
  }
  return undefined;
}

/** Pede a digital (ou a senha do aparelho) e devolve a assinatura do desafio. Lança Error com a mensagem para o cartão. */
export async function signWithPasskey(c: OwnerChallenge): Promise<OwnerProof> {
  let cred: Credential | null;
  try {
    cred = await navigator.credentials.get({
      publicKey: {
        challenge: fromB64url(c.challenge),
        rpId: c.rpId,
        allowCredentials: c.credentials.map((id) => ({ type: 'public-key' as const, id: fromB64url(id) })),
        userVerification: 'required',
        timeout: c.timeoutMs,
      },
    });
  } catch (err) {
    const name = (err as { name?: string } | null)?.name;
    if (name === 'NotAllowedError' || name === 'AbortError') throw new Error(tr('Touch ID cancelado ou o tempo acabou. Tente de novo ou aprove no terminal.'));
    if (name === 'SecurityError') throw new Error(tr('O navegador recusou a passkey neste endereço. Abra o Habblaud em http://localhost.'));
    throw new Error(tr('A passkey falhou ({0}). Aprove no terminal.', [name ?? String(err)]));
  }
  if (!cred || cred.type !== 'public-key') throw new Error(tr('Nenhuma passkey respondeu. Aprove no terminal.'));
  const pk = cred as PublicKeyCredential;
  const r = pk.response as AuthenticatorAssertionResponse;
  return {
    credentialId: toB64url(pk.rawId),
    clientDataJSON: toB64url(r.clientDataJSON),
    authenticatorData: toB64url(r.authenticatorData),
    signature: toB64url(r.signature),
  };
}
