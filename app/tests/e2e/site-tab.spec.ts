import type { Page } from '@playwright/test';
import type { SiteEditorAccessResponse, SiteEditorDeletedPage, SiteEditorEditionsResponse, SiteEditorMetaResponse, SiteEditorPagesResponse } from '../../src/shared/site-editor.js';
import { expect, openTab, test } from './fixtures.js';

// The Webサイト tab (2026-11-23; before, a part of the settings). The server is a stand-in (page.route): the Discord
// login's answers, the editor's meta, its list of posts and, for an access administrator, who may write and publish.
// Every name and ID is synthetic.

const POSTS: SiteEditorPagesResponse = {
  ok: true,
  pages: [
    { id: '20261101-a1b2', title: '合成の古い記事', date: '2026-11-01', published: true, savedAt: 1_793_500_000_000 },
    { id: '20261120-c3d4', title: '合成の新しい記事', date: '2026-11-20', published: false, savedAt: 1_795_000_000_000 },
    { id: '20261110-e5f6', title: 'とても長い題名の合成の記事'.repeat(6), date: '2026-11-10', published: true, savedAt: 1_794_000_000_000 },
  ],
};

// A site with a blog (2026-12-03): its own pages apart from the posts, two of them translated, one behind its original.
const SITE: SiteEditorPagesResponse = {
  ...POSTS,
  sitePages: [
    { id: 'top', title: '合成のトップ', date: null, published: true, savedAt: 1, path: 'index.html', livePath: 'index.html', lang: 'ja' },
    { id: 'access', title: '合成のアクセス', date: null, published: true, savedAt: 1, path: 'access.html', livePath: 'access.html', lang: 'ja' },
    { id: 'en-access', title: 'Synthetic access', date: null, published: true, savedAt: 1, path: 'en/access.html', livePath: 'en/access.html', lang: 'en', of: 'access', stale: true },
    { id: 'en-top', title: 'Synthetic top', date: null, published: true, savedAt: 1, path: 'en/index.html', livePath: 'en/index.html', lang: 'en', of: 'top', stale: false },
    { id: 'events', title: '合成の企画', date: null, published: false, savedAt: 1, path: 'events.html', livePath: null, lang: 'ja' },
  ],
};

// The site's editions (2026-12-04, WebGenEngine's editions.md): this year's live, next year's being prepared, and a
// past one; each edition's own lists under /site-editor/e/<id>/.
const EDITIONS: SiteEditorEditionsResponse = {
  ok: true,
  editions: [
    { id: '2025', label: '合成 2025 年のサイト', state: 'past', url: 'https://site.example.invalid/2025/' },
    { id: '2026', label: '合成 2026 年のサイト', state: 'live', url: 'https://site.example.invalid/' },
    { id: '2027', label: '合成 2027 年のサイト', state: 'preparing', url: 'https://preview.example.invalid/2027/' },
  ],
};
const NEXT_YEAR: SiteEditorPagesResponse = {
  ok: true,
  pages: [{ id: '20270101-a1b2', title: '合成の見本の記事', date: '2027-01-01', published: false, savedAt: 1 }],
  sitePages: [{ id: 'top', title: '合成の来年のトップ', date: null, published: true, savedAt: 1, path: 'index.html', livePath: 'index.html', lang: 'ja' }],
};
const PAST_YEAR: SiteEditorPagesResponse = {
  ok: true,
  pages: [{ id: '20251001-c3d4', title: '合成の過去の下書き', date: '2025-10-01', published: false, savedAt: 1 }],
  sitePages: [{ id: 'top', title: '合成の過去のトップ', date: null, published: true, savedAt: 1, path: 'index.html', livePath: 'index.html', lang: 'ja' }],
};

