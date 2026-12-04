import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NameRoster } from '../../src/server/discord-auth/names.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp } from '../../src/server/http/app.js';
import { CommitteeAddresses } from '../../src/server/mailbox/addresses.js';
import { MAIL_DRAFTS_FILE } from '../../src/server/mailbox/drafts.js';
import type { MailTransport } from '../../src/server/mailbox/smtp.js';
import { MailboxStore } from '../../src/server/mailbox/store.js';
import { MAIL_DRAFTS_MAX, type MailDraftContent } from '../../src/shared/mailDrafts.js';
import { seedState, TEST_HOST, TEST_PORT } from '../helpers.js';
import { CHAIR, MEMBER, OTHER, PASSWORD, register, setup } from '../discord-auth/helpers.js';
import { COLLECTOR, DOMAIN, OUTSIDE, testMailboxConfig } from './helpers.js';

// Drafts of mail (2026-12-04): kept per person beside mail.sqlite3, only the author reads them, saved with the
// version the screen read. Synthetic addresses only (.example).

const ARCHIVE = `archive@${DOMAIN}`;
const SEND = { smtpHost: 'smtp.example.invalid', smtpPort: 465, smtpUser: COLLECTOR, smtpPasswordFile: '/not/read/in/tests', fromName: '合成 医学薬学祭実行委員会', mailboxes: ['contact', 'sponsorship'] };
const ORIGIN = `http://${TEST_HOST}`;
const noTransport: MailTransport = {
  async send() {
    throw new Error('drafts never send');
  },
};

let dir: string;
let ctx: ReturnType<typeof setup>;
let mail: MailboxStore;
let app: FastifyInstance;
let dataDir: string;

async function build(changes: Record<string, unknown> = {}) {
  const config = testMailboxConfig(path.join(dir, 'mail'), { draftBccAddress: ARCHIVE, send: SEND, ...changes }, randomBytes(32), 'abcdabcdabcdabcd');
  dataDir = config.dataDir;
  mail = new MailboxStore(config.dataDir);
  const seed = await seedState();
  app = await buildApp({
    store: new StateStore({ ...seed, users: [], grants: [] }, null),
    listenPort: TEST_PORT,
    staticDir: dir,
    clock: () => new Date(ctx.clock.now).toISOString(),
    auth: { mode: 'discord', publicOrigin: 'https://app.example.invalid', publicHost: 'app.example.invalid', trustedProxies: new Set() },
    discord: { service: ctx.service, store: ctx.store, config: ctx.config, names: new NameRoster(path.join(dir, 'names.json')), publicOrigin: null, publicHost: null, trustedProxies: new Set() },
    mailbox: { store: mail, config, addresses: new CommitteeAddresses(config.mailboxes, config.domainAliases), transport: noTransport },
  });
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-mail-drafts-'));
  writeFileSync(path.join(dir, 'names.json'), JSON.stringify({ version: 1, names: { [CHAIR]: '合成 委員長', [MEMBER]: '合成 太郎', [OTHER]: '合成 花子' } }));
  ctx = setup();
});
afterEach(async () => {
  await app?.close();
  mail?.close();
  rmSync(dir, { recursive: true, force: true });
});

async function call(method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, options: { body?: unknown; cookie?: string } = {}) {
  const res = await app.inject({
    method,
    url,
    headers: {
      host: TEST_HOST,
      ...(method !== 'GET' ? { origin: ORIGIN, 'x-smm-csrf': '1' } : {}),
      ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(options.cookie ? { cookie: options.cookie } : {}),
    },
    ...(options.body !== undefined ? { payload: JSON.stringify(options.body) } : {}),
  });
  let json: unknown = null;
  try {
    json = res.json();
  } catch {
    // not JSON
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: res.statusCode, json: json as any };
}

const cookieOf = (setCookie: string | string[] | undefined) => String(Array.isArray(setCookie) ? setCookie[0] : setCookie).split(';')[0]!;

async function signIn(uid: string, studentId: string, roles: string[] = []) {
  const { initialLoginId } = await register(ctx, uid, studentId, roles);
  const res = await app.inject({ method: 'POST', url: '/api/auth/login', headers: { host: TEST_HOST, origin: ORIGIN, 'x-smm-csrf': '1', 'content-type': 'application/json' }, payload: JSON.stringify({ loginId: studentId, password: PASSWORD }) });
  expect(res.statusCode).toBe(200);
  return { cookie: cookieOf(res.headers['set-cookie']), id: initialLoginId };
}

const content = (changes: Partial<MailDraftContent> = {}): MailDraftContent => ({
  mailboxId: 'sponsorship',
  to: `取引先 ご担当者様 <${OUTSIDE}>`,
  cc: '',
  bcc: '',
  replyTo: '',
  subject: '協賛のお願い',
  body: '取引先 ご担当者様\n\n  合成の本文です。\n二行目。',
  replyDue: '',
  dueSentence: true,
  note: '',
  clientToken: randomBytes(16).toString('hex'),
  attachments: [],
  ...changes,
});

