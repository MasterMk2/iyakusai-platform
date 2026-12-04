import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SiteEditorScopeRule } from '../../src/shared/site-editor.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp, SESSION_COOKIE } from '../../src/server/http/app.js';
import { SiteEditorAccessStore } from '../../src/server/site-editor/access.js';
import type { SiteEditorConfig } from '../../src/server/site-editor/config.js';
import { ADMIN, seedState, TEST_HOST } from '../helpers.js';

// Splitting the editing by kind of thing (2026-11-30, 編集の分担 G8) over HTTP, with a stand-in for WebGenEngine's
// server. site-editor.json turns the split on (`scopes: true`); the last part has it off. Synthetic people,
// departments and pages only.

const WRITER = 'u-scope-writer'; // the whole site's writer (合成丙課)
const PUBLISHER = 'u-scope-publisher'; // the whole site's publisher, by name
const PLANNER = 'u-scope-planner'; // 合成甲部: in no whole-site list
const LIAISON = 'u-scope-liaison'; // 合成乙課: in no whole-site list
const OUTSIDER = 'u-scope-outsider';
const KEY = Buffer.from('b8'.repeat(32), 'hex');
const NOW = Date.parse('2026-11-30T10:00:00.000Z');
const CONFIG: SiteEditorConfig = {
  upstream: 'http://wge.invalid:8080',
  key: KEY,
  siteUrl: 'https://site.example.invalid/',
  editors: { everyone: false, departments: ['合成丙課'], userIds: [] },
  publishers: { departments: [], userIds: [PUBLISHER] },
  scopes: true,
};
const rule = (writers: string[], publishers: string[] = []): SiteEditorScopeRule => ({ editors: { everyone: false, departments: writers, userIds: [] }, publishers: { departments: publishers, userIds: [] } });

interface Seen {
  method: string;
  path: string;
  actor: string;
}
let seen: Seen[];
/** The editor's lists as a site with a blog gives them: a post, two site pages (one deleted). */
let pagesList: unknown;
let deletedList: unknown;
let listFails: boolean;
const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const p = String(input).replace(CONFIG.upstream, '');
  seen.push({ method: init?.method ?? 'GET', path: p, actor: (init?.headers as Record<string, string>)['x-svc-actor'] ?? '' });
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });
  if (p === '/api/pages' || p === '/api/deleted-pages') {
    if (listFails) return json({ wge: 1, ok: false }, 500);
    return json(p === '/api/pages' ? pagesList : deletedList);
  }
  // Next year's edition (2026-12-04): its own list, where "about" is a post.
  if (p === '/e/2027/api/pages') return json({ wge: 1, ok: true, pages: [{ id: 'about', kind: 'post', date: '2027-01-10' }], sitePages: [{ id: 'top', kind: 'page', path: '' }], parts: [] });
  return json({ wge: 1, ok: true });
}) as typeof fetch;

let dir: string;
let app: FastifyInstance;
let store: SiteEditorAccessStore;

async function build(config: SiteEditorConfig = CONFIG) {
  const seed = await seedState();
  seed.users.push(
    { id: WRITER, displayName: '合成 書く', roleLabel: '合成丙課', email: 'writer@example.invalid', canManageAccess: false },
    { id: PUBLISHER, displayName: '合成 公開', roleLabel: '合成戊部', email: 'publisher@example.invalid', canManageAccess: false },
    { id: PLANNER, displayName: '合成 甲', roleLabel: '合成甲部', email: 'planner@example.invalid', canManageAccess: false },
    { id: LIAISON, displayName: '合成 乙', roleLabel: '合成乙課', email: 'liaison@example.invalid', canManageAccess: false },
    { id: OUTSIDER, displayName: '合成 外', roleLabel: '合成丁部', email: 'outsider@example.invalid', canManageAccess: false },
  );
  app = await buildApp({ store: new StateStore(seed, null), listenPort: 5178, clock: () => new Date(NOW).toISOString(), siteEditor: { config, fetch: fakeFetch, access: store } });
}

