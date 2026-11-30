import type { Page } from '@playwright/test';
import { PDFDocument } from 'pdf-lib';
import { expect, loginAs, resetSample, test } from './fixtures.js';

// 印刷 (2026-11-30) in the headless shell, which has no PDF viewer (print.spec.ts runs with one).

async function start(page: Page) {
  await resetSample(page);
  await loginAs(page, 'u-editor-a');
}

async function pdfFile(name: string, pages: number) {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pages; i++) doc.addPage([595, 842]);
  return { name, mimeType: 'application/pdf', buffer: Buffer.from(await doc.save()) };
}

// The headless shell has no PDF viewer: its frame never shows the PDF, as in a browser set to save PDFs. The screen
// says so after the wait, and the job is not counted as shown.
test('without a PDF viewer the screen says the print dialog did not open', async ({ page }) => {
  test.setTimeout(60_000);
  await page.setViewportSize({ width: 1280, height: 900 });
  await start(page);
  await page.goto('/#/print');
  await page.getByTestId('print-file').setInputFiles(await pdfFile('手引き.pdf', 12));
  await page.getByTestId('print-next').click();
  await expect(page.getByTestId('print-error')).toHaveText(/印刷画面が出ませんでした/, { timeout: 25_000 });
  await expect(page.getByTestId('print-next')).toHaveText('ジョブ 1 を印刷');
  await expect(page.getByTestId('print-next')).toBeEnabled();
});
