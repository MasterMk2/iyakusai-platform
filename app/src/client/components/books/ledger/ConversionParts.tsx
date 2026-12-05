import { useId, useMemo, useState } from 'react';
import { yen, type AccountView } from '../../../../shared/books';
import type { ConversionDecision, ConversionPlan, OldJournal, PlanItem } from '../../../../shared/books-conversion';
import { categoryGroups, choicesFor, openingAccountOf, pairFits, pairOrder, sumOf, type DecisionMap, type SettlementInfo } from './conversionDraft';

// The pieces of the switch's preview (切り替えの下見, P1-PV): an old journal as it is in the books, a list item, and the
// two choosers (a settlement: the items it pays or a 科目; an opening balance: its 科目). The old journals are
// double-entry, so their lines say 借方・貸方; nothing else on the screen does.

export interface Names {
  /** The account's name as the books show it (名前と補助), or a note when it is not in the list. */
  of(id: string | null | undefined): string;
  accounts: readonly AccountView[];
}

export function namesOf(accounts: readonly AccountView[]): Names {
  const byId = new Map(accounts.map((a) => [a.id, a]));
  return {
    of: (id) => (id ? (byId.get(id)?.title ?? `一覧に無い科目（${id}）`) : '科目を選んでいません'),
    accounts,
  };
}

