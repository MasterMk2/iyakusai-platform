import { useCallback, useState } from 'react';
import type { LedgerBalanceSheet, LedgerOpenItems, OpenItemLine } from '../../../../shared/books-ledger-reports';
import { api } from '../../../api';
import { useLoader } from '../../../useLoader';
import { LoadStatus } from '../../LoadStatus';
import { money, Num, ReportDayField } from './ReportParts';

// What is owed on a day (未収・未払) and the balance sheet of a day (貸借対照表), single-entry (版 '2'). The words follow
// 数え方の定義 (要件 §3-1): 未収・未払 on a day are what arose by that day and was not yet received or paid at its end,
// even when it was settled later; 前払・前受 are money moved by that day for income or spending that arises after it.
// The day starts at today within the year shown (or the year's last day for a year that is over).

/** The words of the balance sheet's lines, said where the figures are (no 借方・貸方). */
function Words({ kinds }: { kinds: ('receivable' | 'payable' | 'prepaid' | 'deferred' | 'net')[] }) {
  const all = {
    receivable: ['未収', '収入が立った（発生日がこの日まで）のに、この日の終わりにまだ入金されていなかったお金。あとで入金されたものも、この日の時点では未収です。'],
    payable: ['未払', '支出が立った（承認した立替・届いた請求書など）のに、この日の終わりにまだ払っていなかったお金。あとで払ったものも、この日の時点では未払です。'],
    prepaid: ['前払', '先に払ったが、費用が立つ（発生日）のはこの日より後のもの。'],
    deferred: ['前受', '先に受け取ったが、収入が立つ（発生日）のはこの日より後のもの。'],
    net: ['正味財産', '資産（口座の残高＋未収＋前払）から負債（未払＋前受）を引いた額。'],
  } as const;
  return (
    <dl className="ledger-rep-words">
      {kinds.map((k) => (
        <div key={k} style={{ display: 'contents' }}>
          <dt>{all[k][0]}</dt>
          <dd>{all[k][1]}</dd>
        </div>
      ))}
    </dl>
  );
}

