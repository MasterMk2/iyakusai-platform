import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AccountKind } from '../../src/shared/books.js';
import { BOOKS_BACKUP_TABLES, BOOKS_MODULE_SCHEMAS } from '../../src/server/books/tables.js';
import { createTx, LedgerStore, settleItems } from '../../src/server/books/ledger/index.js';
import { BOOKS_REVERT_CHECKS, conversionPreview, RevertRefused, revertSwitch, saveConversionDecisions, switchToLedger } from '../../src/server/books/ledger/switch.js';
import { BooksStore, type NewJournal } from '../../src/server/books/store.js';
import { encodeShiftJis, MARKER, parseYayoiJournals, unencodable, yayoiCsv } from '../../src/server/books/yayoi.js';
import {
  bridgeRoleOf,
  entryDigest,
  entryOf,
  exportJournalOf,
  halvesInYayoi,
  LegacyJournals,
  legacyMarkOf,
  pieceDigest,
  piecesToWrite,
  resolveBridges,
  YAYOI_LEDGER_SCHEMA,
  YAYOI_LEDGER_TABLES,
  yayoiStates,
  type TxForYayoi,
} from '../../src/server/books/yayoi-ledger/index.js';
import { BRIDGE_SETTING } from '../../src/server/books/yayoi-ledger/bridges.js';

// 弥生との往復の土台 (P1y-1): a transaction of the single-entry book in halves (発生・決済), which halves 弥生 has (the old
// books' marks read through the switch, the item, P1y's own record), the journals in the old export's form with the
// transaction's mark, the bridge accounts, and the way back on the day refused once P1y has a record.
// Synthetic data only (names, amounts and numbers are made up).

const NOW = '2026-12-04T10:00:00.000Z';
const LATER = '2026-12-04T11:00:00.000Z';
const ACTOR = 'u-test';

// ---- the pure functions

const kinds: Record<string, AccountKind> = { cash: 'asset', bank: 'asset', adv: 'asset', supp: 'expense', meet: 'expense', spon: 'income', gift: 'income' };
const kindOf = (id: string) => kinds[id];
const tx = (over: Partial<TxForYayoi>): TxForYayoi => ({
  id: 'tx_0000000000000001',
  number: 'T-2026-000001',
  kind: 'expense',
  date: '2026-12-20',
  accrualDate: '2026-12-20',
  amountYen: 1_000,
  accountId: 'cash',
  toAccountId: null,
  categoryId: 'supp',
  toCategoryId: null,
  counterparty: '',
  memo: '合成の取引',
  ...over,
});
const none = { accrual: false, payment: false };
const lines = (t: TxForYayoi, pieces = piecesToWrite(t, none), bridge: string | null = 'adv') =>
  pieces.map((p) => {
    const e = entryOf(t, p, bridge, kindOf)!;
    return [p, e.date, e.debitId, e.creditId, e.amountYen];
  });

