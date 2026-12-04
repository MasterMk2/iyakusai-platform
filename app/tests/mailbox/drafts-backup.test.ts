import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { MailDraftStore } from '../../src/server/mailbox/drafts.js';
import { MailboxStore } from '../../src/server/mailbox/store.js';

// The app's backup (dist/server/ops/backup.js, run before every deployment) keeps the mail drafts (2026-12-04).

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-drafts-backup-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it('copies mail-drafts.sqlite3 next to mail.sqlite3 and counts its drafts', () => {
  const data = path.join(dir, 'data');
  const out = path.join(dir, 'backups');
  new MailboxStore(path.join(data, 'mailbox')).close();
  const drafts = new MailDraftStore(path.join(data, 'mailbox'));
  drafts.create('iy-000001', { mailboxId: 'contact', to: '', cc: '', bcc: '', replyTo: '', subject: '合成の下書き', body: '本文', replyDue: '', dueSentence: true, note: '', clientToken: '0123456789abcdef0123456789abcdef', attachments: [] }, '2026-12-04T00:00:00.000Z');
  drafts.close();

  execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', 'tsx', path.resolve('src/server/ops/backup.ts')], {
    env: { ...process.env, BACKUP_DATA_DIR: data, BACKUP_OUT_DIR: out },
    stdio: 'pipe',
  });
  const [folder] = readdirSync(out);
  const manifest = JSON.parse(readFileSync(path.join(out, folder!, 'manifest.json'), 'utf8')) as { files: Record<string, unknown>; counts: Record<string, number> };
  expect(Object.keys(manifest.files)).toContain('mailbox/mail-drafts.sqlite3');
  expect(manifest.counts).toMatchObject({ 'mailDrafts.drafts': 1 });
  const copy = new DatabaseSync(path.join(out, folder!, 'mailbox', 'mail-drafts.sqlite3'), { readOnly: true });
  try {
    const row = copy.prepare('SELECT content_json FROM drafts').get() as { content_json: string };
    expect((JSON.parse(row.content_json) as { subject: string }).subject).toBe('合成の下書き');
  } finally {
    copy.close();
  }
}, 60_000);

it('a backup without drafts (no file yet) is the same as before', () => {
  const data = path.join(dir, 'data');
  const out = path.join(dir, 'backups');
  new MailboxStore(path.join(data, 'mailbox')).close();
  execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', 'tsx', path.resolve('src/server/ops/backup.ts')], {
    env: { ...process.env, BACKUP_DATA_DIR: data, BACKUP_OUT_DIR: out },
    stdio: 'pipe',
  });
  const [folder] = readdirSync(out);
  const manifest = JSON.parse(readFileSync(path.join(out, folder!, 'manifest.json'), 'utf8')) as { files: Record<string, unknown>; counts: Record<string, number> };
  expect(Object.keys(manifest.files)).not.toContain('mailbox/mail-drafts.sqlite3');
  expect(Object.keys(manifest.counts).some((k) => k.startsWith('mailDrafts.'))).toBe(false);
}, 60_000);