async function open(
  page: Page,
  o: { canEdit?: boolean; admin?: boolean; enabled?: boolean; pages?: SiteEditorPagesResponse | 'down'; hash?: string; editions?: SiteEditorEditionsResponse | 'down'; scoped?: { posts: boolean; pages: boolean } } = {},
) {
  const calls: string[] = [];
  // Deleting and restoring change these, as the editor's server does: only a post that is not published is deleted.
  const posts = o.pages === 'down' ? null : structuredClone(o.pages ?? POSTS);
  const deleted: SiteEditorDeletedPage[] = [];
  await page.route(/\/(api|site-editor)\//, async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const respond = (json: unknown, status = 200) => route.fulfill({ status, json });
    calls.push(`${request.method()} ${path}`);
    const admin = o.admin ?? false;
    // An edition's own lists (2026-12-04): this year's are the live site's below; next year's and a past one's here.
    const edition = /^GET \/site-editor\/e\/([a-z0-9-]+)\/api\/(pages|deleted-pages)$/.exec(`${request.method()} ${path}`);
    if (edition && o.editions) {
      const [, id, list] = edition;
      if (list === 'deleted-pages') return respond({ wge: 1, ok: true, pages: id === '2026' ? deleted : [] });
      return respond(id === '2027' ? NEXT_YEAR : id === '2025' ? PAST_YEAR : posts);
    }
    if (`${request.method()} ${path}` === 'GET /site-editor/api/editions' && o.editions) {
      return o.editions === 'down' ? respond({ wge: 1, ok: false, reason: 'unavailable', message: 'Webサイトの編集サーバーにつながりません。' }, 502) : respond(o.editions);
    }
    const change = /^POST \/site-editor(?:\/e\/2026)?\/api\/pages\/([a-z0-9-]+)\/(delete|restore)$/.exec(`${request.method()} ${path}`);
    if (change && posts) {
      const [, id, action] = change;
      if (request.headers()['x-wge-request'] !== '1') return respond({ wge: 1, ok: false, reason: 'forbidden' }, 403);
      if (action === 'delete') {
        const post = posts.pages.find((p) => p.id === id);
        if (!post) return respond({ wge: 1, ok: false, reason: 'deleted' }, 404);
        if (post.published) return respond({ wge: 1, ok: false, reason: 'published' }, 409);
        posts.pages = posts.pages.filter((p) => p !== post);
        deleted.unshift({ id: post.id, title: post.title ?? '', date: post.date, deletedAt: Date.parse('2026-11-24T03:00:00Z') });
        return respond({ wge: 1, ok: true, deletedAt: Date.parse('2026-11-24T03:00:00Z') });
      }
      const back = deleted.find((p) => p.id === id);
      if (!back) return respond({ wge: 1, ok: false, reason: 'not-deleted' }, 409);
      deleted.splice(deleted.indexOf(back), 1);
      posts.pages.push({ id: back.id, title: back.title, date: back.date, published: false, savedAt: 1_795_000_000_000 });
      return respond({ wge: 1, ok: true, draft: { revision: 0 }, published: null });
    }
    switch (`${request.method()} ${path}`) {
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
      case 'GET /api/site-editor/meta': {
        const canEdit = o.canEdit ?? true;
        return respond({
          enabled: o.enabled ?? true,
          canEdit: canEdit || admin,
          canPublish: admin,
          canAdminister: admin,
          editorUrl: canEdit || admin ? '/site-editor/editor/posts.html' : null,
          siteUrl: canEdit || admin ? 'https://blog.example.invalid/blog/' : null,
          // The editing split by kind of thing (2026-11-30): what this person writes.
          ...(o.scoped ? { canEditPosts: o.scoped.posts, canEditPages: o.scoped.pages } : {}),
        } satisfies SiteEditorMetaResponse);
      }
      case 'GET /site-editor/api/pages':
        return posts === null ? respond({ wge: 1, ok: false, reason: 'unavailable', message: 'Webサイトの編集サーバーにつながりません。' }, 502) : respond(posts);
      case 'GET /site-editor/api/deleted-pages':
        return respond({ wge: 1, ok: true, pages: deleted });
      case 'GET /api/site-editor/access':
        return respond({
          access: { editors: { everyone: true, departments: [], userIds: [] }, publishers: { departments: [], userIds: [] }, version: 0, updatedAt: null, updatedByName: null },
          choices: { departments: ['総務部', '役員会'], people: [{ id: 'iy-000002', name: '合成 太郎', departments: ['総務部'] }] },
        } satisfies SiteEditorAccessResponse);
      default:
        return respond({ error: 'not_found' }, 404);
    }
  });
  await page.goto(o.hash ?? '/#/site');
  return { calls };
}

