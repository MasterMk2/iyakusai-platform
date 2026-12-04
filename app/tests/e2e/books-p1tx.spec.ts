import type { Page } from '@playwright/test';
import { expect, loginAs, openTab, resetSample, test } from './fixtures.js';

// 帳簿・記帳 after the switch (版 '2', the single-entry book, 担当 P1-4, 2026-12-04), on the demo of port 5183
// (SMM_DEMO_BOOKS_VERSION=2, playwright.config.ts): the year's transactions are listed, an entry made by hand appears in
// the list and can be withdrawn with a reason, and on a phone (375px, touch) the list, the form and the opened
// transaction fit the width with every tapped control at least 44px high. The demo's synthetic book only; the book
// stays between runs (the demo reset leaves it), so each run writes its own words and counts nothing exactly.

test.use({ baseURL: 'http://127.0.0.1:5183' });

const RUN = Date.now().toString(36);

async function openLedger(page: Page, persona = 'u-editor-c') {
  await loginAs(page, persona);
  await openTab(page, 'books');
  await page.getByTestId('books-section-ledger').click();
  await expect(page.getByTestId('ledger-tx')).toBeVisible();
}

/** Makes an expense from the form (支出 is chosen first), from 現金 to 消耗品費. */
async function makeExpense(page: Page, memo: string, amount: string) {
  await page.getByTestId('ledger-tx-new').click();
  const form = page.getByTestId('tx-form');
  await expect(form).toBeVisible();
  await expect(form.getByTestId('tx-kind-expense')).toBeChecked();
  await form.getByTestId('tx-amount').fill(amount);
  await form.getByTestId('tx-account').selectOption({ label: '現金' });
  await form.getByTestId('tx-category').selectOption({ label: '消耗品費' });
  await form.getByTestId('tx-memo').fill(memo);
  await form.getByTestId('tx-department').fill('企画課');
  await form.getByTestId('tx-submit').click();
  await expect(page.getByRole('status').filter({ hasText: '記帳しました' })).toBeVisible();
  await expect(page.getByTestId('tx-pane').getByRole('heading', { level: 2 })).toHaveText(memo);
}

test.beforeEach(async ({ page }) => {
  await resetSample(page);
});

test('the single-entry book: listed newest first, an entry made appears, and it is withdrawn with a reason', async ({ page }) => {
  await openLedger(page);
  // The new screen, not the journals' one (版 '2').
  await expect(page.getByTestId('books-ledger')).toHaveCount(0);
  const rows = page.getByTestId('ledger-tx-row');
  await expect(rows.filter({ hasText: 'ポスター印刷' })).toHaveCount(1);
  // The demo's 移動 reads from → to, its 付け替え from → to, without 借方・貸方.
  await expect(rows.filter({ hasText: '小口現金の補充' })).toContainText('普通預金 → 現金');
  await expect(rows.filter({ hasText: '科目の付け替え（デモ）' })).toContainText('消耗品費 → 事務用品費');
  await expect(page.getByTestId('ledger-tx')).not.toContainText('借方');

  const memo = `合成の画用紙 ${RUN}`;
  await makeExpense(page, memo, '1,234');
  const made = rows.filter({ hasText: memo });
  await expect(made).toHaveCount(1);
  await expect(made).toContainText('−1,234円');
  await expect(made).toContainText('手入力');
  // Newest first: today's entry is above the demo's rows of earlier days.
  await expect(rows.first()).toContainText(memo);

  // Withdrawn: a reason is asked; it leaves the list and comes back with 取り消し when the withdrawn ones are shown.
  const pane = page.getByTestId('tx-pane');
  await pane.getByTestId('tx-void').click();
  await pane.getByTestId('tx-confirm').click();
  await expect(pane.getByRole('alert')).toContainText('理由');
  await pane.getByTestId('tx-reason-input').fill('試験で取り消す');
  await pane.getByTestId('tx-confirm').click();
  await expect(page.getByRole('status').filter({ hasText: '取り消しました' })).toBeVisible();
  await expect(rows.filter({ hasText: memo })).toHaveCount(0);
  await expect(pane.locator('.status.warning')).toContainText('理由: 試験で取り消す');
  if ((await page.getByTestId('ledger-tx-voided').count()) === 0) await page.getByTestId('ledger-tx-more').click();
  await page.getByTestId('ledger-tx-voided').check();
  await expect(rows.filter({ hasText: memo })).toContainText('取り消し');

  // The revisions keep who did what and why.
  await pane.getByTestId('tx-revisions').locator('summary').click();
  await expect(pane.getByTestId('tx-revisions')).toContainText('取り消しました（理由: 試験で取り消す）');
  await expect(pane.getByTestId('tx-revisions')).toContainText('記帳しました');
});