function OpenTable({ kind, rows, totalYen, date }: { kind: 'receivable' | 'payable'; rows: OpenItemLine[]; totalYen: number; date: string }) {
  const label = kind === 'receivable' ? '未収' : '未払';
  return (
    <section className="books-report" aria-labelledby={`rep-open-${kind}`}>
      <h3 id={`rep-open-${kind}`}>{`${label}（${rows.length} 件・${money(totalYen)}）`}</h3>
      {rows.length === 0 ? (
        <p className="hint">{`${date} の終わりの${label}はありません。`}</p>
      ) : (
        <table className="books-table ledger-rep-stack ledger-rep-open-table" data-testid={`ledger-rep-open-${kind}`}>
          <caption className="sr-only">{`${date} の終わりの${label}`}</caption>
          <thead>
            <tr>
              <th scope="col">相手先・摘要</th>
              <th scope="col">発生日</th>
              <th scope="col">科目</th>
              <th scope="col">記録のある所</th>
              <th scope="col" className="num">
                {label}の額
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={`${r.via}:${r.id}`}>
                <th scope="row">
                  {r.counterparty || '（相手先なし）'}
                  {(r.memo || r.department) && <span className="ledger-rep-sub">{[r.memo, r.department].filter(Boolean).join('・')}</span>}
                </th>
                <td data-label="発生日">{r.accrualDate}</td>
                <td data-label="科目">{r.categoryTitle}</td>
                <td data-label="記録のある所">
                  {r.ownerLabel}
                  {r.moneyDate && <span className="ledger-rep-sub">{`お金が動いたのは ${r.moneyDate}`}</span>}
                </td>
                <Num label={`${label}の額`}>{money(r.openYen)}</Num>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

export function ReportOpenItems({ year }: { year: number }) {
  const [date, setDate] = useState<string | null>(null);
  const load = useCallback(
    (signal: AbortSignal) => {
      const p = new URLSearchParams({ fiscalYear: String(year) });
      if (date) p.set('date', date);
      return api<LedgerOpenItems>('GET', `/api/books/ledger/open-items?${p.toString()}`, undefined, signal);
    },
    [year, date],
  );
  const loader = useLoader(load);
  const o = loader.data;
  return (
    <div data-testid="ledger-rep-open">
      {o && (
        <div className="ledger-rep-tools">
          <ReportDayField label="この日の終わり" value={o.date} onChange={setDate} testId="ledger-rep-open-date" />
        </div>
      )}
      <LoadStatus loader={loader} what="未収・未払" />
      {o && (
        <>
          <Words kinds={['receivable', 'payable']} />
          <OpenTable kind="receivable" rows={o.receivable} totalYen={o.receivableYen} date={o.date} />
          <OpenTable kind="payable" rows={o.payable} totalYen={o.payableYen} date={o.date} />
          {o.prepaid.length > 0 && (
            <section className="books-report" aria-labelledby="rep-prepaid-head">
              <h3 id="rep-prepaid-head">{`前払・前受（${o.prepaid.length} 件）`}</h3>
              <Words kinds={['prepaid', 'deferred']} />
              <table className="books-table ledger-rep-stack ledger-rep-open-table" data-testid="ledger-rep-prepaid">
                <caption className="sr-only">{`${o.date} の終わりの前払・前受`}</caption>
                <thead>
                  <tr>
                    <th scope="col">相手先・摘要</th>
                    <th scope="col">区分</th>
                    <th scope="col">日付と発生日</th>
                    <th scope="col">科目</th>
                    <th scope="col" className="num">
                      金額
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {o.prepaid.map((p) => (
                    <tr key={p.txId}>
                      <th scope="row">
                        {p.counterparty || '（相手先なし）'}
                        <span className="ledger-rep-sub">{[p.number, p.memo].filter(Boolean).join('・')}</span>
                      </th>
                      <td data-label="区分">{p.kindLabel}</td>
                      <td data-label="日付と発生日">{`${p.date}（発生日 ${p.accrualDate}）`}</td>
                      <td data-label="科目">{p.categoryTitle}</td>
                      <Num label="金額">{money(p.amountYen)}</Num>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          )}
          <p className="ledger-rep-note">立替・請求などを入金・返金すると、その分は一覧から外れて取引になります。直すときは、それぞれの画面（立替精算・入金確認）で行います。</p>
        </>
      )}
    </div>
  );
}

export function ReportBalanceSheet({ year }: { year: number }) {
  const [date, setDate] = useState<string | null>(null);
  const load = useCallback(
    (signal: AbortSignal) => {
      const p = new URLSearchParams({ fiscalYear: String(year) });
      if (date) p.set('date', date);
      return api<LedgerBalanceSheet>('GET', `/api/books/ledger/balance-sheet?${p.toString()}`, undefined, signal);
    },
    [year, date],
  );
  const loader = useLoader(load);
  const s = loader.data;
  const line = (label: string, yen: number, opts: { indent?: true | 2; strong?: boolean; testId?: string } = {}) => (
    <tr key={label} data-testid={opts.testId}>
      <th scope="row" className={opts.indent === 2 ? 'ledger-rep-indent-2' : opts.indent ? 'ledger-rep-indent' : ''}>
        {opts.strong ? <strong>{label}</strong> : label}
      </th>
      <Num label="金額">
        {opts.strong ? <strong>{money(yen)}</strong> : money(yen)}
      </Num>
    </tr>
  );
  return (
    <div data-testid="ledger-rep-sheet">
      {s && (
        <div className="ledger-rep-tools">
          <ReportDayField label="この日の終わり" value={s.date} onChange={setDate} testId="ledger-rep-sheet-date" />
        </div>
      )}
      <LoadStatus loader={loader} what="貸借対照表" />
      {s && (
        <>
          <section className="books-report" aria-labelledby="rep-sheet-head">
            <h3 id="rep-sheet-head">{`貸借対照表（${s.date} の終わり）`}</h3>
            <table className="books-table" data-testid="ledger-rep-sheet-table">
              <caption className="sr-only">{`${s.date} の終わりの資産・負債・正味財産`}</caption>
              <thead>
                <tr>
                  <th scope="col">項目</th>
                  <th scope="col" className="num">
                    金額
                  </th>
                </tr>
              </thead>
              <tbody>
                <tr className="ledger-rep-group">
                  <th scope="rowgroup" colSpan={2}>
                    資産
                  </th>
                </tr>
                {line('口座の残高', s.moneyYen, { indent: true })}
                {s.byAccount.map((a) => line(a.title, a.balanceYen, { indent: 2 }))}
                {line('未収', s.receivableYen, { indent: true })}
                {line('前払', s.prepaidYen, { indent: true })}
                {line('資産の合計', s.assetsYen, { strong: true, testId: 'ledger-rep-assets' })}
                <tr className="ledger-rep-group">
                  <th scope="rowgroup" colSpan={2}>
                    負債
                  </th>
                </tr>
                {line('未払', s.payableYen, { indent: true })}
                {line('前受', s.deferredYen, { indent: true })}
                {line('負債の合計', s.liabilitiesYen, { strong: true, testId: 'ledger-rep-liabilities' })}
                {line('正味財産（資産 − 負債）', s.netYen, { strong: true, testId: 'ledger-rep-net' })}
              </tbody>
            </table>
            <Words kinds={['receivable', 'payable', 'prepaid', 'deferred', 'net']} />
            <p className="ledger-rep-note">仮払・預りはまだ帳簿に入れられないので、ここにも出ません。</p>
          </section>
          <section className="books-report" aria-labelledby="rep-check-head" data-testid="ledger-rep-check">
            <h3 id="rep-check-head">{`${s.check.fiscalYear}年度の検算`}</h3>
            <p className="ledger-rep-note">{`年度の初め（${s.check.from} の前の日の終わり）から年度の終わり（${s.check.to} の終わり）までの正味財産の増え方が、年度の収支差と合うかを見ます。`}</p>
            <dl className="ledger-rep-figures">
              <dt>年度の初めの正味財産</dt>
              <dd>{money(s.check.netStartYen)}</dd>
              <dt>年度の終わりの正味財産</dt>
              <dd>{money(s.check.netEndYen)}</dd>
              <dt>年度の収支差</dt>
              <dd>{money(s.check.surplusYen)}</dd>
              <dt>差（増え方 − 収支差）</dt>
              <dd>{money(s.check.differenceYen)}</dd>
              {s.check.openingsAddedYen !== 0 && (
                <>
                  <dt>うち年度の途中に入れた期首</dt>
                  <dd>{money(s.check.openingsAddedYen)}</dd>
                </>
              )}
            </dl>
            {s.check.unexplainedYen === 0 ? (
              <p className="ledger-rep-ok" data-testid="ledger-rep-check-result">
                合っています{s.check.differenceYen !== 0 ? '（差は年度の途中に入れた期首の分です）' : ''}。
              </p>
            ) : (
              <p className="ledger-rep-bad" role="alert" data-testid="ledger-rep-check-result">
                {`説明できない差が ${money(s.check.unexplainedYen)} あります。締めた年度の数字をあとで変えていないか、期首を直していないかを確かめてください。`}
              </p>
            )}
          </section>
        </>
      )}
    </div>
  );
}
