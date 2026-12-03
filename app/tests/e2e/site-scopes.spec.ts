import type { Page } from '@playwright/test';
import type { SiteEditorAccess, SiteEditorAccessResponse, SiteEditorMetaResponse } from '../../src/shared/site-editor.js';
import { expect, test } from './fixtures.js';

// 範囲ごとに分ける on the Webサイト tab (2026-11-30, 編集の分担 G8). The server is a stand-in (page.route): the Discord
// login's answers, the editor's meta and lists, its ping (with the data types, or without), and who may write and
// publish, on a server that turns the split on (scopesEnabled) or not. Every name and ID is synthetic.

const NOBODY = { departments: [], userIds: [] };

async function open(page: Page, o: { types?: { id: string; label: string }[] | 'down'; scopes?: SiteEditorAccess['scopes']; meta?: Partial<SiteEditorMetaResponse>; off?: boolean } = {}) {
  const puts: unknown[] = [];
  const calls: string[] = [];
  const on = o.off ? {} : { scopesEnabled: true as const };
  let access: SiteEditorAccess = { editors: { everyone: true, departments: [], userIds: [] }, publishers: NOBODY, ...(o.scopes ? { scopes: o.scopes } : {}), version: 3, updatedAt: null, updatedByName: null };
  await page.route(/\/(api|site-editor)\//, async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const respond = (json: unknown, status = 200) => route.fulfill({ status, json });
    calls.push(`${request.method()} ${path}`);
    const admin = !o.meta;
    switch (`${request.method()} ${path}`) {
      case 'GET /api/session':
        return respond({
          demoAuthentication: false,
          authMode: 'discord',
          user: { id: 'iy-000009', displayName: '合成 次郎', roleLabel: '合成甲部', canManageAccess: admin },
          account: { initialLoginId: 'iy-000009', studentId: '21000009', departments: ['合成甲部'], signIn: { previousLoginAt: null, failedSince: 0 } },
          degraded: false,
          passwordPolicy: { minLength: 12, maxLength: 128 },
          sessionDays: 14,
        });
      case 'GET /api/site-editor/meta':
        return respond({ enabled: true, canEdit: true, canPublish: admin, canAdminister: admin, editorUrl: '/site-editor/editor/posts.html', siteUrl: null, ...o.meta } satisfies SiteEditorMetaResponse);
      case 'GET /site-editor/api/pages':
        return respond({
          ok: true,
          pages: [{ id: '20261130-a1b2', title: '合成の記事', date: '2026-11-30', published: false, savedAt: 1 }],
          sitePages: [{ id: 'top', title: '合成のトップ', date: null, published: true, savedAt: 1, path: 'index.html', livePath: 'index.html' }],
        });
      case 'GET /site-editor/api/deleted-pages':
        return respond({ wge: 1, ok: true, pages: [] });
      case 'GET /site-editor/api/ping':
        if (o.types === 'down') return respond({ wge: 1, ok: false, reason: 'unavailable', message: 'Webサイトの編集サーバーにつながりません。' }, 502);
        return respond({ wge: 1, ok: true, site: true, ...(o.types ? { types: o.types } : {}) });
      case 'GET /api/site-editor/access':
        return respond({
          access,
          ...on,
          choices: { departments: ['合成甲部', '合成乙課', '合成丙課'], people: [{ id: 'iy-000009', name: '合成 次郎', departments: ['合成甲部'] }] },
        } satisfies SiteEditorAccessResponse);
      case 'PUT /api/site-editor/access': {
        const body = request.postDataJSON() as SiteEditorAccess & { expectedVersion: number };
        puts.push(body);
        access = { ...access, editors: body.editors, publishers: body.publishers, scopes: body.scopes, version: access.version + 1, updatedAt: '2026-11-30T10:00:00.000Z', updatedByName: '合成 次郎' };
        if (Object.keys(access.scopes ?? {}).length === 0) delete access.scopes;
        return respond({ access, ...on, choices: { departments: ['合成甲部', '合成乙課', '合成丙課'], people: [{ id: 'iy-000009', name: '合成 次郎', departments: ['合成甲部'] }] } });
      }
      default:
        return respond({ error: 'not_found' }, 404);
    }
  });
  await page.goto('/#/site');
  return { puts, calls };
}

