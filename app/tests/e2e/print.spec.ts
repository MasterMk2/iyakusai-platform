import { readFileSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { expect, loginAs, openTab, resetSample, test } from './fixtures.js';

// 印刷 (2026-11-30): a long PDF cut into small jobs in the browser, and the poster tool's link. The PDF is made
// here and never sent: the test watches that no request carries it. The browser's print dialog itself is not
// driven (a headless browser has none); the frame that would print is checked for its PDF.

async function samplePdf(pages: number): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 1; i <= pages; i++) doc.addPage([595, 842]).drawText(`page ${i}`, { x: 40, y: 780, size: 20, font });
  return Buffer.from(await doc.save());
}

async function start(page: Page) {
  // The headless browser has no print dialog, and its PDF viewer crashes the page a moment after print(): in the
  // frame of a job (a blob: document), print() only counts. Whether the dialog prints the pages is checked by hand.
  await page.addInitScript(() => {
    if (location.protocol === 'blob:') {
      window.print = () => {
        const top = window.top as Window & { __prints?: number };
        top.__prints = (top.__prints ?? 0) + 1;
      };
    }
  });
  await resetSample(page);
  await loginAs(page, 'u-editor-a');
}

/** CSP violations on the page (none are expected: frames of blob: are allowed for this tab). */
async function watchViolations(page: Page): Promise<string[]> {
  const violations: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error' && /Content Security Policy/.test(m.text())) violations.push(m.text());
  });
  return violations;
}

const pdfFile = async (name: string, pages: number) => ({ name, mimeType: 'application/pdf', buffer: await samplePdf(pages) });

// The full Chromium (new headless) has the PDF viewer that prints the job (without it: print-no-viewer.spec.ts).
test.use({ channel: 'chromium' });