describe('a transaction in halves', () => {
  it('writes one journal when neither half is in 弥生 and the days are the same', () => {
    expect(lines(tx({}))).toEqual([['both', '2026-12-20', 'supp', 'cash', 1_000]]);
    expect(lines(tx({ kind: 'income', categoryId: 'spon', accountId: 'bank' }))).toEqual([['both', '2026-12-20', 'bank', 'spon', 1_000]]);
  });

  it('writes two journals through the bridge when the 発生日 and the 日付 differ', () => {
    const t = tx({ accrualDate: '2026-12-20', date: '2027-01-15' });
    expect(lines(t)).toEqual([
      ['accrual', '2026-12-20', 'supp', 'adv', 1_000],
      ['payment', '2027-01-15', 'adv', 'cash', 1_000],
    ]);
    // 収入 the other way round.
    const i = tx({ kind: 'income', categoryId: 'spon', accountId: 'bank', accrualDate: '2026-11-01', date: '2026-11-30' });
    expect(lines(i)).toEqual([
      ['accrual', '2026-11-01', 'adv', 'spon', 1_000],
      ['payment', '2026-11-30', 'bank', 'adv', 1_000],
    ]);
  });

  it('writes only the half 弥生 does not have, and nothing when it has both', () => {
    const t = tx({ accrualDate: '2026-12-20', date: '2027-01-15' });
    expect(piecesToWrite(t, { accrual: true, payment: false })).toEqual(['payment']);
    expect(piecesToWrite(t, { accrual: false, payment: true })).toEqual(['accrual']);
    expect(piecesToWrite(t, { accrual: true, payment: true })).toEqual([]);
    // The same day too: a half alone once the other is in 弥生 (an advance from 弥生 paid back on its day).
    const same = tx({});
    expect(piecesToWrite(same, { accrual: true, payment: false })).toEqual(['payment']);
    expect(lines(same, ['payment'])).toEqual([['payment', '2026-12-20', 'adv', 'cash', 1_000]]);
  });

  it('writes 移動 and 付け替え whole, in the direction of the kind', () => {
    expect(lines(tx({ kind: 'move', accountId: 'bank', toAccountId: 'cash', categoryId: null }))).toEqual([['whole', '2026-12-20', 'cash', 'bank', 1_000]]);
    // 支出どうし: 先の科目／元の科目; 収入どうし: 元の科目／先の科目.
    expect(lines(tx({ kind: 'reclass', accountId: null, categoryId: 'supp', toCategoryId: 'meet' }))).toEqual([['whole', '2026-12-20', 'meet', 'supp', 1_000]]);
    expect(lines(tx({ kind: 'reclass', accountId: null, categoryId: 'spon', toCategoryId: 'gift' }))).toEqual([['whole', '2026-12-20', 'spon', 'gift', 1_000]]);
    expect(piecesToWrite(tx({ kind: 'move' }), { accrual: true, payment: true })).toEqual([]);
  });

  it('decides the halves in 弥生 from the old record, the item and what was sent after the switch', () => {
    const k = (...h: ('accrual' | 'payment' | 'whole')[]) => new Set(h);
    // No item: the transaction's own record held both halves.
    expect(halvesInYayoi('expense', { ownInYayoi: true, itemInYayoi: null, kept: k() })).toEqual({ accrual: true, payment: true });
    // An item from 弥生 paid back here: the 発生 is in 弥生, the 決済 is not.
    expect(halvesInYayoi('expense', { ownInYayoi: false, itemInYayoi: true, kept: k() })).toEqual({ accrual: true, payment: false });
    // The other way: the 決済 came from 弥生, the item is the book's own.
    expect(halvesInYayoi('expense', { ownInYayoi: true, itemInYayoi: false, kept: k() })).toEqual({ accrual: false, payment: true });
    expect(halvesInYayoi('expense', { ownInYayoi: false, itemInYayoi: null, kept: k('accrual') })).toEqual({ accrual: true, payment: false });
    expect(halvesInYayoi('move', { ownInYayoi: false, itemInYayoi: null, kept: k('whole') })).toEqual({ accrual: true, payment: true });
    // Sent under another kind (the kind was changed since): not sent again.
    expect(halvesInYayoi('expense', { ownInYayoi: false, itemInYayoi: null, kept: k('whole') })).toEqual({ accrual: true, payment: true });
    expect(halvesInYayoi('reclass', { ownInYayoi: false, itemInYayoi: null, kept: k('payment') })).toEqual({ accrual: true, payment: true });
  });

  it('does not go back to one journal when the day is changed to the 発生日 after one half was sent', () => {
    const before = tx({ accrualDate: '2026-12-20', date: '2027-01-15' });
    const has = halvesInYayoi(before.kind, { ownInYayoi: false, itemInYayoi: null, kept: new Set(['accrual'] as const) });
    expect(piecesToWrite(before, has)).toEqual(['payment']);
    const changed = { ...before, date: '2026-12-20' };
    expect(piecesToWrite(changed, has)).toEqual(['payment']);
    expect(lines(changed, ['payment'])).toEqual([['payment', '2026-12-20', 'adv', 'cash', 1_000]]);
  });

  it('chooses the kind of bridge by the item, or by which day comes first', () => {
    const t = tx({ accrualDate: '2026-12-20', date: '2027-01-15' });
    expect(bridgeRoleOf(t, { kind: 'payable', owner: 'claim' })).toBe('advance');
    expect(bridgeRoleOf(t, { kind: 'payable', owner: 'bill' })).toBe('payable');
    expect(bridgeRoleOf({ ...t, kind: 'income' }, { kind: 'receivable', owner: 'payments' })).toBe('receivable');
    expect(bridgeRoleOf(t, null)).toBe('payable');
    expect(bridgeRoleOf({ ...t, kind: 'income' }, null)).toBe('receivable');
    expect(bridgeRoleOf({ ...t, date: '2026-12-01' }, null)).toBe('prepaid');
    expect(bridgeRoleOf({ ...t, kind: 'income', date: '2026-12-01' }, null)).toBe('deferred');
  });

  it('digests what the journal says without the bridge account', () => {
    const t = tx({ accrualDate: '2026-12-20', date: '2027-01-15' });
    const a = entryOf(t, 'accrual', 'adv', kindOf)!;
    const b = entryOf(t, 'accrual', 'other-bridge', kindOf)!;
    expect(entryDigest(a)).toBe(entryDigest(b));
    expect(entryDigest(a)).toBe(pieceDigest({ ...t, voided: false }, 'accrual', kindOf));
    expect(pieceDigest({ ...t, amountYen: 1_001, voided: false }, 'accrual', kindOf)).not.toBe(entryDigest(a));
    expect(pieceDigest({ ...t, voided: true }, 'accrual', kindOf)).toBe('voided');
    expect(pieceDigest({ ...t, kind: 'move', voided: false }, 'accrual', kindOf)).toBe('unfit:move');
  });
});

