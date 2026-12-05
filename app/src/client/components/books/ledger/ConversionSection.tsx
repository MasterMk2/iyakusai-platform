import { useCallback, useState, type ReactNode } from 'react';
import { yen, type AccountView } from '../../../../shared/books';
import type { ConversionDecision, ConversionPreview, Mismatch, MismatchReason, PlanItem, PlanPair, PlanTxKind, StoredDecisions } from '../../../../shared/books-conversion';
import { api, fmtDate } from '../../../api';
import { useLoader } from '../../../useLoader';
import { LoadStatus } from '../../LoadStatus';
import { changeYen, failureOf } from '../common';
import {
  changedKeys,
  dayBefore,
  mapOf,
  openingAccountOf,
  openingKey,
  restored,
  roleOf,
  sameDecision,
  settlementKey,
  settlementOf,
  withDecision,
  without,
  type DecisionMap,
  type SettlementInfo,
} from './conversionDraft';
import { decisionText, ITEM_KIND_LABELS, ItemText, JournalView, namesOf, OpeningChooser, SettlementChooser } from './ConversionParts';
import './conversion.css';

// 切り替えの下見 (P1-PV, 2026-12-04): before the books switch to the single-entry book, 会計の確定 (会計課 or the chair)
// reads what the conversion would write, decides what to do with the journals that do not fit (要件 §3-8・§6 の 6),
// confirms or re-chooses the proposed pairings, and sees that nothing stops the switch. Only while the books are at
// version '1' and the part is on (ledger-switch). The switch itself is not here: it runs on the server with the chair's
// approval (app/docs/books-p1.md §6), on the plan whose mark (planHash) this screen shows.
// - GET /api/books/conversion is the preview; PUT /api/books/conversion/decisions replaces the decisions as a whole
//   (expectedVersion; 409 when someone saved in between). What a person chooses is a draft until saved
//   (conversionDraft.ts), and every save sends all the decisions.

const REASONS: Record<MismatchReason, { title: string; how: string }> = {
  unpaired_settlement: { title: '組めない決済', how: '組む発生を選ぶか、組まずに収入・支出の科目を選んでください。' },
  opening_category: { title: '期首の項目の科目', how: '期首の残高を未収・未払の項目にするための、収入・支出の科目を選んでください。' },
  decision_invalid: { title: '決めた扱いが合わない', how: '扱いを選び直すか、決定を外してください。' },
  unknown_account: { title: '一覧に無い科目', how: 'この画面では直せません。科目と設定で科目を確かめるか、帳簿でこの仕訳を直してください。' },
  bad_line: { title: '行の形が正しくない', how: 'この画面では直せません。帳簿でこの仕訳を直してください。' },
  unbalanced: { title: '借方と貸方の合計が合わない', how: 'この画面では直せません。帳簿でこの仕訳を直してください。' },
  mixed_reclass: { title: '収入と支出が混ざった振替', how: 'この画面では直せません。帳簿で、収入どうし・支出どうしの振替に分けてください。' },
  same_account: { title: '同じ口座・同じ科目どうし', how: 'この画面では直せません。帳簿でこの仕訳を直すか、取り消してください。' },
  split_ambiguous: { title: '分け方が決まらない', how: 'この画面では直せません。帳簿で、口座の行（科目の行）ごとの仕訳に分けてください。' },
  list_shape: { title: '立替金などを含む形が決まらない', how: 'この画面では直せません。帳簿で、発生（費用と立替金など）と決済（立替金などと口座）の仕訳に分けてください。' },
  opening_shape: { title: '収入・支出の科目の期首残高', how: 'この画面では直せません。科目と設定の期首残高で直してください。' },
  before_opening: { title: '期首より前の日付', how: 'この画面では直せません。帳簿でこの仕訳の日付を確かめてください。' },
};

/** The reasons a person can settle here first, then the ones the books have to fix. */
const REASON_ORDER = Object.keys(REASONS) as MismatchReason[];
const CHOOSABLE = new Set<MismatchReason>(['unpaired_settlement', 'opening_category', 'decision_invalid']);

const TX_KINDS: [PlanTxKind, string][] = [
  ['income', '収入'],
  ['expense', '支出'],
  ['move', '移動'],
  ['reclass', '付け替え'],
];