test('a long PDF in small jobs: the plan, the next job to print, a saved job and going on after a reload', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const violations = await watchViolations(page);
  const uploads: string[] = [];
  page.on('request', (r) => {
    if (r.method() !== 'GET' && (r.postDataBuffer()?.length ?? 0) > 10_000) uploads.push(r.url());
  });
  await start(page);
  await page.goto('/#/home');
  await openTab(page, 'print');
  await expect(page).toHaveURL(/#\/print$/);
  await expect(page).toHaveTitle('印刷｜医薬祭 委員会アプリ');
  await expect(page.getByTestId('nav-print')).toHaveAttribute('aria-current', 'page');

  // The poster and envelope tools are served by this app (gatchan.spec.ts, envelope.spec.ts); the Windows app is a link to
  // its own site. All in a new tab.
  await expect(page.getByTestId('print-gatchan')).toHaveAttribute('href', '/gatchan/');
  await expect(page.getByTestId('print-gatchan')).toHaveAttribute('target', '_blank');
  await expect(page.getByTestId('print-envelope')).toHaveAttribute('href', '/envelope/');
  await expect(page.getByTestId('print-envelope')).toHaveAttribute('target', '_blank');
  await expect(page.getByTestId('print-komagire-windows')).toHaveAttribute('href', 'https://freedomflight.jp/komagire/');

  const file = await pdfFile('手引き.pdf', 31);
  await page.getByTestId('print-file').setInputFiles(file);
  await expect(page.getByTestId('print-file-summary')).toHaveText('手引き.pdf・31 ページ');
  await expect(page.getByTestId('print-last')).toHaveValue('31');
  // One copy, 10 a job, one side: 4 jobs.
  await expect(page.getByTestId('print-summary')).toHaveText('4 ジョブ・本文 31 ページ・用紙 31 枚');

  // Komagire's README: 31 pages × 20 copies on both sides = 80 jobs, 620 pages and 20 blank backs, 320 sheets.
  await page.getByTestId('print-copies').fill('20');
  await page.getByTestId('print-duplex-long').check();
  await expect(page.getByTestId('print-summary')).toHaveText('80 ジョブ・本文 620 ページ＋空白 20 ページ・用紙 320 枚');
  await expect(page.getByTestId('print-job')).toHaveCount(80);
  await expect(page.getByTestId('print-dialog-note')).toContainText('部数 1');
  await expect(page.getByTestId('print-dialog-note')).toContainText('両面印刷（長辺とじ）');
  await expect(page.getByTestId('print-next')).toHaveText('ジョブ 1 を印刷');

  // The job goes to a frame out of sight as a PDF made in memory, and the next job is offered.
  await page.getByTestId('print-next').click();
  const frame = page.locator('iframe.print-frame');
  await expect(frame).toHaveAttribute('src', /^blob:/);
  await expect(page.getByTestId('print-next')).toHaveText('ジョブ 2 を印刷', { timeout: 20_000 });
  expect(await page.evaluate(() => (window as Window & { __prints?: number }).__prints)).toBe(1);
  await expect(page.getByTestId('print-job').nth(0)).toContainText('印刷画面を出した');
  await expect(page.getByTestId('print-error')).toHaveCount(0);
  // The repeated action stays on the keyboard: the button keeps the focus, and Enter prints the next job.
  await expect(page.getByTestId('print-next')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('print-next')).toHaveText('ジョブ 3 を印刷', { timeout: 20_000 });
  expect(await page.evaluate(() => (window as Window & { __prints?: number }).__prints)).toBe(2);
  await expect(page.getByTestId('print-next')).toBeFocused();

  // 保存: job 4 is page 31 and its blank back, named after the PDF.
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'ジョブ 4 をPDFで保存' }).click();
  const saved = await download;
  expect(saved.suggestedFilename()).toBe('手引き_04_1部目_p31-31+空白.pdf');
  const savedDoc = await PDFDocument.load(readFileSync((await saved.path())!));
  expect(savedDoc.getPageCount()).toBe(2);

  // The same PDF again after a reload: the same settings, and the run goes on from job 2.
  await page.reload();
  await page.getByTestId('print-file').setInputFiles(file);
  await expect(page.getByTestId('print-copies')).toHaveValue('20');
  await expect(page.getByTestId('print-duplex-long')).toBeChecked();
  await expect(page.getByTestId('print-next')).toHaveText('ジョブ 3 を印刷');
  await expect(page.getByTestId('print-resumed')).toContainText('ジョブ 3 から');
  // Other settings number the jobs differently: they start from the first, and 9 a job is 8 on both sides.
  await page.getByTestId('print-chunk').fill('9');
  await expect(page.getByTestId('print-summary')).toContainText('両面なので 8 ページずつにしました');
  await expect(page.getByTestId('print-next')).toHaveText('ジョブ 1 を印刷');
  await page.getByTestId('print-chunk').fill('10');
  await expect(page.getByTestId('print-next')).toHaveText('ジョブ 3 を印刷');
  await page.getByTestId('print-start-over').click();
  await expect(page.getByTestId('print-next')).toHaveText('ジョブ 1 を印刷');

  // A setting that cannot be printed says why, next to the settings.
  await page.getByTestId('print-duplex-short').check();
  await page.getByTestId('print-chunk').fill('1');
  await expect(page.getByTestId('print-plan-error')).toHaveText('両面印刷の分割ページ数は2以上にしてください。');
  await expect(page.getByTestId('print-next')).toHaveCount(0);

  expect(violations).toEqual([]);
  expect(uploads, 'the PDF is not sent anywhere').toEqual([]);
});

test('a file that is not a PDF says so, and the phone width has no sideways scroll', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 800 });
  await start(page);
  await page.goto('/#/print');
  await page.getByTestId('print-file').setInputFiles({ name: 'memo.pdf', mimeType: 'application/pdf', buffer: Buffer.from('not a pdf') });
  await expect(page.getByRole('alert')).toHaveText('PDFとして読めませんでした。ファイルが壊れていないか、PDFかどうかを確かめてください。');
  await page.getByTestId('print-file').setInputFiles(await pdfFile('長いファイル名の手引き書_最終版_2026年度医薬祭実行委員会.pdf', 12));
  await expect(page.getByTestId('print-job')).toHaveCount(2);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  const buttons = await page.getByTestId('print-jobs').getByRole('button').evaluateAll((els) => els.map((el) => el.getBoundingClientRect().height));
  for (const height of buttons) expect(height).toBeGreaterThanOrEqual(44);
});