describe('the journals in the old export form', () => {
  const account = (id: string) => ({ id, name: { cash: '現金', adv: '立替金', supp: '消耗品費' }[id] ?? id, sub: '', kind: kinds[id]!, grp: '', money: id === 'cash' ? 1 : 0, label: '', tax_class: id === 'supp' ? '課対仕入内10%' : '対象外', active: 1, sort: 0, version: 1, created_at: NOW, updated_at: NOW, updated_by: ACTOR });

  it('carries the transaction’s mark, with 発生・決済 for the halves, and reads back', () => {
    const t = tx({ accrualDate: '2026-12-20', date: '2027-01-15', counterparty: '合成文具店' });
    const journals = [...piecesToWrite(t, none), 'both' as const].map((p) => exportJournalOf(entryOf(p === 'both' ? { ...t, date: t.accrualDate } : t, p, 'adv', kindOf)!, account));
    const csv = yayoiCsv(journals);
    expect(unencodable(csv)).toEqual([]);
    const rows = csv.split('\r\n').filter(Boolean).map((r) => r.split(','));
    expect(rows.map((r) => [r[0], r[3], r[4], r[7], r[8], r[10], r[14], r[16]])).toEqual([
      ['2000', '2026/12/20', '消耗品費', '課対仕入内10%', '1000', '立替金', '1000', '合成の取引 合成文具店 [KB T-2026-000001/発生]'],
      ['2000', '2027/01/15', '立替金', '対象外', '1000', '現金', '1000', '合成の取引 合成文具店 [KB T-2026-000001/決済]'],
      ['2000', '2026/12/20', '消耗品費', '課対仕入内10%', '1000', '現金', '1000', '合成の取引 合成文具店 [KB T-2026-000001]'],
    ]);
    const parsed = parseYayoiJournals(encodeShiftJis(csv));
    expect(parsed.problems).toEqual([]);
    expect(parsed.journals.map((j) => j.oursTx)).toEqual([
      { number: 'T-2026-000001', half: 'accrual' },
      { number: 'T-2026-000001', half: 'payment' },
      { number: 'T-2026-000001', half: null },
    ]);
    // The old books' mark is read as before: a T mark is not theirs.
    expect(parsed.journals.map((j) => j.ours)).toEqual([null, null, null]);
    expect(MARKER.test('[KB T-2026-000001]')).toBe(false);
  });
});

