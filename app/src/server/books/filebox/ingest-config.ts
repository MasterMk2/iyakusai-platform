import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { ConfigError } from '../../auth.js';
import { MIN_KEY_BYTES, parseKeyMaterial } from '../../tasks/signing.js';

// The keys of the 証憑 intake (2026-12-04, the chair's decisions "C" and "①"): an operator file
// `books-filebox-ingest.json` next to the mailbox configuration (SMM_MAIL_CONFIG), like books-refund.json. Each key
// says who its calls are recorded as and whether it may attach files to the books:
//
//   { "version": 1, "keys": [
//       { "id": "bot", "keyFile": "/secrets/filebox-ingest-bot.key", "as": null, "attach": false },
//       { "id": "chair-import", "keyFile": "/secrets/filebox-ingest-chair.key", "as": "<the member's user id>", "attach": true }
//   ] }
//
// - "as": null records the calls as 自動取り込み（<id>）; a member's user id records them as that member, and the calls
//   then have that member's own permissions (証憑を入れる to put files in, 会計の確定 to attach). A key identifies whoever
//   holds it, as a password does: keep it where only that member's runs read it.
// - "attach": false lets the key put files in and describe them only; true lets it also attach them to the books.
// - Every key file is 32 bytes or more of random data, readable by its owner only (600), never logged or copied, and
//   different from every other key (here and in the rest of the mail configuration).
// Absent, the intake does not exist (its paths answer 404).

export const FILEBOX_INGEST_CONFIG_FILE = 'books-filebox-ingest.json';

export interface FileboxIngestKey {
  /** a-z, digits and '-': the signature's client is `filebox-ingest:<id>`. */
  id: string;
  key: Buffer;
  /** The member the calls are recorded as, or null: 自動取り込み（<id>）. */
  as: string | null;
  attach: boolean;
}

export interface FileboxIngestConfig {
  keys: FileboxIngestKey[];
}

export const FILEBOX_INGEST_KEY_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;

/** The recorded actor of a key without a member: `svc:filebox-ingest:<id>`. */
export const fileboxIngestActor = (id: string) => `svc:filebox-ingest:${id}`;

/** 自動取り込み（<id>） for an actor the intake recorded, or null for anyone else. */
export function fileboxIngestActorName(actor: string): string | null {
  const id = actor.startsWith('svc:filebox-ingest:') ? actor.slice('svc:filebox-ingest:'.length) : null;
  return id && FILEBOX_INGEST_KEY_ID.test(id) ? `自動取り込み（${id}）` : null;
}
const USER_ID = /^[A-Za-z0-9:_.@-]{1,128}$/;
const TOP = new Set(['version', 'keys']);
const ENTRY = new Set(['id', 'keyFile', 'as', 'attach']);
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

function readKey(file: unknown, id: string): Buffer {
  if (typeof file !== 'string' || !file || CONTROL.test(file)) throw new ConfigError(`証憑の取り込みの鍵「${id}」のファイル（keyFile）を指定してください。`);
  let text: string;
  try {
    const stat = statSync(resolve(file));
    if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) throw new ConfigError(`証憑の取り込みの鍵「${id}」のファイルは所有者だけが読める権限（600 など）にしてください。`);
    if (stat.size > 4096) throw new ConfigError(`証憑の取り込みの鍵「${id}」のファイルが大きすぎます。`);
    text = readFileSync(resolve(file), 'utf8');
  } catch (err) {
    if (err instanceof ConfigError) throw err;
    throw new ConfigError(`証憑の取り込みの鍵「${id}」のファイルを読み込めません。`);
  }
  const key = parseKeyMaterial(text);
  if (!key || key.length < MIN_KEY_BYTES) throw new ConfigError(`証憑の取り込みの鍵「${id}」は 32 バイト以上のランダム値（16 進または base64）にしてください。`);
  return key;
}

/** Checks the file's shape; `keyOf` reads one key file (tests give their own). */
export function validateFileboxIngestConfig(raw: unknown, keyOf: (file: unknown, id: string) => Buffer = readKey): FileboxIngestConfig {
  const name = FILEBOX_INGEST_CONFIG_FILE;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ConfigError(`${name} はオブジェクトにしてください。`);
  const o = raw as Record<string, unknown>;
  const unknown = Object.keys(o).filter((k) => !TOP.has(k));
  if (unknown.length > 0) throw new ConfigError(`${name} に知らない項目があります: ${unknown.join(', ')}`);
  if (o.version !== 1) throw new ConfigError(`${name} の version は 1 にしてください。`);
  if (!Array.isArray(o.keys) || o.keys.length === 0 || o.keys.length > 16) throw new ConfigError(`${name} の keys は 1〜16 個の配列にしてください。`);
  const keys: FileboxIngestKey[] = [];
  for (const entry of o.keys as unknown[]) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new ConfigError(`${name} の keys の各項目はオブジェクトにしてください。`);
    const e = entry as Record<string, unknown>;
    const extra = Object.keys(e).filter((k) => !ENTRY.has(k));
    if (extra.length > 0) throw new ConfigError(`${name} の keys に知らない項目があります: ${extra.join(', ')}`);
    if (typeof e.id !== 'string' || !FILEBOX_INGEST_KEY_ID.test(e.id)) throw new ConfigError(`${name} の keys の id は英小文字・数字・ハイフン（32 文字まで）にしてください。`);
    if (keys.some((k) => k.id === e.id)) throw new ConfigError(`${name} の keys の id「${e.id}」が重なっています。`);
    if (e.as !== null && (typeof e.as !== 'string' || !USER_ID.test(e.as))) throw new ConfigError(`${name} の鍵「${e.id}」の as は委員の利用者 ID か null にしてください。`);
    if (typeof e.attach !== 'boolean') throw new ConfigError(`${name} の鍵「${e.id}」の attach は true か false にしてください。`);
    const key = keyOf(e.keyFile, e.id);
    if (keys.some((k) => k.key.equals(key))) throw new ConfigError(`${name} の鍵「${e.id}」が、ほかの鍵と同じです。鍵ごとに別のランダム値にしてください。`);
    keys.push({ id: e.id, key, as: e.as as string | null, attach: e.attach });
  }
  return { keys };
}

/** books-filebox-ingest.json next to the mailbox configuration, or null when there is none (the intake is off). */
export function loadFileboxIngestConfig(mailConfigFile: string): FileboxIngestConfig | null {
  const file = join(dirname(resolve(mailConfigFile)), FILEBOX_INGEST_CONFIG_FILE);
  if (!existsSync(file)) return null;
  let raw: unknown;
  try {
    const text = readFileSync(file, 'utf8');
    raw = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch {
    throw new ConfigError(`${FILEBOX_INGEST_CONFIG_FILE} を JSON として読み込めません。`);
  }
  return validateFileboxIngestConfig(raw);
}
