import type { APIRequestContext, Page } from '@playwright/test';
import { expect, loginAs, openTab, test } from './fixtures.js';

// 証憑から選ぶ (2026-12-05, after freee's 取引の登録): in 帳簿's 記帳する a file of 証憑 not dealt with is chosen, the
// fields not touched yet take its values, and once the entry is saved the file is attached (未処理 → 添付済み). An
// attach that fails leaves one entry and says where to attach it. After the switch (版 '2') the same in the
// transaction's form, and 証憑's own 記帳して添付 is there too. The books and the files stay in the e2e data between
// runs: each test puts in its own file with an amount and a memo of its own. Synthetic names only.

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
const RUN = Date.now().toString(36);
let seq = 0;

async function as(playwright: { request: { newContext: (o: { baseURL: string }) => Promise<APIRequestContext> } }, baseURL: string, userId: string): Promise<APIRequestContext> {
  const ctx = await playwright.request.newContext({ baseURL });
  expect((await ctx.post('/api/session', { data: { userId } })).ok()).toBe(true);
  return ctx;
}

interface Put {
  id: string;
  no: number;
  amount: number;
  memo: string;
  api: APIRequestContext;
}

/** The part on, 証憑を入れる for 編集担当C, and one file of its own put in with its day, amount, partner and memo. */
async function putFile(playwright: Parameters<typeof as>[0], baseURL: string): Promise<Put> {
  const api = await as(playwright, baseURL, 'u-editor-c');
  const admin = await as(playwright, baseURL, 'u-admin');
  const f = await (await api.get('/api/books/features')).json();
  if (!f.features.find((x: { key: string; enabled: boolean }) => x.key === 'filebox')?.enabled) {
    expect((await api.put('/api/books/features', { data: { expectedVersion: f.version, key: 'filebox', enabled: true } })).ok()).toBe(true);
  }
  const access = await (await admin.get('/api/payments/admin/access')).json();
  expect((await admin.put('/api/payments/admin/access', { data: { expectedRevision: access.revision, userId: 'u-editor-c', permission: 'accounting.filebox', on: true } })).ok()).toBe(true);
  await admin.dispose();
  seq += 1;
  const amount = 10_000 + ((Date.now() + seq * 7) % 80_000);
  const memo = `合成の証憑 ${RUN}-${seq}`;
  const up = await api.post('/api/books/filebox', { multipart: { file: { name: `IMG_${RUN}_${seq}.png`, mimeType: 'image/png', buffer: PNG } } });
  expect(up.ok()).toBe(true);
  const item = (await up.json()).item as { id: string; no: number; version: number };
  const put = await api.put(`/api/books/filebox/${item.id}`, { data: { expectedVersion: item.version, fields: { kind: 'receipt', docDate: '2026-07-21', amountYen: amount, partner: '合成文具店', memo } } });
  expect(put.ok()).toBe(true);
  return { id: item.id, no: item.no, amount, memo, api };
}

const stateOf = async (p: Put) => (await (await p.api.get(`/api/books/filebox/${p.id}?state=all`)).json()).item as { state: string; attached: { kind: string } | null };

async function openLedger(page: Page) {
  await loginAs(page, 'u-editor-c');
  await openTab(page, 'books');
  await page.getByTestId('books-section-ledger').click();
}

async function pick(page: Page, file: Put) {
  await page.getByTestId('filebox-pick-open').click();
  await page.getByTestId('filebox-pick-grid').getByRole('button', { name: new RegExp(file.memo) }).click();
  await expect(page.getByTestId('filebox-pick-chosen')).toContainText(`No.${file.no}`);
}

