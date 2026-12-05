import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ACCOUNT_ID, accountTitle, BOOKS_LIMITS, yen } from '../../../shared/books.js';
import { ITEM_KIND_LABELS, LEDGER_LIMITS, TX_ID, TX_KIND_LABELS, TX_KINDS, TX_SOURCE_LABELS, TX_SOURCES, type Tx, type TxInput, type TxKind, type TxSource } from '../../../shared/books-ledger.js';
import {
  ITEM_OWNER_LABELS,
  type TxChangeView,
  type TxDetailResponse,
  type TxItemView,
  type TxLinkView,
  type TxListResponse,
  type TxRevisionView,
  type TxView,
} from '../../../shared/books-ledger-tx.js';
import { compareDepartments } from '../../../shared/departments.js';
import { notFound } from '../../domain/types.js';
import type { BooksRouteContext } from '../context.js';
import { bookMode, createTx, LedgerRefused, LedgerStore, recategorizeTx, restoreTx, txList, updateTx, voidTx, type RevisionRow } from '../ledger/index.js';
import { receiptView, type Books } from '../views.js';

// The books screen after the switch (帳簿・記帳 on the single-entry book, 版 '2', 担当 P1-4, 2026-12-04). The list of
// transactions (by 発生日's year, with a search and filters), one transaction with its revisions, the item it paid
// and its statement line, and the entry: 収入・支出・移動・付け替え made by hand (source 手入力), 直す・取り消す・取り消し
// を戻す (with a reason and the version), and 科目を直す for a transaction of any source.
// - 会計を見る reads, 会計の確定 writes; then the book's version: while it is '1' (the double-entry journals, until the
//   switch) every route answers 409 ledger_inactive, as the writes would.
// - Writes go through ledger/write.ts only (by 'manual'), lists come from ledger/read.ts (txList).
// The design: _目録/設計/会計機能の拡張_20261203/版2の画面の入口_v1.md.

/**
 * Where a transaction is changed when not here: the feature that made it (ledger/write.ts, mayChange, which is not
 * exported: books-p1tx-routes.test.ts checks this table against the writes for every source). This screen (by 'manual')
 * changes what it made, what the switch converted (移行) and what came from 弥生; 科目を直す is for any of them.
 */
const CHANGED_ELSEWHERE: Record<TxSource, string | null> = {
  manual: null,
  migration: null,
  yayoi: null,
  statement: '明細から作った取引です。直す・取り消すのは明細の画面です（科目はここで直せます）。',
  payments: '入金確認から記帳した取引です。直す・取り消すのは入金確認の画面です（科目はここで直せます）。',
  claim: '立替精算の返金でできた取引です。直す・取り消すのは立替精算の画面です（科目はここで直せます）。',
  cash: '現金出納帳で入れた取引です。直す・取り消すのは現金出納帳の画面です（科目はここで直せます）。',
  purchase: '購入申請から来た取引です。直す・取り消すのは購入申請の画面です（科目はここで直せます）。',
};

const LINE_KIND_LABELS: Record<TxLinkView['lineKind'], string> = { statement: '口座の明細', payments_deposit: '入金確認の入金' };

const ACTION_LABELS: Record<string, string> = {
  created: '記帳しました',
  updated: '直しました',
  recategorized: '科目を直しました',
  voided: '取り消しました',
  restored: '取り消しを戻しました',
};

const txParams = z.strictObject({ txId: z.string().regex(TX_ID) });
const clientToken = z.string().regex(/^[A-Za-z0-9_-]{16,64}$/);
const version = z.number().int().min(1);
/** The reason is checked by the writes (required, one line, 200 characters): a longer text is still a 422 there. */
const reason = z.string().max(LEDGER_LIMITS.reason * 2).optional();
const accountRef = z.string().regex(ACCOUNT_ID);

