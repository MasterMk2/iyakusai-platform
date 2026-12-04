import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp, SESSION_COOKIE } from '../../src/server/http/app.js';
import { SiteEditorAccessStore } from '../../src/server/site-editor/access.js';
import type { SiteEditorConfig } from '../../src/server/site-editor/config.js';
import { ADMIN, seedState, TEST_HOST } from '../helpers.js';

// The website editor's relay without kinds of their own (2026-11-30, 編集の分担 G8): every path for every kind of
// person gives the answer it gave before the split, and the editor's server is asked exactly what it was asked before
// (one request per request let through, none for one refused). Four ways to have no kinds that apply: no saved choice,
// a saved choice from before (no `scopes`), a saved choice with `scopes: {}`, and kinds kept in the file while
// site-editor.json does not turn the split on. Synthetic people and pages only.
// MATRIX_OUT=<file> writes the table, so the same file run on an older version can be compared with it.

const WRITER = 'u-default-writer';
const PUBLISHER = 'u-default-publisher';
const OUTSIDER = 'u-default-outsider';
const TEMP = 'u-default-temp';
const KEY = Buffer.from('a7'.repeat(32), 'hex');
const NOW = Date.parse('2026-11-30T10:00:00.000Z');

const CONFIG: SiteEditorConfig = {
  upstream: 'http://wge.invalid:8080',
  key: KEY,
  siteUrl: 'https://site.example.invalid/',
  editors: { everyone: false, departments: ['合成丙課'], userIds: [] },
  publishers: { departments: [], userIds: [PUBLISHER] },
};

const PATHS: [string, string][] = [
  ['GET', '/site-editor/editor/'],
  ['GET', '/site-editor/editor/posts.html'],
  ['GET', '/site-editor/editor/entries.mjs'],
  ['GET', '/site-editor/editor/plugins.html'],
  ['GET', '/site-editor/source/theme.json'],
  ['GET', '/site-editor/media/0123456789abcdef.jpg'],
  ['GET', '/site-editor/api/ping'],
  ['GET', '/site-editor/api/pages'],
  ['GET', '/site-editor/api/deleted-pages'],
  ['POST', '/site-editor/api/media'],
  ...['20261130-a1b2', 'about', 'top', 'part-header', 'data-exhibitor-chorus', 'brand-new'].flatMap((id): [string, string][] => [
    ...['load', 'draft', 'meta', 'delete', 'restore', 'publish', 'undo-publish'].map((action): [string, string] => ['POST', `/site-editor/api/pages/${id}/${action}`]),
    ['GET', `/site-editor/api/pages/${id}/versions`],
    ['GET', `/site-editor/api/pages/${id}/versions/3`],
  ]),
  ['GET', '/site-editor/api/plugins'],
  ['POST', '/site-editor/api/plugins/collection-filter/enable'],
  ['POST', '/site-editor/api/plugins/collection-filter/disable'],
  // Managing the years' sites and their design (2026-12-05): access administrators only, as the plugins.
  ['POST', '/site-editor/api/editions'],
  ['GET', '/site-editor/api/editions/2027/theme'],
  ['POST', '/site-editor/api/editions/2027/switch'],
  ['POST', '/site-editor/api/editions/undo-switch'],
  ['GET', '/site-editor/api/design'],
  ['POST', '/site-editor/api/design/publish'],
  ['GET', '/site-editor/api/pages/top/load'],
  ['POST', '/site-editor/api/ping'],
  ['GET', '/site-editor/editor/Api.php'],
];
const PEOPLE = [ADMIN, WRITER, PUBLISHER, OUTSIDER, TEMP, null];

interface Row {
  who: string;
  method: string;
  url: string;
  status: number;
  body: string;
  upstream: string[];
}

