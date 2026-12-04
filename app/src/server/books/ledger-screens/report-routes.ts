import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ACCOUNT_ID, accountTitle, BOOKS_LIMITS, BooksValidationError, fiscalRange, yen } from '../../../shared/books.js';
import { ITEM_KIND_LABELS, LEDGER_LIMITS, TX_KIND_LABELS, TX_SOURCE_LABELS } from '../../../shared/books-ledger.js';
import {
  REPORT_OWNER_LABELS,
  type CashbookAccount,
  type LedgerBalanceSheet,
  type LedgerCashbook,
  type LedgerChangeView,
  type LedgerOpenings,
  type LedgerOpenItems,
  type LedgerReport,
  type OpenItemLine,
  type OpeningView,
  type PrepaidLine,
} from '../../../shared/books-ledger-reports.js';
import type { BooksRouteContext } from '../context.js';
import {
  addDays,
  balanceSheet,
  budgetStatus,
  bookMode,
  cashbook,
  categoryTotals,
  LedgerRefused,
  LedgerStore,
  moneyBalances,
  openAt,
  prepaidAt,
  setClosedThrough,
  setOpening,
  surplus,
  txList,
  yearCheck,
  yearMoney,
  type RevisionRow,
} from '../ledger/index.js';
import type { AccountRow } from '../store.js';

// 残高と予算・出納帳・期首 after the switch to the single-entry book (版 '2', 担当 P1-5, 2026-12-04). Everything is
// counted by ledger/read.ts (数え方の定義); these routes only add the names the screens show (口座・科目, who keeps an
// item, a transaction's number). Reads: 会計を見る. Writes (期首, 締めの日): 会計の確定, through ledger/write.ts, each
// with a reason when it changes something already there. While the books are at version '1' every route answers 409
// ledger_inactive (the screens of the old journals are used then).

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const fiscalYear = z.coerce.number().int().min(BOOKS_LIMITS.fiscalYearMin).max(BOOKS_LIMITS.fiscalYearMax);
const reportQuery = z.strictObject({ fiscalYear: fiscalYear.optional(), asOf: day.optional() });
const cashbookQuery = z.strictObject({ fiscalYear: fiscalYear.optional(), accountId: z.string().regex(ACCOUNT_ID).optional(), from: day.optional(), to: day.optional() });
const dayQuery = z.strictObject({ fiscalYear: fiscalYear.optional(), date: day.optional() });
const accountParams = z.strictObject({ accountId: z.string().regex(ACCOUNT_ID) });
const reasonField = z.string().max(LEDGER_LIMITS.reason * 2);

