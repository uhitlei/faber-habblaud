// Passkeys do Owner: <pasta de dados do Habblaud>/owner-passkeys.json (padrão ~/.habblaud/owner-passkeys.json).
//
// Só o cadastro (scripts/owner-passkey.ts, confirmado no seu terminal) escreve este arquivo; o servidor só lê, de
// novo sempre que ele muda. Guarda só chaves PÚBLICAS: lê-lo não dá para aprovar nada. Escrever nele, sim (uma chave
// a mais = mais alguém que aprova), por isso: permissão 600, arquivo seu e o guarda-vidas do Faber (h1/h2) nega aos
// agentes escrever ou mencionar este nome num comando. Arquivo com permissão aberta para outros usuários é
// ignorado (sem passkey = gates humanos só no terminal, como antes).
import { chmodSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { errMsg, log } from '../log';
import { importKey, SUPPORTED_ALGS, fromB64url, type RegisteredKey } from './webauthn';

export const OWNER_KEYS_FILE = 'owner-passkeys.json';
export const MAX_KEYS = 8;

export interface OwnerKey extends RegisteredKey {
  /** Nome dado no cadastro (ex.: "MacBook do Will"). */
  name: string;
  /** Quando foi cadastrada (epoch ms). */
  createdAt: number;
}

interface FileShape {
  version: 1;
  keys: OwnerKey[];
}

export function ownerKeysPath(dataDir: string): string {
  return join(dataDir, OWNER_KEYS_FILE);
}

function validKey(k: unknown): k is OwnerKey {
  if (!k || typeof k !== 'object') return false;
  const r = k as Record<string, unknown>;
  if (typeof r.id !== 'string' || typeof r.publicKey !== 'string' || typeof r.alg !== 'number' || !SUPPORTED_ALGS.includes(r.alg)) return false;
  if (typeof r.name !== 'string' || r.name.length > 80 || typeof r.createdAt !== 'number') return false;
  try {
    fromB64url(r.id, 'id');
    importKey(fromB64url(r.publicKey, 'chave'), r.alg);
    return true;
  } catch {
    return false;
  }
}

/** Lê e valida o arquivo. undefined = não existe. Lança em arquivo inválido ou inseguro. */
export function readOwnerKeys(file: string): OwnerKey[] | undefined {
  let st;
  try {
    st = statSync(file);
  } catch {
    return undefined;
  }
  if (process.platform !== 'win32') {
    if (st.mode & 0o022) throw new Error(`${file} pode ser alterado por outros usuários (permissão ${(st.mode & 0o777).toString(8)}); rode chmod 600`);
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) throw new Error(`${file} não é seu`);
  }
  const data = JSON.parse(readFileSync(file, 'utf8')) as Partial<FileShape>;
  if (data?.version !== 1 || !Array.isArray(data.keys)) throw new Error(`${file}: formato desconhecido`);
  const keys = data.keys.filter(validKey).slice(0, MAX_KEYS);
  if (keys.length !== data.keys.length) throw new Error(`${file}: há chaves inválidas`);
  return keys;
}

/** Grava o arquivo (atômico, permissão 600). Só o cadastro chama. */
export function writeOwnerKeys(file: string, keys: OwnerKey[]): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  const body: FileShape = { version: 1, keys };
  writeFileSync(tmp, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

/** O que o servidor usa: as chaves atuais, relidas quando o arquivo muda. */
export class OwnerKeys {
  private cache: { stamp: string; keys: OwnerKey[] } | undefined;

  constructor(readonly file: string) {}

  list(): OwnerKey[] {
    let stamp = 'none';
    try {
      const st = statSync(this.file);
      stamp = `${st.mtimeMs}:${st.size}:${st.mode}:${st.ino}`;
    } catch {
      // Sem arquivo: sem passkeys.
    }
    if (this.cache?.stamp === stamp) return this.cache.keys;
    let keys: OwnerKey[] = [];
    try {
      keys = readOwnerKeys(this.file) ?? [];
      if (keys.length) log.info(`Passkeys do Owner: ${keys.length} (${keys.map((k) => k.name).join(', ')}): gates humanos do Faber aprovam pelo escritório com a digital.`);
    } catch (err) {
      log.warn(`Passkeys do Owner ignoradas: ${errMsg(err)}. Gates humanos do Faber ficam só no terminal.`);
    }
    this.cache = { stamp, keys };
    return keys;
  }

  get(id: string): OwnerKey | undefined {
    return this.list().find((k) => k.id === id);
  }

  get enabled(): boolean {
    return this.list().length > 0;
  }
}