let seen: string[];
const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  seen.push(`${init?.method ?? 'GET'} ${String(input).replace(CONFIG.upstream, '')} actor=${(init?.headers as Record<string, string>)['x-svc-actor'] ?? ''}`);
  // A list that names the pages above as a site with a blog would, in case anything asks (nothing should).
  const list = { wge: 1, ok: true, pages: [{ id: '20261130-a1b2', kind: 'post' }], sitePages: [{ id: 'about', kind: 'page', path: 'about' }, { id: 'top', kind: 'page', path: '' }], parts: [] };
  const body = String(input).endsWith('/api/pages') || String(input).endsWith('/api/deleted-pages') ? JSON.stringify(list) : '{"wge":1,"ok":true}';
  return new Response(body, { status: 200, headers: { 'content-type': 'application/json; charset=utf-8' } });
}) as typeof fetch;

async function build(access: SiteEditorAccessStore | null): Promise<FastifyInstance> {
  const seed = await seedState();
  seed.users.push(
    { id: WRITER, displayName: '合成 書く', roleLabel: '合成戊部・合成丙課', email: 'writer@example.invalid', canManageAccess: false },
    { id: PUBLISHER, displayName: '合成 公開', roleLabel: '合成甲部', email: 'publisher@example.invalid', canManageAccess: false },
    { id: OUTSIDER, displayName: '合成 外', roleLabel: '合成丁部', email: 'outsider@example.invalid', canManageAccess: false },
    { id: TEMP, displayName: '合成 臨時', roleLabel: '臨時スタッフ', email: 'temp@example.invalid', canManageAccess: false },
  );
  return buildApp({ store: new StateStore(seed, null), listenPort: 5178, clock: () => new Date(NOW).toISOString(), siteEditor: { config: CONFIG, fetch: fakeFetch, access } });
}

async function table(app: FastifyInstance): Promise<Row[]> {
  const rows: Row[] = [];
  for (const who of PEOPLE) {
    for (const [method, url] of PATHS) {
      seen = [];
      const res = await app.inject({
        method: method as 'GET' | 'POST',
        url,
        headers: {
          host: TEST_HOST,
          ...(method === 'POST' ? { origin: `http://${TEST_HOST}`, 'content-type': 'application/json', 'x-wge-request': '1' } : {}),
          ...(who ? { cookie: `${SESSION_COOKIE}=${who}` } : {}),
        },
        ...(method === 'POST' ? { payload: '{"initialSource":"","meta":{"title":"合成","path":"x"},"revision":1}' } : {}),
      });
      rows.push({ who: who ?? '(nobody)', method, url, status: res.statusCode, body: res.body, upstream: seen });
    }
  }
  return rows;
}

let dir: string;
const tables: Record<string, Row[]> = {};

