import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { ACCOUNT_ID, BOOKS_LIMITS, CLAIM_ID, fiscalRange, PREAPPROVAL_ABOVE_YEN, validateClaim, validateNote, yen, type AccountView, type ClaimsOverview, type ClaimView } from '../../../shared/books.js';
import { DomainError, notFound, type User } from '../../domain/types.js';
import { historyDetail, type BooksRouteContext } from '../context.js';
import { bookMode } from '../ledger/mode.js';
import { ownedBySelf, requireNotSelf } from '../not-self.js';
import { CLAIMS_REFUND_FEATURE, type ClaimsRefundExtra } from '../../../shared/books-claims.js';
import { refundCipherOf, refundSummaries } from './refund-routes.js';
import { BooksRefused, journalNumber, type AccountRow, type HistoryRow } from '../store.js';
import { ClaimImported, ClaimNotMoved, claimNumber, claimsStore, type ClaimRow } from './store.js';
import { claimAccrualJournal, claimPaymentJournal, claimViews } from './views.js';

// Reimbursement claims (立替精算) at /api/books/claims, moved here from routes.ts unchanged (2026-12-03, P0a): the same
// paths, answers, permissions and messages. Every committee member files and follows their own claims; 会計を見る sees
// every claim; 会計の確定 approves, turns down and pays back (not their own: not-self.ts). In the books of version '1'
// an approval books 費用 / 立替金 and a payment back 立替金 / 口座 (claims/views.ts). In the single-entry book (版 '2',
// A-2) an approval puts the claim on the list of 未払 and a payment back makes one 支出 (claims/store.ts); taking either
// back needs a reason there (細則草案 第10条).

// Someone other than the claimant checks a claim (2026-12-03, the chair's decision; the draft by-laws ask that a payment
// to a person is checked by someone other than that person): an accountant's own claim is approved and paid back by
// another member with 会計の確定, and its payment is not undone by its claimant either. Taking it back (取り下げ) stays.
const NOT_OWN_APPROVAL = 'ご自身の申請は承認できません。ほかの「会計の確定」の権限がある人に確認を頼んでください。';
const NOT_OWN_PAYMENT = 'ご自身の申請は返金済みにできません。ほかの「会計の確定」の権限がある人に頼んでください。';
const NOT_MOVED = 'この申請は単式の帳簿への切り替えの前に承認（返金）したもので、まだ新しい帳簿に移していません。移し替えが済むまで、返金と取り消しはできません。会計課に知らせてください。';
const IMPORTED = 'この申請は、帳簿にある立替と返金の仕訳から、あとで記録した過去分です。ここでは取り消せません。直すときは帳簿の仕訳を記帳の画面で直し、会計課に知らせてください。';
const REASON_NEEDED = '取り消しの理由を書いてください（帳簿の記録に残ります）。';

const token = z.string().regex(/^[A-Za-z0-9_-]{16,64}$/);
const version = z.number().int().min(1);
const claimParams = z.strictObject({ claimId: z.string().regex(CLAIM_ID) });
const yearQuery = z.strictObject({ fiscalYear: z.coerce.number().int().min(BOOKS_LIMITS.fiscalYearMin).max(BOOKS_LIMITS.fiscalYearMax).optional() });
const note = z.string().max(BOOKS_LIMITS.note * 2).optional();

/** The words of a claim's history entries (null: not a claim's action). */
export function claimHistoryText(h: HistoryRow): string | null {
  const { n, s, withNote } = historyDetail(h);
  switch (h.action) {
    case 'claim_submitted':
      return `申請しました（${yen(n('amountYen'))}）`;
    case 'claim_updated':
      return `申請を直しました（${yen(n('amountYen'))}）`;
    case 'claim_resubmitted':
      return `直して出し直しました（${yen(n('amountYen'))}）`;
    case 'claim_withdrawn':
      return '取り下げました';
    case 'claim_rejected':
      return withNote('差し戻しました');
    case 'claim_approved':
      return h.detail?.journal !== undefined ? `承認して帳簿に入れました（${journalNumber(n('journal'))}）` : '承認して返金待ち（未払）に載せました';
    case 'claim_unapproved':
      return withNote('承認を取り消しました');
    case 'claim_paid':
      return `返金しました（${s('paidOn')}・${h.detail?.journal !== undefined ? journalNumber(n('journal')) : s('tx')}）`;
    case 'claim_unpaid':
      return withNote('返金を取り消しました');
    case 'claim_imported':
      return `帳簿の立替（${s('accrual')}）と返金（${s('payment')}・${s('paidOn')}）から、過去分として記録しました（${yen(n('amountYen'))}）`;
    default:
      return null;
  }
}

/**
 * Who adds or takes off a claim's receipt: its member while the claim can still change, or 会計の確定. Someone who
 * cannot see the claim gets 404; a member who sees it but may not change it, 403.
 */
