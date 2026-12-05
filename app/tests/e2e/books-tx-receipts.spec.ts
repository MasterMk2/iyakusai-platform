import type { Page } from '@playwright/test';
import { expect, loginAs, openTab, test } from './fixtures.js';

// 記帳 with its receipts after the switch (版 '2', port 5183, 2026-12-05): the photo chosen in the form is sent once the
// transaction is saved and shown on it and its row; one that could not be sent leaves one transaction, says so, and
// is added from the opened transaction. The demo's synthetic book; each run's entries carry a memo of their own.

test.use({ baseURL: 'http://127.0.0.1:5183' });

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
const RUN = Date.now().toString(36);

async function openEntry(page: Page) {
  await loginAs(page, 'u-editor-c');
  await openTab(page, 'books');
  await page.getByTestId('books-section-ledger').click();
  await page.getByTestId('ledger-tx-new').click();
  await expect(page.getByTestId('tx-form')).toBeVisible();
}

async function fill(page: Page, memo: string) {
  const form = page.getByTestId('tx-form');
  await form.getByTestId('tx-amount').fill('880');
  await form.getByTestId('tx-account').selectOption({ label: '現金' });
  await form.getByTestId('tx-category').selectOption({ label: '消耗品費' });
  await form.getByTestId('tx-memo').fill(memo);
}

const rows = (page: Page, memo: string) => page.getByTestId('ledger-tx-row').filter({ hasText: memo });

test('a receipt chosen in the form is on the saved transaction and its row', async ({ page }) => {
  await openEntry(page);
  const memo = `合成の付箋 ${RUN}-a`;
  await fill(page, memo);
  await page.getByTestId('tx-files').setInputFiles({ name: `IMG_${RUN}_a.png`, mimeType: 'image/png', buffer: PNG });
  await page.getByTestId('tx-submit').click();
  await expect(page.getByTestId('tx-form')).toHaveCount(0);
  await expect(page.getByRole('status').filter({ hasText: '領収書 1 枚を付けました' })).toBeVisible();
  await expect(page.getByRole('region', { name: '領収書' }).getByRole('link', { name: `IMG_${RUN}_a.png`, exact: true })).toBeVisible();
  await expect(rows(page, memo)).toHaveCount(1);
  await expect(rows(page, memo)).toContainText('領収書 1');
});

test('a receipt that could not be sent: one transaction, the reason, and it is added from the opened transaction', async ({ page }) => {
  await openEntry(page);
  const memo = `合成の輪ゴム ${RUN}-b`;
  await fill(page, memo);
  await page.getByTestId('tx-files').setInputFiles({ name: `IMG_${RUN}_b.png`, mimeType: 'image/png', buffer: PNG });
  await page.route('**/api/books/ledger/tx/*/receipts', (route) => route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"synthetic"}' }));
  await page.getByTestId('tx-submit').click();
  await expect(page.getByTestId('ledger-tx-receipt-error')).toContainText('付け直してください');
  await expect(page.getByTestId('tx-form')).toHaveCount(0);
  await expect(rows(page, memo)).toHaveCount(1);
  await page.unroute('**/api/books/ledger/tx/*/receipts');
  const receipts = page.getByRole('region', { name: '領収書' });
  await receipts.locator('input[type="file"]').setInputFiles({ name: `IMG_${RUN}_b.png`, mimeType: 'image/png', buffer: PNG });
  await expect(receipts.getByRole('link', { name: `IMG_${RUN}_b.png`, exact: true })).toBeVisible();
  await expect(rows(page, memo)).toContainText('領収書 1');
});

test.describe('on a phone (375px, touch)', () => {
  test.use({ viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true });

  test('the form with a file chosen fits the width', async ({ page }) => {
    await openEntry(page);
    await page.getByTestId('tx-files').setInputFiles({ name: `IMG_${RUN}_c.png`, mimeType: 'image/png', buffer: PNG });
    await expect(page.getByTestId('tx-form')).toContainText(`IMG_${RUN}_c.png`);
    const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(over).toBeLessThanOrEqual(0);
  });
});
