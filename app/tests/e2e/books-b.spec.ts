import type { APIRequestContext, Page } from '@playwright/test';
import { expect, loginAs, openTab, resetSample, test } from './fixtures.js';

// 現金出納帳・金庫 (担当 B) on the demo after the switch to the single-entry book (版 '2', port 5183): the part's switch
// turned on from 科目と設定, a movement out of the safe, one of 100,000 yen or more checked by the person who watched
// (u-viewer-b, 会計を見る) and another sent back, a count of the safe with the reason of a difference, the cash
// accounts' book, and a phone's width (375px, touch). The demo's book stays between runs and is shared with the other
// specs of this port: each run writes its own synthetic memos, amounts are read from the API, money only goes out
// in small amounts (the 100,000 yen movements come in), and the period is never closed.

test.use({ baseURL: 'http://127.0.0.1:5183' });

const RUN = Date.now().toString(36);
const SMALL = 1_000 + (Date.now() % 500);

async function as(playwright: { request: { newContext: (o: { baseURL: string }) => Promise<APIRequestContext> } }, baseURL: string, userId: string): Promise<APIRequestContext> {
  const ctx = await playwright.request.newContext({ baseURL });
  expect((await ctx.post('/api/session', { data: { userId } })).ok()).toBe(true);
  return ctx;
}

async function setSwitch(ctx: APIRequestContext, enabled: boolean) {
  const f = await (await ctx.get('/api/books/features')).json();
  if (f.features.find((x: { key: string; enabled: boolean }) => x.key === 'cash')?.enabled !== enabled) {
    expect((await ctx.put('/api/books/features', { data: { expectedVersion: f.version, key: 'cash', enabled } })).ok()).toBe(true);
  }
}

async function openCash(page: Page, persona = 'u-editor-c') {
  await loginAs(page, persona);
  await openTab(page, 'books');
  await page.getByTestId('books-section-cash').click();
  await expect(page.getByTestId('cash-view')).toBeVisible();
}

async function noSideScroll(page: Page, where: string) {
  const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(over, `${where}: the page scrolls sideways`).toBeLessThanOrEqual(0);
}

/** The visible controls of the section lower than 44px (none expected). A check box or a kind is pressed by its label. */
async function smallControls(page: Page): Promise<string[]> {
  return page.getByTestId('cash-view').evaluate((root) =>
    [...root.querySelectorAll('button, select, input:not([type="checkbox"]):not([type="radio"]), a, label.cash-kind, label.checkbox')]
      .filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && r.height < 44 && el.tagName !== 'A';
      })
      .map((el) => el.outerHTML.slice(0, 100)),
  );
}

const money = (n: number) => `${n.toLocaleString('ja-JP')}円`;

test.beforeEach(async ({ page }) => {
  await resetSample(page);
});