test('a writer opens the tab, sees the posts newest first with their state, and each opens in the editor', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const { calls } = await open(page);
  // The last link of the row under the tabs (連絡's modules, 2026-11-29), marked while the site is shown; 連絡 is
  // marked too.
  const tab = page.getByTestId('nav-site');
  await expect(tab).toHaveAttribute('aria-current', 'page');
  await expect(page.locator('#nav-menu-contact a').last()).toHaveAttribute('data-testid', 'nav-site');
  await expect(page.getByTestId('nav-sub').getByTestId('nav-site')).toBeVisible();
  await expect(page.locator('.nav-group[data-group="contact"]')).toHaveClass(/is-current/);
  const rows = page.getByTestId('site-post');
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0)).toContainText('合成の新しい記事');
  await expect(rows.nth(0)).toContainText('2026/11/20');
  await expect(rows.nth(0)).toContainText('下書き');
  await expect(rows.nth(2)).toContainText('合成の古い記事');
  await expect(rows.nth(2)).toContainText('公開中');
  await expect(page.getByRole('heading', { name: /記事/ })).toContainText('3 件・公開中 2 件');
  await expect(rows.nth(0).getByRole('link')).toHaveAttribute('href', '/site-editor/editor/index.html#p=20261120-c3d4');
  await expect(rows.nth(0).getByRole('link')).toHaveAttribute('target', '_blank');
  await expect(page.getByTestId('site-new')).toHaveAttribute('href', '/site-editor/editor/posts.html');
  await expect(page.getByTestId('site-view')).toHaveAttribute('href', 'https://blog.example.invalid/blog/');
  await expect(page.getByText('書いた記事は、公開できる人か権限管理者が公開します。')).toBeVisible();
  // A writer chooses nobody: the access list is never asked for.
  await expect(page.getByTestId('site-access')).toHaveCount(0);
  expect(calls).not.toContain('GET /api/site-editor/access');

  // Coming back from the editor's browser tab reads the list again.
  const before = calls.filter((c) => c === 'GET /site-editor/api/pages').length;
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect.poll(() => calls.filter((c) => c === 'GET /site-editor/api/pages').length).toBeGreaterThan(before);

  // The settings no longer list it.
  await page.getByTestId('nav-settings').click();
  await expect(page.getByRole('navigation', { name: '設定の項目' }).getByRole('link', { name: 'Webサイト' })).toHaveCount(0);
  await openTab(page, 'site');
  await expect(page).toHaveURL(/#\/site$/);
  await expect(rows).toHaveCount(3);
});

test('a writer deletes a draft without a question, undoes it, and restores another from the deleted posts', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const { calls } = await open(page);
  const rows = page.getByTestId('site-post');
  await expect(rows).toHaveCount(3);
  // Only the draft can be deleted: a published post is taken back in the editor first.
  await expect(page.getByTestId('site-post-delete')).toHaveCount(1);
  await expect(page.getByTestId('site-trash')).toHaveCount(0);

  await page.getByRole('button', { name: '「合成の新しい記事」を削除' }).click();
  await expect(rows).toHaveCount(2);
  await expect(page.getByTestId('site-notice')).toContainText('「合成の新しい記事」を削除しました。');
  await expect(page.getByRole('heading', { name: /記事/ }).first()).toContainText('2 件・公開中 2 件');
  const trash = page.getByTestId('site-trash');
  await expect(trash).toContainText('削除した記事（1 件）');
  expect(calls).toContain('POST /site-editor/api/pages/20261120-c3d4/delete');

  // 元に戻す next to the message brings it back as a draft, and the deleted posts close up.
  await page.getByTestId('site-undo').click();
  await expect(rows).toHaveCount(3);
  await expect(page.getByTestId('site-notice')).toContainText('元に戻しました');
  await expect(trash).toHaveCount(0);

  // Deleted again, it is restored from the deleted posts too.
  await page.getByRole('button', { name: '「合成の新しい記事」を削除' }).click();
  await expect(rows).toHaveCount(2);
  await trash.locator('summary').click();
  await expect(page.getByTestId('site-trash-post')).toContainText('2026/11/24 に削除');
  await page.getByRole('button', { name: '「合成の新しい記事」を元に戻す' }).click();
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0)).toContainText('下書き');
  expect(calls.filter((c) => c.endsWith('/restore'))).toHaveLength(2);
});

