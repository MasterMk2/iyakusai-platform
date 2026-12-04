import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { AssignmentsStore } from '../../src/server/assignments/store.js';
import { MailboxStore } from '../../src/server/mailbox/store.js';

// The app's backup keeps 部署の割り振り (assignments.sqlite3, 2026-12-04) next to mail.sqlite3, as it does the notice
// board. The backup runs as a child process, so the test allows more time than a plain unit test.

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-assignments-backup-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it('copies assignments.sqlite3 next to mail.sqlite3 and counts its units and history', () => {
  const data = path.join(dir, 'data');
  const out = path.join(dir, 'backups');
  new MailboxStore(path.join(data, 'mailbox')).close();
  const store = new AssignmentsStore(path.join(data, 'mailbox'));
  store.createUnit({ name: '合成部', parentId: null }, 'u1', '2026-12-04T00:00:00.000Z', store.version());
  store.close();

  execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', 'tsx', path.resolve('src/server/ops/backup.ts')], {
    env: { ...process.env, BACKUP_DATA_DIR: data, BACKUP_OUT_DIR: out },
    stdio: 'pipe',
  });
  const [folder] = readdirSync(out);
  const manifest = JSON.parse(readFileSync(path.join(out, folder!, 'manifest.json'), 'utf8')) as { files: Record<string, unknown>; counts: Record<string, number> };
  expect(Object.keys(manifest.files)).toContain('mailbox/assignments.sqlite3');
  expect(manifest.counts['assignments.units']).toBe(1);
  expect(manifest.counts['assignments.history']).toBeGreaterThan(0);
  const copy = new AssignmentsStore(path.join(out, folder!, 'mailbox'));
  try {
    expect(copy.units().map((u) => u.name)).toEqual(['合成部']);
  } finally {
    copy.close();
  }
}, 30_000);