export function registerLedgerReportRoutes(app: FastifyInstance, ctx: BooksRouteContext): void {
  const { deps } = ctx;

  /** The single-entry book, once the books are at version '2' (409 ledger_inactive before). */
  const ledgerOf = (): LedgerStore =>
    ctx.checked(() => {
      if (bookMode(ctx.store) !== 'ledger') throw new LedgerRefused('ledger_inactive');
      return LedgerStore.of(ctx.store);
    });

  const accountsById = () => new Map(ctx.store.accounts().map((a) => [a.id, a]));
  const titleOf = (accounts: Map<string, AccountRow>, id: string | null) => {
    const a = id ? accounts.get(id) : undefined;
    return a ? accountTitle(a) : '（不明な科目）';
  };

  /** The year asked for (or this one) and the day in it: the day asked for, or today kept inside the year. */
  const yearAndDay = (ledger: LedgerStore, asked: { fiscalYear?: number; day?: string }) => {
    const year = asked.fiscalYear ?? ctx.thisYear();
    const { from, to } = fiscalRange(year, ledger.startMonth());
    const today = ctx.today();
    const inYear = today < from ? from : today > to ? to : today;
    return { year, from, to, today, day: asked.day ?? inYear };
  };

  const changeView = (r: RevisionRow, text: string): LedgerChangeView => ({ at: r.at, actorName: ctx.nameOf(r.actorId), text, reason: r.reason });

  const openingText = (r: RevisionRow): string => {
    const at = (v: Record<string, unknown> | null) => (v && typeof v.onDate === 'string' && typeof v.amountYen === 'number' ? `${v.onDate} の始まり ${yen(v.amountYen)}` : '');
    return r.action === 'created' ? `期首を入れました（${at(r.after)}）` : `期首を直しました（${at(r.before)} → ${at(r.after)}）`;
  };

  const closedText = (r: RevisionRow): string => {
    const through = (v: Record<string, unknown> | null) => (v && typeof v.closedThrough === 'string' ? v.closedThrough : null);
    const before = through(r.before);
    const after = through(r.after);
    if (after === null) return before ? `締めを外しました（前は ${before} まで）` : '締めを外しました';
    return before ? `締めの日を ${before} から ${after} に変えました` : `${after} まで締めました`;
  };

  const openingsView = (ledger: LedgerStore): LedgerOpenings => {
    const accounts = accountsById();
    const shown = moneyBalances(ledger, ctx.today());
    return {
      accounts: shown.map((m): OpeningView => {
        const o = ledger.opening(m.accountId);
        const first = txList(ledger, { accountId: m.accountId })[0] ?? null;
        return {
          accountId: m.accountId,
          title: m.title,
          active: accounts.get(m.accountId)?.active === 1,
          onDate: o?.onDate ?? null,
          amountYen: o?.amountYen ?? null,
          version: o?.version ?? 0,
          updatedAt: o?.updatedAt ?? null,
          updatedByName: o ? ctx.nameOf(o.updatedBy) : null,
          firstTxDate: first?.date ?? null,
          history: ledger.revisions('opening', m.accountId, 20).map((r) => changeView(r, openingText(r))),
        };
      }),
      closedThrough: ledger.closedThrough(),
      closedHistory: ledger.revisions('closed', 'ledger', 20).map((r) => changeView(r, closedText(r))),
    };
  };

  // ---- 残高と予算

  app.get('/api/books/ledger/report', async (request): Promise<LedgerReport> => {
    ctx.viewer(request);
    const ledger = ledgerOf();
    const q = deps.parse(reportQuery, request.query);
    const { year, from, to, today, day: asOf } = yearAndDay(ledger, { fiscalYear: q.fiscalYear, day: q.asOf });
    return ctx.checked(() => {
      const balances = moneyBalances(ledger, asOf);
      const names = [...new Map(ctx.store.accounts().filter((a) => (a.kind === 'income' || a.kind === 'expense') && a.money !== 1).map((a) => [a.name, { name: a.name, kind: a.kind as 'income' | 'expense', group: a.grp, active: a.active === 1 }])).values()];
      return {
        fiscalYear: year,
        from,
        to,
        asOf,
        today,
        closedThrough: ledger.closedThrough(),
        balances,
        balancesTotalYen: balanceSheet(ledger, asOf).moneyYen,
        yearMoney: yearMoney(ledger, year),
        surplus: surplus(ledger, year),
        categories: categoryTotals(ledger, year).map((c) => ({ categoryId: c.categoryId, title: c.title, kind: c.kind, group: c.group, fromTxYen: c.fromTxYen, fromItemsYen: c.fromItemsYen, actualYen: c.actualYen })),
        budget: budgetStatus(ledger, year),
        budgetLines: ctx.store.budget(year).map((l) => ({ accountName: l.account_name, amountYen: l.amount_yen })),
        budgetNames: names,
      };
    });
  });

  // ---- 出納帳

  app.get('/api/books/ledger/cashbook', async (request): Promise<LedgerCashbook> => {
    ctx.viewer(request);
    const ledger = ledgerOf();
    const q = deps.parse(cashbookQuery, request.query);
    // Without days: the year from its first day to today (or to its last day, for a year that is over).
    const { from: yearFrom, day: inYear } = yearAndDay(ledger, { fiscalYear: q.fiscalYear });
    const from = q.from ?? yearFrom;
    const to = q.to ?? inYear;
    return ctx.checked(() => {
      if (to < from) throw new BooksValidationError('to', '終わりの日は、始めの日と同じかあとにしてください。');
      if (addDays(from, LEDGER_LIMITS.dailyDays) < to) throw new BooksValidationError('to', `出納帳の期間は ${LEDGER_LIMITS.dailyDays} 日までです。`);
      const accounts = accountsById();
      const list: CashbookAccount[] = moneyBalances(ledger, to).map((m) => ({ accountId: m.accountId, title: m.title, active: accounts.get(m.accountId)?.active === 1 }));
      const account = (q.accountId ? list.find((a) => a.accountId === q.accountId) : (list.find((a) => a.active) ?? list[0])) ?? null;
      if (q.accountId && !account) throw new BooksValidationError('accountId', '口座が見つかりません。読み直してください。');
      if (!account) return { accounts: list, account: null, from, to, openingYen: 0, rows: [], closingYen: 0 };
      const book = cashbook(ledger, account.accountId, from, to);
      return {
        accounts: list,
        account,
        from,
        to,
        openingYen: book.openingYen,
        closingYen: book.closingYen,
        rows: book.rows.map(({ tx: t, changeYen, balanceYen }) => ({
          txId: t.id,
          number: t.number,
          date: t.date,
          accrualDate: t.accrualDate,
          kind: t.kind,
          kindLabel: TX_KIND_LABELS[t.kind],
          source: t.source,
          sourceLabel: TX_SOURCE_LABELS[t.source],
          counterparty: t.counterparty,
          memo: t.memo,
          department: t.department,
          what: t.kind === 'move' ? `${titleOf(accounts, t.accountId)} → ${titleOf(accounts, t.toAccountId)}` : titleOf(accounts, t.categoryId),
          inYen: changeYen > 0 ? changeYen : 0,
          outYen: changeYen < 0 ? -changeYen : 0,
          balanceYen,
        })),
      };
    });
  });

  // ---- 未収・未払 on a day

  app.get('/api/books/ledger/open-items', async (request): Promise<LedgerOpenItems> => {
    ctx.viewer(request);
    const ledger = ledgerOf();
    const q = deps.parse(dayQuery, request.query);
    const { day: date } = yearAndDay(ledger, { fiscalYear: q.fiscalYear, day: q.date });
    return ctx.checked(() => {
      const accounts = accountsById();
      const lines: OpenItemLine[] = openAt(ledger, date).map((r) => {
        const t = r.via === 'tx' ? ledger.tx(r.id) : null;
        return {
          kind: r.kind,
          kindLabel: ITEM_KIND_LABELS[r.kind],
          via: r.via,
          id: r.id,
          ownerLabel: t ? `取引 ${t.number}（${TX_SOURCE_LABELS[t.source]}）` : r.owner ? REPORT_OWNER_LABELS[r.owner] : '',
          accrualDate: r.accrualDate,
          moneyDate: t?.date ?? null,
          openYen: r.openYen,
          categoryTitle: titleOf(accounts, r.categoryId),
          counterparty: r.counterparty,
          memo: r.memo,
          department: r.department,
        };
      });
      const order = (x: OpenItemLine, y: OpenItemLine) => x.accrualDate.localeCompare(y.accrualDate) || x.counterparty.localeCompare(y.counterparty, 'ja');
      const sheet = balanceSheet(ledger, date);
      const prepaid: PrepaidLine[] = prepaidAt(ledger, date).map((p) => ({
        kind: p.kind,
        kindLabel: p.kind === 'prepaid' ? '前払' : '前受',
        txId: p.txId,
        number: p.number,
        date: p.date,
        accrualDate: p.accrualDate,
        amountYen: p.amountYen,
        categoryTitle: titleOf(accounts, p.categoryId),
        counterparty: p.counterparty,
        memo: p.memo,
      }));
      return {
        date,
        receivable: lines.filter((l) => l.kind === 'receivable').sort(order),
        payable: lines.filter((l) => l.kind === 'payable').sort(order),
        receivableYen: sheet.receivableYen,
        payableYen: sheet.payableYen,
        prepaid,
      };
    });
  });

  // ---- 貸借対照表 on a day, and the year's check

  app.get('/api/books/ledger/balance-sheet', async (request): Promise<LedgerBalanceSheet> => {
    ctx.viewer(request);
    const ledger = ledgerOf();
    const q = deps.parse(dayQuery, request.query);
    const { year, day: date } = yearAndDay(ledger, { fiscalYear: q.fiscalYear, day: q.date });
    return ctx.checked(() => {
      const s = balanceSheet(ledger, date);
      const c = yearCheck(ledger, year);
      return {
        date,
        fiscalYear: year,
        moneyYen: s.moneyYen,
        receivableYen: s.receivableYen,
        prepaidYen: s.prepaidYen,
        assetsYen: s.assetsYen,
        payableYen: s.payableYen,
        deferredYen: s.deferredYen,
        liabilitiesYen: s.liabilitiesYen,
        netYen: s.netYen,
        byAccount: s.byAccount,
        check: { fiscalYear: c.fiscalYear, from: c.from, to: c.to, netStartYen: c.netStartYen, netEndYen: c.netEndYen, surplusYen: c.surplusYen, differenceYen: c.differenceYen, openingsAddedYen: c.openingsAddedYen, unexplainedYen: c.unexplainedYen },
      };
    });
  });

  // ---- 期首 (each account's starting balance) and 締めの日

  app.get('/api/books/ledger/openings', async (request): Promise<LedgerOpenings> => {
    ctx.viewer(request);
    const ledger = ledgerOf();
    return ctx.checked(() => openingsView(ledger));
  });

  app.put('/api/books/ledger/openings/:accountId', async (request): Promise<LedgerOpenings> => {
    const user = ctx.editor(request);
    const ledger = ledgerOf();
    const { accountId } = deps.parse(accountParams, request.params);
    const body = deps.parse(z.strictObject({ expectedVersion: z.number().int().min(0), onDate: day, amountYen: z.number().int(), reason: reasonField }), request.body);
    ctx.checked(() => setOpening(ledger, accountId, body.onDate, body.amountYen, body.expectedVersion, body.reason, { actor: user.id, now: deps.clock() }));
    ctx.changed();
    return ctx.checked(() => openingsView(ledger));
  });

  app.put('/api/books/ledger/closed-through', async (request): Promise<LedgerOpenings> => {
    const user = ctx.editor(request);
    const ledger = ledgerOf();
    // `expected` is the 締めの日 the person saw: someone else's change in between is a conflict, not overwritten.
    const body = deps.parse(z.strictObject({ closedThrough: day.nullable(), expected: day.nullable(), reason: reasonField }), request.body);
    ctx.checked(() =>
      ledger.run(() => {
        if (ledger.closedThrough() !== body.expected) throw new LedgerRefused('conflict');
        setClosedThrough(ledger, body.closedThrough, body.reason, { actor: user.id, now: deps.clock() });
      }),
    );
    ctx.changed();
    return ctx.checked(() => openingsView(ledger));
  });
}
