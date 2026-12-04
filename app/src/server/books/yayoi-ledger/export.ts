import { createHash } from 'node:crypto';
import { BooksValidationError, fiscalYearOf } from '../../../shared/books.js';
import { BRIDGE_ROLES, PIECE_HALVES, YAYOI_PIECE_LABELS, type BridgeRole, type YayoiFixSubject, type YayoiPiece } from '../../../shared/books-yayoi.js';
import { DomainError } from '../../domain/types.js';
import { LedgerStore } from '../ledger/index.js';
import { conversionDecisions } from '../ledger/switch.js';
import { newId, type AccountRow, type BooksStore } from '../store.js';
import { encodeShiftJis, exportMemo, unencodable, yayoiCsv, type ExportJournal } from '../yayoi.js';
import { BRIDGE_SETTING, canBridge, resolveBridges, storedBridges, type ResolvedBridge, type StoredBridges } from './bridges.js';
import { bridgeRoleOf, entryDigest, entryOf, exportJournalOf, needsBridge, pieceDigest, piecesToWrite, type YayoiEntry } from './halves.js';
import { importedListAccounts } from './keys.js';
import { LEGACY_IN_YAYOI, LegacyJournals } from './legacy.js';
import { yayoiStates, type KeptHalf, type TxYayoiState } from './state.js';

// The export to 弥生 after the switch (版 '2', P1y-2, 2026-12-04): the halves of the transactions that 弥生 does not
// have yet, chosen by the day of each 弥生 journal (弥生 keeps a year per file), written in the old export's form
// (yayoi.ts) and kept in yayoi_ledger_exports・_halves so that no half is written twice; what 弥生 has that changed
// here since (弥生で手で直す) and its "fixed in 弥生" marks (yayoi_ledger_fixes); the bridge accounts' settings.
// Reads the single-entry book through LedgerStore and the old journals read only (legacy.ts); writes P1y's own
// tables and the books' settings, in one SQLite transaction with the plan made again (LedgerStore.run).

/** One 弥生 journal to write. */
export interface PlannedPiece {
  state: TxYayoiState;
  piece: YayoiPiece;
  entry: YayoiEntry;
  /** The kind of bridge (null: the whole in one journal). */
  role: BridgeRole | null;
  /** The bridge account (null: none found, so the export is refused). */
  bridge: AccountRow | null;
  journal: ExportJournal;
  /** What was written, to see a change later (yayoi_ledger_halves.digest). */
  digest: string;
}

export interface LedgerExportPlan {
  fiscalYear: number;
  to: string | null;
  pieces: PlannedPiece[];
  missing: PlannedPiece[];
  unencodable: { number: string; field: string; chars: string }[];
  hash: string;
}

/** What the books are read once for (a plan and the list to fix share it). */
export interface YayoiReading {
  accounts: Map<string, AccountRow>;
  legacy: LegacyJournals;
  states: TxYayoiState[];
  /** The list account of each item made from 弥生's accrual on an import (by the item's ownerRef; P1y-3). */
  importedLists: Map<string, string>;
}

export function readForYayoi(books: BooksStore): YayoiReading {
  const legacy = LegacyJournals.read(books);
  return { accounts: new Map(books.accounts().map((a) => [a.id, a])), legacy, states: yayoiStates(books, legacy), importedLists: importedListAccounts(books) };
}

const PIECE_ORDER: Record<YayoiPiece, number> = { both: 0, whole: 0, accrual: 1, payment: 2 };
const pieceDate = (s: TxYayoiState, piece: YayoiPiece) => (piece === 'accrual' ? s.tx.accrualDate : s.tx.date);

/** The pieces of a year (and up to a day) not in 弥生 yet: the live transactions only, by the day of each journal. */
export function piecesOfYear(books: BooksStore, r: YayoiReading, fiscalYear: number, to: string | null): { state: TxYayoiState; piece: YayoiPiece; date: string }[] {
  const startMonth = books.fiscalStartMonth();
  const out: { state: TxYayoiState; piece: YayoiPiece; date: string }[] = [];
  for (const s of r.states) {
    if (s.tx.voided) continue;
    for (const piece of piecesToWrite(s.tx, s.has)) {
      const date = pieceDate(s, piece);
      if (fiscalYearOf(date, startMonth) !== fiscalYear || (to !== null && date > to)) continue;
      out.push({ state: s, piece, date });
    }
  }
  // The day of the 弥生 journal, then the order the transactions were put in, then 発生 before 決済.
  return out.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.state.tx.ord - b.state.tx.ord || PIECE_ORDER[a.piece] - PIECE_ORDER[b.piece]));
}