test('現金: switched on from 科目と設定, a movement out, one of 100,000 yen checked and one sent back by the person who watched', async ({ page, playwright, baseURL }) => {
  const editor = await as(playwright, baseURL!, 'u-editor-c');
  await setSwitch(editor, false);

  // Off: no section. 会計の確定 turns it on in 科目と設定 › 機能の切り替え.
  await loginAs(page, 'u-editor-c');
  await openTab(page, 'books');
  await expect(page.getByTestId('books-section-settings')).toBeVisible();
  await expect(page.getByTestId('books-section-cash')).toHaveCount(0);
  await page.getByTestId('books-section-settings').click();
  page.once('dialog', (d) => void d.accept());
  await page.getByTestId('books-feature-cash').click();
  await expect(page.getByTestId('books-features').getByRole('status').filter({ hasText: '現金出納帳・金庫' })).toContainText('使うにしました');
  // 会計 reads the switches once when it opens (BooksView's /api/books/me): the section shows from the next opening.
  await page.reload();
  await expect(page.getByTestId('books-section-cash')).toBeVisible();
  await page.getByTestId('books-section-cash').click();
  await expect(page.getByTestId('cash-view')).toBeVisible();

  const before = await (await editor.get('/api/books/ledger/cash')).json();
  const cash = before.cashAccounts[0];
  expect(cash.title).toBe('現金');
  await expect(page.getByTestId('cash-balances')).toContainText(money(cash.balanceYen));

  // A movement out of the safe, under the line: in the book at once.
  const form = page.getByTestId('cash-form');
  await page.getByTestId('cash-kind-expense').check();
  await page.getByTestId('cash-amount').fill(String(SMALL));
  await page.getByTestId('cash-category').selectOption({ label: '消耗品費' });
  await page.getByTestId('cash-counterparty').fill('合成ホームセンター');
  await page.getByTestId('cash-memo').fill(`合成の出金 ${RUN}`);
  await expect(page.getByTestId('cash-submit')).toHaveText('入れる');
  await page.getByTestId('cash-submit').click();
  await expect(page.getByTestId('cash-saved')).toContainText(`${money(SMALL)}を入れました`);
  const out = page.getByTestId('cash-entry-row').filter({ hasText: `合成の出金 ${RUN}` });
  await expect(out).toContainText('記録済み');
  await expect(out).toContainText(`−${money(SMALL)}`);
  await expect(page.getByTestId('cash-balances')).toContainText(money(cash.balanceYen - SMALL));
  await expect(page.getByTestId('cash-amount')).toHaveValue('');

  // 100,000 yen in: the person who watched must be named (not oneself), then it waits for that person's check.
  await page.getByTestId('cash-kind-income').check();
  await page.getByTestId('cash-amount').fill('100000');
  await expect(form).toContainText('立ち会った人がアプリで確認するまで「確認待ち」');
  await expect(page.getByTestId('cash-submit')).toHaveText('入れて確認を頼む');
  await page.getByTestId('cash-category').selectOption({ label: '協賛金' });
  await page.getByTestId('cash-memo').fill(`合成の協賛金 ${RUN}`);
  await page.getByTestId('cash-submit').click();
  await expect(form.getByRole('alert')).toContainText('立ち会った人を選んでください');
  await expect(page.getByTestId('cash-witness').locator('option', { hasText: '編集担当C' })).toHaveCount(0);
  await page.getByTestId('cash-witness').selectOption({ label: '閲覧担当B' });
  await page.getByTestId('cash-submit').click();
  await expect(page.getByTestId('cash-saved')).toContainText('閲覧担当Bさんの確認を待っています');
  const waiting = page.getByTestId('cash-pending-row').filter({ hasText: `合成の協賛金 ${RUN}` });
  await expect(waiting).toContainText('確認待ち');
  await expect(waiting.getByTestId('cash-confirm')).toHaveCount(0);
  // A second one, to be sent back.
  await page.getByTestId('cash-amount').fill('100000');
  await page.getByTestId('cash-memo').fill(`合成の差し戻し ${RUN}`);
  await page.getByTestId('cash-witness').selectOption({ label: '閲覧担当B' });
  await page.getByTestId('cash-submit').click();
  await expect(page.getByTestId('cash-pending-row').filter({ hasText: `合成の差し戻し ${RUN}` })).toBeVisible();
  await expect(page.getByTestId('books-section-cash')).toContainText(/\d/);

  // The person who watched: sees the section (会計を見る), checks one, sends the other back with a reason.
  await openCash(page, 'u-viewer-b');
  await expect(page.getByTestId('cash-form')).toHaveCount(0);
  await expect(page.getByTestId('cash-tab-settings')).toHaveCount(0);
  const mine = page.getByTestId('cash-pending-row').filter({ hasText: `合成の協賛金 ${RUN}` });
  await mine.getByTestId('cash-confirm').click();
  await expect(page.getByTestId('cash-pending-row').filter({ hasText: `合成の協賛金 ${RUN}` })).toHaveCount(0);
  await expect(page.getByTestId('cash-entry-row').filter({ hasText: `合成の協賛金 ${RUN}` })).toContainText('確認済み');
  const back = page.getByTestId('cash-pending-row').filter({ hasText: `合成の差し戻し ${RUN}` });
  await back.getByTestId('cash-return').click();
  await back.getByTestId('cash-return-submit').click();
  await expect(back.getByRole('alert')).toContainText('差し戻す理由');
  await back.getByTestId('cash-return-reason').fill('金額が違う（合成）');
  await back.getByTestId('cash-return-submit').click();
  const sent = page.getByTestId('cash-entry-row').filter({ hasText: `合成の差し戻し ${RUN}` });
  await expect(sent).toContainText('差し戻し');
  await expect(sent).toContainText('金額が違う（合成）');

  // In the book: the checked one counts, the sent back one does not.
  const after = await (await editor.get('/api/books/ledger/cash')).json();
  expect(after.cashAccounts[0].balanceYen).toBe(cash.balanceYen - SMALL + 100_000);
  await editor.dispose();
});

