import { useCallback, useEffect, useRef, useState } from 'react';
import { yen, type AccountView, type BooksMe, type BooksSettings } from '../../../../shared/books';
import { TX_KIND_LABELS, TX_KINDS, TX_SOURCE_LABELS, TX_SOURCES, type TxKind, type TxSource } from '../../../../shared/books-ledger';
import type { TxDetailResponse, TxListResponse, TxView } from '../../../../shared/books-ledger-tx';
import { DEPARTMENT_ORDER } from '../../../../shared/departments';
import { api } from '../../../api';
import { useLoader } from '../../../useLoader';
import { LoadStatus } from '../../LoadStatus';
import { YearSelect } from '../common';
import { TxForm } from './TxForm';
import { afterError, savedWords } from '../filebox/FileboxPick';
import { TxPane } from './TxPane';
import { flowLine, txAmount } from './txText';
import './tx.css';

// 帳簿 after the switch (版 '2', the single-entry book, 担当 P1-4, 2026-12-04): the year's transactions (by 発生日),
// newest first, as the journals' screen showed them — the list on the left and the opened one on the right (one column
// on a phone: the list, then the opened one with ← 一覧に戻る). A search and the kind and the account above the list;
// the 科目, the department, where it came from and the withdrawn ones under ほかの条件. 記帳する opens the form where an
// opened transaction would be. No 借方・貸方, and no totals of the old journals (残高と予算 counts the new book).

type Pane = { kind: 'none' } | { kind: 'tx'; id: string } | { kind: 'new' } | { kind: 'edit'; detail: TxDetailResponse };

interface Filters {
  kind: TxKind | '';
  accountId: string;
  categoryId: string;
  department: string;
  source: TxSource | '';
  voided: boolean;
}

const NO_FILTERS: Filters = { kind: '', accountId: '', categoryId: '', department: '', source: '', voided: false };

