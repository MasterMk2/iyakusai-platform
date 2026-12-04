import type { Page } from '@playwright/test';
import { expect, test } from './fixtures.js';

// 年のサイトの管理 on the Webサイト tab (2026-12-05, 来年のWebサイト「システム内で完結」v1 §4.2). The app's answers and the
// editor's server behind it are a stand-in (page.route) that keeps its own state in the shapes of the agreement (v1 §3):
// the list with `switching` and `lastSwitch`, making, the settings, the theme, the data types, taking off, the look of a
// switch, the switch and taking it back. Every name, address and ID is synthetic.

interface Edition {
  id: string;
  label: string;
  state: 'live' | 'preparing' | 'past';
  url: string | null;
  createdAt: number;
  switchedAt: number | null;
  archivePath?: string;
}
interface Sent {
  method: string;
  path: string;
  body: unknown;
}

const SETTINGS_2026 = { name: '合成の祭', nameEn: 'Synthetic Festival', nameJa: '', langs: 'ja,en', icon: '/img/icon.png', image: '', pageType: '', blogTitle: '合成のブログ' };
const DEFAULT_THEME = {
  space: { none: '0', xs: '0.25rem', sm: '0.5rem', md: '1rem', lg: '2rem', xl: '3rem', '2xl': '4rem' },
  fontSize: { sm: '0.875rem', md: '1rem', lg: '1.25rem' },
  width: { narrow: '40rem', normal: '64rem', wide: '80rem' },
  radius: '0.5rem',
  breakpoint: '40rem',
  color: { text: '#1f2328', background: '#ffffff', subtle: '#f3f4f6', primary: '#0b57d0', 'on-primary': '#ffffff', inverse: '#1f2328', 'on-inverse': '#ffffff' },
  font: { body: 'system-ui, sans-serif' },
};
const THEME_2026 = { ...DEFAULT_THEME, color: { ...DEFAULT_THEME.color, primary: '#2d7a32', border: '#d0d7de80' }, font: { body: 'system-ui, sans-serif', stylesheet: 'https://fonts.example.invalid/css2?family=Synthetic' }, decor: { header: 'sticky' } };
const TYPES_2027 = {
  version: 1,
  types: [
    {
      id: 'exhibitor',
      label: '合成の出展',
      title: 'name',
      fields: [
        { name: 'name', label: '企画名', type: 'text', required: true },
        { name: 'category', label: '区分', type: 'choice', values: ['ステージ', '屋内'], notes: { ステージ: '合成の補足' } },
      ],
      sort: ['category'],
      card: { badge: 'category' },
      table: ['name', 'category'],
    },
  ],
};

function world(o: { none?: boolean; lastSwitch?: boolean } = {}) {
  const w = {
    none: o.none ?? false,
    editions: (o.none ? [] : [
      { id: '2025', label: '合成 2025 年のサイト', state: 'past', url: 'https://site.example.invalid/2025/', createdAt: Date.parse('2024-12-01T00:00:00Z'), switchedAt: Date.parse('2025-12-20T00:00:00Z'), archivePath: '2025' },
      { id: '2026', label: '合成 2026 年のサイト', state: 'live', url: 'https://site.example.invalid/', createdAt: Date.parse('2025-11-01T00:00:00Z'), switchedAt: Date.parse('2025-12-20T00:00:00Z') },
      { id: '2027', label: '合成 2027 年のサイト', state: 'preparing', url: 'https://preview.example.invalid/2027/', createdAt: Date.parse('2026-12-04T00:00:00Z'), switchedAt: null },
    ]) as Edition[],
    switching: false,
    lastSwitch: ((o.lastSwitch ?? false) ? { n: 1, from: '2025', to: '2026', archivePath: '2025', at: Date.parse('2025-12-20T00:00:00Z'), undone: false, undoneAt: null } : null) as {
      n: number;
      from: string;
      to: string;
      archivePath: string;
      at: number;
      undone: boolean;
      undoneAt: number | null;
    } | null,
    settings: { '2026': { settings: SETTINGS_2026, fromEnvironment: true }, '2027': { settings: { ...SETTINGS_2026, name: '合成の祭 2027' }, fromEnvironment: false } } as Record<string, { settings: Record<string, string>; fromEnvironment: boolean }>,
    themes: { '2026': { theme: THEME_2026 as object | null, hash: 'theme-1' }, '2027': { theme: null as object | null, hash: null as string | null } } as Record<string, { theme: object | null; hash: string | null }>,
    types: { '2027': { types: TYPES_2027 as object | null, hash: 'types-1' } } as Record<string, { types: object | null; hash: string | null }>,
    prepared: [{ id: '20270101-a1b2', title: '合成の見本の記事', published: false, deleted: false }],
    // The switch is done, but its answer is lost on the way (the app's 502).
    loseSwitch: false,
    // The root has more than the look lists (rootOtherTruncated).
    truncated: false,
    // An editor's server before the ways of managing (WebGenEngine 8043c0d): its list says no `switching`.
    old: false,
    sent: [] as Sent[],
  };
  return w;
}
type World = ReturnType<typeof world>;

