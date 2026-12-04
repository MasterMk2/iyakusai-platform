import { useCallback, useState } from 'react';
import { yen, type BooksMe } from '../../../../shared/books';
import type { CashScreen } from '../../../../shared/books-cash';
import { api } from '../../../api';
import { useLoader } from '../../../useLoader';
import { LoadStatus } from '../../LoadStatus';
import { YearSelect } from '../common';
import { CashBook } from './CashBook';
import { CashCount } from './CashCount';
import { CashEntries } from './CashEntries';
import { CashSettings } from './CashSettings';
import './cash.css';

// 現金 (現金出納帳・金庫, 担当 B, 2026-12-04): the section of 会計 after the switch to the single-entry book (版 '2'), on
// while its switch 'cash' is on. Used on a phone at the safe as much as on a PC. Its views, most used first: 出し入れ
// (what waits for a check, the form, the year's movements), 実査 (counting the safe), 出納帳 (the cash accounts' book),
// and 設定 for 会計の確定. The balance of each cash account stays at the top.

const VIEWS = [
  { key: 'entries', label: '出し入れ' },
  { key: 'count', label: '実査' },
  { key: 'book', label: '出納帳' },
  { key: 'settings', label: '設定' },
] as const;
type View = (typeof VIEWS)[number]['key'];

const STORE_KEY = 'books-cash-view';
const remembered = (): View => {
  try {
    const v = sessionStorage.getItem(STORE_KEY);
    return VIEWS.some((x) => x.key === v) ? (v as View) : 'entries';
  } catch {
    return 'entries';
  }
};

export function CashSection({ year, onYear, onChanged }: { me: BooksMe; year: number; onYear: (year: number) => void; onChanged: () => void }) {
  const [view, setView] = useState<View>(remembered);
  const [refresh, setRefresh] = useState(0);
  const load = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      return api<CashScreen>('GET', `/api/books/ledger/cash?fiscalYear=${year}`, undefined, signal);
    },
    [year, refresh],
  );
  const loader = useLoader(load);
  const screen = loader.data;
  const changed = () => {
    setRefresh((n) => n + 1);
    onChanged();
  };
  const choose = (v: View) => {
    setView(v);
    try {
      sessionStorage.setItem(STORE_KEY, v);
    } catch {
      // a private window: the view is not remembered, nothing else changes
    }
  };
  const views = VIEWS.filter((v) => v.key !== 'settings' || screen?.me.canEdit === true);
  const current = views.some((v) => v.key === view) ? view : 'entries';

  return (
    <div className="pay-view cash" data-testid="cash-view">
      <div className="pay-head">
        <div className="pane-title">
          <h2>現金</h2>
          <span className="pane-sub">{`${year}年度`}</span>
        </div>
        <div className="actions">
          <YearSelect year={year} onChange={onYear} />
        </div>
      </div>
      {screen && screen.cashAccounts.length > 0 && (
        <p className="cash-balances" data-testid="cash-balances">
          {screen.cashAccounts.map((a) => (
            <span key={a.accountId}>
              {`${a.title} `}
              <strong>{yen(a.balanceYen)}</strong>
            </span>
          ))}
          <span className="hint">{`（${screen.today} の帳簿の残高）`}</span>
        </p>
      )}
      <nav className="cash-tabs" aria-label="現金の画面">
        {views.map((v) => (
          <button key={v.key} type="button" aria-pressed={current === v.key} onClick={() => choose(v.key)} data-testid={`cash-tab-${v.key}`}>
            {v.key === 'entries' && screen && screen.pending.length > 0 ? `${v.label}（確認待ち ${screen.pending.length}）` : v.label}
          </button>
        ))}
      </nav>
      <LoadStatus loader={loader} what="現金" />
      {screen && current === 'entries' && <CashEntries key={`${year}-${screen.settings.version}`} screen={screen} onChanged={changed} />}
      {screen && current === 'count' && <CashCount key={year} screen={screen} onChanged={changed} />}
      {screen && current === 'book' && <CashBook key={`${year}-${refresh}`} screen={screen} />}
      {screen && current === 'settings' && screen.me.canEdit && <CashSettings key={screen.settings.version} screen={screen} onSaved={changed} />}
    </div>
  );
}
