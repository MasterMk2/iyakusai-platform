import { Fragment, useCallback, useEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react';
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
import { DepositsFlow, DepositsJournalsSection } from './DepositsFlow';
import { FeatureSwitches } from './FeatureSwitches';
import { ConversionSection } from './ledger/ConversionSection';
import { LedgerSection } from './LedgerSection';
import { TxSection } from './ledger/TxSection';
import { LedgerReportSection } from './ledger/ReportSection';
import { DepositsLedgerSection } from './ledger/DepositsLedgerSection';
import { YayoiLedgerSection } from './ledger/YayoiLedgerSection';
import { ReportsSection } from './ReportsSection';
import { TodoSection } from './TodoSection';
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
  /** The summary's loading, failure and retry (やること says when the counts could not be read). */
  summaryState: BooksSummaryState;
  /** The sections this person sees, in the order of the tabs, and the way to open one. */
  sections: readonly BooksSectionDef[];
  onSection: (section: BooksSection) => void;
}

export type BooksSummaryState = ReturnType<typeof useLoader<BooksSummary | null>>;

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
  /**
   * Where it stands in the row of screens (2026-12-05): 'home' = やること, 'work' = what comes in to be dealt with,
   * 'books' = the books and what they add up to, 'admin' = 弥生 and the settings. Absent: 'books'. A line splits the
   * groups.
   */
  group?: BooksGroup;
  /** One line on what the screen is for (the hover text on its tab). */
  description?: string;
  /** The count on the switch (nothing at 0), and what it counts, for the screen reader. */
  count?: (summary: BooksSummary) => number;
  countMeaning?: string;
  /** The short word shown with the count on the tab (未処理 3). Absent: the number alone. */
  countLabel?: string;
  render: (p: BooksSectionProps) => ReactNode;
}

export type BooksGroup = 'home' | 'work' | 'books' | 'admin';
const GROUP_ORDER: readonly BooksGroup[] = ['home', 'work', 'books', 'admin'];

/**
 * The sections in the order of the switch. A part adds one entry, e.g.
 * `{ key: 'cash', label: '現金出納帳', feature: 'cash', visible: (me) => me.canView, count: (s) => s.sectionCounts.cash ?? 0, countMeaning: '…', render: (p) => <CashSection {...p} /> },`
 */
