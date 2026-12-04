import { useCallback, useState } from 'react';
import { yen } from '../../../../shared/books';
import type { YayoiLedgerImportView, YayoiOpeningsCheck } from '../../../../shared/books-yayoi';
import { api, apiForm, fmtDate } from '../../../api';
import { useLoader } from '../../../useLoader';
import { LoadStatus } from '../../LoadStatus';
import { failureOf } from '../common';

// The parts of 弥生's import after the switch (版 '2', P1y-4) around the preview: the imports made (GET …/imports,
// read again after each import) and 弥生's opening balances against the book's money accounts (POST …/openings-check:
// compared, never imported. 仮の扱い, 要件 §6 の 21 の案: the money accounts' start was set at the switch).

/** The imports made after the switch, newest first (the server lists the last 20). */
export function YayoiImportRecords({ refresh }: { refresh: number }) {
  const load = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      return api<{ imports: YayoiLedgerImportView[] }>('GET', '/api/books/ledger/yayoi/imports', undefined, signal);
    },
    [refresh],
  );
  const imports = useLoader(load);
  const list = imports.data?.imports ?? [];
  if (imports.error && !imports.data) return <LoadStatus loader={imports} what="これまでの取り込み" compact />;
  if (list.length === 0) return null;
  return (
    <details className="books-more" data-testid="yayoi-import-records">
      <summary>これまでの取り込み（新しい順に {list.length} 回）</summary>
      <ul className="pay-plan">
        {list.map((x) => {
          const parts = [`取引 ${x.txs} 件`, `項目 ${x.items} 件`];
          if (x.matched > 0) parts.push(`基盤で記録済み ${x.matched} 件`);
          if (x.ours > 0) parts.push(`番号を控えた ${x.ours} 件`);
          if (x.later > 0) parts.push(`あとで ${x.later} 件`);
          return (
            <li key={x.id} data-testid="yayoi-import-record">
              <span className="yl-record">
                {fmtDate(x.at)} · {x.actorName} · {x.label || '（ファイル名なし）'} · 仕訳 {x.journals} 件（{parts.join('・')}）
              </span>
            </li>
          );
        })}
      </ul>
    </details>
  );
}

/** 弥生's 期首残高 file against the book: each money account's balance at the end of the day before 弥生's 期首日. */
export function YayoiOpeningsCheckSection() {
  const [result, setResult] = useState<{ check: YayoiOpeningsCheck; fileName: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [inputKey, setInputKey] = useState(0);

  const check = async (file: File | null) => {
    setResult(null);
    setError(null);
    if (!file) return;
    setBusy(true);
    try {
      const form = new FormData();
      form.append('file', file, file.name);
      setResult({ check: await apiForm<YayoiOpeningsCheck>('/api/books/ledger/yayoi/openings-check', form), fileName: file.name });
    } catch (err) {
      setError(failureOf(err).message);
    } finally {
      setBusy(false);
    }
  };

  const c = result?.check;
  const compared = c?.rows.filter((r) => r.diffYen !== null) ?? [];
  const others = c?.rows.filter((r) => r.diffYen === null) ?? [];
  return (
    <section className="books-report" aria-labelledby="yl-openings" data-testid="yayoi-openings">
      <h3 id="yl-openings">弥生の期首残高と照らし合わせる</h3>
      <p className="hint">弥生会計から書き出した期首残高のファイルを選ぶと、口座ごとに、帳簿の残高（弥生の期首日の前の日の終わり）と比べます。帳簿には入れません（口座の起点は、切り替えのときに決めてあります）。</p>
      <label className="yl-file">
        弥生の期首残高のファイル（CSV・5 MB まで）
        <input key={inputKey} type="file" accept=".csv,.txt,text/csv" onChange={(e) => void check(e.target.files?.[0] ?? null)} data-testid="yayoi-openings-file" />
      </label>
      {busy && (
        <p className="status loading" role="status" aria-live="polite">
          <span className="spinner" aria-hidden="true" />
          照らし合わせています…
        </p>
      )}
      {error && (
        <p className="status error" role="alert" data-testid="yayoi-openings-error">
          {error}
        </p>
      )}
      {c && result && (
        <div className="yl-openings" data-testid="yayoi-openings-result">
          <p className={c.differ > 0 ? 'status warning' : 'status ok'} role="status" data-testid="yayoi-openings-summary">
            {c.onDate ? `弥生の期首日 ${c.onDate}（帳簿は ${c.asOf} の終わりの残高）` : '期首日が読めませんでした'}
            {'：'}
            {compared.length === 0 ? '比べる口座がありません。' : c.differ > 0 ? `残高が違う口座が ${c.differ} 件あります。` : `口座 ${compared.length} 件の残高は、すべて同じです。`}
          </p>
          {compared.length > 0 && (
            <ul className="yl-balances">
              {compared.map((r) => (
                <li key={`${r.line}:${r.account}`} className="yl-balance" data-testid="yayoi-openings-row" data-account={r.account} data-diff={r.diffYen ?? ''}>
                  <strong className="yl-balance-name">{r.account}</strong>
                  <span>
                    弥生 <span className="num">{yen(r.yayoiYen)}</span>
                  </span>
                  <span>
                    帳簿 <span className="num">{r.baseYen === null ? '—' : yen(r.baseYen)}</span>
                  </span>
                  <span className={r.diffYen ? 'yl-balance-diff yl-warn' : 'yl-balance-diff'}>
                    {r.diffYen ? `差 ${r.diffYen > 0 ? '+' : '−'}${yen(Math.abs(r.diffYen))}（違います）` : '差 なし'}
                  </span>
                  {r.line === 0 && <span className="hint yl-balance-note">弥生のファイルにない口座です</span>}
                </li>
              ))}
            </ul>
          )}
          {others.length > 0 && (
            <details className="books-more" data-testid="yayoi-openings-others">
              <summary>口座でない科目（比べません・{others.length} 件）</summary>
              <ul className="pay-plan">
                {others.map((r) => (
                  <li key={`${r.line}:${r.account}`}>
                    {r.account} · 弥生 {yen(Math.abs(r.yayoiYen))}
                    {r.yayoiYen < 0 ? '（貸方の残高）' : ''}
                  </li>
                ))}
              </ul>
            </details>
          )}
          {c.problems.length > 0 && (
            <div className="status error" role="alert">
              <p>読めない行があります（比べていません）。</p>
              <ul>
                {c.problems.map((x, i) => (
                  <li key={i}>{x.line > 0 ? `${x.line} 行目：${x.reason}` : x.reason}</li>
                ))}
              </ul>
            </div>
          )}
          <span className="actions">
            <button
              type="button"
              className="secondary"
              onClick={() => {
                setResult(null);
                setInputKey((k) => k + 1);
              }}
            >
              閉じる
            </button>
          </span>
        </div>
      )}
    </section>
  );
}