const listQuery = z.strictObject({
  fiscalYear: z.coerce.number().int().min(BOOKS_LIMITS.fiscalYearMin).max(BOOKS_LIMITS.fiscalYearMax).optional(),
  kind: z.enum(TX_KINDS).optional(),
  accountId: accountRef.optional(),
  categoryId: accountRef.optional(),
  department: z.string().max(BOOKS_LIMITS.department).optional(),
  source: z.enum(TX_SOURCES).optional(),
  q: z.string().max(100).optional(),
  voided: z.enum(['0', '1']).optional(),
});

/**
 * The entry form's fields (TxDraft). Each is checked by the write (validateTxInput: the fields of another kind, the
 * form of a day or an amount, 422 with the field); the source is always 手入力 here.
 */
const draft = z.strictObject({
  kind: z.unknown(),
  date: z.unknown(),
  accrualDate: z.unknown().optional(),
  amountYen: z.unknown(),
  accountId: z.unknown().optional(),
  toAccountId: z.unknown().optional(),
  categoryId: z.unknown().optional(),
  toCategoryId: z.unknown().optional(),
  counterparty: z.unknown().optional(),
  memo: z.unknown().optional(),
  department: z.unknown().optional(),
});

const byHand = (d: z.infer<typeof draft>): TxInput => ({ ...(d as unknown as TxInput), source: 'manual', sourceRef: null });

/** The fields of a revision, as read on the screen. */
const CHANGE_FIELDS: { field: keyof TxInput; label: (kind: TxKind) => string }[] = [
  { field: 'kind', label: () => '区分' },
  { field: 'date', label: () => '日付' },
  { field: 'accrualDate', label: () => '発生日' },
  { field: 'amountYen', label: () => '金額' },
  { field: 'accountId', label: (k) => (k === 'move' ? '移す元の口座' : '口座') },
  { field: 'toAccountId', label: () => '移す先の口座' },
  { field: 'categoryId', label: (k) => (k === 'reclass' ? '付け替える元の科目' : '科目') },
  { field: 'toCategoryId', label: () => '付け替える先の科目' },
  { field: 'counterparty', label: () => '相手先' },
  { field: 'memo', label: () => '摘要' },
  { field: 'department', label: () => '部局' },
];

