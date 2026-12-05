import { useState, type MouseEvent } from 'react';
import type { BooksMe, BooksSummary } from '../../../shared/books';
import type { BooksSection, BooksSectionDef } from './BooksView';
import { DepositsPane } from './DepositsPane';

// The way of a deposit through 会計 (2026-12-05): ① 入金確認 puts a bank deposit against an invoice and confirms it;
// ② 入金から記帳 puts what was confirmed into the books. They were two screens far apart (入金確認 a tab, 入金から記帳 a
// button inside 帳簿 before the switch and a tab after it) with nothing saying that one follows the other. Both are now
// tabs side by side, and each starts with this strip: the two steps, the one shown, and how many wait at the second.

export function DepositsFlow({ current, sections, summary, onSection }: { current: 'payments' | 'deposits'; sections: readonly BooksSectionDef[]; summary: BooksSummary | null; onSection: (section: BooksSection) => void }) {
  const has = (key: string) => sections.some((s) => s.key === key);
  if (!has('payments') || !has('deposits')) return null;
  const deposits = sections.find((s) => s.key === 'deposits');
  const waiting = summary && deposits?.count ? deposits.count(summary) : 0;
  const go = (key: BooksSection) => (e: MouseEvent<HTMLAnchorElement>) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault();
    onSection(key);
  };
  const step = (key: 'payments' | 'deposits', n: string, name: string, what: string, extra?: string) => (
    <li>
      <a href={`#/books/${key}`} aria-current={current === key ? 'step' : undefined} onClick={go(key)} data-testid={`deposits-flow-${key}`}>
        <span className="books-flow-n" aria-hidden="true">
          {n}
        </span>
        <span>
          <strong>{name}</strong>
          <span className="books-flow-what">
            {what}
            {extra && <span className="books-tab-count">{extra}</span>}
          </span>
        </span>
      </a>
    </li>
  );
  return (
    <nav className="books-flow" aria-label="入金の流れ" data-testid="deposits-flow">
      <ol>
        {step('payments', '1', '入金確認', '銀行の入金を請求に充てて確定する')}
        <li className="books-flow-arrow" aria-hidden="true">
          →
        </li>
        {step('deposits', '2', '入金から記帳', '確定した入金を帳簿に入れる', waiting > 0 ? `記帳待ち ${waiting}` : undefined)}
      </ol>
    </nav>
  );
}

/** 入金から記帳 before the switch (版 '1'), as its own tab like after it (DepositsLedgerSection): it was a pane of 帳簿. */
export function DepositsJournalsSection({ me, onChanged }: { me: BooksMe; onChanged: () => void }) {
  const [notice, setNotice] = useState<string | null>(null);
  return (
    <section className="books-section" data-testid="deposits-journals">
      {notice && (
        <p className="status ok" role="status">
          {notice}
        </p>
      )}
      <DepositsPane
        canEdit={me.canEdit}
        onBooked={(text) => {
          setNotice(text);
          onChanged();
        }}
      />
    </section>
  );
}
