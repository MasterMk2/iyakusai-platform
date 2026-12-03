import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { BOOKS_LIMITS, CLAIM_ID, tokyoDate } from '../../../shared/books.js';
import { CLAIMS_REFUND_FEATURE, EMPTY_REFUND_FIELDS, refundLine, transferFileLine, validateRefundAccount, type RefundAccountFields, type RefundAccountResponse, type RefundSummary } from '../../../shared/books-claims.js';
import { DomainError, notFound, type User } from '../../domain/types.js';
import { attachmentDisposition } from '../../http/content-disposition.js';
import { HttpError } from '../../http/http-error.js';
import type { BooksRouteContext } from '../context.js';
import { encodeShiftJis } from '../yayoi.js';
import { RefundCipher } from './refund-cipher.js';
import { refundAccountsStore } from './refund-store.js';
import { claimNumber, claimsStore } from './store.js';

// 立替精算の返金先と総合振込 (2026-12-03, 担当 A), switched on one by one (CLAIMS_REFUND_FEATURE, off by default: 404).
// - Every member keeps their own account (GET/PUT /api/books/refund-account): transfer to an account, or cash.
// - A claim's screens show the claimant's account to the claimant and to 会計の確定; 会計を見る sees whether there is
//   one and the way of taking the money (refundSummaries, used by claims/routes.ts).
// - 会計の確定 makes GMO あおぞらネット銀行's bulk transfer file (総合振込) for chosen claims waiting to be paid back,
//   one line a member. Making the file changes nothing: the claims are marked paid back after the transfer.
// Without books-refund.json (no key) the part answers 503 for saving and for the file, and says so on the screen.
// Accounts never go to the history, the logs, the spreadsheet or a demo.

const UNAVAILABLE = '返金先の保存の鍵がサーバーに設定されていません。システム課に連絡してください（立替精算のほかの操作は使えます）。';

/** The cipher of the accounts, or null when the server has no key (books-refund.json). */
export function refundCipherOf(ctx: BooksRouteContext): RefundCipher | null {
  const key = ctx.deps.refundKey ?? null;
  return key ? new RefundCipher(key) : null;
}

/** What a claim's screens show of a claimant's account to this viewer. */
export function refundSummary(ctx: BooksRouteContext, cipher: RefundCipher | null, claimantId: string, viewer: User): RefundSummary {
  const store = refundAccountsStore(ctx.store);
  const saved = store.row(claimantId);
  if (!saved) return { method: null, registered: false, unreadable: false, line: null };
  // Without the key nothing opens: the way of taking the money is still known (it is kept in clear).
  const fields = cipher ? (store.opened(claimantId, cipher)?.fields ?? null) : null;
  const line = fields ? refundLine(fields) : null;
  const seesLine = claimantId === viewer.id || ctx.can(viewer, 'accounting.confirm');
  return { method: saved.method, registered: line !== null, unreadable: fields === null, line: seesLine ? line : null };
}

export function refundSummaries(ctx: BooksRouteContext, claimantIds: Iterable<string>, viewer: User): Record<string, RefundSummary> {
  const cipher = refundCipherOf(ctx);
  return Object.fromEntries([...new Set(claimantIds)].map((id) => [id, refundSummary(ctx, cipher, id, viewer)]));
}

