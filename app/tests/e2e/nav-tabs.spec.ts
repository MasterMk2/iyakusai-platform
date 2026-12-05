import { readFileSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { expect, loginAs, resetSample, tabRow, test } from './fixtures.js';

// Where the modules sit (src/client/navLayout.ts, 2026-12-05): one tab for every module, on one line at every width.
// Narrower screens close the gaps, then drop the icons, then (900px and narrower) put the label under its icon and
// let the row scroll sideways. Every tab is a plain link; nothing opens or closes. The password book's and the
// site's answers are stand-ins, so the row holds all thirteen.

async function start(page: Page, o: { rentalStopped?: boolean } = {}) {
  await resetSample(page);
  await page.route('**/api/vault/meta', (route) => route.fulfill({ json: { enabled: true, canOpen: true, canAdminister: false, revealMinutes: 10, freshUntil: null } }));
  await page.route('**/api/site-editor/meta', (route) => route.fulfill({ json: { enabled: true, canEdit: true, canAdminister: false } }));
  if (o.rentalStopped) await page.route('**/api/rental/me', (route) => route.fulfill({ json: { enabled: false, permissions: [] } }));
  await loginAs(page, 'u-editor-a');
}

const ALL = ['ホーム', 'タスク', 'メール', '公式LINE', '連絡先', '掲示板', 'Webサイト', '会計', '物品貸出', 'パスワード帳', '印刷', 'Bot', '設定'];

/** The row's own scroll (none when every tab fits), and each tab's box and icon. */
async function rowOf(page: Page) {
  return page.locator('.global-nav > ul').evaluate((ul) => ({
    overflow: ul.scrollWidth - ul.clientWidth,
    navHeight: Math.round(ul.parentElement!.getBoundingClientRect().height),
    tabs: [...ul.querySelectorAll<HTMLElement>(':scope > li:not([hidden]) > a')].map((a) => {
      const box = a.getBoundingClientRect();
      const icon = a.querySelector('svg')!;
      return { top: Math.round(box.top), height: box.height, width: box.width, icon: getComputedStyle(icon).display !== 'none', font: getComputedStyle(a).fontSize };
    }),
  }));
}

for (const [width, icons] of [[1440, true], [1280, true], [1024, false], [920, false]] as const) {
  test(`on a screen ${width}px wide every module is a tab on one line, ${icons ? 'with' : 'without'} its icon, one press away`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await start(page);
    await page.goto('/#/all');
    await expect.poll(() => tabRow(page)).toEqual(ALL);
    const nav = page.getByRole('navigation', { name: '機能', exact: true });
    await expect(nav.getByRole('link')).toHaveCount(13);
    // Nothing opens or closes, and there is no second row.
    await expect(nav.getByRole('button')).toHaveCount(0);
    await expect(page.locator('.global-subnav, [data-testid="nav-sub"], .nav-group')).toHaveCount(0);
    const row = await rowOf(page);
    expect(row.overflow, 'nothing past the edge').toBeLessThanOrEqual(0);
    // One line: every tab at the same height, and the row as tall as --tabs-h (53px) says.
    expect(new Set(row.tabs.map((t) => t.top)).size).toBe(1);
    expect(row.navHeight).toBe(53);
    for (const tab of row.tabs) {
      expect(tab.height).toBeGreaterThanOrEqual(44);
      expect(tab.icon).toBe(icons);
      expect(tab.font).toBe('16px');
    }
    // A module that was in a group is one press from anywhere.
    await page.getByTestId('nav-board').click();
    await expect(page).toHaveURL(/#\/board$/);
    await expect(page.getByTestId('nav-board')).toHaveAttribute('aria-current', 'page');
    await page.getByTestId('nav-vault').click();
    await expect(page).toHaveURL(/#\/vault$/);
    await expect(page.getByTestId('nav-vault')).toHaveAttribute('aria-current', 'page');
    await expect(page.getByTestId('nav-board')).not.toHaveAttribute('aria-current', 'page');
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  });
}

test('the tabs stay at the top while the page scrolls, and what sticks under them starts where they end', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 420 });
  await start(page);
  await page.goto('/#/all');
  expect(await page.locator('.global-nav').evaluate((el) => getComputedStyle(el).position)).toBe('sticky');
  const tabsH = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--tabs-h').trim());
  expect(tabsH).toBe('53px');
  expect(Math.round((await page.locator('.global-nav').boundingBox())!.height)).toBe(53);
  // A screen's least height leaves out the header (60px with its line) and the tabs, and nothing else.
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/#/board');
  await expect(page.getByTestId('nav-board')).toHaveAttribute('aria-current', 'page');
  expect(await page.locator('.layout').evaluate((el) => parseFloat(getComputedStyle(el).minHeight))).toBe(800 - 60 - 53);
});

test('by keyboard: the tabs in their order, each opened with Enter, the focus drawn inside the row', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await start(page);
  await page.goto('/#/home');
  await page.getByTestId('nav-inbox').focus();
  for (const key of ['line', 'contacts', 'board', 'site', 'books', 'rental', 'vault', 'print', 'bot', 'settings']) {
    await page.keyboard.press('Tab');
    await expect(page.getByTestId(`nav-${key}`)).toBeFocused();
  }
  // The ring sits inside the tab: the row clips what is drawn outside it.
  expect(await page.getByTestId('nav-settings').evaluate((a) => getComputedStyle(a).outlineOffset)).toBe('-3px');
  // Back past Bot, 印刷, パスワード帳 and 物品貸出 to 会計.
  for (let i = 0; i < 5; i++) await page.keyboard.press('Shift+Tab');
  await expect(page.getByTestId('nav-books')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/#\/books$/);
  await expect(page.getByTestId('nav-books')).toBeFocused();
});

