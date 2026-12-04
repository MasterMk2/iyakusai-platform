import { useId, useMemo, useState } from 'react';
import { yen, type AccountView } from '../../../../shared/books';
import { ITEM_KIND_LABELS, TX_KIND_LABELS } from '../../../../shared/books-ledger';
import {
  YAYOI_IMPORT_ACTION_LABELS,
  YAYOI_IMPORT_CHOICE_LABELS,
  type YayoiImportChoice,
  type YayoiImportDecision,
  type YayoiImportItemView,
  type YayoiImportMatchTx,
  type YayoiImportRowView,
  type YayoiLedgerImportPreview,
} from '../../../../shared/books-yayoi';
import { categoryGroupsFor, decisionWords, directionOf, itemOrder, matchChoices, pairChoices, pairedItems, sameDecision, sumOfItems, sumOfTxs, type ImportDraft } from './yayoiImportDraft';

// One journal of a 弥生 file on the import's preview (版 '2', P1y-4): its line, day, amount, 弥生's two sides (借方／貸方,
// the only place they show), 摘要, what it becomes here or why it does not fit, and the person's choice. A journal that
// does not fit shows its choices as buttons; one to be imported (or left for later, or matched) shows them behind
// 「扱いを変える」. あとで needs nothing more and is chosen at once; 組む・科目を決める・基盤で記録済み open a panel under
// the row, and each is chosen only when it can fit (a total equal to the journal's, a 科目). The parent reads the
// preview again with every choice.

const CHOICE_HINTS: Record<YayoiImportChoice, string> = {
  pair: 'この決済で返した・受け取った発生を選ぶ',
  categorize: '発生と組まず、科目を選んで収入・支出にする',
  later: '今回は入れない（次に読むとまた出ます）',
  matched: '基盤にもう同じお金の動きの取引がある',
};

export interface RowProps {
  row: YayoiImportRowView;
  preview: YayoiLedgerImportPreview;
  draft: ImportDraft;
  accounts: readonly AccountView[];
  /** The error the server gave for this row's choice (422 decisions.<ref>). */
  error: string | null;
  busy: boolean;
  onChoose: (d: YayoiImportDecision) => void;
  onRemove: (ref: string) => void;
}