export function registerClaimRefundRoutes(app: FastifyInstance, ctx: BooksRouteContext): void {
  const { deps } = ctx;
  ctx.addHistoryText((h) => {
    if (h.action !== 'refund_account_set' && h.action !== 'refund_account_changed') return null;
    const how = h.detail?.method === 'cash' ? '現金' : '振込';
    return h.action === 'refund_account_set' ? `返金先を登録しました（${how}）` : `返金先を変えました（${how}）`;
  });

  const cipherOrUnavailable = (): RefundCipher => {
    const cipher = refundCipherOf(ctx);
    if (!cipher) throw new HttpError(503, { error: 'refund_unavailable', message: UNAVAILABLE });
    return cipher;
  };

  app.get('/api/books/refund-account', async (request): Promise<RefundAccountResponse> => {
    const user = ctx.member(request);
    ctx.requireFeature(CLAIMS_REFUND_FEATURE);
    const store = refundAccountsStore(ctx.store);
    const cipher = refundCipherOf(ctx);
    const row = store.row(user.id);
    if (!cipher) return { account: null, available: false, unreadable: row !== null, version: row?.version ?? 0 };
    const r = store.opened(user.id, cipher);
    if (!r) return { account: null, available: true, unreadable: false, version: 0 };
    if (!r.fields) return { account: null, available: true, unreadable: true, version: r.version };
    return { account: { method: r.method, ...r.fields, version: r.version, updatedAt: r.updatedAt }, available: true, unreadable: false, version: r.version };
  });

  app.put('/api/books/refund-account', async (request): Promise<RefundAccountResponse> => {
    const user = ctx.member(request);
    ctx.requireFeature(CLAIMS_REFUND_FEATURE);
    const body = deps.parse(z.strictObject({ expectedVersion: z.number().int().min(0), account: z.unknown() }), request.body);
    const cipher = cipherOrUnavailable();
    const input = ctx.checked(() => validateRefundAccount(body.account));
    const { method, ...fields } = input;
    const saved = ctx.checked(() => refundAccountsStore(ctx.store).set(user.id, body.expectedVersion, method, method === 'cash' && !fields.bankCode ? EMPTY_REFUND_FIELDS : fields, cipher, user.id, deps.clock()));
    const opened = refundAccountsStore(ctx.store).opened(user.id, cipher)!;
    return { account: { method: saved.method, ...opened.fields!, version: saved.version, updatedAt: saved.updated_at }, available: true, unreadable: false, version: saved.version };
  });

  /**
   * GMO あおぞらネット銀行's bulk transfer file (総合振込, CSV 当社所定: Shift_JIS, no header, one line a transfer) for
   * claims waiting to be paid back, one line a member (their claims added up). Every claim must be waiting (返金待ち),
   * not the caller's own, and its member must take the money by transfer to an account the key opens; otherwise
   * nothing is made, and the reason names the claims. Making the file changes nothing.
   */
  app.get('/api/books/claims/transfer-file', async (request, reply: FastifyReply) => {
    const user = ctx.editor(request);
    ctx.requireFeature(CLAIMS_REFUND_FEATURE);
    const q = deps.parse(z.strictObject({ claims: z.string().max(2000) }), request.query);
    const ids = [...new Set(q.claims.split(',').filter(Boolean))];
    if (ids.length === 0 || ids.length > BOOKS_LIMITS.settleMax || ids.some((id) => !CLAIM_ID.test(id))) throw new DomainError('validation', '返金する申請を選び直してください。');
    const cipher = cipherOrUnavailable();
    const claims = claimsStore(ctx.store);
    const accounts = refundAccountsStore(ctx.store);
    const problems: string[] = [];
    const byMember = new Map<string, { fields: RefundAccountFields; amountYen: number }>();
    for (const id of ids) {
      const c = claims.claim(id);
      if (!c) throw notFound();
      const number = claimNumber(c.fiscal_year, c.seq);
      // One's own claim is paid back by another member (not-self.ts), whatever its state.
      if (c.claimant_id === user.id) {
        problems.push(`${number}（ご自身の申請）`);
        continue;
      }
      if (c.state !== 'approved') {
        problems.push(`${number}（返金待ちではない）`);
        continue;
      }
      const a = accounts.opened(c.claimant_id, cipher);
      if (!a || a.method !== 'transfer' || !a.fields?.bankCode) {
        const why = !a ? '返金先が未登録' : a.method === 'cash' ? '現金で受け取る' : a.fields === null ? '返金先を読めない。登録し直しが要る' : '返金先が未登録';
        problems.push(`${number}（${c.claimant_name}さんは${why}）`);
        continue;
      }
      const o = byMember.get(c.claimant_id) ?? { fields: a.fields, amountYen: 0 };
      o.amountYen += c.amount_yen;
      byMember.set(c.claimant_id, o);
    }
    if (problems.length > 0) throw new DomainError('validation', `次の申請は振込のファイルに入れられません：${problems.join('、')}`);
    const lines = [...byMember.values()].map(({ fields, amountYen }) => transferFileLine(fields, amountYen));
    const stamp = tokyoDate(deps.now()).replace(/-/g, '');
    reply.header('Content-Type', 'text/csv; charset=shift_jis');
    reply.header('Content-Disposition', attachmentDisposition(`総合振込_立替精算_${stamp}.csv`, `transfer_${stamp}.csv`));
    reply.header('Cache-Control', 'no-store');
    return reply.send(encodeShiftJis(lines.map((l) => `${l}\r\n`).join('')));
  });
}