async function open(page: Page, w: World, o: { admin?: boolean } = {}) {
  const admin = o.admin ?? true;
  await page.route(/\/(api|site-editor)\//, async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const method = request.method();
    const respond = (json: unknown, status = 200) => route.fulfill({ status, json });
    const body: Record<string, unknown> = method === 'POST' ? (JSON.parse(request.postData() || '{}') as Record<string, unknown>) : {};
    if (path.startsWith('/site-editor/api/editions')) {
      w.sent.push({ method, path, body });
      // The editor's server refuses a change without the editor's header (and the app makes that a 502).
      if (method === 'POST' && request.headers()['x-wge-request'] !== '1') return respond({ wge: 1, ok: false, reason: 'unavailable' }, 502);
    }
    const key = `${method} ${path}`;
    const own = /^(GET|POST) \/site-editor\/api\/editions\/([a-z0-9-]+)\/(settings|theme|types|remove|switch\/preview|switch)$/.exec(key);
    if (own && own[2] !== 'undo-switch') {
      const [, , id, way] = own as unknown as [string, string, string, string];
      const e = w.editions.find((x) => x.id === id);
      if (!e) return respond({ wge: 1, ok: false, reason: 'edition-unknown' }, 404);
      if (way === 'settings') {
        if (method === 'GET') return respond({ wge: 1, ok: true, ...w.settings[id]! });
        if (w.settings[id]!.fromEnvironment) return respond({ wge: 1, ok: false, reason: 'edition-first-settings' }, 409);
        w.settings[id] = { settings: body.settings as Record<string, string>, fromEnvironment: false };
        return respond({ wge: 1, ok: true, edition: { id }, settings: body.settings, rewrote: e.state === 'live' ? 16 : 3 });
      }
      if (way === 'theme') {
        const t = w.themes[id] ?? { theme: null, hash: null };
        if (method === 'GET') return respond({ wge: 1, ok: true, theme: t.theme, hash: t.hash, default: DEFAULT_THEME });
        if (body.expectedHash !== t.hash) return respond({ wge: 1, ok: false, reason: 'theme-changed' }, 409);
        w.themes[id] = { theme: body.theme as object | null, hash: body.theme ? `theme-${w.sent.length}` : null };
        return respond({ wge: 1, ok: true, theme: w.themes[id]!.theme, hash: w.themes[id]!.hash, rewrote: 16 });
      }
      if (way === 'types') {
        const t = w.types[id] ?? { types: null, hash: null };
        if (method === 'GET') return respond({ wge: 1, ok: true, types: t.types, hash: t.hash, pluginTypes: [{ id: 'filterx', label: '合成の絞り込み', plugin: 'collection-filter' }] });
        if (body.expectedHash !== t.hash) return respond({ wge: 1, ok: false, reason: 'types-changed' }, 409);
        const affected = [{ type: 'exhibitor', label: '合成の出展', reason: 'invalid', items: 2, ids: ['data-exhibitor-a', 'data-exhibitor-b'] }];
        if (body.dryRun === true) return respond({ wge: 1, ok: true, affected });
        w.types[id] = { types: body.types as object | null, hash: `types-${w.sent.length}` };
        return respond({ wge: 1, ok: true, types: w.types[id]!.types, hash: w.types[id]!.hash, rewrote: 3, affected });
      }
      if (way === 'remove') {
        if (body.confirm !== id) return respond({ wge: 1, ok: false, reason: 'confirm-needed' }, 422);
        w.editions = w.editions.filter((x) => x.id !== id);
        return respond({ wge: 1, ok: true, editions: w.editions, removedTo: `editions-removed/${id}-20261205T010203Z` });
      }
      // The look, and the switch itself: the prepared posts must each be kept or dropped.
      const keep = (body.keepPosts as string[] | undefined) ?? [];
      const drop = (body.dropPosts as string[] | undefined) ?? [];
      const undecided = w.prepared.filter((p) => !p.deleted && !keep.includes(p.id) && !drop.includes(p.id)).map((p) => p.id);
      const live = w.editions.find((x) => x.state === 'live')!;
      const report = {
        ok: true,
        ready: undecided.length === 0,
        from: { id: live.id, label: live.label, state: 'live' },
        to: { id: e.id, label: e.label, state: e.state },
        archive: { path: body.archivePath, url: `https://site.example.invalid/${String(body.archivePath)}/` },
        problems: undecided.length > 0 ? [{ reason: 'post-decision', ids: undecided, message: '…' }] : [],
        outside: [
          { path: 'img/synthetic-map.png', exists: true, pages: ['access.html'] },
          { path: 'gone.pdf', exists: false, pages: ['index.html'] },
        ],
        // What of the root may be copied or taken off (WebGenEngine #67).
        rootOther: [
          { path: 'docs', kind: 'dir', referenced: false },
          { path: 'img', kind: 'dir', referenced: true },
          { path: 'logo-check.html', kind: 'file', referenced: false },
        ],
        rootOtherTruncated: w.truncated,
        copy: body.copy ?? [],
        retire: body.retire ?? [],
        posts: {
          move: [{ id: '20261101-a1b2', title: '合成の記事', published: true, deleted: false }],
          prepared: w.prepared.map((p) => ({ ...p, decision: drop.includes(p.id) ? 'drop' : keep.includes(p.id) ? 'keep' : 'undecided' })),
        },
        pending: { from: { schedules: 1, requests: 0, unpublished: 0, changed: 0 }, to: { schedules: 0, requests: 0, unpublished: 2, changed: 0 } },
        files: { live: 30, prepared: 20 },
        stubs: { count: 3, sample: ['old-page.html', 'en/old-page.html', 'x/index.html'] },
      };
      if (way === 'switch/preview') return respond(report);
      if (!report.ready) return respond({ ...report, ok: false, reason: 'not-ready' }, 409);
      live.state = 'past';
      live.archivePath = String(body.archivePath);
      live.url = `https://site.example.invalid/${String(body.archivePath)}/`;
      live.switchedAt = Date.parse('2026-12-05T01:00:00Z');
      e.state = 'live';
      e.url = 'https://site.example.invalid/';
      e.switchedAt = live.switchedAt;
      w.lastSwitch = { n: (w.lastSwitch?.n ?? 0) + 1, from: live.id, to: e.id, archivePath: String(body.archivePath), at: live.switchedAt, undone: false, undoneAt: null };
      if (w.loseSwitch) return respond({ wge: 1, ok: false, reason: 'unavailable', message: 'Webサイトの編集サーバーにつながりません。' }, 502);
      return respond({ wge: 1, ok: true, editions: w.editions, n: w.lastSwitch.n, from: live.id, to: e.id, archive: report.archive, moved: ['20261101-a1b2'], kept: keep, dropped: drop, removed: [], copied: body.copy ?? [], retired: body.retire ?? [], stubs: report.stubs, backups: {} });
    }
    switch (key) {
      case 'GET /api/session':
        return respond({
          demoAuthentication: false,
          authMode: 'discord',
          user: { id: 'iy-000002', displayName: '合成 太郎', roleLabel: '総務部', canManageAccess: admin },
          account: { initialLoginId: 'iy-000002', studentId: '21000002', departments: ['総務部'], signIn: { previousLoginAt: null, failedSince: 0 } },
          degraded: false,
          passwordPolicy: { minLength: 12, maxLength: 128 },
          sessionDays: 14,
        });
      case 'GET /api/site-editor/meta':
        return respond({ enabled: true, canEdit: true, canPublish: admin, canAdminister: admin, editorUrl: '/site-editor/editor/posts.html', siteUrl: 'https://site.example.invalid/' });
      case 'GET /api/site-editor/access':
        return respond({
          access: { editors: { everyone: true, departments: [], userIds: [] }, publishers: { departments: [], userIds: [] }, version: 0, updatedAt: null, updatedByName: null },
          choices: { departments: ['総務部'], people: [{ id: 'iy-000002', name: '合成 太郎', departments: ['総務部'] }] },
        });
      case 'GET /site-editor/api/editions':
        if (w.none) return respond({ wge: 1, ok: false, reason: 'not-found' }, 404);
        return respond(w.old ? { ok: true, editions: w.editions } : { ok: true, editions: w.editions, switching: w.switching, lastSwitch: w.lastSwitch });
      case 'POST /site-editor/api/editions': {
        const id = String(body.id);
        if (w.editions.some((x) => x.id === id)) return respond({ wge: 1, ok: false, reason: 'edition-exists' }, 409);
        if (w.none) {
          const first = body.first as { id: string; label: string };
          w.editions = [{ id: first.id, label: first.label, state: 'live', url: 'https://site.example.invalid/', createdAt: Date.parse('2026-12-05T00:00:00Z'), switchedAt: null }];
          w.none = false;
        }
        const made: Edition = { id, label: String(body.label), state: 'preparing', url: `https://preview.example.invalid/${id}/`, createdAt: Date.parse('2026-12-05T00:00:00Z'), switchedAt: null };
        w.editions.push(made);
        return respond({ wge: 1, ok: true, edition: made, editions: w.editions });
      }
      case 'POST /site-editor/api/editions/undo-switch': {
        const last = w.lastSwitch;
        if (!last || last.undone) return respond({ wge: 1, ok: false, reason: 'nothing-to-undo' }, 409);
        const report = { wge: 1, ok: true, ready: true, switch: { n: last.n, at: last.at, from: last.from, to: last.to, archivePath: last.archivePath }, problems: [], postsBack: ['20261101-a1b2', '20261201-c3d4'], postsStay: [], stubs: { count: 2, sample: ['old.html', 'en/old.html'] }, retired: ['logo-check.html'] };
        if (body.dryRun === true) return respond(report);
        const from = w.editions.find((x) => x.id === last.from)!;
        const to = w.editions.find((x) => x.id === last.to)!;
        from.state = 'live';
        delete from.archivePath;
        to.state = 'preparing';
        w.lastSwitch = { ...last, undone: true, undoneAt: Date.parse('2026-12-05T02:00:00Z') };
        return respond({ wge: 1, ok: true, editions: w.editions, live: from.id, prepared: to.id, postsBack: report.postsBack, stubsRemoved: 2, retiredBack: ['logo-check.html'], backups: {} });
      }
      default: {
        // The lists of the tab (each edition's pages and deleted posts).
        if (/^GET \/site-editor(\/e\/[a-z0-9-]+)?\/api\/pages$/.test(key)) return respond({ wge: 1, ok: true, pages: [], sitePages: [] });
        if (/^GET \/site-editor(\/e\/[a-z0-9-]+)?\/api\/deleted-pages$/.test(key)) return respond({ wge: 1, ok: true, pages: [] });
        return respond({ error: 'not_found' }, 404);
      }
    }
  });
  await page.goto('/#/site');
  await expect(page.getByTestId('site-panel')).toBeVisible();
}