/**
 * The bridge account of a half: the list account of the item it paid as 弥生 has it (立替金 of an advance from 弥生 in
 * the old books or on an import after the switch, the account of an opening balance); otherwise the account of its
 * kind (bridges.ts).
 */
function bridgeOf(s: TxYayoiState, r: YayoiReading, bridges: Record<BridgeRole, ResolvedBridge>): { role: BridgeRole; account: AccountRow | null } {
  const role = bridgeRoleOf(s.tx, s.item);
  const imported = s.item?.owner === 'yayoi' ? (r.importedLists.get(s.item.ownerRef) ?? null) : null;
  const listId = s.itemOrigin?.listAccountId ?? imported;
  const listed = listId ? r.accounts.get(listId) : undefined;
  return { role, account: canBridge(listed) ? listed : bridges[role].account };
}

export function planLedgerExport(books: BooksStore, q: { fiscalYear: number; to: string | null }, r: YayoiReading = readForYayoi(books)): LedgerExportPlan {
  const bridges = resolveBridges(books, [...r.accounts.values()]);
  const kindOf = (id: string) => r.accounts.get(id)?.kind;
  const account = (id: string) => r.accounts.get(id) ?? null;
  const pieces: PlannedPiece[] = [];
  for (const { state, piece } of piecesOfYear(books, r, q.fiscalYear, q.to)) {
    const b = needsBridge(piece) ? bridgeOf(state, r, bridges) : null;
    const entry = entryOf(state.tx, piece, b?.account?.id ?? null, kindOf);
    if (!entry) continue; // piecesToWrite gives only the pieces of the transaction's kind
    pieces.push({ state, piece, entry, role: b?.role ?? null, bridge: b?.account ?? null, journal: exportJournalOf(entry, account), digest: entryDigest(entry) });
  }
  const missing = pieces.filter((p) => p.role !== null && p.bridge === null);
  const bad: LedgerExportPlan['unencodable'] = [];
  for (const p of pieces) {
    const fields: [string, string][] = [
      ['摘要', exportMemo(p.journal.memo, p.journal.number)],
      ...p.journal.lines.flatMap((l): [string, string][] => [
        ['科目', l.account + l.sub],
        ['税区分', l.taxClass],
      ]),
    ];
    for (const [field, text] of fields) {
      const chars = unencodable(text);
      if (chars.length > 0) bad.push({ number: p.journal.number, field, chars: chars.join('') });
    }
  }
  const keys = pieces.map((p) => [p.state.tx.id, p.piece, p.digest, p.bridge?.id ?? null]);
  const hash = createHash('sha256')
    .update(JSON.stringify([q.fiscalYear, q.to, keys]))
    .update(yayoiCsv(pieces.map((p) => p.journal)))
    .digest('hex');
  return { fiscalYear: q.fiscalYear, to: q.to, pieces, missing, unencodable: bad, hash };
}

/**
 * Writes the export: the plan is made again inside one SQLite transaction and must be the one previewed (409
 * otherwise); the file and every half it wrote are kept, so no half goes to 弥生 twice. Refused before the switch.
 */
