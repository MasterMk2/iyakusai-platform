import { readFileSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { expect, loginAs, resetSample, tabRow, test } from './fixtures.js';

// Where the modules sit (src/client/navLayout.ts, 2026-11-29): a row of tabs on every width. A group's tab
// (連絡・運営) opens the module opened last in the group, and the group's modules stay in a row under the tabs.
// Everything is a plain link; nothing opens or closes. The password book's answer is a stand-in.

async function start(page: Page, o: { vault?: boolean; rentalStopped?: boolean } = {}) {
  await resetSample(page);
  await page.route('**/api/vault/meta', (route) => route.fulfill({ json: { enabled: true, canOpen: o.vault ?? true, canAdminister: false, revealMinutes: 10, freshUntil: null } }));
  if (o.rentalStopped) await page.route('**/api/rental/me', (route) => route.fulfill({ json: { enabled: false, permissions: [] } }));
  await loginAs(page, 'u-editor-a');
}

const TOP = ['ホーム', 'タスク', 'メール', '連絡▾', '運営▾', 'Bot', '設定'];

test('a group’s tab opens the module opened last in it, and the group’s modules stay under the tabs; mail stays one press away', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await start(page);
  await page.goto('/#/all');
  await expect.poll(() => tabRow(page)).toEqual(TOP);
  const nav = page.getByRole('navigation', { name: '機能', exact: true });
  await expect(nav.getByRole('link')).toHaveCount(7);
  // Nothing opens or closes: no button among the tabs, and no row under them until a group's module is shown.
  await expect(nav.getByRole('button')).toHaveCount(0);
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
  expect(Math.round(row.width)).toBe(1280);
  expect(Math.round((await page.locator('.layout').boundingBox())!.y)).toBeGreaterThanOrEqual(Math.round(row.y + row.height));

  // A neighbour in the group is one press, and the group remembers it.
  await page.getByTestId('nav-board').click();
  await expect(page).toHaveURL(/#\/board$/);
  await expect(page.getByTestId('nav-board')).toHaveAttribute('aria-current', 'page');
  await page.getByTestId('nav-inbox').click();
  await expect(page).toHaveURL(/#\/all$/);
  await expect(page.getByTestId('nav-inbox')).toHaveAttribute('aria-current', 'page');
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
  await expect(page.getByTestId('nav-sub').getByRole('link')).toHaveText(['会計', '物品貸出', 'パスワード帳', '印刷']);
  await page.getByTestId('nav-vault').click();
  await expect(page).toHaveURL(/#\/vault$/);
  await page.getByTestId('nav-home').click();
  await expect(page.getByTestId('nav-group-ops')).toHaveAttribute('href', '#/vault');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(1280);
});

test('the tabs stay at the top while the row under them scrolls away, and the shown group’s tab brings the row back', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 420 });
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

test('a screen under the row leaves the row out of its least height, so a short screen does not scroll for it', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await start(page);
  const least = () => page.locator('.layout').evaluate((el) => parseFloat(getComputedStyle(el).minHeight));
  // Tasks: the header (60px with its line) and the tabs (53px). The board, in 連絡: the row under the tabs too (45px).
  await page.goto('/#/tasks');
  await expect(page.getByTestId('nav-tasks')).toHaveAttribute('aria-current', 'page');
  expect(await least()).toBe(800 - 60 - 53);
  await page.goto('/#/board');
  await expect(page.getByTestId('nav-sub')).toBeVisible();
  expect(Math.round((await page.getByTestId('nav-sub').boundingBox())!.height)).toBe(45);
  expect(await least()).toBe(800 - 60 - 53 - 45);
});

test('by keyboard: the tabs in order, then the row under them', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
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
    expect(Math.round(sub.height)).toBe(49);
    const links = await page.getByTestId('nav-sub').locator('a').evaluateAll((els) => els.map((el) => [el.getBoundingClientRect().height, el.getBoundingClientRect().right, parseFloat(getComputedStyle(el).fontSize)]));
    expect(links).toHaveLength(4);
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

// 会計 stood alone in the 運営 group's place until 印刷 (2026-11-30), which is for everyone: a group of one is now
// only reached without 会計 (tests/unit/nav-consistency.test.ts).
test('rental stopped and no password book: 運営 keeps 会計 and 印刷', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await start(page, { vault: false, rentalStopped: true });
  await page.goto('/#/home');
  await expect.poll(() => tabRow(page)).toEqual(TOP);
  await page.getByTestId('nav-group-ops').click();
  await expect(page).toHaveURL(/#\/books$/);
  await expect(page.getByTestId('nav-sub').getByRole('link')).toHaveText(['会計', '印刷']);
  await page.getByTestId('nav-print').click();
  await expect(page).toHaveURL(/#\/print$/);
  await expect(page.getByTestId('nav-print')).toHaveAttribute('aria-current', 'page');
});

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

test('the rental screen: its group’s modules sit under the tabs, and 連絡 goes where the app left it', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await start(page);
  // The app opened the board last in 連絡.
  await page.goto('/#/board');
  await expect(page.getByTestId('nav-board')).toHaveAttribute('aria-current', 'page');

  const rental = await rentalScreen(page);
  await rental.setViewportSize({ width: 1280, height: 800 });
  expect(await tabRow(rental)).toEqual(TOP);
  const nav = rental.getByRole('navigation', { name: '機能' });
  // The row of tabs, then this screen's group: 会計, 物品貸出 and 印刷 (パスワード帳 waits for the server's word).
  await expect(nav.getByRole('link')).toHaveText([/^ホーム$/, /^タスク$/, /^メール$/, /^連絡/, /^運営/, /^会計$/, /^物品貸出$/, /^印刷$/, /^Bot$/, /^設定$/]);
  await expect(rental.getByRole('list', { name: '運営' }).getByRole('link')).toHaveText(['会計', '物品貸出', '印刷']);
  await expect(rental.locator('#nav-menu-ops a[aria-current="page"]')).toHaveText('物品貸出');
  await expect(rental.locator('#nav-menu-contact')).toBeHidden();
  const tabs = (await nav.boundingBox())!;
  const row = (await rental.locator('#nav-menu-ops').boundingBox())!;
  expect(Math.round(row.y)).toBe(Math.round(tabs.y + tabs.height));
  expect(Math.round(row.width)).toBe(1280);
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
  expect(await rental.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(1280);

  // A phone: the same row, as wide as the screen, 14px, nothing sideways.
  await rental.setViewportSize({ width: 320, height: 760 });
  const phone = await rental.locator('#nav-menu-ops > li:not([hidden]) > a').evaluateAll((els) => els.map((el) => [el.getBoundingClientRect().height, el.getBoundingClientRect().right, parseFloat(getComputedStyle(el).fontSize)]));
  // 会計, 物品貸出 and 印刷 (パスワード帳 waits for the server's word).
  expect(phone).toHaveLength(3);
  for (const [height, right, font] of phone) {
    expect(height).toBeGreaterThanOrEqual(48);
    expect(right).toBeLessThanOrEqual(320);
    expect(font).toBe(14);
  }
  expect(await rental.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  await rental.close();
});
