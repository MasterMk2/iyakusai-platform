import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { ACCOUNT_ID, BOOKS_LIMITS } from '../../../shared/books.js';
import {
  BRIDGE_DEFAULT_NAMES,
  BRIDGE_ROLE_LABELS,
  BRIDGE_ROLES,
  YAYOI_FIX_SUBJECTS,
  YAYOI_PIECE_LABELS,
  type YayoiBridgeSettings,
  type YayoiLedgerExportResponse,
  type YayoiLedgerFixView,
  type YayoiLedgerPlan,
} from '../../../shared/books-yayoi.js';
import { notFound } from '../../domain/types.js';
import { attachmentDisposition } from '../../http/content-disposition.js';
import { historyDetail, type BooksRouteContext } from '../context.js';
import { bookMode, LedgerRefused } from '../ledger/index.js';
import type { AccountRow, BooksStore } from '../store.js';
import { resolveBridges, storedBridges } from './bridges.js';
import { fixList, ledgerExportCsv, ledgerExports, markFixed, planLedgerExport, readForYayoi, recordLedgerExport, saveBridges, yayoiLedgerCount, type FixRow } from './export.js';
import { registerYayoiLedgerImportRoutes } from './import-routes.js';

// 弥生 after the switch (版 '2', P1y-2, 2026-12-04): /api/books/ledger/yayoi/…. The preview of the export (the
// journals of a year not in 弥生 yet, the bridge accounts, what 弥生 has that changed here), the export and its file,
// "fixed in 弥生", and the bridge accounts' settings. All for 会計の確定 (as the old books' 弥生 is); the permission
// first, then the book's version: until the switch every route answers 409 ledger_inactive (the old books' 弥生 goes
// on at /api/books/yayoi/… as it is). The screen comes with P1y-4. The design: P1y_弥生との往復の形_v1.md §4.
// The import from 弥生 (P1y-3) is in import-routes.ts, registered from here.

const fiscalYear = z.number().int().min(BOOKS_LIMITS.fiscalYearMin).max(BOOKS_LIMITS.fiscalYearMax);
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const planQuery = z.strictObject({ fiscalYear: z.coerce.number().pipe(fiscalYear).optional(), to: day.optional() });
const exportParams = z.strictObject({ exportId: z.string().regex(/^yl_[0-9a-f]{16}$/) });
const fixedBody = z.strictObject({ subject: z.enum(YAYOI_FIX_SUBJECTS), subjectId: z.string().min(1).max(80), digest: z.string().min(1).max(80) });
const bridgesBody = z.strictObject({
  expectedVersion: z.number().int().min(0),
  accounts: z.strictObject(Object.fromEntries(BRIDGE_ROLES.map((role) => [role, z.string().regex(ACCOUNT_ID).nullable().optional()])) as Record<(typeof BRIDGE_ROLES)[number], z.ZodOptional<z.ZodNullable<z.ZodString>>>),
});

/** 科目 as 弥生 gets it: the name and the 補助科目. */
const yayoiTitle = (a: Pick<AccountRow, 'name' | 'sub'>) => (a.sub ? `${a.name}（${a.sub}）` : a.name);