const BOOKS_SECTIONS: readonly BooksSectionDef[] = [
  {
    key: 'todo',
    label: 'やること',
    group: 'home',
    description: '待っているものと今年度の数字、会計の画面の案内です。',
    visible: (me) => me.canView,
    render: (p) => <TodoSection year={p.year} onYear={p.onYear} summary={p.summaryState} sections={p.sections.filter((s) => s.key !== 'todo')} groups={inGroups} onSection={p.onSection} />,
  },
  { key: 'claims', label: '立替精算', group: 'work', description: '委員が立て替えて払った分の申請を確かめて、返金します。', visible: () => true, count: (s) => s.claimsWaiting, countMeaning: '確認待ちの立替精算', countLabel: '確認待ち', render: (p) => <ClaimsSection me={p.me} year={p.year} onYear={p.onYear} onChanged={p.onChanged} /> },
  { key: 'ledger', label: '帳簿', mode: 'journals', group: 'books', description: 'お金の出入り（仕訳）の一覧です。記帳もここからします。', visible: (me) => me.canView, render: (p) => <LedgerSection me={p.me} year={p.year} onYear={p.onYear} summary={p.summary} onChanged={p.onChanged} depositsTab={p.sections.some((s) => s.key === 'deposits')} /> },
  { key: 'ledger', label: '帳簿', mode: 'ledger', group: 'books', description: 'お金の出入り（取引）の一覧です。記帳もここからします。', visible: (me) => me.canView, render: (p) => <TxSection me={p.me} year={p.year} onYear={p.onYear} onChanged={p.onChanged} /> },
  { key: 'filebox', label: '証憑', feature: 'filebox', group: 'work', description: '領収書・請求書の写真を入れておき、帳簿に付けます。', visible: (me) => me.canView || me.canFilebox === true, count: (s) => s.sectionCounts.filebox ?? 0, countMeaning: '未処理の証憑', countLabel: '未処理', render: (p) => <FileboxSection me={p.me} onChanged={p.onChanged} /> },
  {
    key: 'payments',
    label: '入金確認',
    group: 'work',
    description: '出店料などの請求と、銀行の入金を照らし合わせます。',
    visible: (me, payments) => me.canView && payments?.canView === true,
    render: (p) =>
      p.payments && (
        <>
          <DepositsFlow current="payments" sections={p.sections} summary={p.summary} onSection={p.onSection} />
          <AccountingView me={p.payments} year={p.year} onYear={p.onYear} currentYear={p.me.fiscalYear} title="入金確認" />
        </>
      ),
  },
  { key: 'deposits', label: '入金から記帳', mode: 'journals', group: 'work', description: '入金確認で確定した入金を、帳簿に入れます。', visible: (me, payments) => me.canView && payments?.canView === true, count: (s) => s.depositsToBook, countMeaning: '帳簿に入れる入金', countLabel: '記帳待ち', render: (p) => <><DepositsFlow current="deposits" sections={p.sections} summary={p.summary} onSection={p.onSection} /><DepositsJournalsSection me={p.me} onChanged={p.onChanged} /></> },
  { key: 'deposits', label: '入金から記帳', mode: 'ledger', group: 'work', description: '入金確認で確定した入金を、帳簿に入れます。', visible: (me, payments) => me.canView && payments?.canView === true, count: (s) => s.sectionCounts.deposits ?? 0, countMeaning: '帳簿に入れる入金', countLabel: '記帳待ち', render: (p) => <><DepositsFlow current="deposits" sections={p.sections} summary={p.summary} onSection={p.onSection} /><DepositsLedgerSection me={p.me} onChanged={p.onChanged} /></> },
  { key: 'reports', label: '残高と予算', mode: 'journals', group: 'books', description: '口座ごとの残高と、科目ごとの予算と実績を見ます。', visible: (me) => me.canView, render: (p) => <ReportsSection me={p.me} year={p.year} onYear={p.onYear} summary={p.summary} onChanged={p.onChanged} /> },
  { key: 'reports', label: '残高と予算', mode: 'ledger', group: 'books', description: '口座の残高、予算と実績、未収と未払を見ます。', visible: (me) => me.canView, render: (p) => <LedgerReportSection me={p.me} year={p.year} onYear={p.onYear} onChanged={p.onChanged} /> },
  { key: 'cash', label: '現金', mode: 'ledger', feature: 'cash', group: 'books', description: '現金の出し入れを記録し、金庫の現金を数えて合わせます。', visible: (me) => me.canView, count: (s) => s.sectionCounts.cash ?? 0, countMeaning: '確認待ちの現金の出し入れ', countLabel: '確認待ち', render: (p) => <CashSection me={p.me} year={p.year} onYear={p.onYear} onChanged={p.onChanged} /> },
  { key: 'yayoi', label: '弥生会計', mode: 'journals', group: 'admin', description: '弥生会計へ仕訳を書き出し、弥生会計の仕訳と期首残高を取り込みます。', visible: (me) => me.canEdit, count: (s) => s.yayoi.unexported + s.yayoi.changedAfterExport, countMeaning: '弥生へ書き出す・直す仕訳', countLabel: '未反映', render: (p) => <YayoiSection year={p.year} onYear={p.onYear} onChanged={p.onChanged} /> },
  { key: 'yayoi', label: '弥生会計', mode: 'ledger', group: 'admin', description: '弥生会計へ仕訳を書き出し、弥生会計で記帳した分を取り込みます。', visible: (me) => me.canEdit, count: (s) => s.sectionCounts.yayoi ?? 0, countMeaning: '弥生へ書き出す仕訳・弥生で手で直すもの', countLabel: '未反映', render: (p) => <YayoiLedgerSection year={p.year} onYear={p.onYear} onChanged={p.onChanged} /> },
  {
    key: 'settings',
    label: '科目と設定',
    group: 'admin',
    description: '科目・期首残高・記帳の決まり・スプレッドシート・機能の入り切りを設定します。',
    visible: (me) => me.canView,
    render: (p) => (
      <>
        <BooksSettingsSection me={p.me} year={p.year} onYear={p.onYear} summary={p.summary} onChanged={p.onChanged} />
        <FeatureSwitches me={p.me} onChanged={p.onChanged} />
      </>
    ),
  },
  { key: 'conversion', label: '単式への切り替え', mode: 'journals', feature: 'ledger-switch', group: 'admin', description: '帳簿を単式に切り替える前に、今の仕訳がどう移るかを下見し、合わない仕訳の扱いを決めます（切り替えまでの画面）。', visible: (me) => me.canEdit, render: () => <ConversionSection /> },
];

export function parseBooksSection(value: string | undefined): BooksSection | null {
  return BOOKS_SECTIONS.some((s) => s.key === value) ? (value as BooksSection) : null;
}