/** An old journal: its number, day, 相手先 and 摘要, and its lines (科目 and the amount on its side). */
export function JournalView({ journal, names }: { journal: OldJournal; names: Names }) {
  return (
    <div className="conv-journal">
      <p className="conv-journal-head">
        <span className="conv-ref">{journal.ref}</span>
        <span>{journal.date}</span>
        {journal.counterparty && <span>{journal.counterparty}</span>}
        {journal.department && <span className="hint">{journal.department}</span>}
      </p>
      {journal.memo && <p className="conv-memo">{journal.memo}</p>}
      <table className="books-lines conv-lines">
        <caption className="sr-only">{journal.ref} の行</caption>
        <thead>
          <tr>
            <th scope="col">行の科目</th>
            <th scope="col" className="num">
              借方
            </th>
            <th scope="col" className="num">
              貸方
            </th>
          </tr>
        </thead>
        <tbody>
          {journal.lines.map((l, i) => (
            <tr key={i}>
              <td>
                {names.of(l.accountId)}
                {l.partner && l.partner !== journal.counterparty && <span className="hint"> {l.partner}</span>}
              </td>
              <td className="num">{l.side === 'debit' ? yen(l.amountYen) : ''}</td>
              <td className="num">{l.side === 'credit' ? yen(l.amountYen) : ''}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export const ITEM_KIND_LABELS: Record<PlanItem['kind'], string> = { payable: '未払', receivable: '未収' };

/** A list item (未払・未収) the conversion opens: 発生日・金額・科目・相手先・摘要 and the journal it came from. */
export function ItemText({ item, names }: { item: PlanItem; names: Names }) {
  return (
    <span className="conv-item">
      <span className="conv-item-main">
        <span>{item.accrualDate}</span>
        <strong className="conv-amount">{yen(item.amountYen)}</strong>
        <span>{item.categoryId ? names.of(item.categoryId) : '科目を選んでいません'}</span>
        {item.counterparty && <span>{item.counterparty}</span>}
      </span>
      <span className="hint">
        {item.memo && `${item.memo}・`}
        {item.journalRef ? `発生の仕訳 ${item.journalRef}` : `期首の${ITEM_KIND_LABELS[item.kind]}（${names.of(item.listAccountId)}）`}
      </span>
    </span>
  );
}

/** A journal's number, or an opening item's account (opening:<id>) in words. */
export function refLabel(ref: string, names: Names): string {
  const account = openingAccountOf(ref);
  return account ? `期首の${names.of(account)}` : ref;
}

/**
 * A decision in words (what the person chose). The 発生日 left empty is the settlement's day for a plain 収入・支出
 * (`settlementDay`) and the day before the year for an opening item (`openingDay`).
 */
export function decisionText(d: ConversionDecision, plan: ConversionPlan, names: Names, days: { openingDay: string | null; settlementDay: (ref: string) => string | null }): string {
  if (d.kind === 'pair') return `${d.itemRefs.map((r) => refLabel(r, names)).join('・')} と組む（合計 ${yen(sumOf(d.itemRefs, plan))}）`;
  if (d.kind === 'categorize') return `組まずに「${names.of(d.categoryId)}」の取引にする（発生日 ${d.accrualDate ?? days.settlementDay(d.settlementRef) ?? '決済の日'}）`;
  if (d.kind === 'openingSplit') return `科目ごとに ${d.parts.length} 件の項目に分ける（${d.parts.map((p) => `${names.of(p.categoryId)} ${yen(p.amountYen)}`).join('・')}）`;
  return `「${names.of(d.categoryId)}」の項目にする（発生日 ${d.accrualDate ?? days.openingDay ?? '期首の前の日'}）`;
}

function CategorySelect({ value, onChange, names, prefer, testId }: { value: string; onChange: (id: string) => void; names: Names; prefer: 'income' | 'expense'; testId: string }) {
  const groups = categoryGroups(names.accounts, prefer, value || null);
  return (
    <select value={value} onChange={(e) => onChange(e.target.value)} data-testid={testId}>
      <option value="">選んでください</option>
      {groups.map((g) => (
        <optgroup key={g.label} label={g.label}>
          {g.accounts.map((a) => (
            <option key={a.id} value={a.id}>
              {a.title}
              {a.active ? '' : '（使用停止）'}
            </option>
          ))}
        </optgroup>
      ))}
    </select>
  );
}

/**
 * A settlement's choice: the items it pays (their total has to be its amount), or a 科目 for a plain 収入・支出 (its
 * 発生日 is optional). `extra` are the server's candidates; the others are what the plan would accept.
 */
export function SettlementChooser({
  settlement,
  plan,
  draft,
  extra,
  initial,
  names,
  onDecide,
  onCancel,
}: {
  settlement: SettlementInfo;
  plan: ConversionPlan;
  draft: DecisionMap;
  extra?: readonly string[];
  initial?: ConversionDecision | null;
  names: Names;
  onDecide: (d: ConversionDecision) => void;
  onCancel: () => void;
}) {
  const id = useId();
  const choices = useMemo(() => choicesFor(settlement, plan, draft, extra ?? []), [settlement, plan, draft, extra]);
  const [mode, setMode] = useState<'pair' | 'categorize'>(initial?.kind === 'categorize' || (initial?.kind !== 'pair' && choices.length === 0) ? 'categorize' : 'pair');
  const [chosen, setPicked] = useState<string[]>(initial?.kind === 'pair' ? initial.itemRefs : []);
  const [category, setCategory] = useState(initial?.kind === 'categorize' ? initial.categoryId : '');
  const [day, setDay] = useState(initial?.kind === 'categorize' ? (initial.accrualDate ?? '') : '');
  // Only what is still offered counts (another card may have taken an item since it was ticked here).
  const picked = chosen.filter((r) => choices.some((c) => c.item.ref === r));
  const out = settlement.itemKind === 'payable';
  const total = sumOf(picked, plan);
  const diff = settlement.amountYen - total;
  const fits = pairFits(picked, settlement, plan);
  const why =
    mode === 'pair'
      ? picked.length === 0
        ? '組む発生を選んでください。'
        : fits
          ? `合計が決済の金額（${yen(settlement.amountYen)}）と一致しています。`
          : `合計が決済の金額より ${yen(Math.abs(diff))} ${diff > 0 ? '少ない' : '多い'}です。一致したときだけ決められます。`
      : category
        ? ''
        : '科目を選んでください。';
  const ok = mode === 'pair' ? fits : category !== '';

  const toggle = (ref: string, on: boolean) => setPicked((now) => (on ? [...now, ref] : now.filter((r) => r !== ref)));
  const decide = () => {
    if (!ok) return;
    if (mode === 'pair') onDecide({ kind: 'pair', settlementRef: settlement.ref, itemRefs: pairOrder(picked, plan) });
    else onDecide({ kind: 'categorize', settlementRef: settlement.ref, categoryId: category, ...(day ? { accrualDate: day } : {}) });
  };

  return (
    <div className="conv-chooser" data-testid={`conv-chooser-${settlement.ref}`}>
      <fieldset className="books-forms conv-modes">
        <legend>{settlement.ref} の扱い</legend>
        <label className="books-form-choice">
          <input type="radio" name={`${id}-mode`} checked={mode === 'pair'} onChange={() => setMode('pair')} data-testid="conv-mode-pair" />
          <span>
            <strong>発生と組む</strong>
            <span className="hint">この決済で{out ? '返した立替・払った未払' : '受け取った未収'}の発生を選ぶ</span>
          </span>
        </label>
        <label className="books-form-choice">
          <input type="radio" name={`${id}-mode`} checked={mode === 'categorize'} onChange={() => setMode('categorize')} data-testid="conv-mode-categorize" />
          <span>
            <strong>{out ? '支出' : '収入'}の取引にする</strong>
            <span className="hint">発生と組まず、科目を選んで普通の取引にする</span>
          </span>
        </label>
      </fieldset>

      {mode === 'pair' &&
        (choices.length === 0 ? (
          <p className="hint">組める発生がありません（同じ科目で、決済の日 {settlement.date} 以前の発生）。{out ? '支出' : '収入'}の取引にしてください。</p>
        ) : (
          <fieldset className="conv-picks">
            <legend>
              組む発生（決済は {settlement.date}・{yen(settlement.amountYen)}）
            </legend>
            <ul>
              {choices.map((c) => (
                <li key={c.item.ref}>
                  <label className="conv-pick">
                    <input type="checkbox" checked={picked.includes(c.item.ref)} onChange={(e) => toggle(c.item.ref, e.target.checked)} data-testid={`conv-pick-${c.item.ref}`} />
                    <span>
                      <ItemText item={c.item} names={names} />
                      {c.pairedWith && (
                        <span className="hint conv-taken">
                          今は {c.pairedWith.settlementRef} の{c.pairedWith.pairedBy === 'sum' ? '案' : '決めた組'}に入っています（選ぶと、そちらは組み直しになります）
                        </span>
                      )}
                    </span>
                  </label>
                </li>
              ))}
            </ul>
          </fieldset>
        ))}

      {mode === 'pair' && choices.length > 0 && (
        <p className={`conv-sum ${fits ? 'ok' : ''}`} aria-live="polite" data-testid="conv-sum">
          <span>
            選んだ合計 <strong>{yen(total)}</strong>
          </span>
          <span>
            決済 <strong>{yen(settlement.amountYen)}</strong>
          </span>
          <span>
            差 <strong>{yen(Math.abs(diff))}</strong>
            {fits ? '（一致）' : ''}
          </span>
        </p>
      )}

      {mode === 'categorize' && (
        <div className="conv-fields">
          <label>
            科目
            <CategorySelect value={category} onChange={setCategory} names={names} prefer={out ? 'expense' : 'income'} testId="conv-category" />
          </label>
          <label>
            発生日（任意）
            <input type="date" value={day} onChange={(e) => setDay(e.target.value)} data-testid="conv-day" />
            <span className="hint">空のときは決済の日（{settlement.date}）</span>
          </label>
        </div>
      )}

      {why && (
        <p className={`hint ${ok ? 'conv-ok' : ''}`} id={`${id}-why`}>
          {why}
        </p>
      )}
      <div className="actions conv-actions">
        <button type="button" disabled={!ok} aria-describedby={why ? `${id}-why` : undefined} onClick={decide} data-testid="conv-decide">
          {mode === 'pair' ? 'この組にする' : 'この扱いにする'}
        </button>
        <button type="button" className="secondary" onClick={onCancel}>
          閉じる
        </button>
      </div>
    </div>
  );
}

/** An opening balance of a list account (立替金・未払金…) that becomes an item: its 科目 and, if wanted, its 発生日. */
export function OpeningChooser({
  accountId,
  item,
  initial,
  defaultDay,
  names,
  onDecide,
  onCancel,
}: {
  accountId: string;
  item: PlanItem | null;
  initial?: ConversionDecision | null;
  defaultDay: string | null;
  names: Names;
  onDecide: (d: ConversionDecision) => void;
  onCancel: () => void;
}) {
  const id = useId();
  const [category, setCategory] = useState(initial?.kind === 'openingItem' ? initial.categoryId : '');
  const [day, setDay] = useState(initial?.kind === 'openingItem' ? (initial.accrualDate ?? '') : '');
  const decide = () => {
    if (!category) return;
    onDecide({ kind: 'openingItem', accountId, categoryId: category, ...(day ? { accrualDate: day } : {}) });
  };
  return (
    <div className="conv-chooser" data-testid={`conv-chooser-opening:${accountId}`}>
      <div className="conv-fields">
        <label>
          科目
          <CategorySelect value={category} onChange={setCategory} names={names} prefer={item?.kind === 'receivable' ? 'income' : 'expense'} testId="conv-category" />
        </label>
        <label>
          発生日（任意）
          <input type="date" value={day} onChange={(e) => setDay(e.target.value)} data-testid="conv-day" />
          <span className="hint">空のときは{defaultDay ? `期首の前の日（${defaultDay}）` : '期首の前の日'}</span>
        </label>
      </div>
      {!category && (
        <p className="hint" id={`${id}-why`}>
          科目を選んでください。
        </p>
      )}
      <div className="actions conv-actions">
        <button type="button" disabled={!category} aria-describedby={category ? undefined : `${id}-why`} onClick={decide} data-testid="conv-decide">
          この扱いにする
        </button>
        <button type="button" className="secondary" onClick={onCancel}>
          閉じる
        </button>
      </div>
    </div>
  );
}
