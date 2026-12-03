import type { APIRequestContext, Page } from '@playwright/test';
import { expect, loginAs, openTab, resetSample, test } from './fixtures.js';

// 会計 (2026-12-03): one year across the tab, the receipt's photo where the claim is checked, the next claim opened
// after one is approved, the receipts chosen in a form, and the departments offered in 記帳. The demo's synthetic books
// (src/server/books/demo.ts) and claims filed here through the API; every name is synthetic.

// A 1×1 PNG for the receipts.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');

async function as(playwright: { request: { newContext: (o: { baseURL: string }) => Promise<APIRequestContext> } }, baseURL: string, userId: string): Promise<APIRequestContext> {
  const ctx = await playwright.request.newContext({ baseURL });
  expect((await ctx.post('/api/session', { data: { userId } })).ok()).toBe(true);
  return ctx;
}

// The books stay in the e2e data folder between runs (the demo reset leaves them): each run uses its own request
// tokens (a token sent again returns the claim made the first time) and its own names.
const RUN = Date.now().toString(36);
let token = 0;
async function fileClaim(ctx: APIRequestContext, purpose: string, withReceipt: boolean): Promise<string> {
  token += 1;
  const res = await ctx.post('/api/books/claims', {
    data: { clientToken: `e2e-books-ux-${RUN}-${String(token).padStart(4, '0')}`, claim: { spentOn: '2026-01-10', amountYen: 1000 + token, payee: '合成ホームセンター', purpose, department: '', accountId: null, preapproval: '' } },
  });
  expect(res.ok()).toBe(true);
  const claim = (await res.json()).claim as { id: string; number: string };
  if (withReceipt) {
    const up = await ctx.post(`/api/books/claims/${claim.id}/receipts`, { multipart: { file: { name: `IMG_${token}.png`, mimeType: 'image/png', buffer: PNG } } });
    expect(up.ok()).toBe(true);
  }
  return claim.number;
}

async function openBooks(page: Page, persona: string, section: string) {
  await loginAs(page, persona);
  await openTab(page, 'books');
  await page.getByTestId(`books-section-${section}`).click();
}

test.beforeEach(async ({ page }) => {
  await resetSample(page);
});

test('one year across 会計: the payments screen follows the year chosen in the books, and back', async ({ page }) => {
  await openBooks(page, 'u-editor-c', 'ledger');
  const year = page.getByTestId('books-year');
  const labels = await year.locator('option').allInnerTexts();
  const current = labels.find((l) => l.endsWith('（今年度）'));
  expect(current).toBeTruthy();
  const thisYear = Number(current!.slice(0, 4));
  // Around this year, whichever year is shown.
  await year.selectOption(String(thisYear - 2));
  await expect(year.locator('option')).toHaveText([`${thisYear - 2}年度`, `${thisYear - 1}年度`, `${thisYear}年度（今年度）`, `${thisYear + 1}年度`]);

  await page.getByTestId('books-section-payments').click();
  const payments = page.getByTestId('accounting');
  await expect(payments.getByRole('heading', { level: 2 })).toHaveText('入金確認');
  const paymentsYear = payments.locator('.pay-year select');
  await expect(paymentsYear).toHaveValue(String(thisYear - 2));
  await paymentsYear.selectOption(String(thisYear));
  await page.getByTestId('books-section-claims').click();
  await expect(page.getByTestId('books-year')).toHaveValue(String(thisYear));
});

test('checking claims: the receipt photo is shown, and approving opens the next claim waiting', async ({ page, playwright, baseURL }) => {
  const member = await as(playwright, baseURL!, 'u-noaccess-d');
  const tape = `合成の養生テープ ${RUN}`;
  const paper = `合成の模造紙 ${RUN}`;
  const first = await fileClaim(member, tape, true);
  await fileClaim(member, paper, false);
  await member.dispose();

  await openBooks(page, 'u-editor-c', 'claims');
  const list = page.locator('.pay-list');
  // An open claim without a receipt says so as a 注意 tag.
  await expect(list.locator('li', { hasText: paper }).locator('.pay-badge.partial', { hasText: '領収書なし' })).toBeVisible();
  await list.locator('li', { hasText: tape }).getByRole('button').click();
  const pane = page.getByTestId('claim-pane');
  const photo = pane.locator('.books-receipt-photo img');
  await expect(photo).toBeVisible();
  expect(await photo.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true);

  await pane.getByTestId('claim-approve-account').selectOption({ label: '消耗品費' });
  await pane.getByTestId('claim-approve').click();
  const note = page.locator('.books-advanced');
  await expect(note).toContainText(`${first} を承認して帳簿に入れました。`);
  await expect(note).toContainText('次の確認待ちを開きました');
  await expect(page.getByTestId('claim-pane').getByRole('heading', { level: 2 })).not.toHaveText(tape);
  await expect(page.getByTestId('claim-pane').locator('.pay-badge').first()).toHaveText('確認待ち');

  // The way back to the one approved.
  await note.getByRole('button', { name: '前の申請に戻る' }).click();
  await expect(page.getByTestId('claim-pane').getByRole('heading', { level: 2 })).toHaveText(tape);
  await expect(page.getByTestId('claim-pane').locator('.pay-badge').first()).toHaveText('返金待ち');
  await expect(page.locator('.books-advanced')).toHaveCount(0);
});