test('on a server that does not turn the split on, the screen is as before: no kinds, no ping, a save without them', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const { puts, calls } = await open(page, { off: true, types: [{ id: 'exhibitor', label: '合成の出展' }] });
  await expect(page.getByTestId('site-access')).toBeVisible();
  await expect(page.getByTestId('site-scopes')).toHaveCount(0);
  await page.getByRole('radio', { name: '選んだ部局と人だけ' }).check();
  await page.getByTestId('site-access-save').click();
  await expect(page.getByText('保存しました。次に開いたときから効きます。')).toBeVisible();
  expect(puts).toEqual([{ editors: { everyone: false, departments: [], userIds: [] }, publishers: NOBODY, expectedVersion: 3 }]);
  expect(calls).not.toContain('GET /site-editor/api/ping');
});

test('an access administrator splits a data type off for a department, and takes a kind back to the whole site\'s rule', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const { puts } = await open(page, { types: [{ id: 'exhibitor', label: '合成の出展' }, { id: 'sponsor', label: '合成の協賛' }] });
  const scopes = page.getByTestId('site-scopes');
  await expect(scopes.getByRole('heading', { name: '範囲ごとに分ける' })).toBeVisible();
  const rows = scopes.getByTestId('site-scope');
  await expect(rows).toHaveCount(5);
  await expect(rows.nth(0)).toContainText('ブログの記事');
  await expect(rows.nth(3)).toContainText('データ「合成の出展」');
  await expect(rows.nth(3)).toContainText('全体の決まりどおり');
  await expect(page.getByTestId('site-access-save')).toBeDisabled();

  // 分ける starts from the whole site's rule (nothing changes yet), then 合成甲部 writes and publishes.
  await page.getByRole('button', { name: 'データ「合成の出展」を分ける' }).click();
  const fields = page.getByRole('group', { name: 'データ「合成の出展」の書ける人・公開できる人' });
  await expect(fields.getByRole('radio', { name: '委員全員' })).toBeChecked();
  await fields.getByRole('radio', { name: '選んだ部局と人だけ' }).check();
  await fields.locator('fieldset').nth(0).getByRole('checkbox', { name: '合成甲部' }).check();
  await fields.locator('fieldset').nth(1).getByRole('checkbox', { name: '合成甲部' }).check();
  await expect(rows.nth(3)).toContainText('書ける：合成甲部／公開：合成甲部');
  // The whole site's choosers above are untouched.
  await expect(page.getByRole('radio', { name: '委員全員' }).first()).toBeChecked();
  await page.getByTestId('site-access-save').click();
  await expect(page.getByText('保存しました。次に開いたときから効きます。')).toBeVisible();
  expect(puts).toEqual([
    {
      editors: { everyone: true, departments: [], userIds: [] },
      publishers: NOBODY,
      scopes: { 'type:exhibitor': { editors: { everyone: false, departments: ['合成甲部'], userIds: [] }, publishers: { departments: ['合成甲部'], userIds: [] }, label: '合成の出展' } },
      expectedVersion: 3,
    },
  ]);

  // Back to the whole site's rule, then saved: no kinds of their own.
  await page.getByRole('button', { name: 'データ「合成の出展」を全体の決まりに戻す' }).click();
  await expect(rows.nth(3)).toContainText('全体の決まりどおり');
  await page.getByTestId('site-access-save').click();
  await expect.poll(() => puts.length).toBe(2);
  expect((puts[1] as { scopes: unknown }).scopes).toEqual({});
});