// ---- through the switch

let dir = '';
let books: BooksStore;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'books-p1y-halves-'));
  books = new BooksStore(dir);
});

afterEach(() => {
  books.close();
  rmSync(dir, { recursive: true, force: true });
});

type Side = NewJournal['lines'][number]['side'];

/** An old book (版 '1') with journals from 弥生, sent, sent and changed, not sent, and an advance paid back here. */
function oldBook() {
  const make = (name: string, kind: 'asset' | 'liability' | 'equity' | 'income' | 'expense', money = false) =>
    books.createAccount({ name, sub: '', kind, group: '', money, label: '', taxClass: '対象外', active: true }, ACTOR, NOW).id;
  const a = {
    cash: make('現金', 'asset', true),
    bank: make('普通預金', 'asset', true),
    adv: make('立替金', 'asset'),
    recv: make('未収入金', 'asset'),
    pay: make('未払金', 'liability'),
    eq: make('繰越利益', 'equity'),
    spon: make('協賛金', 'income'),
    supp: make('消耗品費', 'expense'),
    meet: make('会議費', 'expense'),
  };
  books.setOpenings(2026, [
    { accountId: a.bank, amountYen: 400_000 },
    { accountId: a.cash, amountYen: 30_000 },
    { accountId: a.pay, amountYen: -50_000 },
    { accountId: a.eq, amountYen: -380_000 },
  ], ACTOR, NOW);
  const nj = (date: string, ls: [Side, string, number][], extra: Partial<NewJournal> = {}): NewJournal => ({
    date,
    fiscalYear: Number(date.slice(0, 4)),
    form: 'compound',
    entry: null,
    counterparty: '',
    memo: '合成の仕訳',
    department: '',
    source: 'manual',
    sourceRef: null,
    claimId: null,
    yayoiNo: '',
    yayoiKey: null,
    sticky: 0,
    lines: ls.map(([side, accountId, amountYen]) => ({ side, accountId, amountYen, taxClass: '対象外', department: '', partner: '' })),
    ...extra,
  });
  const put = (j: NewJournal) => books.insertJournal(j, null, ACTOR, NOW);
  const fromYayoi = put(nj('2026-02-01', [['debit', a.bank, 90_000], ['credit', a.spon, 90_000]], { source: 'yayoi' }));
  const sent = put(nj('2026-02-10', [['debit', a.meet, 2_000], ['credit', a.cash, 2_000]]));
  const changed = put(nj('2026-02-11', [['debit', a.meet, 3_000], ['credit', a.cash, 3_000]]));
  put(nj('2026-03-05', [['debit', a.supp, 1_500], ['credit', a.adv, 1_500]], { source: 'yayoi', memo: '合成の立替（イ）' }));
  put(nj('2026-03-06', [['debit', a.supp, 2_500], ['credit', a.adv, 2_500]], { source: 'yayoi', memo: '合成の立替（ロ）' }));
  const paidBack = put(nj('2026-03-20', [['debit', a.adv, 4_000], ['credit', a.cash, 4_000]], { memo: '合成の立替の精算' }));
  const notSent = put(nj('2026-04-01', [['debit', a.bank, 7_000], ['credit', a.spon, 7_000]]));
  books.recordExport(2026, [sent.id, changed.id], { from: '2026-02-10', to: '2026-02-11' }, Buffer.from('synthetic'), ACTOR, NOW);
  const again = books.journal(changed.id)!;
  books.updateJournal(changed.id, again.version, nj('2026-02-11', [['debit', a.meet, 3_300], ['credit', a.cash, 3_300]]), ACTOR, NOW);
  saveConversionDecisions(books, [{ kind: 'openingItem', accountId: a.pay, categoryId: a.supp }], 0, { actor: ACTOR, now: NOW });
  const p = conversionPreview(books);
  expect(p.blockers).toEqual([]);
  switchToLedger(books, { planHash: p.planHash, reason: '試験', actor: ACTOR, now: NOW });
  return { a, fromYayoi, sent, changed, paidBack, notSent };
}