export function recordLedgerExport(books: BooksStore, q: { fiscalYear: number; to: string | null; planHash: string }, actor: string, now: string, limits: { rows: number }): { id: string; count: number } {
  const ledger = LedgerStore.of(books);
  return ledger.run(() => {
    ledger.assertWritable();
    const plan = planLedgerExport(books, q);
    if (plan.pieces.length === 0) throw new DomainError('validation', '弥生へ書き出す取引がありません（すべて書き出し済みです）。');
    if (plan.hash !== q.planHash) throw new DomainError('conflict', '書き出す中身が変わりました（ほかの人が記帳したか、科目の設定が変わりました）。読み直してから、もう一度書き出してください。');
    if (plan.missing.length > 0) {
      const list = plan.missing.map((p) => `${p.journal.number}（${ROLE_WORDS[p.role!]}）`).join('、');
      throw new DomainError('validation', `つなぎの科目が決まらない取引があります（${list}）。「弥生への書き出しで使う科目」で選んでから書き出してください。`);
    }
    if (plan.unencodable.length > 0) throw new DomainError('validation', `弥生が読めない文字があります（${plan.unencodable.map((u) => `${u.number} の${u.field}「${u.chars}」`).join('、')}）。取引を直してから書き出してください。`);
    if (plan.pieces.length > limits.rows) throw new DomainError('validation', `一度に書き出せるのは ${limits.rows} 行までです。日付で区切って書き出してください。`);
    const csv = encodeShiftJis(yayoiCsv(plan.pieces.map((p) => p.journal)));
    const dates = plan.pieces.map((p) => p.entry.date).sort();
    const id = newId('yl');
    books.db
      .prepare('INSERT INTO yayoi_ledger_exports(id,at,actor_id,fiscal_year,journals,date_from,date_to,csv) VALUES(?,?,?,?,?,?,?,?)')
      .run(id, now, actor, q.fiscalYear, plan.pieces.length, dates[0] ?? null, dates[dates.length - 1] ?? null, csv);
    const keep = books.db.prepare('INSERT INTO yayoi_ledger_halves(tx_id,half,piece,how,ref,digest,at,actor_id) VALUES(?,?,?,?,?,?,?,?)');
    for (const p of plan.pieces) {
      for (const half of PIECE_HALVES[p.piece]) keep.run(p.state.tx.id, half, p.piece, 'exported', id, p.digest, now, actor);
    }
    books.addHistory('yayoi_ledger_export', id, actor, now, 'yayoi_ledger_exported', { count: plan.pieces.length, fiscalYear: q.fiscalYear, to: q.to });
    books.bumpRevision();
    return { id, count: plan.pieces.length };
  });
}

export interface LedgerExportFile {
  id: string;
  at: string;
  actorId: string;
  fiscalYear: number;
  journals: number;
  from: string | null;
  to: string | null;
}

/** The exports, newest first (the file is read apart: ledgerExportCsv). */
export function ledgerExports(books: BooksStore, limit = 20): LedgerExportFile[] {
  const rows = books.db.prepare('SELECT id,at,actor_id,fiscal_year,journals,date_from,date_to FROM yayoi_ledger_exports ORDER BY at DESC, id DESC LIMIT ?').all(limit) as Record<string, unknown>[];
  return rows.map((x) => ({
    id: String(x.id),
    at: String(x.at),
    actorId: String(x.actor_id),
    fiscalYear: Number(x.fiscal_year),
    journals: Number(x.journals),
    from: x.date_from === null ? null : String(x.date_from),
    to: x.date_to === null ? null : String(x.date_to),
  }));
}

export function ledgerExportCsv(books: BooksStore, id: string): { at: string; csv: Buffer } | null {
  const row = books.db.prepare('SELECT at, csv FROM yayoi_ledger_exports WHERE id=?').get(id) as { at: string; csv: Uint8Array } | undefined;
  return row ? { at: String(row.at), csv: Buffer.from(row.csv) } : null;
}

// ---- 弥生で手で直す

export interface FixRow {
  subject: YayoiFixSubject;
  subjectId: string;
  label: string;
  date: string;
  amountYen: number;
  why: string;
  digest: string;
}

/** The changes of a transaction that 弥生 does not follow (a payment 'settled' on an item is not one). */
const TX_CHANGES = new Set(['updated', 'recategorized', 'voided', 'restored']);
const ITEM_CHANGES = new Set(['updated', 'remainder_closed', 'voided']);
const ROLE_WORDS: Record<BridgeRole, string> = { advance: '立替金', payable: '未払金', receivable: '未収入金', prepaid: '前払金', deferred: '前受金' };

function fixedMarks(books: BooksStore): Map<string, string> {
  const rows = books.db.prepare('SELECT subject, subject_id, digest FROM yayoi_ledger_fixes').all() as { subject: string; subject_id: string; digest: string }[];
  return new Map(rows.map((x) => [`${x.subject}\u0000${x.subject_id}`, String(x.digest)]));
}

/**
 * What 弥生 has that changed here since it went there, and is not marked "fixed in 弥生" with what it is now:
 * - half: a half sent after the switch, changed or withdrawn since (its digest is not what was written);
 * - tx: a transaction 弥生 has (converted from a journal from 弥生 or sent before the switch, or from 弥生 after it)
 *   changed or withdrawn after the switch (仮の扱い, 要件 §6 の 19 の案: shown, so 弥生 and the book do not drift apart);
 * - item: the 発生 of an item 弥生 has, changed, closed short (残りを諦めた) or withdrawn after the switch;
 * - journal: a journal sent before the switch and changed since, still to be fixed (the old books' list, left there);
 * - categorized: a settlement 弥生 has (立替金／口座 and the like) made a 収入・支出 of a 科目 at the switch (科目を決める).
 * Each is shown again when it changes after being marked.
 */
