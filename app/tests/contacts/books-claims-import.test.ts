import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyPastClaims, PastClaimsRefused, planPastClaims, undoPastClaims, type PastClaim } from '../../src/server/books/claims/import.js';
import { claimsStore } from '../../src/server/books/claims/store.js';
import { planClaimsMove } from '../../src/server/books/claims/switch-step.js';
import { bookVersion, LedgerStore } from '../../src/server/books/ledger/store.js';
import { conversionPreview, switchToLedger } from '../../src/server/books/ledger/switch.js';
import { journalNumber, type BooksStore, type NewJournal } from '../../src/server/books/store.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp, SESSION_COOKIE } from '../../src/server/http/app.js';
import { openDemoBooks } from '../../src/server/payments/demo.js';
import { seedState, TEST_HOST, TEST_PORT } from '../helpers.js';

// 立替精算の過去分 (claims/import.ts, 2026-12-05): claims recorded afterwards from the books' own journals of a member's
// spending (費用／立替金) and of its payment back (立替金／口座). Nothing is written to the books; the switch leaves them
// out (their journals are converted with the rest) and nothing here can take them back. Synthetic names and amounts.

vi.setConfig({ testTimeout: 60_000 });

const ORIGIN = `http://${TEST_HOST}`;
const NOW = '2026-12-15T00:00:00.000Z';
const EDITOR = 'u-editor-c';
const MEMBER = 'u-viewer-b';
const RUNNER = 'u-import-runner';

let dir: string;
let app: FastifyInstance | null = null;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-claims-import-'));
});
afterEach(async () => {
  await app?.close();
  app = null;
  rmSync(dir, { recursive: true, force: true });
});