test('a post published meanwhile is not deleted, and the message says why', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await open(page, { pages: { ok: true, pages: [{ id: '20261120-c3d4', title: '合成の新しい記事', date: '2026-11-20', published: false, savedAt: 1 }] } });
  // Someone published it after the list was read: the editor's server refuses, and the site stays as it is.
  await page.route('**/site-editor/api/pages/20261120-c3d4/delete', (route) => route.fulfill({ status: 409, json: { wge: 1, ok: false, reason: 'published' } }));
  await page.getByTestId('site-post-delete').click();
  await expect(page.getByTestId('site-notice')).toContainText('公開中のため削除できません。公開できる人か権限管理者に、非公開に戻してもらってから削除してください。');
  await expect(page.getByTestId('site-undo')).toHaveCount(0);
});

test('a person who may publish makes a published post a draft after a question in its row', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const sent: unknown[] = [];
  await open(page, { admin: true });
  await page.route('**/site-editor/api/pages/20261101-a1b2/versions', (route) =>
    route.fulfill({ json: { wge: 1, ok: true, versions: [{ id: 3, kind: 'publish', at: 2, revision: 1, live: true }, { id: 1, kind: 'publish', at: 1, revision: 0, live: false }] } }),
  );
  await page.route('**/site-editor/api/pages/20261101-a1b2/undo-publish', async (route) => {
    sent.push(route.request().postDataJSON());
    await route.fulfill({ json: { wge: 1, ok: true, draft: { revision: 1 }, published: null } });
  });
  const rows = page.getByTestId('site-post');
  await expect(rows).toHaveCount(3);
  // Only the published posts have it; the draft has 削除 instead.
  await expect(page.getByTestId('site-post-unpublish')).toHaveCount(2);
  const button = page.getByRole('button', { name: '「合成の古い記事」を非公開に戻す' });

  // The question comes in the row; やめる sends nothing.
  await button.click();
  const confirm = page.getByTestId('site-unpublish-confirm');
  await expect(confirm).toContainText('「合成の古い記事」を非公開に戻しますか？');
  await expect(rows.filter({ hasText: '合成の古い記事' }).getByTestId('site-unpublish-confirm')).toHaveCount(1);
  await page.getByTestId('site-unpublish-no').click();
  await expect(confirm).toHaveCount(0);
  expect(sent).toHaveLength(0);

  // Yes: the live version is taken off with "unpublish", not back to the version before.
  await button.click();
  await page.getByTestId('site-unpublish-yes').click();
  await expect(page.getByTestId('site-notice')).toContainText('「合成の古い記事」を非公開に戻しました。');
  await expect(confirm).toHaveCount(0);
  // The id 3 comes from the versions read just before: the live one, not the first publish.
  expect(sent).toEqual([{ versionId: 3, unpublish: true }]);
});

test('an editor server that ignores "unpublish" is reported, not taken for a draft', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await open(page, { admin: true });
  await page.route('**/site-editor/api/pages/20261101-a1b2/versions', (route) => route.fulfill({ json: { wge: 1, ok: true, versions: [{ id: 3, kind: 'publish', at: 2, revision: 1, live: true }] } }));
  await page.route('**/site-editor/api/pages/20261101-a1b2/undo-publish', (route) => route.fulfill({ json: { wge: 1, ok: true, published: { id: 1 } } }));
  await page.getByRole('button', { name: '「合成の古い記事」を非公開に戻す' }).click();
  await page.getByTestId('site-unpublish-yes').click();
  await expect(page.getByTestId('site-notice')).toContainText('まだ公開中です');
});

test('a writer who may not publish sees no 非公開に戻す, and the hint says who can', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await open(page);
  await expect(page.getByTestId('site-post')).toHaveCount(3);
  await expect(page.getByTestId('site-post-unpublish')).toHaveCount(0);
  await expect(page.getByText('公開中の記事を非公開に戻せるのは、公開できる人と権限管理者です。')).toBeVisible();
});