test('a claim of the accountant: no approve button, and the next-claim step skips it (paying it back is refused by the server: books-http.test.ts)', async ({ page, playwright, baseURL }) => {
  const member = await as(playwright, baseURL!, 'u-noaccess-d');
  const theirs = `合成の軍手 ${RUN}`;
  await fileClaim(member, theirs, true);
  await member.dispose();
  const self = await as(playwright, baseURL!, 'u-editor-c');
  const mine = `合成の会計の文具 ${RUN}`;
  await fileClaim(self, mine, true);
  await self.dispose();

  await openBooks(page, 'u-editor-c', 'claims');
  const list = page.locator('.pay-list');
  await list.locator('li', { hasText: mine }).getByRole('button').click();
  const pane = page.getByTestId('claim-pane');
  await expect(pane.getByTestId('claim-own-note')).toBeVisible();
  await expect(pane.getByTestId('claim-approve')).toHaveCount(0);

  // Approving the other claims never opens one's own as the next one.
  for (let i = 0; i < 20; i++) {
    // Every claim of 編集担当C is its own (earlier runs leave theirs in the e2e books too).
    const row = list.locator('li').filter({ hasNotText: '編集担当C' }).first();
    if ((await row.count()) === 0) break;
    await row.getByRole('button').click();
    const approve = page.getByTestId('claim-pane').getByTestId('claim-approve');
    const account = page.getByTestId('claim-pane').getByTestId('claim-approve-account');
    if (!(await account.inputValue())) await account.selectOption({ label: '消耗品費' });
    await approve.click();
    await expect(page.locator('.books-advanced, .status.ok').first()).toBeVisible();
    await expect(page.getByTestId('claim-pane').getByRole('heading', { level: 2 })).not.toHaveText(mine);
    if ((await page.locator('.books-advanced').count()) === 0) break;
  }
  await expect(page.locator('.status.ok').first()).toContainText('確認できる確認待ちはこれで全部です');
});

test('返金先: the member registers it once, 会計の確定 sees the account and makes the bank’s transfer file, 会計を見る sees only that there is one', async ({ page, browser }) => {
  await loginAs(page, 'u-noaccess-d');
  await openTab(page, 'books');
  await page.getByTestId('claim-refund').click();
  await page.getByTestId('refund-bank-code').fill('0310');
  await page.getByTestId('refund-bank-name').fill('合成銀行');
  await page.getByTestId('refund-branch-code').fill('101');
  await page.getByTestId('refund-number').fill('123456');
  await page.getByTestId('refund-holder').fill('ごうせい いいん');
  await expect(page.getByTestId('refund-form')).toContainText('振込では「ｺﾞｳｾｲ ｲｲﾝ」と書きます。');
  await page.getByTestId('refund-submit').click();
  await expect(page.locator('.status.ok')).toContainText('返金先を保存しました（振込）');
  await page.getByTestId('claim-new').click();
  await expect(page.getByTestId('claim-own-refund')).toContainText('振込（合成銀行 101 普通 0123456）');
  const purpose = `合成の付箋 ${RUN}`;
  await page.getByTestId('claim-amount').fill('1200');
  await page.getByTestId('claim-payee').fill('合成文具店');
  await page.getByTestId('claim-purpose').fill(purpose);
  await page.getByTestId('claim-submit').click();
  await expect(page.getByTestId('claim-refund-line')).toContainText('0310 合成銀行 / 101 / 普通 0123456 / ｺﾞｳｾｲ ｲｲﾝ');

  const viewer = await browser.newPage();
  await loginAs(viewer, 'u-viewer-b');
  await openTab(viewer, 'books');
  await viewer.getByTestId('books-section-claims').click();
  await viewer.locator('.pay-list li', { hasText: purpose }).getByRole('button').click();
  await expect(viewer.getByTestId('claim-refund-line')).toHaveText('振込（口座は登録済み）');
  await viewer.close();

  await openBooks(page, 'u-editor-c', 'claims');
  await page.locator('.pay-list li', { hasText: purpose }).getByRole('button').click();
  await expect(page.getByTestId('claim-refund-line')).toContainText('0123456');
  await page.getByTestId('claim-approve-account').selectOption({ label: '事務用品費' });
  await page.getByTestId('claim-approve').click();
  await page.getByRole('button', { name: /^返金待ち/ }).click();
  const group = page.locator('.books-owed', { hasText: '委員D' });
  await expect(group.getByTestId('payback-refund')).toContainText('ｺﾞｳｾｲ ｲｲﾝ');
  await group.locator('li', { hasText: purpose }).locator('input[type=checkbox]').check();
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByTestId('claims-transfer-file').click()]);
  expect(download.suggestedFilename()).toMatch(/^総合振込_立替精算_\d{8}\.csv$/);
  const bytes = await (await download.createReadStream()).toArray();
  expect(new TextDecoder('shift_jis').decode(Buffer.concat(bytes))).toBe('0310,101,1,0123456,ｺﾞｳｾｲ ｲｲﾝ,1200,,\r\n');
});

