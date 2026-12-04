import { useCallback, useState } from 'react';
import { createPortal } from 'react-dom';
import type { LedgerCashbook } from '../../../../shared/books-ledger-reports';
import { api } from '../../../api';
import { useLoader } from '../../../useLoader';
import { LoadStatus } from '../../LoadStatus';
import { money, Num, ReportDayField } from './ReportParts';

// 出納帳 (版 '2'): one money account between two days, as the paper book reads: by 日付 (the day the money moved), then
// the order the transactions were put in, with the money in or out and the balance after each row, from the balance
// at the end of the day before. A transaction that arose in an earlier year (a claim paid back in January) is on the
// day its money moved. 印刷する prints the same rows on paper, nothing else of the app (a sheet under <body>).

export function CashbookPane({ year }: { year: number }) {
  const [accountId, setAccountId] = useState<string | null>(null);
  const [range, setRange] = useState<{ from: string; to: string } | null>(null);
  const load = useCallback(
    (signal: AbortSignal) => {
      const p = new URLSearchParams({ fiscalYear: String(year) });
      if (accountId) p.set('accountId', accountId);
      if (range) {
        p.set('from', range.from);
        p.set('to', range.to);
      }
      return api<LedgerCashbook>('GET', `/api/books/ledger/cashbook?${p.toString()}`, undefined, signal);
    },
    [year, accountId, range],
  );
  const loader = useLoader(load);
  const b = loader.data;
  const inYen = b ? b.rows.reduce((s, r) => s + r.inYen, 0) : 0;
  const outYen = b ? b.rows.reduce((s, r) => s + r.outYen, 0) : 0;

  return (
    <section className="books-report" aria-labelledby="rep-cashbook-head" data-testid="ledger-rep-cashbook">
      <h3 id="rep-cashbook-head" className="sr-only">
        出納帳
      </h3>
      {b && (
        <div className="ledger-rep-tools">
          <label className="books-inline-field">
            口座
            <select value={b.account?.accountId ?? ''} onChange={(e) => setAccountId(e.target.value || null)} disabled={b.accounts.length === 0} data-testid="ledger-rep-cashbook-account">
              {b.accounts.map((a) => (
                <option key={a.accountId} value={a.accountId}>
                  {a.active ? a.title : `${a.title}（使わない設定）`}
                </option>
              ))}
            </select>
          </label>
          <ReportDayField label="始めの日" value={b.from} onChange={(from) => setRange({ from, to: b.to < from ? from : b.to })} testId="ledger-rep-cashbook-from" />
          <ReportDayField label="終わりの日" value={b.to} onChange={(to) => setRange({ from: b.from > to ? to : b.from, to })} testId="ledger-rep-cashbook-to" />
          <button type="button" className="secondary" onClick={() => window.print()} disabled={!b.account} data-testid="ledger-rep-cashbook-print">
            印刷する
          </button>
        </div>
      )}
      <LoadStatus loader={loader} what="出納帳" />
      {b && !b.account && <p className="hint">口座（現金・預金）の科目がまだありません。「科目と設定」で口座の印を付けた科目を足してください。</p>}
      {b && b.account && (
        <>
          <table className="books-table ledger-rep-stack ledger-rep-cashbook" data-testid="ledger-rep-cashbook-table">
            <caption className="sr-only">{`${b.account.title} の出納帳（${b.from}〜${b.to}）`}</caption>
            <thead>
              <tr>
                <th scope="col">日付</th>
                <th scope="col">相手先・摘要・科目</th>
                <th scope="col" className="num">
                  入金
                </th>
                <th scope="col" className="num">
                  出金
                </th>
                <th scope="col" className="num">
                  残高
                </th>
              </tr>
            </thead>
            <tbody>
              <tr data-testid="ledger-rep-cashbook-opening">
                <td className="cb-date">
                  <strong>前の残高</strong>
                </td>
                <td className="cb-what">
                  <span className="ledger-rep-sub">{`${b.from} の前の日の終わり`}</span>
                </td>
                <td className="num cb-change" />
                <td className="num cb-change" />
                <Num label="残高" className="cb-balance">
                  {money(b.openingYen)}
                </Num>
              </tr>
              {b.rows.map((r) => (
                <tr key={r.txId} data-testid="ledger-rep-cashbook-row">
                  <td className="cb-date">
                    {r.date}
                    <span className="ledger-rep-sub">{r.number}</span>
                  </td>
                  <td className="cb-what">
                    {[r.counterparty, r.memo].filter(Boolean).join('　') || r.kindLabel}
                    <span className="ledger-rep-sub">
                      {r.what}
                      {r.department && `・${r.department}`}
                      {r.accrualDate !== r.date && `・発生日 ${r.accrualDate}`}
                    </span>
                  </td>
                  <Num label="入金" className="cb-change">
                    {r.inYen > 0 ? `＋${money(r.inYen)}` : ''}
                  </Num>
                  <Num label="出金" className="cb-change">
                    {r.outYen > 0 ? `−${money(r.outYen)}` : ''}
                  </Num>
                  <Num label="残高" className="cb-balance">
                    {money(r.balanceYen)}
                  </Num>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <th scope="row" colSpan={2}>
                  {`合計（${b.rows.length} 件）・${b.to} の終わりの残高`}
                </th>
                <Num label="入金" className="cb-change">
                  {`＋${money(inYen)}`}
                </Num>
                <Num label="出金" className="cb-change">
                  {`−${money(outYen)}`}
                </Num>
                <Num label="残高" className="cb-balance">
                  <strong data-testid="ledger-rep-cashbook-closing">{money(b.closingYen)}</strong>
                </Num>
              </tr>
            </tfoot>
          </table>
          {b.rows.length === 0 && <p className="hint">この期間にこの口座の取引はありません。</p>}
          <p className="ledger-rep-note">取り消した取引は出しません。科目の付け替えは口座が動かないので出納帳には出ません。</p>
          {createPortal(<CashbookPrint book={b} inYen={inYen} outYen={outYen} />, document.body)}
        </>
      )}
    </section>
  );
}

/** The paper 出納帳: shown only when printing (report-screens.css), with every column the screen folds on a phone. */
function CashbookPrint({ book, inYen, outYen }: { book: LedgerCashbook; inYen: number; outYen: number }) {
  if (!book.account) return null;
  return (
    <div className="ledger-rep-print" data-testid="ledger-rep-print">
      <h1>{`出納帳 ${book.account.title}`}</h1>
      <p>{`${book.from} 〜 ${book.to}`}</p>
      <table>
        <thead>
          <tr>
            <th scope="col">日付</th>
            <th scope="col">番号</th>
            <th scope="col">相手先・摘要</th>
            <th scope="col">科目</th>
            <th scope="col" className="num">
              入金
            </th>
            <th scope="col" className="num">
              出金
            </th>
            <th scope="col" className="num">
              残高
            </th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td colSpan={4}>{`前の残高（${book.from} の前の日の終わり）`}</td>
            <td />
            <td />
            <td className="num">{money(book.openingYen)}</td>
          </tr>
          {book.rows.map((r) => (
            <tr key={r.txId}>
              <td>{r.date}</td>
              <td>{r.number}</td>
              <td>
                {[r.counterparty, r.memo].filter(Boolean).join('　') || r.kindLabel}
                {r.accrualDate !== r.date && `（発生日 ${r.accrualDate}）`}
              </td>
              <td>{r.what}</td>
              <td className="num">{r.inYen > 0 ? money(r.inYen) : ''}</td>
              <td className="num">{r.outYen > 0 ? money(r.outYen) : ''}</td>
              <td className="num">{money(r.balanceYen)}</td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <td colSpan={4}>{`合計（${book.rows.length} 件）・${book.to} の終わりの残高`}</td>
            <td className="num">{money(inYen)}</td>
            <td className="num">{money(outYen)}</td>
            <td className="num">{money(book.closingYen)}</td>
          </tr>
        </tfoot>
      </table>
    </div>
  );
}