/** A saved choice with these kinds of their own (the whole site's rule as in site-editor.json). */
function save(scopes: Record<string, SiteEditorScopeRule>) {
  writeFileSync(path.join(dir, 'site-editor-access.json'), JSON.stringify({ editors: CONFIG.editors, publishers: CONFIG.publishers, scopes, updatedAt: '2026-11-30T00:00:00.000Z', updatedBy: ADMIN, version: 2 }));
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function call(userId: string | null, method: 'GET' | 'POST' | 'PUT', url: string, body?: unknown): Promise<{ status: number; json: any }> {
  const res = await app.inject({
    method,
    url,
    headers: {
      host: TEST_HOST,
      ...(method !== 'GET' ? { origin: `http://${TEST_HOST}`, 'content-type': 'application/json', 'x-wge-request': '1', 'x-smm-csrf': '1' } : {}),
      ...(userId ? { cookie: `${SESSION_COOKIE}=${userId}` } : {}),
    },
    ...(body !== undefined ? { payload: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
  });
  let json: unknown = null;
  try {
    json = res.json();
  } catch {
    // not JSON
  }
  return { status: res.statusCode, json };
}
const post = (who: string, url: string, body: unknown = { revision: 1 }) => call(who, 'POST', url, body);
const lists = () => seen.filter((s) => s.method === 'GET' && (s.path === '/api/pages' || s.path === '/api/deleted-pages')).map((s) => s.path);

beforeEach(async () => {
  seen = [];
  listFails = false;
  pagesList = { wge: 1, ok: true, pages: [{ id: '20261130-a1b2', kind: 'post' }], sitePages: [{ id: 'top', kind: 'page', path: '' }, { id: 'about', kind: 'page', path: 'about' }], parts: [{ id: 'part-header' }] };
  deletedList = { wge: 1, ok: true, pages: [{ id: '20261101-dead' }], sitePages: [{ id: 'old-page' }] };
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-site-scopes-'));
  store = new SiteEditorAccessStore(path.join(dir, 'site-editor-access.json'));
});
afterEach(async () => {
  await app?.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('a data type of its own', () => {
  beforeEach(async () => {
    save({ 'type:exhibitor': { ...rule(['合成甲部'], ['合成甲部']), label: '合成の出展' }, 'type:sponsor': rule(['合成乙課']) });
    await build();
  });

  it('is written and published by those it names, and by access administrators; its kind is told by the id alone', async () => {
    for (const action of ['load', 'draft', 'publish', 'undo-publish', 'delete', 'restore']) expect((await post(PLANNER, `/site-editor/api/pages/data-exhibitor-chorus/${action}`)).status, action).toBe(200);
    expect((await call(PLANNER, 'GET', '/site-editor/api/pages/data-exhibitor-chorus/versions')).status).toBe(200);
    expect((await post(ADMIN, '/site-editor/api/pages/data-exhibitor-chorus/publish')).status).toBe(200);
    expect(lists()).toEqual([]);
    expect(seen.map((s) => s.actor)).toEqual([...Array(7).fill(PLANNER), ADMIN]);
  });

  it('follows its own rule only: the whole site\'s writer and publisher are refused, in words that name it', async () => {
    for (const who of [WRITER, PUBLISHER]) {
      const refused = await post(who, '/site-editor/api/pages/data-exhibitor-chorus/draft');
      expect(refused.status, who).toBe(403);
      expect(refused.json).toEqual({ wge: 1, ok: false, reason: 'forbidden', message: 'この「合成の出展」の件は、合成甲部の人と権限管理者だけが直せます。必要なときは権限管理者に頼んでください。' });
    }
    // A type with no name kept is called by its id; one who writes it but may not publish it is told so.
    expect((await post(LIAISON, '/site-editor/api/pages/data-sponsor-a/draft')).status).toBe(200);
    expect((await post(LIAISON, '/site-editor/api/pages/data-sponsor-a/publish')).json.message).toBe('この「sponsor」の件の公開（非公開に戻すことも）ができるのは、権限管理者だけです。書いた内容は下書きとして保存されています。');
    expect((await post(PLANNER, '/site-editor/api/pages/data-sponsor-a/draft')).status).toBe(403);
    // A type without a rule of its own follows the whole site's.
    expect((await post(WRITER, '/site-editor/api/pages/data-stall-b/draft')).status).toBe(200);
    expect((await post(PLANNER, '/site-editor/api/pages/data-stall-b/draft')).json.message).toBe('Webサイトを編集する権限がありません。権限管理者に依頼してください。');
    expect(seen.map((s) => `${s.method} ${s.path}`)).toEqual(['POST /api/pages/data-sponsor-a/draft', 'POST /api/pages/data-stall-b/draft']);
  });

  it('opens the editor, its lists and pictures to a person named in a kind only, and nothing more', async () => {
    for (const [method, url] of [
      ['GET', '/site-editor/editor/posts.html'],
      ['GET', '/site-editor/editor/entries.mjs'],
      ['GET', '/site-editor/api/ping'],
      ['GET', '/site-editor/api/pages'],
      ['GET', '/site-editor/api/deleted-pages'],
      ['POST', '/site-editor/api/media'],
    ] as const) {
      expect((await call(PLANNER, method, url, method === 'POST' ? {} : undefined)).status, url).toBe(200);
    }
    expect((await call(OUTSIDER, 'GET', '/site-editor/api/ping')).status).toBe(403);
    // The plugins stay the access administrators'.
    expect((await call(PLANNER, 'GET', '/site-editor/api/plugins')).json).toMatchObject({ reason: 'forbidden', message: expect.stringContaining('権限管理者だけ') });
    // The tab: the editor opens for them, the posts are not theirs.
    expect((await call(PLANNER, 'GET', '/api/site-editor/meta')).json).toEqual({ enabled: true, canEdit: true, canPublish: false, canAdminister: false, editorUrl: '/site-editor/editor/posts.html', siteUrl: 'https://site.example.invalid/', canEditPosts: false, canEditPages: false });
    expect((await call(WRITER, 'GET', '/api/site-editor/meta')).json).toMatchObject({ canEdit: true, canPublish: false, canEditPosts: true });
    expect((await call(OUTSIDER, 'GET', '/api/site-editor/meta')).json).toMatchObject({ canEdit: false, canEditPosts: false, editorUrl: null });
  });
});

describe('the shared parts of their own', () => {
  it('are written by those named and published by nobody else than access administrators', async () => {
    save({ parts: rule(['合成甲部']) });
    await build();
    expect((await post(PLANNER, '/site-editor/api/pages/part-header/draft')).status).toBe(200);
    expect((await post(PLANNER, '/site-editor/api/pages/part-footer-en/load')).status).toBe(200);
    expect((await post(PLANNER, '/site-editor/api/pages/part-header/publish')).json.message).toBe('この共通の部分（ヘッダー・フッター）の公開（非公開に戻すことも）ができるのは、権限管理者だけです。書いた内容は下書きとして保存されています。');
    expect((await post(PUBLISHER, '/site-editor/api/pages/part-header/publish')).json.message).toContain('この共通の部分（ヘッダー・フッター）は、合成甲部の人と権限管理者だけが直せます。');
    expect((await post(ADMIN, '/site-editor/api/pages/part-header/publish')).status).toBe(200);
    expect(lists()).toEqual([]);
  });
});

describe('posts and the site\'s pages', () => {
  beforeEach(async () => {
    save({ pages: rule(['合成甲部'], ['合成甲部']) });
    await build();
  });

  it('tells the tab who writes the site\'s pages and who the posts (2026-12-03)', async () => {
    expect((await call(PLANNER, 'GET', '/api/site-editor/meta')).json).toMatchObject({ canEdit: true, canEditPosts: false, canEditPages: true, canPublish: false });
    expect((await call(WRITER, 'GET', '/api/site-editor/meta')).json).toMatchObject({ canEdit: true, canEditPosts: true, canEditPages: false });
    expect((await call(ADMIN, 'GET', '/api/site-editor/meta')).json).toMatchObject({ canEditPosts: true, canEditPages: true, canPublish: true });
  });

  it('asks the editor\'s list once when the two kinds would answer differently, and follows what it says', async () => {
    // A site's page: 合成甲部 writes it, the whole site's writer does not.
    expect((await post(PLANNER, '/site-editor/api/pages/about/draft')).status).toBe(200);
    expect(seen.map((s) => `${s.method} ${s.path} ${s.actor}`)).toEqual([`GET /api/pages ${PLANNER}`, `POST /api/pages/about/draft ${PLANNER}`]);
    seen = [];
    expect((await post(WRITER, '/site-editor/api/pages/about/draft')).json.message).toBe('このページは、合成甲部の人と権限管理者だけが直せます。必要なときは権限管理者に頼んでください。');
    expect(seen.map((s) => s.path)).toEqual(['/api/pages']);
    // A post: the whole site's rule.
    seen = [];
    expect((await post(WRITER, '/site-editor/api/pages/20261130-a1b2/draft')).status).toBe(200);
    expect((await post(PLANNER, '/site-editor/api/pages/20261130-a1b2/draft')).json.message).toBe('Webサイトを編集する権限がありません。権限管理者に依頼してください。');
    expect((await post(PUBLISHER, '/site-editor/api/pages/20261130-a1b2/publish')).status).toBe(200);
    expect((await post(PUBLISHER, '/site-editor/api/pages/about/publish')).json.message).toContain('このページは、合成甲部の人と権限管理者だけが直せます。');
    expect((await post(PLANNER, '/site-editor/api/pages/about/publish')).status).toBe(200);
    expect(lists()).toEqual(['/api/pages', '/api/pages', '/api/pages', '/api/pages', '/api/pages']);
  });

  it('asks nothing more when both kinds answer the same: the access administrators, and the top page', async () => {
    expect((await post(ADMIN, '/site-editor/api/pages/about/publish')).status).toBe(200);
    expect((await post(PLANNER, '/site-editor/api/pages/top/load', {})).status).toBe(200);
    expect((await post(WRITER, '/site-editor/api/pages/top/load', {})).json.message).toContain('このページは');
    expect((await call(OUTSIDER, 'POST', '/site-editor/api/pages/about/draft', {})).json.message).toBe('Webサイトを編集する権限がありません。権限管理者に依頼してください。');
    expect(lists()).toEqual([]);
  });

  it('tells a page made now by what it is made with: a path is a site\'s page, a date a post', async () => {
    const make = (who: string, meta: unknown) => post(who, '/site-editor/api/pages/new-one/load', { initialSource: '', meta });
    expect((await make(PLANNER, { title: '合成', path: 'new-one' })).status).toBe(200);
    expect((await make(PLANNER, { title: '合成', path: null })).status).toBe(200);
    expect((await make(PLANNER, { title: '合成', date: '2026-11-30' })).status).toBe(403);
    expect((await make(WRITER, { title: '合成', date: '2026-11-30' })).status).toBe(200);
    expect((await make(WRITER, { title: '合成', path: 'new-one' })).json.message).toContain('このページは');
    // Saying neither (or not JSON): only a person let into both kinds.
    expect((await make(PLANNER, null)).status).toBe(403);
    expect((await make(WRITER, null)).status).toBe(403);
    expect((await post(WRITER, '/site-editor/api/pages/new-one/load', 'not json')).status).toBe(403);
    // An id the list does not have, on a save: the same.
    expect((await post(WRITER, '/site-editor/api/pages/elsewhere/draft', {})).status).toBe(403);
    // A page the list has is told by the list, whatever the body says.
    expect((await post(WRITER, '/site-editor/api/pages/about/load', { initialSource: '', meta: { title: '合成', date: '2026-11-30' } })).status).toBe(403);
  });

  it('tells a deleted one by the list of deleted pages, to restore it', async () => {
    expect((await post(PLANNER, '/site-editor/api/pages/old-page/restore', {})).status).toBe(200);
    expect((await post(WRITER, '/site-editor/api/pages/old-page/restore', {})).status).toBe(403);
    expect((await post(WRITER, '/site-editor/api/pages/20261101-dead/restore', {})).status).toBe(200);
    expect(lists()).toEqual(['/api/deleted-pages', '/api/deleted-pages', '/api/deleted-pages']);
  });

  it('says the editor\'s server is unreachable when its list cannot be read, and sends nothing on', async () => {
    listFails = true;
    const res = await post(WRITER, '/site-editor/api/pages/about/draft');
    expect(res.status).toBe(502);
    expect(res.json).toMatchObject({ wge: 1, ok: false, reason: 'unavailable' });
    expect(seen.map((s) => s.path)).toEqual(['/api/pages']);
  });

  it("asks the page's own edition's list (2026-12-04): a page of next year's site by next year's list", async () => {
    // In the live site "about" is a site's page; in the edition 2027 it is a post.
    expect((await post(PLANNER, '/site-editor/e/2027/api/pages/about/draft')).status).toBe(403);
    expect((await post(WRITER, '/site-editor/e/2027/api/pages/about/draft')).status).toBe(200);
    expect(seen.map((s) => `${s.method} ${s.path}`)).toEqual(['GET /e/2027/api/pages', 'GET /e/2027/api/pages', 'POST /e/2027/api/pages/about/draft']);
    // The same rule as the live site's: the site's pages' own publishers publish next year's pages too.
    seen = [];
    expect((await post(PLANNER, '/site-editor/e/2027/api/pages/top/publish')).status).toBe(200);
    expect((await post(WRITER, '/site-editor/e/2027/api/pages/top/publish')).status).toBe(403);
    expect(seen.map((s) => s.path)).toEqual(['/e/2027/api/pages/top/publish']);
  });

  it('tells posts from pages in the other forms of the editor\'s server too', async () => {
    // A site alone: its pages have a path. A blog alone: no path, with parts.
    pagesList = { wge: 1, ok: true, pages: [{ id: 'about', path: 'about' }], parts: [] };
    expect((await post(PLANNER, '/site-editor/api/pages/about/draft')).status).toBe(200);
    pagesList = { wge: 1, ok: true, pages: [{ id: '20261130-a1b2', date: '2026-11-30' }], parts: [] };
    expect((await post(PLANNER, '/site-editor/api/pages/20261130-a1b2/draft')).status).toBe(403);
    expect((await post(WRITER, '/site-editor/api/pages/20261130-a1b2/draft')).status).toBe(200);
    // Their deleted pages say neither: a person let into both kinds only.
    deletedList = { wge: 1, ok: true, pages: [{ id: 'gone' }] };
    expect((await post(WRITER, '/site-editor/api/pages/gone/restore', {})).status).toBe(403);
  });
});

describe('choosing the kinds on the screen (access administrators)', () => {
  const put = (who: string, body: unknown) => call(who, 'PUT', '/api/site-editor/access', body);
  const whole = { editors: CONFIG.editors, publishers: CONFIG.publishers };

  beforeEach(async () => {
    await build();
  });

  it('saves the kinds with the whole site\'s rule, keeps them when a save leaves them out, and takes them away with {}', async () => {
    const first = await put(ADMIN, { ...whole, scopes: { 'type:exhibitor': { ...rule(['合成甲部'], ['合成甲部']), label: '合成の出展' }, posts: { ...rule([], []), label: '無視される' } }, expectedVersion: 0 });
    expect(first.status).toBe(200);
    expect(first.json.access.scopes).toEqual({ 'type:exhibitor': { ...rule(['合成甲部'], ['合成甲部']), label: '合成の出展' }, posts: rule([], []) });
    expect((await post(PLANNER, '/site-editor/api/pages/data-exhibitor-a/draft')).status).toBe(200);
    // A screen from before the kinds saves the whole site's rule only: the kinds stay.
    const second = await put(ADMIN, { ...whole, editors: { everyone: true, departments: [], userIds: [] }, expectedVersion: 1 });
    expect(second.json.access).toMatchObject({ version: 2, editors: { everyone: true }, scopes: { 'type:exhibitor': expect.any(Object) } });
    const third = await put(ADMIN, { ...whole, scopes: {}, expectedVersion: 2 });
    expect(third.json.access.scopes).toBeUndefined();
    // Without kinds the file is as it was before them.
    expect(Object.keys(JSON.parse(readFileSync(path.join(dir, 'site-editor-access.json'), 'utf8'))).sort()).toEqual(['editors', 'publishers', 'updatedAt', 'updatedBy', 'version']);
  });

  it('refuses kinds that do not exist, too many kinds or other items (400), unknown departments and people (422), and anyone else', async () => {
    for (const scope of ['type:Exhibitor', 'type:', 'type:a-b', 'others', 'type:abcdefghijklmnopq']) {
      expect((await put(ADMIN, { ...whole, scopes: { [scope]: rule([]) }, expectedVersion: 0 })).status, scope).toBe(400);
    }
    expect((await put(ADMIN, { ...whole, scopes: { pages: rule(['存在しない部局']) }, expectedVersion: 0 })).status).toBe(422);
    expect((await put(ADMIN, { ...whole, scopes: { pages: { ...rule([]), editors: { everyone: false, departments: [], userIds: ['u-nobody'] } } }, expectedVersion: 0 })).status).toBe(422);
    const many = Object.fromEntries(Array.from({ length: 41 }, (_, i) => [`type:t${i}`, rule([])]));
    expect((await put(ADMIN, { ...whole, scopes: many, expectedVersion: 0 })).status).toBe(400);
    expect((await put(ADMIN, { ...whole, scopes: { pages: { ...rule([]), extra: true } }, expectedVersion: 0 })).status).toBe(400);
    expect((await put(PLANNER, { ...whole, scopes: {}, expectedVersion: 0 })).status).toBe(403);
    expect((await call(ADMIN, 'GET', '/api/site-editor/access')).json.access.version).toBe(0);
  });
});

describe('a kept file with a kind that is not in its shape', () => {
  it('keeps that kind for access administrators only, and leaves out names that are not kinds', async () => {
    writeFileSync(
      path.join(dir, 'site-editor-access.json'),
      JSON.stringify({ editors: { everyone: true, departments: [], userIds: [] }, publishers: CONFIG.publishers, scopes: { pages: { editors: 'everyone' }, nonsense: rule([]) }, updatedAt: '', updatedBy: ADMIN, version: 4 }),
    );
    await build();
    expect((await post(WRITER, '/site-editor/api/pages/top/load', {})).status).toBe(403);
    expect((await post(ADMIN, '/site-editor/api/pages/top/load', {})).status).toBe(200);
    expect((await post(WRITER, '/site-editor/api/pages/part-header/load', {})).status).toBe(200);
    expect(Object.keys((await call(ADMIN, 'GET', '/api/site-editor/access')).json.access.scopes)).toEqual(['pages']);
  });
});

describe('with the split off in site-editor.json (no `scopes`, or false)', () => {
  const OFF: SiteEditorConfig = { ...CONFIG, scopes: false };
  const kept = { 'type:exhibitor': { ...rule(['合成甲部'], ['合成甲部']), label: '合成の出展' }, pages: rule(['合成甲部']) };
  const whole = { editors: CONFIG.editors, publishers: CONFIG.publishers };

  it("lets kinds kept in the file do nothing: the whole site's rule for everything, asking nothing more", async () => {
    save(kept);
    const absent: SiteEditorConfig = { upstream: CONFIG.upstream, key: CONFIG.key, siteUrl: CONFIG.siteUrl, editors: CONFIG.editors, publishers: CONFIG.publishers };
    for (const config of [OFF, absent]) {
      await app?.close();
      seen = [];
      await build(config);
      expect((await post(PLANNER, '/site-editor/api/pages/data-exhibitor-a/draft')).json.message).toBe('Webサイトを編集する権限がありません。権限管理者に依頼してください。');
      expect((await post(WRITER, '/site-editor/api/pages/data-exhibitor-a/draft')).status).toBe(200);
      expect((await post(WRITER, '/site-editor/api/pages/about/draft')).status).toBe(200);
      expect((await post(PLANNER, '/site-editor/api/pages/about/draft')).status).toBe(403);
      expect(lists()).toEqual([]);
      expect((await call(PLANNER, 'GET', '/api/site-editor/meta')).json).toEqual({ enabled: true, canEdit: false, canPublish: false, canAdminister: false, editorUrl: null, siteUrl: null });
      expect((await call(WRITER, 'GET', '/api/site-editor/meta')).json).toEqual({ enabled: true, canEdit: true, canPublish: false, canAdminister: false, editorUrl: '/site-editor/editor/posts.html', siteUrl: 'https://site.example.invalid/' });
      const access = (await call(ADMIN, 'GET', '/api/site-editor/access')).json;
      expect(Object.keys(access).sort()).toEqual(['access', 'choices']);
      expect(Object.keys(access.access).sort()).toEqual(['editors', 'publishers', 'updatedAt', 'updatedByName', 'version']);
    }
  });

  it('refuses a save with kinds (409), keeps the kinds in the file on a save without them, and they apply once it is on', async () => {
    save(kept);
    await build(OFF);
    const refused = await call(ADMIN, 'PUT', '/api/site-editor/access', { ...whole, scopes: {}, expectedVersion: 2 });
    expect(refused.status).toBe(409);
    expect(refused.json.message).toContain('このサーバーでは、範囲ごとに分けられません');
    const saved = await call(ADMIN, 'PUT', '/api/site-editor/access', { ...whole, editors: { everyone: true, departments: [], userIds: [] }, expectedVersion: 2 });
    expect(saved.status).toBe(200);
    expect(saved.json.access.scopes).toBeUndefined();
    expect(JSON.parse(readFileSync(path.join(dir, 'site-editor-access.json'), 'utf8')).scopes).toEqual(kept);
    // Turned on: the kinds kept apply, and the screen is told it may split.
    await app.close();
    await build();
    expect((await post(PLANNER, '/site-editor/api/pages/data-exhibitor-a/draft')).status).toBe(200);
    const access = (await call(ADMIN, 'GET', '/api/site-editor/access')).json;
    expect(access.scopesEnabled).toBe(true);
    expect(Object.keys(access.access.scopes).sort()).toEqual(['pages', 'type:exhibitor']);
  });
});