const byRef = (states: ReturnType<typeof yayoiStates>, ref: string) => states.find((s) => s.tx.sourceRef === ref)!;

describe('the old books’ marks through the switch', () => {
  it('reads from the old journals which halves 弥生 has, without copying anything at the switch', () => {
    const { a } = oldBook();
    expect(YAYOI_LEDGER_TABLES.map((t) => Number((books.db.prepare(`SELECT count(*) AS n FROM ${t}`).get() as { n: number }).n))).toEqual(YAYOI_LEDGER_TABLES.map(() => 0));
    const legacy = LegacyJournals.read(books);
    expect(legacy.switchedAt).toBe(NOW);
    const states = yayoiStates(books, legacy);
    const pieces = (ref: string) => {
      const s = byRef(states, ref);
      return [s.own?.mark ?? null, s.itemOrigin?.mark ?? null, piecesToWrite(s.tx, s.has)];
    };
    expect(pieces('J-000001')).toEqual(['from_yayoi', null, []]);
    expect(pieces('J-000002')).toEqual(['exported', null, []]);
    expect(pieces('J-000003')).toEqual(['exported_dirty', null, []]);
    // The advance paid back here: two transactions (one per advance from 弥生), the 決済 half of each only.
    expect(pieces('J-000006#1')).toEqual(['unexported', 'from_yayoi', ['payment']]);
    expect(pieces('J-000006#2')).toEqual(['unexported', 'from_yayoi', ['payment']]);
    expect([byRef(states, 'J-000006#1').tx.amountYen, byRef(states, 'J-000006#2').tx.amountYen]).toEqual([1_500, 2_500]);
    expect(pieces('J-000007')).toEqual(['unexported', null, ['both']]);
    // The item of an advance knows its old list account (立替金): the bridge of its 決済.
    const item = byRef(states, 'J-000006#1').item!;
    expect(legacy.ofItem(item)?.listAccountId).toBe(a.adv);
    expect(legacy.dirtyJournals().map((j) => j.number)).toEqual(['J-000003']);
  });

  it('takes an opening balance as in 弥生, and a row written after the switch as the book’s own', () => {
    const { a } = oldBook();
    const ledger = LedgerStore.of(books);
    const opening = ledger.items({ owner: 'migration' }).find((it) => it.ownerRef === `opening:${a.pay}`)!;
    const [paid] = settleItems(ledger, [{ itemId: opening.id, expectedVersion: opening.version }], { date: '2026-12-10', accountId: a.bank }, { actor: ACTOR, now: LATER, by: 'manual' });
    const own = createTx(ledger, { kind: 'expense', date: '2026-12-10', accrualDate: '2026-11-30', amountYen: 800, accountId: a.cash, toAccountId: null, categoryId: a.supp, toCategoryId: null, counterparty: '', memo: '合成の後払い', department: '', source: 'manual', sourceRef: null }, { actor: ACTOR, now: LATER, by: 'manual' });
    const states = yayoiStates(books);
    const s1 = states.find((s) => s.tx.id === paid!.id)!;
    expect([s1.itemOrigin, piecesToWrite(s1.tx, s1.has)]).toEqual([{ mark: 'opening', journal: null, listAccountId: a.pay }, ['payment']]);
    const s2 = states.find((s) => s.tx.id === own.id)!;
    expect([s2.own, piecesToWrite(s2.tx, s2.has)]).toEqual([null, ['accrual', 'payment']]);
  });

  it('gives no old journal before the switch, or for a record of another form', () => {
    const legacy = LegacyJournals.read(books);
    expect(legacy.switchedAt).toBeNull();
    expect(legacy.ofTx({ source: 'migration', sourceRef: 'J-000001', createdAt: NOW })).toBeNull();
    expect(legacy.ofItem({ owner: 'migration', ownerRef: 'demo-receivable-1', createdAt: NOW })).toBeNull();
    expect(legacyMarkOf({ source: 'yayoi', batch: null, dirty: false })).toBe('from_yayoi');
    expect(legacyMarkOf({ source: 'manual', batch: 'yx_0000000000000001', dirty: true })).toBe('exported_dirty');
    expect(legacyMarkOf({ source: 'deposit', batch: null, dirty: false })).toBe('unexported');
  });
});

