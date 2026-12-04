import type { Page } from '@playwright/test';
import { expect, loginAs, openTab, resetSample, test } from './fixtures.js';

// 残高と予算 after the switch to the single-entry book (版 '2', P1-5): the demo on port 5183 (SMM_DEMO_BOOKS_VERSION=2,
// synthetic rows of ledger/demo.ts). The balances, the budget, the cash book (and its paper sheet), 未収・未払, the
// balance sheet and 期首 are shown; a 期首 is changed with a reason and put back. On a phone's width nothing scrolls
// sideways and every control is 44px high. The demo's book stays between runs and is shared with the other specs of
// this port: no amount is assumed (each is read from the API), the 期首 changed here is put back, and the books are
// never left closed (closing is tried over HTTP only: books-p1rep-reports.test.ts).

test.use({ baseURL: 'http://127.0.0.1:5183' });

async function openReports(page: Page, persona = 'u-editor-c') {
  await loginAs(page, persona);
  await openTab(page, 'books');
  await page.getByTestId('books-section-reports').click();
  await expect(page.getByTestId('ledger-reports')).toBeVisible();
}

async function noSideScroll(page: Page, where: string) {
  const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(over, `${where}: the page scrolls sideways`).toBeLessThanOrEqual(0);
}

/** The visible controls of the section lower than 44px (none expected). */
async function smallControls(page: Page): Promise<string[]> {
  return page.getByTestId('ledger-reports').evaluate((root) =>
    [...root.querySelectorAll('button, select, input:not([type="checkbox"]):not([type="radio"]), summary')]
      .filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && r.height < 44;
      })
      .map((el) => el.outerHTML.slice(0, 100)),
  );
}

const money = (n: number) => (n < 0 ? `−${(-n).toLocaleString('ja-JP')}円` : `${n.toLocaleString('ja-JP')}円`);

test.beforeEach(async ({ page }) => {
  await resetSample(page);
});

test('版 2 の残高と予算: balances, budget, the cash book with its paper sheet, 未収・未払, the balance sheet', async ({ page }) => {
  await openReports(page);
  const year = await page.getByTestId('books-year').inputValue();
  const report = await (await page.request.get(`/api/books/ledger/report?fiscalYear=${year}`)).json();

  // 残高と予算: each account's balance at the end of the day shown, as the server counted it.
  const balances = page.getByTestId('ledger-rep-balances');
  for (const b of report.balances as { title: string; balanceYen: number }[]) await expect(balances.locator('tr', { hasText: b.title }).first()).toContainText(money(b.balanceYen));
  await expect(page.getByTestId('ledger-rep-asof')).toHaveValue(report.asOf);
  await expect(page.getByTestId('ledger-rep-surplus')).toContainText(money(report.surplus.surplusYen));
  await expect(page.getByTestId('ledger-rep-budget-expense')).toContainText('消耗品費');
  await expect(page.getByTestId('ledger-rep-year-money')).toContainText('年度の初め');
  // No 借方・貸方 anywhere in the section.
  await expect(page.getByTestId('ledger-reports')).not.toContainText(/借方|貸方/);

  // 出納帳: the bank account's book, its last balance the balance of the same day above.
  await page.getByTestId('ledger-rep-view-cashbook').click();
  const bank = report.balances.find((b: { title: string }) => b.title === '普通預金');
  await page.getByTestId('ledger-rep-cashbook-account').selectOption(bank.accountId);
  await expect(page.getByTestId('ledger-rep-cashbook-row').first()).toBeVisible();
  await expect(page.getByTestId('ledger-rep-cashbook-closing')).toHaveText(money(bank.balanceYen));
  const rows = await page.getByTestId('ledger-rep-cashbook-row').count();
  expect(rows).toBeGreaterThan(0);
  // 印刷する prints the sheet alone: the app around it is not on the paper.
  await page.evaluate(() => {
    const w = window as Window & { __prints?: number };
    w.__prints = 0;
    w.print = () => {
      w.__prints = (w.__prints ?? 0) + 1;
    };
  });
  await page.getByTestId('ledger-rep-cashbook-print').click();
  expect(await page.evaluate(() => (window as Window & { __prints?: number }).__prints)).toBe(1);
  const sheet = page.getByTestId('ledger-rep-print');
  await expect(sheet).toBeHidden();
  await page.emulateMedia({ media: 'print' });
  await expect(sheet).toBeVisible();
  await expect(sheet.locator('h1')).toHaveText('出納帳 普通預金');
  await expect(sheet.locator('tbody tr')).toHaveCount(rows + 1); // 前の残高 and every row
  await expect(page.getByTestId('books')).toBeHidden();
  await expect(page.locator('.global-nav')).toBeHidden();
  await page.emulateMedia({ media: 'screen' });
  await expect(sheet).toBeHidden();
  await expect(page.getByTestId('books')).toBeVisible();

  // 未収・未払 on a day, with what the words mean and who keeps each item.
  await page.getByTestId('ledger-rep-view-open').click();
  const open = await (await page.request.get(`/api/books/ledger/open-items?fiscalYear=${year}`)).json();
  await expect(page.getByTestId('ledger-rep-open')).toContainText('この日の終わりにまだ入金されていなかったお金');
  for (const r of open.receivable as { counterparty: string }[]) await expect(page.getByTestId('ledger-rep-open-receivable')).toContainText(r.counterparty);
  for (const r of open.payable as { counterparty: string }[]) await expect(page.getByTestId('ledger-rep-open-payable')).toContainText(r.counterparty);
  expect(open.receivable.length + open.payable.length).toBeGreaterThan(0);

  // 貸借対照表 and the year's check.
  await page.getByTestId('ledger-rep-view-sheet').click();
  const bs = await (await page.request.get(`/api/books/ledger/balance-sheet?fiscalYear=${year}`)).json();
  await expect(page.getByTestId('ledger-rep-net')).toContainText(money(bs.netYen));
  await expect(page.getByTestId('ledger-rep-check-result')).toContainText('合っています');
});

