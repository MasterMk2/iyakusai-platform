import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ACCOUNT_ID, type DepositToBook } from '../../../shared/books.js';
import { ORG_KIND_LABELS } from '../../../shared/organizations.js';
import { validateReason } from '../../../shared/books-ledger.js';
import { DomainError } from '../../domain/types.js';
import type { PaymentsStore } from '../../payments/store.js';
import type { BooksRouteContext } from '../context.js';
import { bookMode, createTx, LedgerRefused, LedgerStore, linkLine, unlinkLine, voidTx, type LinkRow } from '../ledger/index.js';
import { depositLineRef } from '../ledger/payments-links.js';
import type { BooksStore } from '../store.js';

// 入金から記帳、切り替えのあと (版 '2', P1-6, 2026-12-04): the deposits the payments screen confirmed against an invoice
// go into the single-entry book as 収入 (source 'payments', the deposit's id), tied to the deposit's statement line in
// the same write, so the same bank line cannot be booked twice (by the statements of C either). A deposit already in
// the books some other way is tied to nothing with a note. Taking a booking back unties the line and withdraws the
// transaction together. The answers have the shape of the old screen's (DepositsPane): `journalId`/`journalNumber`
// carry the transaction's id and number (T-2026-000123).
// Not yet: invoices as 未収 (syncItems('payments')) — 要件 §9 の 11 で決めた数え方は次の PR。

const DEPOSIT_ID = /^dp_[0-9a-f]{16}$/;
const MARK_NOTE = '別に記帳済み（弥生など）';

interface Confirmed {
  deposit_id: string;
  booked_on: string;
  description: string;
  amount_yen: number;
  number: string;
  org_id: string;
  org_name: string;
}

export interface LedgerDeposits {
  toBook: DepositToBook[];
  booked: (DepositToBook & { journalNumber: string })[];
  markedElsewhere: (DepositToBook & { note: string })[];
  takenBack: (DepositToBook & { journalNumber: string })[];
}

/** Each confirmed deposit (once) with the live links of its statement line (either import's), and the bookings whose confirmation was taken back. */
export function ledgerDeposits(books: BooksStore, payments: PaymentsStore, orgKind: (orgId: string) => { name: string | null; kind: string }, suggested: (kind: string) => string | null): LedgerDeposits {
  const ledger = LedgerStore.of(books);
  const seen = new Set<string>();
  const out: LedgerDeposits = { toBook: [], booked: [], markedElsewhere: [], takenBack: [] };
  const view = (c: Confirmed): DepositToBook => {
    const org = orgKind(c.org_id);
    return {
      depositId: c.deposit_id,
      bookedOn: c.booked_on,
      description: c.description,
      amountYen: c.amount_yen,
      invoiceNumber: c.number,
      orgName: org.name ?? c.org_name,
      orgKind: org.kind,
      orgKindLabel: ORG_KIND_LABELS[org.kind as keyof typeof ORG_KIND_LABELS] ?? org.kind,
      suggestedAccountId: suggested(org.kind),
      journalId: null,
      unconfirmedSince: false,
    };
  };
  for (const c of payments.confirmedDeposits() as Confirmed[]) {
    if (seen.has(c.deposit_id)) continue;
    seen.add(c.deposit_id);
    const d = payments.deposit(c.deposit_id);
    if (!d) continue;
    const links = ledger.liveLinksOfKey(depositLineRef(payments, d).key);
    const tied = links.find((l) => l.txId !== null);
    if (tied) {
      const tx = ledger.tx(tied.txId!);
      out.booked.push({ ...view(c), journalId: tied.txId, journalNumber: tx?.number ?? '' });
    } else if (links.length > 0) out.markedElsewhere.push({ ...view(c), note: links[0]!.note });
    else out.toBook.push(view(c));
  }
  // A booking whose deposit is no longer confirmed (the payments screen took it back): it needs a look.
  for (const tx of ledger.txs("voided=0 AND source='payments'")) {
    const depositId = (tx.sourceRef ?? '').split('#')[0]!;
    if (seen.has(depositId)) continue;
    out.takenBack.push({
      depositId,
      bookedOn: tx.date,
      description: tx.memo,
      amountYen: tx.amountYen,
      invoiceNumber: '',
      orgName: tx.counterparty,
      orgKind: '',
      orgKindLabel: '',
      suggestedAccountId: null,
      journalId: tx.id,
      unconfirmedSince: true,
      journalNumber: tx.number,
    });
  }
  return out;
}