const sentTo = (w: World, method: string, path: string) => w.sent.filter((s) => s.method === method && s.path === path);
const row = (page: Page, id: string) => page.locator(`[data-testid="site-manage-edition"][data-edition="${id}"]`);

test('an access administrator sees the years\' sites, each with what it may have done', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const w = world({ lastSwitch: true });
  await open(page, w);
  const manage = page.getByTestId('site-manage');
  await expect(manage.getByRole('heading', { name: '年のサイトの管理' })).toBeVisible();
  // The live one first, then the one being prepared, then the past one.
  await expect(page.getByTestId('site-manage-edition')).toHaveCount(3);
  expect(await page.getByTestId('site-manage-edition').evaluateAll((els) => els.map((e) => e.getAttribute('data-edition')))).toEqual(['2026', '2027', '2025']);
  await expect(row(page, '2026')).toContainText('公開中');
  await expect(row(page, '2026')).toContainText('id：2026');
  await expect(row(page, '2026')).toContainText('https://site.example.invalid/');
  await expect(row(page, '2026')).toContainText('作った日 2025/11/01');
  await expect(row(page, '2025')).toContainText('過去のフォルダ 2025/');
  // Its fonts: the editor's design screen of that edition, in a tab of its own.
  await expect(row(page, '2027').getByTestId('site-manage-design')).toHaveAttribute('href', '/site-editor/e/2027/editor/design.html');
  await expect(row(page, '2026').getByTestId('site-manage-design')).toHaveAttribute('href', '/site-editor/e/2026/editor/design.html');
  await expect(row(page, '2025').getByTestId('site-manage-design')).toHaveCount(0);
  // Only the one being prepared is switched in or taken off.
  await expect(row(page, '2027').getByTestId('site-manage-switch')).toBeVisible();
  await expect(row(page, '2027').getByTestId('site-manage-remove')).toBeVisible();
  await expect(row(page, '2026').getByTestId('site-manage-switch')).toHaveCount(0);
  await expect(row(page, '2025').getByTestId('site-manage-remove')).toHaveCount(0);
  await expect(page.getByTestId('site-last-switch')).toContainText('「合成 2025 年のサイト」から「合成 2026 年のサイト」へ入れ替えました');
  await manage.screenshot({ path: '.tmp/site-editions-list.png' });
});