export function fixList(books: BooksStore, r: YayoiReading = readForYayoi(books)): FixRow[] {
  const ledger = LedgerStore.of(books);
  const kindOf = (id: string) => r.accounts.get(id)?.kind;
  const since = r.legacy.switchedAt ?? '';
  const fixed = fixedMarks(books);
  const out: FixRow[] = [];
  const push = (row: FixRow) => {
    if (fixed.get(`${row.subject}\u0000${row.subjectId}`) !== row.digest) out.push(row);
  };
  const changesOf = (subject: 'tx' | 'item', id: string, kinds: Set<string>) => ledger.revisions(subject, id).filter((x) => kinds.has(x.action) && x.at > since);
  const done = (voided: boolean, what: string) => (voided ? `${what}を取り消しました` : `${what}を直しました`);

  for (const s of r.states) {
    const t = s.tx;
    // Sent after the switch: by piece (one journal for both halves is one row).
    const byPiece = new Map<YayoiPiece, KeptHalf>();
    for (const h of s.kept) if (h.how === 'exported' && !byPiece.has(h.piece)) byPiece.set(h.piece, h);
    for (const [piece, h] of byPiece) {
      const now = pieceDigest(t, piece, kindOf);
      const subjectId = `${t.id}:${piece}`;
      // 弥生 has what was written, or what it was when marked fixed in 弥生 (put back after a withdrawal: shown again).
      const mark = fixed.get(`half\u0000${subjectId}`);
      if (now === (mark ?? h.digest)) continue;
      const half = piece === 'accrual' || piece === 'payment' ? `（${YAYOI_PIECE_LABELS[piece]}）` : '';
      const why = mark === 'voided' && !t.voided ? '弥生へ書き出したあとで取り消した取引を、戻しました（弥生に入れ直してください）' : done(t.voided, '弥生へ書き出したあとで取引');
      push({ subject: 'half', subjectId, label: `${t.number}${half}`, date: pieceDate(s, piece), amountYen: t.amountYen, why, digest: now });
    }
    const own = t.source === 'yayoi' || (s.own !== null && LEGACY_IN_YAYOI.has(s.own.mark));
    if (own) {
      const changes = changesOf('tx', t.id, TX_CHANGES);
      if (changes.length > 0) {
        const from = s.own ? `${s.own.number}・` : '';
        const what = t.source === 'yayoi' || s.own?.mark === 'from_yayoi' ? '弥生から来た取引' : '切り替えの前に弥生へ書き出した取引';
        push({ subject: 'tx', subjectId: t.id, label: `${t.number}（${from}${what}）`, date: t.date, amountYen: t.amountYen, why: done(t.voided, `切り替えのあとで${what}`), digest: `rev:${changes[0]!.id}` });
      }
    } else if (s.item !== null && (s.item.owner === 'yayoi' || (s.itemOrigin !== null && LEGACY_IN_YAYOI.has(s.itemOrigin.mark)))) {
      // It paid an item whose 発生 弥生 has: a 科目 changed here is not in 弥生's 発生 (費用／立替金 keeps the old one).
      const changes = ledger.revisions('tx', t.id).filter((x) => x.at > since && (x.action === 'recategorized' || x.action === 'updated') && x.before?.categoryId !== x.after?.categoryId);
      if (changes.length > 0) {
        push({ subject: 'tx', subjectId: t.id, label: t.number, date: t.accrualDate, amountYen: t.amountYen, why: '発生が弥生にある取引の科目を、切り替えのあとで直しました（弥生の発生の仕訳の科目を直してください）', digest: `rev:${changes[0]!.id}` });
      }
    }
  }

  for (const item of ledger.items({ includeVoided: true })) {
    const origin = r.legacy.ofItem(item);
    if (!(item.owner === 'yayoi' || (origin !== null && LEGACY_IN_YAYOI.has(origin.mark)))) continue;
    const changes = changesOf('item', item.id, ITEM_CHANGES);
    if (changes.length === 0) continue;
    const last = changes[0]!;
    const why = last.action === 'remainder_closed' ? '弥生にある発生の残りを諦めました（弥生の発生の金額を、返した額に直してください）' : done(last.action === 'voided', '弥生にある発生');
    const from = origin?.journal ? `${origin.journal.number}・` : '';
    push({ subject: 'item', subjectId: item.id, label: `${from}${item.memo || item.counterparty || '一覧の項目'}`, date: item.accrualDate, amountYen: item.amountYen, why, digest: `rev:${last.id}` });
  }

  for (const j of r.legacy.dirtyJournals()) {
    const amountYen = books.lines(j.id).filter((l) => l.side === 'debit').reduce((n, l) => n + l.amount_yen, 0);
    push({ subject: 'journal', subjectId: j.number, label: j.number, date: j.date, amountYen, why: done(j.voided, '切り替えの前に、弥生へ書き出したあとで仕訳'), digest: `v:${j.version}` });
  }

  if (r.legacy.switchedAt !== null) {
    const bySource = new Map(r.states.filter((s) => s.tx.source === 'migration' && s.own !== null).map((s) => [s.tx.sourceRef, s]));
    for (const d of conversionDecisions(books).decisions) {
      if (d.kind !== 'categorize') continue;
      const s = bySource.get(d.settlementRef);
      if (!s?.own || !LEGACY_IN_YAYOI.has(s.own.mark)) continue;
      push({
        subject: 'categorized',
        subjectId: s.own.number,
        label: `${s.tx.number}（${s.own.number}）`,
        date: s.tx.date,
        amountYen: s.tx.amountYen,
        why: '弥生では立替金・未払金などの決済のまま、切り替えで科目の収入・支出にしました（弥生の仕訳の科目を直してください）',
        digest: `c:${d.categoryId}:${d.accrualDate ?? ''}`,
      });
    }
  }
  return out.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.label < b.label ? -1 : a.label > b.label ? 1 : 0));
}