test('a reader sees the list and an opened transaction, without the buttons that write', async ({ page }) => {
  await openLedger(page, 'u-viewer-b');
  await expect(page.getByTestId('ledger-tx-new')).toHaveCount(0);
  await page.getByTestId('ledger-tx-row').filter({ hasText: 'ポスター印刷' }).click();
  await expect(page.getByTestId('tx-pane')).toContainText('広告宣伝費');
  await expect(page.getByTestId('tx-edit')).toHaveCount(0);
  await expect(page.getByTestId('tx-void')).toHaveCount(0);
});

test.describe('on a phone (375px, touch)', () => {
  test.use({ viewport: { width: 375, height: 740 }, hasTouch: true, isMobile: true });

  /** Nothing wider than the screen, and every visible control of the section at least 44px high. */
  async function fits(page: Page, where: string) {
    const size = await page.evaluate(() => ({ content: document.documentElement.scrollWidth, viewport: innerWidth }));
    expect(size.content, `${where}: no sideways scroll`).toBeLessThanOrEqual(size.viewport);
    const small = await page.getByTestId('ledger-tx').evaluate((root) =>
      [...root.querySelectorAll<HTMLElement>('button, select, input:not([type="checkbox"]):not([type="radio"]), .books-form-choice, .ledger-tx-check, summary')]
        .filter((el) => el.offsetParent !== null && !el.classList.contains('sr-only'))
        .map((el) => ({ what: el.dataset.testid ?? el.textContent?.trim().slice(0, 20) ?? el.tagName, h: el.getBoundingClientRect().height }))
        .filter((r) => r.h < 44),
    );
    expect(small, `${where}: controls under 44px`).toEqual([]);
  }

  test('the list, the form and the opened transaction fit, and an entry is made and withdrawn by tapping', async ({ page }) => {
    await openLedger(page);
    expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches), 'a touch screen').toBe(true);
    await expect(page.getByTestId('ledger-tx-row').first()).toBeVisible();
    await fits(page, 'the list');
    await page.getByTestId('ledger-tx-more').tap();
    await expect(page.getByTestId('ledger-tx-category')).toBeVisible();
    await fits(page, 'the other conditions');

    await page.getByTestId('ledger-tx-new').tap();
    const form = page.getByTestId('tx-form');
    await expect(form).toBeVisible();
    // One column: the form alone, with the way back.
    await expect(page.getByTestId('ledger-tx-row').first()).toBeHidden();
    await form.getByTestId('tx-accrual-toggle').tap();
    await expect(form.getByTestId('tx-accrual')).toBeVisible();
    await fits(page, 'the form');
    await form.getByTestId('tx-accrual-toggle').tap();

    const memo = `合成の模造紙 ${RUN}`;
    await form.getByTestId('tx-amount').fill('880');
    await form.getByTestId('tx-account').selectOption({ label: '現金' });
    await form.getByTestId('tx-category').selectOption({ label: '消耗品費' });
    await form.getByTestId('tx-memo').fill(memo);
    await form.getByTestId('tx-submit').tap();
    const pane = page.getByTestId('tx-pane');
    await expect(pane.getByRole('heading', { level: 2 })).toHaveText(memo);
    await fits(page, 'the opened transaction');

    await pane.getByTestId('tx-void').tap();
    await pane.getByTestId('tx-reason-input').fill('試験で取り消す');
    await fits(page, 'the reason asked');
    await pane.getByTestId('tx-confirm').tap();
    await expect(page.getByRole('status').filter({ hasText: '取り消しました' })).toBeVisible();
    await page.getByRole('button', { name: '← 一覧に戻る' }).tap();
    await expect(page.getByTestId('ledger-tx-row').filter({ hasText: memo })).toHaveCount(0);
    await expect(page.getByTestId('ledger-tx-row').first()).toBeVisible();
  });
});
