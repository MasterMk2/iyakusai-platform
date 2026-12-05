import multipart from '@fastify/multipart';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { BOOKS_LIMITS, JOURNAL_ID, receiptName, sniffReceiptType } from '../../../shared/books.js';
import {
  FILEBOX_FEATURE,
  FILEBOX_ID,
  FILEBOX_LIMITS,
  FILEBOX_STATES,
  validateFileboxFields,
  type FileboxAttachedView,
  type FileboxCandidate,
  type FileboxCandidates,
  type FileboxFilter,
  type FileboxItemView,
  type FileboxList,
  type FileboxTarget,
} from '../../../shared/books-filebox.js';
import type { BooksHistoryView } from '../../../shared/books.js';
import { DomainError, notFound, type User } from '../../domain/types.js';
import type { BooksRouteContext } from '../context.js';
import { bookMode } from '../ledger/mode.js';
import { LedgerStore } from '../ledger/store.js';
import { journalViews } from '../views.js';
import { registerFileboxIngestRoutes } from './ingest-routes.js';
import { fileboxStore, FileboxRefused, type FileboxRefusal, type FileboxRow } from './store.js';

// 証憑 (2026-12-04, freee会計 の「ファイルボックス」に寄せる) at /api/books/filebox, switched on one by one
// (FILEBOX_FEATURE, off by default: 404).
// - 証憑を入れる (accounting.filebox, a permission of its own since 2026-12-04, the chair's decision) puts files in (a
//   photo or a PDF, one a request). 会計を見る sees every file; a member with 証憑を入れる only sees the files they put
//   in. What a file is (種類・日付・金額・取引先・メモ) can be written later, by whoever put it in (while it is not
//   attached) or by 会計の確定.
// - 会計の確定 attaches a file to a journal (版 '1') or a transaction (版 '2'), takes it off again, and sets files
//   aside (対象外); whoever put a file in may set their own aside too. Nothing is deleted.
// - A receipt taken off a journal or a transaction on the books' screens goes back to the box (routes.ts).

const REFUSALS: Record<FileboxRefusal, { code: 'conflict' | 'validation'; message: string }> = {
  version: { code: 'conflict', message: 'ほかの人がこの証憑を先に変えました。画面を読み直してから、もう一度してください。' },
  not_open: { code: 'conflict', message: 'この証憑は未処理ではありません（添付済みか対象外です）。画面を読み直してください。' },
  not_attached: { code: 'conflict', message: 'この証憑は添付されていません。画面を読み直してください。' },
  not_ignored: { code: 'conflict', message: 'この証憑は対象外ではありません。画面を読み直してください。' },
  attached_elsewhere: { code: 'conflict', message: 'この証憑はもうほかの仕訳・取引に添付されています。画面を読み直してください。' },
  target_missing: { code: 'validation', message: '添付する先の仕訳・取引が見つかりません。選び直してください。' },
  target_voided: { code: 'validation', message: '取り消された仕訳・取引には添付できません。選び直してください。' },
  wrong_book: { code: 'conflict', message: '帳簿が切り替わりました（仕訳と取引）。画面を読み直してから選び直してください。' },
  target_full: { code: 'validation', message: `この仕訳・取引には領収書がもう ${BOOKS_LIMITS.receipts} 枚付いています。ほかの領収書を外すか、別の先を選んでください。` },
};

const TX_ID = /^tx_[0-9a-f]{16}$/;
const fileboxParams = z.strictObject({ fileboxId: z.string().regex(FILEBOX_ID) });
const version = z.number().int().min(1);
const filterQuery = z.enum(['all', ...FILEBOX_STATES]).default('open');
const target = z.discriminatedUnion('kind', [z.strictObject({ kind: z.literal('journal'), id: z.string().regex(JOURNAL_ID) }), z.strictObject({ kind: z.literal('tx'), id: z.string().regex(TX_ID) })]);

const fold = (text: string) => text.normalize('NFKC').toLowerCase();

