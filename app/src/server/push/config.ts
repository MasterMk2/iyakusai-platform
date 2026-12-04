import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { ConfigError } from '../auth.js';
import { pushKeysFromPem, type PushKeys } from './webpush.js';

// Push notifications (2026-12-04): an operator file `push.json` next to the mailbox configuration (SMM_MAIL_CONFIG),
// like vault.json. Present and valid, members can have notifications on their devices; absent, nothing about it exists.
//
//   { "version": 1, "keyFile": "<the server's key: an EC P-256 private key in PEM>" }
//
// - Make the key with `node scripts/push-vapid-key.mjs <file>` (readable by its owner only, 600). It is never logged or
//   copied, and the app's backup does not carry it. Browsers tie every device's subscription to its public half:
//   a new key means every member turns notifications on again.
// - The app's public origin (https) is the contact the push services see (VAPID's "sub").

export const PUSH_CONFIG_FILE = 'push.json';

const KNOWN = new Set(['version', 'keyFile']);
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

export interface PushConfig {
  keys: PushKeys;
}

function readKey(file: unknown): PushKeys {
  if (typeof file !== 'string' || !file || CONTROL.test(file)) throw new ConfigError('通知の鍵のファイル（keyFile）を指定してください。');
  let text: string;
  try {
    const stat = statSync(resolve(file));
    if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) throw new ConfigError('通知の鍵のファイルは所有者だけが読める権限（600 など）にしてください。');
    if (stat.size > 4096) throw new ConfigError('通知の鍵のファイルが大きすぎます。');
    text = readFileSync(resolve(file), 'utf8');
  } catch (err) {
    if (err instanceof ConfigError) throw err;
    throw new ConfigError('通知の鍵のファイルを読み込めません。');
  }
  try {
    return pushKeysFromPem(text);
  } catch {
    throw new ConfigError('通知の鍵は P-256 の EC 秘密鍵（PEM）にしてください（scripts/push-vapid-key.mjs で作れます）。');
  }
}

export function validatePushConfig(raw: unknown): PushConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ConfigError(`${PUSH_CONFIG_FILE} はオブジェクトにしてください。`);
  const o = raw as Record<string, unknown>;
  const unknown = Object.keys(o).filter((k) => !KNOWN.has(k));
  if (unknown.length > 0) throw new ConfigError(`${PUSH_CONFIG_FILE} に知らない項目があります: ${unknown.join(', ')}`);
  if (o.version !== 1) throw new ConfigError(`${PUSH_CONFIG_FILE} の version は 1 にしてください。`);
  return { keys: readKey(o.keyFile) };
}

/** push.json next to the mailbox configuration, or null when there is none (notifications are off). */
export function loadPushConfig(mailConfigFile: string): PushConfig | null {
  const file = join(dirname(resolve(mailConfigFile)), PUSH_CONFIG_FILE);
  if (!existsSync(file)) return null;
  let raw: unknown;
  try {
    const text = readFileSync(file, 'utf8');
    raw = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch {
    throw new ConfigError(`${PUSH_CONFIG_FILE} を JSON として読み込めません。`);
  }
  return validatePushConfig(raw);
}
