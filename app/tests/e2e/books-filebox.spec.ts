import type { APIRequestContext, Page } from '@playwright/test';
import { expect, loginAs, openTab, resetSample, test } from './fixtures.js';

// 証憑 (2026-12-04, freee会計 の「ファイルボックス」に寄せる): put a photo in, write what it is, 記帳して添付, attach
// another to an existing journal, set one aside and back. The books stay in the e2e data folder between runs (the
// demo reset leaves them), so each run makes its own files with amounts of its own. Synthetic names only.

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
const RUN = Date.now().toString(36);
const AMOUNT = 70_000 + (Date.now() % 9_000);

async function as(playwright: { request: { newContext: (o: { baseURL: string }) => Promise<APIRequestContext> } }, baseURL: string, userId: string): Promise<APIRequestContext> {
  const ctx = await playwright.request.newContext({ baseURL });
  expect((await ctx.post('/api/session', { data: { userId } })).ok()).toBe(true);
  return ctx;
}

/** The part on, and 証憑を入れる (a permission of its own) for 編集担当C, given by the permission administrator. */
async function switchOn(ctx: APIRequestContext, admin: APIRequestContext) {
  const f = await (await ctx.get('/api/books/features')).json();
  if (!f.features.find((x: { key: string; enabled: boolean }) => x.key === 'filebox')?.enabled) {
    expect((await ctx.put('/api/books/features', { data: { expectedVersion: f.version, key: 'filebox', enabled: true } })).ok()).toBe(true);
  }
  const access = await (await admin.get('/api/payments/admin/access')).json();
  expect((await admin.put('/api/payments/admin/access', { data: { expectedRevision: access.revision, userId: 'u-editor-c', permission: 'accounting.filebox', on: true } })).ok()).toBe(true);
}

async function openFilebox(page: Page) {
  await loginAs(page, 'u-editor-c');
  await openTab(page, 'books');
  await page.getByTestId('books-section-filebox').click();
  await expect(page.getByTestId('filebox')).toBeVisible();
}

test.beforeEach(async ({ page }) => {
  await resetSample(page);
});

test('証憑: put a photo in, describe it, 記帳して添付; then attach another to that journal', async ({ page, playwright, baseURL }) => {
  const api = await as(playwright, baseURL!, 'u-editor-c');
  await switchOn(api, await as(playwright, baseURL!, 'u-admin'));
  await openFilebox(page);

  // Put a photo in: it is 未処理 and first in the list.
  await page.getByTestId('filebox-input').setInputFiles({ name: `IMG_${RUN}_1.png`, mimeType: 'image/png', buffer: PNG });
  await expect(page.getByRole('status').filter({ hasText: '1 件を入れました。' })).toBeVisible();
  await expect(page.getByTestId('filebox-filter-open')).toHaveAttribute('aria-pressed', 'true');
  await page.getByTestId('filebox-card').first().click();

  // Write what it is (内容), then 記帳して添付 with that day, amount and partner already in.
  await page.getByTestId('filebox-pane-fields').click();
  const fields = page.getByTestId('filebox-fields');
  await fields.getByLabel('日付').fill('2026-07-20');
  await page.getByTestId('filebox-amount').fill(String(AMOUNT));
  await fields.getByLabel('取引先').fill('合成文具店');
  await page.getByTestId('filebox-memo').fill(`e2e ${RUN} 文具`);
  await page.getByTestId('filebox-save').click();
  await expect(page.getByTestId('filebox-detail').getByRole('status')).toHaveText('保存しました。');
  await expect(page.getByTestId('filebox-amount')).toHaveValue(String(AMOUNT));

  await page.getByTestId('filebox-pane-attach').click();
  await page.getByTestId('filebox-how-new').click();
  const form = page.getByTestId('entry-form');
  await expect(page.getByTestId('entry-amount')).toHaveValue(String(AMOUNT));
  await expect(page.getByTestId('entry-memo')).toHaveValue(`e2e ${RUN} 文具`);
  // One of the two ways on this screen: no やめる that would do nothing.
  await expect(form.getByRole('button', { name: 'やめる' })).toHaveCount(0);
  await page.getByTestId('entry-money').selectOption({ label: '普通預金' });
  await page.getByTestId('entry-account').selectOption({ label: '消耗品費' });
  await form.getByTestId('entry-submit').click();

  // The file left 未処理: the next one opens, or the list says so.
  await expect.poll(async () => {
    const all = await (await api.get('/api/books/filebox?state=attached')).json();
    return all.items.find((i: { memo: string }) => i.memo === `e2e ${RUN} 文具`)?.attached?.amountYen ?? null;
  }).toBe(AMOUNT);
  const attached = (await (await api.get('/api/books/filebox?state=attached')).json()).items.find((i: { memo: string }) => i.memo === `e2e ${RUN} 文具`);
  const journal = (await (await api.get(`/api/books/journals/${attached.attached.id}`)).json()).journal;
  expect(journal.receipts.map((r: { id: string }) => r.id)).toEqual([attached.file.id]);
  expect(journal.counterparty).toBe('合成文具店');

  // Another photo of the same amount: 既存の仕訳に添付 offers that journal first.
  const second = (await (await api.post('/api/books/filebox', { multipart: { file: { name: `IMG_${RUN}_2.png`, mimeType: 'image/png', buffer: PNG } } })).json()).item;
  expect((await api.put(`/api/books/filebox/${second.id}`, { data: { expectedVersion: second.version, fields: { kind: 'invoice', docDate: '2026-07-20', amountYen: AMOUNT, partner: '合成文具店', memo: `e2e ${RUN} 控え` } } })).ok()).toBe(true);
  // Back to the list (another section and back opens it afresh).
  await page.getByTestId('books-section-ledger').click();
  await page.getByTestId('books-section-filebox').click();
  await page.getByTestId('filebox-filter-open').click();
  await page.getByTestId('filebox-card').filter({ hasText: `e2e ${RUN} 控え` }).click();
  await page.getByTestId('filebox-how-existing').click();
  const candidates = page.getByTestId('filebox-candidates');
  await expect(candidates.locator('li').first()).toContainText(journal.number);
  await candidates.locator('li').first().getByRole('button', { name: `${journal.number} に添付` }).click();
  // Said where it went, on the next file or on the list.
  await expect(page.getByRole('status').filter({ hasText: `${journal.number} に添付しました` })).toBeVisible();
  await expect.poll(async () => (await (await api.get(`/api/books/journals/${journal.id}`)).json()).journal.receipts.length).toBe(2);
});