/** Whether a part is switched on for this person's screens (an answer without the switches: off). */
const switchedOn = (me: BooksMe, feature: string) => (me.features as Record<string, boolean> | undefined)?.[feature] === true;

/** The sections in the order of the row: by group (GROUP_ORDER), then as listed in BOOKS_SECTIONS. */
function inGroups(sections: readonly BooksSectionDef[]): { group: BooksGroup; sections: BooksSectionDef[] }[] {
  return GROUP_ORDER.map((group) => ({ group, sections: sections.filter((s) => (s.group ?? 'books') === group) })).filter((g) => g.sections.length > 0);
}

/**
 * The row of 会計's screens (2026-12-05, docs/ui-guidelines.md §11). It was a row of the filter chips, which elsewhere
 * narrow a list: it read as a filter, its eight names stood in one line however often each is used, and its counts were
 * bare numbers (証憑 9, 弥生 68) whose meaning only the hover text and the screen reader gave. Now: links shown as tabs
 * (the current one underlined, aria-current), the groups split by a line, and each count with its word (未処理 3). On a
 * phone the row is one line that scrolls sideways (it took four lines), kept with the current tab in view.
 */
function BooksTabs({ sections, current, summary, onSection }: { sections: readonly BooksSectionDef[]; current: BooksSection; summary: BooksSummary | null; onSection: (section: BooksSection) => void }) {
  const rowRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const row = rowRef.current;
    const tab = row?.querySelector<HTMLElement>('[aria-current="page"]');
    if (!row || !tab || row.scrollWidth <= row.clientWidth) return;
    const left = tab.getBoundingClientRect().left - row.getBoundingClientRect().left + row.scrollLeft;
    if (left < row.scrollLeft || left + tab.offsetWidth > row.scrollLeft + row.clientWidth) row.scrollLeft = Math.max(0, left - 24);
    // Again when the counts come in: they widen the tabs before the current one.
  }, [current, summary]);
  const select = (key: BooksSection) => (e: MouseEvent<HTMLAnchorElement>) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault();
    onSection(key);
  };
  return (
    <nav className="books-tabs" aria-label="会計の画面" ref={rowRef}>
      {inGroups(sections).map(({ group, sections: items }) => (
        <ul key={group} className="books-tabs-group" data-group={group}>
          {items.map((s) => {
            const count = summary && s.count ? s.count(summary) : 0;
            return (
              <li key={s.key}>
                <a href={`#/books/${s.key}`} aria-current={current === s.key ? 'page' : undefined} onClick={select(s.key)} title={s.description} data-testid={`books-section-${s.key}`}>
                  {s.label}
                  {count ? (
                    <span className="books-tab-count">
                      <span aria-hidden="true">{s.countLabel ? `${s.countLabel} ${count}` : count}</span>
                      <span className="sr-only">（{s.countMeaning} {count} 件）</span>
                    </span>
                  ) : null}
                </a>
              </li>
            );
          })}
        </ul>
      ))}
    </nav>
  );
}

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
  const summaryState = useLoader(loadSummary);
  const summary = summaryState.data;

  if (!me.data) {
    return (
      <main className="main books-view">
        <h2>会計</h2>
        <LoadStatus loader={me} what="会計" />
      </main>
    );
  }
  const who = me.data;
  const available = inGroups(BOOKS_SECTIONS.filter((s) => (!s.mode || s.mode === who.bookMode) && s.visible(who, payments) && (!s.feature || switchedOn(who, s.feature)))).flatMap((g) => g.sections);
  // The accounting section starts at やること (2026-12-05; it was 帳簿), every other member at 立替精算.
  const home = available.some((s) => s.key === 'todo') ? 'todo' : available.some((s) => s.key === 'ledger') ? 'ledger' : 'claims';
  const current: BooksSection = section && available.some((s) => s.key === section) ? section : home;
  const shown = available.find((s) => s.key === current);
  const props: BooksSectionProps = { me: who, year: shownYear, onYear: setYear, summary, onChanged: changed, payments, summaryState, sections: available, onSection };

  return (
    <CurrentYearContext.Provider value={who.fiscalYear}>
      <main className="main books-view" data-testid="books">
        {available.length > 1 && <BooksTabs sections={available} current={current} summary={summary} onSection={onSection} />}
        {shown && <Fragment key={`${shown.key}:${shown.mode ?? ''}`}>{shown.render(props)}</Fragment>}
      </main>
    </CurrentYearContext.Provider>
  );
}