/** Signs in the chair (an administrator) and gives each person a send grant on sponsorship. */
async function people() {
  const chair = await signIn(CHAIR, '21000001');
  const member = await signIn(MEMBER, '21000002');
  const other = await signIn(OTHER, '21000003');
  for (const p of [chair, member, other]) await call('PUT', '/api/mail/admin/access', { cookie: chair.cookie, body: { userId: p.id, mailboxId: 'sponsorship', send: true } });
  return { chair, member, other };
}

describe('mail drafts', () => {
  beforeEach(() => build());

  it('keeps a draft for its author: create, list, read, save with the version, delete', async () => {
    const { chair: me } = await people();
    const first = await call('POST', '/api/mail/drafts', { cookie: me.cookie, body: { content: content({ attachments: [{ filename: '申込書.pdf', size: 2048 }] }) } });
    expect(first.status).toBe(201);
    expect(first.json).toMatchObject({ version: 1, content: { subject: '協賛のお願い', attachments: [{ filename: '申込書.pdf', size: 2048 }] } });
    expect(first.json.id).toMatch(/^md_[0-9a-f]{16}$/);
    const id = first.json.id as string;

    const list = await call('GET', '/api/mail/drafts', { cookie: me.cookie });
    expect(list.json).toEqual({
      max: MAIL_DRAFTS_MAX,
      drafts: [{ id, version: 1, mailboxId: 'sponsorship', mailboxName: '協賛', to: `取引先 ご担当者様 <${OUTSIDE}>`, subject: '協賛のお願い', snippet: '取引先 ご担当者様 合成の本文です。 二行目。', attachments: 1, updatedAt: first.json.updatedAt }],
    });

    ctx.clock.now += 60_000;
    const saved = await call('PUT', `/api/mail/drafts/${id}`, { cookie: me.cookie, body: { expectedVersion: 1, content: content({ subject: '協賛のお願い（再）', clientToken: first.json.content.clientToken }) } });
    expect(saved.status).toBe(200);
    expect(saved.json).toMatchObject({ id, version: 2, content: { subject: '協賛のお願い（再）', clientToken: first.json.content.clientToken } });
    expect(saved.json.updatedAt > first.json.updatedAt).toBe(true);
    expect((await call('GET', `/api/mail/drafts/${id}`, { cookie: me.cookie })).json).toEqual(saved.json);

    expect((await call('DELETE', `/api/mail/drafts/${id}`, { cookie: me.cookie })).json).toEqual({ deleted: true });
    expect((await call('GET', `/api/mail/drafts/${id}`, { cookie: me.cookie })).status).toBe(404);
    expect((await call('DELETE', `/api/mail/drafts/${id}`, { cookie: me.cookie })).status).toBe(404);
    expect((await call('GET', '/api/mail/drafts', { cookie: me.cookie })).json.drafts).toEqual([]);
  });

  it('refuses a save over a newer version (another tab) and says which version is stored', async () => {
    const { chair: me } = await people();
    const id = (await call('POST', '/api/mail/drafts', { cookie: me.cookie, body: { content: content() } })).json.id as string;
    expect((await call('PUT', `/api/mail/drafts/${id}`, { cookie: me.cookie, body: { expectedVersion: 1, content: content({ body: 'タブ A' }) } })).status).toBe(200);
    const stale = await call('PUT', `/api/mail/drafts/${id}`, { cookie: me.cookie, body: { expectedVersion: 1, content: content({ body: 'タブ B' }) } });
    expect(stale.status).toBe(409);
    expect(stale.json).toMatchObject({ error: 'conflict', details: { version: 2 } });
    expect((await call('GET', `/api/mail/drafts/${id}`, { cookie: me.cookie })).json.content.body).toBe('タブ A');
    // Saving over it on purpose: with the version it said.
    expect((await call('PUT', `/api/mail/drafts/${id}`, { cookie: me.cookie, body: { expectedVersion: 2, content: content({ body: 'タブ B' }) } })).json).toMatchObject({ version: 3, content: { body: 'タブ B' } });
  });

  it('shows a draft to its author only, as not found to anyone else (an administrator too)', async () => {
    const { chair, member: me, other } = await people();
    const id = (await call('POST', '/api/mail/drafts', { cookie: me.cookie, body: { content: content() } })).json.id as string;
    for (const who of [chair, other]) {
      expect((await call('GET', `/api/mail/drafts/${id}`, { cookie: who.cookie })).status).toBe(404);
      expect((await call('PUT', `/api/mail/drafts/${id}`, { cookie: who.cookie, body: { expectedVersion: 1, content: content() } })).status).toBe(404);
      expect((await call('DELETE', `/api/mail/drafts/${id}`, { cookie: who.cookie })).status).toBe(404);
      expect((await call('GET', '/api/mail/drafts', { cookie: who.cookie })).json.drafts).toEqual([]);
    }
    expect((await call('GET', `/api/mail/drafts/${id}`, { cookie: me.cookie })).status).toBe(200);
    // Not signed in.
    expect((await call('GET', '/api/mail/drafts')).status).toBe(401);
    expect((await call('GET', '/api/mail/drafts/md_zz')).status).toBe(401);
  });

  it('saves only from a mailbox the person writes from, and checks the fields', async () => {
    const { chair: me, member } = await people();
    expect((await call('POST', '/api/mail/drafts', { cookie: me.cookie, body: { content: content({ mailboxId: 'contact' }) } })).status).toBe(422);
    // No send grant at all: no draft either.
    await call('PUT', '/api/mail/admin/access', { cookie: me.cookie, body: { userId: member.id, mailboxId: 'sponsorship', send: false } });
    expect((await call('POST', '/api/mail/drafts', { cookie: member.cookie, body: { content: content() } })).status).toBe(422);
    const bad = (changes: Record<string, unknown>) => call('POST', '/api/mail/drafts', { cookie: me.cookie, body: { content: { ...content(), ...changes } } });
    expect((await bad({ subject: 'あ'.repeat(301) })).status).toBe(400);
    expect((await bad({ body: 'あ'.repeat(100_001) })).status).toBe(400);
    // The longest body a mail can have is kept (it is larger than the app's usual request limit).
    expect((await bad({ body: 'あ'.repeat(100_000) })).status).toBe(201);
    expect((await bad({ replyDue: '12/20' })).status).toBe(400);
    expect((await bad({ clientToken: 'short' })).status).toBe(400);
    expect((await bad({ attachments: Array.from({ length: 11 }, (_, i) => ({ filename: `f${i}.pdf`, size: 1 })) })).status).toBe(400);
    expect((await bad({ extra: true })).status).toBe(400);
    // Recipients are kept as typed: they are checked when the mail is checked before sending.
    expect((await bad({ to: '書きかけの宛先 <' })).status).toBe(201);
    // A draft whose From is no longer one this person writes from can still be read and deleted.
    const id = (await call('POST', '/api/mail/drafts', { cookie: me.cookie, body: { content: content() } })).json.id as string;
    await call('PUT', '/api/mail/admin/access', { cookie: me.cookie, body: { userId: me.id, mailboxId: 'sponsorship', send: false } });
    expect((await call('GET', `/api/mail/drafts/${id}`, { cookie: me.cookie })).status).toBe(200);
    expect((await call('PUT', `/api/mail/drafts/${id}`, { cookie: me.cookie, body: { expectedVersion: 1, content: content() } })).status).toBe(422);
    expect((await call('DELETE', `/api/mail/drafts/${id}`, { cookie: me.cookie })).status).toBe(200);
  });

  it(`keeps at most ${MAIL_DRAFTS_MAX} drafts a person`, async () => {
    const { chair: me } = await people();
    for (let i = 0; i < MAIL_DRAFTS_MAX; i++) {
      expect((await call('POST', '/api/mail/drafts', { cookie: me.cookie, body: { content: content({ subject: `下書き ${i}` }) } })).status).toBe(201);
    }
    const over = await call('POST', '/api/mail/drafts', { cookie: me.cookie, body: { content: content() } });
    expect(over.status).toBe(422);
    expect(over.json.message).toMatch(/100 件まで/);
  });

  it('follows the idle limit of the mail screens', async () => {
    const { chair: me } = await people();
    ctx.clock.now += 13 * 3_600_000;
    const locked = await call('POST', '/api/mail/drafts', { cookie: me.cookie, body: { content: content() } });
    expect(locked.status).toBe(401);
    expect(locked.json.error).toBe('reauth_required');
  });

  it('lives in its own file beside mail.sqlite3, leaving mail.sqlite3 without a new table', async () => {
    const { chair: me } = await people();
    await call('POST', '/api/mail/drafts', { cookie: me.cookie, body: { content: content() } });
    expect(existsSync(path.join(dataDir, MAIL_DRAFTS_FILE))).toBe(true);
    const db = new DatabaseSync(path.join(dataDir, 'mail.sqlite3'), { readOnly: true });
    try {
      const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((t) => t.name);
      expect(tables.some((t) => t.includes('draft'))).toBe(false);
    } finally {
      db.close();
    }
  });
});

describe('mail drafts without "send" in the configuration', () => {
  beforeEach(() => build({ send: undefined }));

  it('has no drafts route', async () => {
    const chair = await signIn(CHAIR, '21000001');
    expect((await call('GET', '/api/mail/drafts', { cookie: chair.cookie })).status).toBe(404);
    expect((await call('POST', '/api/mail/drafts', { cookie: chair.cookie, body: { content: content() } })).status).toBe(404);
    expect(existsSync(path.join(dataDir, MAIL_DRAFTS_FILE))).toBe(false);
  });
});