const countOf = (books: BooksStore, table: string) => Number((books.db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n);
const ledgerRows = (books: BooksStore) => ['ledger_tx', 'ledger_items', 'ledger_line_links', 'ledger_openings'].reduce((n, t) => n + countOf(books, t), 0);
const booksShape = (books: BooksStore) => ({
  journals: books.db.prepare('SELECT id,seq,date,voided,version,memo FROM journals ORDER BY seq').all(),
  lines: countOf(books, 'lines'),
  ledger: ledgerRows(books),
});

async function demo() {
  const seed = await seedState();
  const d = openDemoBooks(path.join(dir, 'demo'), seed.users, NOW)!;
  expect(d).not.toBeNull();
  const books = d.ledger;
  app = await buildApp({ store: new StateStore(seed, null), listenPort: TEST_PORT, clock: () => NOW, demoBooks: d });
  const call = async (persona: string, method: 'GET' | 'POST', url: string, body?: unknown) => {
    const res = await app!.inject({
      method,
      url,
      headers: { host: TEST_HOST, cookie: `${SESSION_COOKIE}=${persona}`, ...(method !== 'GET' ? { origin: ORIGIN, 'x-smm-csrf': '1' } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { status: res.statusCode, json: res.json() as any };
  };
  const accountId = (name: string) => (books.db.prepare('SELECT id FROM accounts WHERE name=? ORDER BY sub LIMIT 1').get(name) as { id: string }).id;
  /** A journal as 弥生 would have brought it: two lines, debit then credit. */
  const journal = (date: string, debit: string, credit: string, amountYen: number, memo: string): string => {
    const j: NewJournal = {
      date,
      fiscalYear: Number(date.slice(0, 4)),
      form: 'compound',
      entry: null,
      counterparty: '',
      memo,
      department: '',
      source: 'yayoi',
      sourceRef: null,
      claimId: null,
      yayoiNo: '',
      yayoiKey: null,
      sticky: 0,
      lines: [
        { side: 'debit', accountId: accountId(debit), amountYen, taxClass: '対象外', department: '', partner: '' },
        { side: 'credit', accountId: accountId(credit), amountYen, taxClass: '対象外', department: '', partner: '' },
      ],
    };
    return journalNumber(books.tx(() => books.insertJournal(j, null, 'u-test', NOW)).seq);
  };
  // Two members' spending, paid back by one transfer each (the shape of the books before the app had claims).
  const a1 = journal('2026-11-02', '消耗品費', '立替金', 1_200, '合成の電池（合成メンバー立替）');
  const a2 = journal('2026-11-03', '会議費', '立替金', 800, '合成のお茶（合成メンバー立替）');
  const p1 = journal('2026-11-10', '立替金', '普通預金', 2_000, '振込 合成メンバー');
  const a3 = journal('2026-11-04', '消耗品費', '立替金', 3_300, '合成の延長コード（合成会計立替）');
  const p2 = journal('2026-11-11', '立替金', '現金', 3_300, '合成会計へ現金で返金');
  const rows: PastClaim[] = [
    { claimantId: MEMBER, claimantName: '合成メンバー', purpose: '合成の電池', payee: '合成電器', accrualRef: a1, paymentRef: p1 },
    { claimantId: MEMBER, claimantName: '合成メンバー', purpose: '合成のお茶', accrualRef: a2, paymentRef: p1 },
    { claimantId: EDITOR, claimantName: '合成会計', purpose: '合成の延長コード', department: '合成課', accrualRef: a3, paymentRef: p2 },
  ];
  return { books, call, accountId, journal, rows, refs: { a1, a2, a3, p1, p2 } };
}

describe('立替精算の過去分の取り込み', () => {
  it('records past claims as paid from the books journals, writing nothing to the books', async () => {
    const { books, call, accountId, rows, refs } = await demo();
    const claimsBefore = countOf(books, 'claims');
    const shape = booksShape(books);
    const previewBefore = conversionPreview(books);

    const plan = planPastClaims(books, rows);
    expect(plan.problems).toEqual([]);
    expect(plan.summary).toEqual({ claims: 3, amountYen: 5_300, claimants: 2, payments: 2, years: [2026] });
    const r = applyPastClaims(books, rows, { planHash: plan.planHash, actor: RUNNER, now: NOW });
    expect(r.numbers).toHaveLength(3);

    // The books are as they were, and so is the switch's plan (the journals are converted with the rest).
    expect(booksShape(books)).toEqual(shape);
    const previewAfter = conversionPreview(books);
    expect(previewAfter.planHash).toBe(previewBefore.planHash);
    expect(previewAfter.blockers).toEqual(previewBefore.blockers);
    expect(planClaimsMove(books).moves).toEqual([]);

    // Paid back, in the order of their spending, with the journals' day, amount, 科目 and payment.
    const claims = claimsStore(books);
    expect(countOf(books, 'claims')).toBe(claimsBefore + 3);
    const imported = [...claims.importsOf().values()].map((i) => ({ i, c: claims.claim(i.claim_id)! })).sort((x, y) => x.c.seq - y.c.seq);
    expect(imported.map(({ c, i }) => [i.accrual_ref, c.state, c.spent_on, c.amount_yen, c.account_id, c.paid_on, c.paid_from, c.accrual_journal_id, c.payment_journal_id])).toEqual([
      [refs.a1, 'paid', '2026-11-02', 1_200, accountId('消耗品費'), '2026-11-10', accountId('普通預金'), null, null],
      [refs.a2, 'paid', '2026-11-03', 800, accountId('会議費'), '2026-11-10', accountId('普通預金'), null, null],
      [refs.a3, 'paid', '2026-11-04', 3_300, accountId('消耗品費'), '2026-11-11', accountId('現金'), null, null],
    ]);

    // The member sees their own; the screen says it is a past one, and it cannot be taken back.
    const mine = (await call(MEMBER, 'GET', '/api/books/claims?fiscalYear=2026')).json.mine as { id: string; imported: { accrualRef: string } | null }[];
    expect(mine.filter((c) => c.imported).map((c) => c.imported!.accrualRef).sort()).toEqual([refs.a1, refs.a2].sort());
    const first = imported[0]!.c;
    const detail = (await call(EDITOR, 'GET', `/api/books/claims/${first.id}`)).json;
    expect(detail.claim.imported).toEqual({ accrualRef: refs.a1, paymentRef: refs.p1, at: NOW });
    expect(detail.history.map((h: { text: string }) => h.text).join('\n')).toContain(`帳簿の立替（${refs.a1}）と返金（${refs.p1}・2026-11-10）から、過去分として記録しました`);
    const unpay = await call(EDITOR, 'POST', `/api/books/claims/${first.id}/unpay`, { expectedVersion: first.version, note: '合成の取り消し' });
    expect(unpay.status).toBe(409);
    expect(unpay.json.message ?? unpay.json.error?.message ?? JSON.stringify(unpay.json)).toContain('過去分');
    expect(booksShape(books)).toEqual(shape);

    // The same file again records nothing more.
    const again = planPastClaims(books, rows);
    expect(again.problems).toEqual([]);
    expect(again.adds).toEqual([]);
    expect(again.already).toHaveLength(3);
  });

  it('refuses a file whose journals are not a member’s spending and its whole payment back, writing nothing', async () => {
    const { books, journal, rows, refs } = await demo();
    const shape = booksShape(books);
    const claimsBefore = countOf(books, 'claims');
    const income = journal('2026-11-05', '普通預金', '協賛金', 5_000, '合成の協賛');
    const cases: [string, unknown, string][] = [
      ['a payment only partly covered', rows.slice(0, 1), `返金 ${refs.p1}`],
      ['the same spending twice', [...rows, rows[0]], '行目と重なっています'],
      ['a journal not in the books', [{ ...rows[2], accrualRef: 'J-999999' }], 'J-999999 が帳簿にありません'],
      ['a journal of income', [{ ...rows[2], accrualRef: income }], `${income} の借方が支出の科目ではありません`],
      ['a spending used as the payment', [{ ...rows[2], paymentRef: refs.a1 }], '「立替金／口座」の 2 行の仕訳ではありません'],
      ['a member id of another shape', [{ ...rows[2], claimantId: 'x y' }], '申請した人の id'],
      ['an unknown field', [{ ...rows[2], amountYen: 1 }], '知らない項目 amountYen'],
      ['not a list', { rows }, '一覧（JSON の配列）ではありません'],
    ];
    for (const [what, file, words] of cases) {
      const plan = planPastClaims(books, file);
      expect(plan.problems.join('\n'), what).toContain(words);
      expect(() => applyPastClaims(books, file, { planHash: plan.planHash, actor: RUNNER, now: NOW }), what).toThrow(PastClaimsRefused);
    }
    // A voided journal, and a plan that is not the one previewed.
    const plan = planPastClaims(books, rows);
    expect(() => applyPastClaims(books, rows, { planHash: '0000000000000000', actor: RUNNER, now: NOW })).toThrow(PastClaimsRefused);
    const p2 = books.journalBySeq(Number(refs.p2.slice(2)))!;
    books.tx(() => books.voidJournalIn(p2.id, '合成の取り消し', 'u-test', NOW));
    expect(planPastClaims(books, rows).problems.join('\n')).toContain(`${refs.p2} は取り消されています`);
    expect(() => applyPastClaims(books, rows, { planHash: plan.planHash, actor: RUNNER, now: NOW })).toThrow(PastClaimsRefused);
    expect(countOf(books, 'claims')).toBe(claimsBefore);
    expect(countOf(books, 'claim_imports')).toBe(0);
    expect(booksShape(books).ledger).toBe(shape.ledger);
  });

  it('goes back on the day while nothing changed, and stays out of the switch and of taking back in version 2', async () => {
    const { books, call, rows } = await demo();
    const claimsBefore = countOf(books, 'claims');
    const plan = planPastClaims(books, rows);
    const { batch } = applyPastClaims(books, rows, { planHash: plan.planHash, actor: RUNNER, now: NOW });
    expect(undoPastClaims(books, batch, { actor: RUNNER, reason: '合成の戻し', now: NOW })).toEqual({ removed: 3 });
    expect(countOf(books, 'claims')).toBe(claimsBefore);
    expect(countOf(books, 'claim_imports')).toBe(0);
    expect(() => undoPastClaims(books, batch, { actor: RUNNER, reason: '二度目', now: NOW })).toThrow(PastClaimsRefused);

    // Recorded again, then the switch: the past claims stay as they are, paid, and still cannot be taken back.
    const again = applyPastClaims(books, rows, { planHash: planPastClaims(books, rows).planHash, actor: RUNNER, now: NOW });
    const before = books.db.prepare('SELECT * FROM claims ORDER BY id').all();
    const p = conversionPreview(books);
    expect(p.blockers).toEqual([]);
    switchToLedger(books, { planHash: p.planHash, reason: '合成の切り替え', actor: 'u-switch-runner', now: NOW });
    expect(bookVersion(books)).toBe('2');
    expect(books.db.prepare('SELECT * FROM claims ORDER BY id').all()).toEqual(before);
    expect(LedgerStore.of(books).items({ owner: 'claim', includeVoided: true })).toEqual([]);
    const one = claimsStore(books).claim([...claimsStore(books).importsOf().keys()][0]!)!;
    const unpay = await call(EDITOR, 'POST', `/api/books/claims/${one.id}/unpay`, { expectedVersion: one.version, note: '合成の取り消し' });
    expect(unpay.status).toBe(409);
    // A batch whose claim changed (here: a second batch name does not exist) is not undone in part.
    expect(() => undoPastClaims(books, `${again.batch}x`, { actor: RUNNER, reason: '合成', now: NOW })).toThrow(PastClaimsRefused);
  });
});
