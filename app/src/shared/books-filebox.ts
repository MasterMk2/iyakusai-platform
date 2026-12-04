import { BOOKS_LIMITS, BooksValidationError, type ReceiptType } from './books.js';

// 証憑 (2026-12-04, freee会計 の「ファイルボックス」に寄せる): receipts and bills put in first and attached to the books
// later. A file is kept as a receipt of owner 'box' (store.ts) with a row of its own (filebox_items: its number, what it
// is, its day, amount and partner, a memo); attaching it moves the receipt to a journal (版 '1') or a transaction (版
// '2'), and taking it off there brings it back. Nothing is deleted: a file not for the books is set aside (対象外).
// Switched on one by one (FILEBOX_FEATURE, off by default).

export const FILEBOX_FEATURE = 'filebox';
export const FILEBOX_ID = /^fb_[0-9a-f]{16}$/;

export const FILEBOX_KINDS = ['receipt', 'invoice', 'quote', 'other'] as const;
export type FileboxKind = (typeof FILEBOX_KINDS)[number];
export const FILEBOX_KIND_LABELS: Record<FileboxKind, string> = { receipt: '領収書・レシート', invoice: '請求書', quote: '見積書・納品書', other: 'その他' };

/** 未処理 (in the box), 添付済み (on a journal or a transaction), 対象外 (set aside, or taken off the books by an older version). */
export const FILEBOX_STATES = ['open', 'attached', 'ignored'] as const;
export type FileboxState = (typeof FILEBOX_STATES)[number];
export const FILEBOX_STATE_LABELS: Record<FileboxState, string> = { open: '未処理', attached: '添付済み', ignored: '対象外' };
export type FileboxFilter = FileboxState | 'all';

export const FILEBOX_LIMITS = {
  partner: 60,
  memo: 200,
  /** The small picture sent with a photo, for the list (the screen makes it at about 480px). */
  thumbBytes: 256 * 1024,
  thumbPx: 480,
  /** The list's page (a grid of 4 × 6 on a wide screen). */
  pageSize: 24,
  /** The candidates offered to attach to. */
  candidates: 20,
  query: 60,
} as const;

/** What a person writes about a file (all optional: it can be put in first and described later). */
export interface FileboxFields {
  kind: FileboxKind | null;
  /** The day on the paper (YYYY-MM-DD). */
  docDate: string | null;
  amountYen: number | null;
  partner: string;
  memo: string;
}

export interface FileboxTarget {
  kind: 'journal' | 'tx';
  id: string;
}

/** What a file is attached to, as the screen shows it. */
export interface FileboxAttachedView extends FileboxTarget {
  number: string;
  date: string;
  amountYen: number;
  counterparty: string;
  memo: string;
}

export interface FileboxItemView extends FileboxFields {
  id: string;
  /** No. 1, 2…: the order the files came in (all years). */
  no: number;
  state: FileboxState;
  /** 対象外 because the receipt was taken off the books by an earlier version of the app (not set aside here). */
  removedFromBooks: boolean;
  file: { id: string; name: string; type: ReceiptType; bytes: number };
  /**
   * The small picture for the list, when a screen made one (a photo; a PDF's first page since 2026-12-05); otherwise
   * the list shows a photo itself, or the PDF mark.
   */
  thumbUrl: string | null;
  uploadedAt: string;
  uploadedByName: string;
  attached: FileboxAttachedView | null;
  ignoredAt: string | null;
  ignoredByName: string | null;
  /** What this person may do with it (the server checks each request again). */
  canEdit: boolean;
  canIgnore: boolean;
  canAttach: boolean;
  /** The file itself can be opened by this member (once attached it is the books', for 会計を見る). */
  canOpenFile: boolean;
  /** A PDF without its small picture, that this member's screen draws and fills in (PUT …/thumb). */
  canFillThumb: boolean;
  version: number;
}

export interface FileboxList {
  items: FileboxItemView[];
  counts: Record<FileboxFilter, number>;
  /** The rows of the chosen filter (for the pages). */
  total: number;
  page: number;
  pageSize: number;
  /** Which book the files are attached to: journals (版 '1') or transactions (版 '2'). */
  bookMode: '1' | '2';
  canAttach: boolean;
  /** 証憑を入れる. */
  canUpload: boolean;
  /** Only the files this member put in are listed (no 会計を見る). */
  onlyOwn: boolean;
}

export interface FileboxItemResponse {
  item: FileboxItemView;
}

export interface FileboxCandidate extends FileboxAttachedView {
  accountTitle: string | null;
  receipts: number;
  /** Already at the limit of receipts (BOOKS_LIMITS.receipts). */
  full: boolean;
}

export interface FileboxCandidates {
  candidates: FileboxCandidate[];
  /** How they were chosen, in words ("同じ金額" / "検索" / "近い日付"). */
  basis: 'amount' | 'query' | 'recent';
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** The fields of a file as sent by a screen; BooksValidationError names the field that is wrong. */
export function validateFileboxFields(input: unknown): FileboxFields {
  const o = (input ?? {}) as Record<string, unknown>;
  const text = (key: string, max: number, label: string): string => {
    const v = o[key];
    if (v === undefined || v === null) return '';
    if (typeof v !== 'string') throw new BooksValidationError(key, `${label}の形が違います。`);
    const t = v.normalize('NFC').replace(/\s+/g, ' ').trim();
    if (t.length > max) throw new BooksValidationError(key, `${label}は ${max} 文字までです。`);
    return t;
  };
  const kind = o.kind === null || o.kind === undefined || o.kind === '' ? null : o.kind;
  if (kind !== null && !FILEBOX_KINDS.includes(kind as FileboxKind)) throw new BooksValidationError('kind', '種類を選び直してください。');
  const docDate = o.docDate === null || o.docDate === undefined || o.docDate === '' ? null : o.docDate;
  if (docDate !== null && (typeof docDate !== 'string' || !DAY.test(docDate) || Number.isNaN(Date.parse(`${docDate}T00:00:00Z`)))) throw new BooksValidationError('docDate', '日付を選び直してください。');
  const amount = o.amountYen === null || o.amountYen === undefined || o.amountYen === '' ? null : o.amountYen;
  if (amount !== null && (typeof amount !== 'number' || !Number.isInteger(amount) || amount < 1 || amount > BOOKS_LIMITS.amountMax)) throw new BooksValidationError('amountYen', '金額は 1 円以上の整数で入れてください。');
  return { kind: kind as FileboxKind | null, docDate: docDate as string | null, amountYen: amount as number | null, partner: text('partner', FILEBOX_LIMITS.partner, '取引先'), memo: text('memo', FILEBOX_LIMITS.memo, 'メモ') };
}