export function TxSection({ me, year, onYear, onChanged }: { me: BooksMe; year: number; onYear: (year: number) => void; onChanged: () => void }) {
  const [typed, setTyped] = useState('');
  const [q, setQ] = useState('');
  const [filters, setFilters] = useState<Filters>(NO_FILTERS);
  // The other conditions are folded (the list first); the button says how many are set.
  const [more, setMore] = useState(false);
  const [pane, setPane] = useState<Pane>({ kind: 'none' });
  const [notice, setNotice] = useState<{ text: string; again?: boolean; error?: string } | null>(null);
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    const t = setTimeout(() => setQ(typed.trim()), 250);
    return () => clearTimeout(t);
  }, [typed]);
  const load = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      const p = new URLSearchParams({ fiscalYear: String(year) });
      if (q) p.set('q', q);
      if (filters.kind) p.set('kind', filters.kind);
      if (filters.accountId) p.set('accountId', filters.accountId);
      if (filters.categoryId) p.set('categoryId', filters.categoryId);
      if (filters.department) p.set('department', filters.department);
      if (filters.source) p.set('source', filters.source);
      if (filters.voided) p.set('voided', '1');
      return api<TxListResponse>('GET', `/api/books/ledger/tx?${p.toString()}`, undefined, signal);
    },
    [year, q, filters, refresh],
  );
  const list = useLoader(load);
  const loadSettings = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      return api<{ settings: BooksSettings; accounts: AccountView[] }>('GET', '/api/books/settings', undefined, signal);
    },
    [refresh],
  );
  const accounts = useLoader(loadSettings).data?.accounts ?? [];
  const reload = () => {
    setRefresh((n) => n + 1);
    onChanged();
  };
  const open = (next: Pane) => {
    setNotice(null);
    setPane(next);
  };
  const set = <K extends keyof Filters>(key: K, value: Filters[K]) => setFilters((f) => ({ ...f, [key]: value }));
  const detailRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = detailRef.current;
    if (pane.kind === 'none' || !el || !window.matchMedia?.('(max-width: 900px)').matches) return;
    // On a phone the opened transaction is under the head and the filters: brought up unless its top is in view.
    const top = el.getBoundingClientRect().top;
    if (top < 64 || top > window.innerHeight * 0.4) el.scrollIntoView?.({ block: 'start' });
  }, [pane]);

  const data = list.data;
  const moneyAccounts = accounts.filter((a) => a.money);
  const categories = accounts.filter((a) => !a.money && (a.kind === 'income' || a.kind === 'expense'));
  const otherCount = [filters.categoryId, filters.department, filters.source].filter(Boolean).length + (filters.voided ? 1 : 0);
  const filtered = q !== '' || otherCount > 0 || filters.kind !== '' || filters.accountId !== '';
  const departments = [...new Set([...DEPARTMENT_ORDER, ...(data?.departments ?? [])])];
  const clear = () => {
    setTyped('');
    setQ('');
    setFilters(NO_FILTERS);
  };

  const row = (t: TxView) => (
    <li key={t.id}>
      <button type="button" className="row-open" aria-current={pane.kind === 'tx' && pane.id === t.id ? 'true' : undefined} onClick={() => open({ kind: 'tx', id: t.id })} data-testid="ledger-tx-row">
        <span className="pay-row-top">
          <span className="row-main">{t.memo || t.counterparty || t.categoryTitle || t.number}</span>
          <span className={`pay-amount ${t.kind === 'income' ? 'books-in' : 'books-out'}`}>{txAmount(t)}</span>
        </span>
        <span className="row-meta">
          <span>{t.date}</span>
          <span>{t.kindLabel}</span>
          <span>{flowLine(t)}</span>
          {t.counterparty && t.memo && <span>{t.counterparty}</span>}
          {t.accrualDate !== t.date && <span>発生日 {t.accrualDate}</span>}
          <span>{t.number}</span>
          <span className={t.source === 'manual' ? undefined : 'pay-badge'}>{t.sourceLabel}</span>
          {t.voided && <span className="pay-badge short">取り消し</span>}
          {(t.receiptCount ?? 0) > 0 && <span>領収書 {t.receiptCount}</span>}
        </span>
      </button>
    </li>
  );

  const detail = () => {
    const back = (
      <button type="button" className="back-link" onClick={() => setPane({ kind: 'none' })}>
        ← 一覧に戻る
      </button>
    );
    if (pane.kind === 'none') {
      return (
        <div className="detail-placeholder">
          <h2>取引を選択</h2>
          <p>一覧から選ぶと、取引の中身と直した記録を見られます。</p>
        </div>
      );
    }
    if (pane.kind === 'new' || pane.kind === 'edit') {
      const editing = pane.kind === 'edit' ? pane.detail : null;
      return (
        <>
          {back}
          <TxForm
            key={editing ? `${editing.tx.id}:${editing.tx.version}` : `new-${refresh}`}
            accounts={accounts}
            editing={editing?.tx ?? null}
            locks={editing ? { item: editing.tx.itemId !== null, linked: editing.link !== null } : undefined}
            filebox={me.canEdit && (me.features as Record<string, boolean> | undefined)?.filebox === true}
            onSaved={(saved, after) => {
              reload();
              setPane({ kind: 'tx', id: saved.tx.id });
              const where = saved.tx.fiscalYear !== year ? `発生日が ${saved.tx.fiscalYear}年度なので、${saved.tx.fiscalYear}年度の一覧に出ます。` : '';
              const failed = afterError(after, '取引');
              setNotice({
                text: `${saved.tx.number} を${editing ? '直しました' : '記帳しました'}（${yen(saved.tx.amountYen)}）。${where}${savedWords(after)}`,
                again: !editing,
                ...(failed ? { error: failed } : {}),
              });
            }}
            onCancel={() => setPane(editing ? { kind: 'tx', id: editing.tx.id } : { kind: 'none' })}
          />
        </>
      );
    }
    return (
      <>
        {back}
        <TxPane
          key={`${pane.id}:${refresh}`}
          id={pane.id}
          accounts={accounts}
          canEdit={me.canEdit}
          onChanged={(text) => {
            reload();
            // A receipt added or taken off says nothing more than the pane shows.
            if (text) setNotice({ text });
          }}
          onEdit={(d) => open({ kind: 'edit', detail: d })}
        />
      </>
    );
  };

  return (
    // On a phone an opened transaction or the form is shown alone: the search and the conditions wait in the list.
    <div className={`pay-view ${pane.kind !== 'none' ? 'ledger-tx-open' : ''}`} data-testid="ledger-tx">
      <div className="pay-head">
        <div className="pane-title">
          <h2>帳簿</h2>
          <span className="pane-sub">お金の出入り（単式）</span>
        </div>
        <div className="actions">
          <YearSelect
            year={year}
            onChange={(y) => {
              onYear(y);
              setPane({ kind: 'none' });
            }}
          />
          {me.canEdit && (
            <button type="button" onClick={() => open({ kind: 'new' })} data-testid="ledger-tx-new">
              記帳する
            </button>
          )}
        </div>
      </div>
      {!me.canEdit && <p className="hint">見る権限だけがあります。記帳するのは「会計の確定」の権限がある人です。</p>}
      {data?.closedThrough && <p className="hint">{data.closedThrough} までは締めてあります。</p>}
      {notice?.error && (
        <p className="status error" role="alert" data-testid="ledger-tx-receipt-error">
          {notice.error}
        </p>
      )}
      {notice && (
        <p className="status ok" role="status">
          {notice.text}
          {notice.again && (
            <button type="button" className="secondary" onClick={() => open({ kind: 'new' })} data-testid="ledger-tx-again">
              続けて記帳する
            </button>
          )}
        </p>
      )}
      <div className="list-tools ledger-tx-tools">
        <label htmlFor="ledger-tx-search" className="sr-only">
          帳簿を探す
        </label>
        <input id="ledger-tx-search" className="list-search" type="search" value={typed} placeholder="摘要・相手先・科目・金額・番号" maxLength={100} onChange={(e) => setTyped(e.target.value)} data-testid="ledger-tx-search" />
        <label className="books-inline-field">
          区分
          <select value={filters.kind} onChange={(e) => set('kind', e.target.value as TxKind | '')} data-testid="ledger-tx-kind">
            <option value="">すべて</option>
            {TX_KINDS.map((k) => (
              <option key={k} value={k}>
                {TX_KIND_LABELS[k]}
              </option>
            ))}
          </select>
        </label>
        <label className="books-inline-field">
          口座
          <select value={filters.accountId} onChange={(e) => set('accountId', e.target.value)} data-testid="ledger-tx-account">
            <option value="">すべて</option>
            {moneyAccounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.title}
              </option>
            ))}
          </select>
        </label>
        <button type="button" className="secondary ledger-tx-toggle" aria-expanded={more} aria-controls="ledger-tx-more" onClick={() => setMore((m) => !m)} data-testid="ledger-tx-more">
          {more ? 'ほかの条件をしまう' : `ほかの条件${otherCount > 0 ? `（${otherCount}）` : ''}`}
        </button>
        {more && (
          <div className="ledger-tx-more" id="ledger-tx-more">
            <label className="books-inline-field">
              科目
              <select value={filters.categoryId} onChange={(e) => set('categoryId', e.target.value)} data-testid="ledger-tx-category">
                <option value="">すべて</option>
                {(['expense', 'income'] as const).map((kind) => (
                  <optgroup key={kind} label={kind === 'income' ? '収入の科目' : '支出の科目'}>
                    {categories
                      .filter((a) => a.kind === kind)
                      .map((a) => (
                        <option key={a.id} value={a.id}>
                          {a.title}
                        </option>
                      ))}
                  </optgroup>
                ))}
              </select>
            </label>
            <label className="books-inline-field">
              部局
              <select value={filters.department} onChange={(e) => set('department', e.target.value)} data-testid="ledger-tx-department">
                <option value="">すべて</option>
                {departments.map((d) => (
                  <option key={d} value={d}>
                    {d}
                  </option>
                ))}
              </select>
            </label>
            <label className="books-inline-field">
              出どころ
              <select value={filters.source} onChange={(e) => set('source', e.target.value as TxSource | '')} data-testid="ledger-tx-source">
                <option value="">すべて</option>
                {TX_SOURCES.map((s) => (
                  <option key={s} value={s}>
                    {TX_SOURCE_LABELS[s]}
                  </option>
                ))}
              </select>
            </label>
            <label className="ledger-tx-check">
              <input type="checkbox" checked={filters.voided} onChange={(e) => set('voided', e.target.checked)} data-testid="ledger-tx-voided" />
              取り消した取引も出す
            </label>
          </div>
        )}
      </div>
      <div style={{ position: 'relative' }}>
        <LoadStatus loader={list} what="帳簿" />
      </div>
      {data && (
        <div className={`pay-body ${pane.kind !== 'none' ? 'has-detail' : ''}`}>
          <div className="pay-list">
            <p className="hint" data-testid="ledger-tx-total">
              {data.total} 件{filtered ? '（条件で絞っています）' : ''}
            </p>
            {data.txs.length > 0 ? (
              <ul className="rows-list pay-rows" aria-label="取引">
                {data.txs.map(row)}
              </ul>
            ) : filtered ? (
              <div className="list-empty">
                <p>条件に合う取引はありません。</p>
                <button type="button" className="secondary" onClick={clear}>
                  条件を外す
                </button>
              </div>
            ) : (
              <div className="list-empty">
                <p>{year}年度の取引はまだありません。</p>
                {me.canEdit && <p className="hint">「記帳する」から入れてください。</p>}
              </div>
            )}
          </div>
          <div className="pay-detail" aria-label="取引の詳細" ref={detailRef}>
            {detail()}
          </div>
        </div>
      )}
    </div>
  );
}