test.describe('before the switch (版 1)', () => {
  test('a file chosen fills the entry, and is attached once the journal is saved', async ({ page, playwright, baseURL }) => {
    const file = await putFile(playwright, baseURL!);
    await openLedger(page);
    await page.getByTestId('ledger-new').click();
    await pick(page, file);
    await expect(page.getByTestId('filebox-pick-filled')).toContainText('日付・金額・取引先・摘要');
    await expect(page.getByTestId('entry-amount')).toHaveValue(String(file.amount));
    await expect(page.getByTestId('entry-memo')).toHaveValue(file.memo);
    await page.getByTestId('entry-money').selectOption({ label: '普通預金' });
    await page.getByTestId('entry-account').selectOption({ label: '消耗品費' });
    await page.getByTestId('entry-submit').click();
    await expect(page.getByTestId('entry-form')).toHaveCount(0);
    await expect(page.getByRole('status').filter({ hasText: `証憑 No.${file.no}を付けました` })).toBeVisible();
    await expect(page.getByRole('region', { name: '領収書' }).getByRole('link', { name: `IMG_${RUN}_`, exact: false }).first()).toBeVisible();
    expect(await stateOf(file)).toMatchObject({ state: 'attached', attached: { kind: 'journal' } });
  });

  test('what was typed stays: only the untouched fields take the file’s values', async ({ page, playwright, baseURL }) => {
    const file = await putFile(playwright, baseURL!);
    await openLedger(page);
    await page.getByTestId('ledger-new').click();
    await page.getByTestId('entry-amount').fill('1234');
    await pick(page, file);
    await expect(page.getByTestId('entry-amount')).toHaveValue('1234');
    await expect(page.getByTestId('filebox-pick-filled')).not.toContainText('金額');
    // Taking the file off keeps the values it gave.
    await page.getByTestId('filebox-pick-clear').click();
    await expect(page.getByTestId('entry-memo')).toHaveValue(file.memo);
    await expect(page.getByTestId('filebox-pick-open')).toBeVisible();
  });

  test('an attach that fails leaves one journal and says where to attach the file', async ({ page, playwright, baseURL }) => {
    const file = await putFile(playwright, baseURL!);
    await openLedger(page);
    await page.getByTestId('ledger-new').click();
    await pick(page, file);
    await page.getByTestId('entry-money').selectOption({ label: '普通預金' });
    await page.getByTestId('entry-account').selectOption({ label: '消耗品費' });
    await page.route('**/api/books/filebox/*/attach', (route) => route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"synthetic"}' }));
    await page.getByTestId('entry-submit').click();
    await expect(page.getByTestId('ledger-receipt-error')).toContainText(`証憑 No.${file.no} を付けられませんでした`);
    await expect(page.getByTestId('ledger-receipt-error')).toContainText('既存の仕訳に添付');
    await expect(page.getByTestId('entry-form')).toHaveCount(0);
    await expect(page.locator('[data-testid="books-ledger"] li', { hasText: file.memo })).toHaveCount(1);
    expect((await stateOf(file)).state).toBe('open');
  });

  test.describe('on a phone (375px, touch)', () => {
    test.use({ viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true });

    test('the list of files and the chosen one fit the width', async ({ page, playwright, baseURL }) => {
      const file = await putFile(playwright, baseURL!);
      await openLedger(page);
      await page.getByTestId('ledger-new').click();
      await page.getByTestId('filebox-pick-open').click();
      await expect(page.getByTestId('filebox-pick-grid')).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
      await page.getByTestId('filebox-pick-grid').getByRole('button', { name: new RegExp(file.memo) }).click();
      await expect(page.getByTestId('filebox-pick-chosen')).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
    });
  });
});

test.describe('after the switch (版 2, port 5183)', () => {
  test.use({ baseURL: 'http://127.0.0.1:5183' });

  test('a file chosen in the transaction’s form is attached to the transaction', async ({ page, playwright, baseURL }) => {
    const file = await putFile(playwright, baseURL!);
    await openLedger(page);
    await page.getByTestId('ledger-tx-new').click();
    await pick(page, file);
    const form = page.getByTestId('tx-form');
    await expect(form.getByTestId('tx-amount')).toHaveValue(String(file.amount));
    await form.getByTestId('tx-account').selectOption({ label: '現金' });
    await form.getByTestId('tx-category').selectOption({ label: '消耗品費' });
    await page.getByTestId('tx-submit').click();
    await expect(page.getByTestId('tx-form')).toHaveCount(0);
    await expect(page.getByRole('status').filter({ hasText: `証憑 No.${file.no}を付けました` })).toBeVisible();
    expect(await stateOf(file)).toMatchObject({ state: 'attached', attached: { kind: 'tx' } });
  });

  test('証憑’s own 記帳して添付 makes a transaction with the file’s values', async ({ page, playwright, baseURL }) => {
    const file = await putFile(playwright, baseURL!);
    await loginAs(page, 'u-editor-c');
    await openTab(page, 'books');
    await page.getByTestId('books-section-filebox').click();
    await page.getByTestId('filebox-card').filter({ hasText: file.memo }).first().click();
    await expect(page.getByTestId('filebox-how-new')).toHaveAttribute('aria-pressed', 'true');
    const form = page.getByTestId('tx-form');
    await expect(form.getByRole('heading', { name: '記帳して、この証憑を添付する' })).toBeVisible();
    await expect(form.getByTestId('tx-amount')).toHaveValue(String(file.amount));
    await expect(form.getByTestId('tx-files')).toHaveCount(0);
    await form.getByTestId('tx-account').selectOption({ label: '現金' });
    await form.getByTestId('tx-category').selectOption({ label: '消耗品費' });
    await form.getByTestId('tx-submit').click();
    await expect.poll(async () => (await stateOf(file)).state).toBe('attached');
    expect((await stateOf(file)).attached?.kind).toBe('tx');
  });
});
