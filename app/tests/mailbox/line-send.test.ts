import { createHash, createHmac } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NameRoster } from '../../src/server/discord-auth/names.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp } from '../../src/server/http/app.js';
import { committeeLineState } from '../../src/server/line/committee.js';
import { bearerMatches, DISCORD_LINE_CLIENT, ThreadMap } from '../../src/server/line/discord.js';
import type { FeedRecord } from '../../src/server/line/feed.js';
import { applyHistoryRows, historyArchiveId, LineHistoryImporter, parseHistoryRow } from '../../src/server/line/history.js';
import { ensureConversation } from '../../src/server/line/ingest.js';
import { adminNameOf, lineNameBeside, shownTitle } from '../../src/server/line/names.js';
import { MEDIA_TTL_MS, sniffImage } from '../../src/server/line/media.js';
import { MessagingApiConnector, type Fetch } from '../../src/server/line/messaging-api.js';
import { validateLineConfig } from '../../src/server/line/oa-config.js';
import { messagesOf } from '../../src/server/line/queries.js';
import { LineStore } from '../../src/server/line/store.js';
import { CommitteeAddresses } from '../../src/server/mailbox/addresses.js';
import { MailboxStore } from '../../src/server/mailbox/store.js';
import { signedHeaders } from '../../src/server/tasks/signing.js';
import { CHAIR, MEMBER, OTHER, PASSWORD, register, ROLE_GENERAL_AFFAIRS, ROLE_PLANNING, setup } from '../discord-auth/helpers.js';
import { seedState, TEST_HOST, TEST_PORT } from '../helpers.js';
import { testMailboxConfig } from './helpers.js';

// Sending from the official LINE account, 2026-11-02: the account's own history file, images, broadcasts and
// replies from Discord threads through the Bot's internal routes. Synthetic IDs, names, keys and tokens only.

const PULL = 'pull-token-synthetic-0001';
const ACCESS = 'access-token-synthetic-0001';
const BOT_KEY = 'bot-key-synthetic-0123456789abcdef';
// A 32-byte key for the signed mode (hex; synthetic).
const SIGNED_KEY_HEX = '00112233445566778899aabbccddeeff0123456789abcdef0123456789abcdef';
const USER_A = `U${'a'.repeat(32)}`;
const USER_B = `U${'b'.repeat(32)}`;
const USER_C = `U${'c'.repeat(32)}`;
const GROUP = `C${'d'.repeat(32)}`;
const PROXY = '10.0.0.5';
const DOC = { version: 1, account: { id: 'oa', name: '合成 公式LINE' }, receiver: { url: 'http://receiver.example.invalid:8788' } };

/** The smallest bytes a JPEG check reads: SOI, a JFIF APP0, a baseline frame header of the given size, EOI. */
function jpeg(width: number, height: number, pad = 0): Buffer {
  const app0 = [0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00];
  const sof = [0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 255, width >> 8, width & 255, 0x03, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1];
  return Buffer.concat([Buffer.from([0xff, 0xd8, ...app0, ...sof]), Buffer.alloc(pad), Buffer.from([0xff, 0xd9])]);
}
function png(width: number, height: number): Buffer {
  const b = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]).copy(b);
  b.write('IHDR', 12, 'latin1');
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return b;
}

let seq = 0;
function record(now: number, ageSeconds: number, changes: Record<string, unknown> = {}): FeedRecord {
  const at = now - ageSeconds * 1000;
  seq += 1;
  const day = new Date(at + 9 * 3_600_000).toISOString().slice(0, 10).replaceAll('-', '');
  return {
    _key: `ev:${day}:${String(at).padStart(15, '0')}:${String(seq % 100).padStart(2, '0')}:${seq.toString(16).padStart(8, '0')}`,
    received_at: new Date(at).toISOString(),
    event_type: 'message',
    timestamp: at,
    source_type: 'user',
    user_id: USER_A,
    display_name: '合成 太郎さん',
    message_type: 'text',
    message_id: String(700000 + seq),
    text: `合成のメッセージ ${seq}`,
    ...changes,
  };
}

const historyRow = (key: number, changes: Record<string, unknown> = {}) => ({
  _key: `chatpro:${key.toString(16).padStart(24, '0')}`,
  ts_sec: '2026-07-08T10:58:33+09:00',
  direction: 'in',
  kind: 'text',
  content: '合成の旧履歴の本文',
  chat: '合成商店　合成 太郎',
  user_id: USER_A,
  staff: null,
  auto_reply: false,
  ...changes,
});

// ---- units

describe('line.json additions', () => {
  const cfg = (changes: Record<string, unknown>, discordKey: string | null = null) =>
    validateLineConfig({ ...DOC, send: {}, ...changes }, '/data/mail', { pullToken: PULL, accessToken: ACCESS, discordKey });

  it('reads history, discord and send.publicBaseUrl', () => {
    const c = cfg({ send: { publicBaseUrl: 'https://app.example.invalid/' }, history: { file: '/config/line-history.jsonl' }, discord: { enabled: true, keyFile: '/config/k', threadMapFile: '/config/threads.json' } }, BOT_KEY);
    expect(c.send?.publicBaseUrl).toBe('https://app.example.invalid');
    expect(c.history?.file).toBe(path.resolve('/config/line-history.jsonl'));
    expect(c.discord).toEqual({ auth: { mode: 'bearer', key: BOT_KEY }, threadMapFile: path.resolve('/config/threads.json') });
    expect(c.mediaDir).toBe(path.join('/data/mail', 'line-media'));
    expect(cfg({}).history).toBeNull();
    expect(cfg({}).discord).toBeNull();
    // Without enabled the routes do not exist (no key needed).
    expect(cfg({ discord: { threadMapFile: '/config/threads.json' } }).discord).toBeNull();
    // 2026-11-03: "signed" needs a 32-byte key; "bearer" (the default) takes the first version's key.
    expect(cfg({ send: {}, discord: { enabled: true, keyFile: '/config/k', threadMapFile: '/config/threads.json' } }, BOT_KEY).discord?.auth.mode).toBe('bearer');
    expect(cfg({ send: {}, discord: { enabled: true, keyFile: '/config/k', threadMapFile: '/config/threads.json', auth: 'signed' } }, SIGNED_KEY_HEX).discord?.auth).toMatchObject({ mode: 'signed' });
    expect(() => cfg({ send: {}, discord: { enabled: true, keyFile: '/config/k', threadMapFile: '/config/threads.json', auth: 'signed' } }, BOT_KEY)).toThrow(/32/);
    expect(() => cfg({ send: {}, discord: { enabled: true, keyFile: '/config/k', threadMapFile: '/config/threads.json', auth: 'token' } }, BOT_KEY)).toThrow(/auth/);
  });

  it('refuses an http or query public URL, discord without a key or without send, and unknown keys', () => {
    expect(() => cfg({ send: { publicBaseUrl: 'http://app.example.invalid' } })).toThrow(/publicBaseUrl/);
    expect(() => cfg({ send: { publicBaseUrl: 'https://app.example.invalid/?x=1' } })).toThrow(/publicBaseUrl/);
    expect(() => cfg({ discord: { enabled: true, keyFile: '/k', threadMapFile: '/t' } })).toThrow(/keyFile/);
    expect(() => validateLineConfig({ ...DOC, discord: { enabled: true, keyFile: '/k', threadMapFile: '/t' } }, '/d', { pullToken: PULL, accessToken: null, discordKey: BOT_KEY })).toThrow(/send/);
    expect(() => cfg({ history: { file: '/x', extra: 1 } })).toThrow(/不明な項目/);
    expect(() => cfg({ discord: { enabled: 'yes', threadMapFile: '/t' } })).toThrow(/enabled/);
  });
});

