/**
 * The PDF of one job, made in this browser (印刷 › 小分け印刷, 2026-11-30). The PDF never leaves the device: it is
 * read from the chosen file, cut here, and handed to the browser's own PDF viewer to print.
 *
 * The pages are copied as they are (text and drawings stay sharp; the printer's dialog fits them to the paper),
 * unlike the Windows app, which draws each page as a picture for the Windows printer. pdf-lib is loaded only when
 * someone opens a PDF on this screen, so the rest of the app does not carry it.
 */

import type { PDFDocument as PdfDocument } from 'pdf-lib';
import { sourcePages, type PrintJob } from './plan.js';

export class SplitError extends Error {}

export interface OpenedPdf {
  pageCount: number;
  /** Makes the PDF of a section; the same section in another copy is the same file, so callers keep it. */
  section(firstPage: number, lastPage: number, blankBack: boolean): Promise<Uint8Array>;
}

const loadLib = () => import('pdf-lib');

export async function openPdf(bytes: ArrayBuffer | Uint8Array): Promise<OpenedPdf> {
  const { PDFDocument } = await loadLib();
  let source: PdfDocument;
  try {
    // Read even when protected, to say so: pdf-lib's own EncryptedPDFError is not an instanceof match (ES5 build).
    source = await PDFDocument.load(bytes, { updateMetadata: false, ignoreEncryption: true });
  } catch {
    throw new SplitError('PDFとして読めませんでした。ファイルが壊れていないか、PDFかどうかを確かめてください。');
  }
  if (source.isEncrypted) throw new SplitError('パスワードや編集の制限が付いたPDFは読めません。制限を外したPDFを保存してから選んでください。');
  const pageCount = source.getPageCount();
  if (pageCount < 1) throw new SplitError('ページの無いPDFです。');
  return {
    pageCount,
    async section(firstPage, lastPage, blankBack) {
      if (!(1 <= firstPage && firstPage <= lastPage && lastPage <= pageCount)) throw new SplitError('印刷範囲をPDFのページ数以内で指定してください。');
      const out = await PDFDocument.create({ updateMetadata: false });
      const indices = Array.from({ length: lastPage - firstPage + 1 }, (_, i) => firstPage - 1 + i);
      const pages = await out.copyPages(source, indices);
      for (const page of pages) out.addPage(page);
      if (blankBack) {
        // The back of the last sheet: the same size and turn as the page on its front.
        const front = pages[pages.length - 1]!;
        const { width, height } = front.getSize();
        out.addPage([width, height]).setRotation(front.getRotation());
      }
      return out.save();
    },
  };
}

/** The key of a job's file: jobs of different copies share it. */
export const sectionKey = (job: PrintJob) => `${job.firstPage}-${job.lastPage}-${job.blankBack ? 'b' : ''}`;

/** The file name a saved job gets: the PDF's name, the job's number and its pages. */
export function jobFileName(pdfName: string, job: PrintJob, jobCount: number): string {
  const base = pdfName.replace(/\.pdf$/i, '').replace(/[\\/:*?"<>|]+/g, '_').slice(0, 80) || 'document';
  const digits = String(jobCount).length;
  const blank = job.blankBack ? '+空白' : '';
  return `${base}_${String(job.number).padStart(digits, '0')}_${job.copy}部目_p${job.firstPage}-${job.lastPage}${blank}.pdf`;
}

export const describeJob = (job: PrintJob) =>
  `${job.copy}部目 ${job.firstPage === job.lastPage ? `${job.firstPage}ページ` : `${job.firstPage}〜${job.lastPage}ページ`}（${sourcePages(job)}ページ${job.blankBack ? '＋空白1' : ''}）`;
