import { readFileSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { expect, loginAs, resetSample, tabRow, test } from './fixtures.js';

// Where the modules sit (src/client/navLayout.ts, 2026-11-29). From 1100px: a column on the left with every module,
// one press each. Narrower: the row of tabs; a group's tab (連絡・運営) opens the module opened last in the group, and
// the group's modules stay in a row under the tabs. The password book's answer is a stand-in.

async function start(page: Page, o: { vault?: boolean; rentalStopped?: boolean } = {}) {
  await resetSample(page);
  await page.route('**/api/vault/meta', (route) => route.fulfill({ json: { enabled: true, canOpen: o.vault ?? true, canAdminister: false, revealMinutes: 10, freshUntil: null } }));
  if (o.rentalStopped) await page.route('**/api/rental/me', (route) => route.fulfill({ json: { enabled: false, permissions: [] } }));
  await loginAs(page, 'u-editor-a');
}

const TOP = ['ホーム', 'タスク', 'メール', '連絡▾', '運営▾', 'Bot', '設定'];

test('on a PC every module is in the column on the left, one press each, and the groups are headings', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await start(page);
  await page.goto('/#/home');
  await expect.poll(() => tabRow(page)).toEqual(TOP);
  const nav = page.getByRole('navigation', { name: '機能' });
  await expect(nav).toHaveClass(/is-side/);
  await expect(nav.getByRole('link')).toHaveText(['ホーム', 'タスク', 'メール', '公式LINE', '連絡先', '掲示板', '会計', '物品貸出', 'パスワード帳', 'Bot', '設定']);
  // Nothing opens or closes: the groups are headings that name their lists.
  await expect(nav.getByRole('button')).toHaveCount(0);
  await expect(page.getByTestId('nav-group-contact')).toHaveText('連絡');
  await expect(page.getByRole('list', { name: '連絡' }).getByRole('link')).toHaveText(['公式LINE', '連絡先', '掲示板']);
  await expect(page.getByRole('list', { name: '運営' }).getByRole('link')).toHaveText(['会計', '物品貸出', 'パスワード帳']);
  await expect(page.getByTestId('nav-sub')).toHaveCount(0);

  // The column is 200px on the left; the header keeps the full width and the page starts beside the column.
  const column = (await nav.boundingBox())!;
  expect(Math.round(column.x)).toBe(0);
  expect(Math.round(column.width)).toBe(200);
  expect(Math.round((await page.locator('.masthead').boundingBox())!.width)).toBe(1280);
  expect(Math.round((await page.locator('.layout').boundingBox())!.x)).toBe(200);
  for (const size of await nav.getByRole('link').evaluateAll((els) => els.map((el) => [el.getBoundingClientRect().height, parseFloat(getComputedStyle(el).fontSize)]))) {
    expect(size[0]).toBeGreaterThanOrEqual(36);
    expect(size[1]).toBeGreaterThanOrEqual(14);
  }

  // One press from anywhere to the board, and one more to the books of another group.
  await page.getByTestId('nav-board').click();
  await expect(page).toHaveURL(/#\/board$/);
  await expect(page.getByTestId('nav-board')).toHaveAttribute('aria-current', 'page');
  await page.getByTestId('nav-books').click();
  await expect(page).toHaveURL(/#\/books$/);
  await expect(page.getByTestId('nav-books')).toHaveAttribute('aria-current', 'page');
  await expect(nav.locator('[aria-current="page"]')).toHaveCount(1);
  await page.getByTestId('nav-inbox').click();
  await expect(page).toHaveURL(/#\/all$/);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(1280);
});

test('the column stays in view while a long page scrolls, and a low window still reaches its last link', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await start(page);
  await page.goto('/#/home');
  await expect(page.getByTestId('nav-settings')).toBeVisible();
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(300);
  const first = (await page.getByTestId('nav-home').boundingBox())!;
  expect(first.y).toBeGreaterThanOrEqual(0);
  expect(first.y).toBeLessThan(40);

  // A notebook at 150% (about 1280×600), on a page with little on it: the page scrolls far enough to show 設定.
  await page.setViewportSize({ width: 1280, height: 600 });
  await page.goto('/#/bot');
  await expect(page.getByTestId('bot')).toBeVisible();
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  const last = (await page.getByTestId('nav-settings').boundingBox())!;
  expect(last.y + last.height).toBeLessThanOrEqual(600);
  await expect(page.getByTestId('nav-home')).toBeInViewport();
});

test('narrower than 1100px: a group’s tab opens the module opened last in it, and the group’s modules stay under the tabs', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 800 });
  await start(page);
  await page.goto('/#/all');
  await expect.poll(() => tabRow(page)).toEqual(TOP);
  const nav = page.getByRole('navigation', { name: '機能', exact: true });
  await expect(nav).not.toHaveClass(/is-side/);
  await expect(nav.getByRole('link')).toHaveCount(7);
  await expect(page.getByTestId('nav-sub')).toHaveCount(0);

  // Nothing opened in the group yet: its first module, and the tab says so.
  const contact = page.getByTestId('nav-group-contact');
  await expect(contact).toHaveAttribute('href', '#/line');
  await expect(contact).toHaveAccessibleName(/^連絡\s?（公式LINEを開く）$/);
  await contact.click();
  await expect(page).toHaveURL(/#\/line$/);
  const sub = page.getByTestId('nav-sub');
  await expect(sub.getByRole('link')).toHaveText(['公式LINE', '連絡先', '掲示板']);
  await expect(page.getByTestId('nav-line')).toHaveAttribute('aria-current', 'page');
  await expect(page.locator('.nav-group[data-group="contact"]')).toHaveClass(/is-current/);
  await expect(contact).toHaveAccessibleName(/^連絡\s?（表示中：公式LINE）$/);
  // The row sits right under the tabs, over the page, and both span the window.
  const tabs = (await nav.boundingBox())!;
  const row = (await sub.boundingBox())!;
  expect(Math.round(row.y)).toBe(Math.round(tabs.y + tabs.height));
  expect(Math.round(row.width)).toBe(1024);
  expect(Math.round((await page.locator('.layout').boundingBox())!.y)).toBeGreaterThanOrEqual(Math.round(row.y + row.height));

  // A neighbour in the group is one press, and the group remembers it.
  await page.getByTestId('nav-board').click();
  await expect(page).toHaveURL(/#\/board$/);
  await expect(page.getByTestId('nav-board')).toHaveAttribute('aria-current', 'page');
  await page.getByTestId('nav-inbox').click();
  await expect(page).toHaveURL(/#\/all$/);
  await expect(sub).toHaveCount(0);
  await expect(contact).toHaveAttribute('href', '#/board');
  await expect(contact).toHaveAccessibleName(/^連絡\s?（掲示板を開く）$/);
  await contact.click();
  await expect(page).toHaveURL(/#\/board$/);

  // Kept on this device across a reload; the other group has its own.
  await page.goto('/#/home');
  await page.reload();
  await expect(page.getByTestId('nav-group-contact')).toHaveAttribute('href', '#/board');
  const ops = page.getByTestId('nav-group-ops');
  await expect(ops).toHaveAttribute('href', '#/books');
  await ops.click();
  await expect(page).toHaveURL(/#\/books$/);
  await expect(page.getByTestId('nav-sub').getByRole('link')).toHaveText(['会計', '物品貸出', 'パスワード帳']);
  await page.getByTestId('nav-vault').click();
  await expect(page).toHaveURL(/#\/vault$/);
  await page.getByTestId('nav-home').click();
  await expect(page.getByTestId('nav-group-ops')).toHaveAttribute('href', '#/vault');
});

test('the tabs stay at the top while the row under them scrolls away, and the shown group’s tab brings the row back', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 420 });
  await start(page);
  await page.goto('/#/board');
  const sub = page.getByTestId('nav-sub');
  await expect(sub).toBeVisible();
  expect(await page.locator('.global-nav').evaluate((el) => getComputedStyle(el).position)).toBe('sticky');
  expect(await sub.evaluate((el) => getComputedStyle(el).position)).toBe('static');
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(100);
  const before = await page.evaluate(() => window.scrollY);
  expect((await page.locator('.global-nav').boundingBox())!.y).toBeLessThanOrEqual(Math.max(0, 164 - before));
  const url = page.url();
  await page.getByTestId('nav-group-contact').click();
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
  expect(page.url()).toBe(url);
  await expect(sub).toBeInViewport();
});

test('by keyboard: the tabs in order, then the row under them', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 800 });
  await start(page);
  await page.goto('/#/home');
  await page.getByTestId('nav-inbox').focus();
  await page.keyboard.press('Tab');
  await expect(page.getByTestId('nav-group-contact')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/#\/line$/);
  await expect(page.getByTestId('nav-group-contact')).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.getByTestId('nav-group-ops')).toBeFocused();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await expect(page.getByTestId('nav-settings')).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.getByTestId('nav-line')).toBeFocused();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await expect(page.getByTestId('nav-board')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/#\/board$/);
});