for (const width of [375, 320]) {
  test(`on a phone ${width}px wide the row scrolls sideways at 14px, and the module shown is brought into view`, async ({ page }) => {
    await page.setViewportSize({ width, height: 760 });
    await start(page);
    await page.goto('/#/all');
    await expect.poll(() => tabRow(page)).toEqual(ALL);
    const row = await rowOf(page);
    expect(row.overflow, 'the row goes on past the edge').toBeGreaterThan(0);
    expect(row.navHeight).toBe(61);
    expect(await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--tabs-h').trim())).toBe('61px');
    for (const tab of row.tabs) {
      expect(tab.height).toBeGreaterThanOrEqual(44);
      expect(tab.width).toBeGreaterThanOrEqual(44);
      expect(tab.icon).toBe(true);
      expect(tab.font).toBe('14px');
    }
    // A label breaks only at its set break (パス|ワード帳), never inside a word.
    const lines = await page.locator('.global-nav > ul > li > a > span').evaluateAll((els) =>
      els.map((el) => [el.textContent, Math.round(el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight))] as const),
    );
    for (const [label, count] of lines) expect(count, `${label}`).toBeLessThanOrEqual(label === 'パスワード帳' || label === '公式LINE' || label === 'Webサイト' || label === '物品貸出' ? 2 : 1);
    // The page itself never scrolls sideways: only the row does.
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);

    // A module past the edge: the tap scrolls it in, and once shown it stays in view, with its neighbour peeking.
    await page.getByTestId('nav-print').click();
    await expect(page).toHaveURL(/#\/print$/);
    await page.reload();
    await expect(page.getByTestId('nav-print')).toHaveAttribute('aria-current', 'page');
    await expect.poll(async () => {
      const box = (await page.getByTestId('nav-print').boundingBox())!;
      return box.x >= 0 && box.x + box.width <= width - 20;
    }).toBe(true);
    expect(await page.evaluate(() => window.scrollX)).toBe(0);
    await page.getByTestId('nav-home').click();
    await expect(page).toHaveURL(/#\/home$/);
  });
}

test('rental stopped and no password book: their tabs go and the rest keep their order', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await resetSample(page);
  await page.route('**/api/vault/meta', (route) => route.fulfill({ json: { enabled: true, canOpen: false, canAdminister: false, revealMinutes: 10, freshUntil: null } }));
  await page.route('**/api/rental/me', (route) => route.fulfill({ json: { enabled: false, permissions: [] } }));
  await loginAs(page, 'u-editor-a');
  await page.goto('/#/home');
  await expect.poll(() => tabRow(page)).toEqual(['ホーム', 'タスク', 'メール', '公式LINE', '連絡先', '掲示板', '会計', '印刷', 'Bot', '設定']);
  await expect(page.getByTestId('nav-rental')).toHaveCount(0);
  await expect(page.getByTestId('nav-vault')).toHaveCount(0);
});

// The rental screens are plain HTML with their own CSS and nav.js. This test server does not serve them, so the
// files are answered as they are at an address of the same origin, without the rental screen's own script.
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

test('the rental screen: the same row of tabs, its own marked, and on a phone its tab brought into view', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await start(page);
  await page.goto('/#/home');
  const rental = await rentalScreen(page);
  await rental.setViewportSize({ width: 1280, height: 800 });
  // パスワード帳 and Webサイト wait for the server's word (app.js, not loaded here).
  const shown = ALL.filter((label) => label !== 'パスワード帳' && label !== 'Webサイト');
  expect(await tabRow(rental)).toEqual(shown);
  const nav = rental.getByRole('navigation', { name: '機能' });
  await expect(nav.getByRole('link')).toHaveText(shown);
  await expect(rental.locator('.global-nav a[aria-current="page"]')).toHaveText('物品貸出');
  let row = await rowOf(rental);
  expect(row.overflow).toBeLessThanOrEqual(0);
  expect(new Set(row.tabs.map((t) => t.top)).size).toBe(1);
  // With the two the server may add, still one line.
  await rental.evaluate(() => document.querySelectorAll('[data-vault-tab], [data-site-tab]').forEach((li) => li.removeAttribute('hidden')));
  row = await rowOf(rental);
  expect(row.tabs).toHaveLength(13);
  expect(row.overflow).toBeLessThanOrEqual(0);
  expect(new Set(row.tabs.map((t) => t.top)).size).toBe(1);
  expect(await rental.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(1280);

  // A phone: the row scrolls sideways, and nav.js brings this screen's tab (9th of 13) into view.
  await rental.setViewportSize({ width: 375, height: 760 });
  await rental.reload();
  await rental.evaluate(() => document.querySelectorAll('[data-vault-tab], [data-site-tab]').forEach((li) => li.removeAttribute('hidden')));
  row = await rowOf(rental);
  expect(row.overflow).toBeGreaterThan(0);
  for (const tab of row.tabs) expect(tab.font).toBe('14px');
  await expect.poll(async () => {
    const box = (await rental.locator('.global-nav a[aria-current="page"]').boundingBox())!;
    return box.x >= 0 && box.x + box.width <= 375 - 20;
  }).toBe(true);
  expect(await rental.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  await rental.close();
});