type Tone = '' | 'partial' | 'short' | 'paid';

function Badge({ tone, children }: { tone: Tone; children: ReactNode }) {
  return <span className={`pay-badge ${tone}`}>{children}</span>;
}

/** The key of a mismatch's or a pairing's decision. */
const keyOfRef = (ref: string) => {
  const account = openingAccountOf(ref);
  return account ? openingKey(account) : settlementKey(ref);
};

export function ConversionSection() {
  const [refresh, setRefresh] = useState(0);
  const loadPreview = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      return api<ConversionPreview>('GET', '/api/books/conversion', undefined, signal);
    },
    [refresh],
  );
  const preview = useLoader(loadPreview);
  const loadSettings = useCallback((signal: AbortSignal) => api<{ accounts: AccountView[] }>('GET', '/api/books/settings', undefined, signal), []);
  const settings = useLoader(loadSettings);
  /** The person's choices, on top of the saved decisions of version `base`. */
  const [draftState, setDraftState] = useState<{ base: number; map: Record<string, ConversionDecision> } | null>(null);
  /** The chooser that is open (one at a time). */
  const [open, setOpen] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<{ message: string; conflict: boolean } | null>(null);
  const [discarding, setDiscarding] = useState(false);

  const p = preview.data;
  const accounts = settings.data?.accounts;
  const head = (
    <div className="pay-head">
      <div className="pane-title">
        <h2>単式への切り替えの下見</h2>
        <span className="pane-sub">単式の帳簿へ切り替える前に、合わない仕訳の扱いを決める</span>
      </div>
    </div>
  );
  if (!p || !accounts) {
    return (
      <div className="pay-view conv-view" data-testid="books-conversion">
        {head}
        <LoadStatus loader={preview} what="切り替えの下見" />
        <LoadStatus loader={settings} what="科目" />
      </div>
    );
  }

  const names = namesOf(accounts);
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const role = (id: string) => roleOf(byId.get(id));
  const saved = p.decisions.decisions;
  const savedMap = mapOf(saved);
  const draft: DecisionMap = draftState && draftState.base === p.decisions.version ? draftState.map : savedMap;
  const changes = changedKeys(saved, draft);
  const dirty = changes.length > 0;
  const stale = preview.loading;
  const items = new Map(p.plan.items.map((it) => [it.ref, it]));
  const openingDay = p.plan.openings[0] ? dayBefore(p.plan.openings[0].onDate) : null;
  const days = { openingDay, settlementDay: (ref: string) => p.journals[ref]?.date ?? null };

  const setDraft = (map: Record<string, ConversionDecision>) => {
    setDraftState({ base: p.decisions.version, map });
    setNotice(null);
    setDiscarding(false);
  };
  const decide = (d: ConversionDecision) => {
    setDraft(withDecision(draft, d));
    setOpen(null);
  };
  const drop = (key: string) => setDraft(without(draft, key));
  const putBack = (key: string) => setDraft(restored(draft, saved, key));

  const save = async () => {
    if (busy || !dirty) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api<StoredDecisions>('PUT', '/api/books/conversion/decisions', { expectedVersion: p.decisions.version, decisions: Object.keys(draft).sort().map((k) => draft[k]!) });
      setDraftState({ base: res.version, map: mapOf(res.decisions) });
      setOpen(null);
      setNotice(`決めた内容を保存しました（全 ${res.decisions.length} 件）。下見は保存した内容で作り直します。`);
      setRefresh((n) => n + 1);
    } catch (err) {
      const f = failureOf(err);
      setError({ message: f.message, conflict: f.conflict });
    } finally {
      setBusy(false);
    }
  };
  /** Reads the preview again and drops what was not saved (after a 409: someone else saved first). */
  const readAgain = () => {
    setDraftState(null);
    setError(null);
    setNotice(null);
    setOpen(null);
    setDiscarding(false);
    setRefresh((n) => n + 1);
  };

  // ---- the settlement of a journal (for a chooser): its journal's two lines, or the items paired with it
  const settlementFor = (ref: string, pair?: PlanPair): SettlementInfo | null => {
    const found = settlementOf(p.journals[ref], role);
    if (found || !pair) return found;
    const first = items.get(pair.itemRefs[0] ?? '');
    const journal = p.journals[ref];
    if (!first || !journal) return null;
    return { ref, date: journal.date, amountYen: pair.itemRefs.reduce((n, r) => n + (items.get(r)?.amountYen ?? 0), 0), moneyAccountId: '', listAccountId: first.listAccountId, itemKind: first.kind };
  };

  const settlementChooser = (openKey: string, s: SettlementInfo, initial: ConversionDecision | null, extra?: readonly string[]) => (
    <SettlementChooser key={openKey} settlement={s} plan={p.plan} draft={draft} extra={extra} initial={initial} names={names} onDecide={decide} onCancel={() => setOpen(null)} />
  );

  /** What the draft says about a key, in words, when it differs from what is saved. */
  const pending = (key: string) => {
    const d = draft[key];
    const sd = savedMap[key];
    if (sameDecision(d, sd)) return null;
    return (
      <p className="conv-decided" data-testid="conv-pending">
        {d ? <>決めた扱い（保存していません）：{decisionText(d, p.plan, names, days)}</> : <>保存した扱いを外します（保存していません）：{decisionText(sd!, p.plan, names, days)}</>}
      </p>
    );
  };

  // ---- 合わない仕訳
  const groups = REASON_ORDER.map((reason) => ({ reason, rows: p.plan.mismatches.filter((m) => m.reason === reason) })).filter((g) => g.rows.length > 0);

  const mismatchCard = (m: Mismatch, i: number) => {
    const cardKey = `${m.ref}:${m.reason}:${i}`;
    const account = openingAccountOf(m.ref);
    const key = keyOfRef(m.ref);
    const d = draft[key];
    const sd = savedMap[key];
    const changed = !sameDecision(d, sd);
    const journal = p.journals[m.ref];
    const item = items.get(m.ref) ?? null;
    const settlement = account ? null : settlementFor(m.ref);
    const choosable = CHOOSABLE.has(m.reason) && (account !== null || settlement !== null);
    const [label, tone]: [string, Tone] = changed
      ? [d ? '決めた（未保存）' : '外す（未保存）', 'partial']
      : m.reason === 'decision_invalid'
        ? ['保存した扱いが合いません', 'short']
        : CHOOSABLE.has(m.reason)
          ? ['未決定', 'partial']
          : ['帳簿で直す', 'partial'];
    return (
      <li key={cardKey} className="conv-card" data-testid={`conv-mismatch-${m.ref}`}>
        <p className="conv-card-head">
          <span className="conv-ref">{account ? `期首残高：${names.of(account)}` : m.ref}</span>
          {settlement && (m.reason === 'unpaired_settlement' || m.reason === 'decision_invalid') && <span className="conv-amount">決済 {yen(settlement.amountYen)}</span>}
          {account && item && (
            <span className="conv-amount">
              期首の{ITEM_KIND_LABELS[item.kind]} {yen(item.amountYen)}
            </span>
          )}
          <Badge tone={tone}>{label}</Badge>
        </p>
        <p className="conv-note">{m.note}</p>
        {!choosable && <p className="hint">{REASONS[m.reason].how}</p>}
        {journal && <JournalView journal={journal} names={names} />}
        {sd && !changed && <p className="conv-decided">保存した扱い：{decisionText(sd, p.plan, names, days)}</p>}
        {pending(key)}
        {open === cardKey && choosable ? (
          account ? (
            <OpeningChooser key={cardKey} accountId={account} item={item} initial={d ?? null} defaultDay={openingDay} names={names} onDecide={decide} onCancel={() => setOpen(null)} />
          ) : (
            settlementChooser(cardKey, settlement!, d ?? null, m.candidates)
          )
        ) : (
          <div className="actions conv-actions">
            {choosable && (
              <button type="button" className="secondary" onClick={() => setOpen(cardKey)} data-testid="conv-open">
                {d ? '扱いを選び直す' : '扱いを選ぶ'}
              </button>
            )}
            {changed && (
              <button type="button" className="secondary" onClick={() => putBack(key)}>
                {sd ? '保存した扱いに戻す' : '決めた扱いをやめる'}
              </button>
            )}
            {!changed && sd && m.reason === 'decision_invalid' && (
              <button type="button" className="secondary" onClick={() => drop(key)} data-testid="conv-drop">
                決定を外す
              </button>
            )}
          </div>
        )}
      </li>
    );
  };

  // ---- 組の案
  const pairCard = (pair: PlanPair) => {
    const key = settlementKey(pair.settlementRef);
    const d = draft[key];
    const sd = savedMap[key];
    const changed = !sameDecision(d, sd);
    const journal = p.journals[pair.settlementRef];
    const paired = pair.itemRefs.map((r) => items.get(r)).filter((it): it is PlanItem => it !== undefined);
    const amount = paired.reduce((n, it) => n + it.amountYen, 0);
    const asProposed = d?.kind === 'pair' && sameDecision(d, { kind: 'pair', settlementRef: pair.settlementRef, itemRefs: pair.itemRefs });
    const [label, tone]: [string, Tone] =
      pair.pairedBy === 'sum'
        ? !d
          ? ['案（まだ確かめていません）', '']
          : asProposed
            ? ['これでよい（未保存）', 'partial']
            : d.kind === 'pair'
              ? ['選び直した（未保存）', 'partial']
              : ['組まない（未保存）', 'partial']
        : !changed
          ? ['決めた組', 'paid']
          : !d
            ? ['案に戻す（未保存）', 'partial']
            : ['選び直した（未保存）', 'partial'];
    const settlement = settlementFor(pair.settlementRef, pair);
    return (
      <li key={pair.settlementRef} className="conv-card conv-pair" data-testid={`conv-pair-${pair.settlementRef}`}>
        <details>
          <summary>
            <span className="conv-ref">{pair.settlementRef}</span>
            {journal && <span>{journal.date}</span>}
            <span className="conv-amount">{yen(amount)}</span>
            <span>発生 {paired.length} 件</span>
            <Badge tone={tone}>{label}</Badge>
          </summary>
          <div className="conv-pair-body">
            {journal && <JournalView journal={journal} names={names} />}
            <p className="conv-sub">{pair.pairedBy === 'sum' ? '組んだ発生（案）' : '組んだ発生（決めた組）'}</p>
            <ul className="conv-items">
              {paired.map((it) => (
                <li key={it.ref}>
                  <ItemText item={it} names={names} />
                </li>
              ))}
            </ul>
            {pending(key)}
            {open === key && settlement ? (
              settlementChooser(key, settlement, d ?? { kind: 'pair', settlementRef: pair.settlementRef, itemRefs: pair.itemRefs })
            ) : (
              <div className="actions conv-actions">
                {pair.pairedBy === 'sum' && !d && (
                  <button type="button" className="secondary" onClick={() => decide({ kind: 'pair', settlementRef: pair.settlementRef, itemRefs: pair.itemRefs })} data-testid="conv-pair-ok">
                    これでよい
                  </button>
                )}
                {changed && (
                  <button type="button" className="secondary" onClick={() => putBack(key)}>
                    {sd ? '保存した組に戻す' : '案のままにする'}
                  </button>
                )}
                {settlement && (
                  <button type="button" className="secondary" onClick={() => setOpen(key)} data-testid="conv-pair-rechoose">
                    選び直す
                  </button>
                )}
                {pair.pairedBy === 'decision' && !changed && (
                  <button type="button" className="secondary" onClick={() => drop(key)}>
                    決定を外す（案に戻す）
                  </button>
                )}
              </div>
            )}
          </div>
        </details>
      </li>
    );
  };

  // ---- 決めた内容 that no mismatch or pairing shows (a settlement made a plain 収入・支出, an opening item's 科目)
  const elsewhere = new Set([...p.plan.mismatches.map((m) => keyOfRef(m.ref)), ...p.plan.pairs.map((x) => settlementKey(x.settlementRef))]);
  const decidedKeys = [...new Set([...Object.keys(savedMap), ...Object.keys(draft)])].filter((k) => !elsewhere.has(k)).sort();

  const decidedCard = (key: string) => {
    const d = draft[key];
    const sd = savedMap[key];
    const changed = !sameDecision(d, sd);
    const account = key.startsWith('opening:') ? key.slice('opening:'.length) : null;
    const ref = account ? `opening:${account}` : key.slice('settlement:'.length);
    const journal = account ? undefined : p.journals[ref];
    const item = items.get(ref) ?? null;
    const settlement = account ? null : settlementFor(ref);
    const shown = d ?? sd!;
    const [label, tone]: [string, Tone] = !changed ? ['保存済み', 'paid'] : !d ? ['外す（未保存）', 'partial'] : !sd ? ['決めた（未保存）', 'partial'] : ['変えた（未保存）', 'partial'];
    return (
      <li key={key} className="conv-card" data-testid={`conv-decided-${ref}`}>
        <p className="conv-card-head">
          <span className="conv-ref">{account ? `期首残高：${names.of(account)}` : ref}</span>
          {account && item && (
            <span className="conv-amount">
              期首の{ITEM_KIND_LABELS[item.kind]} {yen(item.amountYen)}
            </span>
          )}
          <Badge tone={tone}>{label}</Badge>
        </p>
        <p className="conv-decided">{decisionText(shown, p.plan, names, days)}</p>
        {journal && <JournalView journal={journal} names={names} />}
        {open === key && (account || settlement) ? (
          account ? (
            <OpeningChooser key={key} accountId={account} item={item} initial={d ?? sd ?? null} defaultDay={openingDay} names={names} onDecide={decide} onCancel={() => setOpen(null)} />
          ) : (
            settlementChooser(key, settlement!, d ?? sd ?? null)
          )
        ) : (
          <div className="actions conv-actions">
            {(account || settlement) && (
              <button type="button" className="secondary" onClick={() => setOpen(key)}>
                選び直す
              </button>
            )}
            {changed ? (
              <button type="button" className="secondary" onClick={() => putBack(key)}>
                {sd ? '保存した扱いに戻す' : '決めた扱いをやめる'}
              </button>
            ) : (
              <button type="button" className="secondary" onClick={() => drop(key)}>
                決定を外す
              </button>
            )}
          </div>
        )}
      </li>
    );
  };

  const s = p.summary;
  const txTotal = TX_KINDS.reduce((n, [k]) => n + s.txs[k], 0);
  const mismatchCount = p.plan.mismatches.length;
  const proposals = p.plan.pairs.filter((x) => x.pairedBy === 'sum');
  const unchecked = proposals.filter((x) => !draft[settlementKey(x.settlementRef)]).length;
  const kindOf = new Map(accounts.map((a) => [a.id, a.kind]));
  /** A category's year total as the books read it (収入 in, 支出 out), from the preview's signed flow. */
  const actual = (categoryId: string, flow: number) => (kindOf.get(categoryId) === 'expense' ? -flow : flow);

  return (
    <div className="pay-view conv-view" data-testid="books-conversion">
      {head}
      <p className="status info conv-statement">切り替えは委員長の承認のもとサーバーで行います（この画面では切り替えません）。切り替えでは、下の計画の印の計画が書かれます。</p>
      <LoadStatus loader={preview} what="切り替えの下見" />

      <fieldset className={`conv-body ${stale ? 'conv-stale' : ''}`} disabled={stale || busy} aria-busy={stale}>
        <section className="books-report" aria-labelledby="conv-blockers-head" data-testid="conv-blockers">
          <h3 id="conv-blockers-head">切り替えを止めているもの</h3>
          {p.blockers.length === 0 ? (
            <p className="status ok">止めているものはありません。</p>
          ) : (
            <ul className="conv-list">
              {p.blockers.map((b, i) => (
                <li key={`${b.key}:${i}`} className="status warning">
                  {b.message}
                </li>
              ))}
            </ul>
          )}
          {dirty && <p className="hint">保存していない変更は、まだここに入っていません。保存すると下見を作り直します。</p>}
        </section>

        <section className="books-report" aria-labelledby="conv-state-head" data-testid="conv-state">
          <h3 id="conv-state-head">下見の中身</h3>
          <dl className="pay-facts conv-facts">
            <dt>帳簿</dt>
            <dd>{p.version === '1' ? '今の帳簿（複式・版 1）' : `単式に切り替え済み${p.switchedAt ? `（${fmtDate(p.switchedAt)}）` : ''}`}</dd>
            <dt>計画の印</dt>
            <dd>
              <code className="conv-hash" data-testid="conv-plan-hash">
                {p.planHash}
              </code>
              {dirty && <span className="hint">（保存した決定での印です。保存すると変わります）</span>}
            </dd>
            <dt>古い仕訳</dt>
            <dd>{s.journals} 件</dd>
            <dt>取引</dt>
            <dd>
              {TX_KINDS.map(([k, l]) => `${l} ${s.txs[k]}`).join('・')}（計 {txTotal} 件）
            </dd>
            <dt>未収・未払の項目</dt>
            <dd>
              {s.items.total} 件（決済で済む {s.items.settled}・一覧に残る {s.items.open}）
            </dd>
            <dt>組</dt>
            <dd>
              案 {s.pairs.sum}・決めた組 {s.pairs.decision}
            </dd>
            <dt>合わない仕訳</dt>
            <dd>
              {mismatchCount} 件
              {mismatchCount > 0 &&
                `（${REASON_ORDER.filter((r) => s.mismatches[r])
                  .map((r) => `${REASONS[r].title} ${s.mismatches[r]}`)
                  .join('・')}）`}
            </dd>
            <dt>決めた内容</dt>
            <dd>
              保存済み {saved.length} 件{p.decisions.updatedAt && `（最後の保存 ${fmtDate(p.decisions.updatedAt)}）`}
            </dd>
          </dl>
          {p.notes.length > 0 && (
            <div className="conv-notes">
              <p className="conv-sub">注意</p>
              <ul>
                {p.notes.map((n, i) => (
                  <li key={i}>{n}</li>
                ))}
              </ul>
            </div>
          )}
        </section>

        <section className="books-report" aria-labelledby="conv-mismatch-head" data-testid="conv-mismatches">
          <h3 id="conv-mismatch-head">合わない仕訳（{mismatchCount} 件）</h3>
          {mismatchCount === 0 ? (
            <p className="status ok">合わない仕訳はありません。</p>
          ) : (
            <p className="hint">変換で単式の取引に直せなかった仕訳です。選べるものはここで扱いを決め、下の「保存する」で保存します。科目を勝手に決めることはありません。</p>
          )}
          {groups.map((g) => (
            <div key={g.reason} className="conv-group" data-testid={`conv-reason-${g.reason}`}>
              <h4>
                {REASONS[g.reason].title}（{g.rows.length} 件）
              </h4>
              {CHOOSABLE.has(g.reason) && <p className="hint">{REASONS[g.reason].how}</p>}
              <ul className="conv-cards">{g.rows.map(mismatchCard)}</ul>
            </div>
          ))}
        </section>

        <section className="books-report" aria-labelledby="conv-pairs-head" data-testid="conv-pairs">
          <h3 id="conv-pairs-head">決済と発生の組（{p.plan.pairs.length} 件）</h3>
          {p.plan.pairs.length === 0 ? (
            <p className="hint">組んだ決済はありません。</p>
          ) : (
            <>
              <p className="hint">
                決済（立替の返金など）に、合計が同じになる発生を組んだ案です。金額が偶然一致しただけの組もありうるので、開いて中身を確かめ、「これでよい」か「選び直す」を選んでください。
                {proposals.length > 0 && ` まだ確かめていない案 ${unchecked} 件。`}
              </p>
              <ul className="conv-cards">{p.plan.pairs.map(pairCard)}</ul>
            </>
          )}
        </section>

        {decidedKeys.length > 0 && (
          <section className="books-report" aria-labelledby="conv-decided-head" data-testid="conv-decided">
            <h3 id="conv-decided-head">決めた内容（{decidedKeys.length} 件）</h3>
            <p className="hint">組まずに収入・支出にした決済と、期首の項目の科目です。</p>
            <ul className="conv-cards">{decidedKeys.map(decidedCard)}</ul>
          </section>
        )}

        <details className="books-more conv-diffs" data-testid="conv-diffs">
          <summary>
            差の内訳（残高のずれ {p.dailyDiffCount} 日・科目の合計の差 {p.categoryDiffs.reduce((n, y) => n + y.rows.length, 0)} 件）
          </summary>
          <h4>口座の日ごとの残高のずれ</h4>
          {p.dailyDiffCount === 0 ? (
            <p className="hint">ずれはありません（どの口座も、毎日の終わりの残高が古い帳簿と同じです）。</p>
          ) : (
            <>
              <p className="hint">合わない仕訳が残っていると、その日からずれが出ます。ずれが 1 日でもあると切り替えられません。</p>
              <ul className="conv-list conv-diff-list">
                {p.dailyDiffs.map((x) => (
                  <li key={`${x.accountId}:${x.date}`}>
                    <span>
                      <strong>{names.of(x.accountId)}</strong> {x.date}：古い帳簿 {yen(x.oldYen)}・単式 {yen(x.newYen)}（差 {changeYen(x.newYen - x.oldYen)}）
                    </span>
                  </li>
                ))}
              </ul>
              {p.dailyDiffCount > p.dailyDiffs.length && <p className="hint">ほか {p.dailyDiffCount - p.dailyDiffs.length} 日（最初の {p.dailyDiffs.length} 日を出しています）。</p>}
            </>
          )}
          <h4>科目の年度の合計の差</h4>
          <p className="hint">未収・未払の一覧へ移った分や合わない仕訳の分だけ、古い帳簿と違います。違いを作った元の仕訳で内訳を確かめてください（収入は入った額、支出は出た額）。</p>
          {p.categoryDiffs.length === 0 ? (
            <p className="hint">差はありません。</p>
          ) : (
            p.categoryDiffs.map((y) => (
              <div key={y.fiscalYear} className="conv-group">
                <p className="conv-sub">{y.fiscalYear}年度</p>
                <ul className="conv-list conv-diff-list">
                  {y.rows.map((r) => {
                    const before = actual(r.categoryId, r.oldYen);
                    const after = actual(r.categoryId, r.newYen);
                    return (
                      <li key={r.categoryId}>
                        <span>
                          <strong>{names.of(r.categoryId)}</strong>：古い帳簿 {yen(before)}・単式 {yen(after)}（差 {changeYen(after - before)}）
                        </span>
                        <span className="hint conv-refs">元の仕訳：{r.refs.join('・')}</span>
                      </li>
                    );
                  })}
                </ul>
              </div>
            ))
          )}
          {p.invalidRows.length > 0 && (
            <>
              <h4>単式の帳簿の決まりに合わない行（{p.invalidRows.length} 件）</h4>
              <ul className="conv-list">
                {p.invalidRows.map((r, i) => (
                  <li key={`${r.ref}:${i}`}>
                    {r.ref}：{r.message}
                  </li>
                ))}
              </ul>
            </>
          )}
          <h4>ほかの担当が移すもの</h4>
          <ul className="conv-list">
            <li>立替精算の仕訳 {p.claimJournals.length} 件（変換では書かず、立替精算の手順で移します）</li>
            <li>
              入金確認との対応 {p.depositLinks.booked + p.depositLinks.marked} 件（記帳 {p.depositLinks.booked}・別に記帳済み {p.depositLinks.marked}）
            </li>
            <li>単式の帳簿にある記録 {p.ledgerRows} 件（切り替えの前は 0 件）</li>
          </ul>
        </details>
      </fieldset>

      {(dirty || notice || error) && (
        <div className="pay-sum conv-save" data-testid="conv-save">
          {error && (
            <div className="status error" role="alert" data-testid="conv-save-error">
              <span>{error.message}</span>
              {error.conflict && (
                <button type="button" className="secondary" onClick={readAgain} data-testid="conv-read-again">
                  最新の下見を読み込む
                </button>
              )}
            </div>
          )}
          {error?.conflict && <p className="hint">読み込むと、この画面で選んで保存していない内容は消えます。</p>}
          {notice && !dirty && (
            <p className="status ok" role="status">
              {notice}
            </p>
          )}
          {dirty && (
            <>
              <p>
                保存していない変更が <strong data-testid="conv-change-count">{changes.length} 件</strong>あります。
              </p>
              {discarding ? (
                <div className="actions">
                  <button type="button" className="danger" onClick={readAgain} disabled={busy}>
                    {changes.length} 件の変更を消す
                  </button>
                  <button type="button" className="secondary" onClick={() => setDiscarding(false)} disabled={busy}>
                    消さずに続ける
                  </button>
                </div>
              ) : (
                <div className="actions">
                  <button type="button" onClick={() => void save()} disabled={busy || stale} data-testid="conv-save-button">
                    {busy ? '保存しています…' : '決めた内容を保存する'}
                  </button>
                  <button type="button" className="secondary" onClick={() => setDiscarding(true)} disabled={busy}>
                    変更をやめる…
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