test('an editor’s server before the ways of managing: nothing to make, set up or switch, only why; the years’ sites are chosen and written as before', async ({ page }) => {
  const w = world({ lastSwitch: true });
  w.old = true;
  await open(page, w);
  await expect(page.getByTestId('site-manage-old')).toContainText('編集サーバーの版が古いため、ここからは年のサイトを操作できません');
  for (const id of ['site-manage-edition', 'site-manage-create', 'site-manage-undo', 'site-manage-switch', 'site-manage-remove', 'site-manage-settings']) await expect(page.getByTestId(id)).toHaveCount(0);
  await expect(page.getByTestId('site-editions')).toBeVisible();
  await page.getByTestId('site-edition-2027').click();
  await expect(page.getByTestId('site-edition-2027')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('site-open')).toHaveAttribute('href', '/site-editor/e/2027/editor/posts.html');
  expect(w.sent.filter((x) => x.path !== '/site-editor/api/editions')).toEqual([]);
});

test('a writer who is not an access administrator does not see the years’ sites, nor is anything about them asked', async ({ page }) => {
  const w = world({ lastSwitch: true });
  await open(page, w, { admin: false });
  await expect(page.getByTestId('site-editions')).toBeVisible();
  await expect(page.getByTestId('site-manage')).toHaveCount(0);
  expect(w.sent.filter((s) => s.path !== '/site-editor/api/editions')).toEqual([]);
});

