/**
 * How far a print run got, on this device (印刷 › 小分け印刷). Kept per file and settings, so that choosing the same
 * PDF again with the same settings goes on from the next job; other settings number the jobs differently and start
 * over. Only the numbers are kept, never the PDF. The last five runs are kept.
 */

const KEY = 'iy-print-progress';
const KEEP = 5;

export interface Progress {
  /** The job the 印刷 button offers next (1-based). */
  next: number;
  /** The jobs whose print dialog was shown. */
  shown: number[];
}

export interface ProgressFile {
  name: string;
  size: number;
  pdf: { pageCount: number };
}

export interface ProgressSettings {
  copies: string;
  chunk: string;
  duplex: string;
  order: string;
  first: string;
  last: string;
}

export const progressKey = (file: ProgressFile, s: ProgressSettings) =>
  [file.name, file.size, file.pdf.pageCount, s.copies.trim(), s.chunk.trim(), s.duplex, s.order, s.first.trim(), s.last.trim()].join('|');

function readAll(): Record<string, Progress> {
  try {
    const value = JSON.parse(localStorage.getItem(KEY) || '{}');
    return value && typeof value === 'object' ? (value as Record<string, Progress>) : {};
  } catch {
    return {};
  }
}

function writeAll(all: Record<string, Progress>) {
  try {
    localStorage.setItem(KEY, JSON.stringify(Object.fromEntries(Object.entries(all).slice(-KEEP))));
  } catch {
    // Private browsing or a full store: the run starts from the first job next time.
  }
}

export function loadProgress(key: string): Progress | null {
  const kept = readAll()[key];
  if (!kept || !Number.isInteger(kept.next) || kept.next < 1 || !Array.isArray(kept.shown)) return null;
  return { next: kept.next, shown: kept.shown.filter((n) => Number.isInteger(n) && n >= 1) };
}

export function saveProgress(key: string, progress: Progress) {
  const all = readAll();
  delete all[key];
  all[key] = progress;
  writeAll(all);
}

export function forgetProgress(key: string) {
  const all = readAll();
  delete all[key];
  writeAll(all);
}