export function registerFileboxRoutes(app: FastifyInstance, ctx: BooksRouteContext): void {
  const { deps, store } = ctx;
  const files = fileboxStore(store);

  ctx.addHistoryText((h) => {
    const s = (k: string) => (typeof h.detail?.[k] === 'string' ? (h.detail[k] as string) : '');
    switch (h.action) {
      case 'filebox_updated':
        return '内容を直しました';
      case 'filebox_ignored':
        return '対象外にしました';
      case 'filebox_restored':
        return '未処理に戻しました';
      case 'filebox_attached':
        return `${s('number')} に添付しました`;
      case 'filebox_detached':
        return `${s('number')} から外して、未処理に戻しました`;
      default:
        return null;
    }
  });
  ctx.addSummaryCount(FILEBOX_FEATURE, () => (ctx.featureOn(FILEBOX_FEATURE) ? files.counts().open : 0));

  /** 会計を見る or 証憑を入れる, while the part is switched on. */
  const viewer = (request: FastifyRequest): User => {
    const user = ctx.member(request);
    if (!ctx.can(user, 'accounting.view') && !ctx.can(user, 'accounting.filebox')) throw new DomainError('forbidden', '証憑を見る権限がありません。権限管理者に「証憑を入れる」か「会計を見る」の権限を依頼してください。');
    ctx.requireFeature(FILEBOX_FEATURE);
    return user;
  };
  /** 証憑を入れる. */
  const uploader = (request: FastifyRequest): User => {
    const user = ctx.member(request);
    if (!ctx.can(user, 'accounting.filebox')) throw new DomainError('forbidden', '証憑を入れる権限がありません。権限管理者に「証憑を入れる」の権限を依頼してください。');
    ctx.requireFeature(FILEBOX_FEATURE);
    return user;
  };
  /** Every file for 会計を見る; the member's own otherwise. */
  const onlyOwn = (user: User): string | null => (ctx.can(user, 'accounting.view') ? null : user.id);
  const editor = (request: FastifyRequest): User => {
    const user = ctx.editor(request);
    ctx.requireFeature(FILEBOX_FEATURE);
    return user;
  };
  const refusing = <T>(fn: () => T): T => {
    try {
      return ctx.checked(fn);
    } catch (err) {
      if (err instanceof FileboxRefused) throw new DomainError(REFUSALS[err.reason].code, REFUSALS[err.reason].message);
      throw err;
    }
  };

  const confirms = (user: User) => ctx.can(user, 'accounting.confirm');
  const ownOpen = (user: User, row: FileboxRow) => row.created_by === user.id && row.state !== 'attached';
  const mayEdit = (user: User, row: FileboxRow) => confirms(user) || ownOpen(user, row);

  const attachedOf = (row: FileboxRow): FileboxAttachedView | null => {
    if (row.state !== 'attached') return null;
    if (row.owner_kind === 'journal') {
      const j = store.journal(row.owner_id);
      if (!j) return null;
      const v = journalViews(store, ctx.books(), [j])[0]!;
      return { kind: 'journal', id: j.id, number: v.number, date: v.date, amountYen: v.amountYen, counterparty: v.counterparty, memo: v.memo };
    }
    if (row.owner_kind === 'tx') {
      const t = LedgerStore.of(store).tx(row.owner_id);
      if (!t) return null;
      return { kind: 'tx', id: t.id, number: t.number, date: t.date, amountYen: t.amountYen, counterparty: t.counterparty, memo: t.memo };
    }
    return null;
  };

  const itemFields = (row: FileboxRow) => ({
    id: row.id,
    no: row.no,
    state: row.state,
    removedFromBooks: row.file_removed_at !== null,
    kind: row.kind,
    docDate: row.doc_date,
    amountYen: row.amount_yen,
    partner: row.partner,
    memo: row.memo,
    file: { id: row.receipt_id, name: row.file_name, type: row.file_type, bytes: row.file_bytes },
    thumbUrl: row.thumb_type ? `/api/books/filebox/${row.id}/thumb` : null,
    uploadedAt: row.created_at,
    uploadedByName: ctx.nameOf(row.created_by),
    attached: attachedOf(row),
    ignoredAt: row.ignored_at,
    ignoredByName: row.ignored_by ? ctx.nameOf(row.ignored_by) : null,
    version: row.version,
  });

  // The file itself: once attached it is the books' (会計を見る).
  const mayOpenFile = (user: User, row: FileboxRow) => ctx.can(user, 'accounting.view') || (row.created_by === user.id && row.owner_kind === 'box');
  // The small picture of a PDF that has none (2026-12-05), drawn by the screen of someone who may open the file and
  // may write in the box (証憑を入れる or 会計の確定). Only those screens draw it: a viewer's phone does not fetch every PDF.
  const mayFillThumb = (user: User, row: FileboxRow) => row.file_type === 'application/pdf' && row.thumb_type === null && mayOpenFile(user, row) && (ctx.can(user, 'accounting.filebox') || confirms(user));

  const view = (row: FileboxRow, user: User): FileboxItemView => ({
    ...itemFields(row),
    canEdit: mayEdit(user, row),
    canIgnore: row.state === 'open' ? mayEdit(user, row) : row.state === 'ignored' ? confirms(user) || row.created_by === user.id : false,
    canAttach: confirms(user) && row.state === 'open',
    canOpenFile: mayOpenFile(user, row),
    canFillThumb: mayFillThumb(user, row),
  });

  /** A file this member may see (another member's file is 404 without 会計を見る). */
  const rowOr404 = (id: string, user: User): FileboxRow => {
    const row = files.item(id);
    if (!row) throw notFound();
    const own = onlyOwn(user);
    if (own && row.created_by !== own) throw notFound();
    return row;
  };

  app.get('/api/books/filebox', async (request): Promise<FileboxList> => {
    const user = viewer(request);
    const q = deps.parse(z.strictObject({ state: filterQuery, page: z.coerce.number().int().min(1).max(10_000).default(1) }), request.query);
    const own = onlyOwn(user);
    const counts = files.counts(own);
    const total = counts[q.state];
    const pageSize = FILEBOX_LIMITS.pageSize;
    const last = Math.max(1, Math.ceil(total / pageSize));
    const page = Math.min(q.page, last);
    return {
      items: files.list(q.state, (page - 1) * pageSize, pageSize, own).map((r) => view(r, user)),
      counts,
      total,
      page,
      pageSize,
      bookMode: bookMode(store) === 'ledger' ? '2' : '1',
      canAttach: confirms(user),
      canUpload: ctx.can(user, 'accounting.filebox'),
      onlyOwn: own !== null,
    };
  });

  app.get('/api/books/filebox/:fileboxId', async (request): Promise<{ item: FileboxItemView; previous: string | null; next: string | null; history: BooksHistoryView[] }> => {
    const user = viewer(request);
    const { fileboxId } = deps.parse(fileboxParams, request.params);
    const q = deps.parse(z.strictObject({ state: filterQuery }), request.query);
    const row = rowOr404(fileboxId, user);
    const around = files.around(fileboxId, q.state as FileboxFilter, onlyOwn(user));
    return { item: view(row, user), ...around, history: store.history('box', fileboxId).map((h) => ctx.historyView(h)) };
  });

  void app.register(async (scope) => {
    // The file, and the small picture the screen made of a photo (thumb, optional).
    await scope.register(multipart, { limits: { fileSize: BOOKS_LIMITS.receiptBytes, files: 2, fields: 0, parts: 2 } });
    scope.post('/api/books/filebox', { bodyLimit: BOOKS_LIMITS.receiptBytes + FILEBOX_LIMITS.thumbBytes + 64 * 1024 }, async (request, reply) => {
      const user = uploader(request);
      if (!request.isMultipart()) throw new DomainError('validation', 'multipart/form-data の形式で送ってください。');
      let file: { name: string; data: Buffer } | null = null;
      let thumbData: Buffer | null = null;
      try {
        for await (const part of request.parts()) {
          if (part.type !== 'file') continue;
          if (part.fieldname === 'thumb' && !thumbData) thumbData = await part.toBuffer();
          else if (part.fieldname !== 'thumb' && !file) file = { name: part.filename ?? '', data: await part.toBuffer() };
          else await part.toBuffer();
        }
      } catch (err) {
        const code = (err as { code?: unknown } | null)?.code;
        if (code === 'FST_REQ_FILE_TOO_LARGE' || code === 'FST_FILES_LIMIT' || code === 'FST_PARTS_LIMIT') throw new DomainError('validation', `ファイルが大きすぎます（${BOOKS_LIMITS.receiptBytes / 1024 / 1024} MB まで）。`, { field: 'file' });
        throw new DomainError('validation', 'ファイルを読み取れませんでした。もう一度選んでください。', { field: 'file' });
      }
      if (!file || file.data.length === 0) throw new DomainError('validation', 'ファイルを選んでください。', { field: 'file' });
      const type = sniffReceiptType(file.data);
      if (!type) throw new DomainError('validation', '証憑は写真（JPEG・PNG・WebP）か PDF にしてください。', { field: 'file' });
      let thumb: { data: Buffer; type: string } | null = null;
      if (thumbData && thumbData.length > 0) {
        const thumbType = sniffReceiptType(thumbData);
        if (!thumbType || thumbType === 'application/pdf' || thumbData.length > FILEBOX_LIMITS.thumbBytes) throw new DomainError('validation', '一覧用の小さい画像が読み取れませんでした。もう一度入れてください。', { field: 'file' });
        thumb = { data: thumbData, type: thumbType };
      }
      const row = refusing(() => files.add({ name: receiptName(file.name, type), type, data: file.data }, null, user.id, deps.clock(), thumb));
      ctx.changed();
      return reply.code(201).send({ item: view(row, user) });
    });

    // The small picture of a PDF put in before the screens drew one (2026-12-05), or by the import API: filled in
    // once, where there is none, by a screen that drew the first page. Not a change of what the file is: no history,
    // no version, nothing for the master sheet. Another screen that filled it first wins ({ filled: false }).
    scope.put('/api/books/filebox/:fileboxId/thumb', { bodyLimit: FILEBOX_LIMITS.thumbBytes + 64 * 1024 }, async (request) => {
      const user = viewer(request);
      const { fileboxId } = deps.parse(fileboxParams, request.params);
      const row = rowOr404(fileboxId, user);
      if (!mayOpenFile(user, row) || !(ctx.can(user, 'accounting.filebox') || confirms(user))) throw new DomainError('forbidden', '一覧用の小さい画像を付けられるのは、このファイルを開けて「証憑を入れる」か「会計の確定」の権限がある人です。');
      if (row.file_type !== 'application/pdf') throw new DomainError('validation', '一覧用の小さい画像をあとから付けられるのは PDF だけです。');
      if (!request.isMultipart()) throw new DomainError('validation', 'multipart/form-data の形式で送ってください。');
      let data: Buffer | null = null;
      try {
        for await (const part of request.parts()) {
          if (part.type !== 'file') continue;
          if (part.fieldname === 'thumb' && !data) data = await part.toBuffer();
          else await part.toBuffer();
        }
      } catch {
        throw new DomainError('validation', '一覧用の小さい画像が読み取れませんでした。', { field: 'thumb' });
      }
      const type = data && data.length > 0 ? sniffReceiptType(data) : null;
      if (!data || !type || type === 'application/pdf' || data.length > FILEBOX_LIMITS.thumbBytes) throw new DomainError('validation', '一覧用の小さい画像が読み取れませんでした。', { field: 'thumb' });
      const filled = files.fillThumb(fileboxId, { data, type });
      return { filled, item: view(files.item(fileboxId)!, user) };
    });
  });

  /** The list's small picture (about 30 KB). Every API answer is no-store (http/app.ts); that stays as it is. */
  app.get('/api/books/filebox/:fileboxId/thumb', async (request, reply: FastifyReply) => {
    const user = viewer(request);
    const { fileboxId } = deps.parse(fileboxParams, request.params);
    rowOr404(fileboxId, user);
    const thumb = files.thumbOf(fileboxId);
    if (!thumb) throw notFound();
    reply.header('Content-Type', thumb.type);
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Content-Security-Policy', "default-src 'none'; sandbox");
    return reply.send(thumb.data);
  });

  app.put('/api/books/filebox/:fileboxId', async (request) => {
    const user = viewer(request);
    const { fileboxId } = deps.parse(fileboxParams, request.params);
    const body = deps.parse(z.strictObject({ expectedVersion: version, fields: z.unknown() }), request.body);
    const row = rowOr404(fileboxId, user);
    if (!mayEdit(user, row)) throw new DomainError('forbidden', '添付済みの証憑と、ほかの人が入れた証憑を直せるのは「会計の確定」の権限がある人です。');
    const fields = refusing(() => validateFileboxFields(body.fields));
    const saved = refusing(() => files.update(fileboxId, body.expectedVersion, fields, user.id, deps.clock()));
    if (!saved) throw notFound();
    ctx.changed();
    return { item: view(saved, user) };
  });

  app.post('/api/books/filebox/:fileboxId/ignore', async (request) => {
    const user = viewer(request);
    const { fileboxId } = deps.parse(fileboxParams, request.params);
    const body = deps.parse(z.strictObject({ expectedVersion: version }), request.body);
    const row = rowOr404(fileboxId, user);
    if (!mayEdit(user, row)) throw new DomainError('forbidden', 'ほかの人が入れた証憑を対象外にできるのは「会計の確定」の権限がある人です。');
    const saved = refusing(() => files.ignore(fileboxId, body.expectedVersion, user.id, deps.clock()));
    if (!saved) throw notFound();
    ctx.changed();
    return { item: view(saved, user) };
  });

  app.post('/api/books/filebox/:fileboxId/restore', async (request) => {
    const user = viewer(request);
    const { fileboxId } = deps.parse(fileboxParams, request.params);
    const body = deps.parse(z.strictObject({ expectedVersion: version }), request.body);
    const row = rowOr404(fileboxId, user);
    if (!confirms(user) && row.created_by !== user.id) throw new DomainError('forbidden', 'ほかの人が入れた証憑を未処理に戻せるのは「会計の確定」の権限がある人です。');
    const saved = refusing(() => files.restore(fileboxId, body.expectedVersion, user.id, deps.clock()));
    if (!saved) throw notFound();
    ctx.changed();
    return { item: view(saved, user) };
  });

  /**
   * What a file may be attached to, in the book in use: the same amount first (or what the search names), the days
   * nearest the file's day first. Journals and transactions taken back are left out.
   */
  app.get('/api/books/filebox/:fileboxId/candidates', async (request): Promise<FileboxCandidates> => {
    editor(request);
    const { fileboxId } = deps.parse(fileboxParams, request.params);
    const q = deps.parse(z.strictObject({ q: z.string().max(FILEBOX_LIMITS.query).optional() }), request.query);
    return candidatesFor(rowOr404(fileboxId, ctx.editor(request)), q.q);
  });

  /**
   * What a file may be attached to, in the book in use: the same amount first (or what the search names), the days
   * nearest the file's day first. Journals and transactions taken back are left out.
   */
  function candidatesFor(row: FileboxRow, query: string | undefined): FileboxCandidates {
    const day = row.doc_date ?? ctx.today();
    const year = ctx.yearOf(day);
    const titles = new Map(ctx.accountViews().map((a) => [a.id, a.title]));
    let all: FileboxCandidate[];
    if (bookMode(store) === 'journals') {
      all = journalViews(store, ctx.books(), store.journalsOfYear(year, false)).map((v) => ({
        kind: 'journal',
        id: v.id,
        number: v.number,
        date: v.date,
        amountYen: v.amountYen,
        counterparty: v.counterparty,
        memo: v.memo,
        accountTitle: v.accountTitle,
        receipts: v.receipts.length,
        full: v.receipts.length >= BOOKS_LIMITS.receipts,
      }));
    } else {
      const ledger = LedgerStore.of(store);
      all = ledger.txs('fiscal_year=? AND voided=0', year).map((t) => {
        const n = store.receipts('tx', t.id).length;
        return { kind: 'tx', id: t.id, number: t.number, date: t.date, amountYen: t.amountYen, counterparty: t.counterparty, memo: t.memo, accountTitle: t.categoryId ? (titles.get(t.categoryId) ?? null) : null, receipts: n, full: n >= BOOKS_LIMITS.receipts };
      });
    }
    const words = fold(query?.trim() ?? '');
    let basis: FileboxCandidates['basis'] = 'recent';
    let chosen = all;
    if (words) {
      basis = 'query';
      chosen = all.filter((c) => fold(`${c.number} ${c.counterparty} ${c.memo} ${c.accountTitle ?? ''} ${c.amountYen}`).includes(words));
    } else if (row.amount_yen !== null) {
      const same = all.filter((c) => c.amountYen === row.amount_yen);
      if (same.length > 0) {
        basis = 'amount';
        chosen = same;
      }
    }
    const distance = (d: string) => Math.abs(Date.parse(`${d}T00:00:00Z`) - Date.parse(`${day}T00:00:00Z`));
    chosen = [...chosen].sort((a, b) => distance(a.date) - distance(b.date) || b.number.localeCompare(a.number));
    return { candidates: chosen.slice(0, FILEBOX_LIMITS.candidates), basis };
  }

  app.post('/api/books/filebox/:fileboxId/attach', async (request) => {
    const user = editor(request);
    const { fileboxId } = deps.parse(fileboxParams, request.params);
    const body = deps.parse(z.strictObject({ expectedVersion: version, target }), request.body);
    const saved = refusing(() => files.attach(fileboxId, body.expectedVersion, body.target as FileboxTarget, user.id, deps.clock()));
    if (!saved) throw notFound();
    ctx.changed();
    return { item: view(saved, user) };
  });

  app.post('/api/books/filebox/:fileboxId/detach', async (request) => {
    const user = editor(request);
    const { fileboxId } = deps.parse(fileboxParams, request.params);
    const body = deps.parse(z.strictObject({ expectedVersion: version }), request.body);
    const saved = refusing(() => files.detach(fileboxId, body.expectedVersion, user.id, deps.clock()));
    if (!saved) throw notFound();
    ctx.changed();
    return { item: view(saved, user) };
  });

  registerFileboxIngestRoutes(app, ctx, { files, itemFields, view, mayEdit, candidatesFor, refusing });
}

/** Whether a member may open a file in the box: 会計を見る, or 証憑を入れる for the files they put in. */
export function canReadFileboxReceipt(ctx: BooksRouteContext, user: User, fileboxId: string): boolean {
  if (ctx.can(user, 'accounting.view')) return true;
  if (!ctx.can(user, 'accounting.filebox')) return false;
  return fileboxStore(ctx.store).item(fileboxId)?.created_by === user.id;
}

/**
 * A receipt taken off a journal or a transaction on the books' screens: one that came from the box goes back to it
 * (未処理) instead of being marked removed. Returns false for a receipt that did not come from the box.
 */
export function returnToFilebox(ctx: BooksRouteContext, receiptId: string, actor: string): boolean {
  const files = fileboxStore(ctx.store);
  const row = files.itemOfReceipt(receiptId);
  if (!row || row.state !== 'attached') return false;
  files.detach(row.id, null, actor, ctx.deps.clock());
  return true;
}
