import { readFileSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { PDFDocument } from 'pdf-lib';
import { expect, loginAs, openTab, resetSample, test } from './fixtures.js';

// The envelope tool at /envelope/ (印刷, 2026-11-30): the committee's own tool served by this server to signed-in
// members, with its own policy. One pass through what it does: a list read (CSV and Excel), the PDF of the envelopes,
// 角2, a line written downwards, a scan laid under the envelope, and the PDF opened in a tab for printing. No policy
// violation, no failed request under /envelope/, nothing sent anywhere, and the addresses not kept by the browser.
// Synthetic addresses only.

const MM = 72 / 25.4;

const CSV = [
  '〒,住所,会社名,氏名,敬称',
  '930-0000,合成県合成市一丁目2-3,合成株式会社,合成 太郎,様',
  '930-0001,合成県合成市四丁目5-6 合成ビル2階,試験商事株式会社,,御中',
  '930-0002,合成県見本町7-8,見本メディカル株式会社,見本 花子,様',
].join('\n');

// 1×1 PNG: the scan laid under the envelope.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

function watch(page: Page) {
  const problems: string[] = [];
  const served: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error' && /Content Security Policy|Refused to/.test(m.text())) problems.push(m.text());
  });
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  page.on('response', (r) => {
    const { pathname } = new URL(r.url());
    if (!pathname.startsWith('/envelope/')) return;
    if (r.status() >= 400) problems.push(`${r.status()} ${r.url()}`);
    else served.push(pathname);
  });
  page.on('request', (r) => {
    if (r.method() !== 'GET') problems.push(`${r.method()} ${r.url()}`);
  });
  // The tool asks before making a PDF with warnings: none are expected here, so a question is a failure.
  page.on('dialog', (d) => {
    problems.push(`dialog: ${d.message()}`);
    void d.dismiss();
  });
  return { problems, served };
}

test('not signed in, the envelope tool says to sign in and shows nothing of the tool', async ({ page }) => {
  await resetSample(page);
  const res = await page.goto('/envelope/');
  expect(res!.status()).toBe(401);
  await expect(page.getByRole('heading', { name: '封筒印刷ツールを開けません' })).toBeVisible();
  await expect(page.getByRole('link', { name: '印刷タブを開く' })).toHaveAttribute('href', '/#/print');
  expect((await page.request.get('/envelope/fonts/ZenKakuGothicNew-Regular.ttf')).status()).toBe(401);
});

test('a member opens the envelope tool from the 印刷 tab, reads a list and makes the PDF of the envelopes', async ({ page, context }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1280, height: 900 });
  await resetSample(page);
  await loginAs(page, 'u-editor-a');
  await page.goto('/#/home');
  await openTab(page, 'print');
  const link = page.getByTestId('print-envelope');
  await expect(link).toHaveText(/封筒印刷ツールを開く/);
  await expect(link).toHaveAttribute('href', '/envelope/');
  await expect(link).toHaveAttribute('target', '_blank');

  const opened = context.waitForEvent('page');
  await link.click();
  const tool = await opened;
  const { problems, served } = watch(tool);
  await tool.waitForLoadState();
  expect(new URL(tool.url()).pathname).toBe('/envelope/');
  await expect(tool.getByRole('heading', { name: '封筒印刷ツール' })).toBeVisible();
  // The envelope is drawn once its fonts are read (fetch, from here).
  await expect(tool.locator('#canvasWrap svg')).toBeVisible({ timeout: 30_000 });
  await expect(tool.locator('#envelopeSelect option')).toHaveText(['長3窓付', '角2']);

  // A list from CSV: one envelope each.
  await tool.locator('#fileData').setInputFiles({ name: '宛名.csv', mimeType: 'text/csv', buffer: Buffer.from(CSV, 'utf8') });
  await expect(tool.locator('#toast')).toContainText('宛名.csv から 3件を読み込みました');
  await expect(tool.locator('#recordList li')).toHaveCount(3);
  await expect(tool.locator('#warnBadge')).toBeHidden();

  const download = tool.waitForEvent('download');
  await tool.locator('#btnPdf').click();
  const saved = await download;
  expect(saved.suggestedFilename()).toMatch(/\.pdf$/);
  const pdf = await PDFDocument.load(readFileSync((await saved.path())!));
  expect(pdf.getPageCount()).toBe(3);
  const { width, height } = pdf.getPage(0).getSize();
  // 長3窓付 at its real size, 235 × 120 mm.
  expect(width / MM).toBeCloseTo(235, 0);
  expect(height / MM).toBeCloseTo(120, 0);

  // A list from Excel, made by the tool's own SheetJS.
  const xlsx = await tool.evaluate(() => {
    const X = (window as unknown as { XLSX: { utils: { aoa_to_sheet(a: string[][]): unknown; book_new(): unknown; book_append_sheet(b: unknown, s: unknown, n: string): void }; write(b: unknown, o: object): ArrayBuffer } }).XLSX;
    const sheet = X.utils.aoa_to_sheet([
      ['〒', '住所', '会社名'],
      ['930-0003', '合成県合成市9-9', '合成工業株式会社'],
      ['930-0004', '合成県合成市10-10', '見本物産株式会社'],
    ]);
    const book = X.utils.book_new();
    X.utils.book_append_sheet(book, sheet, '宛名');
    return Array.from(new Uint8Array(X.write(book, { type: 'array', bookType: 'xlsx' })));
  });
  await tool.locator('#fileData').setInputFiles({ name: '宛名.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: Buffer.from(xlsx) });
  await expect(tool.locator('#toast')).toContainText('宛名.xlsx から 2件を読み込みました');
  await expect(tool.locator('#recordList li')).toHaveCount(2);

  // 角2, a line written downwards, and a scan under the envelope (a data: image).
  await tool.locator('#envelopeSelect').selectOption({ label: '角2' });
  await tool.locator('#elementList li').first().click();
  await tool.locator('#propBody label').filter({ hasText: '縦書き' }).locator('input[type=checkbox]').check();
  await tool.locator('#fileUnder').setInputFiles({ name: 'scan.png', mimeType: 'image/png', buffer: PNG });
  await expect(tool.locator('#canvasWrap svg image')).toHaveCount(1);

  // 印刷用に開く: the tab is opened on the click and the PDF (blob:) put into it. A browser with a PDF viewer shows it;
  // the headless one may save it instead. Either way the PDF reached the tab, and nothing asked first.
  // The listeners go on the tab as soon as it opens: the PDF can arrive before an await after the click returns.
  const reached = new Promise<string>((resolve) => {
    context.once('page', (tab) => {
      tab.once('download', () => resolve('saved'));
      tab.on('framenavigated', (frame) => {
        if (frame === tab.mainFrame() && frame.url().startsWith('blob:')) resolve('shown');
      });
    });
    setTimeout(() => resolve('nothing'), 60_000);
  });
  await tool.locator('#btnPrint').click();
  expect(['shown', 'saved']).toContain(await reached);
  await expect(tool.locator('#toast')).toContainText('開いたタブで Ctrl+P');

  // The layout is kept by the browser, under the tool's own key; the addresses are not.
  const kept = await tool.evaluate(() => window.localStorage.getItem('iyakusai-envelope/v1'));
  expect(kept).not.toBeNull();
  for (const address of ['合成株式会社', '合成工業株式会社', '930-0003']) expect(kept).not.toContain(address);

  expect(served).toContain('/envelope/fonts/ZenKakuGothicNew-Regular.ttf');
  expect(problems, 'no policy violation, no failed request under /envelope/, nothing sent, no question').toEqual([]);
});
