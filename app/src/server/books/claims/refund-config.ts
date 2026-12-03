import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { ConfigError } from '../../auth.js';
import { parseKeyMaterial } from '../../tasks/signing.js';

// 立替精算の返金先の鍵 (2026-12-03, 担当 A): an operator file `books-refund.json` next to the mailbox configuration
// (SMM_MAIL_CONFIG), like vault.json. Present and valid, the members' refund accounts can be saved and read; absent,
// the app starts as before and only the refund accounts are unavailable (the screen says why).
//
//   { "version": 1, "keyFile": "<file holding a random key of 32 bytes or more>" }
//
// - The key file is readable by its owner only (600), lives outside the app's backup (next to the password book's key),
//   and is never logged or copied. It must differ from the other keys of the mail configuration (mailbox/config.ts).
// - The accounts are encrypted with a key derived from it (refund-cipher.ts) in books.sqlite3; the backup carries them
//   sealed. Losing the key means every member enters their account again (the chair's decision, 2026-12-03).

export const BOOKS_REFUND_CONFIG_FILE = 'books-refund.json';

export interface BooksRefundConfig {
  /** 32 bytes or more; the cipher derives its own key from it (HKDF). */
  key: Buffer;
}

const KNOWN = new Set(['version', 'keyFile']);
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

function readKey(file: unknown): Buffer {
  if (typeof file !== 'string' || !file || CONTROL.test(file)) throw new ConfigError('返金先の鍵のファイル（keyFile）を指定してください。');
  let text: string;
  try {
    const stat = statSync(resolve(file));
    if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) throw new ConfigError('返金先の鍵のファイルは所有者だけが読める権限（600 など）にしてください。');
    if (stat.size > 4096) throw new ConfigError('返金先の鍵のファイルが大きすぎます。');
    text = readFileSync(resolve(file), 'utf8');
  } catch (err) {
    if (err instanceof ConfigError) throw err;
    throw new ConfigError('返金先の鍵のファイルを読み込めません。');
  }
  const key = parseKeyMaterial(text);
  if (!key) throw new ConfigError('返金先の鍵は 32 バイト以上のランダム値（16 進または base64）にしてください。');
  return key;
}

export function validateBooksRefundConfig(raw: unknown, key: Buffer): BooksRefundConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ConfigError(`${BOOKS_REFUND_CONFIG_FILE} はオブジェクトにしてください。`);
  const o = raw as Record<string, unknown>;
  const unknown = Object.keys(o).filter((k) => !KNOWN.has(k));
  if (unknown.length > 0) throw new ConfigError(`${BOOKS_REFUND_CONFIG_FILE} に知らない項目があります: ${unknown.join(', ')}`);
  if (o.version !== 1) throw new ConfigError(`${BOOKS_REFUND_CONFIG_FILE} の version は 1 にしてください。`);
  return { key };
}

/** books-refund.json next to the mailbox configuration, or null when there is none (the refund accounts are off). */
export function loadBooksRefundConfig(mailConfigFile: string): BooksRefundConfig | null {
  const file = join(dirname(resolve(mailConfigFile)), BOOKS_REFUND_CONFIG_FILE);
  if (!existsSync(file)) return null;
  let raw: unknown;
  try {
    const text = readFileSync(file, 'utf8');
    raw = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch {
    throw new ConfigError(`${BOOKS_REFUND_CONFIG_FILE} を JSON として読み込めません。`);
  }
  const o = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  return validateBooksRefundConfig(raw, readKey(o.keyFile));
}
