import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { seedDemoLedger } from '../../src/server/books/demo.js';
import { validateFileboxIngestConfig } from '../../src/server/books/filebox/ingest-config.js';
import { demoInvoicePdf, demoReceiptPng } from '../../src/server/books/filebox/demo.js';
import { FILEBOX_INGEST_PATHS } from '../../src/server/books/filebox/ingest-routes.js';
import { BooksStore } from '../../src/server/books/store.js';
import { NameRoster } from '../../src/server/discord-auth/names.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp } from '../../src/server/http/app.js';
import { CommitteeAddresses } from '../../src/server/mailbox/addresses.js';
import { MailboxStore } from '../../src/server/mailbox/store.js';
import { signedHeaders } from '../../src/server/tasks/signing.js';
import { CHAIR, PASSWORD, register, setup } from '../discord-auth/helpers.js';
import { seedState, TEST_HOST, TEST_PORT } from '../helpers.js';
import { testMailboxConfig } from './helpers.js';

// The 証憑 intake (2026-12-04): signed internal calls with the keys of books-filebox-ingest.json, each recorded as
// 自動取り込み（<id>） or as the member it is bound to. Built in the Discord login mode like production, with the
// internal network at 172.18.0.4 and the reverse proxy at 10.0.0.5. Synthetic data only (the demo books and pictures).

// Each test builds the app (sometimes three times) and signs a member in: more than the default 5 seconds under load.
vi.setConfig({ testTimeout: 60_000 });

const PROXY = '10.0.0.5';
const INSIDE = '172.18.0.4';
const ORIGIN = `http://${TEST_HOST}`;
const KEYS: Record<string, Buffer> = { bot: Buffer.alloc(32, 0x11), chair: Buffer.alloc(32, 0x22), stranger: Buffer.alloc(32, 0x33) };

let dir: string;
let ctx: ReturnType<typeof setup>;
let app: FastifyInstance | null = null;
let mail: MailboxStore | null = null;
let dataDir: string;
let chairId: string;

type Key = { id: string; as: string | null; attach: boolean };
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the answers are read loosely here
type Json = any;

async function build(keys: Key[] | null, featureOn = true) {
  const config = testMailboxConfig(path.join(dir, 'mail'));
  dataDir = config.dataDir;
  mkdirSync(dataDir, { recursive: true });
  // The books before the app opens them: the demo's accounts, journals and five files, the part switched on.
  const books = new BooksStore(dataDir);
  seedDemoLedger(books, [], new Date(ctx.clock.now).toISOString());
  books.setSetting('features', { filebox: featureOn });
  books.close();
  if (keys) config.booksFileboxIngest = validateFileboxIngestConfig({ version: 1, keys: keys.map((k) => ({ id: k.id, keyFile: k.id, as: k.as, attach: k.attach })) }, (file) => KEYS[String(file)]!);
  mail = new MailboxStore(dataDir);
  const seed = await seedState();
  app = await buildApp({
    store: new StateStore({ ...seed, users: [], grants: [] }, null),
    listenPort: TEST_PORT,
    staticDir: dir,
    clock: () => new Date(ctx.clock.now).toISOString(),
    auth: { mode: 'discord', publicOrigin: 'https://app.example.invalid', publicHost: 'app.example.invalid', trustedProxies: new Set([PROXY]) },
    discord: { service: ctx.service, store: ctx.store, config: ctx.config, names: new NameRoster(path.join(dir, 'names.json')), publicOrigin: null, publicHost: null, trustedProxies: new Set([PROXY]) },
    mailbox: { store: mail, config, addresses: new CommitteeAddresses(config.mailboxes, config.domainAliases) },
  });
}

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-filebox-ingest-'));
  ctx = setup();
  // The chair registers first, so a key can be bound to the chair's user id.
  chairId = (await register(ctx, CHAIR, '21000001')).initialLoginId;
});
/** Closes what build() opened (a test may build twice). */
async function close() {
  await app?.close();
  mail?.close();
  app = null;
  mail = null;
}
afterEach(async () => {
  await close();
  rmSync(dir, { recursive: true, force: true });
});