test('版 2 の期首: changed with a reason (refused without one), recorded, and put back', async ({ page }) => {
  await openReports(page);
  await page.getByTestId('ledger-rep-view-openings').click();
  const cash = page.locator('[data-testid^="ledger-rep-opening-ac_"]').filter({ has: page.locator('strong', { hasText: /^現金$/ }) });
  await expect(cash).toHaveCount(1);
  await cash.getByTestId('ledger-rep-opening-edit').click();
  const amount = cash.getByTestId('ledger-rep-opening-yen');
  const before = Number(await amount.inputValue());
  await amount.fill(String(before + 1));
  // Without a reason: said next to the field, nothing sent.
  await cash.getByTestId('ledger-rep-opening-save').click();
  await expect(cash.getByRole('alert')).toContainText('直す理由を書いてください');
  await cash.getByTestId('ledger-rep-opening-reason').fill('e2e：金庫と照らして直した（合成）');
  await cash.getByTestId('ledger-rep-opening-save').click();
  await expect(page.getByRole('status').filter({ hasText: '現金 の期首を保存しました。' })).toBeVisible();
  await expect(cash.getByTestId('ledger-rep-opening-amount')).toHaveText(money(before + 1));
  await cash.locator('summary', { hasText: '変更の記録' }).click();
  await expect(cash).toContainText('e2e：金庫と照らして直した（合成）');
  // Put back for the next run and the other specs of this demo.
  await cash.getByTestId('ledger-rep-opening-edit').click();
  await cash.getByTestId('ledger-rep-opening-yen').fill(String(before));
  await cash.getByTestId('ledger-rep-opening-reason').fill('e2e：元に戻す（合成）');
  await cash.getByTestId('ledger-rep-opening-save').click();
  await expect(cash.getByTestId('ledger-rep-opening-amount')).toHaveText(money(before));
  // 締めの日 is shown (not changed here).
  await expect(page.getByTestId('ledger-rep-closed-through')).toBeVisible();
});

test('版 2 の残高と予算: 会計を見る reads without the buttons that change things', async ({ page }) => {
  await openReports(page, 'u-viewer-b');
  await expect(page.getByTestId('ledger-rep-balances')).toBeVisible();
  await expect(page.getByTestId('ledger-rep-budget-edit')).toHaveCount(0);
  await page.getByTestId('ledger-rep-view-openings').click();
  await expect(page.locator('[data-testid^="ledger-rep-opening-ac_"]').first()).toBeVisible();
  await expect(page.getByTestId('ledger-rep-opening-edit')).toHaveCount(0);
  await expect(page.getByTestId('ledger-rep-closed-edit')).toHaveCount(0);
});

test.describe('on a phone (375px, touch)', () => {
  test.use({ viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true });

  test('every view fits the width and every control is 44px high, with its forms and errors open', async ({ page }) => {
    await openReports(page);
    await expect(page.getByTestId('ledger-rep-balances')).toBeVisible();
    await noSideScroll(page, '残高と予算');
    await page.getByTestId('ledger-rep-categories').locator('summary').click();
    await noSideScroll(page, '科目ごとの内訳');
    await page.getByTestId('ledger-rep-budget-edit').click();
    await expect(page.getByTestId('ledger-rep-budget-form')).toBeVisible();
    await noSideScroll(page, '予算を直す');
    expect(await smallControls(page)).toEqual([]);
    await page.getByTestId('ledger-rep-budget-form').getByRole('button', { name: 'やめる' }).click();

    await page.getByTestId('ledger-rep-view-cashbook').click();
    await expect(page.getByTestId('ledger-rep-cashbook-row').first()).toBeVisible();
    await noSideScroll(page, '出納帳');
    expect(await smallControls(page)).toEqual([]);

    await page.getByTestId('ledger-rep-view-open').click();
    await expect(page.getByTestId('ledger-rep-open-date')).toBeVisible();
    await noSideScroll(page, '未収・未払');

    await page.getByTestId('ledger-rep-view-sheet').click();
    await expect(page.getByTestId('ledger-rep-check-result')).toBeVisible();
    await noSideScroll(page, '貸借対照表');

    await page.getByTestId('ledger-rep-view-openings').click();
    const first = page.locator('[data-testid^="ledger-rep-opening-ac_"]').first();
    await first.getByTestId('ledger-rep-opening-edit').click();
    await first.getByTestId('ledger-rep-opening-save').click(); // no reason: the error is shown under the field
    await expect(first.getByRole('alert')).toBeVisible();
    await noSideScroll(page, '期首（エラーを出した入力欄）');
    expect(await smallControls(page)).toEqual([]);
    await first.getByRole('button', { name: 'やめる' }).click();
    await page.getByTestId('ledger-rep-closed-edit').click();
    await expect(page.getByTestId('ledger-rep-closed-form')).toBeVisible();
    await page.getByTestId('ledger-rep-closed-save').click(); // no reason: refused on the screen, nothing sent
    await expect(page.getByTestId('ledger-rep-closed-form').getByRole('alert')).toBeVisible();
    await noSideScroll(page, '締めの日（エラー）');
    expect(await smallControls(page)).toEqual([]);
    await page.getByTestId('ledger-rep-closed-form').getByRole('button', { name: 'やめる' }).click();
  });
});
