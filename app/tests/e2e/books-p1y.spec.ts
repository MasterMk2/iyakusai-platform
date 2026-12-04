import type { APIRequestContext, Download, Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { expect, loginAs, openTab, resetSample, test } from './fixtures.js';

// 弥生 after the switch to the single-entry book (版 '2', 担当 P1y-4, 2026-12-04), on the demo of port 5183
// (SMM_DEMO_BOOKS_VERSION=2, playwright.config.ts). The preview says how many 弥生 journals, which transaction goes in
// two (発生 and 決済) and why the export waits (a bridge account not found: 前受金 is not among the demo's accounts);
// the bridge is chosen on the screen, the year is written, the file is saved under its name (Shift_JIS, the marks of
// the halves inside) and saved again from the list; a transaction withdrawn after it went to 弥生 is listed to fix by
// hand and taken off with 弥生で直した. On a phone (375px, touch) nothing scrolls sideways and every control is 44px.
//
// The demo's book stays between runs (the demo reset leaves it) and is shared with the other specs of this port, and
// an export cannot be taken back: each run makes its own transactions through the API (synthetic, 摘要 starting with
// "p1y-e2e") and looks at those only. What stays in the demo's folder a run: three transactions (two withdrawn at the
// end; the money received before its 発生日 stays, written to 弥生), two export files and the halves written, the
// "fixed in 弥生" marks and the record of the bridge settings. The bridge for 前受金 is put back to the default (none)
// at the end, so the next run finds the same stop; a run that fails before its export withdraws what it made.

test.use({ baseURL: 'http://127.0.0.1:5183' });

const RUN = Date.now().toString(36);
const MARK = 'p1y-e2e';
const EDITOR = 'u-editor-c';

async function as(playwright: { request: { newContext: (o: { baseURL: string }) => Promise<APIRequestContext> } }, baseURL: string, userId: string): Promise<APIRequestContext> {
  const ctx = await playwright.request.newContext({ baseURL });
  expect((await ctx.post('/api/session', { data: { userId } })).ok()).toBe(true);
  return ctx;
}

interface Made {
  id: string;
  number: string;
  version: number;
}

interface Plan {
  count: number;
  entries: { txId: string; number: string; piece: string }[];
  missingBridges: { txId: string }[];
  toFix: unknown[];
  bridges: { version: number; bridges: { role: string; chosenId: string | null }[] };
}

/** The editor's API: the accounts by name, the year, and transactions made by hand (the demo's synthetic book). */
async function bookApi(api: APIRequestContext) {
  const accounts = (await (await api.get('/api/books/settings')).json()).accounts as { id: string; name: string }[];
  const id = (name: string) => {
    const found = accounts.find((a) => a.name === name);
    if (!found) throw new Error(`no account ${name} in the demo`);
    return found.id;
  };
  const year = ((await (await api.get('/api/books/me')).json()) as { fiscalYear: number }).fiscalYear;
  const make = async (tx: { kind: 'income' | 'expense'; date: string; accrualDate: string; amountYen: number; account: string; category: string; memo: string }): Promise<Made> => {
    const res = await api.post('/api/books/ledger/tx', {
      data: {
        // One token a transaction (a token sent again gives back the transaction made with it).
        clientToken: `e2e-p1y-${RUN}-${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`,
        tx: { kind: tx.kind, date: tx.date, accrualDate: tx.accrualDate, amountYen: tx.amountYen, accountId: id(tx.account), categoryId: id(tx.category), counterparty: '', memo: tx.memo, department: '' },
      },
    });
    expect(res.status(), await res.text()).toBe(201);
    const made = (await res.json()).tx as Made;
    return made;
  };
  const plan = async (): Promise<Plan> => (await api.get(`/api/books/ledger/yayoi/plan?fiscalYear=${year}`)).json();
  const voidTx = async (txId: string) => {
    const now = (await (await api.get(`/api/books/ledger/tx/${txId}`)).json()).tx as Made & { voided: boolean };
    if (now.voided) return;
    const res = await api.post(`/api/books/ledger/tx/${txId}/void`, { data: { expectedVersion: now.version, reason: '試験で取り消す' } });
    expect(res.ok(), await res.text()).toBe(true);
  };
  /** The bridge of a kind back to the default (none chosen). */
  const defaultBridge = async (role: string) => {
    const now = (await (await api.get('/api/books/ledger/yayoi/bridges')).json()) as Plan['bridges'];
    if (now.bridges.find((b) => b.role === role)?.chosenId === null) return;
    const res = await api.put('/api/books/ledger/yayoi/bridges', { data: { expectedVersion: now.version, accounts: { [role]: null } } });
    expect(res.ok(), await res.text()).toBe(true);
  };
  /** A run that failed before its export left a transaction waiting for a bridge: withdrawn, so this run can write. */
  const clearLeftovers = async () => {
    for (const m of (await plan()).missingBridges) {
      const tx = (await (await api.get(`/api/books/ledger/tx/${m.txId}`)).json()).tx as { memo: string };
      expect(tx.memo.startsWith(MARK), `a transaction of another spec waits for a bridge account: ${tx.memo}`).toBe(true);
      await voidTx(m.txId);
    }
  };
  return { year, make, plan, voidTx, defaultBridge, clearLeftovers };
}

async function openYayoi(page: Page) {
  await loginAs(page, EDITOR);
  await openTab(page, 'books');
  await page.getByTestId('books-section-yayoi').click();
  await expect(page.getByTestId('yayoi-ledger')).toBeVisible();
  await expect(page.getByTestId('yayoi-ledger-summary')).toBeVisible();
}

/** The preview's list opened (it starts closed when it is long). */
async function openEntries(page: Page) {
  const list = page.getByTestId('yayoi-ledger-entries');
  if (!(await list.evaluate((d) => (d as HTMLDetailsElement).open))) await list.locator('summary').click();
}

/** The file saved: its name, and its rows read as 弥生 reads them (Shift_JIS, CRLF). */
async function savedFile(download: Download): Promise<{ name: string; rows: string[] }> {
  const bytes = await readFile(await download.path());
  const text = new TextDecoder('shift_jis').decode(bytes);
  return { name: download.suggestedFilename(), rows: text.split('\r\n').filter((r) => r !== '') };
}

const FILE_NAME = /^弥生取込用_仕訳_\d{14}\.csv$/;

test.beforeEach(async ({ page }) => {
  await resetSample(page);
});

test('版 2 の弥生: preview, a bridge chosen, the export saved, and 弥生で手で直す', async ({ page, playwright, baseURL }) => {
  const api = await as(playwright, baseURL!, EDITOR);
  const book = await bookApi(api);
  await book.clearLeftovers();
  await book.defaultBridge('deferred');
  const y = book.year;
  // 発生 before 日付 (後払い): 2 journals through 未払金. 発生 after 日付 (先に入った収入): 前受金, not in the demo.
  const owed = await book.make({ kind: 'expense', date: `${y}-01-03`, accrualDate: `${y}-01-02`, amountYen: 1_230, account: '現金', category: '消耗品費', memo: `${MARK} 合成の模造紙 ${RUN}` });
  const early = await book.make({ kind: 'income', date: `${y}-01-02`, accrualDate: `${y}-01-03`, amountYen: 2_000, account: '現金', category: '学内寄付金', memo: `${MARK} 合成の前受 ${RUN}` });
  let exported = false;
  try {
    await openYayoi(page);
    // The single-entry book's screen, not the journals' one.
    await expect(page.getByTestId('books-yayoi')).toHaveCount(0);
    await expect(page.getByTestId('yayoi-ledger-import-soon')).toContainText('準備中');
    // The count on the switch is the server's (the journals to write and the list to fix).
    const before = await book.plan();
    const summary = (await (await api.get(`/api/books/summary?fiscalYear=${y}`)).json()).sectionCounts.yayoi as number;
    expect(summary).toBe(before.count + before.toFix.length);
    await expect(page.getByTestId('books-section-yayoi')).toContainText(String(summary));

    // The preview: the bill paid later goes in two, each on its own day, through 未払金 (借方 ／ 貸方 as 弥生 has them).
    await expect(page.getByTestId('yayoi-ledger-summary')).toContainText(`${before.count} 本`);
    await openEntries(page);
    const owedRow = page.locator(`[data-testid="yayoi-ledger-tx"][data-number="${owed.number}"]`);
    await expect(owedRow).toContainText('2 本（発生と決済）');
    await expect(owedRow.locator('[data-piece="accrual"]')).toContainText(`${y}-01-02`);
    await expect(owedRow.locator('[data-piece="accrual"]')).toContainText('消耗品費 ／ 未払金');
    await expect(owedRow.locator('[data-piece="payment"]')).toContainText(`${y}-01-03`);
    await expect(owedRow.locator('[data-piece="payment"]')).toContainText('未払金 ／ 現金');
    await expect(page.getByTestId('yayoi-ledger-split')).not.toContainText(' 0 件');

    // The money received before its 発生日 waits for a bridge account: said with its number, and the export waits.
    const missing = page.getByTestId('yayoi-ledger-missing');
    await expect(missing).toContainText(early.number);
    await expect(missing).toContainText('前受金');
    await expect(page.getByTestId('yayoi-ledger-export')).toBeDisabled();
    await expect(page.locator('#yl-blocked')).toContainText('つなぎの科目を選ぶ');
    const earlyRow = page.locator(`[data-testid="yayoi-ledger-tx"][data-number="${early.number}"]`);
    await expect(earlyRow).toContainText('（つなぎの科目が未設定）');

    // Chosen on the same screen (the settings opened by themselves); the preview is read again with it.
    const bridges = page.getByTestId('yayoi-ledger-bridges');
    await expect(bridges).toHaveAttribute('open', '');
    await expect(page.getByTestId('yayoi-ledger-bridge-deferred')).toContainText('見つかりません');
    await page.getByTestId('yayoi-ledger-bridge-deferred').locator('select').selectOption({ label: '預り金' });
    await page.getByTestId('yayoi-ledger-bridges-save').click();
    await expect(bridges.getByRole('status')).toContainText('保存しました');
    await expect(page.getByTestId('yayoi-ledger-bridge-deferred')).toContainText('今使う科目：預り金');
    await expect(missing).toHaveCount(0);
    await expect(earlyRow.locator('[data-piece="accrual"]')).toContainText('預り金 ／ 学内寄付金');
    await expect(earlyRow.locator('[data-piece="payment"]')).toContainText('現金 ／ 預り金');

    // The export: the button says how many; the file is saved under its name, with both halves of each marked.
    const ready = await book.plan();
    expect(ready.missingBridges).toEqual([]);
    const button = page.getByTestId('yayoi-ledger-export');
    await expect(button).toHaveText(`${ready.count} 本を書き出す`);
    await button.click();
    await expect(page.getByTestId('yayoi-ledger-done')).toContainText(`${ready.count} 本を書き出しました`);
    exported = true;
    const [download] = await Promise.all([page.waitForEvent('download'), page.getByTestId('yayoi-ledger-download').click()]);
    const file = await savedFile(download);
    expect(file.name).toMatch(FILE_NAME);
    expect(file.rows).toHaveLength(ready.count);
    const marks = (n: string) => file.rows.filter((r) => r.includes(`[KB ${n}`)).map((r) => r.match(/\[KB [^\]]+\]/)![0]);
    expect(marks(owed.number)).toEqual([`[KB ${owed.number}/発生]`, `[KB ${owed.number}/決済]`]);
    expect(marks(early.number)).toEqual([`[KB ${early.number}/決済]`, `[KB ${early.number}/発生]`]);
    expect(file.rows.every((r) => r.startsWith('2000,'))).toBe(true);

    // Nothing of the year is left to write; the file is listed and saved again under the same kind of name.
    await expect(page.getByTestId('yayoi-ledger-export')).toHaveText('書き出す仕訳はありません');
    await expect(page.getByTestId('yayoi-ledger-summary')).toContainText('弥生にまだ無い仕訳はありません');
    const list = page.getByTestId('yayoi-ledger-exports');
    await list.locator('summary').click();
    await expect(list.getByTestId('yayoi-ledger-export-row').first()).toContainText(`${y}年度 · ${ready.count} 本`);
    const [again] = await Promise.all([page.waitForEvent('download'), list.getByTestId('yayoi-ledger-save-again').first().click()]);
    const second = await savedFile(again);
    expect(second.name).toMatch(FILE_NAME);
    expect(second.rows).toEqual(file.rows);

    // Withdrawn after it went to 弥生: both halves are listed to fix in 弥生 by hand, and each is taken off once fixed.
    await book.voidTx(owed.id);
    await page.reload();
    await expect(page.getByTestId('yayoi-ledger')).toBeVisible();
    const fixes = page.getByTestId('yayoi-ledger-fix');
    for (const half of ['accrual', 'payment']) {
      const row = fixes.and(page.locator(`[data-subject-id="${owed.id}:${half}"]`));
      await expect(row).toContainText(owed.number);
      await expect(row).toContainText('取り消し');
      await row.getByTestId('yayoi-ledger-fixed').click();
      await expect(row).toHaveCount(0);
    }
    // Not written again: nothing of it is to write.
    expect((await book.plan()).entries.filter((e) => e.txId === owed.id)).toEqual([]);
  } finally {
    if (!exported) {
      await book.voidTx(owed.id);
      await book.voidTx(early.id);
    }
    await book.defaultBridge('deferred');
    await api.dispose();
  }
});