beforeAll(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-site-default-'));
  const saved = { editors: CONFIG.editors, publishers: CONFIG.publishers, updatedAt: '2026-11-29T00:00:00.000Z', updatedBy: ADMIN };
  writeFileSync(path.join(dir, 'before.json'), JSON.stringify({ ...saved, version: 3 }));
  writeFileSync(path.join(dir, 'empty.json'), JSON.stringify({ ...saved, scopes: {}, version: 3 }));
  // Kinds of their own kept in the file, but site-editor.json does not turn the split on (CONFIG has no `scopes`).
  const kinds = { editors: { everyone: false, departments: ['合成丁部'], userIds: [] }, publishers: { departments: ['合成丁部'], userIds: [] } };
  writeFileSync(path.join(dir, 'kept.json'), JSON.stringify({ ...saved, scopes: { posts: kinds, pages: kinds, parts: kinds, 'type:exhibitor': kinds }, version: 3 }));
  for (const [name, store] of [
    ['none', null],
    ['saved before the split', new SiteEditorAccessStore(path.join(dir, 'before.json'))],
    ['saved with no kinds', new SiteEditorAccessStore(path.join(dir, 'empty.json'))],
    ['kinds kept with the split off', new SiteEditorAccessStore(path.join(dir, 'kept.json'))],
  ] as const) {
    const app = await build(store);
    tables[name] = await table(app);
    await app.close();
  }
  if (process.env.MATRIX_OUT) writeFileSync(process.env.MATRIX_OUT, `${JSON.stringify(tables.none, null, 1)}\n`);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('the relay without kinds of their own (2026-11-30)', () => {
  it('answers the same whether there is no saved choice, one from before, one with no kinds, or kinds kept with the split off', () => {
    expect(tables['saved before the split']).toEqual(tables.none);
    expect(tables['saved with no kinds']).toEqual(tables.none);
    expect(tables['kinds kept with the split off']).toEqual(tables.none);
  });

  it('lets each kind of person do what the whole site\'s rule says, on every path, and asks the editor\'s server once per request let through', () => {
    for (const row of tables.none!) {
      const where = `${row.who} ${row.method} ${row.url}`;
      if (['GET /site-editor/api/pages/top/load', 'POST /site-editor/api/ping', 'GET /site-editor/editor/Api.php'].includes(`${row.method} ${row.url}`)) {
        expect(row.status, where).toBe(404);
        expect(row.upstream, where).toEqual([]);
        continue;
      }
      const manage = /\/api\/(?:plugins|editions|design)/.test(row.url);
      const publish = !manage && /\/(publish|undo-publish)$/.test(row.url);
      const expected =
        row.who === '(nobody)' ? 401 : row.who === ADMIN ? 200 : row.who === OUTSIDER || row.who === TEMP ? 403 : manage ? 403 : publish && row.who === WRITER ? 403 : 200;
      expect(row.status, where).toBe(expected);
      // Let through: exactly the request itself, signed with the person. Refused: nothing at all.
      expect(row.upstream, where).toEqual(expected === 200 ? [`${row.method} ${row.url.replace('/site-editor', '')} actor=${row.who}`] : []);
      if (expected === 403 && row.url.includes('/api/')) {
        const said = JSON.parse(row.body).message as string;
        expect(said, where).toBe(
          manage && (row.who === WRITER || row.who === PUBLISHER)
            ? '年のサイトの管理（作る・設定・入れ替えなど）、書体のデザイン、プラグインを使えるのは、権限管理者だけです。必要なときは権限管理者に頼んでください。'
            : publish && row.who === WRITER
              ? '公開する権限がありません。公開は、公開の権限を持つ人か権限管理者に頼んでください。書いた内容は下書きとして保存されています。'
              : 'Webサイトを編集する権限がありません。権限管理者に依頼してください。',
        );
      }
    }
    expect(tables.none!.length).toBe(PEOPLE.length * PATHS.length);
  });

  it('tells each person on the tab what they may do as before (no new item)', async () => {
    const app = await build(null);
    const meta = async (who: string) => (await app.inject({ method: 'GET', url: '/api/site-editor/meta', headers: { host: TEST_HOST, cookie: `${SESSION_COOKIE}=${who}` } })).json();
    expect(await meta(WRITER)).toEqual({ enabled: true, canEdit: true, canPublish: false, canAdminister: false, editorUrl: '/site-editor/editor/posts.html', siteUrl: 'https://site.example.invalid/' });
    expect(await meta(PUBLISHER)).toEqual({ enabled: true, canEdit: true, canPublish: true, canAdminister: false, editorUrl: '/site-editor/editor/posts.html', siteUrl: 'https://site.example.invalid/' });
    expect(await meta(ADMIN)).toEqual({ enabled: true, canEdit: true, canPublish: true, canAdminister: true, editorUrl: '/site-editor/editor/posts.html', siteUrl: 'https://site.example.invalid/' });
    expect(await meta(OUTSIDER)).toEqual({ enabled: true, canEdit: false, canPublish: false, canAdminister: false, editorUrl: null, siteUrl: null });
    const access = (await app.inject({ method: 'GET', url: '/api/site-editor/access', headers: { host: TEST_HOST, cookie: `${SESSION_COOKIE}=${ADMIN}` } })).json();
    expect(Object.keys(access.access).sort()).toEqual(['editors', 'publishers', 'updatedAt', 'updatedByName', 'version']);
    await app.close();
  });
});
