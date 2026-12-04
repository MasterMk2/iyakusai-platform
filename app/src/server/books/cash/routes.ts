import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { ACCOUNT_ID, accountTitle, BOOKS_LIMITS, BooksValidationError, fiscalRange, oneLine, yen } from '../../../shared/books.js';
import {
  CASH_ENTRY_ID,
  CASH_LIMITS,
  CASH_STATE_LABELS,
  validateCashCount,
  validateCashEntry,
  validateCashSettings,
  type CashAccountView,
  type CashBalance,
  type CashCountView,
  type CashEntryState,
  type CashEntryView,
  type CashPerson,
  type CashScreen,
} from '../../../shared/books-cash.js';
import type { TxInput } from '../../../shared/books-ledger.js';
import { DomainError, notFound, type User } from '../../domain/types.js';
import type { BooksRouteContext } from '../context.js';
import { bookMode, createTx, LedgerRefused, LedgerStore, moneyBalance, voidTx } from '../ledger/index.js';
import { requireNotSelf } from '../not-self.js';
import type { AccountRow } from '../store.js';
import { CashStore, newCashEntryId, type CashCountRow, type CashEntryRow } from './store.js';

// 現金出納帳・金庫 (担当 B, 2026-12-04), after the switch to the single-entry book (版 '2'). The routes are under
// /api/books/ledger/cash and check, in this order: the part's switch (404 while 'cash' is off), the permission (403),
// the book's version (409 ledger_inactive before the switch).
// - A movement of cash is written as a transaction of the book at once (createTx, source 'cash', source_ref = the
//   row's id), in the same SQLite transaction as its row here. The cash has left or entered the safe in front of the
//   person who watched, so the book's balance (read.ts) follows the safe from that moment and a count compares with
//   moneyBalance alone. One of the line (cash.checkYen, 100,000 yen unless set) or more is marked 確認待ち until the
//   person named as the one who watched checks it in the app (someone other than the person who put it in: not-self.ts).
//   That person may send it back instead: the transaction is withdrawn (voidTx, with the reason). The check itself
//   writes nothing in the book, so it is never refused by the book's state (a closed period, an account turned off).
// - 会計の確定 puts movements in and withdraws them (voidTx, with a reason); the person who watched needs 会計を見る.
// - A count (実査) keeps the pieces, the book's balance of that day (moneyBalance) and the reason of a difference.

const token = z.string().regex(/^[A-Za-z0-9_-]{16,64}$/);
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const fiscalYear = z.coerce.number().int().min(BOOKS_LIMITS.fiscalYearMin).max(BOOKS_LIMITS.fiscalYearMax);
const entryParams = z.strictObject({ entryId: z.string().regex(CASH_ENTRY_ID) });
const versionBody = z.strictObject({ expectedVersion: z.number().int().min(1) });
const reasonBody = z.strictObject({ expectedVersion: z.number().int().min(1), reason: z.string().max(CASH_LIMITS.reason * 2) });

const FEATURE = 'cash';