test('without data types on the editor\'s server, the three kinds can still be split, and a type split before stays listed', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await open(page, { scopes: { 'type:sponsor': { editors: { everyone: false, departments: ['合成乙課'], userIds: [] }, publishers: NOBODY, label: '合成の協賛' } } });
  const scopes = page.getByTestId('site-scopes');
  await expect(scopes.getByTestId('site-scopes-no-types')).toContainText('型の宣言（types.json）が要ります');
  const rows = scopes.getByTestId('site-scope');
  await expect(rows).toHaveCount(4);
  await expect(rows.nth(3)).toContainText('データ「合成の協賛」（編集サーバーに今はない型）');
  await expect(rows.nth(3)).toContainText('書ける：合成乙課／公開：権限管理者だけ');
  await expect(page.getByRole('button', { name: '共通の部分（ヘッダー・フッター）を分ける' })).toBeVisible();
});

test('an editor\'s server that cannot be reached says so for the types, with a way to try again', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await open(page, { types: 'down' });
  await expect(page.getByTestId('site-scopes')).toContainText('データの型を読み込めませんでした');
  await expect(page.getByTestId('site-scopes').getByRole('button', { name: 'もう一度読み込む' })).toBeVisible();
  await expect(page.getByTestId('site-scope')).toHaveCount(3);
});

test('a member who writes a kind of their own only opens the editor, without the posts\' list', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await open(page, { meta: { canEdit: true, canPublish: false, canAdminister: false, canEditPosts: false, canEditPages: false } });
  await expect(page.getByTestId('site-open')).toHaveText('エディタを開く');
  await expect(page.getByTestId('site-open')).not.toHaveClass(/secondary/);
  await expect(page.getByTestId('site-new')).toHaveCount(0);
  await expect(page.getByTestId('site-scoped-hint')).toContainText('記事は書けません');
  await expect(page.getByTestId('site-post')).toHaveCount(0);
  await expect(page.getByTestId('site-pages')).toHaveCount(0);
  await expect(page.getByTestId('site-access')).toHaveCount(0);
});

test('a member who writes the posts but not the site\'s pages sees the posts only, and the hint says posts (2026-12-03)', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await open(page, { meta: { canEdit: true, canPublish: false, canAdminister: false, canEditPosts: true, canEditPages: false } });
  await expect(page.getByTestId('site-post')).toHaveCount(1);
  await expect(page.getByTestId('site-pages')).toHaveCount(0);
  await expect(page.getByTestId('site-panel')).toContainText('記事はエディタ（別のタブ）で書きます。');
  await expect(page.getByTestId('site-new')).toBeVisible();
});

test('a member who writes the site\'s pages only sees them, without the posts (2026-12-03)', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await open(page, { meta: { canEdit: true, canPublish: false, canAdminister: false, canEditPosts: false, canEditPages: true } });
  await expect(page.getByTestId('site-page')).toHaveCount(1);
  await expect(page.getByTestId('site-page').getByRole('link', { name: '合成のトップ', exact: true })).toHaveAttribute('href', '/site-editor/editor/index.html#p=top');
  await expect(page.getByTestId('site-post')).toHaveCount(0);
  await expect(page.getByTestId('site-new')).toHaveCount(0);
  await expect(page.getByTestId('site-open')).not.toHaveClass(/secondary/);
});

for (const width of [375, 320]) {
  test(`the kinds fit a phone ${width}px wide`, async ({ page }) => {
    await page.setViewportSize({ width, height: 812 });
    await open(page, { types: [{ id: 'exhibitor', label: 'とても長い名前の合成のデータの型'.repeat(2) }] });
    await page.getByRole('button', { name: 'ブログの記事を分ける' }).click();
    await expect(page.getByRole('group', { name: 'ブログの記事の書ける人・公開できる人' })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    const button = await page.getByRole('button', { name: 'ブログの記事を全体の決まりに戻す' }).boundingBox();
    expect(button!.x + button!.width).toBeLessThanOrEqual(width);
  });
}