export function ImportRow({ row, preview, draft, accounts, error, busy, onChoose, onRemove }: RowProps) {
  const [mode, setMode] = useState<YayoiImportChoice | null>(null);
  const [changing, setChanging] = useState(false);
  const ref = row.ref;
  const pending = ref ? (draft.decisions[ref] ?? null) : null;
  const sent = row.chosen;
  const unsent = !sameDecision(pending, sent);
  const nameOf = (id: string) => accounts.find((a) => a.id === id)?.title ?? '（選んだ科目）';
  const paired = row.shape === 'settlement' ? pairedItems(row, preview) : null;
  const showChoices = row.choices.length > 0 && (row.action === 'mismatch' || changing);

  const pick = (c: YayoiImportChoice) => {
    if (!ref) return;
    if (c === 'later') {
      setMode(null);
      setChanging(false);
      onChoose({ kind: 'later', ref });
      return;
    }
    setMode((m) => (m === c ? null : c));
  };
  const decided = (d: YayoiImportDecision) => {
    setMode(null);
    setChanging(false);
    onChoose(d);
  };

  return (
    <li className="yl-row" data-testid="yayoi-import-row" data-line={row.line} data-ref={ref ?? ''} data-action={row.action}>
      <span className="yl-row-head">
        <strong>{row.line} 行目</strong>
        {row.date && <span>{row.date}</span>}
        {row.amountYen !== null && <strong className="num">{yen(row.amountYen)}</strong>}
        <span className={`pay-badge yl-act yl-act-${row.action}`}>{YAYOI_IMPORT_ACTION_LABELS[row.action]}</span>
      </span>
      {row.entry && (
        <span className="yl-row-entry">
          <span className="hint">弥生の仕訳（借方／貸方）</span> {row.entry}
        </span>
      )}
      {row.memo && <span className="yl-memo">{row.memo}</span>}
      {(row.action === 'mismatch' || row.action === 'unreadable' || row.action === 'changed' || row.action === 'duplicate' || row.action === 'ours') && row.reason && (
        <span className={row.action === 'mismatch' ? 'yl-row-why' : row.action === 'unreadable' ? 'yl-row-why yl-warn' : 'hint'} data-testid="yayoi-import-reason">
          {row.reason}
        </span>
      )}
      {row.becomes && (
        <span className="yl-row-becomes" data-testid="yayoi-import-becomes">
          {row.action === 'changed' ? `基盤では：${row.becomes}` : `帳簿では：${row.becomes}`}
        </span>
      )}
      {paired && paired.items.length > 0 && row.action === 'new' && (
        <span className="yl-row-paired" data-testid="yayoi-import-paired">
          <span className="hint">{paired.by === 'sum' ? '組む発生（金額の合計から選んだ案。違えば「扱いを変える」から組み直す）' : '組む発生（選んだ組）'}</span>
          <ul className="yl-items">
            {paired.items.map((it) => (
              <li key={it.ref}>
                <ItemText item={it} preview={preview} />
              </li>
            ))}
          </ul>
        </span>
      )}
      {sent && !unsent && (
        <span className="yl-row-chosen" data-testid="yayoi-import-chosen">
          選んだ扱い：{decisionWords(sent, row, preview, nameOf)}
        </span>
      )}
      {unsent && (
        <span className="yl-row-chosen" data-testid="yayoi-import-unsent">
          {pending ? `選んだ扱い（下見にまだ入っていません）：${decisionWords(pending, row, preview, nameOf)}` : '選んだ扱いを外しました（下見にまだ入っていません）'}
        </span>
      )}
      {error && (
        <span className="status error" role="alert" data-testid="yayoi-import-row-error">
          {error}
        </span>
      )}
      {row.choices.length > 0 && ref && (
        <span className="actions yl-row-acts">
          {showChoices ? (
            row.choices.map((c) => (
              <button
                key={c}
                type="button"
                className="secondary"
                aria-pressed={mode === c || (c === 'later' && pending?.kind === 'later')}
                disabled={busy}
                title={CHOICE_HINTS[c]}
                onClick={() => pick(c)}
                data-testid={`yayoi-import-choice-${c}`}
              >
                {YAYOI_IMPORT_CHOICE_LABELS[c]}
              </button>
            ))
          ) : (
            <button type="button" className="link-button pay-link" disabled={busy} onClick={() => setChanging(true)} data-testid="yayoi-import-change">
              扱いを変える
            </button>
          )}
          {pending && (
            <button type="button" className="link-button pay-link" disabled={busy} onClick={() => onRemove(ref)} data-testid="yayoi-import-unchoose">
              選んだ扱いを外す
            </button>
          )}
          {changing && row.action !== 'mismatch' && (
            <button
              type="button"
              className="link-button pay-link"
              onClick={() => {
                setChanging(false);
                setMode(null);
              }}
            >
              閉じる
            </button>
          )}
        </span>
      )}
      {mode && <p className="hint yl-row-hint">{CHOICE_HINTS[mode]}</p>}
      {mode === 'pair' && ref && <PairPanel row={row} preview={preview} draft={draft} initial={pending?.kind === 'pair' ? pending.itemRefs : (paired?.items.map((it) => it.ref) ?? [])} onDecide={decided} onClose={() => setMode(null)} />}
      {mode === 'categorize' && ref && <CategorizePanel row={row} preview={preview} accounts={accounts} initial={pending?.kind === 'categorize' ? pending : null} onDecide={decided} onClose={() => setMode(null)} />}
      {mode === 'matched' && ref && <MatchPanel row={row} preview={preview} draft={draft} initial={pending?.kind === 'matched' ? pending.txIds : []} onDecide={decided} onClose={() => setMode(null)} />}
    </li>
  );
}

/** An item a settlement may pay: 発生日・金額・科目・相手先, and where it is (this file, or the book). */
export function ItemText({ item, preview }: { item: YayoiImportItemView; preview: YayoiLedgerImportPreview }) {
  const line = item.itemId === null ? preview.rows.find((r) => r.ref === item.ref)?.line : undefined;
  const where = item.itemId === null ? `このファイルの${line ? ` ${line} 行目の` : ''}発生` : `帳簿の${ITEM_KIND_LABELS[item.kind]}（${item.label}）`;
  return (
    <span className="yl-item">
      <span className="yl-item-main">
        <span>{item.accrualDate}</span>
        <strong className="num">{yen(item.amountYen)}</strong>
        <span>{item.category}</span>
        {item.counterparty && <span>{item.counterparty}</span>}
      </span>
      <span className="hint">
        {item.memo && `${item.memo}・`}
        {where}・{item.listAccount}
      </span>
    </span>
  );
}