describe('image checks', () => {
  it('reads the type and size from the bytes, never from the name', () => {
    expect(sniffImage(jpeg(2048, 1536))).toEqual({ type: 'image/jpeg', width: 2048, height: 1536 });
    expect(sniffImage(png(800, 600))).toEqual({ type: 'image/png', width: 800, height: 600 });
    // Disguised: HTML, a GIF and an SVG, whatever they are called.
    expect(sniffImage(Buffer.from('<html><script>alert(1)</script></html>'))).toBeNull();
    expect(sniffImage(Buffer.from('GIF89a\x01\x00\x01\x00'))).toBeNull();
    expect(sniffImage(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBeNull();
    // A JPEG start with no frame header before the scan is not accepted either.
    expect(sniffImage(Buffer.from([0xff, 0xd8, 0xff, 0xda, 0x00, 0x02, 0xff, 0xd9]))).toBeNull();
  });

  it('compares the Bot key in constant time and only as a bearer', () => {
    expect(bearerMatches(`Bearer ${BOT_KEY}`, BOT_KEY)).toBe(true);
    expect(bearerMatches(`Bearer ${BOT_KEY}x`, BOT_KEY)).toBe(false);
    expect(bearerMatches(BOT_KEY, BOT_KEY)).toBe(false);
    expect(bearerMatches(undefined, BOT_KEY)).toBe(false);
  });
});

describe('the Messaging API adapter, images and multicast', () => {
  it('sends the text then the image in one push, and multicasts with its own retry key', async () => {
    const seen: { url: string; body: unknown; key: string | null }[] = [];
    const c = new MessagingApiConnector(ACCESS, 'https://api.example.invalid', async (url, init) => {
      seen.push({ url, body: JSON.parse(String(init.body)), key: new Headers(init.headers).get('x-line-retry-key') });
      return new Response('{}', { status: 200, headers: { 'x-line-request-id': 'req-1' } });
    });
    const image = { originalUrl: 'https://app.example.invalid/line-media/a.jpg', previewUrl: 'https://app.example.invalid/line-media/b.jpg' };
    await c.push({ retryKey: 'k1', accountId: 'oa', to: USER_A, targetType: 'user', text: '合成', image });
    expect(seen[0]!.body).toEqual({ to: USER_A, messages: [{ type: 'text', text: '合成' }, { type: 'image', originalContentUrl: image.originalUrl, previewImageUrl: image.previewUrl }] });
    expect(await c.multicast({ retryKey: 'k2', accountId: 'oa', to: [USER_A, USER_B], text: '一斉' })).toMatchObject({ kind: 'accepted' });
    expect(seen[1]).toEqual({ url: 'https://api.example.invalid/v2/bot/message/multicast', body: { to: [USER_A, USER_B], messages: [{ type: 'text', text: '一斉' }] }, key: 'k2' });
    expect(await c.multicast({ retryKey: 'k3', accountId: 'oa', to: Array.from({ length: 501 }, () => USER_A), text: 'x' })).toMatchObject({ kind: 'rejected' });
    expect(seen).toHaveLength(2);
  });

  it("asks for a user's profile: 200 reachable, 404 not, anything else unknown", async () => {
    const at = (status: number) => new MessagingApiConnector(ACCESS, 'https://api.example.invalid', async () => new Response('{}', { status }));
    expect(await at(200).profileReachable(USER_A)).toBe(true);
    expect(await at(404).profileReachable(USER_A)).toBe(false);
    expect(await at(500).profileReachable(USER_A)).toBeNull();
    expect(await at(200).profileReachable('C' + 'a'.repeat(32))).toBeNull();
    expect(await new MessagingApiConnector(ACCESS, 'https://api.example.invalid', () => Promise.reject(new Error('x'))).profileReachable(USER_A)).toBeNull();
  });
});

describe('the history file (contract A)', () => {
  const cfg = validateLineConfig({ ...DOC, history: { file: '/x.jsonl' } }, '/d', { pullToken: PULL, accessToken: null });

  it('parses only rows of the contract form', () => {
    expect(parseHistoryRow(historyRow(1))).toMatchObject({ key: `chatpro:${'1'.padStart(24, '0')}`, sentAt: '2026-07-08T01:58:33.000Z', direction: 'in', userId: USER_A });
    expect(parseHistoryRow(historyRow(1, { _key: 'other:1' }))).toBeNull();
    expect(parseHistoryRow(historyRow(1, { ts_sec: '2026-07-08 10:58:33' }))).toBeNull();
    expect(parseHistoryRow(historyRow(1, { user_id: 'someone' }))).toBeNull();
    expect(parseHistoryRow(historyRow(1, { direction: 'sideways' }))).toBeNull();
    expect(parseHistoryRow(historyRow(1, { direction: 'out', staff: '合成 花子' }))?.staff).toBe('合成 花子');
  });

  it('puts rows with a user ID in that conversation, the rest in a read-only archive, each key once', () => {
    const state = committeeLineState(null, cfg);
    expect(state.accounts.map((a) => [a.id, a.kind, a.outbound])).toEqual([
      ['oa', 'official_account', 'disabled'],
      [historyArchiveId('oa'), 'legacy_archive', 'disabled'],
    ]);
    const rows = [historyRow(1), historyRow(2, { direction: 'out', staff: '合成 花子', content: '合成の返事' }), historyRow(3, { user_id: null, chat: '合成 結び付かない人' }), historyRow(4, { kind: 'image', content: '[写真]' })];
    const first = applyHistoryRows(state, 'oa', rows, '2026-11-02T00:00:00.000Z');
    expect(first).toMatchObject({ imported: 4, duplicates: 0 });
    const again = applyHistoryRows(state, 'oa', [...rows, { broken: true }], '2026-11-02T00:01:00.000Z');
    expect(again).toMatchObject({ imported: 0, duplicates: 4, rejected: 1 });
    const userConv = state.conversations.find((c) => c.target.kind === 'messaging_api')!;
    expect(userConv).toMatchObject({ accountId: 'oa', title: '合成商店　合成 太郎', target: { type: 'user', id: USER_A } });
    // History never makes anyone sendable.
    expect(userConv.eligibility).toMatchObject({ relation: 'unknown', lastUserMessageAt: null });
    const archive = state.conversations.find((c) => c.target.kind === 'legacy_chat')!;
    expect(archive.accountId).toBe(historyArchiveId('oa'));
    expect(state.messages.find((m) => m.direction === 'outbound_legacy')).toMatchObject({ senderLabel: '合成 花子', history: { staff: '合成 花子', autoReply: false }, provenance: { source: 'oa_history' } });
    expect(state.messages.find((m) => m.externalMessageId.endsWith('4'))?.content).toEqual({ kind: 'unsupported', mediaType: 'image' });
  });

  it('shows the admin screen\'s name over LINE\'s own, the newest received history row winning', () => {
    const state = committeeLineState(null, cfg);
    applyHistoryRows(state, 'oa', [historyRow(1), historyRow(2, { direction: 'out', staff: '合成 花子', content: '合成の返事' })], '2026-11-02T00:00:00.000Z');
    const conv = state.conversations.find((c) => c.target.kind === 'messaging_api')!;
    // The receiver names the conversation with the person's own LINE name (as for a webhook message).
    ensureConversation(state, 'oa', conv.target, '合成 太郎さん', true);
    expect(conv.title).toBe('合成 太郎さん');
    expect([adminNameOf(state, conv), shownTitle(state, conv), lineNameBeside(state, conv)]).toEqual(['合成商店　合成 太郎', '合成商店　合成 太郎', '合成 太郎さん']);
    // Renamed in the admin screen: a newer received row carries the new name; an older row does not win.
    applyHistoryRows(state, 'oa', [historyRow(3, { ts_sec: '2026-08-01T10:00:00+09:00', chat: '合成商店（改名）　合成 太郎' }), historyRow(4, { ts_sec: '2026-07-01T10:00:00+09:00', chat: '合成 古い名前' })], '2026-11-03T00:00:00.000Z');
    expect(shownTitle(state, conv)).toBe('合成商店（改名）　合成 太郎');
    // No received history row: LINE's name, nothing beside it.
    const other = ensureConversation(state, 'oa', { kind: 'messaging_api', type: 'user', id: `U${'b'.repeat(32)}` }, '合成 次郎', true);
    expect([shownTitle(state, other), lineNameBeside(state, other)]).toEqual(['合成 次郎', null]);
    // The same name in both places: nothing beside it.
    const sameId = `U${'c'.repeat(32)}`;
    const same = ensureConversation(state, 'oa', { kind: 'messaging_api', type: 'user', id: sameId }, '合成 三郎', true);
    applyHistoryRows(state, 'oa', [historyRow(5, { user_id: sameId, chat: '合成 三郎' })], '2026-11-04T00:00:00.000Z');
    expect([shownTitle(state, same), lineNameBeside(state, same)]).toEqual(['合成 三郎', null]);
    // A read-only archive conversation keeps its own (admin screen) name.
    applyHistoryRows(state, 'oa', [historyRow(6, { user_id: null, chat: '合成 結び付かない人' })], '2026-11-04T00:00:00.000Z');
    const archive = state.conversations.find((c) => c.target.kind === 'legacy_chat')!;
    expect([adminNameOf(state, archive), shownTitle(state, archive)]).toEqual([null, '合成 結び付かない人']);
  });

  it('shows the rows of a merged history only to a viewer who may read the history account', () => {
    const state = committeeLineState(null, cfg);
    applyHistoryRows(state, 'oa', [historyRow(1, { user_id: null, chat: '合成 結び付かない人' })], '2026-11-02T00:00:00.000Z');
    const history = state.conversations.find((c) => c.target.kind === 'legacy_chat')!;
    const person = ensureConversation(state, 'oa', { kind: 'messaging_api', type: 'user', id: USER_B }, '合成 次郎さん', true);
    history.mergedInto = { conversationId: person.id, by: 'u', at: '2026-11-30T00:00:00.000Z' };
    // Outside the committee's rules: a grant per account.
    delete state.committee;
    state.grants = [{ userId: 'only-oa', accountId: 'oa', level: 'read', reply: false }, { userId: 'both', accountId: 'oa', level: 'read', reply: false }, { userId: 'both', accountId: historyArchiveId('oa'), level: 'read', reply: false }];
    const viewer = (id: string) => ({ id, displayName: id, roleLabel: '', email: '', canManageAccess: false });
    expect(messagesOf(state, person, viewer('only-oa'))).toHaveLength(0);
    expect(messagesOf(state, person, viewer('both'))).toHaveLength(1);
    // The name comes from the merged history.
    expect([shownTitle(state, person), lineNameBeside(state, person)]).toEqual(['合成 結び付かない人', '合成 次郎さん']);
  });

  it('hides a history row the webhook already shows (same text, within 2 minutes), not one further apart', () => {
    const state = committeeLineState(null, cfg);
    applyHistoryRows(state, 'oa', [historyRow(1, { ts_sec: '2026-10-30T10:00:00+09:00', content: '同じ本文' }), historyRow(2, { ts_sec: '2026-10-30T10:10:00+09:00', content: '同じ本文' })], '2026-11-02T00:00:00.000Z');
    const conv = state.conversations[0]!;
    state.messages.push({
      id: 'lm_feed000000000001',
      accountId: 'oa',
      conversationId: conv.id,
      externalMessageId: '1',
      direction: 'inbound',
      senderLabel: '合成 太郎さん',
      sentAt: '2026-10-30T01:01:30.000Z',
      importedAt: '2026-10-30T01:02:00.000Z',
      content: { kind: 'text', text: '同じ本文' },
      fingerprint: 'x',
      provenance: { source: 'event_feed', batchId: 'b', cursor: 'c' },
    });
    const shown = messagesOf(state, conv);
    expect(shown.map((m) => [m.provenance.source, m.sentAt])).toEqual([
      ['event_feed', '2026-10-30T01:01:30.000Z'],
      ['oa_history', '2026-10-30T01:10:00.000Z'],
    ]);
  });

  it('reads the file again only when it changed', () => {
    const d = mkdtempSync(path.join(tmpdir(), 'iyakusai-line-history-'));
    try {
      const file = path.join(d, 'h.jsonl');
      writeFileSync(file, `${JSON.stringify(historyRow(1))}\n`);
      const store = new LineStore(committeeLineState(null, cfg), null);
      const importer = new LineHistoryImporter({ store, accountId: 'oa', file, pollSeconds: 30 });
      importer.poll();
      expect(store.current.messages).toHaveLength(1);
      const spy = vi.spyOn(store, 'transact');
      importer.poll();
      expect(spy).not.toHaveBeenCalled();
      writeFileSync(file, `${JSON.stringify(historyRow(1))}\n${JSON.stringify(historyRow(2))}\n`);
      utimesSync(file, new Date(), new Date(Date.now() + 5000));
      importer.poll();
      expect(store.current.messages).toHaveLength(2);
      expect(importer.status.lastReport).toMatchObject({ imported: 1, duplicates: 1 });
      rmSync(file);
      importer.poll();
      expect(importer.status.lastError).toMatch(/見つかりません/);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it('reads the thread map (contract B) and re-reads it when it changes', () => {
    const d = mkdtempSync(path.join(tmpdir(), 'iyakusai-line-threads-'));
    try {
      const file = path.join(d, 'threads.json');
      const map = new ThreadMap(file);
      expect(map.lookup('123')).toBeNull();
      writeFileSync(file, JSON.stringify({ version: 1, generatedAt: '2026-11-02T22:00:00+09:00', threads: { '123': { sourceType: 'user', sourceId: USER_A, orgId: 'oa_x', orgName: '合成商店' }, '124': { sourceType: 'user', sourceId: 'bad' } } }));
      expect(map.lookup('123')).toEqual({ target: { kind: 'messaging_api', type: 'user', id: USER_A }, orgName: '合成商店' });
      expect(map.lookup('124')).toBeNull();
      writeFileSync(file, '{broken');
      utimesSync(file, new Date(), new Date(Date.now() + 5000));
      expect(map.lookup('123')).toBeNull();
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });
});

// ---- the routes, in the committee mailbox

const ORIGIN = `http://${TEST_HOST}`;
let dir: string;
let ctx: ReturnType<typeof setup>;
let mail: MailboxStore;
let app: FastifyInstance;
let records: FeedRecord[];
let pushes: { to: string; messages: { type: string; text?: string; originalContentUrl?: string; previewImageUrl?: string }[]; retryKey: string | null }[];
let multicasts: { to: string[]; messages: { type: string; text?: string; originalContentUrl?: string }[]; retryKey: string | null }[];
/** LINE's answer to a push, per recipient (default 200). */
let pushStatus: Record<string, number>;
let lineUsed: number;
/** LINE's answer to a profile request, per user (default 200), and who was asked. */
let profiles: Record<string, number>;
let profileAsked: string[];

const network: Fetch = async (input, init) => {
  const url = new URL(input);
  if (url.host === 'receiver.example.invalid:8788') {
    const after = url.searchParams.get('after') ?? '';
    const rows = records.filter((r) => String(r._key) > after).sort((a, b) => String(a._key).localeCompare(String(b._key)));
    return new Response(rows.map((r) => JSON.stringify(r)).join('\n'), { status: 200 });
  }
  if (new Headers(init.headers).get('authorization') !== `Bearer ${ACCESS}`) return new Response('{}', { status: 401 });
  if (url.pathname === '/v2/bot/message/push') {
    const body = JSON.parse(String(init.body)) as { to: string; messages: never[] };
    pushes.push({ to: body.to, messages: body.messages, retryKey: new Headers(init.headers).get('x-line-retry-key') });
    const status = pushStatus[body.to] ?? 200;
    if (status !== 200) return Response.json({ message: 'synthetic refusal' }, { status });
    return new Response('{}', { status: 200, headers: { 'x-line-request-id': `req-${pushes.length}` } });
  }
  if (url.pathname === '/v2/bot/message/multicast') {
    const body = JSON.parse(String(init.body)) as { to: string[]; messages: never[] };
    multicasts.push({ to: body.to, messages: body.messages, retryKey: new Headers(init.headers).get('x-line-retry-key') });
    return new Response('{}', { status: 200, headers: { 'x-line-request-id': `mreq-${multicasts.length}` } });
  }
  if (url.pathname.startsWith('/v2/bot/profile/')) {
    const id = url.pathname.slice('/v2/bot/profile/'.length);
    profileAsked.push(id);
    return new Response('{}', { status: profiles[id] ?? 200 });
  }
  if (url.pathname === '/v2/bot/message/quota') return Response.json({ type: 'limited', value: 200 });
  if (url.pathname === '/v2/bot/message/quota/consumption') return Response.json({ totalUsage: lineUsed });
  return new Response('{}', { status: 404 });
};

interface BuildOptions {
  send?: Record<string, unknown>;
  history?: boolean;
  discord?: boolean;
  discordAuth?: 'bearer' | 'signed';
  publicOrigin?: string;
}

async function build(o: BuildOptions = {}) {
  const config = testMailboxConfig(path.join(dir, 'mail'));
  mkdirSync(config.dataDir, { recursive: true });
  config.line = validateLineConfig(
    {
      ...DOC,
      send: { apiBase: 'https://api.example.invalid', ...o.send },
      ...(o.history ? { history: { file: path.join(dir, 'history.jsonl') } } : {}),
      ...(o.discord ? { discord: { enabled: true, keyFile: path.join(dir, 'bot.key'), threadMapFile: path.join(dir, 'threads.json'), ...(o.discordAuth ? { auth: o.discordAuth } : {}) } } : {}),
    },
    config.dataDir,
    { pullToken: PULL, accessToken: ACCESS, discordKey: o.discord ? (o.discordAuth === 'signed' ? SIGNED_KEY_HEX : BOT_KEY) : null },
  );
  mail = new MailboxStore(config.dataDir);
  const seed = await seedState();
  const publicOrigin = o.publicOrigin ?? 'https://app.example.invalid';
  app = await buildApp({
    store: new StateStore({ ...seed, users: [], grants: [] }, null),
    listenPort: TEST_PORT,
    staticDir: dir,
    clock: () => new Date(ctx.clock.now).toISOString(),
    auth: { mode: 'discord', publicOrigin, publicHost: new URL(publicOrigin).host, trustedProxies: new Set([PROXY]) },
    discord: { service: ctx.service, store: ctx.store, config: ctx.config, names: new NameRoster(path.join(dir, 'names.json')), publicOrigin: null, publicHost: null, trustedProxies: new Set([PROXY]) },
    mailbox: { store: mail, config, addresses: new CommitteeAddresses(config.mailboxes, config.domainAliases), lineFetch: network },
  });
  return config;
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-line-send-'));
  writeFileSync(path.join(dir, 'names.json'), JSON.stringify({ version: 1, names: { [CHAIR]: '合成 委員長', [MEMBER]: '合成 太郎', [OTHER]: '合成 花子' } }));
  ctx = setup();
  pushes = [];
  multicasts = [];
  pushStatus = {};
  lineUsed = 0;
  records = [];
  profiles = {};
  profileAsked = [];
});
afterEach(async () => {
  await app?.close();
  mail?.close();
  rmSync(dir, { recursive: true, force: true });
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

async function call(method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, options: { body?: unknown; cookie?: string } = {}) {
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
  let json: Json = null;
  try {
    json = res.json();
  } catch {
    // not JSON
  }
  return { status: res.statusCode, json, headers: res.headers, raw: res.rawPayload };
}

/** The Bot's call over the internal network (or, with `remote`, through the proxy). */
interface SignedCall {
  nonce?: string;
  now?: number;
  path?: string;
  key?: string;
}

/** svc-auth/v1 headers of the signed mode (2026-11-03), over the path and the bytes of the body like the Bot host's other calls. */
function signedCall(url: string, payload: string, o: SignedCall): Record<string, string> {
  const key = Buffer.from(o.key ?? SIGNED_KEY_HEX, 'hex');
  const input = { client: DISCORD_LINE_CLIENT, method: 'POST', path: o.path ?? url, body: payload, actor: '', now: o.now ?? ctx.clock.now };
  const headers = signedHeaders(key, input);
  if (o.nonce) {
    // A chosen nonce (to replay it): sign again with that nonce.
    const canonical = ['svc-auth/v1', input.client, 'POST', input.path, headers['x-svc-timestamp'], o.nonce, '', createHash('sha256').update(payload, 'utf8').digest('hex')].join('\n');
    headers['x-svc-nonce'] = o.nonce;
    headers['x-svc-signature'] = createHmac('sha256', key).update(canonical, 'utf8').digest('hex');
  }
  return headers;
}

async function bot(url: string, body: unknown, options: { key?: string | null; remote?: string; signed?: SignedCall } = {}) {
  const key = options.key === undefined ? BOT_KEY : options.key;
  const payload = JSON.stringify(body);
  const res = await app.inject({
    method: 'POST',
    url,
    remoteAddress: options.remote ?? '172.18.0.4',
    headers: { host: 'iyakusai-app:8080', 'content-type': 'application/json', ...(key && !options.signed ? { authorization: `Bearer ${key}` } : {}), ...(options.signed ? signedCall(url, payload, options.signed) : {}) },
    payload,
  });
  return { status: res.statusCode, json: res.json() as Json };
}

async function upload(cookie: string, files: { original?: Buffer; preview?: Buffer }, accountId = 'oa') {
  const boundary = '----synthetic-boundary-0001';
  const parts: Buffer[] = [Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="accountId"\r\n\r\n${accountId}\r\n`)];
  for (const [name, buf] of Object.entries(files)) {
    // Declared as JPEG whatever the bytes are: the server looks at the bytes.
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"; filename="${name}.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`), buf!, Buffer.from('\r\n'));
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  const res = await app.inject({
    method: 'POST',
    url: '/api/line/media',
    headers: { host: TEST_HOST, origin: ORIGIN, 'x-smm-csrf': '1', cookie, 'content-type': `multipart/form-data; boundary=${boundary}` },
    payload: Buffer.concat(parts),
  });
  return { status: res.statusCode, json: res.json() as Json };
}

const cookieOf = (setCookie: string | string[] | undefined) => String(Array.isArray(setCookie) ? setCookie[0] : setCookie).split(';')[0]!;

async function signIn(uid: string, studentId: string, roles: string[] = []) {
  const { initialLoginId } = await register(ctx, uid, studentId, roles);
  const res = await app.inject({ method: 'POST', url: '/api/auth/login', headers: { host: TEST_HOST, origin: ORIGIN, 'x-smm-csrf': '1', 'content-type': 'application/json' }, payload: JSON.stringify({ loginId: studentId, password: PASSWORD }) });
  expect(res.statusCode).toBe(200);
  return { cookie: cookieOf(res.headers['set-cookie']), id: initialLoginId };
}

async function lineItems(cookie: string, count: number, accountId?: string) {
  return vi.waitFor(
    async () => {
      const items = (await call('GET', `/api/inbox?source=line${accountId ? `&lineAccountId=${accountId}` : ''}`, { cookie })).json.items as { conversationId: string; title: string; targetType: string }[];
      expect(items).toHaveLength(count);
      return items;
    },
    { timeout: 4000, interval: 100 },
  );
}

const grantSend = (chair: { cookie: string }, userId: string) => call('PUT', '/api/line/admin/access', { cookie: chair.cookie, body: { userId, mailboxId: 'oa', send: true } });

async function reply(cookie: string, conversationId: string, text: string, imageId: string | null = null) {
  const draft = await call('PUT', `/api/line/conversations/${conversationId}/reply/draft`, { cookie, body: { body: text, expectedVersion: null, imageId } });
  if (draft.status !== 200) return { draft, preview: null, sent: null };
  const preview = await call('POST', `/api/line/conversations/${conversationId}/reply/preview`, { cookie, body: { draftId: draft.json.id, draftVersion: draft.json.version } });
  if (preview.status !== 200) return { draft, preview, sent: null };
  const sent = await call('POST', `/api/line/conversations/${conversationId}/reply/send`, {
    cookie,
    body: { consentId: preview.json.consentId, operationId: crypto.randomUUID(), draftId: draft.json.id, draftVersion: draft.json.version, body: preview.json.body },
  });
  return { draft, preview, sent };
}

describe('history in the committee inbox', () => {
  it('shows history rows marked as such, with the sending member, in the person\'s conversation and a read-only archive', async () => {
    const now = ctx.clock.now;
    writeFileSync(
      path.join(dir, 'history.jsonl'),
      [historyRow(1, { content: '旧履歴の問い合わせ' }), historyRow(2, { direction: 'out', staff: '合成 花子', content: '旧履歴の返事', ts_sec: '2026-07-08T11:05:00+09:00' }), historyRow(3, { user_id: null, chat: '合成 結び付かない人' })].map((r) => JSON.stringify(r)).join('\n'),
    );
    records = [record(now, 600, { event_type: 'follow', message_type: undefined, message_id: undefined })];
    await build({ history: true });
    const chair = await signIn(CHAIR, '21000001');
    await grantSend(chair, chair.id);
    const items = await lineItems(chair.cookie, 2);
    const accounts = (await call('GET', '/api/line/accounts', { cookie: chair.cookie })).json as { id: string; kind: string; canReply: boolean; sending: string }[];
    expect(accounts.map((a) => [a.id, a.kind, a.sending])).toEqual([
      ['oa', 'official_account', 'live'],
      [historyArchiveId('oa'), 'legacy_archive', 'none'],
    ]);
    const person = items.find((i) => i.targetType === 'user')!;
    // The follow event comes through the receiver a moment after the history file was read.
    const detail = await vi.waitFor(
      async () => {
        const d = (await call('GET', `/api/line/conversations/${person.conversationId}`, { cookie: chair.cookie })).json;
        expect(d.reply.available).toBe(true);
        return d;
      },
      { timeout: 4000, interval: 100 },
    );
    expect(detail.messages).toEqual([
      expect.objectContaining({ provenance: 'oa_history', direction: 'inbound', content: { kind: 'text', text: '旧履歴の問い合わせ' } }),
      expect.objectContaining({ provenance: 'oa_history', direction: 'outbound_legacy', history: { staff: '合成 花子', autoReply: false } }),
    ]);
    // The conversation itself can still be replied to (the person followed the account).
    expect(detail.reply).toMatchObject({ available: true });
    const archive = items.find((i) => i.targetType === 'legacy_chat')!;
    expect((await call('GET', `/api/line/conversations/${archive.conversationId}`, { cookie: chair.cookie })).json.reply).toMatchObject({ available: false });
    expect((await call('PUT', `/api/line/conversations/${archive.conversationId}/reply/draft`, { cookie: chair.cookie, body: { body: 'x', expectedVersion: null } })).status).toBe(403);
  });

  it('names the person as the admin screen does, with LINE\'s own name beside it, in the list, the detail and the reply check', async () => {
    const now = ctx.clock.now;
    writeFileSync(path.join(dir, 'history.jsonl'), `${JSON.stringify(historyRow(1, { content: '旧履歴の問い合わせ' }))}\n`);
    // A message through the receiver carries the person's own LINE name ('合成 太郎さん').
    records = [record(now, 600)];
    await build({ history: true });
    const chair = await signIn(CHAIR, '21000001');
    await grantSend(chair, chair.id);
    const [person] = await lineItems(chair.cookie, 1);
    const detail = await vi.waitFor(
      async () => {
        const d = (await call('GET', `/api/line/conversations/${person!.conversationId}`, { cookie: chair.cookie })).json;
        expect(d.messages).toHaveLength(2);
        return d;
      },
      { timeout: 4000, interval: 100 },
    );
    expect([detail.title, detail.lineName]).toEqual(['合成商店　合成 太郎', '合成 太郎さん']);
    // Either name finds the conversation; the list shows the admin screen's.
    for (const q of ['合成商店', '太郎さん']) {
      const found = (await call('GET', `/api/inbox?source=line&q=${encodeURIComponent(q)}`, { cookie: chair.cookie })).json.items as { conversationId: string; title: string }[];
      expect(found.map((i) => [i.conversationId, i.title])).toEqual([[person!.conversationId, '合成商店　合成 太郎']]);
    }
    // The reply check names the same person.
    const draft = await call('PUT', `/api/line/conversations/${person!.conversationId}/reply/draft`, { cookie: chair.cookie, body: { body: '合成の返信', expectedVersion: null } });
    const preview = await call('POST', `/api/line/conversations/${person!.conversationId}/reply/preview`, { cookie: chair.cookie, body: { draftId: draft.json.id, draftVersion: draft.json.version } });
    expect(preview.status).toBe(200);
    expect(preview.json.target).toMatchObject({ title: '合成商店　合成 太郎', lineName: '合成 太郎さん' });
  });

  it('lets a member with a send grant name the conversation, within limits, back to the automatic name when emptied', async () => {
    const now = ctx.clock.now;
    writeFileSync(path.join(dir, 'history.jsonl'), `${JSON.stringify(historyRow(1, { content: '旧履歴の問い合わせ' }))}\n`);
    records = [record(now, 600)];
    await build({ history: true });
    const chair = await signIn(CHAIR, '21000001');
    const member = await signIn(MEMBER, '21000002', [ROLE_PLANNING]);
    await grantSend(chair, chair.id);
    const [person] = await lineItems(chair.cookie, 1);
    const id = person!.conversationId;
    const rename = (cookie: string, name: string) => call('PUT', `/api/line/conversations/${id}/name`, { cookie, body: { name } });
    const detail = async () => (await call('GET', `/api/line/conversations/${id}`, { cookie: chair.cookie })).json;
    await vi.waitFor(async () => expect((await detail()).lineName).toBe('合成 太郎さん'), { timeout: 4000, interval: 100 });
    // A reader without an edit or a send grant sees the names but cannot change them.
    expect((await call('GET', `/api/line/conversations/${id}`, { cookie: member.cookie })).json.naming).toEqual({ custom: null, automatic: '合成商店　合成 太郎', canRename: false });
    expect((await rename(member.cookie, '合成 勝手な名前')).status).toBe(403);
    expect((await rename(chair.cookie, '合成'.repeat(31))).status).toBe(422);
    expect((await rename(chair.cookie, '合成\n改行')).status).toBe(422);
    expect((await rename(chair.cookie, '  合成商店（模擬店）　合成 太郎  ')).status).toBe(200);
    const named = await detail();
    expect([named.title, named.lineName, named.naming]).toEqual(['合成商店（模擬店）　合成 太郎', '合成 太郎さん', { custom: '合成商店（模擬店）　合成 太郎', automatic: '合成商店　合成 太郎', canRename: true }]);
    expect(named.history.at(-1)).toMatchObject({ action: 'renamed', from: '合成商店　合成 太郎', to: '合成商店（模擬店）　合成 太郎' });
    const listed = (await call('GET', '/api/inbox?source=line', { cookie: chair.cookie })).json.items as { title: string }[];
    expect(listed.map((i) => i.title)).toEqual(['合成商店（模擬店）　合成 太郎']);
    // Emptied: the automatic name again, recorded once.
    expect((await rename(chair.cookie, '')).status).toBe(200);
    const back = await detail();
    expect([back.title, back.naming.custom]).toEqual(['合成商店　合成 太郎', null]);
    expect(back.history.filter((h: { action: string }) => h.action === 'renamed')).toHaveLength(2);
  });

  it('shows a read-only history conversation inside a 1:1 conversation and back, without making anyone sendable', async () => {
    const now = ctx.clock.now;
    const chat = '合成サークル　合成 次郎';
    writeFileSync(
      path.join(dir, 'history.jsonl'),
      [
        historyRow(1, { user_id: null, chat, content: '合成の古い問い合わせ', ts_sec: '2025-08-03T20:49:51+09:00' }),
        historyRow(2, { user_id: null, chat, direction: 'out', staff: '合成 花子', content: '合成の古い返事', ts_sec: '2025-08-04T08:07:25+09:00' }),
      ].map((r) => JSON.stringify(r)).join('\n'),
    );
    // The person writes later through the receiver, under their own LINE name.
    records = [record(now, 600, { user_id: USER_B, display_name: '合成 次郎さん', text: '合成の新しいメッセージ' })];
    await build({ history: true });
    const chair = await signIn(CHAIR, '21000001');
    const member = await signIn(MEMBER, '21000002', [ROLE_PLANNING]);
    await grantSend(chair, chair.id);
    const items = await lineItems(chair.cookie, 2);
    const history = items.find((i) => i.targetType === 'legacy_chat')!;
    const person = items.find((i) => i.targetType === 'user')!;
    const get = async (cid: string, cookie = chair.cookie) => (await call('GET', `/api/line/conversations/${cid}`, { cookie })).json;
    const before = await vi.waitFor(
      async () => {
        const d = await get(person.conversationId);
        expect(d.messages).toHaveLength(1);
        return d;
      },
      { timeout: 4000, interval: 100 },
    );
    expect([before.title, before.lineName]).toEqual(['合成 次郎さん', null]);
    expect((await get(history.conversationId)).merge).toEqual({ into: null, from: [], canMerge: true });
    expect((await get(history.conversationId, member.cookie)).merge.canMerge).toBe(false);

    const targets = (await call('GET', `/api/line/conversations/${history.conversationId}/merge-targets`, { cookie: chair.cookie })).json.targets;
    expect(targets).toEqual([expect.objectContaining({ conversationId: person.conversationId, title: '合成 次郎さん', maskedId: `…${USER_B.slice(-4)}` })]);
    const merge = (cookie: string, from: string, to: string) => call('PUT', `/api/line/conversations/${from}/merge`, { cookie, body: { targetId: to } });
    expect((await merge(member.cookie, history.conversationId, person.conversationId)).status).toBe(403);
    // Only history into a 1:1 conversation.
    expect((await merge(chair.cookie, person.conversationId, history.conversationId)).status).toBe(422);
    expect((await merge(chair.cookie, history.conversationId, history.conversationId)).status).toBe(422);
    expect((await merge(chair.cookie, history.conversationId, person.conversationId)).status).toBe(200);
    // Again: nothing changes.
    expect((await merge(chair.cookie, history.conversationId, person.conversationId)).status).toBe(200);

    // The history leaves the lists and the counts, and its rows show in the person's conversation under the admin screen's name.
    const after = (await call('GET', '/api/inbox?source=line', { cookie: chair.cookie })).json.items as { conversationId: string; title: string }[];
    expect(after.map((i) => [i.conversationId, i.title])).toEqual([[person.conversationId, chat]]);
    const accounts = (await call('GET', '/api/line/accounts', { cookie: chair.cookie })).json as { kind: string; conversationCount: number }[];
    expect(accounts.find((a) => a.kind === 'legacy_archive')?.conversationCount).toBe(0);
    const merged = await get(person.conversationId);
    expect([merged.title, merged.lineName]).toEqual([chat, '合成 次郎さん']);
    expect(merged.messages.map((m: { provenance: string; content: { text?: string } }) => [m.provenance, m.content.text])).toEqual([
      ['oa_history', '合成の古い問い合わせ'],
      ['oa_history', '合成の古い返事'],
      ['event_feed', '合成の新しいメッセージ'],
    ]);
    expect(merged.merge.from).toEqual([{ conversationId: history.conversationId, accountId: historyArchiveId('oa'), title: chat, messageCount: 2 }]);
    // Sendability is the receiver's alone: the same as before the merge.
    expect(merged.reply).toEqual(before.reply);
    expect(merged.history.at(-1)).toMatchObject({ action: 'history_merged', from: chat, to: '合成 次郎さん' });
    // The history itself, opened from a link, says where it is shown and still cannot be replied to.
    const opened = await get(history.conversationId);
    expect(opened.merge.into).toEqual({ conversationId: person.conversationId, accountId: 'oa', title: chat });
    expect(opened.reply).toMatchObject({ available: false });
    expect((await call('PUT', `/api/line/conversations/${history.conversationId}/reply/draft`, { cookie: chair.cookie, body: { body: 'x', expectedVersion: null } })).status).toBe(403);

    // Undone: the history is listed on its own again and the person goes back to their LINE name.
    expect((await call('DELETE', `/api/line/conversations/${history.conversationId}/merge`, { cookie: member.cookie })).status).toBe(403);
    expect((await call('DELETE', `/api/line/conversations/${history.conversationId}/merge`, { cookie: chair.cookie })).status).toBe(200);
    await lineItems(chair.cookie, 2);
    const undone = await get(person.conversationId);
    expect([undone.title, undone.messages.length, undone.merge.from]).toEqual(['合成 次郎さん', 1, []]);
    expect(undone.history.at(-1)).toMatchObject({ action: 'history_unmerged' });
  });
});


describe('images', () => {
  async function ready(o: BuildOptions = {}) {
    const now = ctx.clock.now;
    records = [record(now, 600)];
    const config = await build(o);
    const chair = await signIn(CHAIR, '21000001');
    const member = await signIn(MEMBER, '21000002', [ROLE_PLANNING]);
    await grantSend(chair, chair.id);
    const [item] = await lineItems(chair.cookie, 1);
    return { chair, member, conversationId: item!.conversationId, config };
  }

  it('takes JPEG/PNG checked by their bytes from senders only, and serves them without sign-in for 7 days', async () => {
    const { chair, member, conversationId, config } = await ready({ send: { publicBaseUrl: 'https://media.example.invalid' } });
    // Not a sender: refused before anything is kept.
    expect((await upload(member.cookie, { original: jpeg(1600, 1200), preview: jpeg(800, 600) })).status).toBe(403);
    // Disguised: called .jpg and declared image/jpeg, but HTML inside.
    const fake = await upload(chair.cookie, { original: Buffer.from('<html><body>not an image</body></html>'), preview: jpeg(800, 600) });
    expect(fake.status).toBe(422);
    expect(fake.json.message).toMatch(/JPEG か PNG/);
    expect((await upload(chair.cookie, { original: jpeg(1600, 1200), preview: jpeg(1600, 1200) })).json.message).toMatch(/1024 px/);
    expect((await upload(chair.cookie, { original: jpeg(1600, 1200), preview: jpeg(800, 600, 1024 * 1024) })).json.message).toMatch(/1 MB/);
    expect(existsSync(config.line!.mediaDir) ? readdirSync(config.line!.mediaDir) : []).toEqual([]);

    const up = await upload(chair.cookie, { original: jpeg(1600, 1200), preview: png(800, 600) });
    expect(up.status).toBe(201);
    expect(up.json.previewUrl).toMatch(/^\/line-media\/[0-9a-f]{64}\.png$/);

    // Public, typed by the checked bytes, no sign-in, cacheable.
    const got = await app.inject({ method: 'GET', url: up.json.previewUrl, headers: { host: TEST_HOST } });
    expect(got.statusCode).toBe(200);
    expect(got.headers['content-type']).toBe('image/png');
    expect(got.headers['x-content-type-options']).toBe('nosniff');
    expect(got.headers['cache-control']).toMatch(/^public, max-age=86400/);
    expect(got.rawPayload.equals(png(800, 600))).toBe(true);
    expect((await app.inject({ method: 'GET', url: `/line-media/${'0'.repeat(64)}.jpg`, headers: { host: TEST_HOST } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/line-media/..%2Fline-state.json', headers: { host: TEST_HOST } })).statusCode).toBe(404);

    // A reply with the image: one push, the text then the image, at the configured public URL.
    const sent = await reply(chair.cookie, conversationId, '合成の返信と画像', up.json.id);
    expect(sent.preview?.json.image).toEqual({ previewUrl: up.json.previewUrl });
    expect(sent.sent?.json.outbox).toMatchObject({ status: 'accepted', image: { previewUrl: up.json.previewUrl } });
    expect(pushes).toHaveLength(1);
    expect(pushes[0]!.messages).toEqual([
      { type: 'text', text: '合成の返信と画像' },
      { type: 'image', originalContentUrl: expect.stringMatching(/^https:\/\/media\.example\.invalid\/line-media\/[0-9a-f]{64}\.jpg$/), previewImageUrl: `https://media.example.invalid${up.json.previewUrl}` },
    ]);
    // One message per recipient, image or not.
    expect((await call('GET', '/api/line/admin/access', { cookie: chair.cookie })).status).toBe(200);

    // Someone else's image cannot be attached.
    await grantSend(chair, member.id);
    expect((await call('PUT', `/api/line/conversations/${conversationId}/reply/draft`, { cookie: member.cookie, body: { body: 'x', expectedVersion: null, imageId: up.json.id } })).status).toBe(404);

    // After the period chosen at the send (7 days by default, through the end of that day in Japan, 2026-11-10):
    // not served, and the files are gone. Never shorter than 7 days from the upload.
    const until = Date.parse(sent.sent!.json.outbox.publicUntil as string);
    expect(until).toBeGreaterThanOrEqual(ctx.clock.now + MEDIA_TTL_MS - 1000);
    ctx.clock.now = until - 1000;
    expect((await app.inject({ method: 'GET', url: up.json.previewUrl, headers: { host: TEST_HOST } })).statusCode).toBe(200);
    ctx.clock.now = until + 1000;
    expect((await app.inject({ method: 'GET', url: up.json.previewUrl, headers: { host: TEST_HOST } })).statusCode).toBe(404);
    expect(readdirSync(config.line!.mediaDir)).toEqual([]);
  });

  it('refuses an expired image at confirmation', async () => {
    const { chair, conversationId } = await ready();
    const up = await upload(chair.cookie, { original: jpeg(1000, 800), preview: jpeg(500, 400) });
    const draft = await call('PUT', `/api/line/conversations/${conversationId}/reply/draft`, { cookie: chair.cookie, body: { body: '合成', expectedVersion: null, imageId: up.json.id } });
    expect(draft.status).toBe(200);
    ctx.clock.now += MEDIA_TTL_MS;
    // A new sign-in: the old session may have run out while the clock moved a week.
    const again = await app.inject({ method: 'POST', url: '/api/auth/login', headers: { host: TEST_HOST, origin: ORIGIN, 'x-smm-csrf': '1', 'content-type': 'application/json' }, payload: JSON.stringify({ loginId: '21000001', password: PASSWORD }) });
    const cookie = cookieOf(again.headers['set-cookie']);
    const preview = await call('POST', `/api/line/conversations/${conversationId}/reply/preview`, { cookie, body: { draftId: draft.json.id, draftVersion: 1 } });
    expect(preview.status).toBe(422);
    expect(preview.json.message).toMatch(/公開期間が過ぎています/);
    expect(pushes).toHaveLength(0);
  });

  it('has no image route without an https public address', async () => {
    const { chair, conversationId } = await ready({ publicOrigin: 'http://app.example.invalid' });
    // No such route (Fastify answers 415 to a multipart body it has no parser for, 404 otherwise).
    expect([404, 415]).toContain((await upload(chair.cookie, { original: jpeg(100, 100), preview: jpeg(100, 100) })).status);
    const detail = (await call('GET', `/api/line/conversations/${conversationId}`, { cookie: chair.cookie })).json;
    expect(detail.reply.imagesEnabled).toBe(false);
    expect((await call('PUT', `/api/line/conversations/${conversationId}/reply/draft`, { cookie: chair.cookie, body: { body: 'x', expectedVersion: null, imageId: 'lmd_0000000000000000' } })).json.message).toMatch(/画像を送れません/);
  });
});

describe('a user not confirmed as a friend', () => {
  it('can be replied to with a notice; LINE is asked about the profile first, and no profile closes the reply', async () => {
    const now = ctx.clock.now;
    // Messaged 8 days ago and no follow event: a friend from before the receiver ran, or not.
    records = [record(now, 8 * 86_400), record(now, 600, { user_id: USER_B, display_name: '合成 花子さん' })];
    await build();
    const chair = await signIn(CHAIR, '21000001');
    await grantSend(chair, chair.id);
    const items = await lineItems(chair.cookie, 2);
    const old = items.find((i) => i.title === '合成 太郎さん')!.conversationId;
    const recent = items.find((i) => i.title === '合成 花子さん')!.conversationId;

    expect((await call('GET', `/api/line/conversations/${old}`, { cookie: chair.cookie })).json.reply.available).toBe(true);
    const first = await reply(chair.cookie, old, '合成の返信');
    expect(first.preview!.json.notices[0]).toContain('友だちかどうかは確かめられません');
    expect(first.sent!.status).toBe(200);
    expect(profileAsked).toEqual([USER_A]);
    // A recent sender is not asked and gets no notice.
    const second = await reply(chair.cookie, recent, '合成の返信');
    expect(second.preview!.json.notices.join()).not.toContain('友だちかどうか');
    expect(profileAsked).toEqual([USER_A]);

    // LINE returns no profile (blocked or deleted): refused, and the reply closes.
    profiles[USER_A] = 404;
    const third = await reply(chair.cookie, old, '届かない返信');
    expect(third.preview!.status).toBe(422);
    expect(third.preview!.json.message).toContain('プロフィールを返さなかった');
    expect((await call('GET', `/api/line/conversations/${old}`, { cookie: chair.cookie })).json.reply).toMatchObject({ available: false, reason: expect.stringContaining('プロフィール') });
    expect(pushes.map((x) => x.to)).toEqual([USER_A, USER_B]);
  });
});

describe('broadcast', () => {
  async function ready(send: Record<string, unknown> = {}) {
    const now = ctx.clock.now;
    records = [
      record(now, 700),
      record(now, 650, { user_id: USER_B, display_name: '合成 花子さん' }),
      record(now, 600, { user_id: USER_C, display_name: '合成 次郎さん' }),
      record(now, 590, { user_id: USER_C, display_name: '合成 次郎さん', event_type: 'unfollow', message_type: undefined, message_id: undefined }),
      record(now, 550, { source_type: 'group', group_id: GROUP }),
    ];
    await build({ send: { allowGroups: true, ...send } });
    const chair = await signIn(CHAIR, '21000001');
    const member = await signIn(MEMBER, '21000002', [ROLE_PLANNING]);
    await grantSend(chair, chair.id);
    const items = await lineItems(chair.cookie, 4);
    return { chair, member, items };
  }

  it('lists 1:1 conversations that have not unfollowed, needs the send grant, and pushes to each person with a record per person', async () => {
    const { chair, member, items } = await ready();
    expect((await call('GET', '/api/line/accounts/oa/broadcast', { cookie: member.cookie })).status).toBe(403);
    const options = (await call('GET', '/api/line/accounts/oa/broadcast', { cookie: chair.cookie })).json;
    expect(options.recipients.map((r: Json) => r.title).sort()).toEqual(['合成 太郎さん', '合成 花子さん']);
    expect(JSON.stringify(options)).not.toContain(USER_A);
    expect(options).toMatchObject({ monthUsed: 0, monthlyLimit: 200, imagesEnabled: true, mock: false });

    const unfollowed = items.find((i) => i.title === '合成 次郎さん')!;
    expect((await call('POST', '/api/line/accounts/oa/broadcast/preview', { cookie: chair.cookie, body: { recipients: [unfollowed.conversationId], body: 'x', imageId: null } })).status).toBe(422);
    expect((await call('POST', '/api/line/accounts/oa/broadcast/preview', { cookie: member.cookie, body: { recipients: 'all', body: 'x', imageId: null } })).status).toBe(403);

    lineUsed = 40;
    const preview = await call('POST', '/api/line/accounts/oa/broadcast/preview', { cookie: chair.cookie, body: { recipients: 'all', body: '合成の一斉連絡', imageId: null } });
    expect(preview.status).toBe(200);
    expect(preview.json).toMatchObject({ count: 2, monthUsed: 0, monthlyLimit: 200, lineUsage: 40, lineLimit: 200 });
    expect(preview.json.notices.join('\n')).toMatch(/取り消すことはできません/);
    // Another person cannot use this confirmation.
    await grantSend(chair, member.id);
    expect((await call('POST', '/api/line/broadcast/send', { cookie: member.cookie, body: { consentId: preview.json.consentId, operationId: crypto.randomUUID(), body: '合成の一斉連絡' } })).status).toBe(409);

    const sent = await call('POST', '/api/line/broadcast/send', { cookie: chair.cookie, body: { consentId: preview.json.consentId, operationId: crypto.randomUUID(), body: '合成の一斉連絡' } });
    expect(sent.status).toBe(200);
    expect(sent.json).toMatchObject({ count: 2, statuses: { accepted: 2 } });
    // A push each, with a retry key of its own (2026-12-03): the admin chat shows a push, not a multicast.
    expect(multicasts).toHaveLength(0);
    expect(pushes.map((x) => x.to).sort()).toEqual([USER_A, USER_B].sort());
    expect(pushes.every((x) => /^[0-9a-f-]{36}$/.test(x.retryKey ?? ''))).toBe(true);
    expect(new Set(pushes.map((x) => x.retryKey)).size).toBe(2);
    expect(pushes.map((x) => x.messages)).toEqual([[{ type: 'text', text: '合成の一斉連絡' }], [{ type: 'text', text: '合成の一斉連絡' }]]);

    for (const title of ['合成 太郎さん', '合成 花子さん']) {
      const c = items.find((i) => i.title === title)!;
      const detail = (await call('GET', `/api/line/conversations/${c.conversationId}`, { cookie: chair.cookie })).json;
      expect(detail.outbox).toHaveLength(1);
      expect(detail.outbox[0]).toMatchObject({ status: 'accepted', billableRecipients: 1, broadcastId: sent.json.broadcastId, retryable: false });
    }
    // The month now counts two.
    expect((await call('GET', '/api/line/accounts/oa/broadcast', { cookie: chair.cookie })).json.monthUsed).toBe(2);
    // Used once only.
    expect((await call('POST', '/api/line/broadcast/send', { cookie: chair.cookie, body: { consentId: preview.json.consentId, operationId: crypto.randomUUID(), body: '合成の一斉連絡' } })).status).toBe(409);
    expect(pushes).toHaveLength(2);
  });

  it('goes on past a refusal of one person, and records the result of each', async () => {
    const { chair, items } = await ready();
    pushStatus = { [USER_B]: 400 };
    const preview = await call('POST', '/api/line/accounts/oa/broadcast/preview', { cookie: chair.cookie, body: { recipients: 'all', body: 'x', imageId: null } });
    const sent = await call('POST', '/api/line/broadcast/send', { cookie: chair.cookie, body: { consentId: preview.json.consentId, operationId: crypto.randomUUID(), body: 'x' } });
    expect(sent.status).toBe(200);
    expect(sent.json).toMatchObject({ count: 2, statuses: { accepted: 1, failed: 1 } });
    expect(pushes.map((x) => x.to).sort()).toEqual([USER_A, USER_B].sort());
    const outboxOf = async (title: string) => (await call('GET', `/api/line/conversations/${items.find((i) => i.title === title)!.conversationId}`, { cookie: chair.cookie })).json.outbox[0];
    expect(await outboxOf('合成 太郎さん')).toMatchObject({ status: 'accepted', retryable: false });
    expect(await outboxOf('合成 花子さん')).toMatchObject({ status: 'failed', retryable: false });
  });

  it('stops at an answer that refuses the account, and records the rest as not sent', async () => {
    const { chair } = await ready();
    pushStatus = { [USER_A]: 429, [USER_B]: 429 };
    const preview = await call('POST', '/api/line/accounts/oa/broadcast/preview', { cookie: chair.cookie, body: { recipients: 'all', body: 'x', imageId: null } });
    const sent = await call('POST', '/api/line/broadcast/send', { cookie: chair.cookie, body: { consentId: preview.json.consentId, operationId: crypto.randomUUID(), body: 'x' } });
    expect(sent.status).toBe(200);
    expect(sent.json).toMatchObject({ count: 2, statuses: { failed: 2, pending: 0, unknown: 0 } });
    // Only the first was asked; the second was never sent.
    expect(pushes).toHaveLength(1);
  });

  it('stops at the monthly limits (the app\'s and LINE\'s) and when the confirmation has expired', async () => {
    const { chair } = await ready({ monthlyLimit: 1 });
    const over = await call('POST', '/api/line/accounts/oa/broadcast/preview', { cookie: chair.cookie, body: { recipients: 'all', body: 'x', imageId: null } });
    expect(over.status).toBe(422);
    expect(over.json.message).toMatch(/上限（1 通）/);
    await app.close();
    mail.close();

    ctx = setup();
    const again = await ready();
    lineUsed = 199;
    const line = await call('POST', '/api/line/accounts/oa/broadcast/preview', { cookie: again.chair.cookie, body: { recipients: 'all', body: 'x', imageId: null } });
    expect(line.status).toBe(422);
    expect(line.json.message).toMatch(/LINE 側の今月の通数の上限/);
    lineUsed = 10;
    const ok = await call('POST', '/api/line/accounts/oa/broadcast/preview', { cookie: again.chair.cookie, body: { recipients: 'all', body: 'x', imageId: null } });
    expect(ok.status).toBe(200);
    ctx.clock.now += 5 * 60 * 1000 + 1;
    expect((await call('POST', '/api/line/broadcast/send', { cookie: again.chair.cookie, body: { consentId: ok.json.consentId, operationId: crypto.randomUUID(), body: 'x' } })).status).toBe(409);
    expect(pushes).toHaveLength(0);
  });

  it('refuses a one-person retry of a broadcast', async () => {
    const { chair, items } = await ready();
    const preview = await call('POST', '/api/line/accounts/oa/broadcast/preview', { cookie: chair.cookie, body: { recipients: [items.find((i) => i.title === '合成 太郎さん')!.conversationId], body: 'x', imageId: null } });
    const sent = await call('POST', '/api/line/broadcast/send', { cookie: chair.cookie, body: { consentId: preview.json.consentId, operationId: crypto.randomUUID(), body: 'x' } });
    const c = items.find((i) => i.title === '合成 太郎さん')!;
    const outbox = (await call('GET', `/api/line/conversations/${c.conversationId}`, { cookie: chair.cookie })).json.outbox[0];
    expect(outbox.broadcastId).toBe(sent.json.broadcastId);
    const retry = await call('POST', `/api/line/outbox/${outbox.id}/retry`, { cookie: chair.cookie, body: { expectedAttempts: 1 } });
    expect(retry.status).toBe(409);
  });
});

describe('replies from Discord (contract C)', () => {
  const THREAD = '1300000000000000001';
  const writeThreads = (threads: Record<string, unknown>) => writeFileSync(path.join(dir, 'threads.json'), JSON.stringify({ version: 1, generatedAt: '2026-11-02T22:00:00+09:00', threads }));

  async function ready(send: Record<string, unknown> = {}) {
    const now = ctx.clock.now;
    records = [record(now, 600)];
    writeThreads({ [THREAD]: { sourceType: 'user', sourceId: USER_A, orgId: 'oa_synthetic_1', orgName: '合成商店' } });
    await build({ discord: true, send });
    const chair = await signIn(CHAIR, '21000001');
    const member = await signIn(MEMBER, '21000002', [ROLE_PLANNING]);
    const other = await signIn(OTHER, '21000003', [ROLE_GENERAL_AFFAIRS]);
    await lineItems(chair.cookie, 1);
    return { chair, member, other };
  }

  it('answers 401 without the key, and 404 through the proxy whatever it carries', async () => {
    await ready();
    const body = { threadId: THREAD, discordUserId: CHAIR, text: '合成' };
    expect(await bot('/internal/line/discord/preview', body, { key: null })).toMatchObject({ status: 401, json: { ok: false, code: 'unauthorized' } });
    expect((await bot('/internal/line/discord/preview', body, { key: 'wrong-key-synthetic-00000000' })).status).toBe(401);
    expect((await bot('/internal/line/discord/preview', body, { remote: PROXY })).status).toBe(404);
    expect((await bot('/internal/line/discord/%70review', body, { remote: PROXY })).status).toBe(404);
    expect((await bot('/internal/line/discord/send', { consentId: 'x', discordUserId: CHAIR }, { remote: PROXY })).status).toBe(404);
    expect(pushes).toHaveLength(0);
  });

  it('with "signed", takes only a fresh svc-auth/v1 signature: no bearer key, no replay, no other path or time', async () => {
    const now = ctx.clock.now;
    records = [record(now, 600)];
    writeThreads({ [THREAD]: { sourceType: 'user', sourceId: USER_A, orgId: 'oa_synthetic_1', orgName: '合成商店' } });
    await build({ discord: true, discordAuth: 'signed' });
    const chair = await signIn(CHAIR, '21000001');
    await lineItems(chair.cookie, 1);
    // An unknown thread answers 404 only after the caller proved itself: it is the proof that the signature passed.
    const body = { threadId: '999', discordUserId: CHAIR, text: '合成' };
    expect((await bot('/internal/line/discord/preview', body, { key: SIGNED_KEY_HEX })).status).toBe(401);
    expect(await bot('/internal/line/discord/preview', body, { signed: { nonce: 'synthetic-nonce-0000000000000001' } })).toMatchObject({ status: 404, json: { code: 'unknown_thread' } });
    expect((await bot('/internal/line/discord/preview', body, { signed: { nonce: 'synthetic-nonce-0000000000000001' } })).status).toBe(401);
    expect((await bot('/internal/line/discord/preview', body, { signed: { now: now - 31_000 } })).status).toBe(401);
    expect((await bot('/internal/line/discord/preview', body, { signed: { path: '/internal/line/discord/send' } })).status).toBe(401);
    expect((await bot('/internal/line/discord/preview', body, { signed: { key: '00112233445566778899aabbccddeeff0123456789abcdef0123456789abcdee' } })).status).toBe(401);
    expect((await bot('/internal/line/discord/preview', body, { signed: {}, remote: PROXY })).status).toBe(404);
    expect(await bot('/internal/line/discord/preview', body, { signed: {} })).toMatchObject({ status: 404, json: { code: 'unknown_thread' } });
    expect(pushes).toHaveLength(0);
  });

  it('confirms and sends as the screen does: the member, the grant, the limits, the person only', async () => {
    const { chair, member, other } = await ready();
    expect(await bot('/internal/line/discord/preview', { threadId: '999', discordUserId: CHAIR, text: '合成' })).toMatchObject({ status: 404, json: { code: 'unknown_thread' } });
    expect(await bot('/internal/line/discord/preview', { threadId: THREAD, discordUserId: '1000000000000009999', text: '合成' })).toMatchObject({ status: 403, json: { code: 'unknown_member' } });
    expect(await bot('/internal/line/discord/preview', { threadId: THREAD, discordUserId: MEMBER, text: '合成' })).toMatchObject({ status: 403, json: { code: 'forbidden' } });
    await grantSend(chair, member.id);
    await grantSend(chair, other.id);
    expect(await bot('/internal/line/discord/preview', { threadId: THREAD, discordUserId: MEMBER, text: '   ' })).toMatchObject({ status: 400, json: { code: 'invalid' } });

    // The member's draft on the screen is not touched by a draft from Discord.
    const items = await lineItems(member.cookie, 1);
    await call('PUT', `/api/line/conversations/${items[0]!.conversationId}/reply/draft`, { cookie: member.cookie, body: { body: '画面の下書き', expectedVersion: null } });

    lineUsed = 40;
    const preview = await bot('/internal/line/discord/preview', { threadId: THREAD, discordUserId: MEMBER, text: '合成の Discord からの返信' });
    expect(preview.status).toBe(200);
    expect(preview.json).toMatchObject({ ok: true, orgName: '合成商店', recipients: 1, monthUsed: 0, monthlyLimit: 200, lineUsage: 40, lineLimit: 200 });
    expect(preview.json.consentId).toMatch(/^[A-Za-z0-9._~-]{1,64}$/);
    expect(preview.json.message).toBe('合成商店 に 1 通送ります（今月このアプリから 0/200 通、LINE 全体 40/200 通）。');

    expect(await bot('/internal/line/discord/send', { consentId: preview.json.consentId, discordUserId: OTHER })).toMatchObject({ status: 403, json: { code: 'forbidden' } });
    const sent = await bot('/internal/line/discord/send', { consentId: preview.json.consentId, discordUserId: MEMBER });
    expect(sent).toMatchObject({ status: 200, json: { ok: true, status: 'accepted', statusLabel: '受付済み', message: '合成商店 に送りました（LINE が受け付けました。届いた・読まれたの意味ではありません）。' } });
    expect(pushes).toEqual([{ to: USER_A, messages: [{ type: 'text', text: '合成の Discord からの返信' }], retryKey: expect.any(String) }]);
    expect(await bot('/internal/line/discord/send', { consentId: preview.json.consentId, discordUserId: MEMBER })).toMatchObject({ status: 409, json: { code: 'expired' } });

    const detail = (await call('GET', `/api/line/conversations/${items[0]!.conversationId}`, { cookie: member.cookie })).json;
    expect(detail.outbox[0]).toMatchObject({ actorName: '合成 太郎', via: 'discord', status: 'accepted' });
    expect(detail.reply.draft).toMatchObject({ body: '画面の下書き' });
    expect(pushes).toHaveLength(1);
  });

  it('refuses an expired confirmation and the monthly limit with the contract codes', async () => {
    const { chair } = await ready({ monthlyLimit: 1 });
    await grantSend(chair, chair.id);
    const preview = await bot('/internal/line/discord/preview', { threadId: THREAD, discordUserId: CHAIR, text: '合成 1' });
    expect(preview.status).toBe(200);
    ctx.clock.now += 5 * 60 * 1000 + 1;
    expect(await bot('/internal/line/discord/send', { consentId: preview.json.consentId, discordUserId: CHAIR })).toMatchObject({ status: 409, json: { code: 'expired' } });
    const second = await bot('/internal/line/discord/preview', { threadId: THREAD, discordUserId: CHAIR, text: '合成 2' });
    expect((await bot('/internal/line/discord/send', { consentId: second.json.consentId, discordUserId: CHAIR })).json.status).toBe('accepted');
    expect(await bot('/internal/line/discord/preview', { threadId: THREAD, discordUserId: CHAIR, text: '合成 3' })).toMatchObject({ status: 422, json: { code: 'quota' } });
    expect(pushes).toHaveLength(1);
  });

  it('has no internal routes without discord in line.json', async () => {
    records = [record(ctx.clock.now, 600)];
    await build({});
    expect((await bot('/internal/line/discord/preview', { threadId: THREAD, discordUserId: CHAIR, text: '合成' })).status).toBe(404);
  });
});

// ---- several images and files sent as links (2026-11-10)

const PDF = Buffer.from('%PDF-1.4\n%synthetic\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');
/** Not a real document: the ZIP header and the names an Office package carries (enough for the byte check). */
const DOCX = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('synthetic[Content_Types].xml word/document.xml'), Buffer.alloc(64)]);

async function uploadFile(cookie: string, data: Buffer, filename: string, accountId = 'oa') {
  const boundary = '----synthetic-boundary-0002';
  const payload = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="accountId"\r\n\r\n${accountId}\r\n`),
    // Declared as a PDF whatever the bytes are: the server looks at the bytes.
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/pdf\r\n\r\n`),
    data,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const res = await app.inject({
    method: 'POST',
    url: '/api/line/files',
    headers: { host: TEST_HOST, origin: ORIGIN, 'x-smm-csrf': '1', cookie, 'content-type': `multipart/form-data; boundary=${boundary}` },
    payload,
  });
  return { status: res.statusCode, json: res.json() as Json };
}

async function relogin(studentId = '21000001') {
  const res = await app.inject({ method: 'POST', url: '/api/auth/login', headers: { host: TEST_HOST, origin: ORIGIN, 'x-smm-csrf': '1', 'content-type': 'application/json' }, payload: JSON.stringify({ loginId: studentId, password: PASSWORD }) });
  return cookieOf(res.headers['set-cookie']);
}

const getPublic = (url: string) => app.inject({ method: 'GET', url: new URL(url, 'https://x.invalid').pathname, headers: { host: TEST_HOST } });

describe('several images and files sent as links', () => {
  async function ready() {
    const now = ctx.clock.now;
    records = [record(now, 600)];
    const config = await build({ send: { publicBaseUrl: 'https://media.example.invalid' } });
    const chair = await signIn(CHAIR, '21000001');
    const member = await signIn(MEMBER, '21000002', [ROLE_PLANNING]);
    await grantSend(chair, chair.id);
    const [item] = await lineItems(chair.cookie, 1);
    return { chair, member, conversationId: item!.conversationId, config };
  }

  it('keeps only PDF and Office files checked by their bytes, from senders, with a cleaned name', async () => {
    const { chair, member, conversationId } = await ready();
    expect((await uploadFile(member.cookie, PDF, 'a.pdf')).status).toBe(403);
    const html = await uploadFile(chair.cookie, Buffer.from('<html><script>alert(1)</script></html>'), '案内.pdf');
    expect(html.status).toBe(422);
    expect(html.json.message).toMatch(/PDF・Word・Excel・PowerPoint/);
    // A Word package named .pdf is refused: the name may only choose among kinds the bytes allow.
    expect((await uploadFile(chair.cookie, DOCX, '案内.pdf')).status).toBe(422);
    const pdf = await uploadFile(chair.cookie, PDF, '../出展要項\u202e.pdf');
    expect(pdf.status).toBe(201);
    // The folder part is dropped (by the upload parser), the direction character removed.
    expect(pdf.json).toMatchObject({ name: '出展要項.pdf', kindLabel: 'PDF', bytes: PDF.length });
    const docx = await uploadFile(chair.cookie, DOCX, '申込書');
    expect(docx.json).toMatchObject({ name: '申込書.docx', kindLabel: 'Word' });
    // The draft shows them; the conversation says files can be linked.
    const detail = (await call('GET', `/api/line/conversations/${conversationId}`, { cookie: chair.cookie })).json;
    expect(detail.reply).toMatchObject({ imagesEnabled: true, filesEnabled: true });
    const draft = await call('PUT', `/api/line/conversations/${conversationId}/reply/draft`, { cookie: chair.cookie, body: { body: '合成', expectedVersion: null, fileIds: [pdf.json.id, docx.json.id] } });
    expect(draft.json.files.map((f: Json) => f.name)).toEqual(['出展要項.pdf', '申込書.docx']);
    // Someone else's file cannot be attached.
    await grantSend(chair, member.id);
    expect((await call('PUT', `/api/line/conversations/${conversationId}/reply/draft`, { cookie: member.cookie, body: { body: 'x', expectedVersion: null, fileIds: [pdf.json.id] } })).status).toBe(404);
  });

  it('sends the text with the file links and up to four images; the links open only after the send and until the chosen day', async () => {
    const { chair, conversationId, config } = await ready();
    const images: Json[] = [];
    for (let i = 0; i < 2; i += 1) images.push((await upload(chair.cookie, { original: jpeg(800 + i, 600), preview: jpeg(400, 300) })).json);
    const file = (await uploadFile(chair.cookie, PDF, '出展要項.pdf')).json;
    // Five images are refused (LINE takes the text and four images in one request).
    expect((await call('PUT', `/api/line/conversations/${conversationId}/reply/draft`, { cookie: chair.cookie, body: { body: 'x', expectedVersion: null, imageIds: Array(5).fill(images[0].id) } })).status).toBe(400);
    const draft = await call('PUT', `/api/line/conversations/${conversationId}/reply/draft`, {
      cookie: chair.cookie,
      body: { body: '合成の案内です。', expectedVersion: null, imageIds: images.map((i) => i.id), fileIds: [file.id] },
    });
    expect(draft.status).toBe(200);
    const preview = await call('POST', `/api/line/conversations/${conversationId}/reply/preview`, { cookie: chair.cookie, body: { draftId: draft.json.id, draftVersion: 1, publicDays: 30 } });
    expect(preview.status).toBe(200);
    const link = preview.json.files[0].url as string;
    expect(link).toMatch(/^https:\/\/media\.example\.invalid\/line-files\/[0-9a-f]{64}\.pdf$/);
    // Before the send the link answers nothing.
    expect((await getPublic(link)).statusCode).toBe(404);
    expect(preview.json.body).toMatch(/^合成の案内です。\n\n📎 添付ファイル（\d+月\d+日（.）まで開けます）\n出展要項\.pdf（PDF・1 KB）\n/);
    expect(preview.json.body.endsWith(link)).toBe(true);
    expect(preview.json).toMatchObject({ publicDays: 30, images: [{ previewUrl: images[0].previewUrl }, { previewUrl: images[1].previewUrl }] });
    expect(preview.json.notices.join('\n')).toMatch(/リンクを知っている人は誰でも/);

    // The text must be the confirmed one with the links.
    const send = (body: string) =>
      call('POST', `/api/line/conversations/${conversationId}/reply/send`, { cookie: chair.cookie, body: { consentId: preview.json.consentId, operationId: crypto.randomUUID(), draftId: draft.json.id, draftVersion: 1, body } });
    expect((await send('合成の案内です。')).status).toBe(409);
    const sent = await send(preview.json.body);
    expect(sent.status).toBe(200);
    expect(pushes).toHaveLength(1);
    expect(pushes[0]!.messages).toHaveLength(3);
    expect(pushes[0]!.messages[0]).toEqual({ type: 'text', text: preview.json.body });
    expect(pushes[0]!.messages.slice(1).map((m: Json) => m.type)).toEqual(['image', 'image']);
    expect(sent.json.outbox).toMatchObject({ files: [{ name: '出展要項.pdf', url: link }], images: [{}, {}], publicUntil: preview.json.publicUntil });

    // After the send: a download in a sandbox, typed by the checked bytes.
    const got = await getPublic(link);
    expect(got.statusCode).toBe(200);
    expect(got.headers['content-type']).toBe('application/pdf');
    expect(String(got.headers['content-disposition'])).toMatch(/^attachment;/);
    expect(String(got.headers['content-disposition'])).toContain(`filename*=UTF-8''${encodeURIComponent('出展要項.pdf')}`);
    expect(got.headers['content-security-policy']).toBe("default-src 'none'; sandbox");
    expect(got.headers['x-content-type-options']).toBe('nosniff');
    expect(got.rawPayload.equals(PDF)).toBe(true);

    // The images follow the longer period; everything stops after the chosen day, and the files go.
    const until = Date.parse(preview.json.publicUntil);
    ctx.clock.now = until - 1000;
    expect((await getPublic(link)).statusCode).toBe(200);
    expect((await getPublic(images[0].previewUrl)).statusCode).toBe(200);
    ctx.clock.now = until + 1000;
    expect((await getPublic(link)).statusCode).toBe(404);
    expect((await getPublic(images[0].previewUrl)).statusCode).toBe(404);
    expect(readdirSync(config.line!.filesDir)).toEqual([]);
  });

  it('a short period closes the links sooner but never the images before 7 days; a later send cannot shorten an earlier one', async () => {
    const { chair, conversationId } = await ready();
    const image = (await upload(chair.cookie, { original: jpeg(800, 600), preview: jpeg(400, 300) })).json;
    const file = (await uploadFile(chair.cookie, PDF, 'a.pdf')).json;
    const sendWith = async (cookie: string, publicDays: number, text: string) => {
      const draft = await call('PUT', `/api/line/conversations/${conversationId}/reply/draft`, { cookie, body: { body: text, expectedVersion: null, imageIds: [image.id], fileIds: [file.id] } });
      expect(draft.status).toBe(200);
      const preview = await call('POST', `/api/line/conversations/${conversationId}/reply/preview`, { cookie, body: { draftId: draft.json.id, draftVersion: draft.json.version, publicDays } });
      expect(preview.status).toBe(200);
      const sent = await call('POST', `/api/line/conversations/${conversationId}/reply/send`, {
        cookie,
        body: { consentId: preview.json.consentId, operationId: crypto.randomUUID(), draftId: draft.json.id, draftVersion: draft.json.version, body: preview.json.body },
      });
      expect(sent.status).toBe(200);
      return preview.json;
    };
    const first = await sendWith(chair.cookie, 1, '一日だけ');
    const link = first.files[0].url as string;
    ctx.clock.now = Date.parse(first.publicUntil) + 1000;
    expect((await getPublic(link)).statusCode).toBe(404);
    expect((await getPublic(image.previewUrl)).statusCode).toBe(200);
    // Sent again for 7 days: open again until then; a 1-day send afterwards does not shorten it.
    const cookie = await relogin();
    const second = await sendWith(cookie, 7, '七日');
    await sendWith(cookie, 1, 'もう一度一日');
    ctx.clock.now = Date.parse(second.publicUntil) - 1000;
    expect((await getPublic(link)).statusCode).toBe(200);
  });

  it('refuses a text that the links would make too long, and a confirmation whose files changed', async () => {
    const { chair, conversationId } = await ready();
    const file = (await uploadFile(chair.cookie, PDF, 'a.pdf')).json;
    const long = await call('PUT', `/api/line/conversations/${conversationId}/reply/draft`, { cookie: chair.cookie, body: { body: 'あ'.repeat(4990), expectedVersion: null, fileIds: [file.id] } });
    const tooLong = await call('POST', `/api/line/conversations/${conversationId}/reply/preview`, { cookie: chair.cookie, body: { draftId: long.json.id, draftVersion: long.json.version } });
    expect(tooLong.status).toBe(422);
    expect(tooLong.json.message).toMatch(/ファイルのリンクを足すと 5000 文字を超えます/);

    const draft = await call('PUT', `/api/line/conversations/${conversationId}/reply/draft`, { cookie: chair.cookie, body: { body: '合成', expectedVersion: long.json.version, fileIds: [file.id] } });
    const preview = await call('POST', `/api/line/conversations/${conversationId}/reply/preview`, { cookie: chair.cookie, body: { draftId: draft.json.id, draftVersion: draft.json.version } });
    expect(preview.status).toBe(200);
    // The draft loses the file after the confirmation: the confirmation is void.
    const changed = await call('PUT', `/api/line/conversations/${conversationId}/reply/draft`, { cookie: chair.cookie, body: { body: '合成', expectedVersion: draft.json.version, fileIds: [] } });
    expect(changed.status).toBe(200);
    const sent = await call('POST', `/api/line/conversations/${conversationId}/reply/send`, {
      cookie: chair.cookie,
      body: { consentId: preview.json.consentId, operationId: crypto.randomUUID(), draftId: draft.json.id, draftVersion: draft.json.version, body: preview.json.body },
    });
    expect(sent.status).toBe(409);
    expect(pushes).toHaveLength(0);
  });

  it('a broadcast carries the links and the images to everyone, and each record names them', async () => {
    const { chair, conversationId } = await ready();
    const image = (await upload(chair.cookie, { original: jpeg(800, 600), preview: jpeg(400, 300) })).json;
    const file = (await uploadFile(chair.cookie, DOCX, '申込書.docx')).json;
    const options = (await call('GET', '/api/line/accounts/oa/broadcast', { cookie: chair.cookie })).json;
    expect(options).toMatchObject({ imagesEnabled: true, filesEnabled: true });
    const preview = await call('POST', '/api/line/accounts/oa/broadcast/preview', { cookie: chair.cookie, body: { recipients: 'all', body: '合成の一斉連絡', imageIds: [image.id], fileIds: [file.id], publicDays: 7 } });
    expect(preview.status).toBe(200);
    expect(preview.json.body).toContain('申込書.docx（Word・1 KB）');
    const sent = await call('POST', '/api/line/broadcast/send', { cookie: chair.cookie, body: { consentId: preview.json.consentId, operationId: crypto.randomUUID(), body: preview.json.body } });
    expect(sent.status).toBe(200);
    expect(multicasts).toHaveLength(0);
    expect(pushes).toHaveLength(1);
    expect(pushes[0]!.messages.map((m: Json) => m.type)).toEqual(['text', 'image']);
    expect((pushes[0]!.messages[0] as Json).text).toBe(preview.json.body);
    const detail = (await call('GET', `/api/line/conversations/${conversationId}`, { cookie: chair.cookie })).json;
    expect(detail.outbox[0]).toMatchObject({ files: [{ name: '申込書.docx', kindLabel: 'Word' }], images: [{ previewUrl: image.previewUrl }] });
    expect((await getPublic(preview.json.files[0].url)).statusCode).toBe(200);
  });
});
