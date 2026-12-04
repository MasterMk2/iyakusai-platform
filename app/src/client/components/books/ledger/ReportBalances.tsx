import { useCallback, useMemo, useState } from 'react';
import { yen, type BooksMe } from '../../../../shared/books';
import type { LedgerReport, ReportBudgetRow } from '../../../../shared/books-ledger-reports';
import { api } from '../../../api';
import { useLoader } from '../../../useLoader';
import { LoadStatus } from '../../LoadStatus';
import { failureOf } from '../common';
import { money, Num, ReportDayField } from './ReportParts';

// 残高と予算 (版 '2'): the money in each account at the end of a day (today, within the year shown), the year's money in
// and out of each account, the year's income and spending (収支), and the budget of each 科目 against its 実績 with
// what is left. 実績 is counted by 発生日: the year's transactions and what is still owed of the year's 未収・未払
// (数え方の定義). The accounting section's editor sets the budget here (the same budget as before the switch).

export function ReportBalances({ me, year, onChanged }: { me: BooksMe; year: number; onChanged: () => void }) {
  const [asOf, setAsOf] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [editing, setEditing] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const load = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      const p = new URLSearchParams({ fiscalYear: String(year) });
      if (asOf) p.set('asOf', asOf);
      return api<LedgerReport>('GET', `/api/books/ledger/report?${p.toString()}`, undefined, signal);
    },
    [year, asOf, refresh],
  );
  const loader = useLoader(load);
  const r = loader.data;

  return (
    <>
      <LoadStatus loader={loader} what="残高と予算" />
      {r && r.closedThrough && <p className="status info ledger-rep-closed">{`${r.closedThrough} まで締めてあります（その日までの取引は変えられません）。`}</p>}
      {notice && (
        <p className="status ok" role="status">
          {notice}
        </p>
      )}
      {r && (
        <>
          <section className="books-report" aria-labelledby="rep-balances-head">
            <div className="books-report-head">
              <h3 id="rep-balances-head">口座の残高</h3>
              <ReportDayField label="この日の終わり" value={r.asOf} onChange={setAsOf} testId="ledger-rep-asof" />
            </div>
            {r.balances.length === 0 ? (
              <p className="hint">口座（現金・預金）の科目がまだありません。「科目と設定」で口座の印を付けた科目を足してください。</p>
            ) : (
              <table className="books-table" data-testid="ledger-rep-balances">
                <caption className="sr-only">{`${r.asOf} の終わりの口座ごとの残高`}</caption>
                <thead>
                  <tr>
                    <th scope="col">口座</th>
                    <th scope="col" className="num">
                      残高
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {r.balances.map((b) => (
                    <tr key={b.accountId}>
                      <th scope="row">
                        {b.title}
                        {b.balanceYen < 0 && <span className="ledger-rep-sub ledger-rep-warn">マイナスです。入れ忘れの取引か借越がないか確かめてください。</span>}
                      </th>
                      <Num label="残高">
                        <strong>{money(b.balanceYen)}</strong>
                      </Num>
                    </tr>
                  ))}
                </tbody>
                {r.balances.length > 1 && (
                  <tfoot>
                    <tr>
                      <th scope="row">合計</th>
                      <Num label="合計">{money(r.balancesTotalYen)}</Num>
                    </tr>
                  </tfoot>
                )}
              </table>
            )}
            <p className="ledger-rep-note">取引の「日付」（お金が動いた日）で数えています。口座ごとの日ごとの動きは「出納帳」で見られます。</p>
          </section>

          <section className="books-report" aria-labelledby="rep-surplus-head">
            <h3 id="rep-surplus-head">{`${r.fiscalYear}年度の収支`}</h3>
            <dl className="ledger-rep-figures" data-testid="ledger-rep-surplus">
              <dt>収入</dt>
              <dd>{money(r.surplus.incomeYen)}</dd>
              <dt>支出</dt>
              <dd>{money(r.surplus.expenseYen)}</dd>
              <dt>収支差（収入 − 支出）</dt>
              <dd>
                <strong>{money(r.surplus.surplusYen)}</strong>
              </dd>
            </dl>
            <p className="ledger-rep-note">発生日がこの年度の取引と、発生日がこの年度でまだ入金・返金されていない未収・未払を足しています（取り消した取引は数えません）。</p>
          </section>

          <section className="books-report" aria-labelledby="rep-budget-head">
            <div className="books-report-head">
              <h3 id="rep-budget-head">予算と実績</h3>
              {me.canEdit && !editing && (
                <button
                  type="button"
                  className="secondary"
                  onClick={() => {
                    setNotice(null);
                    setEditing(true);
                  }}
                  data-testid="ledger-rep-budget-edit"
                >
                  予算を直す
                </button>
              )}
            </div>
            {editing ? (
              <ReportBudgetEditor
                report={r}
                onCancel={() => setEditing(false)}
                onSaved={() => {
                  setEditing(false);
                  setNotice(`${r.fiscalYear}年度の予算を保存しました。`);
                  setRefresh((n) => n + 1);
                  onChanged();
                }}
              />
            ) : (
              <>
                {r.budgetLines.length === 0 && <p className="hint">{`${r.fiscalYear}年度の予算はまだありません。${me.canEdit ? '「予算を直す」から入れられます。' : ''}実績だけを出しています。`}</p>}
                {r.budget.length === 0 ? (
                  <p className="hint">収入・支出の取引も予算もまだありません。</p>
                ) : (
                  <>
                    <BudgetTable kind="income" rows={r.budget.filter((b) => b.kind === 'income')} />
                    <BudgetTable kind="expense" rows={r.budget.filter((b) => b.kind === 'expense')} />
                    <p className="ledger-rep-note">残りは「予算 − 実績」です。支出の残りがマイナスなら予算を超えています。収入の残りは、予算に届くまでの額です。補助科目は科目ごとにまとめています。</p>
                  </>
                )}
              </>
            )}
          </section>

          {r.categories.length > 0 && (
            <section className="books-report">
            <details data-testid="ledger-rep-categories">
              <summary>科目ごとの内訳（取引と、残っている未収・未払）</summary>
              <table className="books-table ledger-rep-stack ledger-rep-cols">
                <caption className="sr-only">{`${r.fiscalYear}年度の科目ごとの実績の内訳`}</caption>
                <thead>
                  <tr>
                    <th scope="col">科目</th>
                    <th scope="col" className="num">
                      取引から
                    </th>
                    <th scope="col" className="num">
                      未収・未払から
                    </th>
                    <th scope="col" className="num">
                      実績
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {r.categories.map((c) => (
                    <tr key={c.categoryId}>
                      <th scope="row">
                        {c.title}
                        <span className="ledger-rep-sub">{c.kind === 'income' ? '収入' : '支出'}</span>
                      </th>
                      <Num label="取引から">{money(c.fromTxYen)}</Num>
                      <Num label="未収・未払から">{money(c.fromItemsYen)}</Num>
                      <Num label="実績">{money(c.actualYen)}</Num>
                    </tr>
                  ))}
                </tbody>
              </table>
              <p className="ledger-rep-note">「取引から」は発生日がこの年度の取引、「未収・未払から」は発生日がこの年度で、まだ入金・返金されていない分です。入金・返金の取引ができると、その分は「取引から」へ移ります（二重には数えません）。</p>
            </details>
            </section>
          )}

          <section className="books-report" aria-labelledby="rep-year-head">
            <h3 id="rep-year-head">{`${r.fiscalYear}年度の口座の出入り`}</h3>
            {r.yearMoney.length > 0 && (
              <table className="books-table ledger-rep-stack ledger-rep-cols ledger-rep-cols-4" data-testid="ledger-rep-year-money">
                <caption className="sr-only">{`${r.fiscalYear}年度の口座ごとの出入り`}</caption>
                <thead>
                  <tr>
                    <th scope="col">口座</th>
                    <th scope="col" className="num">
                      年度の初め
                    </th>
                    <th scope="col" className="num">
                      入金
                    </th>
                    <th scope="col" className="num">
                      出金
                    </th>
                    <th scope="col" className="num">
                      年度の終わり
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {r.yearMoney.map((m) => (
                    <tr key={m.accountId}>
                      <th scope="row">{m.title}</th>
                      <Num label="年度の初め">{money(m.openingYen)}</Num>
                      <Num label="入金">{money(m.inYen)}</Num>
                      <Num label="出金">{money(m.outYen)}</Num>
                      <Num label="年度の終わり">{money(m.closingYen)}</Num>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            <p className="ledger-rep-note">{`年度の初めは ${r.from} の前の日の終わり、年度の終わりは ${r.to} の終わりの残高です（${r.to} までの日付の取引を含みます）。`}</p>
          </section>
        </>
      )}
    </>
  );
}

function BudgetTable({ kind, rows }: { kind: 'income' | 'expense'; rows: ReportBudgetRow[] }) {
  if (rows.length === 0) return null;
  const committed = rows.some((r) => r.committedYen !== 0);
  return (
    <table className={`books-table ledger-rep-stack ledger-rep-cols ${committed ? 'ledger-rep-cols-4' : ''}`} data-testid={`ledger-rep-budget-${kind}`}>
      <caption>{kind === 'income' ? '収入' : '支出'}</caption>
      <thead>
        <tr>
          <th scope="col">科目</th>
          <th scope="col" className="num">
            予算
          </th>
          <th scope="col" className="num">
            実績
          </th>
          {committed && (
            <th scope="col" className="num">
              購入申請（承認済み）
            </th>
          )}
          <th scope="col" className="num">
            残り
          </th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => {
          const over = kind === 'expense' && r.remainingYen !== null && r.remainingYen < 0;
          return (
            <tr key={r.accountName}>
              <th scope="row">{r.accountName}</th>
              <Num label="予算">{r.budgetYen === null ? '予算なし' : yen(r.budgetYen)}</Num>
              <Num label="実績">{money(r.actualYen)}</Num>
              {committed && <Num label="購入申請（承認済み）">{money(r.committedYen)}</Num>}
              <Num label="残り" className={over ? 'books-over' : ''}>
                {r.remainingYen === null ? '—' : money(r.remainingYen)}
                {over && <span>（予算超過）</span>}
              </Num>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

/** The budget of the year, per 科目 name (補助科目 together): an empty field is no budget. */
function ReportBudgetEditor({ report, onCancel, onSaved }: { report: LedgerReport; onCancel: () => void; onSaved: () => void }) {
  const initial = useMemo(() => new Map(report.budgetLines.map((l) => [l.accountName, String(l.amountYen)])), [report]);
  const [values, setValues] = useState<Map<string, string>>(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const names = report.budgetNames.filter((a) => a.active || initial.has(a.name));
  const save = async () => {
    if (busy) return;
    const lines: { accountName: string; amountYen: number }[] = [];
    for (const a of names) {
      const text = (values.get(a.name) ?? '').normalize('NFKC').replace(/[,円\s]/g, '');
      if (text === '') continue;
      if (!/^\d{1,9}$/.test(text)) {
        setError(`「${a.name}」の予算は数字で入れてください（空にすると予算なし）。`);
        return;
      }
      lines.push({ accountName: a.name, amountYen: Number(text) });
    }
    setBusy(true);
    setError(null);
    try {
      await api('PUT', '/api/books/budget', { fiscalYear: report.fiscalYear, lines });
      onSaved();
    } catch (err) {
      setError(failureOf(err).message);
    } finally {
      setBusy(false);
    }
  };
  const group = (kind: 'income' | 'expense') => (
    <fieldset className="books-budget-group">
      <legend>{kind === 'income' ? '収入' : '支出'}</legend>
      {names
        .filter((a) => a.kind === kind)
        .map((a) => (
          <label key={a.name} className="books-budget-line">
            <span>{a.name}</span>
            <input type="text" inputMode="numeric" autoComplete="off" value={values.get(a.name) ?? ''} placeholder="予算なし" onChange={(e) => setValues(new Map(values).set(a.name, e.target.value))} />
            <span aria-hidden="true">円</span>
          </label>
        ))}
    </fieldset>
  );
  return (
    <form
      className="pay-form books-budget"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
      data-testid="ledger-rep-budget-form"
    >
      <p className="hint">{`${report.fiscalYear}年度の予算を科目ごとに入れます。空の科目は予算なしになります。`}</p>
      {group('income')}
      {group('expense')}
      {error && (
        <p className="status error" role="alert">
          {error}
        </p>
      )}
      <div className="actions">
        <button type="submit" disabled={busy} data-testid="ledger-rep-budget-save">
          {busy ? '保存しています…' : '予算を保存する'}
        </button>
        <button type="button" className="secondary" disabled={busy} onClick={onCancel}>
          やめる
        </button>
      </div>
    </form>
  );
}
