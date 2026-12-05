import type { MouseEvent } from 'react';
import { yen, type BooksSummary } from '../../../shared/books';
import { LoadStatus } from '../LoadStatus';
import type { BooksGroup, BooksSection, BooksSectionDef, BooksSummaryState } from './BooksView';
import { YearSelect } from './common';

// やること (2026-12-05, docs/ui-guidelines.md §11): the first screen of 会計 for the accounting section, after freee会計's
// home. What waits for someone, in words, each with the way to the screen where it is done; the year's figures; and a
// map of the screens with one line each. Everything comes from the summary the tabs already read and from the sections'
// own counts (count, countMeaning), so a part that adds a section with a count shows here without a change.

const GROUP_HEADS: Record<Exclude<BooksGroup, 'home'>, string> = {
  work: '届いたものを処理する',
  books: '帳簿と残高',
  admin: '弥生と設定',
};

export function TodoSection({
  year,
  onYear,
  summary,
  sections,
  groups,
  onSection,
}: {
  year: number;
  onYear: (year: number) => void;
  summary: BooksSummaryState;
  /** The other sections this person sees, in the order of the tabs. */
  sections: readonly BooksSectionDef[];
  groups: (sections: readonly BooksSectionDef[]) => { group: BooksGroup; sections: BooksSectionDef[] }[];
  onSection: (section: BooksSection) => void;
}) {
  const data: BooksSummary | null = summary.data;
  const go = (key: BooksSection) => (e: MouseEvent<HTMLAnchorElement>) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault();
    onSection(key);
  };
  const waiting = data ? sections.map((s) => ({ s, count: s.count ? s.count(data) : 0 })).filter((w) => w.count > 0) : [];
  const has = (key: BooksSection) => sections.some((s) => s.key === key);
  const balance = data ? data.balances.reduce((sum, b) => sum + b.balanceYen, 0) : 0;

  return (
    <div className="pay-view books-todo" data-testid="books-todo">
      <div className="pay-head">
        <div className="pane-title">
          <h2>やること</h2>
          <span className="pane-sub">{data ? `${data.fiscalYear}年度（${data.from}〜${data.to}）` : `${year}年度`}</span>
        </div>
        <div className="actions">
          <YearSelect year={year} onChange={onYear} />
        </div>
      </div>

      <section className="books-todo-block" aria-labelledby="todo-waiting">
        <h3 id="todo-waiting">待っているもの</h3>
        {(summary.loading || summary.error || summary.cancelled) && <LoadStatus loader={summary} what="件数" />}
        {data && !summary.error && waiting.length === 0 && (
          <p className="books-todo-none" data-testid="books-todo-none">
            いま待っているものはありません。
          </p>
        )}
        {waiting.length > 0 && (
          <ul className="books-todo-list">
            {waiting.map(({ s, count }) => (
              <li key={s.key}>
                <a href={`#/books/${s.key}`} onClick={go(s.key)} data-testid={`books-todo-${s.key}`}>
                  <span className="books-todo-what">{s.countMeaning ?? s.label}</span>
                  <span className="books-todo-count">{count} 件</span>
                  <span className="books-todo-go">
                    {s.label}を開く<span aria-hidden="true"> ›</span>
                  </span>
                </a>
              </li>
            ))}
          </ul>
        )}
      </section>

      {data && (
        <section className="books-todo-block" aria-labelledby="todo-figures">
          <h3 id="todo-figures">{data.fiscalYear}年度の数字</h3>
          <dl className="books-todo-figures" data-testid="books-todo-figures">
            <div>
              <dt>収入</dt>
              <dd className="pay-amount">{yen(data.incomeYen)}</dd>
            </div>
            <div>
              <dt>支出</dt>
              <dd className="pay-amount">{yen(data.expenseYen)}</dd>
            </div>
            <div>
              <dt>口座の残高</dt>
              <dd className="pay-amount">{yen(balance)}</dd>
            </div>
            {data.owedYen > 0 && (
              <div>
                <dt>返金待ちの立替</dt>
                <dd className="pay-amount">{yen(data.owedYen)}</dd>
              </div>
            )}
          </dl>
          {has('reports') && (
            <p className="books-todo-more">
              <a href="#/books/reports" onClick={go('reports')}>
                口座ごとの残高と予算の実績を見る<span aria-hidden="true"> ›</span>
              </a>
            </p>
          )}
        </section>
      )}

      <section className="books-todo-block" aria-labelledby="todo-map">
        <h3 id="todo-map">会計の画面</h3>
        <div className="books-todo-map">
          {groups(sections)
            .filter((g) => g.group !== 'home')
            .map(({ group, sections: items }) => (
              <section key={group} aria-labelledby={`todo-map-${group}`}>
                <h4 id={`todo-map-${group}`}>{GROUP_HEADS[group as Exclude<BooksGroup, 'home'>]}</h4>
                <dl>
                  {items.map((s) => (
                    <div key={s.key} className="books-todo-card" data-testid={`books-todo-map-${s.key}`}>
                      <dt>
                        <a href={`#/books/${s.key}`} onClick={go(s.key)}>
                          {s.label}
                        </a>
                      </dt>
                      {s.description && <dd>{s.description}</dd>}
                    </div>
                  ))}
                </dl>
              </section>
            ))}
        </div>
      </section>
    </div>
  );
}