function TxText({ tx }: { tx: YayoiImportMatchTx }) {
  return (
    <span className="yl-item">
      <span className="yl-item-main">
        <strong>{tx.number}</strong>
        <span>
          {tx.date}
          {tx.accrualDate !== tx.date ? `（発生日 ${tx.accrualDate}）` : ''}
        </span>
        <strong className="num">{yen(tx.amountYen)}</strong>
      </span>
      <span className="hint">{[TX_KIND_LABELS[tx.kind], tx.account, tx.counterparty, tx.memo, tx.sourceLabel].filter(Boolean).join('・')}</span>
    </span>
  );
}

/** The total chosen against the journal's amount: the choice is made only when they are equal. */
function SumLine({ total, target, what }: { total: number; target: number; what: string }) {
  const diff = target - total;
  return (
    <p className={`yl-sum ${diff === 0 ? 'ok' : ''}`} aria-live="polite" data-testid="yayoi-import-sum">
      <span>
        選んだ合計 <strong>{yen(total)}</strong>
      </span>
      <span>
        {what} <strong>{yen(target)}</strong>
      </span>
      <span>
        差 <strong>{yen(Math.abs(diff))}</strong>
        {diff === 0 ? '（一致）' : ''}
      </span>
    </p>
  );
}

function PanelActions({ ok, label, why, onDecide, onClose }: { ok: boolean; label: string; why: string; onDecide: () => void; onClose: () => void }) {
  const id = useId();
  return (
    <>
      {why && (
        <p className={`hint ${ok ? 'yl-ok' : ''}`} id={id}>
          {why}
        </p>
      )}
      <span className="actions">
        <button type="button" disabled={!ok} aria-describedby={why ? id : undefined} onClick={onDecide} data-testid="yayoi-import-decide">
          {label}
        </button>
        <button type="button" className="secondary" onClick={onClose}>
          閉じる
        </button>
      </span>
    </>
  );
}

function PairPanel({ row, preview, draft, initial, onDecide, onClose }: { row: YayoiImportRowView; preview: YayoiLedgerImportPreview; draft: ImportDraft; initial: string[]; onDecide: (d: YayoiImportDecision) => void; onClose: () => void }) {
  const choices = useMemo(() => pairChoices(row, preview, draft), [row, preview, draft]);
  const [chosen, setChosen] = useState<string[]>(initial);
  // Only what is still offered counts.
  const picked = chosen.filter((r) => choices.some((c) => c.item.ref === r));
  const target = row.amountYen ?? 0;
  const total = sumOfItems(picked, preview);
  const fits = picked.length > 0 && total === target;
  const why = picked.length === 0 ? '組む発生を選んでください。' : fits ? '合計が決済の金額と一致しています。' : `合計が決済の金額より ${yen(Math.abs(target - total))} ${target > total ? '少ない' : '多い'}です。一致したときだけ決められます。`;
  if (choices.length === 0) {
    return (
      <div className="yl-panel" data-testid="yayoi-import-panel-pair">
        <p className="hint">組める発生がありません（同じ一覧の科目で、決済の日 {row.date} 以前の発生）。科目を決めるか、あとでにしてください。</p>
        <span className="actions">
          <button type="button" className="secondary" onClick={onClose}>
            閉じる
          </button>
        </span>
      </div>
    );
  }
  return (
    <div className="yl-panel" data-testid="yayoi-import-panel-pair">
      <fieldset className="yl-picks">
        <legend>
          組む発生（決済は {row.date}・{yen(target)}）
        </legend>
        <ul>
          {choices.map((c) => (
            <li key={c.item.ref}>
              <label className="yl-pick">
                <input type="checkbox" checked={picked.includes(c.item.ref)} onChange={(e) => setChosen((now) => (e.target.checked ? [...now, c.item.ref] : now.filter((r) => r !== c.item.ref)))} data-testid="yayoi-import-pick" data-ref={c.item.ref} />
                <span>
                  <ItemText item={c.item} preview={preview} />
                  {c.pairedWith && (
                    <span className="hint yl-taken">
                      今は {c.pairedWith.line} 行目の決済の{c.pairedWith.by === 'sum' ? '案' : '選んだ組'}に入っています（選ぶと、そちらは組み直しになります）
                    </span>
                  )}
                </span>
              </label>
            </li>
          ))}
        </ul>
      </fieldset>
      <SumLine total={total} target={target} what="決済" />
      <PanelActions ok={fits} label="この組にする" why={why} onDecide={() => fits && onDecide({ kind: 'pair', ref: row.ref!, itemRefs: itemOrder(picked, preview) })} onClose={onClose} />
    </div>
  );
}