test('makes next year\'s site: the id is checked on the screen, the live site\'s name and look are copied, and it can be worked on at once', async ({ page }) => {
  const w = world();
  await open(page, w);
  await page.getByTestId('site-manage-create').click();
  await expect(page.getByTestId('site-create-name')).toHaveValue('合成の祭');
  await expect(page.getByTestId('site-create-from')).toHaveValue('2026');
  await page.getByTestId('site-create-id').fill('Next Year');
  await page.getByTestId('site-create-label').fill('合成 2028 年のサイト');
  await page.getByTestId('site-create-submit').click();
  await expect(page.getByTestId('site-manage-panel-create')).toContainText('英小文字か数字で始め');
  expect(sentTo(w, 'POST', '/site-editor/api/editions')).toHaveLength(0);
  await page.getByTestId('site-create-id').fill('2027');
  await page.getByTestId('site-create-submit').click();
  await expect(page.getByTestId('site-manage-panel-create')).toContainText('もうあります');
  await page.getByTestId('site-create-id').fill('2028');
  await page.getByTestId('site-create-submit').click();
  await expect(page.getByTestId('site-manage-notice')).toContainText('「合成 2028 年のサイト」を作りました。準備中です。');
  expect(sentTo(w, 'POST', '/site-editor/api/editions').map((s) => s.body)).toEqual([{ id: '2028', label: '合成 2028 年のサイト', site: { name: '合成の祭' }, filesFrom: '2026' }]);
  await expect(row(page, '2028')).toContainText('準備中');
  await page.getByTestId('site-manage-pick').click();
  await expect(page.getByTestId('site-edition-2028')).toHaveAttribute('aria-pressed', 'true');
});

test('makes the first year\'s site on a server that keeps none, naming today\'s site too', async ({ page }) => {
  const w = world({ none: true });
  await open(page, w);
  await expect(page.getByTestId('site-manage-none')).toBeVisible();
  await page.getByTestId('site-manage-create').click();
  await page.getByTestId('site-create-first-id').fill('2026');
  await page.getByTestId('site-create-first-label').fill('合成 2026 年のサイト');
  await page.getByTestId('site-create-id').fill('2027');
  await page.getByTestId('site-create-label').fill('合成 2027 年のサイト');
  await page.getByTestId('site-create-submit').click();
  await expect(page.getByTestId('site-manage-notice')).toContainText('作りました');
  expect(sentTo(w, 'POST', '/site-editor/api/editions').map((s) => s.body)).toEqual([{ id: '2027', label: '合成 2027 年のサイト', first: { id: '2026', label: '合成 2026 年のサイト' }, filesFrom: '2026' }]);
  await expect(page.getByTestId('site-manage-edition')).toHaveCount(2);
  await expect(page.getByTestId('site-editions')).toBeVisible();
});

test('the settings: the first site\'s are the server\'s and read only; next year\'s are saved', async ({ page }) => {
  const w = world();
  await open(page, w);
  await row(page, '2026').getByTestId('site-manage-settings').click();
  await expect(page.getByTestId('site-settings-env')).toBeVisible();
  await expect(page.getByTestId('site-settings-name')).toBeDisabled();
  await expect(page.getByTestId('site-settings-save')).toHaveCount(0);
  await row(page, '2027').getByTestId('site-manage-settings').click();
  await expect(page.getByTestId('site-manage-panel-settings')).toHaveCount(1);
  await expect(page.getByTestId('site-settings-name')).toHaveValue('合成の祭 2027');
  await page.getByTestId('site-settings-name').fill('');
  await expect(page.getByTestId('site-manage-panel-settings')).toContainText('サイトの名前は空にできません（サイトの種類が変わるため）。');
  await expect(page.getByTestId('site-settings-save')).toBeDisabled();
  await page.getByTestId('site-settings-name').fill('合成の祭 2027 改');
  // The kind of site stays (WebGenEngine #67): a blog's name is not taken away.
  await page.getByTestId('site-settings-blog').fill('');
  await expect(page.getByTestId('site-manage-panel-settings')).toContainText('ブログの名前は空にできません');
  await expect(page.getByTestId('site-settings-save')).toBeDisabled();
  await page.getByTestId('site-settings-blog').fill('合成のブログ 2027');
  await page.getByTestId('site-settings-save').click();
  await expect(page.getByTestId('site-manage-notice')).toContainText('「合成 2027 年のサイト」の設定を保存しました。公開したページ 3 件を書き直しました。');
  expect(sentTo(w, 'POST', '/site-editor/api/editions/2027/settings').map((s) => s.body)).toEqual([{ settings: { ...SETTINGS_2026, name: '合成の祭 2027 改', blogTitle: '合成のブログ 2027' } }]);
  // A new thing to do takes the line about the last one away (it is not read as this one's while it runs).
  await row(page, '2027').getByTestId('site-manage-theme').click();
  await expect(page.getByTestId('site-manage-notice')).toHaveCount(0);
});