test('an access administrator chooses who may write and publish under the posts', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await open(page, { admin: true });
  await expect(page.getByTestId('site-post')).toHaveCount(3);
  await expect(page.getByText('あなたは書くことと公開（非公開に戻すことも）ができます。')).toBeVisible();
  const access = page.getByTestId('site-access');
  await expect(access).toBeVisible();
  await expect(access.getByRole('heading', { name: '書ける人・公開できる人' })).toHaveText('書ける人・公開できる人');
  // Without editions, nothing about the years (2026-12-04).
  await expect(page.getByTestId('site-access-common')).toHaveCount(0);
  await expect(access.getByLabel('役員会')).toBeVisible();
});

test('its first address under the settings opens the tab', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await open(page, { hash: '/#/settings/site' });
  await expect(page).toHaveURL(/#\/site$/);
  await expect(page.getByTestId('nav-site')).toHaveAttribute('aria-current', 'page');
  await expect(page.getByTestId('site-post')).toHaveCount(3);
});

test('no posts yet says how to begin', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await open(page, { pages: { ok: true, pages: [] } });
  await expect(page.getByText('まだ記事はありません。「新しい記事を書く」から始めます。')).toBeVisible();
  await expect(page.getByTestId('site-new')).toBeVisible();
});

test('the editor server down says so next to the list, with a way to try again', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await open(page, { pages: 'down' });
  await expect(page.getByRole('alert')).toContainText('Webサイトの編集サーバーにつながりません。');
  await expect(page.getByRole('button', { name: 'もう一度読み込む' })).toBeVisible();
  // The way to write stays.
  await expect(page.getByTestId('site-new')).toBeVisible();
});

test('a member who may not write has no tab, and the address explains why it is empty', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const { calls } = await open(page, { canEdit: false });
  await expect(page.getByTestId('nav-settings')).toBeVisible();
  await expect(page.getByTestId('nav-site')).toHaveCount(0);
  await expect(page.getByTestId('site-absent')).toContainText('あなたには書く権限がありません');
  expect(calls).not.toContain('GET /site-editor/api/pages');
  // A group's modules show in the row under the tabs while one of them is shown: 連絡's row, seen from its first
  // module, has no link to the site either.
  await page.getByTestId('nav-group-contact').click();
  await expect(page).toHaveURL(/#\/line$/);
  await expect(page.getByTestId('nav-sub')).toBeVisible();
  await expect(page.getByTestId('nav-site')).toHaveCount(0);
});

for (const width of [375, 320]) {
  test(`on a phone ${width}px wide the link fits in the row under the tabs, a long title wraps, and nothing scrolls sideways`, async ({ page }) => {
    await page.setViewportSize({ width, height: 812 });
    await open(page);
    await expect(page.getByTestId('site-post')).toHaveCount(3);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    // The site is shown, so 連絡 is marked and its modules are the row under the tabs: the site's link is the last.
    await expect(page.locator('.nav-group[data-group="contact"]')).toHaveClass(/is-current/);
    await expect(page.getByTestId('nav-sub').locator('a').last()).toHaveAttribute('data-testid', 'nav-site');
    const tab = await page.getByTestId('nav-site').boundingBox();
    expect(tab!.x + tab!.width).toBeLessThanOrEqual(width);
    expect((await page.getByTestId('site-new').boundingBox())!.height).toBeGreaterThanOrEqual(44);
    // Deleting a draft and opening the deleted posts keep the buttons in reach and nothing sideways.
    expect((await page.getByTestId('site-post-delete').boundingBox())!.height).toBeGreaterThanOrEqual(36);
    await page.getByTestId('site-post-delete').click();
    await page.getByTestId('site-trash').locator('summary').click();
    const restore = await page.getByTestId('site-trash-restore').boundingBox();
    expect(restore!.x + restore!.width).toBeLessThanOrEqual(width);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  });
}

