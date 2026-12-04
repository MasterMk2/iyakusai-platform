import { createHash, createHmac } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp, SESSION_COOKIE } from '../../src/server/http/app.js';
import type { SiteEditorConfig } from '../../src/server/site-editor/config.js';
import { SITE_EDITOR_TIMEOUTS } from '../../src/server/site-editor/routes.js';
import { canonicalStringForBodyHash } from '../../src/server/tasks/signing.js';
import { ADMIN, seedState, TEST_HOST, TEST_PORT } from '../helpers.js';

// Managing the site's editions over HTTP (2026-12-05, 来年のWebサイト「システム内で完結」v1 §3, §4.1): making one, its
// settings, theme and data types, taking one off, the look of a switch, the switch, taking it back, and the design of
// an edition. Access administrators only; the writes waited for longer (300 s) than the rest (20 s). A stand-in for
// WebGenEngine's server; synthetic people only.

const WRITER = 'u-manage-writer';
const PUBLISHER = 'u-manage-publisher';
const OUTSIDER = 'u-manage-outsider';
const KEY = Buffer.from('d9'.repeat(32), 'hex');
const NOW = Date.parse('2026-12-05T10:00:00.000Z');
const CONFIG: SiteEditorConfig = {
  upstream: 'http://wge.invalid:8080',
  key: KEY,
  siteUrl: 'https://site.example.invalid/',
  editors: { everyone: false, departments: ['合成広報課'], userIds: [] },
  publishers: { departments: [], userIds: [PUBLISHER] },
};
const MANAGE_SAID = '年のサイトの管理（作る・設定・入れ替えなど）、書体のデザイン、プラグインを使えるのは、権限管理者だけです。必要なときは権限管理者に頼んでください。';

// Every way of managing, with whether the app waits long for it: the writes the editor's server runs on to the end (v1
// §3.7), the look of a switch and publishing the design or taking it back (every page written again).
const WAYS: [method: 'GET' | 'POST', url: string, slow: boolean][] = [
  ['POST', '/site-editor/api/editions', true],
  ['POST', '/site-editor/api/editions/undo-switch', true],
  ['GET', '/site-editor/api/editions/2027/settings', false],
  ['POST', '/site-editor/api/editions/2027/settings', true],
  ['GET', '/site-editor/api/editions/2027/theme', false],
  ['POST', '/site-editor/api/editions/2027/theme', true],
  ['GET', '/site-editor/api/editions/2027/types', false],
  ['POST', '/site-editor/api/editions/2027/types', true],
  ['POST', '/site-editor/api/editions/2027/remove', true],
  ['POST', '/site-editor/api/editions/2027/switch/preview', true],
  ['POST', '/site-editor/api/editions/2027/switch', true],
  ['GET', '/site-editor/api/design', false],
  ['POST', '/site-editor/api/design/draft', false],
  ['POST', '/site-editor/api/design/publish', true],
  ['POST', '/site-editor/api/design/undo-publish', true],
  ['GET', '/site-editor/e/2027/api/design', false],
  ['POST', '/site-editor/e/2027/api/design/draft', false],
  ['POST', '/site-editor/e/2026-thanks/api/design/publish', true],
  ['POST', '/site-editor/e/2027/api/design/undo-publish', true],
];

interface Seen {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: Buffer;
}
let seen: Seen[];
let answer: [number, string];
let app: FastifyInstance | null = null;

const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const headers = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
  seen.push({ url: String(input).replace(CONFIG.upstream, ''), method: init?.method ?? 'GET', headers, body: init?.body ? Buffer.from(init.body as Uint8Array) : Buffer.alloc(0) });
  return new Response(answer[1], { status: answer[0], headers: { 'content-type': 'application/json; charset=utf-8' } });
}) as typeof fetch;