test('現金: a count of the safe against the book, the reason of a difference, the cash book', async ({ page, playwright, baseURL }) => {
  const editor = await as(playwright, baseURL!, 'u-editor-c');
  await setSwitch(editor, true);
  await openCash(page);
  const screen = await (await editor.get('/api/books/ledger/cash')).json();
  const cash = screen.cashAccounts[0];
  const book = (await (await editor.get(`/api/books/ledger/cash/balance?accountId=${cash.accountId}&date=${screen.today}`)).json()).bookYen as number;

  await page.getByTestId('cash-tab-count').click();
  await expect(page.getByTestId('cash-count-book')).toHaveText(money(book));
  // One yen short: the pieces add up, the difference shows, a reason is needed.
  const counted = book - 1;
  await page.getByTestId('cash-piece-10000').fill(String(Math.floor(counted / 10_000)));
  await page.getByTestId('cash-piece-1').fill(String(counted % 10_000));
  await expect(page.getByTestId('cash-count-sum')).toHaveText(money(counted));
  await expect(page.getByTestId('cash-count-diff')).toHaveText('現金が帳簿より 1円 少ない');
  await page.getByTestId('cash-count-submit').click();
  await expect(page.getByTestId('cash-count-form').getByRole('alert')).toContainText('差の理由');
  await page.getByTestId('cash-count-reason').fill(`原因を調べる ${RUN}`);
  await page.getByTestId('cash-count-witness').selectOption({ label: '閲覧担当B' });
  await page.getByTestId('cash-count-submit').click();
  await expect(page.getByTestId('cash-count-result')).toContainText(`帳簿 ${money(book)}`);
  const row = page.getByTestId('cash-count-row').filter({ hasText: `原因を調べる ${RUN}` });
  await expect(row).toContainText('差あり');
  await expect(row).toContainText('立ち会った人 閲覧担当B');
  await expect(page.getByTestId('cash-piece-10000')).toHaveValue('');

  // The cash book: the year's rows of the cash account, its last balance the balance shown at the top.
  await page.getByTestId('cash-tab-book').click();
  await expect(page.getByTestId('cash-book-row').first()).toBeVisible();
  await expect(page.getByTestId('cash-book-closing')).toHaveText(money(cash.balanceYen));
  await editor.dispose();
});

test.describe('on a phone (375px, touch)', () => {
  test.use({ viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true });

  test('every view fits the width and every control is 44px high, with its forms and errors open', async ({ page, playwright, baseURL }) => {
    const editor = await as(playwright, baseURL!, 'u-editor-c');
    await setSwitch(editor, true);
    await openCash(page);
    await expect(page.getByTestId('cash-form')).toBeVisible();
    await page.getByTestId('cash-submit').click(); // nothing put in: the error under the amount
    await expect(page.getByTestId('cash-form').getByRole('alert')).toBeVisible();
    await page.getByTestId('cash-kind-move').check();
    await expect(page.getByTestId('cash-to')).toBeVisible();
    await noSideScroll(page, '出し入れ（移動・エラー）');
    expect(await smallControls(page)).toEqual([]);
    const voidable = page.getByTestId('cash-entry-row').filter({ has: page.getByTestId('cash-void') }).first();
    if (await voidable.count()) {
      await voidable.getByTestId('cash-void').click();
      // The button gives way to the reason's form (one open at a time), so the row is found by the form now.
      const reasonForm = page.getByTestId('cash-void-form');
      await expect(reasonForm.getByTestId('cash-void-reason')).toBeVisible();
      await noSideScroll(page, '取り消しの理由');
      expect(await smallControls(page)).toEqual([]);
      await reasonForm.getByRole('button', { name: 'やめる' }).click();
      await expect(reasonForm).toHaveCount(0);
    }

    await page.getByTestId('cash-tab-count').click();
    await expect(page.getByTestId('cash-count-form')).toBeVisible();
    await page.getByTestId('cash-piece-1000').fill('1');
    await expect(page.getByTestId('cash-count-diff')).not.toHaveText('…');
    await noSideScroll(page, '実査');
    expect(await smallControls(page)).toEqual([]);

    await page.getByTestId('cash-tab-book').click();
    await expect(page.getByTestId('cash-book-row').first()).toBeVisible();
    await noSideScroll(page, '出納帳');
    expect(await smallControls(page)).toEqual([]);

    await page.getByTestId('cash-tab-settings').click();
    await expect(page.getByTestId('cash-settings')).toBeVisible();
    await noSideScroll(page, '設定');
    expect(await smallControls(page)).toEqual([]);
    await editor.dispose();
  });
});
