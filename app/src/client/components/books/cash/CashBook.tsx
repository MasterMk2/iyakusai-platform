import { useCallback, useState } from 'react';
import { yen } from '../../../../shared/books';
import type { CashScreen } from '../../../../shared/books-cash';
import type { LedgerCashbook } from '../../../../shared/books-ledger-reports';
import { api } from '../../../api';
import { useLoader } from '../../../useLoader';
import { LoadStatus } from '../../LoadStatus';
import { CashStateBadge } from './cashParts';

// 出納帳 of a cash account: the book's own 出納帳 (P1-5's GET /api/books/ledger/cashbook, counted by ledger/read.ts),
// from the first day of the year to today, the cash accounts only, with the movements still waiting for their check
// marked. Printing is on 残高と予算 › 出納帳 (the same rows on paper).

export function CashBook({ screen }: { screen: CashScreen }) {
  const [accountId, setAccountId] = useState(screen.cashAccounts.find((a) => a.active)?.accountId ?? screen.cashAccounts[0]?.accountId ?? '');
  const load = useCallback(
    (signal: AbortSignal) => api<LedgerCashbook>('GET', `/api/books/ledger/cashbook?fiscalYear=${screen.fiscalYear}&accountId=${encodeURIComponent(accountId)}`, undefined, signal),
    [screen.fiscalYear, accountId],
  );
  const loader = useLoader(load);
  const b = loader.data;
  const waiting = new Set(screen.pending.map((e) => e.txId));

  if (screen.cashAccounts.length === 0) return <p className="status warning">現金の口座がありません。「設定」で現金の口座を選んでください。</p>;

  return (
    <div className="cash-pane" data-testid="cash-book">
      <div className="cash-tools">
        {screen.cashAccounts.length > 1 && (
          <label>
            口座
            <select value={accountId} onChange={(e) => setAccountId(e.target.value)} data-testid="cash-book-account">
              {screen.cashAccounts.map((a) => (
                <option key={a.accountId} value={a.accountId}>
                  {a.title}
                </option>
              ))}
            </select>
          </label>
        )}
        <p className="hint">
          日付の順・入れた順に、出し入れのあとの残高を出します。印刷は <a href="#/books/reports">残高と予算</a> の「出納帳」から（期間も選べます）。
        </p>
      </div>
      <LoadStatus loader={loader} what="出納帳" />
      {b && b.account && (
        <>
          <h3 className="cash-book-head">{`${b.account.title}（${b.from}〜${b.to}）`}</h3>
          <ol className="cash-list cash-book-list" data-testid="cash-book-list">
            <li className="cash-row">
              <div className="cash-row-main">
                <div className="cash-row-what">
                  <strong className="cash-row-title">前の残高</strong>
                  <span className="cash-sub">{`${b.from} の前の日の終わり`}</span>
                </div>
                <span className="cash-row-amount">{yen(b.openingYen)}</span>
              </div>
            </li>
            {b.rows.map((r) => (
              <li key={r.txId} className="cash-row" data-testid="cash-book-row">
                <div className="cash-row-main">
                  <div className="cash-row-what">
                    <span className="cash-row-head">
                      <span>{r.date}</span>
                      <span>{r.sourceLabel}</span>
                      {waiting.has(r.txId) && <CashStateBadge state="pending" />}
                    </span>
                    <strong className="cash-row-title">{[r.counterparty, r.memo].filter(Boolean).join('　') || r.kindLabel}</strong>
                    <span className="cash-sub">{`${r.what}・${r.number}`}</span>
                  </div>
                  <div className="cash-row-figures">
                    <span className="cash-row-amount">{r.inYen > 0 ? `＋${yen(r.inYen)}` : `−${yen(r.outYen)}`}</span>
                    <span className="cash-sub">{`残高 ${yen(r.balanceYen)}`}</span>
                  </div>
                </div>
              </li>
            ))}
          </ol>
          {b.rows.length === 0 && <p className="hint">この年度の出し入れはまだありません。</p>}
          <p className="cash-book-closing">
            {`${b.to} の終わりの残高 `}
            <strong data-testid="cash-book-closing">{yen(b.closingYen)}</strong>
          </p>
        </>
      )}
    </div>
  );
}
