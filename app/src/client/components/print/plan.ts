/**
 * How a long PDF is cut into small print jobs (印刷 › 小分け印刷, 2026-11-30). A port of the planning of the
 * Windows app Komagire (こま切れ印刷, planning.py v0.1.1): the same jobs, in the same order, with the same checks.
 *
 * A copy always starts on the front of a fresh sheet: printed on both sides, a job holds an even number of pages,
 * and the last job of a copy that ends on an odd page gets a blank back.
 */

export type Duplex = 'simplex' | 'long' | 'short';
export type Order = 'copy' | 'chunk';

export interface PlanOptions {
  pageCount: number;
  copies: number;
  chunkSize: number;
  duplex: Duplex;
  order: Order;
  /** 1-based, inclusive. */
  firstPage: number;
  /** 1-based, inclusive; null for the last page of the PDF. */
  lastPage: number | null;
}

export interface PrintJob {
  /** 1-based, in the order the jobs are printed. */
  number: number;
  copy: number;
  /** 1-based section of the range. */
  chunk: number;
  firstPage: number;
  lastPage: number;
  blankBack: boolean;
}

export interface PrintPlan {
  options: PlanOptions;
  /** The pages per job actually used (an odd size is lowered by one for both sides). */
  effectiveChunk: number;
  jobs: PrintJob[];
  contentPages: number;
  blankPages: number;
  sheets: number;
}

/** Komagire's own ceiling. The screen holds a smaller one (MAX_SCREEN_JOBS in PrintView). */
export const MAX_JOBS = 100_000;

export class PlanError extends Error {}

const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 1;

export const sourcePages = (job: PrintJob) => job.lastPage - job.firstPage + 1;
export const jobPages = (job: PrintJob) => sourcePages(job) + (job.blankBack ? 1 : 0);

export function buildPlan(options: PlanOptions): PrintPlan {
  if (![options.pageCount, options.copies, options.chunkSize, options.firstPage].every(isCount)) {
    throw new PlanError('ページ数・部数・分割ページ数は1以上の整数にしてください。');
  }
  const last = options.lastPage ?? options.pageCount;
  if (!isCount(last) || !(options.firstPage <= last && last <= options.pageCount)) {
    throw new PlanError('印刷範囲をPDFのページ数以内で指定してください。');
  }
  let size = options.chunkSize;
  if (options.duplex !== 'simplex') {
    size -= size % 2;
    if (size < 2) throw new PlanError('両面印刷の分割ページ数は2以上にしてください。');
  }
  const chunks = Math.ceil((last - options.firstPage + 1) / size);
  if (chunks * options.copies > MAX_JOBS) throw new PlanError('ジョブ数は100,000以下にしてください。');

  const pairs: Array<[copy: number, chunk: number]> = [];
  if (options.order === 'copy') {
    for (let copy = 1; copy <= options.copies; copy++) for (let chunk = 0; chunk < chunks; chunk++) pairs.push([copy, chunk]);
  } else {
    for (let chunk = 0; chunk < chunks; chunk++) for (let copy = 1; copy <= options.copies; copy++) pairs.push([copy, chunk]);
  }
  const jobs = pairs.map(([copy, chunk], i): PrintJob => {
    const first = options.firstPage + chunk * size;
    const end = Math.min(first + size - 1, last);
    return { number: i + 1, copy, chunk: chunk + 1, firstPage: first, lastPage: end, blankBack: options.duplex !== 'simplex' && (end - first + 1) % 2 === 1 };
  });
  const contentPages = jobs.reduce((sum, job) => sum + sourcePages(job), 0);
  const blankPages = jobs.filter((job) => job.blankBack).length;
  const sheets = options.duplex === 'simplex' ? contentPages : jobs.reduce((sum, job) => sum + jobPages(job) / 2, 0);
  return { options, effectiveChunk: size, jobs, contentPages, blankPages, sheets };
}
