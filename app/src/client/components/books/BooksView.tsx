import { Fragment, useCallback, useEffect, useState, type ReactNode } from 'react';
import type { BooksMe, BooksSummary } from '../../../shared/books';
import type { PaymentsMe } from '../../../shared/payments';
import { api } from '../../api';
import { useLoader } from '../../useLoader';
import { LoadStatus } from '../LoadStatus';
import { AccountingView } from '../payments/AccountingView';
import { CashSection } from './cash/CashSection';
import { ClaimsSection } from './ClaimsSection';
import { FileboxSection } from './filebox/FileboxSection';
import { CurrentYearContext } from './common';
import { FeatureSwitches } from './FeatureSwitches';
import { ConversionSection } from './ledger/ConversionSection';
import { LedgerSection } from './LedgerSection';
import { TxSection } from './ledger/TxSection';
import { LedgerReportSection } from './ledger/ReportSection';
import { DepositsLedgerSection } from './ledger/DepositsLedgerSection';
import { YayoiLedgerSection } from './ledger/YayoiLedgerSection';
import { ReportsSection } from './ReportsSection';
import { BooksSettingsSection } from './SettingsSection';
import { YayoiSection } from './YayoiSection';
import '../payments/payments.css';
import './books.css';

// 会計 (2026-11-05). Every member: their reimbursement claims (立替精算). The accounting section (会計を見る / 会計の確定):
// the books (帳簿), the balances and the budget, the payments screen (入金確認), 弥生 and the settings. A member
// without the accounting permission sees the claims only, without the switch. The counts on the switch are the things
// waiting for the accounting section (claims to check, deposits to book, entries not yet sent to 弥生).
// One year for the whole tab (2026-12-03): the payments screen takes it too, and every year picker lists the years
// around this fiscal year (CurrentYearContext), so a year looked at elsewhere is the year shown here.
// The sections are one list (2026-12-03, P0a): each part of 会計 adds its own line to BOOKS_SECTIONS below.

/** A section's key: the URL (#/books/<key>) and the switch's test id (books-section-<key>). */
export type BooksSection = string;

/** What a section's screen gets. */
export interface BooksSectionProps {
  me: BooksMe;
  year: number;
  onYear: (year: number) => void;
  /** The summary of the year (会計を見る only; null before it is read or without the permission). */
  summary: BooksSummary | null;
  /** After a write: the counts and the summary are read again. */
  onChanged: () => void;
  /** The payments screen's permissions (入金確認), once read. */
  payments: PaymentsMe | null;
}

export interface BooksSectionDef {
  key: BooksSection;
  /** The name on the switch. */
  label: string;
  /** Who sees it (the server checks every request again). */
  visible: (me: BooksMe, payments: PaymentsMe | null) => boolean;
  /** A part that is switched on one by one (books-features.ts): hidden while off. */
  feature?: string;
  /**
   * Which book the section works on (BooksMe.bookMode: 'journals' = 版 '1', 'ledger' = 版 '2' after the switch).
   * Absent: both. A screen of the old journals and its single-entry counterpart share the key (the same URL) and each
   * says its mode, so the switch changes the screen behind #/books/<key> (版2の画面の入口_v1.md).
   */
  mode?: BooksMe['bookMode'];
  /** The count on the switch (nothing at 0), and what it counts, for the screen reader. */
  count?: (summary: BooksSummary) => number;
  countMeaning?: string;
  render: (p: BooksSectionProps) => ReactNode;
}

/**
 * The sections in the order of the switch. A part adds one entry, e.g.
 * `{ key: 'cash', label: '現金出納帳', feature: 'cash', visible: (me) => me.canView, count: (s) => s.sectionCounts.cash ?? 0, countMeaning: '…', render: (p) => <CashSection {...p} /> },`
 */