test('the theme of the live site: a colour changed, asked first, saved with the fonts as they were', async ({ page }) => {
  const w = world();
  await open(page, w);
  await row(page, '2026').getByTestId('site-manage-theme').click();
  const primary = page.locator('[data-testid="site-theme-field"][data-key="color.primary"]');
  await expect(primary.locator('input:not([type="color"])')).toHaveValue('#2d7a32');
  await primary.locator('input:not([type="color"])').fill('blue');
  await expect(primary).toContainText('#rrggbb の形');
  await expect(page.getByTestId('site-theme-save')).toBeDisabled();
  await primary.locator('input:not([type="color"])').fill('#a1b2c3');
  // An optional one left empty: taken out.
  await page.locator('[data-testid="site-theme-field"][data-key="decor.header"] select').selectOption('');
  await page.getByTestId('site-theme-save').click();
  await expect(page.getByTestId('site-theme-confirm')).toContainText('公開中のすべてのページが書き直されます');
  expect(sentTo(w, 'POST', '/site-editor/api/editions/2026/theme')).toHaveLength(0);
  await page.getByTestId('site-manage-panel-theme').screenshot({ path: '.tmp/site-editions-theme.png' });
  await page.getByTestId('site-theme-confirm-yes').click();
  await expect(page.getByTestId('site-theme-result')).toContainText('テーマを保存しました。公開したページ 16 件を書き直しました。');
  const sent = sentTo(w, 'POST', '/site-editor/api/editions/2026/theme')[0]!.body as { theme: typeof THEME_2026; expectedHash: string };
  expect(sent.expectedHash).toBe('theme-1');
  const withoutDecor: Record<string, unknown> = { ...THEME_2026, color: { ...THEME_2026.color, primary: '#a1b2c3' } };
  delete withoutDecor.decor;
  expect(sent.theme).toEqual(withoutDecor);
});

test('the data types: a field added, what would leave the pages shown first, then saved whole', async ({ page }) => {
  const w = world();
  await open(page, w);
  await row(page, '2027').getByTestId('site-manage-types').click();
  await expect(page.getByTestId('site-types-plugins')).toContainText('合成の絞り込み（filterx）');
  await expect(page.getByTestId('site-type-label')).toHaveValue('合成の出展');
  await page.getByTestId('site-field-add').click();
  const added = page.getByTestId('site-type-field').last();
  // Its id typed letter by letter, through the id of a field there already ("name"): the row stays, with the focus,
  // and the other field keeps its id.
  await added.getByTestId('site-field-name').fill('');
  await added.getByTestId('site-field-name').pressSequentially('name_x');
  await expect(added.getByTestId('site-field-name')).toBeFocused();
  await expect(added.getByTestId('site-field-name')).toHaveValue('name_x');
  await expect(page.getByTestId('site-type-field').first()).toContainText('name');
  await expect(page.getByTestId('site-type-field').first().getByTestId('site-field-name')).toHaveCount(0);
  await added.getByTestId('site-field-name').fill('stage');
  await added.getByTestId('site-field-label').fill('ステージ名');
  await added.getByTestId('site-field-kind').selectOption('choice');
  await expect(page.getByTestId('site-manage-panel-types')).toContainText('選択肢を 1〜50 個入れてください');
  await expect(page.getByTestId('site-types-save')).toBeDisabled();
  await added.getByTestId('site-field-values').fill('野外\n体育館\n');
  await page.getByTestId('site-types-save').click();
  await expect(page.getByTestId('site-types-confirm')).toContainText('「合成の出展」の 2 件が新しい項目に合わなくなります。公開中のものはページに出たままですが、直すまで保存も公開もし直せません。');
  const dry = sentTo(w, 'POST', '/site-editor/api/editions/2027/types');
  expect(dry).toHaveLength(1);
  expect((dry[0]!.body as { dryRun: boolean }).dryRun).toBe(true);
  await page.getByTestId('site-manage-panel-types').screenshot({ path: '.tmp/site-editions-types.png' });
  await page.getByTestId('site-types-confirm-yes').click();
  await expect(page.getByTestId('site-types-result')).toContainText('データの型を保存しました。公開したページ 3 件を書き直しました。');
  const saved = sentTo(w, 'POST', '/site-editor/api/editions/2027/types')[1]!.body as { types: typeof TYPES_2027; expectedHash: string; dryRun?: boolean };
  expect(saved.dryRun).toBeUndefined();
  expect(saved.expectedHash).toBe('types-1');
  // What the form does not show (the table, the notes) stays; the new field carries no mark of the form.
  expect(saved.types).toEqual({ ...TYPES_2027, types: [{ ...TYPES_2027.types[0]!, fields: [...TYPES_2027.types[0]!.fields, { name: 'stage', label: 'ステージ名', type: 'choice', values: ['野外', '体育館'] }] }] });
});