test('the site\'s own pages come first, each and its translations open in the editor, and the rest is the editor\'s list', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const { calls } = await open(page, { pages: SITE });
  await expect(page.getByRole('heading', { level: 2 })).toHaveText('Webサイト');
  const pages = page.getByTestId('site-page');
  await expect(pages).toHaveCount(3);
  await expect(page.getByRole('heading', { name: /サイトのページ/ })).toContainText('5 件・公開中 4 件');
  await expect(pages.nth(0)).toContainText('合成のトップ');
  await expect(pages.nth(0)).toContainText('index.html');
  await expect(pages.nth(0)).toContainText('公開中');
  await expect(pages.nth(0).getByRole('link', { name: '合成のトップ', exact: true })).toHaveAttribute('href', '/site-editor/editor/index.html#p=top');
  await expect(pages.nth(0).getByRole('link', { name: '合成のトップ', exact: true })).toHaveAttribute('target', '_blank');
  await expect(pages.nth(0).getByTestId('site-page-translation')).toHaveText('英語版');
  await expect(pages.nth(0).getByTestId('site-page-translation')).toHaveAttribute('href', '/site-editor/editor/index.html#p=en-top');
  await expect(pages.nth(1).getByRole('link', { name: '「合成のアクセス」の英語版を開く（元のページより古い）' })).toHaveAttribute('href', '/site-editor/editor/index.html#p=en-access');
  await expect(pages.nth(2)).toContainText('合成の企画');
  await expect(pages.nth(2)).toContainText('下書き');
  await expect(pages.nth(2).getByTestId('site-page-translation')).toHaveCount(0);
  // Nothing on a site's page row changes the site: no delete, no taking it off.
  await expect(pages.getByRole('button')).toHaveCount(0);
  // Above the posts, which are listed as before.
  await expect(page.getByTestId('site-post')).toHaveCount(3);
  expect((await page.getByTestId('site-pages').boundingBox())!.y).toBeLessThan((await page.getByTestId('site-post').first().boundingBox())!.y);
  // The editor's own list for the header, the footer and the rest; 新しい記事を書く stays the main button.
  await expect(page.getByTestId('site-open')).toHaveAttribute('href', '/site-editor/editor/posts.html');
  await expect(page.getByTestId('site-open')).toHaveClass(/secondary/);
  await expect(page.getByTestId('site-new')).not.toHaveClass(/secondary/);
  await expect(page.getByTestId('site-pages')).toContainText('ヘッダー・フッターと一覧の項目（協賛など）、新しいページは「エディタを開く」から直します。');
  // One request lists both.
  expect(calls.filter((c) => c === 'GET /site-editor/api/pages')).toHaveLength(1);
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect.poll(() => calls.filter((c) => c === 'GET /site-editor/api/pages').length).toBe(2);
});

test('a blog alone lists no pages of its own', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await open(page);
  await expect(page.getByTestId('site-post')).toHaveCount(3);
  await expect(page.getByTestId('site-pages')).toHaveCount(0);
  await expect(page.getByTestId('site-open')).toBeVisible();
});

test('a site with no pages yet says where to make one', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await open(page, { pages: { ...POSTS, sitePages: [] } });
  await expect(page.getByTestId('site-pages')).toContainText('まだページはありません。「エディタを開く」から作ります。');
});

for (const width of [375, 320]) {
  test(`on a phone ${width}px wide the site's pages and their translations fit`, async ({ page }) => {
    await page.setViewportSize({ width, height: 812 });
    await open(page, { pages: SITE });
    await expect(page.getByTestId('site-page')).toHaveCount(3);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    for (const link of await page.getByTestId('site-page-translation').all()) {
      const box = (await link.boundingBox())!;
      expect(box.x + box.width).toBeLessThanOrEqual(width);
      expect(box.height).toBeGreaterThanOrEqual(36);
    }
    expect((await page.getByTestId('site-open').boundingBox())!.height).toBeGreaterThanOrEqual(44);
  });
}