const BOOKS_SECTIONS: readonly BooksSectionDef[] = [
  { key: 'claims', label: '立替精算', visible: () => true, count: (s) => s.claimsWaiting, countMeaning: '確認待ち', render: (p) => <ClaimsSection me={p.me} year={p.year} onYear={p.onYear} onChanged={p.onChanged} /> },
  { key: 'ledger', label: '帳簿', mode: 'journals', visible: (me) => me.canView, count: (s) => s.depositsToBook, countMeaning: '帳簿に入れる入金', render: (p) => <LedgerSection me={p.me} year={p.year} onYear={p.onYear} summary={p.summary} onChanged={p.onChanged} /> },
  { key: 'ledger', label: '帳簿', mode: 'ledger', visible: (me) => me.canView, render: (p) => <TxSection me={p.me} year={p.year} onYear={p.onYear} onChanged={p.onChanged} /> },
  { key: 'filebox', label: '証憑', feature: 'filebox', visible: (me) => me.canView || me.canFilebox === true, count: (s) => s.sectionCounts.filebox ?? 0, countMeaning: '未処理の証憑', render: (p) => <FileboxSection me={p.me} onChanged={p.onChanged} /> },
  { key: 'reports', label: '残高と予算', mode: 'journals', visible: (me) => me.canView, render: (p) => <ReportsSection me={p.me} year={p.year} onYear={p.onYear} summary={p.summary} onChanged={p.onChanged} /> },
  { key: 'reports', label: '残高と予算', mode: 'ledger', visible: (me) => me.canView, render: (p) => <LedgerReportSection me={p.me} year={p.year} onYear={p.onYear} onChanged={p.onChanged} /> },
  { key: 'deposits', label: '入金から記帳', mode: 'ledger', visible: (me, payments) => me.canView && payments?.canView === true, count: (s) => s.sectionCounts.deposits ?? 0, countMeaning: '帳簿に入れる入金', render: (p) => <DepositsLedgerSection me={p.me} onChanged={p.onChanged} /> },
  { key: 'cash', label: '現金', mode: 'ledger', feature: 'cash', visible: (me) => me.canView, count: (s) => s.sectionCounts.cash ?? 0, countMeaning: '確認待ちの現金の出し入れ', render: (p) => <CashSection me={p.me} year={p.year} onYear={p.onYear} onChanged={p.onChanged} /> },
  {
    key: 'payments',
    label: '入金確認',
    visible: (me, payments) => me.canView && payments?.canView === true,
    render: (p) => p.payments && <AccountingView me={p.payments} year={p.year} onYear={p.onYear} currentYear={p.me.fiscalYear} title="入金確認" />,
  },
  { key: 'yayoi', label: '弥生', mode: 'journals', visible: (me) => me.canEdit, count: (s) => s.yayoi.unexported + s.yayoi.changedAfterExport, countMeaning: '弥生へ書き出す・直す仕訳', render: (p) => <YayoiSection year={p.year} onYear={p.onYear} onChanged={p.onChanged} /> },
  { key: 'yayoi', label: '弥生', mode: 'ledger', visible: (me) => me.canEdit, count: (s) => s.sectionCounts.yayoi ?? 0, countMeaning: '弥生へ書き出す仕訳・弥生で手で直すもの', render: (p) => <YayoiLedgerSection year={p.year} onYear={p.onYear} onChanged={p.onChanged} /> },
  { key: 'conversion', label: '切り替えの下見', mode: 'journals', feature: 'ledger-switch', visible: (me) => me.canEdit, render: () => <ConversionSection /> },
  {
    key: 'settings',
    label: '科目と設定',
    visible: (me) => me.canView,
    render: (p) => (
      <>
        <BooksSettingsSection me={p.me} year={p.year} onYear={p.onYear} summary={p.summary} onChanged={p.onChanged} />
        <FeatureSwitches me={p.me} onChanged={p.onChanged} />
      </>
    ),
  },
];

export function parseBooksSection(value: string | undefined): BooksSection | null {
  return BOOKS_SECTIONS.some((s) => s.key === value) ? (value as BooksSection) : null;
}

/** Whether a part is switched on for this person's screens (an answer without the switches: off). */
const switchedOn = (me: BooksMe, feature: string) => (me.features as Record<string, boolean> | undefined)?.[feature] === true;

export function BooksView({ section, onSection }: { section: BooksSection | null; onSection: (section: BooksSection) => void }) {
  const [refresh, setRefresh] = useState(0);
  // After a write the summary and BooksMe are read again: a part switched on or off (機能の切り替え) shows or hides its
  // section at once, without opening 会計 again (the last BooksMe stays on screen while it is read).
  const loadMe = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      return api<BooksMe>('GET', '/api/books/me', undefined, signal);
    },
    [refresh],
  );
  const me = useLoader(loadMe);
  const [payments, setPayments] = useState<PaymentsMe | null>(null);
  const [year, setYear] = useState<number | null>(null);
  const changed = useCallback(() => setRefresh((n) => n + 1), []);
  const canView = me.data?.canView === true;

  useEffect(() => {
    if (!canView) return;
    const controller = new AbortController();
    api<PaymentsMe>('GET', '/api/payments/me', undefined, controller.signal).then(setPayments, () => setPayments(null));
    return () => controller.abort();
  }, [canView]);

  const shownYear = year ?? me.data?.fiscalYear ?? new Date().getFullYear();
  const loadSummary = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      return canView ? api<BooksSummary>('GET', `/api/books/summary?fiscalYear=${shownYear}`, undefined, signal) : Promise.resolve(null);
    },
    [canView, shownYear, refresh],
  );
  const summary = useLoader(loadSummary).data;

  if (!me.data) {
    return (
      <main className="main books-view">
        <h2>会計</h2>
        <LoadStatus loader={me} what="会計" />
      </main>
    );
  }
  const who = me.data;
  const available = BOOKS_SECTIONS.filter((s) => (!s.mode || s.mode === who.bookMode) && s.visible(who, payments) && (!s.feature || switchedOn(who, s.feature)));
  const home = who.canView && available.some((s) => s.key === 'ledger') ? 'ledger' : 'claims';
  const current: BooksSection = section && available.some((s) => s.key === section) ? section : home;
  const shown = available.find((s) => s.key === current);
  const props: BooksSectionProps = { me: who, year: shownYear, onYear: setYear, summary, onChanged: changed, payments };

  return (
    <CurrentYearContext.Provider value={who.fiscalYear}>
      <main className="main books-view" data-testid="books">
        {available.length > 1 && (
          <nav className="books-sections filter-chips" aria-label="会計の画面">
            {available.map((s) => {
              // What each count is, for the reader that hears it (the number alone is shown).
              const count = summary && s.count ? s.count(summary) : 0;
              return (
                <button key={s.key} type="button" className="filter-chip" aria-pressed={current === s.key} onClick={() => onSection(s.key)} data-testid={`books-section-${s.key}`}>
                  {s.label}
                  {count ? (
                    <span className="option-count" title={`${s.countMeaning} ${count} 件`}>
                      {' '}
                      <span aria-hidden="true">{count}</span>
                      <span className="sr-only">（{s.countMeaning} {count} 件）</span>
                    </span>
                  ) : null}
                </button>
              );
            })}
          </nav>
        )}
        {shown && <Fragment key={`${shown.key}:${shown.mode ?? ''}`}>{shown.render(props)}</Fragment>}
      </main>
    </CurrentYearContext.Provider>
  );
}