async function start(fetcher: typeof fetch = fakeFetch, timeouts?: { normal: number; slow: number }) {
  seen = [];
  answer = [200, '{"wge":1,"ok":true}'];
  const seed = await seedState();
  seed.users.push(
    { id: WRITER, displayName: '合成 編集', roleLabel: '合成広報課', email: 'writer@example.invalid', canManageAccess: false },
    { id: PUBLISHER, displayName: '合成 公開', roleLabel: '合成広報課', email: 'publisher@example.invalid', canManageAccess: false },
    { id: OUTSIDER, displayName: '合成 外', roleLabel: '合成内務部', email: 'outsider@example.invalid', canManageAccess: false },
  );
  app = await buildApp({ store: new StateStore(seed, null), listenPort: TEST_PORT, clock: () => new Date(NOW).toISOString(), siteEditor: { config: CONFIG, fetch: fetcher, ...(timeouts ? { timeouts } : {}) } });
}
afterEach(async () => {
  await app?.close();
  app = null;
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function call(userId: string | null, method: 'GET' | 'POST', url: string, body?: string): Promise<{ status: number; json: any; text: string }> {
  const res = await app!.inject({
    method,
    url,
    headers: {
      host: TEST_HOST,
      ...(method !== 'GET' ? { origin: `http://${TEST_HOST}`, 'content-type': 'application/json', 'x-wge-request': '1' } : {}),
      ...(userId ? { cookie: `${SESSION_COOKIE}=${userId}` } : {}),
    },
    ...(body !== undefined ? { payload: body } : {}),
  });
  let json: unknown = null;
  try {
    json = res.json();
  } catch {
    // not JSON
  }
  return { status: res.statusCode, json, text: res.body };
}

function signedRight(s: Seen): boolean {
  const bodyHash = createHash('sha256').update(s.body).digest('hex');
  const canonical = canonicalStringForBodyHash({ client: s.headers['x-svc-client']!, method: s.method, path: s.url, timestamp: s.headers['x-svc-timestamp']!, nonce: s.headers['x-svc-nonce']!, actor: s.headers['x-svc-actor'] ?? '' }, bodyHash);
  return createHmac('sha256', KEY).update(canonical, 'utf8').digest('hex') === s.headers['x-svc-signature'];
}

describe('managing the editions (/site-editor/api/editions/…, …/api/design)', () => {
  it("pass on for an access administrator to the editor's server's same path, signed, with the body and the editor's header", async () => {
    await start();
    for (const [method, url] of WAYS) {
      const body = method === 'POST' ? `{"case":${JSON.stringify(url)}}` : undefined;
      expect((await call(ADMIN, method, url, body)).status, `${method} ${url}`).toBe(200);
    }
    expect(seen.map((s) => `${s.method} ${s.url}`)).toEqual(WAYS.map(([method, url]) => `${method} ${url.replace('/site-editor', '')}`));
    expect(seen.every(signedRight)).toBe(true);
    expect(seen.every((s) => s.headers['x-svc-actor'] === ADMIN)).toBe(true);
    for (const s of seen.filter((x) => x.method === 'POST')) {
      expect(s.headers['content-type']).toBe('application/json');
      expect(s.headers['x-wge-request']).toBe('1');
      expect(JSON.parse(s.body.toString('utf8')).case).toBe(`/site-editor${s.url}`);
    }
    // Never a cookie of the person.
    expect(seen.some((s) => 'cookie' in s.headers)).toBe(false);
  });

  it('refuse everyone else before anything goes on: writers and publishers as for the plugins, others as for the editor', async () => {
    await start();
    for (const [method, url] of WAYS) {
      const body = method === 'POST' ? '{}' : undefined;
      for (const who of [WRITER, PUBLISHER]) {
        const res = await call(who, method, url, body);
        expect(res.status, `${who} ${method} ${url}`).toBe(403);
        expect(res.json, `${who} ${method} ${url}`).toEqual({ wge: 1, ok: false, reason: 'forbidden', message: MANAGE_SAID });
      }
      const outsider = await call(OUTSIDER, method, url, body);
      expect(outsider.status).toBe(403);
      expect(outsider.json.message).toBe('Webサイトを編集する権限がありません。権限管理者に依頼してください。');
      expect((await call(null, method, url, body)).json).toMatchObject({ wge: 1, ok: false, reason: 'unauthenticated' });
    }
    expect(seen).toHaveLength(0);
  });

  it('let through only their own shapes and methods', async () => {
    await start();
    for (const [method, url] of [
      ['GET', '/site-editor/api/editions/2027/remove'],
      ['GET', '/site-editor/api/editions/2027/switch'],
      ['GET', '/site-editor/api/editions/2027/switch/preview'],
      ['GET', '/site-editor/api/editions/undo-switch'],
      ['POST', '/site-editor/api/editions/2027/plugins'],
      ['POST', '/site-editor/api/editions/2027/switch/preview/x'],
      ['POST', '/site-editor/api/editions/Bad/settings'],
      ['POST', '/site-editor/api/editions/-x/theme'],
      ['GET', '/site-editor/api/editions/2027/settings?x=1'],
      ['GET', '/site-editor/api/editions/20.27/settings'],
      ['GET', '/site-editor/e/2027/api/editions/2027/settings'],
      ['POST', '/site-editor/e/2027/api/editions'],
      ['POST', '/site-editor/api/design'],
      ['POST', '/site-editor/api/design/delete'],
      ['GET', '/site-editor/api/design/draft'],
      ['GET', '/site-editor/e/Bad/api/design'],
    ] as const) {
      expect((await call(ADMIN, method, url, method === 'POST' ? '{}' : undefined)).status, `${method} ${url}`).toBe(404);
    }
    expect(seen).toHaveLength(0);
  });

  it("pass the editor's server's answers and reasons as they are", async () => {
    await start();
    for (const [status, body] of [
      [409, { wge: 1, ok: false, reason: 'theme-changed' }],
      [422, { wge: 1, ok: false, reason: 'theme-invalid', key: 'color.primary', message: '使えない値です' }],
      [409, { wge: 1, ok: false, reason: 'not-ready', ready: false, problems: [{ reason: 'post-decision', ids: ['20270101-a1b2'] }] }],
      [500, { wge: 1, ok: false, reason: 'switch-failed', recovered: true, errors: [], backups: { 2026: 'b1', 2027: 'b2' } }],
      [404, { wge: 1, ok: false, reason: 'edition-unknown' }],
      [200, { wge: 1, ok: true, editions: [], removedTo: 'editions-removed/2027-20261205T100000Z' }],
    ] as const) {
      answer = [status, JSON.stringify(body)];
      const res = await call(ADMIN, 'POST', '/site-editor/api/editions/2027/switch', '{}');
      expect(res.status).toBe(status);
      expect(res.json).toEqual(body);
    }
  });

  it("leave the editor's design page to the editor's files, as before (its ways are what is guarded)", async () => {
    await start();
    expect((await call(WRITER, 'GET', '/site-editor/e/2027/editor/design.html')).status).toBe(200);
    expect((await call(WRITER, 'GET', '/site-editor/editor/design.mjs')).status).toBe(200);
    expect(seen.map((s) => s.url)).toEqual(['/e/2027/editor/design.html', '/editor/design.mjs']);
  });
});

describe("how long the app waits for the editor's server", () => {
  it('is 20 s for most paths and 300 s for the long ones', () => {
    expect(SITE_EDITOR_TIMEOUTS).toEqual({ normal: 20_000, slow: 300_000 });
  });

  it('lets a slow write take longer than any other path may', async () => {
    // The editor's server answers after 300 ms, unless the app has stopped waiting by then.
    const late = (async (input: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: String(input).replace(CONFIG.upstream, ''), method: init?.method ?? 'GET', headers: {}, body: Buffer.alloc(0) });
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 300);
        init?.signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(init.signal!.reason);
        });
      });
      return new Response('{"wge":1,"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    await start(late, { normal: 100, slow: 2000 });
    for (const [method, url, slow] of WAYS) {
      const res = await call(ADMIN, method, url, method === 'POST' ? '{}' : undefined);
      if (slow) expect(res.status, `${method} ${url}`).toBe(200);
      else expect(res.json, `${method} ${url}`).toMatchObject({ wge: 1, ok: false, reason: 'unavailable' });
    }
    // The editor's own ways keep the short wait.
    expect((await call(WRITER, 'GET', '/site-editor/api/pages')).json).toMatchObject({ reason: 'unavailable' });
    expect((await call(ADMIN, 'POST', '/site-editor/api/plugins/collection-filter/enable', '{}')).json).toMatchObject({ reason: 'unavailable' });
  });
});