function CategorizePanel({
  row,
  preview,
  accounts,
  initial,
  onDecide,
  onClose,
}: {
  row: YayoiImportRowView;
  preview: YayoiLedgerImportPreview;
  accounts: readonly AccountView[];
  initial: Extract<YayoiImportDecision, { kind: 'categorize' }> | null;
  onDecide: (d: YayoiImportDecision) => void;
  onClose: () => void;
}) {
  const id = useId();
  const [category, setCategory] = useState(initial?.categoryId ?? '');
  const [day, setDay] = useState(initial?.accrualDate ?? '');
  const direction = directionOf(row, preview, accounts);
  const groups = categoryGroupsFor(accounts, direction === 'receivable' ? 'income' : 'expense', category || null);
  const what = direction === 'receivable' ? '収入' : direction === 'payable' ? '支出' : '収入・支出';
  return (
    <div className="yl-panel" data-testid="yayoi-import-panel-categorize">
      <label htmlFor={`${id}-cat`}>{what}の科目</label>
      <select id={`${id}-cat`} value={category} onChange={(e) => setCategory(e.target.value)} disabled={accounts.length === 0} data-testid="yayoi-import-category">
        <option value="">{accounts.length === 0 ? '科目を読み込み中…' : '選んでください'}</option>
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
      <label htmlFor={`${id}-day`}>発生日（任意）</label>
      <input id={`${id}-day`} type="date" value={day} onChange={(e) => setDay(e.target.value)} aria-describedby={`${id}-day-hint`} data-testid="yayoi-import-accrual" />
      <p className="hint" id={`${id}-day-hint`}>
        空のときは弥生の日付（{row.date}）です。
      </p>
      <PanelActions
        ok={category !== ''}
        label="この扱いにする"
        why={category ? '' : '科目を選んでください。'}
        onDecide={() => category && onDecide({ kind: 'categorize', ref: row.ref!, categoryId: category, ...(day ? { accrualDate: day } : {}) })}
        onClose={onClose}
      />
    </div>
  );
}

function MatchPanel({ row, preview, draft, initial, onDecide, onClose }: { row: YayoiImportRowView; preview: YayoiLedgerImportPreview; draft: ImportDraft; initial: string[]; onDecide: (d: YayoiImportDecision) => void; onClose: () => void }) {
  const choices = useMemo(() => matchChoices(row, preview, draft), [row, preview, draft]);
  const [chosen, setChosen] = useState<string[]>(initial);
  const picked = chosen.filter((id) => choices.some((c) => c.tx.txId === id && c.takenBy === null));
  const target = row.amountYen ?? 0;
  const total = sumOfTxs(picked, row);
  const fits = picked.length > 0 && total === target;
  const why = picked.length === 0 ? '同じお金の動きの、基盤の取引を選んでください。' : fits ? '合計が弥生の仕訳の金額と一致しています。' : `合計が弥生の仕訳の金額より ${yen(Math.abs(target - total))} ${target > total ? '少ない' : '多い'}です。一致したときだけ決められます。`;
  if (choices.length === 0) {
    return (
      <div className="yl-panel" data-testid="yayoi-import-panel-matched">
        <p className="hint">結べそうな基盤の取引が見つかりません。同じ金額で、日付か発生日が同じ日の取引（決済の形の仕訳は、その日に項目を返した・受け取った取引も）だけを出します。基盤の取引の日付や金額が違うときは、帳簿で直してから下見をし直してください。</p>
        <span className="actions">
          <button type="button" className="secondary" onClick={onClose}>
            閉じる
          </button>
        </span>
      </div>
    );
  }
  return (
    <div className="yl-panel" data-testid="yayoi-import-panel-matched">
      <fieldset className="yl-picks">
        <legend>
          同じお金の動きの基盤の取引（弥生は {row.date}・{yen(target)}）
        </legend>
        <ul>
          {choices.map((c) => (
            <li key={c.tx.txId}>
              <label className="yl-pick">
                <input
                  type="checkbox"
                  checked={picked.includes(c.tx.txId)}
                  disabled={c.takenBy !== null}
                  onChange={(e) => setChosen((now) => (e.target.checked ? [...now, c.tx.txId] : now.filter((x) => x !== c.tx.txId)))}
                  data-testid="yayoi-import-pick"
                  data-tx={c.tx.number}
                />
                <span>
                  <TxText tx={c.tx} />
                  {c.takenBy !== null && <span className="hint yl-taken">{c.takenBy} 行目で選んでいます</span>}
                </span>
              </label>
            </li>
          ))}
        </ul>
      </fieldset>
      <SumLine total={total} target={target} what="弥生の仕訳" />
      <PanelActions ok={fits} label="基盤で記録済みにする" why={why} onDecide={() => fits && onDecide({ kind: 'matched', ref: row.ref!, txIds: picked })} onClose={onClose} />
    </div>
  );
}
