import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BulletinStore } from '../../src/server/bulletin/store.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp, SESSION_COOKIE } from '../../src/server/http/app.js';
import { PushStore } from '../../src/server/push/store.js';
import type { PushMessage } from '../../src/shared/push.js';
import { seedState, TEST_HOST, TEST_PORT } from '../helpers.js';
import { fakeDevice, fakePushService, type FakeDevice } from '../push-helpers.js';

// Push notifications over HTTP (2026-12-04) in the demo composition (persona cookie), with a stand-in for the push
// services that decrypts what it is given, as the browser would. Synthetic people and text only.

const SOMU = 'u-somu';
const KAIKEI = 'u-kaikei';
const NAIMU = 'u-naimu';
const TEMP = 'u-temp-staff';

let dir: string;
let board: BulletinStore;
let pushStore: PushStore;
let app: FastifyInstance;
let now: number;
const devices = new Map<string, FakeDevice>();
/** What each endpoint received, decrypted. */
let delivered: { endpoint: string; message: PushMessage }[];
/** The push service's answer per endpoint (default 201). */
let answers: Map<string, number>;

async function build(withPush = true) {
  const seed = await seedState();
  seed.users.push(
    { id: SOMU, displayName: '合成 総務', roleLabel: '総務部', email: 'somu@example.invalid', canManageAccess: false },
    { id: KAIKEI, displayName: '合成 会計', roleLabel: '総務部・会計課', email: 'kaikei@example.invalid', canManageAccess: false },
    { id: NAIMU, displayName: '合成 内務', roleLabel: '内務部', email: 'naimu@example.invalid', canManageAccess: false },
    { id: TEMP, displayName: '合成 臨時', roleLabel: '臨時スタッフ', email: 'temp@example.invalid', canManageAccess: false },
  );
  const fake = fakePushService(pushStore, devices, { now: () => now });
  delivered = fake.delivered;
  answers = fake.answers;
  const push = withPush ? fake.service : null;
  app = await buildApp({ store: new StateStore(seed, null), listenPort: TEST_PORT, clock: () => new Date((now += 1000)).toISOString(), bulletin: board, push });
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Res = { status: number; json: any };
async function call(userId: string | null, method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, body?: unknown): Promise<Res> {
  const res = await app.inject({
    method,
    url,
    headers: { host: TEST_HOST, ...(method !== 'GET' ? { origin: `http://${TEST_HOST}`, 'x-smm-csrf': '1' } : {}), ...(userId ? { cookie: `${SESSION_COOKIE}=${userId}` } : {}) },
    ...(body !== undefined ? { payload: body as object } : {}),
  });
  let json: unknown = null;
  try {
    json = res.json();
  } catch {
    // not JSON
  }
  return { status: res.statusCode, json };
}

const subscribe = (userId: string, name: string, label = '合成の端末') => {
  const d = devices.get(name) ?? fakeDevice(name);
  devices.set(name, d);
  return call(userId, 'POST', '/api/push/subscriptions', { endpoint: d.endpoint, keys: d.keys, label });
};
/** Lets the notices handed over without waiting reach the stand-in. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-push-http-'));
  board = new BulletinStore(dir);
  pushStore = new PushStore(dir);
  now = Date.parse('2026-12-04T01:00:00.000Z');
  devices.clear();
});
afterEach(async () => {
  await app?.close();
  board.close();
  pushStore.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('who has notifications', () => {
  it('needs a sign-in; temporary staff and a server without push.json see them off', async () => {
    await build();
    expect((await call(null, 'GET', '/api/push/meta')).status).toBe(401);
    expect((await call(TEMP, 'GET', '/api/push/meta')).json).toMatchObject({ enabled: false, publicKey: null, devices: [] });
    expect((await subscribe(TEMP, 'temp')).status).toBe(403);
    const meta = (await call(SOMU, 'GET', '/api/push/meta')).json;
    expect(meta).toMatchObject({ enabled: true, kinds: ['bulletin'], prefs: { mail_approval: true, line: true, bulletin: true }, devices: [] });
    expect(Buffer.from(meta.publicKey, 'base64url')).toHaveLength(65);

    await app.close();
    await build(false);
    expect((await call(SOMU, 'GET', '/api/push/meta')).json).toMatchObject({ enabled: false });
    expect((await subscribe(SOMU, 'somu')).status).toBe(404);
    expect((await call(SOMU, 'POST', '/api/push/test', {})).status).toBe(404);
  });
});

describe('devices', () => {
  it('adds a device at a push service only, with keys that work, and refuses anywhere else', async () => {
    await build();
    const d = fakeDevice('somu');
    for (const endpoint of ['http://fcm.googleapis.com/x', 'https://127.0.0.1/x', 'https://fcm.googleapis.com.evil.test/x']) {
      const res = await call(SOMU, 'POST', '/api/push/subscriptions', { endpoint, keys: d.keys, label: 'x' });
      expect(res.status, endpoint).toBe(422);
    }
    expect((await call(SOMU, 'POST', '/api/push/subscriptions', { endpoint: d.endpoint, keys: { ...d.keys, p256dh: 'AAAA' }, label: 'x' })).status).toBe(422);
    const added = await subscribe(SOMU, 'somu', 'iPhone・ホーム画面のアプリ');
    expect(added.status).toBe(200);
    expect(added.json.devices).toMatchObject([{ label: 'iPhone・ホーム画面のアプリ', lastSuccessAt: null, lastFailure: null }]);
    expect(JSON.stringify(added.json)).not.toContain(d.endpoint);
  });

  it('moves a device to whoever turns it on there, and a sign-in of someone else stops the earlier person’s', async () => {
    await build();
    await subscribe(SOMU, 'shared');
    const d = devices.get('shared')!;
    expect((await call(SOMU, 'POST', '/api/push/subscriptions/check', { endpoint: d.endpoint })).json).toEqual({ mine: true });
    // Another member signs in on the same PC: the device leaves 合成 総務's list.
    expect((await call(NAIMU, 'POST', '/api/push/subscriptions/check', { endpoint: d.endpoint })).json).toEqual({ mine: false });
    expect((await call(SOMU, 'GET', '/api/push/meta')).json.devices).toEqual([]);
    await subscribe(SOMU, 'shared');
    await subscribe(NAIMU, 'shared');
    expect((await call(SOMU, 'GET', '/api/push/meta')).json.devices).toEqual([]);
    expect((await call(NAIMU, 'GET', '/api/push/meta')).json.devices).toHaveLength(1);
  });

  it('removes a device by its own press, from the list (its own only), and all of them', async () => {
    await build();
    await subscribe(SOMU, 'a');
    await subscribe(SOMU, 'b');
    const other = (await subscribe(NAIMU, 'c')).json.devices[0].id;
    expect((await call(SOMU, 'DELETE', `/api/push/subscriptions/${other}`)).status).toBe(404);
    expect((await call(SOMU, 'POST', '/api/push/subscriptions/remove', { endpoint: devices.get('a')!.endpoint })).json.devices).toHaveLength(1);
    const left = (await call(SOMU, 'GET', '/api/push/meta')).json.devices[0].id;
    expect((await call(SOMU, 'DELETE', `/api/push/subscriptions/${left}`)).json.devices).toEqual([]);
    await subscribe(SOMU, 'a');
    await subscribe(SOMU, 'b');
    expect((await call(SOMU, 'POST', '/api/push/subscriptions/remove-all', {})).json.devices).toEqual([]);
    expect((await call(NAIMU, 'GET', '/api/push/meta')).json.devices).toHaveLength(1);
    // A new password: the other devices stop, this one (still signed in) keeps its own; another person's is never kept.
    await subscribe(SOMU, 'a', 'この端末');
    await subscribe(SOMU, 'b', 'なくした端末');
    const kept = await call(SOMU, 'POST', '/api/push/subscriptions/remove-all', { keep: devices.get('a')!.endpoint });
    expect(kept.json.devices.map((d: { label: string }) => d.label)).toEqual(['この端末']);
    expect((await call(SOMU, 'POST', '/api/push/subscriptions/remove-all', { keep: devices.get('c')!.endpoint })).json.devices).toEqual([]);
    expect((await call(NAIMU, 'GET', '/api/push/meta')).json.devices).toHaveLength(1);
  });
});

describe('sending', () => {
  it('sends a test to every device of the person, forgets a device that is gone and says why another failed', async () => {
    await build();
    await subscribe(SOMU, 'ok');
    await subscribe(SOMU, 'gone');
    await subscribe(SOMU, 'busy');
    answers.set(devices.get('gone')!.endpoint, 410);
    answers.set(devices.get('busy')!.endpoint, 429);
    expect((await call(SOMU, 'POST', '/api/push/test', {})).json).toEqual({ sent: 1, failed: 2 });
    expect(delivered).toEqual([{ endpoint: devices.get('ok')!.endpoint, message: { title: 'テスト通知', body: '医薬祭 委員会アプリからの通知はこのように届きます。', url: '/#/settings/notifications', tag: 'test' } }]);
    const list = (await call(SOMU, 'GET', '/api/push/meta')).json.devices as { label: string; lastSuccessAt: string | null; lastFailure: string | null }[];
    expect(list).toHaveLength(2);
    expect(list.filter((d) => d.lastSuccessAt !== null)).toHaveLength(1);
    expect(list.map((d) => d.lastFailure).filter(Boolean)).toEqual(['通知サービスが混み合っていました']);
  });

  it('tells the members a new notice is for, not its writer, with the title only, and each person’s choice holds', async () => {
    await build();
    for (const [user, name] of [[SOMU, 'somu'], [KAIKEI, 'kaikei'], [NAIMU, 'naimu']] as const) await subscribe(user, name);
    const created = await call(SOMU, 'POST', '/api/bulletin', { title: '合成の重要なお知らせ', body: '合成の本文は通知に出ない', important: true, departments: ['総務部'], startsOn: null, endsOn: '2026-12-20', clientToken: 'tok-push-0000000001' });
    expect(created.status).toBe(201);
    await settle();
    expect(delivered.map((d) => d.endpoint)).toEqual([devices.get('kaikei')!.endpoint]);
    expect(delivered[0]!.message).toEqual({ title: '掲示板：重要なお知らせ', body: '合成の重要なお知らせ', url: `/#/board?p=${created.json.post.id}`, tag: `bulletin-${created.json.post.id}` });
    expect(JSON.stringify(delivered)).not.toContain('合成の本文');

    // A notice for everyone: everyone but the writer, unless they turned the kind off.
    delivered.length = 0;
    expect((await call(NAIMU, 'PUT', '/api/push/prefs', { prefs: { mail_approval: true, line: true, bulletin: false } })).json.prefs.bulletin).toBe(false);
    await call(SOMU, 'POST', '/api/bulletin', { title: '合成の全体のお知らせ', body: '', important: false, departments: [], startsOn: null, endsOn: null, clientToken: 'tok-push-0000000002' });
    await settle();
    expect(delivered.map((d) => d.message.title)).toEqual(['掲示板の新しいお知らせ']);
    expect(delivered.map((d) => d.endpoint)).toEqual([devices.get('kaikei')!.endpoint]);
  });

  it('says nothing of a notice that starts later, of a replay, or of a correction not announced; an announced one is told again', async () => {
    await build();
    await subscribe(NAIMU, 'naimu');
    const later = { title: '合成の先の日のお知らせ', body: '', important: false, departments: [], startsOn: '2026-12-10', endsOn: null, clientToken: 'tok-push-0000000003' };
    await call(SOMU, 'POST', '/api/bulletin', later);
    await call(SOMU, 'POST', '/api/bulletin', later);
    const now1 = await call(SOMU, 'POST', '/api/bulletin', { ...later, title: '合成の今日のお知らせ', startsOn: null, clientToken: 'tok-push-0000000004' });
    await settle();
    expect(delivered.map((d) => d.message.body)).toEqual(['合成の今日のお知らせ']);
    const post = now1.json.post;
    const fix = (title: string, announce: boolean, expectedVersion: number) =>
      call(SOMU, 'PUT', `/api/bulletin/${post.id}`, { title, body: '', important: false, departments: [], startsOn: null, endsOn: null, expectedVersion, announce });
    expect((await fix('合成の今日のお知らせ（誤字）', false, 1)).status).toBe(200);
    expect((await fix('合成の今日のお知らせ（訂正）', true, 2)).status).toBe(200);
    await settle();
    expect(delivered.map((d) => d.message.body)).toEqual(['合成の今日のお知らせ', '合成の今日のお知らせ（訂正）']);
  });

  it('never rejects a notice handed over without waiting, even when the store cannot be used', async () => {
    const closed = new PushStore(path.join(dir, 'closed'));
    const { service } = fakePushService(closed, devices);
    closed.close();
    await expect(service.notify(['u-somu'], 'bulletin', { title: '合成', body: '合成', url: '/', tag: 't' })).resolves.toEqual({ sent: 0, failed: 0 });
  });

  it('refuses a malformed choice of kinds', async () => {
    await build();
    expect((await call(SOMU, 'PUT', '/api/push/prefs', { prefs: { bulletin: false } })).status).toBe(400);
    expect((await call(SOMU, 'PUT', '/api/push/prefs', { prefs: { mail_approval: true, line: true, bulletin: true, tasks: true } })).status).toBe(400);
  });
});