test('a claim form keeps the receipts of two picks, each can be taken off, and they are sent with the claim', async ({ page }) => {
  // A member without the accounting permission has no switch: 会計 opens on the claims.
  await loginAs(page, 'u-noaccess-d');
  await openTab(page, 'books');
  await expect(page.getByTestId('books-section-claims')).toHaveCount(0);
  await page.getByTestId('claim-new').click();
  const input = page.getByTestId('claim-files');
  await input.setInputFiles({ name: 'IMG_0001.png', mimeType: 'image/png', buffer: PNG });
  await input.setInputFiles({ name: 'IMG_0002.png', mimeType: 'image/png', buffer: PNG });
  await expect(page.locator('.books-picker .books-picked-name')).toHaveText(['IMG_0001.png', 'IMG_0002.png']);
  await page.getByRole('button', { name: 'IMG_0001.png を外す' }).click();
  await expect(page.locator('.books-picker .books-picked-name')).toHaveText(['IMG_0002.png']);

  await page.getByTestId('claim-amount').fill('1980');
  await page.getByTestId('claim-payee').fill('合成文具店');
  await page.getByTestId('claim-purpose').fill('合成の受付のペン');
  await page.getByTestId('claim-submit').click();
  const pane = page.getByTestId('claim-pane');
  await expect(pane.getByRole('heading', { level: 2 })).toHaveText('合成の受付のペン');
  await expect(pane.locator('.books-receipts li')).toHaveCount(1);
  await expect(pane.locator('.books-receipt-photo img')).toBeVisible();
});

test('the cash book: 記帳する starts on the account opened, a count by pieces adds up, and its difference can be booked', async ({ page }) => {
  await openBooks(page, 'u-editor-c', 'ledger');
  await page.getByTestId('ledger-account').selectOption({ label: '現金' });
  await expect(page.getByTestId('ledger-book')).toContainText('現金');
  await page.getByTestId('ledger-new').click();
  await expect(page.getByTestId('entry-money').locator('option:checked')).toHaveText('現金');
  await page.getByTestId('entry-form').getByRole('button', { name: 'やめる' }).click();

  await page.getByTestId('ledger-cash-count').click();
  const form = page.getByTestId('cash-count-form');
  await form.getByTestId('cash-piece-10000').fill('2');
  await form.getByTestId('cash-piece-500').fill('３');
  await form.getByTestId('cash-piece-1').fill('7');
  await expect(form.getByTestId('cash-count-sum')).toHaveText('合計 21,507円');
  // The total alone: 1 yen, never the book's balance, so there is a difference to book.
  await form.getByTestId('cash-count-total-way').check();
  await form.getByTestId('cash-count-total').fill('1');
  await form.getByTestId('cash-count-submit').click();
  const result = page.getByTestId('cash-count-result');
  await expect(result).toContainText('数えた額 1円');
  await expect(result).toContainText('現金が帳簿より少ない');
  await expect(page.getByTestId('cash-count-list').locator('tbody tr').first()).toContainText('1円');
  await result.getByTestId('cash-count-book').click();
  await expect(page.getByTestId('entry-money').locator('option:checked')).toHaveText('現金');
  await expect(page.getByTestId('entry-memo')).toHaveValue(/^実査の差額（\d{4}-\d{2}-\d{2}）$/);
  await expect(page.locator('input[name="entry-form"]:checked')).toHaveValue('expense');
});

test('記帳 offers the committee departments in 部局 and still takes another name', async ({ page }) => {
  await openBooks(page, 'u-editor-c', 'ledger');
  await page.getByTestId('ledger-new').click();
  const department = page.getByTestId('entry-department');
  await expect(department).toHaveAttribute('list', 'books-entry-departments');
  await expect(page.locator('#books-entry-departments option[value="会計課"]')).toHaveCount(1);
  await department.fill('合成の臨時の部局');
  await expect(department).toHaveValue('合成の臨時の部局');
});