// A one-page PDF (ASCII only; the server checks the first bytes).
const PDF = Buffer.from(
  '%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n',
  'latin1',
);

/** What the browser says about showing PDFs in a page (the bundled headless browser may have no viewer). */
async function pretendPdfViewer(page: Page, enabled: boolean) {
  await page.addInitScript((on) => Object.defineProperty(Navigator.prototype, 'pdfViewerEnabled', { configurable: true, get: () => on }), enabled);
}

for (const viewer of [true, false]) {
  test(`証憑: an opened PDF is shown in the page where the browser can (pdfViewerEnabled=${viewer}), with the link to a new tab`, async ({ page, playwright, baseURL }) => {
    const api = await as(playwright, baseURL!, 'u-editor-c');
    await switchOn(api, await as(playwright, baseURL!, 'u-admin'));
    const item = (await (await api.post('/api/books/filebox', { multipart: { file: { name: `請求書_${RUN}.pdf`, mimeType: 'application/pdf', buffer: PDF } } })).json()).item;
    expect(item.file.type).toBe('application/pdf');
    expect((await api.put(`/api/books/filebox/${item.id}`, { data: { expectedVersion: item.version, fields: { kind: 'invoice', docDate: null, amountYen: null, partner: '', memo: `e2e ${RUN} PDF ${viewer}` } } })).ok()).toBe(true);
    await pretendPdfViewer(page, viewer);
    await openFilebox(page);
    await page.getByTestId('filebox-card').filter({ hasText: `e2e ${RUN} PDF ${viewer}` }).click();
    const detail = page.getByTestId('filebox-detail');
    if (viewer) {
      // The file from a blob: address of the page's own, never the file's address (that one refuses to be framed).
      await expect(detail.getByTestId('filebox-pdf-frame')).toHaveAttribute('src', /^blob:.*#navpanes=0&view=FitH$/);
      await expect(detail.getByTestId('filebox-pdf-fallback')).toHaveCount(0);
      // Out of the Tab order: after ← 一覧 and ‹ › (when they can be pressed) the next stop is the link, as with a photo.
      await expect(detail.getByTestId('filebox-pdf-frame')).toHaveAttribute('tabindex', '-1');
      const link = detail.getByRole('link', { name: `${item.file.name} を新しいタブで開く` });
      await page.getByTestId('filebox-back').focus();
      for (let i = 0; i < 3 && !(await link.evaluate((el) => el === document.activeElement)); i++) await page.keyboard.press('Tab');
      await expect(link).toBeFocused();
    } else {
      await expect(detail.getByTestId('filebox-pdf-fallback')).toContainText('この端末ではここに PDF を表示できません');
      await expect(detail.getByTestId('filebox-pdf-frame')).toHaveCount(0);
    }
    await expect(detail.getByRole('link', { name: `${item.file.name} を新しいタブで開く` })).toHaveAttribute('href', `/api/books/receipts/${item.file.id}`);
  });
}

/** A one-page PDF with a few words in Helvetica (ASCII only), for a first page that has something to draw. */
function textPdf(words: string[]): Buffer {
  const text = words.map((w, i) => `BT /F1 28 Tf 60 ${760 - i * 44} Td (${w}) Tj ET`).join(' ');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${text.length} >>\nstream\n${text}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.4\n';
  const offsets = objects.map((body, i) => {
    const at = out.length;
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
    return at;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

test('証憑: a PDF shows its first page in the list — drawn when put in, and filled in for one put in without', async ({ page, playwright, baseURL }) => {
  const api = await as(playwright, baseURL!, 'u-editor-c');
  await switchOn(api, await as(playwright, baseURL!, 'u-admin'));
  // Put in without a picture (as before 2026-12-05, or through the import API): the list draws and keeps one.
  const old = (await (await api.post('/api/books/filebox', { multipart: { file: { name: `old_${RUN}.pdf`, mimeType: 'application/pdf', buffer: textPdf(['INVOICE', `OLD ${RUN}`, 'Total 12,345 JPY']) } } })).json()).item;
  expect(old).toMatchObject({ thumbUrl: null, canFillThumb: true });
  await openFilebox(page);
  await expect.poll(async () => (await (await api.get(`/api/books/filebox/${old.id}`)).json()).item.thumbUrl, { timeout: 30_000 }).toBe(`/api/books/filebox/${old.id}/thumb`);
  const card = page.getByTestId('filebox-card').filter({ hasText: `No.${old.no}` });
  await expect(card.locator('.filebox-thumb img')).toBeVisible();
  await expect(card.locator('.filebox-pdf-tag')).toHaveText('PDF');
  // Kept as it was otherwise: the same version.
  expect((await (await api.get(`/api/books/filebox/${old.id}`)).json()).item.version).toBe(old.version);

  // Put in through the screen: the picture goes with the file.
  await page.getByTestId('filebox-input').setInputFiles({ name: `new_${RUN}.pdf`, mimeType: 'application/pdf', buffer: textPdf(['RECEIPT', `NEW ${RUN}`]) });
  await expect(page.getByRole('status').filter({ hasText: '1 件を入れました。' })).toBeVisible();
  const fresh = (await (await api.get('/api/books/filebox?state=open')).json()).items.find((i: { file: { name: string } }) => i.file.name === `new_${RUN}.pdf`);
  expect(fresh.thumbUrl).toBe(`/api/books/filebox/${fresh.id}/thumb`);
  const thumb = await api.get(fresh.thumbUrl);
  expect(thumb.headers()['content-type']).toBe('image/jpeg');
});

test('証憑: set a file aside (対象外) and bring it back', async ({ page, playwright, baseURL }) => {
  const api = await as(playwright, baseURL!, 'u-editor-c');
  await switchOn(api, await as(playwright, baseURL!, 'u-admin'));
  const item = (await (await api.post('/api/books/filebox', { multipart: { file: { name: `IMG_${RUN}_3.png`, mimeType: 'image/png', buffer: PNG } } })).json()).item;
  expect((await api.put(`/api/books/filebox/${item.id}`, { data: { expectedVersion: item.version, fields: { kind: 'other', docDate: null, amountYen: null, partner: '', memo: `e2e ${RUN} 重複` } } })).ok()).toBe(true);
  await openFilebox(page);
  await page.getByTestId('filebox-card').filter({ hasText: `e2e ${RUN} 重複` }).click();
  await page.getByTestId('filebox-ignore').click();
  await expect.poll(async () => (await (await api.get(`/api/books/filebox/${item.id}`)).json()).item.state).toBe('ignored');
  await page.getByTestId('books-section-ledger').click();
  await page.getByTestId('books-section-filebox').click();
  await page.getByTestId('filebox-filter-ignored').click();
  await page.getByTestId('filebox-card').filter({ hasText: `e2e ${RUN} 重複` }).click();
  await page.getByTestId('filebox-restore').click();
  await expect.poll(async () => (await (await api.get(`/api/books/filebox/${item.id}`)).json()).item.state).toBe('open');
});