export function registerYayoiLedgerRoutes(app: FastifyInstance, ctx: BooksRouteContext): void {
  const { deps, store } = ctx;
  /** 409 ledger_inactive until the switch (the same answer and words as the single-entry book's writes give). */
  const switched = () =>
    ctx.checked(() => {
      if (bookMode(store) !== 'ledger') throw new LedgerRefused('ledger_inactive');
    });

  ctx.addHistoryText((h) => {
    const { n, s } = historyDetail(h);
    if (h.action === 'yayoi_ledger_exported') return `弥生へ ${n('count')} 本の仕訳を書き出しました（${n('fiscalYear')} 年度・単式の帳簿から）`;
    if (h.action === 'yayoi_ledger_fixed') return `「${s('label')}」を弥生で直したと記録しました`;
    if (h.action === 'yayoi_bridges_saved') return '弥生への書き出しで使う科目（つなぎの科目）を変えました';
    return null;
  });

  // The count on the 弥生 section's switch: in 版 '2' the journals of the year still to write and the list to fix; in
  // 版 '1' the same as the old books' (unexported + changed since sent), so that the screen can read this one only.
  ctx.addSummaryCount('yayoi', (year) => (bookMode(store) === 'ledger' ? yayoiLedgerCount(store, year) : store.unexported(year, null).length + store.changedAfterExport().length));

  const fixView = (f: FixRow): YayoiLedgerFixView => ({ ...f });

  const bridgeSettings = (books: BooksStore): YayoiBridgeSettings => {
    const stored = storedBridges(books);
    const resolved = resolveBridges(books);
    return {
      version: stored.version,
      bridges: BRIDGE_ROLES.map((role) => ({
        role,
        label: BRIDGE_ROLE_LABELS[role],
        defaultName: BRIDGE_DEFAULT_NAMES[role],
        chosenId: resolved[role].chosenId,
        usedId: resolved[role].account?.id ?? null,
        usedTitle: resolved[role].account ? yayoiTitle(resolved[role].account) : null,
      })),
      updatedAt: stored.updatedAt,
      updatedByName: stored.updatedBy ? ctx.nameOf(stored.updatedBy) : null,
    };
  };

  const planView = (year: number, to: string | null): YayoiLedgerPlan => {
    const r = readForYayoi(store);
    const plan = planLedgerExport(store, { fiscalYear: year, to }, r);
    const missingTitle = '（つなぎの科目が未設定）';
    const title = (id: string | null) => {
      const a = id ? r.accounts.get(id) : undefined;
      return a ? yayoiTitle(a) : missingTitle;
    };
    return {
      fiscalYear: year,
      to,
      count: plan.pieces.length,
      entries: plan.pieces.map((p) => ({
        txId: p.state.tx.id,
        number: p.state.tx.number,
        piece: p.piece,
        pieceLabel: YAYOI_PIECE_LABELS[p.piece],
        date: p.entry.date,
        amountYen: p.entry.amountYen,
        debit: title(p.entry.debitId),
        credit: title(p.entry.creditId),
        memo: p.entry.memo,
        bridgeRole: p.role,
      })),
      planHash: plan.hash,
      missingBridges: plan.missing.map((p) => ({ txId: p.state.tx.id, number: p.state.tx.number, piece: p.piece, date: p.entry.date, role: p.role!, roleLabel: BRIDGE_ROLE_LABELS[p.role!] })),
      unencodable: plan.unencodable,
      toFix: fixList(store, r).map(fixView),
      exports: ledgerExports(store).map((x) => ({ id: x.id, at: x.at, actorName: ctx.nameOf(x.actorId), fiscalYear: x.fiscalYear, journals: x.journals, from: x.from, to: x.to })),
      bridges: bridgeSettings(store),
    };
  };

  app.get('/api/books/ledger/yayoi/plan', async (request): Promise<YayoiLedgerPlan> => {
    ctx.editor(request);
    switched();
    const q = deps.parse(planQuery, request.query);
    return planView(q.fiscalYear ?? ctx.thisYear(), q.to ?? null);
  });

  app.post('/api/books/ledger/yayoi/export', async (request): Promise<YayoiLedgerExportResponse> => {
    const user = ctx.editor(request);
    switched();
    const body = deps.parse(z.strictObject({ fiscalYear, to: day.nullable().optional(), planHash: z.string().regex(/^[0-9a-f]{64}$/) }), request.body);
    const out = ctx.checked(() => recordLedgerExport(store, { fiscalYear: body.fiscalYear, to: body.to ?? null, planHash: body.planHash }, user.id, deps.clock(), { rows: BOOKS_LIMITS.yayoiRows }));
    ctx.changed();
    return { exportId: out.id, count: out.count };
  });

  app.get('/api/books/ledger/yayoi/exports/:exportId', async (request, reply: FastifyReply) => {
    ctx.editor(request);
    switched();
    const { exportId } = deps.parse(exportParams, request.params);
    const file = ledgerExportCsv(store, exportId);
    if (!file) throw notFound();
    const stamp = file.at.replace(/[^0-9]/g, '').slice(0, 14);
    reply.header('Content-Type', 'text/csv; charset=shift_jis');
    reply.header('Content-Disposition', attachmentDisposition(`弥生取込用_仕訳_${stamp}.csv`, `yayoi_${stamp}.csv`));
    reply.header('Cache-Control', 'no-store');
    return reply.send(file.csv);
  });

  app.post('/api/books/ledger/yayoi/fixed', async (request): Promise<{ toFix: YayoiLedgerFixView[] }> => {
    const user = ctx.editor(request);
    switched();
    const body = deps.parse(fixedBody, request.body);
    ctx.checked(() => markFixed(store, body.subject, body.subjectId, body.digest, user.id, deps.clock()));
    ctx.changed();
    return { toFix: fixList(store).map(fixView) };
  });

  app.get('/api/books/ledger/yayoi/bridges', async (request): Promise<YayoiBridgeSettings> => {
    ctx.editor(request);
    switched();
    return bridgeSettings(store);
  });

  app.put('/api/books/ledger/yayoi/bridges', async (request): Promise<YayoiBridgeSettings> => {
    const user = ctx.editor(request);
    switched();
    const body = deps.parse(bridgesBody, request.body);
    ctx.checked(() => saveBridges(store, body.accounts, body.expectedVersion, user.id, deps.clock()));
    ctx.changed();
    return bridgeSettings(store);
  });

  registerYayoiLedgerImportRoutes(app, ctx);
}