export function checkClaimReceiptWrite(ctx: BooksRouteContext, user: User, claimId: string): void {
  const row = claimsStore(ctx.store).claim(claimId);
  if (!row) throw notFound();
  const own = row.claimant_id === user.id && (row.state === 'submitted' || row.state === 'rejected');
  if (!own && !ctx.can(user, 'accounting.confirm')) {
    if (row.claimant_id !== user.id && !ctx.can(user, 'accounting.view')) throw notFound();
    throw new DomainError('forbidden', '確認が済んだ申請の領収書は、会計課だけが付け外しできます。');
  }
}

/** Who opens a claim's receipt: its member, or 会計を見る. */
export function canReadClaimReceipt(ctx: BooksRouteContext, user: User, claimId: string): boolean {
  const c = claimsStore(ctx.store).claim(claimId);
  return c !== null && (c.claimant_id === user.id || ctx.can(user, 'accounting.view'));
}

export function registerClaimsRoutes(app: FastifyInstance, ctx: BooksRouteContext): void {
  const { store, deps } = ctx;
  const claims = claimsStore(store);
  ctx.addHistoryText(claimHistoryText);

  const claimRow = (id: string): ClaimRow => {
    const row = claims.claim(id);
    if (!row) throw notFound();
    return row;
  };
  const claimOf = (row: ClaimRow, viewerId: string): ClaimView => claimViews(store, ctx.books(), [row], viewerId)[0]!;
  /** The claimant, or someone who sees the books. Anyone else gets 404 (a claim's number says nothing). */
  const claimReader = (request: FastifyRequest, id: string): { user: User; row: ClaimRow } => {
    const user = ctx.member(request);
    const row = claimRow(id);
    if (row.claimant_id !== user.id && !ctx.can(user, 'accounting.view')) throw notFound();
    return { user, row };
  };
  const spendingAccounts = (): AccountView[] => ctx.accountViews().filter((a) => a.active && a.kind === 'expense');
  /** The books work on the single-entry book (版 '2'). */
  const inLedger = () => bookMode(store) === 'ledger';
  /** ctx.checked, and a claim not moved to the single-entry book yet answers 409 with its own words. */
  const checked = <T>(fn: () => T): T =>
    ctx.checked(() => {
      try {
        return fn();
      } catch (err) {
        if (err instanceof ClaimNotMoved) throw new DomainError('conflict', NOT_MOVED);
        if (err instanceof ClaimImported) throw new DomainError('conflict', IMPORTED);
        throw err;
      }
    });
  /** The reason of taking back: required in the single-entry book, optional (a default) in version '1'. */
  const takeBackReason = (raw: string | undefined): string => {
    const text = ctx.checked(() => validateNote(raw, '取り消しの理由'));
    if (inLedger() && !text) throw new DomainError('validation', REASON_NEEDED, { field: 'note' });
    return text;
  };

  /** While the refund part is on (担当 A): the claimants' refund accounts as this viewer may see them. Absent while off. */
  const refundExtra = (claimantIds: string[], viewer: User): ClaimsRefundExtra | Record<string, never> =>
    ctx.featureOn(CLAIMS_REFUND_FEATURE) ? { refunds: refundSummaries(ctx, claimantIds, viewer), refundAvailable: refundCipherOf(ctx) !== null } : {};

  app.get('/api/books/claims', async (request): Promise<ClaimsOverview & { accounts: AccountView[]; departments: string[]; preapprovalAboveYen: number; moneyAccounts: AccountView[] | null } & Partial<ClaimsRefundExtra>> => {
    const user = ctx.member(request);
    const q = deps.parse(yearQuery, request.query);
    const fiscalYear = q.fiscalYear ?? ctx.thisYear();
    const b = ctx.books();
    const mine = claimViews(store, b, claims.claimsOf(user.id, fiscalYear), user.id);
    const sees = ctx.can(user, 'accounting.view');
    let submitted: ClaimView[] | null = null;
    let approved: ClaimView[] | null = null;
    let closed: ClaimView[] | null = null;
    let owed: ClaimsOverview['owed'] = null;
    if (sees) {
      const all = claimViews(store, b, claims.claimsOfYear(fiscalYear), user.id);
      // Waiting for a check: of any year (a claim filed at the turn of the year is not lost in the other year).
      submitted = claimViews(store, b, claims.allClaims().filter((c) => c.state === 'submitted'), user.id);
      closed = all.filter((c) => c.state === 'paid' || c.state === 'rejected' || c.state === 'withdrawn');
      // Owed: approved claims of any year (December's are paid in January).
      approved = claimViews(store, b, claims.owedClaims(), user.id);
      const by = new Map<string, { claimantId: string; claimantName: string; count: number; amountYen: number }>();
      for (const c of approved) {
        const o = by.get(c.claimantId) ?? { claimantId: c.claimantId, claimantName: c.claimantName, count: 0, amountYen: 0 };
        o.count += 1;
        o.amountYen += c.amountYen;
        by.set(c.claimantId, o);
      }
      owed = [...by.values()].sort((x, y) => x.claimantName.localeCompare(y.claimantName, 'ja'));
    }
    return {
      fiscalYear,
      mine,
      submitted,
      approved,
      closed,
      owed,
      accounts: spendingAccounts(),
      departments: ctx.departmentsOf(user),
      preapprovalAboveYen: PREAPPROVAL_ABOVE_YEN,
      moneyAccounts: ctx.can(user, 'accounting.confirm') ? ctx.accountViews().filter((a) => a.active && a.money) : null,
      ...refundExtra([user.id, ...(submitted ?? []).map((c) => c.claimantId), ...(approved ?? []).map((c) => c.claimantId)], user),
    };
  });

  app.get('/api/books/claims/:claimId', async (request) => {
    const { claimId } = deps.parse(claimParams, request.params);
    const { user, row } = claimReader(request, claimId);
    return { claim: claimOf(row, user.id), history: store.history('claim', claimId).map(ctx.historyView), ...refundExtra([row.claimant_id], user) };
  });

  const claimInput = (raw: unknown) => {
    const input = ctx.checked(() => validateClaim(raw));
    if (input.accountId) {
      const a = store.account(input.accountId);
      if (!a || a.kind !== 'expense' || a.active !== 1) throw new DomainError('validation', '科目を選び直してください（支出の科目）。', { field: 'accountId' });
    }
    return input;
  };

  app.post('/api/books/claims', async (request, reply) => {
    const user = ctx.member(request);
    const body = deps.parse(z.strictObject({ clientToken: token, claim: z.unknown() }), request.body);
    const input = claimInput(body.claim);
    const row = ctx.checked(() => claims.createClaim(input, ctx.yearOf(input.spentOn), { id: user.id, name: user.displayName }, body.clientToken, deps.clock()));
    ctx.changed();
    return reply.code(201).send({ claim: claimOf(row, user.id) });
  });

  app.put('/api/books/claims/:claimId', async (request) => {
    const user = ctx.member(request);
    const { claimId } = deps.parse(claimParams, request.params);
    const body = deps.parse(z.strictObject({ expectedVersion: version, claim: z.unknown() }), request.body);
    const before = claimRow(claimId);
    if (before.claimant_id !== user.id) throw notFound();
    const input = claimInput(body.claim);
    const row = ctx.checked(() => claims.updateClaim(claimId, body.expectedVersion, input, ctx.yearOf(input.spentOn), user.id, deps.clock()));
    if (!row) throw notFound();
    ctx.changed();
    return { claim: claimOf(row, user.id) };
  });

  app.post('/api/books/claims/:claimId/withdraw', async (request) => {
    const user = ctx.member(request);
    const { claimId } = deps.parse(claimParams, request.params);
    const body = deps.parse(z.strictObject({ expectedVersion: version }), request.body);
    if (claimRow(claimId).claimant_id !== user.id) throw notFound();
    const row = ctx.checked(() => claims.setClaimState(claimId, body.expectedVersion, ['submitted', 'rejected'], 'withdrawn', '', user.id, deps.clock(), 'claim_withdrawn'));
    if (!row) throw notFound();
    ctx.changed();
    return { claim: claimOf(row, user.id) };
  });

  app.post('/api/books/claims/:claimId/reject', async (request) => {
    const user = ctx.editor(request);
    const { claimId } = deps.parse(claimParams, request.params);
    const body = deps.parse(z.strictObject({ expectedVersion: version, note }), request.body);
    const text = ctx.checked(() => validateNote(body.note, '差し戻しの理由'));
    if (!text) throw new DomainError('validation', '差し戻しの理由を書いてください（申請した人に見えます）。', { field: 'note' });
    const row = ctx.checked(() => claims.setClaimState(claimId, body.expectedVersion, ['submitted'], 'rejected', text, user.id, deps.clock(), 'claim_rejected'));
    if (!row) throw notFound();
    ctx.changed();
    return { claim: claimOf(row, user.id) };
  });

  const claimAccount = (): AccountRow => {
    const id = store.setting<string | null>('claimAccountId', null);
    const a = id ? store.account(id) : null;
    if (!a) throw new BooksRefused('claim_account_unset');
    return a;
  };

  app.post('/api/books/claims/:claimId/approve', async (request) => {
    const user = ctx.editor(request);
    const { claimId } = deps.parse(claimParams, request.params);
    const body = deps.parse(z.strictObject({ expectedVersion: version, accountId: z.string().regex(ACCOUNT_ID) }), request.body);
    const spending = store.account(body.accountId);
    if (!spending || spending.active !== 1 || spending.money === 1) throw new DomainError('validation', '科目を選び直してください。', { field: 'accountId' });
    // In the single-entry book the payment back is a 支出 of this 科目: a 科目 of spending only.
    if (inLedger() && spending.kind !== 'expense') throw new DomainError('validation', '科目を選び直してください（支出の科目）。', { field: 'accountId' });
    requireNotSelf(user.id, claims.claim(claimId)?.claimant_id, NOT_OWN_APPROVAL);
    const row = checked(() => {
      // The single-entry book needs no 立替金 account: the claim is owed on the list of 未払.
      if (inLedger()) return claims.approveClaimInLedger(claimId, body.expectedVersion, body.accountId, user.id, deps.clock());
      const owed = claimAccount();
      return claims.approveClaim(claimId, body.expectedVersion, body.accountId, (c) => claimAccrualJournal(c, spending, owed, ctx.yearOf(c.spent_on)), user.id, deps.clock());
    });
    if (!row) throw notFound();
    ctx.changed();
    return { claim: claimOf(row, user.id) };
  });

  app.post('/api/books/claims/:claimId/unapprove', async (request) => {
    const user = ctx.editor(request);
    const { claimId } = deps.parse(claimParams, request.params);
    const body = deps.parse(z.strictObject({ expectedVersion: version, note }), request.body);
    const text = takeBackReason(body.note);
    const row = checked(() => (inLedger() ? claims.unapproveClaimInLedger(claimId, body.expectedVersion, text, user.id, deps.clock()) : claims.unapproveClaim(claimId, body.expectedVersion, text, user.id, deps.clock())));
    if (!row) throw notFound();
    ctx.changed();
    return { claim: claimOf(row, user.id) };
  });

  app.post('/api/books/claims/pay', async (request) => {
    const user = ctx.editor(request);
    const body = deps.parse(
      z.strictObject({
        paidOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        moneyAccountId: z.string().regex(ACCOUNT_ID),
        claims: z.array(z.strictObject({ id: z.string().regex(CLAIM_ID), expectedVersion: version })).min(1).max(BOOKS_LIMITS.settleMax),
      }),
      request.body,
    );
    if (new Set(body.claims.map((c) => c.id)).size !== body.claims.length) throw new DomainError('validation', '同じ申請が 2 回選ばれています。');
    const own = ownedBySelf(user.id, body.claims.map((c) => claims.claim(c.id)), (c) => c?.claimant_id);
    if (own.length > 0) throw new DomainError('forbidden', `${own.map((c) => claimNumber(c!.fiscal_year, c!.seq)).join('・')} はご自身の申請です。${NOT_OWN_PAYMENT}`);
    const money = store.account(body.moneyAccountId);
    if (!money || money.money !== 1 || money.active !== 1) throw new DomainError('validation', '返金した口座を選び直してください。', { field: 'moneyAccountId' });
    if (!fiscalRange(ctx.yearOf(body.paidOn), store.fiscalStartMonth()) || Number.isNaN(Date.parse(`${body.paidOn}T00:00:00Z`))) throw new DomainError('validation', '返金した日を選び直してください。', { field: 'paidOn' });
    const rows = checked(() => {
      if (inLedger()) return claims.payClaimsInLedger(body.claims, body.paidOn, money.id, user.id, deps.clock()).claims;
      const owed = claimAccount();
      return claims.payClaims(body.claims, body.paidOn, money.id, (c) => claimPaymentJournal(c, owed, money, body.paidOn, ctx.yearOf(body.paidOn)), user.id, deps.clock());
    });
    ctx.changed();
    return { claims: claimViews(store, ctx.books(), rows, user.id), totalYen: rows.reduce((s, r) => s + r.amount_yen, 0) };
  });

  app.post('/api/books/claims/:claimId/unpay', async (request) => {
    const user = ctx.editor(request);
    const { claimId } = deps.parse(claimParams, request.params);
    const body = deps.parse(z.strictObject({ expectedVersion: version, note }), request.body);
    const text = takeBackReason(body.note);
    // Undoing the payment of one's own claim would put it back among the claims to pay: the same rule as paying it.
    requireNotSelf(user.id, claims.claim(claimId)?.claimant_id, NOT_OWN_PAYMENT.replace('返金済みにできません', '返金を取り消せません'));
    const row = checked(() => (inLedger() ? claims.unpayClaimInLedger(claimId, body.expectedVersion, text, user.id, deps.clock()) : claims.unpayClaim(claimId, body.expectedVersion, text, user.id, deps.clock())));
    if (!row) throw notFound();
    ctx.changed();
    return { claim: claimOf(row, user.id) };
  });
}
