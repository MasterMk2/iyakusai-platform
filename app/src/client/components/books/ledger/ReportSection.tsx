import { useState } from 'react';
import type { BooksMe } from '../../../../shared/books';
import { YearSelect } from '../common';
import { CashbookPane } from './CashbookPane';
import { ReportBalances } from './ReportBalances';
import { ReportOpenings } from './ReportOpenings';
import { ReportBalanceSheet, ReportOpenItems } from './ReportPosition';
import './report-screens.css';

// 残高と予算 after the switch to the single-entry book (版 '2', P1-5, 2026-12-04), at the same place as before
// (#/books/reports). Its views, most used first: the money in each account and the budget against what was spent
// (残高と予算), one account's book by day (出納帳, printable), what is owed on a day (未収・未払), the balance sheet of a
// day with the year's check (貸借対照表), and each account's starting balance with the day the books are closed
// through (期首と締め). One year for the whole 会計 tab (p.year). Every figure comes from the server, which counts with
// ledger/read.ts only; the screens never count. No 借方・貸方 here.

const VIEWS = [
  { key: 'balances', label: '残高と予算' },
  { key: 'cashbook', label: '出納帳' },
  { key: 'open', label: '未収・未払' },
  { key: 'sheet', label: '貸借対照表' },
  { key: 'openings', label: '期首と締め' },
] as const;
type View = (typeof VIEWS)[number]['key'];

const STORE_KEY = 'books-ledger-report-view';
const remembered = (): View => {
  try {
    const v = sessionStorage.getItem(STORE_KEY);
    return VIEWS.some((x) => x.key === v) ? (v as View) : 'balances';
  } catch {
    return 'balances';
  }
};

export function LedgerReportSection({ me, year, onYear, onChanged }: { me: BooksMe; year: number; onYear: (year: number) => void; onChanged: () => void }) {
  const [view, setView] = useState<View>(remembered);
  const choose = (v: View) => {
    setView(v);
    try {
      sessionStorage.setItem(STORE_KEY, v);
    } catch {
      // a private window: the view is not remembered, nothing else changes
    }
  };
  const shown = VIEWS.find((v) => v.key === view)!;
  return (
    <div className="pay-view ledger-rep" data-testid="ledger-reports">
      <div className="pay-head">
        <div className="pane-title">
          <h2>残高と予算</h2>
          <span className="pane-sub">{shown.label === '残高と予算' ? `${year}年度` : `${year}年度・${shown.label}`}</span>
        </div>
        <div className="actions">
          <YearSelect year={year} onChange={onYear} />
        </div>
      </div>
      <nav className="ledger-rep-tabs" aria-label="残高と予算の画面">
        {VIEWS.map((v) => (
          <button key={v.key} type="button" aria-pressed={view === v.key} onClick={() => choose(v.key)} data-testid={`ledger-rep-view-${v.key}`}>
            {v.label}
          </button>
        ))}
      </nav>
      {view === 'balances' && <ReportBalances key={year} me={me} year={year} onChanged={onChanged} />}
      {view === 'cashbook' && <CashbookPane key={year} year={year} />}
      {view === 'open' && <ReportOpenItems key={year} year={year} />}
      {view === 'sheet' && <ReportBalanceSheet key={year} year={year} />}
      {view === 'openings' && <ReportOpenings me={me} year={year} onChanged={onChanged} />}
    </div>
  );
}
