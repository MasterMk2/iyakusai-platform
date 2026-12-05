import type { Page } from '@playwright/test';
import { expect, loginAs, openTab, resetSample, test } from './fixtures.js';

// 記帳 with its receipts (2026-12-05, after freee's 取引の登録): the photo is chosen in 帳簿's form and sent once the
// journal is saved; a file that could not be sent leaves one journal, says so, and is added from the opened journal.
// The demo's synthetic books (版 '1', port 5179); every name is synthetic. The books stay between runs: each run's
// entries carry a memo of their own.

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
const RUN = Date.now().toString(36);

test.beforeEach(async ({ page }) => {
  await resetSample(page);
});

async function openEntry(page: Page) {
  await loginAs(page, 'u-editor-c');
  await openTab(page, 'books');
  await page.getByTestId('books-section-ledger').click();
  await page.getByTestId('ledger-new').click();
  await expect(page.getByTestId('entry-form')).toBeVisible();
}

async function fill(page: Page, memo: string) {
  await page.getByTestId('entry-amount').fill('1980');
  await page.getByTestId('entry-money').selectOption({ label: '普通預金' });
  await page.getByTestId('entry-account').selectOption({ label: '消耗品費' });
  await page.getByTestId('entry-memo').fill(memo);
}

/** The rows of the list with this memo. */
const rows = (page: Page, memo: string) => page.locator('[data-testid="books-ledger"] li', { hasText: memo });

test('a receipt chosen in the form is on the saved journal and its row', async ({ page }) => {
  await openEntry(page);
  const memo = `合成のマーカー ${RUN}-a`;
  await fill(page, memo);
  await page.getByTestId('entry-files').setInputFiles({ name: `IMG_${RUN}_a.png`, mimeType: 'image/png', buffer: PNG });
  await page.getByTestId('entry-submit').click();
  await expect(page.getByTestId('entry-form')).toHaveCount(0);
  await expect(page.getByRole('status').filter({ hasText: '領収書 1 枚を付けました' })).toBeVisible();
  const receipts = page.getByRole('region', { name: '領収書' });
  await expect(receipts.getByRole('link', { name: `IMG_${RUN}_a.png`, exact: true })).toBeVisible();
  await expect(rows(page, memo)).toHaveCount(1);
  await expect(rows(page, memo)).toContainText('領収書 1');
});

test('a receipt that could not be sent: one journal, the reason, and it is added from the opened journal', async ({ page }) => {
  await openEntry(page);
  const memo = `合成の養生テープ ${RUN}-b`;
  await fill(page, memo);
  await page.getByTestId('entry-files').setInputFiles({ name: `IMG_${RUN}_b.png`, mimeType: 'image/png', buffer: PNG });
  await page.route('**/api/books/journals/*/receipts', (route) => route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"synthetic"}' }));
  await page.getByTestId('entry-submit').click();
  await expect(page.getByTestId('ledger-receipt-error')).toContainText('付け直してください');
  await expect(page.getByTestId('entry-form')).toHaveCount(0);
  await expect(rows(page, memo)).toHaveCount(1);
  await page.unroute('**/api/books/journals/*/receipts');
  const receipts = page.getByRole('region', { name: '領収書' });
  await receipts.locator('input[type="file"]').setInputFiles({ name: `IMG_${RUN}_b.png`, mimeType: 'image/png', buffer: PNG });
  await expect(receipts.getByRole('link', { name: `IMG_${RUN}_b.png`, exact: true })).toBeVisible();
});

test('editing a journal shows no picker, and 続けて記帳する starts without the last files', async ({ page }) => {
  await openEntry(page);
  const memo = `合成のクリップ ${RUN}-c`;
  await fill(page, memo);
  await page.getByTestId('entry-files').setInputFiles({ name: `IMG_${RUN}_c.png`, mimeType: 'image/png', buffer: PNG });
  await page.getByTestId('entry-submit').click();
  await page.getByRole('button', { name: '続けて記帳する' }).click();
  await expect(page.getByTestId('entry-form')).toBeVisible();
  await expect(page.getByTestId('entry-form')).not.toContainText(`IMG_${RUN}_c.png`);
  await page.getByRole('button', { name: 'やめる' }).click();
  await rows(page, memo).first().getByRole('button').first().click();
  await page.getByRole('button', { name: '直す', exact: true }).click();
  await expect(page.getByTestId('entry-form')).toBeVisible();
  await expect(page.getByTestId('entry-files')).toHaveCount(0);
});

test.describe('on a phone (375px, touch)', () => {
  test.use({ viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true });

  test('the form with a file chosen fits the width', async ({ page }) => {
    await openEntry(page);
    await page.getByTestId('entry-files').setInputFiles({ name: `IMG_${RUN}_d.png`, mimeType: 'image/png', buffer: PNG });
    await expect(page.getByTestId('entry-form')).toContainText(`IMG_${RUN}_d.png`);
    const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(over).toBeLessThanOrEqual(0);
  });
});