export function registerLedgerTxRoutes(app: FastifyInstance, ctx: BooksRouteContext): void {
  const { deps, store } = ctx;
  const ledger = () => LedgerStore.of(store);
  /** 409 ledger_inactive until the switch (the same answer and words as the writes give). */
  const switched = () =>
    ctx.checked(() => {
      if (bookMode(store) !== 'ledger') throw new LedgerRefused('ledger_inactive');
    });

  const titleOf = (b: Books, id: string | null) => {
    if (!id) return null;
    const a = b.accounts.get(id);
    return a ? accountTitle(a) : '（不明な科目）';
  };

  const view = (t: Tx, b: Books): TxView => {
    const elsewhere = CHANGED_ELSEWHERE[t.source] ?? null;
    return {
      id: t.id,
      number: t.number,
      fiscalYear: t.fiscalYear,
      kind: t.kind,
      kindLabel: TX_KIND_LABELS[t.kind],
      date: t.date,
      accrualDate: t.accrualDate,
      amountYen: t.amountYen,
      accountId: t.accountId,
      accountTitle: titleOf(b, t.accountId),
      toAccountId: t.toAccountId,
      toAccountTitle: titleOf(b, t.toAccountId),
      categoryId: t.categoryId,
      categoryTitle: titleOf(b, t.categoryId),
      toCategoryId: t.toCategoryId,
      toCategoryTitle: titleOf(b, t.toCategoryId),
      counterparty: t.counterparty,
      memo: t.memo,
      department: t.department,
      source: t.source,
      sourceLabel: TX_SOURCE_LABELS[t.source] ?? t.source,
      sourceRef: t.sourceRef,
      itemId: t.itemId,
      voided: t.voided,
      voidReason: t.voidReason,
      voidedAt: t.voidedAt,
      voidedByName: t.voidedBy ? b.nameOf(t.voidedBy) : null,
      version: t.version,
      createdAt: t.createdAt,
      createdByName: b.nameOf(t.createdBy),
      updatedAt: t.updatedAt,
      updatedByName: b.nameOf(t.updatedBy),
      editableHere: elsewhere === null,
      editElsewhere: elsewhere,
      recategorizable: !t.voided && t.kind !== 'move',
    };
  };

  const shown = (field: keyof TxInput, value: unknown, b: Books): string => {
    if (value === null || value === undefined || value === '') return '（なし）';
    if (field === 'kind') return TX_KIND_LABELS[value as TxKind] ?? String(value);
    if (field === 'amountYen' && typeof value === 'number') return yen(value);
    if (field === 'accountId' || field === 'toAccountId' || field === 'categoryId' || field === 'toCategoryId') return titleOf(b, String(value)) ?? '（なし）';
    return String(value);
  };

  const revisionView = (r: RevisionRow, b: Books): TxRevisionView => {
    const changes: TxChangeView[] = [];
    if (r.before && r.after && (r.action === 'updated' || r.action === 'recategorized')) {
      const kind = (r.after.kind ?? r.before.kind) as TxKind;
      for (const f of CHANGE_FIELDS) {
        const before = r.before[f.field];
        const after = r.after[f.field];
        if ((before ?? null) === (after ?? null)) continue;
        changes.push({ field: f.field, label: f.label(kind), before: shown(f.field, before, b), after: shown(f.field, after, b) });
      }
    }
    return { id: r.id, at: r.at, actorName: b.nameOf(r.actorId), action: r.action, actionLabel: ACTION_LABELS[r.action] ?? r.action, reason: r.reason, changes };
  };

  const detail = (id: string): TxDetailResponse => {
    const l = ledger();
    const t = l.tx(id);
    if (!t) throw notFound();
    const b = ctx.books();
    const it = t.itemId ? l.item(t.itemId) : null;
    const item: TxItemView | null = it
      ? {
          id: it.id,
          kind: it.kind,
          kindLabel: ITEM_KIND_LABELS[it.kind],
          owner: it.owner,
          ownerLabel: ITEM_OWNER_LABELS[it.owner] ?? it.owner,
          ownerRef: it.ownerRef,
          accrualDate: it.accrualDate,
          amountYen: it.amountYen,
          settledYen: it.settledYen,
          openYen: it.openYen,
          state: it.state,
          counterparty: it.counterparty,
          memo: it.memo,
        }
      : null;
    const ln = l.liveLinkOfTx(t.id);
    const link: TxLinkView | null = ln
      ? { lineKind: ln.lineKind, lineKindLabel: LINE_KIND_LABELS[ln.lineKind], lineDate: ln.lineDate, direction: ln.direction, lineAmountYen: ln.lineAmountYen, note: ln.note, linkedAt: ln.linkedAt, linkedByName: b.nameOf(ln.linkedBy) }
      : null;
    return { tx: view(t, b), revisions: l.revisions('tx', t.id).map((r) => revisionView(r, b)), item, link, closedThrough: l.closedThrough(), receipts: store.receipts('tx', t.id).map(receiptView) };
  };

  /** A transaction there, or 404 (before the write: the write would call a missing one a conflict). */
  const existing = (id: string) => {
    if (!ledger().tx(id)) throw notFound();
  };

  // ---- reading (会計を見る)

  app.get('/api/books/ledger/tx', async (request): Promise<TxListResponse> => {
    ctx.viewer(request);
    switched();
    const q = deps.parse(listQuery, request.query);
    const fiscalYear = q.fiscalYear ?? ctx.thisYear();
    const l = ledger();
    const b = ctx.books();
    const ofYear = txList(l, { fiscalYear, includeVoided: true });
    const departments = [...new Set(ofYear.map((t) => t.department).filter((d) => d !== ''))].sort(compareDepartments);
    // 年度・口座・科目・出どころ・取り消し by txList; 区分 and 部局 narrow what it gives (txList has no such filter).
    let rows = txList(l, { fiscalYear, accountId: q.accountId, categoryId: q.categoryId, source: q.source, includeVoided: q.voided === '1' });
    if (q.kind) rows = rows.filter((t) => t.kind === q.kind);
    if (q.department) rows = rows.filter((t) => t.department === q.department);
    let views = rows.map((t) => view(t, b));
    // The words as on the journals' screen: the number, 相手先・摘要・部局, the 口座・科目 and the amount (NFKC, any case).
    const text = q.q?.normalize('NFKC').trim().toLowerCase();
    if (text) {
      views = views.filter((v) =>
        [v.number, v.counterparty, v.memo, v.department, v.accountTitle ?? '', v.toAccountTitle ?? '', v.categoryTitle ?? '', v.toCategoryTitle ?? '', String(v.amountYen)].some((s) => s.normalize('NFKC').toLowerCase().includes(text)),
      );
    }
    views.reverse();
    const receipts = store.receiptsOf('tx', views.map((v) => v.id));
    views = views.map((v) => ({ ...v, receiptCount: receipts.get(v.id)?.length ?? 0 }));
    return { fiscalYear, txs: views, total: views.length, departments, closedThrough: l.closedThrough() };
  });

  app.get('/api/books/ledger/tx/:txId', async (request): Promise<TxDetailResponse> => {
    ctx.viewer(request);
    switched();
    const { txId } = deps.parse(txParams, request.params);
    return detail(txId);
  });

  // ---- writing (会計の確定)

  app.post('/api/books/ledger/tx', async (request, reply) => {
    const user = ctx.editor(request);
    switched();
    const body = deps.parse(z.strictObject({ clientToken, tx: draft }), request.body);
    const tx = ctx.checked(() => createTx(ledger(), byHand(body.tx), { by: 'manual', clientToken: body.clientToken, actor: user.id, now: deps.clock() }));
    ctx.changed();
    return reply.code(201).send(detail(tx.id));
  });

  app.put('/api/books/ledger/tx/:txId', async (request): Promise<TxDetailResponse> => {
    const user = ctx.editor(request);
    switched();
    const { txId } = deps.parse(txParams, request.params);
    const body = deps.parse(z.strictObject({ expectedVersion: version, reason, tx: draft }), request.body);
    existing(txId);
    ctx.checked(() => updateTx(ledger(), txId, body.expectedVersion, byHand(body.tx), body.reason ?? '', { by: 'manual', actor: user.id, now: deps.clock() }));
    ctx.changed();
    return detail(txId);
  });

  app.post('/api/books/ledger/tx/:txId/recategorize', async (request): Promise<TxDetailResponse> => {
    const user = ctx.editor(request);
    switched();
    const { txId } = deps.parse(txParams, request.params);
    const body = deps.parse(z.strictObject({ expectedVersion: version, reason, categoryId: accountRef.nullable().optional(), toCategoryId: accountRef.nullable().optional() }), request.body);
    existing(txId);
    ctx.checked(() => recategorizeTx(ledger(), txId, body.expectedVersion, { categoryId: body.categoryId ?? null, toCategoryId: body.toCategoryId ?? null }, body.reason ?? '', { actor: user.id, now: deps.clock() }));
    ctx.changed();
    return detail(txId);
  });

  for (const [path, write] of [
    ['void', voidTx],
    ['restore', restoreTx],
  ] as const) {
    app.post(`/api/books/ledger/tx/:txId/${path}`, async (request): Promise<TxDetailResponse> => {
      const user = ctx.editor(request);
      switched();
      const { txId } = deps.parse(txParams, request.params);
      const body = deps.parse(z.strictObject({ expectedVersion: version, reason }), request.body);
      existing(txId);
      ctx.checked(() => write(ledger(), txId, body.expectedVersion, body.reason ?? '', { by: 'manual', actor: user.id, now: deps.clock() }));
      ctx.changed();
      return detail(txId);
    });
  }
}