test('without editions the tab is as before: the live site\'s paths, no choice of site (2026-12-04)', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const { calls } = await open(page);
  await expect(page.getByTestId('site-post')).toHaveCount(3);
  // Asked once; the 404 of a server that keeps none leaves the tab as it was.
  expect(calls.filter((c) => c === 'GET /site-editor/api/editions')).toHaveLength(1);
  await expect(page.getByTestId('site-editions')).toHaveCount(0);
  await expect(page.getByTestId('site-edition-note')).toHaveCount(0);
  await expect(page.getByTestId('site-new')).toHaveAttribute('href', '/site-editor/editor/posts.html');
  await expect(page.getByTestId('site-post').first().getByRole('link')).toHaveAttribute('href', /^\/site-editor\/editor\/index\.html#p=/);
  expect(calls.some((c) => c.includes('/site-editor/e/'))).toBe(false);
});

test('with editions a writer chooses next year\'s site, sees its own lists, and opens its editor and its place to try (2026-12-04)', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  // A new browser context: nothing chosen before.
  const { calls } = await open(page, { pages: SITE, editions: EDITIONS });
  // The live one first and chosen; its paths are its own (/e/2026), its address the site's.
  const choice = page.getByTestId('site-editions');
  await expect(choice.getByRole('button')).toHaveText(['合成 2026 年のサイト（公開中）', '合成 2027 年のサイト（準備中）', '合成 2025 年のサイト（過去）']);
  await expect(page.getByTestId('site-edition-2026')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('site-post')).toHaveCount(3);
  await expect(page.getByTestId('site-new')).toHaveAttribute('href', '/site-editor/e/2026/editor/posts.html');
  await expect(page.getByTestId('site-view')).toHaveAttribute('href', 'https://site.example.invalid/');
  await expect(page.getByTestId('site-page').first().getByRole('link', { name: '合成のトップ', exact: true })).toHaveAttribute('href', '/site-editor/e/2026/editor/index.html#p=top');
  await expect(page.getByTestId('site-page-translation').first()).toHaveAttribute('href', '/site-editor/e/2026/editor/index.html#p=en-top');
  expect(calls).toContain('GET /site-editor/e/2026/api/pages');
  expect(calls).not.toContain('GET /site-editor/api/pages');

  // Next year's: its own pages and posts, its place to try, the editor (no 新しい記事を書く: the blog runs on).
  await page.getByTestId('site-edition-2027').click();
  await expect(page.getByTestId('site-edition-2027')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('site-edition-note')).toContainText('準備中です');
  await expect(page.getByTestId('site-edition-note')).toContainText('検索には出ません');
  // One word about posts: they are written on the live site (nothing about writing them in the editor here).
  await expect(page.getByTestId('site-preparing-hint')).toHaveText('ページはエディタ（別のタブ）で書きます。書いた内容は自動で下書きに保存され、「公開」を押すまで試しの場所には出ません。記事は「合成 2026 年のサイト」（公開中のサイト）で書きます。');
  await expect(page.getByTestId('site-panel')).not.toContainText('記事もページもエディタ');
  await expect(page.getByTestId('site-panel')).not.toContainText('読む人に届ける記事');
  await expect(page.getByTestId('site-page')).toHaveCount(1);
  await expect(page.getByTestId('site-page').getByRole('link')).toHaveText('合成の来年のトップ');
  await expect(page.getByTestId('site-page').getByRole('link')).toHaveAttribute('href', '/site-editor/e/2027/editor/index.html#p=top');
  await expect(page.getByTestId('site-post')).toHaveCount(1);
  await expect(page.getByTestId('site-new')).toHaveCount(0);
  await expect(page.getByTestId('site-open')).toHaveAttribute('href', '/site-editor/e/2027/editor/posts.html');
  await expect(page.getByTestId('site-open')).toHaveClass(/^button$/);
  await expect(page.getByTestId('site-view')).toHaveAttribute('href', 'https://preview.example.invalid/2027/');
  expect(calls).toContain('GET /site-editor/e/2027/api/pages');
  // Kept in this browser: opening the tab again comes back to next year's.
  await page.reload();
  await expect(page.getByTestId('site-edition-2027')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('site-page').getByRole('link')).toHaveText('合成の来年のトップ');
});