/** Marks a row of the list as fixed in 弥生, with what it is now (409 when it is not on the list, or changed again). */
export function markFixed(books: BooksStore, subject: YayoiFixSubject, subjectId: string, digest: string, actor: string, now: string): FixRow {
  const ledger = LedgerStore.of(books);
  return ledger.run(() => {
    ledger.assertWritable();
    const row = fixList(books).find((f) => f.subject === subject && f.subjectId === subjectId);
    if (!row) throw new DomainError('conflict', 'この行はもう「弥生で手で直す」にありません。読み直してください。');
    if (row.digest !== digest) throw new DomainError('conflict', '画面を開いたあとで、また直されました。読み直して、弥生の中身を確かめてから押してください。');
    books.db
      .prepare('INSERT INTO yayoi_ledger_fixes(subject,subject_id,digest,at,actor_id) VALUES(?,?,?,?,?) ON CONFLICT(subject,subject_id) DO UPDATE SET digest=excluded.digest, at=excluded.at, actor_id=excluded.actor_id')
      .run(subject, subjectId, digest, now, actor);
    books.addHistory('yayoi_ledger_fix', `${subject}:${subjectId}`, actor, now, 'yayoi_ledger_fixed', { subject, subjectId, label: row.label });
    return row;
  });
}

// ---- the bridge accounts' settings

/** Saves the bridge accounts chosen (null: back to the default). The version guards against a second editor. */
export function saveBridges(books: BooksStore, chosen: Partial<Record<BridgeRole, string | null>>, expectedVersion: number, actor: string, now: string): StoredBridges {
  const ledger = LedgerStore.of(books);
  return ledger.run(() => {
    ledger.assertWritable();
    const before = storedBridges(books);
    if (before.version !== expectedVersion) throw new DomainError('conflict', 'ほかの人が先に変更しました。最新の内容を読み込み直してから、もう一度操作してください。');
    const accounts: Partial<Record<BridgeRole, string | null>> = { ...before.accounts };
    for (const role of BRIDGE_ROLES) {
      if (!(role in chosen)) continue;
      const id = chosen[role] ?? null;
      if (id !== null && !canBridge(books.account(id))) throw new BooksValidationError(`accounts.${role}`, `${ROLE_WORDS[role]}のつなぎにできるのは、口座でない資産・負債の科目です。`);
      accounts[role] = id;
    }
    const after: StoredBridges = { version: before.version + 1, accounts, updatedAt: now, updatedBy: actor };
    books.setSetting(BRIDGE_SETTING, after);
    books.addHistory('settings', BRIDGE_SETTING, actor, now, 'yayoi_bridges_saved', { roles: BRIDGE_ROLES.filter((role) => (before.accounts[role] ?? null) !== (accounts[role] ?? null)) });
    books.bumpRevision();
    return after;
  });
}

/** The count on the switch of the 弥生 section (版 '2'): the journals of the year still to write, and the list to fix. */
export function yayoiLedgerCount(books: BooksStore, fiscalYear: number): number {
  const r = readForYayoi(books);
  return piecesOfYear(books, r, fiscalYear, null).length + fixList(books, r).length;
}