test('the switch: looked at, each post chosen, looked at again, the name tag typed; when the answer is lost the list tells it is done', async ({ page }) => {
  const w = world();
  w.loseSwitch = true;
  await open(page, w);
  await row(page, '2027').getByTestId('site-manage-switch').click();
  await expect(page.getByTestId('site-switch-archive')).toHaveValue('2026');
  await page.getByTestId('site-switch-preview').click();
  await expect(page.getByTestId('site-switch-problems')).toContainText('1 件ずつ「残す」か「消す」か選んでください');
  await expect(page.getByTestId('site-switch-stubs')).toContainText('案内ページ 3 件');
  await expect(page.getByTestId('site-switch-submit')).toHaveCount(0);
  await page.locator('[data-testid="site-switch-post"][data-post="20270101-a1b2"]').getByLabel('残す').check();
  // The things of the root and what the pages point to, one row a path: the map under its folder, a page nothing
  // points to said so, a path that is not there without a choice; no field to type a path while the list is whole.
  const files = page.getByTestId('site-switch-file');
  expect(await files.evaluateAll((els) => els.map((e) => e.getAttribute('data-path')))).toEqual(['docs', 'gone.pdf', 'img', 'logo-check.html']);
  await expect(page.locator('[data-testid="site-switch-file"][data-path="img"]')).toContainText('この中でページが指しているもの：img/synthetic-map.png（access.html）');
  await expect(page.locator('[data-testid="site-switch-file"][data-path="logo-check.html"]')).toContainText('どのページも指していません');
  await expect(page.locator('[data-testid="site-switch-file"][data-path="gone.pdf"]').getByRole('radio')).toHaveCount(0);
  await expect(page.getByTestId('site-switch-path')).toHaveCount(0);
  await page.locator('[data-testid="site-switch-file"][data-path="img"]').getByLabel('過去のフォルダへ写す').check();
  await page.locator('[data-testid="site-switch-file"][data-path="logo-check.html"]').getByLabel('根から外す（写してから消す）').check();
  await expect(page.getByTestId('site-switch-stale')).toBeVisible();
  await page.getByTestId('site-switch-preview').click();
  await expect(page.getByTestId('site-switch-look')).toContainText('入れ替えられます。');
  await expect(page.getByTestId('site-switch-submit')).toBeDisabled();
  await page.getByTestId('site-switch-confirm').fill('合成 2027');
  await expect(page.getByTestId('site-switch-submit')).toBeDisabled();
  await page.getByTestId('site-switch-confirm').fill('合成 2027 年のサイト');
  await page.getByTestId('site-manage-panel-switch').screenshot({ path: '.tmp/site-editions-switch.png' });
  await page.getByTestId('site-switch-submit').click();
  await expect(page.getByTestId('site-manage-notice')).toContainText('入れ替えました。「合成 2027 年のサイト」が公開中になり、「合成 2026 年のサイト」は過去のサイトとして 2026/');
  await expect(page.getByTestId('site-manage-notice')).toContainText('一覧を読み直して確かめました');
  const previews = sentTo(w, 'POST', '/site-editor/api/editions/2027/switch/preview');
  const switches = sentTo(w, 'POST', '/site-editor/api/editions/2027/switch');
  expect(switches).toHaveLength(1);
  expect(switches[0]!.body).toEqual(previews.at(-1)!.body);
  expect(switches[0]!.body).toEqual({ archivePath: '2026', copy: ['img'], retire: ['logo-check.html'], keepPosts: ['20270101-a1b2'], dropPosts: [] });
  await expect(row(page, '2027')).toContainText('公開中');
  await expect(row(page, '2026')).toContainText('過去');
  await expect(page.getByTestId('site-last-switch')).toContainText('「合成 2026 年のサイト」から「合成 2027 年のサイト」へ入れ替えました');
});

