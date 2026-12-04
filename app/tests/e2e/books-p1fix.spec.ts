import type { BooksFeaturesResponse } from '../../src/shared/books-features.js';
import { expect, loginAs, openTab, test } from './fixtures.js';

// Small fixes of the books tab (P1, 2026-12-04): a part switched on in 会計の設定 shows its section at once (BooksMe is
// read again after the write), and after the switch to the single-entry book (the demo on port 5183) the settings no
// longer offer the old book's 期首残高 but point to 残高と予算 › 期首と締め. The demo's synthetic books only.

const SWITCH = 'ledger-switch';

async function setSwitch(playwright: { request: { newContext: (o: { baseURL: string }) => Promise<import('@playwright/test').APIRequestContext> } }, baseURL: string, enabled: boolean): Promise<void> {
  const ctx = await playwright.request.newContext({ baseURL });
  expect((await ctx.post('/api/session', { data: { userId: 'u-editor-c' } })).ok()).toBe(true);
  const now = (await (await ctx.get('/api/books/features')).json()) as BooksFeaturesResponse;
  if (now.features.find((f) => f.key === SWITCH)?.enabled !== enabled) {
    expect((await ctx.put('/api/books/features', { data: { expectedVersion: now.version, key: SWITCH, enabled } })).ok()).toBe(true);
  }
  await ctx.dispose();
}

test.describe('before the switch (port 5179)', () => {
  test.afterAll(async ({ playwright }) => {
    await setSwitch(playwright, 'http://127.0.0.1:5179', false);
  });

  test('a part switched on in the settings shows its section at once, and hides it when switched off', async ({ page, playwright }) => {
    await setSwitch(playwright, 'http://127.0.0.1:5179', false);
    await loginAs(page, 'u-editor-c');
    await openTab(page, 'books');
    await page.getByTestId('books-section-settings').click();
    await expect(page.getByTestId('books-section-conversion')).toHaveCount(0);
    await page.getByTestId(`books-feature-${SWITCH}`).click();
    await expect(page.getByTestId('books-section-conversion')).toBeVisible();
    await page.getByTestId(`books-feature-${SWITCH}`).click();
    await expect(page.getByTestId('books-section-conversion')).toHaveCount(0);
  });
});

test.describe('after the switch (port 5183)', () => {
  test.use({ baseURL: 'http://127.0.0.1:5183' });

  test('the settings point to 期首と締め instead of the old book’s 期首残高', async ({ page }) => {
    await loginAs(page, 'u-editor-c');
    await openTab(page, 'books');
    await page.getByTestId('books-section-settings').click();
    await expect(page.getByTestId('openings-ledger-note')).toContainText('期首と締め');
    await expect(page.getByTestId('openings-edit')).toHaveCount(0);
  });
});