test.describe('on a phone (375px, touch)', () => {
  test.use({ viewport: { width: 375, height: 740 }, hasTouch: true, isMobile: true });

  /** Nothing wider than the screen (the page and the section), and every visible control at least 44px high. */
  async function fits(page: Page, where: string) {
    const size = await page.evaluate(() => {
      const section = document.querySelector('[data-testid="yayoi-ledger"]')!;
      const inner = [...section.querySelectorAll<HTMLElement>('*')].filter((el) => el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).overflowX !== 'visible');
      return { content: document.documentElement.scrollWidth, viewport: innerWidth, inner: inner.map((el) => el.className || el.tagName) };
    });
    expect(size.content, `${where}: no sideways scroll`).toBeLessThanOrEqual(size.viewport);
    expect(size.inner, `${where}: nothing scrolls sideways inside`).toEqual([]);
    const small = await page.getByTestId('yayoi-ledger').evaluate((root) =>
      [...root.querySelectorAll<HTMLElement>('button, a, select, input:not([type="checkbox"]):not([type="radio"]), summary')]
        .filter((el) => el.offsetParent !== null && !el.classList.contains('sr-only'))
        .map((el) => ({ what: el.dataset.testid ?? el.textContent?.trim().slice(0, 20) ?? el.tagName, h: el.getBoundingClientRect().height }))
        .filter((r) => r.h < 44),
    );
    expect(small, `${where}: controls under 44px`).toEqual([]);
  }

  test('the preview, the bridges, the export and its file, and 弥生で手で直す fit and are done by tapping', async ({ page, playwright, baseURL }) => {
    const api = await as(playwright, baseURL!, EDITOR);
    const book = await bookApi(api);
    await book.clearLeftovers();
    const y = book.year;
    // A long 摘要 without a break (a pasted reference) wraps instead of widening the page.
    const made = await book.make({ kind: 'expense', date: `${y}-01-05`, accrualDate: `${y}-01-04`, amountYen: 880, account: '現金', category: '消耗品費', memo: `${MARK} 合成の画用紙 ${RUN} ${'X'.repeat(120)}` });
    try {
      await openYayoi(page);
      expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches), 'a touch screen').toBe(true);
      await openEntries(page);
      await expect(page.locator(`[data-testid="yayoi-ledger-tx"][data-number="${made.number}"]`)).toContainText('2 本（発生と決済）');
      await fits(page, 'the preview');
      const bridges = page.getByTestId('yayoi-ledger-bridges');
      if (!(await bridges.evaluate((d) => (d as HTMLDetailsElement).open))) await bridges.locator('summary').tap();
      await expect(page.getByTestId('yayoi-ledger-bridge-payable')).toContainText('今使う科目：未払金');
      await fits(page, 'the bridge accounts');

      const count = (await book.plan()).count;
      await page.getByTestId('yayoi-ledger-export').tap();
      await expect(page.getByTestId('yayoi-ledger-done')).toContainText(`${count} 本を書き出しました`);
      await fits(page, 'written');
      const [download] = await Promise.all([page.waitForEvent('download'), page.getByTestId('yayoi-ledger-download').tap()]);
      expect(download.suggestedFilename()).toMatch(FILE_NAME);
      await page.getByTestId('yayoi-ledger-exports').locator('summary').tap();
      await fits(page, 'the files written');

      await book.voidTx(made.id);
      await page.reload();
      const row = page.getByTestId('yayoi-ledger-fix').and(page.locator(`[data-subject-id="${made.id}:accrual"]`));
      await expect(row).toBeVisible();
      await fits(page, 'to fix by hand');
      await row.getByTestId('yayoi-ledger-fixed').tap();
      await expect(row).toHaveCount(0);
      const other = page.getByTestId('yayoi-ledger-fix').and(page.locator(`[data-subject-id="${made.id}:payment"]`));
      await other.getByTestId('yayoi-ledger-fixed').tap();
      await expect(other).toHaveCount(0);
    } finally {
      await book.voidTx(made.id);
      await api.dispose();
    }
  });
});