export function registerLedgerDepositRoutes(app: FastifyInstance, ctx: BooksRouteContext): void {
  const { store, deps } = ctx;
  const inLedger = () =>
    ctx.checked(() => {
      if (bookMode(store) !== 'ledger') throw new LedgerRefused('ledger_inactive');
    });
  const payments = (): PaymentsStore => {
    if (!deps.payments) throw new DomainError('conflict', '入金確認が使えないので、入金を記帳できません。');
    return deps.payments;
  };
  const settings = () => ({
    depositMoneyAccountId: store.setting<string | null>('depositMoneyAccountId', null),
    depositAccountByKind: store.setting<Record<string, string | null>>('depositAccountByKind', {}),
  });
  const state = () => {
    const byKind = settings().depositAccountByKind;
    return ledgerDeposits(
      store,
      payments(),
      (orgId) => {
        const org = deps.organizations?.get(orgId) ?? null;
        return { name: org?.data.name ?? null, kind: org?.data.kind ?? 'other' };
      },
      (kind) => byKind[kind] ?? null,
    );
  };
  const lineOf = (depositId: string) => {
    const p = payments();
    const d = p.deposit(depositId);
    if (!d) throw new DomainError('conflict', '入金確認にこの入金がありません。読み直してください。');
    return depositLineRef(p, d);
  };
  const w = (actor: string) => ({ actor, now: deps.clock() });
  const depositBody = z.strictObject({ depositId: z.string().regex(DEPOSIT_ID) });
  // The count on the section's switch (版 '2' only): confirmed deposits not in the books yet.
  ctx.addSummaryCount('deposits', () => (bookMode(store) === 'ledger' && deps.payments ? state().toBook.length : 0));

  app.get('/api/books/ledger/deposits', async (request) => {
    ctx.viewer(request);
    inLedger();
    const s = state();
    const views = ctx.accountViews();
    return {
      paymentsAvailable: deps.payments !== null,
      ...s,
      settings: settings(),
      moneyAccounts: views.filter((a) => a.active && a.money),
      incomeAccounts: views.filter((a) => a.active && a.kind === 'income'),
    };
  });

  app.post('/api/books/ledger/deposits/book', async (request) => {
    const user = ctx.editor(request);
    inLedger();
    const body = deps.parse(
      z.strictObject({ items: z.array(z.strictObject({ depositId: z.string().regex(DEPOSIT_ID), moneyAccountId: z.string().regex(ACCOUNT_ID), accountId: z.string().regex(ACCOUNT_ID) })).min(1).max(200) }),
      request.body,
    );
    const toBook = new Map(state().toBook.map((d) => [d.depositId, d]));
    const ledger = LedgerStore.of(store);
    const booked = ctx.checked(() =>
      ledger.run(() => {
        for (const item of body.items) {
          const d = toBook.get(item.depositId);
          if (!d) throw new DomainError('conflict', '記帳できない入金があります（確定されていない・もう帳簿にある）。読み直してください。');
          createTx(
            ledger,
            {
              kind: 'income',
              date: d.bookedOn,
              accrualDate: d.bookedOn,
              amountYen: d.amountYen,
              accountId: item.moneyAccountId,
              toAccountId: null,
              categoryId: item.accountId,
              toCategoryId: null,
              counterparty: d.orgName,
              memo: `入金 ${d.orgName}（請求 ${d.invoiceNumber}）`.slice(0, 200),
              department: '',
              source: 'payments',
              sourceRef: d.depositId,
            },
            { ...w(user.id), by: 'payments', line: lineOf(d.depositId) },
          );
        }
        return body.items.length;
      }),
    );
    ctx.changed();
    return { booked };
  });

  app.post('/api/books/ledger/deposits/mark', async (request) => {
    const user = ctx.editor(request);
    inLedger();
    const body = deps.parse(z.strictObject({ depositId: z.string().regex(DEPOSIT_ID), note: z.string().max(400) }), request.body);
    if (!state().toBook.some((d) => d.depositId === body.depositId)) throw new DomainError('conflict', '印を付けられない入金です（確定されていない・もう帳簿にある）。読み直してください。');
    ctx.checked(() => linkLine(LedgerStore.of(store), lineOf(body.depositId), [], body.note.trim() || MARK_NOTE, w(user.id)));
    ctx.changed();
    return { marked: true };
  });

  app.post('/api/books/ledger/deposits/unmark', async (request) => {
    const user = ctx.editor(request);
    inLedger();
    const body = deps.parse(depositBody, request.body);
    const ledger = LedgerStore.of(store);
    const line = lineOf(body.depositId);
    const links = ledger.liveLinksOfKey(line.key);
    if (links.length === 0 || links.some((l) => l.txId !== null) || links.some((l) => l.lineKind !== 'payments_deposit')) {
      throw new DomainError('conflict', 'この入金に、入金確認で付けた「別に記帳済み」の印はありません。読み直してください。');
    }
    ctx.checked(() => unlinkLine(ledger, line.key, '「別に記帳済み」の印を外した', w(user.id)));
    ctx.changed();
    return { unmarked: true };
  });

  /** Takes a booking back: the line is untied and the transaction withdrawn, with the reason (both kept in the history). */
  app.post('/api/books/ledger/deposits/unbook', async (request) => {
    const user = ctx.editor(request);
    inLedger();
    const body = deps.parse(z.strictObject({ depositId: z.string().regex(DEPOSIT_ID), reason: z.string().max(400) }), request.body);
    const reason = ctx.checked(() => validateReason(body.reason));
    const ledger = LedgerStore.of(store);
    const txs = ledger.txs("voided=0 AND source='payments' AND (source_ref=? OR substr(source_ref,1,?)=?)", body.depositId, body.depositId.length + 1, `${body.depositId}#`);
    if (txs.length === 0) throw new DomainError('conflict', 'この入金から記帳した取引はありません。読み直してください。');
    ctx.checked(() =>
      ledger.run(() => {
        const keys = new Set(txs.map((t) => ledger.liveLinkOfTx(t.id)).filter((l): l is LinkRow => l !== null).map((l) => l.lineKey));
        for (const key of keys) unlinkLine(ledger, key, reason, w(user.id));
        for (const t of txs) voidTx(ledger, t.id, ledger.tx(t.id)!.version, reason, { ...w(user.id), by: 'payments' });
      }),
    );
    ctx.changed();
    return { unbooked: txs.length };
  });
}