for (const width of [375, 320]) {
  test(`on a phone ${width}px wide the seven tabs fit at 14px on one line, and a group’s row spans the screen`, async ({ page }) => {
    await page.setViewportSize({ width, height: 760 });
    await start(page);
    await page.goto('/#/all');
    await expect.poll(() => tabRow(page)).toEqual(TOP);
    const row = page.locator('.global-nav > ul > li > a');
    await expect(row).toHaveCount(7);
    for (const box of await row.evaluateAll((els) => els.map((el) => el.getBoundingClientRect()))) {
      expect(box.height).toBeGreaterThanOrEqual(44);
      expect(box.right).toBeLessThanOrEqual(width);
    }
    const labels = await page.locator('.global-nav > ul > li > a > span').evaluateAll((els) =>
      els.map((el) => [el.textContent, getComputedStyle(el).fontSize, Math.round(el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight))] as const),
    );
    for (const [label, size, lines] of labels) {
      expect(size, `${label}`).toBe('14px');
      expect(lines, `${label} on one line`).toBe(1);
    }
    // One press on 運営 opens its first module, with the group's modules in a row as wide as the screen.
    await page.getByTestId('nav-group-ops').click();
    await expect(page).toHaveURL(/#\/books$/);
    const sub = (await page.getByTestId('nav-sub').boundingBox())!;
    expect(Math.round(sub.x)).toBe(0);
    expect(Math.round(sub.width)).toBe(width);
    const links = await page.getByTestId('nav-sub').locator('a').evaluateAll((els) => els.map((el) => [el.getBoundingClientRect().height, el.getBoundingClientRect().right, parseFloat(getComputedStyle(el).fontSize)]));
    expect(links).toHaveLength(3);
    for (const [height, right, font] of links) {
      expect(height).toBeGreaterThanOrEqual(48);
      expect(right).toBeLessThanOrEqual(width);
      expect(font).toBe(14);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await page.getByTestId('nav-vault').click();
    await expect(page).toHaveURL(/#\/vault$/);
    await expect(page.getByTestId('nav-vault')).toHaveAttribute('aria-current', 'page');
  });
}

for (const width of [1280, 1024]) {
  test(`rental stopped and no password book at ${width}px: 会計 stands alone in the 運営 group’s place`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await start(page, { vault: false, rentalStopped: true });
    await page.goto('/#/home');
    await expect.poll(() => tabRow(page)).toEqual(['ホーム', 'タスク', 'メール', '連絡▾', '会計', 'Bot', '設定']);
    await expect(page.getByTestId('nav-group-ops')).toHaveCount(0);
    await page.getByTestId('nav-books').click();
    await expect(page).toHaveURL(/#\/books$/);
    await expect(page.getByTestId('nav-books')).toHaveAttribute('aria-current', 'page');
    // A module that stands alone has no row under the tabs.
    await expect(page.getByTestId('nav-sub')).toHaveCount(0);
  });
}

// The rental screens are plain HTML with their own CSS and nav.js. This test server does not serve them, so the
// files are answered as they are at an address of the same origin (the same localStorage as the app), without the
// rental screen's own script.
async function rentalScreen(page: Page): Promise<Page> {
  const html = readFileSync('src/rental-web/index.html', 'utf8')
    .replace('<link rel="stylesheet" href="/rental/styles.css">', `<style>${readFileSync('src/rental-web/styles.css', 'utf8')}</style>`)
    .replace('<link rel="stylesheet" href="/rental/dayof.css">', '')
    .replace('<link rel="manifest" href="/rental/manifest.webmanifest">', '')
    .replace('<script src="/rental/nav.js" defer></script>', '')
    .replace('<script src="/rental/app.js" defer></script>', '')
    .replace('<script src="/rental/dayof.js" defer></script>', '')
    .replace('</body>', `<script>${readFileSync('src/rental-web/nav.js', 'utf8')}</script></body>`);
  const rental = await page.context().newPage();
  await rental.route('**/rental-screen-as-files', (route) => route.fulfill({ contentType: 'text/html; charset=utf-8', body: html }));
  await rental.goto('/rental-screen-as-files');
  return rental;
}

test('the rental screen: its group’s modules sit under the tabs and 連絡 goes where the app left it; on a PC the same column', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 800 });
  await start(page);
  // The app opened the board last in 連絡.
  await page.goto('/#/board');
  await expect(page.getByTestId('nav-board')).toHaveAttribute('aria-current', 'page');

  const rental = await rentalScreen(page);
  await rental.setViewportSize({ width: 1024, height: 800 });
  expect(await tabRow(rental)).toEqual(TOP);
  const nav = rental.getByRole('navigation', { name: '機能' });
  // The row of tabs, then this screen's group: 会計 and 物品貸出 (パスワード帳 waits for the server's word).
  await expect(nav.getByRole('link')).toHaveText([/^ホーム$/, /^タスク$/, /^メール$/, /^連絡/, /^運営/, /^会計$/, /^物品貸出$/, /^Bot$/, /^設定$/]);
  await expect(rental.locator('#nav-menu-ops a[aria-current="page"]')).toHaveText('物品貸出');
  await expect(rental.locator('#nav-menu-contact')).toBeHidden();
  await expect(rental.locator('.nav-group-label').first()).toBeHidden();
  const tabs = (await nav.boundingBox())!;
  const row = (await rental.locator('#nav-menu-ops').boundingBox())!;
  expect(Math.round(row.y)).toBe(Math.round(tabs.y + tabs.height));
  expect(Math.round(row.width)).toBe(1024);
  expect(Math.round((await rental.locator('main').boundingBox())!.y)).toBeGreaterThanOrEqual(Math.round(row.y + row.height));
  // 連絡 points at the board (opened last in the app), and this screen is remembered for 運営.
  const contact = rental.locator('.nav-group[data-group="contact"] > .nav-group-link');
  await expect(contact).toHaveAttribute('href', '/#/board');
  await expect(contact).toHaveAccessibleName(/^連絡\s?（掲示板を開く）$/);
  expect(await rental.evaluate(() => JSON.parse(localStorage.getItem('iy-nav-last') ?? '{}'))).toEqual({ contact: 'board', ops: 'rental' });
  // The screen's own group: its tab does not reload the screen.
  const loaded = await rental.evaluate(() => performance.timeOrigin);
  await rental.locator('.nav-group[data-group="ops"] > .nav-group-link').click();
  expect(await rental.evaluate(() => performance.timeOrigin)).toBe(loaded);

  // A phone: the same row, as wide as the screen, 14px, nothing sideways.
  await rental.setViewportSize({ width: 320, height: 760 });
  const phone = await rental.locator('#nav-menu-ops > li:not([hidden]) > a').evaluateAll((els) => els.map((el) => [el.getBoundingClientRect().height, el.getBoundingClientRect().right, parseFloat(getComputedStyle(el).fontSize)]));
  expect(phone).toHaveLength(2);
  for (const [height, right, font] of phone) {
    expect(height).toBeGreaterThanOrEqual(48);
    expect(right).toBeLessThanOrEqual(320);
    expect(font).toBe(14);
  }
  expect(await rental.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);

  // A PC: the column on the left with every module shown to this person, the groups as headings.
  await rental.setViewportSize({ width: 1280, height: 800 });
  await expect(nav.getByRole('link')).toHaveText(['ホーム', 'タスク', 'メール', '公式LINE', '連絡先', '掲示板', '会計', '物品貸出', 'Bot', '設定']);
  await expect(rental.locator('.nav-group-label')).toHaveText(['連絡', '運営']);
  const column = (await nav.boundingBox())!;
  expect(Math.round(column.x)).toBe(0);
  expect(Math.round(column.width)).toBe(200);
  expect((await rental.locator('main').boundingBox())!.x).toBeGreaterThanOrEqual(200);
  expect(Math.round((await rental.locator('.masthead').boundingBox())!.width)).toBe(1280);
  expect(await rental.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(1280);
  await rental.close();
});
