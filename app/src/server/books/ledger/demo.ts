import { fiscalYearOf, tokyoDate } from '../../../shared/books.js';
import type { User } from '../../domain/types.js';
import type { BooksStore } from '../store.js';
import { setBookVersion } from './mode.js';
import { bookVersion, LedgerStore } from './store.js';
import { createTx, openItem, setOpening, settleItems } from './write.js';

// The demo's single-entry book (版 '2', P1, 2026-12-04): with SMM_DEMO_BOOKS_VERSION=2 the demo opens its books after
// the switch, so that the screens of the single-entry book can be seen and tried (e2e: the server on port 5183).
// Synthetic rows only, written through the ledger's write functions; the old demo journals stay (read only).
// Each part that wants rows of its own in this demo adds them in its own seed, after these.

export function seedLedgerDemo(store: BooksStore, users: User[], now: string): void {
  if (bookVersion(store) === '2') return;
  const ledger = LedgerStore.of(store, { beforeSwitch: true });
  const used = Number((store.db.prepare('SELECT count(*) AS n FROM ledger_tx').get() as { n: number }).n);
  if (used > 0) return;
  const actor = users.find((u) => u.canManageAccess)?.id ?? users[0]?.id ?? 'system';
  const today = tokyoDate(now);
  const year = fiscalYearOf(today, store.fiscalStartMonth());
  const day = (md: string) => {
    const d = `${year}-${md}`;
    return d > today ? today : d;
  };
  const byName = new Map(store.accounts().map((a) => [a.name, a.id]));
  const id = (name: string) => {
    const found = byName.get(name);
    if (!found) throw new Error(`demo account ${name}`);
    return found;
  };
  const w = { actor, now };
  const start = `${year}-01-01`;
  ledger.run(() => {
    setOpening(ledger, id('普通預金'), start, 800_000, 0, 'デモの期首', w);
    setOpening(ledger, id('現金'), start, 20_000, 0, 'デモの期首', w);
    const tx = (kind: 'income' | 'expense' | 'move' | 'reclass', date: string, amountYen: number, f: { accountId?: string; toAccountId?: string; categoryId?: string; toCategoryId?: string; counterparty?: string; memo?: string; department?: string }) =>
      createTx(
        ledger,
        {
          kind,
          date,
          accrualDate: date,
          amountYen,
          accountId: f.accountId ?? null,
          toAccountId: f.toAccountId ?? null,
          categoryId: f.categoryId ?? null,
          toCategoryId: f.toCategoryId ?? null,
          counterparty: f.counterparty ?? '',
          memo: f.memo ?? '',
          department: f.department ?? '',
          source: 'manual',
          sourceRef: null,
        },
        { ...w, by: 'manual' },
      );
    tx('expense', day('06-10'), 55_000, { accountId: id('普通預金'), categoryId: id('広告宣伝費'), counterparty: '合成印刷株式会社', memo: 'ポスター印刷', department: '広報課' });
    tx('income', day('07-01'), 30_000, { accountId: id('普通預金'), categoryId: id('学内寄付金'), counterparty: '合成後援会', memo: '寄付' });
    tx('move', day('07-15'), 50_000, { accountId: id('普通預金'), toAccountId: id('現金'), memo: '小口現金の補充' });
    tx('expense', day('08-03'), 3_300, { accountId: id('現金'), categoryId: id('消耗品費'), counterparty: '合成ホームセンター', memo: '養生テープ', department: '当日運営課' });
    tx('reclass', day('08-20'), 1_100, { categoryId: id('消耗品費'), toCategoryId: id('事務用品費'), memo: '科目の付け替え（デモ）' });
    // 未収: a sponsor's money due, half received; 未払: a cost owed at the end of the year.
    const due = openItem(ledger, { kind: 'receivable', owner: 'migration', ownerRef: 'demo-receivable-1', accrualDate: day('09-01'), dueDate: day('10-31'), amountYen: 100_000, categoryId: id('協賛金'), counterparty: '合成商事', memo: '協賛金（デモ）', department: '渉外課' }, w);
    settleItems(ledger, [{ itemId: due.id, expectedVersion: due.version, amountYen: 60_000 }], { date: day('09-20'), accountId: id('普通預金') }, { ...w, by: 'manual' });
    openItem(ledger, { kind: 'payable', owner: 'migration', ownerRef: 'demo-payable-1', accrualDate: day('10-05'), dueDate: null, amountYen: 2_400, categoryId: id('消耗品費'), counterparty: '合成文具店', memo: '未払の消耗品（デモ）', department: '当日運営課' }, w);
    setBookVersion(store, '2', 'デモ（単式の帳簿）', { actor, now });
  });
}