describe('the bridge accounts', () => {
  it('uses the chosen account, else 立替金 of the claims’ settings, else the account of the default name', () => {
    const { a } = oldBook();
    let r = resolveBridges(books);
    expect([r.advance.account?.id, r.payable.account?.id, r.receivable.account?.id, r.prepaid.account, r.deferred.account]).toEqual([a.adv, a.pay, a.recv, null, null]);
    const other = books.createAccount({ name: '仮払金', sub: '', kind: 'asset', group: '', money: false, label: '', taxClass: '対象外', active: true }, ACTOR, NOW).id;
    books.setSetting('claimAccountId', other);
    expect(resolveBridges(books).advance.account?.id).toBe(other);
    books.setSetting(BRIDGE_SETTING, { version: 1, accounts: { advance: a.pay, prepaid: a.cash }, updatedAt: NOW, updatedBy: ACTOR });
    r = resolveBridges(books);
    expect([r.advance.chosenId, r.advance.account?.id]).toEqual([a.pay, a.pay]);
    // A money account cannot bridge: the chosen one is passed over.
    expect([r.prepaid.chosenId, r.prepaid.account]).toEqual([a.cash, null]);
  });
});

describe('the tables and the way back on the day', () => {
  it('adds its tables beside the others and counts them in the backup', () => {
    expect(BOOKS_MODULE_SCHEMAS).toContain(YAYOI_LEDGER_SCHEMA);
    for (const t of YAYOI_LEDGER_TABLES) expect(BOOKS_BACKUP_TABLES).toContain(t);
    const tables = (books.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'yayoi_ledger_%' ORDER BY name").all() as { name: string }[]).map((r) => r.name);
    expect(tables).toEqual([...YAYOI_LEDGER_TABLES].sort());
    expect(books.meta('schema')).toBe('1');
  });

  it('lets the way back go while P1y has no record, and refuses it once it has one', () => {
    oldBook();
    expect(BOOKS_REVERT_CHECKS.map((c) => [c.key, c.owner])).toContainEqual(['yayoi', 'P1y']);
    books.db.prepare("INSERT INTO yayoi_ledger_exports(id,at,actor_id,fiscal_year,journals,date_from,date_to,csv) VALUES('yl_0000000000000001',?,?,2026,1,'2026-12-10','2026-12-10',?)").run(LATER, ACTOR, Buffer.from('synthetic'));
    let refused: unknown = null;
    try {
      revertSwitch(books, { reason: '戻したい（試験）', actor: ACTOR, now: LATER });
    } catch (err) {
      refused = err;
    }
    expect(refused).toBeInstanceOf(RevertRefused);
    expect((refused as RevertRefused).reasons.join('')).toContain('弥生への書き出し 1 回');
    expect(books.meta('schema')).toBe('2');
    books.db.prepare('DELETE FROM yayoi_ledger_exports').run();
    expect(revertSwitch(books, { reason: '当日の戻し（試験）', actor: ACTOR, now: LATER }).removed).toBeGreaterThan(0);
    expect(books.meta('schema')).toBe('1');
  });
});
