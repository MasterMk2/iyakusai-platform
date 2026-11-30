import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { ConfigError } from '../../src/server/auth.js';
import { loadConfig } from '../../src/server/config.js';

// SMM_EMAIL_LOGIN_FROM (login by e-mail, 2026-11-30): off when unset, discord login only, and a mailbox the server
// sends from. Synthetic values only.

const dir = mkdtempSync(join(tmpdir(), 'iyakusai-email-login-config-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let n = 0;
function file(name: string, text: string): string {
  n += 1;
  const path = join(dir, `${n}-${name}`);
  writeFileSync(path, text, { mode: 0o600 });
  return path;
}
const key = () => file('key.key', randomBytes(32).toString('hex'));

function discordEnv(options: { send: boolean }, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  n += 1;
  const root = join(dir, `env-${n}`);
  mkdirSync(root, { recursive: true });
  const login = file(
    'discord-auth.json',
    JSON.stringify({
      guildId: '1000000000000000001',
      bootstrapDiscordUserId: '1000000000000001001',
      registrationAudience: 'https://task.example.invalid',
      memberUrl: 'https://bot-host.example.invalid/v1/discord/member',
      registrationDmUrl: 'https://bot-host.example.invalid/v1/dm/registration-code',
      stateFile: join(root, 'accounts.json'),
      pepperFile: key(),
      bridgeKeyFile: key(),
    }),
  );
  const mailbox = {
    version: 1,
    mailboxes: [
      { id: 'contact', name: '問い合わせ', address: 'contact@committee.example' },
      { id: 'taro', name: '委員会共用', address: 'taro@committee.example', catchAll: true },
    ],
    ingestKeyFile: key(),
    ...(options.send
      ? {
          draftBccAddress: 'archive@committee.example',
          send: { smtpHost: 'smtp.example.invalid', smtpUser: 'taro@committee.example', smtpPasswordFile: file('smtp.txt', 'abcd efgh ijkl mnop'), fromName: '医薬祭実行委員会', mailboxes: ['contact'] },
        }
      : {}),
  };
  return {
    SMM_AUTH_MODE: 'discord',
    SMM_HOST: '127.0.0.1',
    SMM_PUBLIC_ORIGIN: 'https://app.example.invalid',
    SMM_TRUSTED_PROXY_ADDRESSES: '127.0.0.1',
    SMM_DISCORD_AUTH_CONFIG: login,
    SMM_DATA_FILE: join(root, 'state.json'),
    SMM_TASK_SERVICE_URL: 'https://tasks.example.invalid',
    SMM_TASK_GATEWAY_KEY_FILE: key(),
    SMM_MAIL_DIR: join(root, 'mailbox'),
    SMM_MAIL_CONFIG: file('mailbox.json', JSON.stringify(mailbox)),
    ...extra,
  };
}

describe('SMM_EMAIL_LOGIN_FROM', () => {
  it('is off when unset', () => {
    expect(loadConfig(discordEnv({ send: true })).emailLogin).toBeNull();
  });

  it('names a mailbox the server sends from', () => {
    expect(loadConfig(discordEnv({ send: true }, { SMM_EMAIL_LOGIN_FROM: 'contact' })).emailLogin).toEqual({ mailboxId: 'contact' });
    expect(() => loadConfig(discordEnv({ send: true }, { SMM_EMAIL_LOGIN_FROM: 'taro' }))).toThrow(ConfigError);
    expect(() => loadConfig(discordEnv({ send: true }, { SMM_EMAIL_LOGIN_FROM: 'nothing' }))).toThrow(ConfigError);
  });

  it('needs the mailbox sending to be set up', () => {
    expect(() => loadConfig(discordEnv({ send: false }, { SMM_EMAIL_LOGIN_FROM: 'contact' }))).toThrow(/送信の設定/);
  });

  it('is refused outside the Discord login', () => {
    expect(() => loadConfig({ SMM_EMAIL_LOGIN_FROM: 'contact' })).toThrow(/SMM_AUTH_MODE=discord/);
  });
});
