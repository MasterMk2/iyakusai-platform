import { readFileSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { PDFDocument, rgb, StandardFonts } from 'pdf-lib';
import { expect, loginAs, openTab, resetSample, test } from './fixtures.js';

// GATCHAN at /gatchan/ (印刷, 2026-11-30): the built tool served by this server to signed-in members, with its own
// policy (its worker and wasm). One pass through the tool: a poster PDF in, the tiled PDF out, with no policy
// violation, no failed request under /gatchan/ and nothing sent anywhere.

async function posterPdf(): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.HelveticaBold);
  // A1 (594 × 841 mm) in points.
  const page = doc.addPage([1684, 2384]);
  page.drawRectangle({ x: 40, y: 40, width: 1604, height: 2304, borderColor: rgb(0.2, 0.4, 0.8), borderWidth: 12 });
  page.drawText('POSTER', { x: 300, y: 1200, size: 300, font, color: rgb(0.8, 0.2, 0.2) });
  return Buffer.from(await doc.save());
}

function watch(page: Page) {
  const problems: string[] = [];
  const served: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error' && /Content Security Policy|Refused to/.test(m.text())) problems.push(m.text());
  });
  page.on('response', (r) => {
    const { pathname } = new URL(r.url());
    if (!pathname.startsWith('/gatchan/')) return;
    if (r.status() >= 400) problems.push(`${r.status()} ${r.url()}`);
    else served.push(pathname);
  });
  page.on('request', (r) => {
    if (r.method() !== 'GET') problems.push(`${r.method()} ${r.url()}`);
  });
  return { problems, served };
}

test('not signed in, GATCHAN says to sign in and shows nothing of the tool', async ({ page }) => {
  await resetSample(page);
  const res = await page.goto('/gatchan/');
  expect(res!.status()).toBe(401);
  await expect(page.getByRole('heading', { name: 'GATCHAN を開けません' })).toBeVisible();
  await expect(page.getByRole('link', { name: '印刷タブを開く' })).toHaveAttribute('href', '/#/print');
  expect((await page.request.get('/gatchan/assets/')).status()).toBe(401);
});

test('a member opens GATCHAN from the 印刷 tab and saves the tiled PDF of a poster', async ({ page, context }) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1280, height: 900 });
  await resetSample(page);
  await loginAs(page, 'u-editor-a');
  await page.goto('/#/home');
  await openTab(page, 'print');
  const link = page.getByTestId('print-gatchan');
  await expect(link).toHaveAttribute('href', '/gatchan/');
  await expect(link).toHaveAttribute('target', '_blank');

  const opened = context.waitForEvent('page');
  await link.click();
  const tool = await opened;
  const { problems, served } = watch(tool);
  await tool.waitForLoadState();
  expect(new URL(tool.url()).pathname).toBe('/gatchan/');
  await expect(tool.getByRole('heading', { name: '印刷を準備する' })).toBeVisible();

  await tool.locator('input[type=file]').setInputFiles({ name: 'poster.pdf', mimeType: 'application/pdf', buffer: await posterPdf() });
  // A1 on A4 (the defaults): 3 columns × 5 rows, and the assembly guide first. The preview is drawn by pdf.js in its worker.
  await expect(tool.getByText('15 枚で完成')).toBeVisible({ timeout: 30_000 });
  await expect(tool.getByText('ポスター 15 枚 ＋ ガイド 1 枚')).toBeVisible();

  const download = tool.waitForEvent('download');
  await tool.getByRole('button', { name: '印刷用 PDF を保存' }).click();
  const saved = await download;
  expect(saved.suggestedFilename()).toMatch(/\.pdf$/);
  const tiled = await PDFDocument.load(readFileSync((await saved.path())!));
  expect(tiled.getPageCount()).toBe(16);

  // The preview came through pdf.js's own worker, served here with the tool's policy.
  expect(served.some((p) => /^\/gatchan\/assets\/pdf\.worker\.min-[\w-]+\.mjs$/.test(p))).toBe(true);
  expect(problems, 'no policy violation, no failed request under /gatchan/, nothing sent').toEqual([]);
});