test('the switch answered: what was moved, taken off the root and sent on is said; a path typed when the list is cut short', async ({ page }) => {
  const w = world();
  w.truncated = true;
  await open(page, w);
  await row(page, '2027').getByTestId('site-manage-switch').click();
  await page.getByTestId('site-switch-preview').click();
  await page.locator('[data-testid="site-switch-post"][data-post="20270101-a1b2"]').getByLabel('消す（削除した記事へ）').check();
  await expect(page.getByTestId('site-switch-truncated')).toContainText('最初の 3 件だけを出しています');
  await page.getByTestId('site-switch-path').fill('/old-campaign.html');
  await page.getByTestId('site-switch-path-add').click();
  await page.locator('[data-testid="site-switch-file"][data-path="old-campaign.html"]').getByLabel('根から外す（写してから消す）').check();
  await page.getByTestId('site-switch-preview').click();
  await page.getByTestId('site-switch-confirm').fill('合成 2027 年のサイト');
  await page.getByTestId('site-switch-submit').click();
  const notice = page.getByTestId('site-manage-notice');
  await expect(notice).toContainText('入れ替えました。');
  await expect(notice).not.toContainText('一覧を読み直して');
  await expect(notice).toContainText('ブログの記事 1 件を新しい公開中へ移しました。');
  await expect(notice).toContainText('準備中の記事 1 件を消しました');
  await expect(notice).toContainText('根から外したファイル：old-campaign.html');
  await expect(notice).toContainText('案内ページを 3 件置きました');
  expect(sentTo(w, 'POST', '/site-editor/api/editions/2027/switch').map((x) => x.body)).toEqual([{ archivePath: '2026', copy: [], retire: ['old-campaign.html'], keepPosts: [], dropPosts: ['20270101-a1b2'] }]);
});

test('taking the last switch back: looked at first, then done', async ({ page }) => {
  const w = world({ lastSwitch: true });
  await open(page, w);
  await page.getByTestId('site-manage-undo').click();
  await expect(page.getByTestId('site-undo-look')).toContainText('ブログの記事 2 件を「合成 2025 年のサイト」へ戻します');
  await expect(page.getByTestId('site-undo-look')).toContainText('案内ページ 2 件を消し');
  await expect(page.getByTestId('site-undo-look')).toContainText('根から外したファイル 1 件（logo-check.html）を根に戻します');
  expect(sentTo(w, 'POST', '/site-editor/api/editions/undo-switch').map((s) => s.body)).toEqual([{ dryRun: true }]);
  await page.getByTestId('site-undo-submit').click();
  await expect(page.getByTestId('site-manage-notice')).toContainText('入れ替えを取り消しました。公開中は「合成 2025 年のサイト」に戻り');
  await expect(page.getByTestId('site-manage-notice')).toContainText('案内ページ 2 件を消しました。');
  await expect(page.getByTestId('site-manage-notice')).toContainText('根から外したファイル 1 件を根に戻しました。');
  expect(sentTo(w, 'POST', '/site-editor/api/editions/undo-switch').map((s) => s.body)).toEqual([{ dryRun: true }, {}]);
  await expect(row(page, '2025')).toContainText('公開中');
  await expect(page.getByTestId('site-last-switch')).toHaveCount(0);
});

test('taking next year\'s site off needs its id typed, and says where it was kept', async ({ page }) => {
  const w = world();
  await open(page, w);
  await row(page, '2027').getByTestId('site-manage-remove').click();
  await expect(page.getByTestId('site-remove-submit')).toBeDisabled();
  await page.getByTestId('site-remove-confirm').fill('2026');
  await expect(page.getByTestId('site-remove-submit')).toBeDisabled();
  await page.getByTestId('site-remove-confirm').fill('2027');
  await page.getByTestId('site-remove-submit').click();
  await expect(page.getByTestId('site-manage-notice')).toContainText('「合成 2027 年のサイト」を外しました。データは消さずにサーバーに退避しています（退避先：editions-removed/2027-20261205T010203Z）');
  expect(sentTo(w, 'POST', '/site-editor/api/editions/2027/remove').map((s) => s.body)).toEqual([{ confirm: '2027' }]);
  await expect(row(page, '2027')).toHaveCount(0);
});

test('on a phone, the look of a switch fits the width', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 800 });
  const w = world();
  await open(page, w);
  await row(page, '2027').getByTestId('site-manage-switch').click();
  await page.getByTestId('site-switch-preview').click();
  await expect(page.getByTestId('site-switch-look')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  await page.getByTestId('site-manage').screenshot({ path: '.tmp/site-editions-switch-375.png' });
  await row(page, '2027').getByTestId('site-manage-types').click();
  await expect(page.getByTestId('site-type-editor')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  await page.getByTestId('site-manage-panel-types').screenshot({ path: '.tmp/site-editions-types-375.png' });
});