test('a past edition is read only: no editor to open, no delete, and says so (2026-12-04)', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.addInitScript(() => window.localStorage.setItem('smm.site.edition', '2025'));
  await open(page, { pages: SITE, editions: EDITIONS, admin: true });
  await expect(page.getByTestId('site-edition-2025')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('site-edition-note')).toContainText('過去のサイトです。読むだけ');
  await expect(page.getByTestId('site-post')).toHaveCount(1);
  await expect(page.getByTestId('site-post-delete')).toHaveCount(0);
  await expect(page.getByTestId('site-open')).toHaveCount(0);
  await expect(page.getByTestId('site-new')).toHaveCount(0);
  await expect(page.getByTestId('site-view')).toHaveAttribute('href', 'https://site.example.invalid/2025/');
  // Who may write and publish stays for the access administrators: one rule for every edition, said so.
  await expect(page.getByTestId('site-access').getByRole('heading', { level: 3 })).toHaveText('書ける人・公開できる人（全部の年のサイトに共通）');
  await expect(page.getByTestId('site-access-common')).toContainText('どの年のサイトにも同じように効きます');
});

test('an edition no longer kept falls back to the live one, and a list that cannot be read says so (2026-12-04)', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.addInitScript(() => window.localStorage.setItem('smm.site.edition', '2024'));
  await open(page, { pages: SITE, editions: EDITIONS });
  await expect(page.getByTestId('site-edition-2026')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('site-post')).toHaveCount(3);

  // The same address again (only the hash): read afresh.
  await open(page, { pages: SITE, editions: 'down' });
  await page.reload();
  await expect(page.getByRole('alert')).toContainText('サイトの版の一覧を読み込めませんでした');
  await expect(page.getByTestId('site-post')).toHaveCount(0);
});

test('the choice of site fits a phone (2026-12-04)', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 800 });
  await open(page, { pages: SITE, editions: EDITIONS });
  await page.getByTestId('site-edition-2027').click();
  await expect(page.getByTestId('site-page').getByRole('link')).toHaveText('合成の来年のトップ');
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
  for (const id of ['2026', '2027', '2025']) {
    const box = await page.getByTestId(`site-edition-${id}`).boundingBox();
    expect(box!.height, id).toBeGreaterThanOrEqual(44);
  }
});

test("a person who writes posts only is told once, on next year's site, that posts are written on the live site (2026-12-04)", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.addInitScript(() => window.localStorage.setItem('smm.site.edition', '2027'));
  await open(page, { pages: SITE, editions: EDITIONS, scoped: { posts: true, pages: false } });
  await expect(page.getByTestId('site-edition-2027')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('site-preparing-hint')).toHaveText('記事は「合成 2026 年のサイト」（公開中のサイト）で書きます。');
  await expect(page.getByTestId('site-new')).toHaveCount(0);
  const panel = page.getByTestId('site-panel');
  await expect(panel).not.toContainText('記事はエディタ（別のタブ）で書きます');
  await expect(panel).not.toContainText('読む人に届ける記事');
  await expect(panel.getByText('記事は「合成 2026 年のサイト」')).toHaveCount(1);
  // The live site, the same person: writes posts there as before.
  await page.getByTestId('site-edition-2026').click();
  await expect(page.getByTestId('site-new')).toBeVisible();
  await expect(page.getByTestId('site-preparing-hint')).toHaveCount(0);
  await expect(panel).toContainText('記事はエディタ（別のタブ）で書きます。');
});

test("an access administrator on next year's site sees who may write and publish as common to every year (2026-12-04)", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.addInitScript(() => window.localStorage.setItem('smm.site.edition', '2027'));
  await open(page, { pages: SITE, editions: EDITIONS, admin: true });
  await expect(page.getByTestId('site-edition-2027')).toHaveAttribute('aria-pressed', 'true');
  const access = page.getByTestId('site-access');
  await expect(access.getByRole('heading', { level: 3 })).toHaveText('書ける人・公開できる人（全部の年のサイトに共通）');
  await expect(page.getByTestId('site-access-common')).toHaveText('ここで選ぶ人と範囲ごとの分け方は、上で選んだ年だけでなく、どの年のサイトにも同じように効きます。');
  await expect(access.getByLabel('役員会')).toBeVisible();
});