export function registerCashRoutes(app: FastifyInstance, ctx: BooksRouteContext): void {
  const { deps } = ctx;
  const cash = new CashStore(ctx.store);

  ctx.addSummaryCount('cash', () => {
    // Counted for the switch of the section: 0 while the part is off or before the switch (never an error).
    try {
      return ctx.featureOn(FEATURE) && bookMode(ctx.store) === 'ledger' ? cash.waitingCount() : 0;
    } catch {
      return 0;
    }
  });

  ctx.addHistoryText((h) => {
    if (h.subject !== 'cash') return null;
    const d = h.detail ?? {};
    const amount = typeof d.amountYen === 'number' ? yen(d.amountYen) : '';
    const reason = typeof d.reason === 'string' && d.reason ? `（${d.reason}）` : '';
    switch (h.action) {
      case 'cash_entered':
        return d.needsCheck === true ? `現金の出し入れを入れました（${amount}・確認待ち）` : `現金の出し入れを入れました（${amount}）`;
      case 'cash_confirmed':
        return `立ち会った人として確認しました（${amount}）`;
      case 'cash_returned':
        return `立ち会った人が差し戻しました${reason}`;
      case 'cash_voided':
        return `現金の出し入れを取り消しました${reason}`;
      case 'cash_counted':
        return `実査を記録しました（数えた額 ${typeof d.countedYen === 'number' ? yen(d.countedYen) : ''}・帳簿 ${typeof d.bookYen === 'number' ? yen(d.bookYen) : ''}）`;
      case 'cash_settings':
        return `現金の設定を変えました（確認が要る額 ${typeof d.checkYen === 'number' ? yen(d.checkYen) : ''} 以上）`;
      default:
        return null;
    }
  });

  /** The part is on, the person may, and the books are after the switch: the book to read and write. */
  const open = (request: FastifyRequest, who: 'viewer' | 'editor'): { user: User; ledger: LedgerStore } => {
    ctx.requireFeature(FEATURE);
    const user = who === 'editor' ? ctx.editor(request) : ctx.viewer(request);
    const ledger = ctx.checked(() => {
      if (bookMode(ctx.store) !== 'ledger') throw new LedgerRefused('ledger_inactive');
      return LedgerStore.of(ctx.store);
    });
    return { user, ledger };
  };

  const invalid = (field: string | null, message: string): never => {
    throw new DomainError('validation', message, field ? { field } : undefined);
  };

  /** Who may be named as the person who watched: the members with 会計を見る (they see this section). */
  const witnesses = (): CashPerson[] =>
    deps.people
      .list()
      .filter((u) => !u.disabled && deps.discordUserIdOf(u.id) !== null && ctx.can(u, 'accounting.view'))
      .map((u) => ({ id: u.id, name: u.displayName }))
      .sort((a, b) => a.name.localeCompare(b.name, 'ja'));

  const checkWitness = (user: User, witnessId: string | null): void => {
    if (witnessId === null) return;
    if (witnessId === user.id) invalid('witnessId', '立ち会った人に自分は選べません。ほかの人を選んでください。');
    if (!witnesses().some((p) => p.id === witnessId)) invalid('witnessId', '立ち会った人には「会計を見る」の権限がある委員を選んでください。');
  };

  const reasonOf = (value: string, message: string): string => {
    const r = ctx.checked(() => oneLine(value, CASH_LIMITS.reason, '理由', 'reason'));
    if (!r) invalid('reason', message);
    return r;
  };

  const accountsById = () => new Map(ctx.store.accounts().map((a) => [a.id, a]));
  const titleOf = (accounts: Map<string, AccountRow>, id: string | null) => {
    if (!id) return '';
    const a = accounts.get(id);
    return a ? accountTitle(a) : '（不明な科目）';
  };

  const stateOf = (e: CashEntryRow): CashEntryState => {
    if (e.voided) return e.voidKind === 'returned' ? 'returned' : 'voided';
    if (e.needsCheck) return e.checkedAt ? 'confirmed' : 'pending';
    return 'recorded';
  };

  const entryView = (ledger: LedgerStore, accounts: Map<string, AccountRow>, e: CashEntryRow, viewer: User): CashEntryView => {
    const t = ledger.tx(e.txId);
    const state = stateOf(e);
    return {
      id: e.id,
      txId: e.txId,
      number: t?.number ?? '',
      kind: t && t.kind !== 'reclass' ? t.kind : 'move',
      date: t?.date ?? e.date,
      amountYen: t?.amountYen ?? 0,
      accountId: t?.accountId ?? null,
      accountTitle: titleOf(accounts, t?.accountId ?? null),
      toAccountId: t?.toAccountId ?? null,
      toAccountTitle: titleOf(accounts, t?.toAccountId ?? null),
      categoryId: t?.categoryId ?? null,
      categoryTitle: titleOf(accounts, t?.categoryId ?? null),
      counterparty: t?.counterparty ?? '',
      memo: t?.memo ?? '',
      department: t?.department ?? '',
      enteredById: e.enteredBy,
      enteredByName: ctx.nameOf(e.enteredBy),
      enteredAt: e.enteredAt,
      witnessId: e.witnessId,
      witnessName: e.witnessId ? ctx.nameOf(e.witnessId) : '',
      needsCheck: e.needsCheck,
      checkYen: e.checkYen,
      state,
      checkedAt: e.checkedAt,
      checkedByName: e.checkedBy ? ctx.nameOf(e.checkedBy) : '',
      voidReason: e.voidReason,
      voidedAt: e.voidedAt,
      voidedByName: e.voidedBy ? ctx.nameOf(e.voidedBy) : '',
      version: e.version,
      canConfirm: state === 'pending' && e.witnessId === viewer.id && e.enteredBy !== viewer.id,
      canVoid: (state === 'pending' || state === 'confirmed' || state === 'recorded') && ctx.can(viewer, 'accounting.confirm'),
    };
  };

  const countView = (accounts: Map<string, AccountRow>, c: CashCountRow): CashCountView => ({
    id: c.id,
    accountId: c.accountId,
    accountTitle: titleOf(accounts, c.accountId),
    countedOn: c.countedOn,
    countedYen: c.countedYen,
    denominations: c.denominations,
    bookYen: c.bookYen,
    differenceYen: c.countedYen - c.bookYen,
    reason: c.reason,
    countedByName: ctx.nameOf(c.countedBy),
    witnessName: c.witnessId ? ctx.nameOf(c.witnessId) : '',
    createdAt: c.createdAt,
  });

  const entryOr404 = (id: string): CashEntryRow => {
    const e = cash.entry(id);
    if (!e) throw notFound();
    return e;
  };

  const stale = () => new DomainError('conflict', 'ほかの人が先に変更しました。読み直してください。');

  // ---- the section

  app.get('/api/books/ledger/cash', async (request): Promise<CashScreen> => {
    const { user, ledger } = open(request, 'viewer');
    const q = deps.parse(z.strictObject({ fiscalYear: fiscalYear.optional() }), request.query);
    const year = q.fiscalYear ?? ctx.thisYear();
    const { from, to } = fiscalRange(year, ledger.startMonth());
    const today = ctx.today();
    const accounts = accountsById();
    const cashIds = cash.cashAccountIds();
    const cashAccounts: CashAccountView[] = cashIds.map((id) => ({ accountId: id, title: titleOf(accounts, id), active: accounts.get(id)?.active === 1, balanceYen: moneyBalance(ledger, id, today) }));
    const all = ctx.store.accounts();
    return {
      fiscalYear: year,
      today,
      me: { id: user.id, canEdit: ctx.can(user, 'accounting.confirm') },
      settings: { checkYen: cash.checkYen(), accountIds: cash.savedAccountIds(), version: cash.settingsVersion() },
      cashAccounts,
      moneyAccounts: all.filter((a) => a.money === 1 && a.active === 1).map((a) => ({ accountId: a.id, title: accountTitle(a) })),
      categories: all.filter((a) => a.money !== 1 && a.active === 1 && (a.kind === 'income' || a.kind === 'expense')).map((a) => ({ id: a.id, title: accountTitle(a), kind: a.kind as 'income' | 'expense' })),
      witnesses: witnesses(),
      pending: cash.waiting().map((e) => entryView(ledger, accounts, e, user)),
      entries: cash.entriesBetween(from, to).map((e) => entryView(ledger, accounts, e, user)),
      counts: cash.countsBetween(from, to).map((c) => countView(accounts, c)),
      closedThrough: ledger.closedThrough(),
    };
  });

  // ---- a movement of cash

  app.post('/api/books/ledger/cash/entries', async (request, reply) => {
    const { user, ledger } = open(request, 'editor');
    const body = deps.parse(z.strictObject({ clientToken: token, entry: z.unknown() }), request.body);
    const again = cash.entryByToken(body.clientToken);
    if (again) return { entry: entryView(ledger, accountsById(), again, user) };
    const input = ctx.checked(() => validateCashEntry(body.entry));
    if (input.date > ctx.today()) invalid('date', '日付に、まだ来ていない日は選べません。');
    const cashIds = cash.cashAccountIds();
    if (input.kind === 'move') {
      if (!cashIds.includes(input.accountId) && !cashIds.includes(input.toAccountId!)) invalid('toAccountId', '移す元か先の、どちらかに現金の口座を選んでください。');
    } else if (!cashIds.includes(input.accountId)) {
      invalid('accountId', '現金の口座を選んでください（現金の口座は「設定」で選べます）。');
    }
    checkWitness(user, input.witnessId);
    const checkYen = cash.checkYen();
    const needsCheck = input.amountYen >= checkYen;
    if (needsCheck && input.witnessId === null) invalid('witnessId', `${yen(checkYen)}以上の出し入れは、立ち会った人を選んでください（その人がアプリで確認します）。`);
    const now = deps.clock();
    const row = ctx.checked(() =>
      ctx.store.tx(() => {
        const twice = cash.entryByToken(body.clientToken);
        if (twice) return twice;
        const id = newCashEntryId();
        const tx: TxInput = {
          kind: input.kind,
          date: input.date,
          accrualDate: input.date,
          amountYen: input.amountYen,
          accountId: input.accountId,
          toAccountId: input.kind === 'move' ? input.toAccountId : null,
          categoryId: input.kind === 'move' ? null : input.categoryId,
          toCategoryId: null,
          counterparty: input.counterparty,
          memo: input.memo,
          department: input.department,
          source: 'cash',
          sourceRef: id,
        };
        const made = createTx(ledger, tx, { by: 'cash', actor: user.id, now });
        const e = cash.insertEntry({ id, clientToken: body.clientToken, txId: made.id, date: made.date, enteredBy: user.id, enteredAt: now, witnessId: input.witnessId, needsCheck, checkYen });
        ctx.store.addHistory('cash', id, user.id, now, 'cash_entered', { amountYen: input.amountYen, needsCheck });
        return e;
      }),
    );
    ctx.changed();
    return reply.code(201).send({ entry: entryView(ledger, accountsById(), row, user) });
  });

  /** The person who watched checks a movement of the line or more (本人以外の確認). Nothing is written in the book. */
  app.post('/api/books/ledger/cash/entries/:entryId/confirm', async (request) => {
    const { user, ledger } = open(request, 'viewer');
    const { entryId } = deps.parse(entryParams, request.params);
    const body = deps.parse(versionBody, request.body);
    const e = entryOr404(entryId);
    requireNotSelf(user.id, e.enteredBy, '自分で入れた出し入れは、自分で確認できません。立ち会った人が確認します。');
    if (e.witnessId !== user.id) throw new DomainError('forbidden', '確認できるのは、立ち会った人として選ばれた人だけです。');
    const now = deps.clock();
    ctx.store.tx(() => {
      const current = cash.entry(entryId)!;
      if (current.version !== body.expectedVersion) throw stale();
      const state = stateOf(current);
      if (state !== 'pending') throw new DomainError('conflict', `この出し入れは「${CASH_STATE_LABELS[state]}」です。読み直してください。`);
      cash.markChecked(entryId, user.id, now);
      ctx.store.addHistory('cash', entryId, user.id, now, 'cash_confirmed', { amountYen: ledger.tx(current.txId)?.amountYen ?? 0 });
    });
    return { entry: entryView(ledger, accountsById(), cash.entry(entryId)!, user) };
  });

  /** The person who watched sends a movement back: its transaction is withdrawn, with the reason. */
  app.post('/api/books/ledger/cash/entries/:entryId/return', async (request) => {
    const { user, ledger } = open(request, 'viewer');
    const { entryId } = deps.parse(entryParams, request.params);
    const body = deps.parse(reasonBody, request.body);
    const e = entryOr404(entryId);
    requireNotSelf(user.id, e.enteredBy, '自分で入れた出し入れは、自分で差し戻せません。取り消すときは「取り消す」を使います。');
    if (e.witnessId !== user.id) throw new DomainError('forbidden', '差し戻せるのは、立ち会った人として選ばれた人だけです。');
    const reason = reasonOf(body.reason, '差し戻す理由を書いてください（例：金額が違う）。');
    withdraw(ledger, user, entryId, body.expectedVersion, 'returned', reason, ['pending']);
    return { entry: entryView(ledger, accountsById(), cash.entry(entryId)!, user) };
  });

  /** 会計の確定 withdraws a movement (its transaction stays in the book, marked 取り消し, with the reason). */
  app.post('/api/books/ledger/cash/entries/:entryId/void', async (request) => {
    const { user, ledger } = open(request, 'editor');
    const { entryId } = deps.parse(entryParams, request.params);
    const body = deps.parse(reasonBody, request.body);
    entryOr404(entryId);
    const reason = reasonOf(body.reason, '取り消す理由を書いてください（例：金額の打ち間違い）。');
    withdraw(ledger, user, entryId, body.expectedVersion, 'voided', reason, ['pending', 'confirmed', 'recorded']);
    return { entry: entryView(ledger, accountsById(), cash.entry(entryId)!, user) };
  });

  function withdraw(ledger: LedgerStore, user: User, entryId: string, expectedVersion: number, kind: 'returned' | 'voided', reason: string, from: CashEntryState[]): void {
    const now = deps.clock();
    ctx.checked(() =>
      ctx.store.tx(() => {
        const current = cash.entry(entryId)!;
        if (current.version !== expectedVersion) throw stale();
        const state = stateOf(current);
        if (!from.includes(state)) throw new DomainError('conflict', `この出し入れは「${CASH_STATE_LABELS[state]}」です。読み直してください。`);
        const t = ledger.tx(current.txId);
        if (!t) throw notFound();
        if (!t.voided) voidTx(ledger, t.id, t.version, reason, { by: 'cash', actor: user.id, now });
        cash.markVoided(entryId, kind, reason, user.id, now);
        ctx.store.addHistory('cash', entryId, user.id, now, kind === 'returned' ? 'cash_returned' : 'cash_voided', { amountYen: t.amountYen, reason });
      }),
    );
    ctx.changed();
  }

  // ---- counting the safe (実査)

  app.get('/api/books/ledger/cash/balance', async (request): Promise<CashBalance> => {
    const { ledger } = open(request, 'viewer');
    const q = deps.parse(z.strictObject({ accountId: z.string().regex(ACCOUNT_ID), date: day }), request.query);
    return ctx.checked(() => {
      if (!cash.cashAccountIds().includes(q.accountId)) throw new BooksValidationError('accountId', '現金の口座を選んでください。');
      const bookYen = moneyBalance(ledger, q.accountId, q.date);
      const pendingCount = cash.waiting().filter((e) => {
        const t = ledger.tx(e.txId);
        return t !== null && t.date <= q.date && (t.accountId === q.accountId || t.toAccountId === q.accountId);
      }).length;
      return { accountId: q.accountId, date: q.date, bookYen, pendingCount };
    });
  });

  app.post('/api/books/ledger/cash/counts', async (request, reply) => {
    const { user, ledger } = open(request, 'editor');
    const body = deps.parse(z.strictObject({ clientToken: token, count: z.unknown() }), request.body);
    const again = cash.countByToken(body.clientToken);
    if (again) return { count: countView(accountsById(), again) };
    const input = ctx.checked(() => validateCashCount(body.count));
    if (input.countedOn > ctx.today()) invalid('countedOn', '数えた日に、まだ来ていない日は選べません。');
    if (!cash.cashAccountIds().includes(input.accountId)) invalid('accountId', '数えた口座には現金の口座を選んでください。');
    checkWitness(user, input.witnessId);
    const now = deps.clock();
    const row = ctx.checked(() =>
      ctx.store.tx(() => {
        const twice = cash.countByToken(body.clientToken);
        if (twice) return twice;
        // The book's balance of that day as it is now: the same figure as the 出納帳 and 残高と予算 (ledger/read.ts).
        const bookYen = moneyBalance(ledger, input.accountId, input.countedOn);
        const difference = input.countedYen - bookYen;
        if (difference !== 0 && !input.reason) {
          throw new BooksValidationError('reason', `数えた額が帳簿の残高（${yen(bookYen)}）と ${yen(Math.abs(difference))} 違います。差の理由を書いてください。`);
        }
        const c = cash.addCount(input, bookYen, body.clientToken, user.id, now);
        ctx.store.addHistory('cash', c.id, user.id, now, 'cash_counted', { countedYen: c.countedYen, bookYen });
        return c;
      }),
    );
    ctx.changed();
    return reply.code(201).send({ count: countView(accountsById(), row) });
  });

  // ---- settings: the line of the second person's check, the cash accounts

  app.put('/api/books/ledger/cash/settings', async (request) => {
    const { user } = open(request, 'editor');
    const body = deps.parse(z.strictObject({ expectedVersion: z.number().int().min(1), settings: z.unknown() }), request.body);
    const input = ctx.checked(() => validateCashSettings(body.settings));
    const money = new Set(ctx.store.accounts().filter((a) => a.money === 1).map((a) => a.id));
    if (input.accountIds.some((id) => !money.has(id))) invalid('accountIds', '現金の口座には、口座（現金・預金）の科目を選んでください。');
    const now = deps.clock();
    ctx.store.tx(() => {
      if (cash.settingsVersion() !== body.expectedVersion) throw stale();
      cash.saveSettings(input.checkYen, input.accountIds);
      ctx.store.addHistory('cash', 'settings', user.id, now, 'cash_settings', { checkYen: input.checkYen, accounts: input.accountIds.length });
    });
    return { settings: { checkYen: cash.checkYen(), accountIds: cash.savedAccountIds(), version: cash.settingsVersion() } };
  });
}