const cookieOf = (setCookie: string | string[] | undefined) => String(Array.isArray(setCookie) ? setCookie[0] : setCookie).split(';')[0]!;
async function login(studentId: string) {
  const res = await app!.inject({ method: 'POST', url: '/api/auth/login', headers: { host: TEST_HOST, origin: ORIGIN, 'x-smm-csrf': '1', 'content-type': 'application/json' }, payload: JSON.stringify({ loginId: studentId, password: PASSWORD }) });
  expect(res.statusCode).toBe(200);
  return cookieOf(res.headers['set-cookie']);
}
async function call(method: 'GET' | 'PUT' | 'POST', url: string, cookie: string, body?: unknown) {
  const res = await app!.inject({ method, url, headers: { host: TEST_HOST, cookie, ...(method !== 'GET' ? { origin: ORIGIN, 'x-smm-csrf': '1' } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, ...(body !== undefined ? { payload: JSON.stringify(body) } : {}) });
  return { status: res.statusCode, json: res.json() as Json };
}
/** The chair gives accounting permissions to themself (the chair administers the permissions). */
async function grant(cookie: string, permissions: string[]) {
  for (const permission of permissions) {
    const access = (await call('GET', '/api/payments/admin/access', cookie)).json;
    expect((await call('PUT', '/api/payments/admin/access', cookie, { expectedRevision: access.revision, userId: chairId, permission, on: true })).status).toBe(200);
  }
}

interface Signed {
  key?: string;
  /** Another body than the one signed. */
  send?: string;
  remote?: string;
  now?: number;
  nonce?: string;
  extra?: Record<string, string>;
  cookie?: string;
}
async function intake(url: string, body: unknown, o: Signed = {}) {
  const id = o.key ?? 'bot';
  const payload = JSON.stringify(body);
  const headers = signedHeaders(KEYS[id] ?? Buffer.alloc(32, 0x99), { client: `filebox-ingest:${id}`, method: 'POST', path: url, body: payload, now: o.now ?? ctx.clock.now });
  const res = await app!.inject({
    method: 'POST',
    url,
    remoteAddress: o.remote ?? INSIDE,
    headers: { host: 'iyakusai-app:5178', 'content-type': 'application/json', ...headers, ...(o.extra ?? {}), ...(o.cookie ? { cookie: o.cookie } : {}) },
    payload: o.send ?? payload,
  });
  return { status: res.statusCode, json: res.json() as Json, headers };
}
const b64 = (b: Buffer) => b.toString('base64');
const photo = (seed: number, ref: string, extra: Record<string, unknown> = {}) => ({ ref, name: `IMG_${seed}.png`, data: b64(demoReceiptPng(seed)), ...extra });

describe('証憑の取り込み: who may call', () => {
  it('answers 404 through the reverse proxy and when there are no keys or the part is off', async () => {
    await build([{ id: 'bot', as: null, attach: false }]);
    expect((await intake(FILEBOX_INGEST_PATHS.items, photo(1, 'r:1'), { remote: PROXY })).status).toBe(404);
    expect((await intake(FILEBOX_INGEST_PATHS.items.replace('items', '%69tems'), photo(1, 'r:1'), { remote: PROXY })).status).toBe(404);
    await close();
    await build(null);
    expect((await intake(FILEBOX_INGEST_PATHS.items, photo(1, 'r:1'))).status).toBe(404);
    await close();
    await build([{ id: 'bot', as: null, attach: false }], false);
    expect((await intake(FILEBOX_INGEST_PATHS.items, photo(1, 'r:1'))).status).toBe(404);
  });

  it('answers 401 to anything not signed by one of the keys, once, now', async () => {
    await build([{ id: 'bot', as: null, attach: false }]);
    const body = photo(1, 'r:1');
    // No signature, an unknown key, a key of another id, a changed body, an old time, a nonce used twice, an actor.
    const plain = await app!.inject({ method: 'POST', url: FILEBOX_INGEST_PATHS.items, remoteAddress: INSIDE, headers: { host: 'iyakusai-app:5178', 'content-type': 'application/json' }, payload: JSON.stringify(body) });
    expect(plain.statusCode).toBe(401);
    expect((await intake(FILEBOX_INGEST_PATHS.items, body, { key: 'stranger' })).status).toBe(401);
    expect((await intake(FILEBOX_INGEST_PATHS.items, body, { send: JSON.stringify({ ...body, ref: 'r:2' }) })).status).toBe(401);
    expect((await intake(FILEBOX_INGEST_PATHS.items, body, { now: ctx.clock.now - 31_000 })).status).toBe(401);
    const first = await intake(FILEBOX_INGEST_PATHS.list, {});
    expect(first.status).toBe(200);
    const again = await app!.inject({ method: 'POST', url: FILEBOX_INGEST_PATHS.list, remoteAddress: INSIDE, headers: { host: 'iyakusai-app:5178', 'content-type': 'application/json', ...first.headers }, payload: '{}' });
    expect(again.statusCode).toBe(401);
    expect((await intake(FILEBOX_INGEST_PATHS.list, {}, { extra: { 'x-svc-actor': chairId } })).status).toBe(401);
    // A member's sign-in alone does not open the intake.
    const cookie = await login('21000001');
    const signedIn = await app!.inject({ method: 'POST', url: FILEBOX_INGEST_PATHS.list, remoteAddress: INSIDE, headers: { host: 'iyakusai-app:5178', 'content-type': 'application/json', cookie }, payload: '{}' });
    expect(signedIn.statusCode).toBe(401);
  });
});

describe('証憑の取り込み: a key of its own (自動取り込み, put in only)', () => {
  it('puts a file in once a place, recorded as 自動取り込み', async () => {
    await build([{ id: 'bot', as: null, attach: false }]);
    const stored = await intake(FILEBOX_INGEST_PATHS.items, photo(3, 'discord:1500:0', { thumb: b64(demoReceiptPng(4)), fields: { kind: 'receipt', docDate: '2026-08-03', amountYen: 3_300, partner: '合成ホームセンター', memo: '養生テープ' } }));
    expect(stored.status).toBe(200);
    expect(stored.json).toMatchObject({ ok: true, status: 'stored', item: { no: 6, state: 'open', amountYen: 3_300, uploadedByName: '自動取り込み（bot）', canAttach: false, canOpenFile: false } });
    expect(stored.json.item.thumbUrl).toMatch(/\/thumb$/);
    const again = await intake(FILEBOX_INGEST_PATHS.items, photo(5, 'discord:1500:0'));
    expect(again.json).toMatchObject({ status: 'duplicate', item: { id: stored.json.item.id } });
    expect((await intake(FILEBOX_INGEST_PATHS.items, { ...photo(6, 'drive:x'), name: 'a.pdf', data: b64(demoInvoicePdf(['X'])) })).json.status).toBe('stored');
    // What is not a picture or a PDF, a thumb that is a PDF, base64 that is not.
    expect((await intake(FILEBOX_INGEST_PATHS.items, { ref: 'r:t', name: 'a.txt', data: b64(Buffer.from('hello')) })).status).toBe(422);
    expect((await intake(FILEBOX_INGEST_PATHS.items, photo(7, 'r:p', { thumb: b64(demoInvoicePdf(['X'])) }))).status).toBe(422);
    expect((await intake(FILEBOX_INGEST_PATHS.items, { ref: 'r:b', name: 'a.png', data: '***' })).status).toBe(422);
    expect((await intake(FILEBOX_INGEST_PATHS.items, { ref: 'r:b', name: 'a.png' })).status).toBe(400);
    // The list (every file for a key without a member), and by place.
    const byRef = (await intake(FILEBOX_INGEST_PATHS.list, { ref: 'discord:1500:0' })).json;
    expect(byRef.items.map((i: { id: string }) => i.id)).toEqual([stored.json.item.id]);
    expect((await intake(FILEBOX_INGEST_PATHS.list, { state: 'all' })).json.counts.all).toBe(7);
    // The screen shows who put it in.
    const cookie = await login('21000001');
    await grant(cookie, ['accounting.view']);
    const detail = await call('GET', `/api/books/filebox/${stored.json.item.id}`, cookie);
    expect(detail.json.item.uploadedByName).toBe('自動取り込み（bot）');
    expect(detail.json.history[0].actorName).toBe('自動取り込み（bot）');
  });

  it('describes its own files only, and does not attach', async () => {
    await build([{ id: 'bot', as: null, attach: false }]);
    const mine = (await intake(FILEBOX_INGEST_PATHS.items, photo(8, 'r:8'))).json.item;
    const fields = { kind: 'receipt', docDate: '2026-09-01', amountYen: 1_000, partner: '合成商店', memo: '直した' };
    expect((await intake(FILEBOX_INGEST_PATHS.update, { id: mine.id, expectedVersion: mine.version, fields })).json.item).toMatchObject(fields);
    expect((await intake(FILEBOX_INGEST_PATHS.update, { id: mine.id, expectedVersion: mine.version, fields })).status).toBe(409);
    const demo = (await intake(FILEBOX_INGEST_PATHS.list, { state: 'open' })).json.items.find((i: { memo: string }) => i.memo === '養生テープ');
    expect((await intake(FILEBOX_INGEST_PATHS.update, { id: demo.id, expectedVersion: demo.version, fields })).status).toBe(403);
    expect((await intake(FILEBOX_INGEST_PATHS.candidates, { id: mine.id })).status).toBe(403);
    expect((await intake(FILEBOX_INGEST_PATHS.attach, { id: mine.id, expectedVersion: 2, target: { kind: 'journal', id: 'jn_0000000000000000' } })).status).toBe(403);
  });
});

describe('証憑の取り込み: a key bound to a member', () => {
  it('acts with the member’s own permissions, recorded as the member, and attaches with "attach"', async () => {
    await build([{ id: 'chair', as: chairId, attach: true }]);
    const cookie = await login('21000001');
    // Without 証憑を入れる, the member's key cannot put files in.
    expect((await intake(FILEBOX_INGEST_PATHS.items, photo(9, 'r:9'), { key: 'chair' })).status).toBe(403);
    await grant(cookie, ['accounting.filebox', 'accounting.confirm']);
    const stored = (await intake(FILEBOX_INGEST_PATHS.items, photo(9, 'r:9', { fields: { kind: 'receipt', docDate: '2025-08-03', amountYen: 3_300, partner: '', memo: '' } }), { key: 'chair' })).json.item;
    expect(stored.uploadedByName).not.toMatch(/自動取り込み/);
    const c = (await intake(FILEBOX_INGEST_PATHS.candidates, { id: stored.id }, { key: 'chair' })).json;
    expect(c).toMatchObject({ basis: 'amount', candidates: [{ memo: '養生テープ' }] });
    const done = await intake(FILEBOX_INGEST_PATHS.attach, { id: stored.id, expectedVersion: stored.version, target: { kind: 'journal', id: c.candidates[0].id } }, { key: 'chair' });
    expect(done.json.item).toMatchObject({ state: 'attached', attached: { id: c.candidates[0].id } });
    const journal = (await call('GET', `/api/books/journals/${c.candidates[0].id}`, cookie)).json;
    expect(journal.journal.receipts).toHaveLength(1);
    expect(journal.history[0].actorName).toBe(stored.uploadedByName);
  });

  it('refuses a key whose member is not a committee member, and "attach" without 会計の確定', async () => {
    await build([
      { id: 'chair', as: chairId, attach: true },
      { id: 'stranger', as: 'u-nobody', attach: true },
    ]);
    expect((await intake(FILEBOX_INGEST_PATHS.list, {}, { key: 'stranger' })).status).toBe(403);
    const cookie = await login('21000001');
    await grant(cookie, ['accounting.filebox']);
    const stored = (await intake(FILEBOX_INGEST_PATHS.items, photo(10, 'r:10'), { key: 'chair' })).json.item;
    expect((await intake(FILEBOX_INGEST_PATHS.candidates, { id: stored.id }, { key: 'chair' })).status).toBe(403);
  });
});

describe('証憑の取り込み: the keys file', () => {
  const ok = { id: 'bot', keyFile: 'bot', as: null, attach: false };
  const read = (file: unknown) => KEYS[String(file)]!;
  it('takes ids, members and "attach", and refuses what it does not know', () => {
    expect(validateFileboxIngestConfig({ version: 1, keys: [ok, { ...ok, id: 'chair', keyFile: 'chair', as: 'u-1', attach: true }] }, read).keys.map((k) => [k.id, k.as, k.attach])).toEqual([
      ['bot', null, false],
      ['chair', 'u-1', true],
    ]);
    expect(() => validateFileboxIngestConfig({ version: 1, keys: [ok, ok] }, read)).toThrow(/重なって/);
    expect(() => validateFileboxIngestConfig({ version: 1, keys: [ok, { ...ok, id: 'other' }] }, read)).toThrow(/同じ/);
    expect(() => validateFileboxIngestConfig({ version: 1, keys: [{ ...ok, attach: 'yes' }] }, read)).toThrow(/attach/);
    expect(() => validateFileboxIngestConfig({ version: 1, keys: [{ ...ok, id: 'Bot' }] }, read)).toThrow(/id/);
    expect(() => validateFileboxIngestConfig({ version: 1, keys: [{ ...ok, extra: 1 }] }, read)).toThrow(/知らない/);
    expect(() => validateFileboxIngestConfig({ version: 1, keys: [] }, read)).toThrow(/keys/);
    expect(() => validateFileboxIngestConfig({ version: 2, keys: [ok] }, read)).toThrow(/version/);
  });
});
