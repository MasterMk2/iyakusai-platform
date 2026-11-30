import { describe, expect, it } from 'vitest';
import { degrees, PDFDocument, PDFName, StandardFonts } from 'pdf-lib';
import { buildPlan } from '../../src/client/components/print/plan.js';
import { describeJob, jobFileName, openPdf, sectionKey, SplitError } from '../../src/client/components/print/split.js';

// 印刷 › 小分け印刷 (2026-11-30): the PDF of each job, made from the chosen file in the browser.
async function sample(pages: number, o: { rotateLast?: boolean } = {}) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 1; i <= pages; i++) {
    // A3 for the last page, A4 for the rest: the blank back follows the page on its front.
    const page = doc.addPage(i === pages ? [842, 1191] : [595, 842]);
    page.drawText(`page ${i}`, { x: 40, y: 40, size: 18, font });
    if (o.rotateLast && i === pages) page.setRotation(degrees(90));
  }
  return doc.save();
}

const texts = async (bytes: Uint8Array) => {
  const doc = await PDFDocument.load(bytes);
  return doc.getPages().map((p) => ({ size: [p.getWidth(), p.getHeight()], rotation: p.getRotation().angle }));
};

describe('print split', () => {
  it('cuts the sections of the plan, with a blank back of the same size and turn on an odd end', async () => {
    const pdf = await openPdf(await sample(11, { rotateLast: true }));
    expect(pdf.pageCount).toBe(11);
    const plan = buildPlan({ pageCount: 11, copies: 2, chunkSize: 10, duplex: 'long', order: 'copy', firstPage: 1, lastPage: null });
    expect(plan.jobs.map((j) => [j.firstPage, j.lastPage, j.blankBack])).toEqual([
      [1, 10, false],
      [11, 11, true],
      [1, 10, false],
      [11, 11, true],
    ]);
    const first = await texts(await pdf.section(1, 10, false));
    expect(first).toHaveLength(10);
    expect(first.every((p) => p.size[0] === 595 && p.size[1] === 842)).toBe(true);
    const last = await texts(await pdf.section(11, 11, true));
    expect(last).toEqual([
      { size: [842, 1191], rotation: 90 },
      { size: [842, 1191], rotation: 90 },
    ]);
    // The same section in the second copy is the same file.
    expect(sectionKey(plan.jobs[1]!)).toBe(sectionKey(plan.jobs[3]!));
    expect(sectionKey(plan.jobs[0]!)).not.toBe(sectionKey(plan.jobs[1]!));
  });

  it('keeps the pages in order', async () => {
    const pdf = await openPdf(await sample(25));
    const section = await PDFDocument.load(await pdf.section(11, 20, false));
    expect(section.getPageCount()).toBe(10);
    // The source's page 20 is the A4 page it was; page 25 (A3) is not in this section.
    expect(section.getPages().every((p) => p.getWidth() === 595)).toBe(true);
  });

  it('refuses a range outside the PDF', async () => {
    const pdf = await openPdf(await sample(3));
    await expect(pdf.section(2, 4, false)).rejects.toBeInstanceOf(SplitError);
    await expect(pdf.section(0, 1, false)).rejects.toBeInstanceOf(SplitError);
  });

  it('says what is wrong with a file that is not a PDF, or a protected one', async () => {
    await expect(openPdf(new TextEncoder().encode('not a pdf'))).rejects.toThrow(/PDFとして読めませんでした/);
    const doc = await PDFDocument.create();
    doc.addPage();
    doc.context.trailerInfo.Encrypt = doc.context.obj({ Filter: PDFName.of('Standard') });
    await expect(openPdf(await doc.save())).rejects.toThrow(/制限を外したPDF/);
  });

  it('names a saved job after the PDF, its number and its pages', () => {
    const plan = buildPlan({ pageCount: 31, copies: 20, chunkSize: 10, duplex: 'long', order: 'copy', firstPage: 1, lastPage: null });
    expect(jobFileName('手引き 2026.pdf', plan.jobs[3]!, plan.jobs.length)).toBe('手引き 2026_04_1部目_p31-31+空白.pdf');
    expect(jobFileName('a/b:c.PDF', plan.jobs[0]!, plan.jobs.length)).toBe('a_b_c_01_1部目_p1-10.pdf');
    expect(describeJob(plan.jobs[3]!)).toBe('1部目 31ページ（1ページ＋空白1）');
    expect(describeJob(plan.jobs[4]!)).toBe('2部目 1〜10ページ（10ページ）');
  });
});
