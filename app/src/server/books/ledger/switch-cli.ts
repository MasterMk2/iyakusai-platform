import { existsSync } from 'node:fs';
import path from 'node:path';
import { PAYMENTS_FILE, PaymentsStore } from '../../payments/store.js';
import { BooksStore } from '../store.js';
import { ConversionCheckFailed, conversionPreview, RevertRefused, revertSwitch, switchToLedger } from './switch.js';
import { LEDGER_REFUSALS, LedgerRefused } from './refusals.js';

// The switch to the single-entry book, run on the server (as the service user) by whoever does it with the chair's
// approval (P1, 2026-12-04). The app may keep running: every write reads the book's version.
//   node dist/server/books/ledger/switch-cli.js preview <data dir>
//     Counts only (no names, no amounts): what the conversion would write and what stops the switch. Run it on a copy
//     of the books file when the app's image is older than this one (opening the file adds the new tables).
//   node dist/server/books/ledger/switch-cli.js switch <data dir> <plan hash> <actor id> <reason>
//     Converts and sets version '2' in one transaction; anything refused or different leaves the book as it was.
//   node dist/server/books/ledger/switch-cli.js revert <data dir> <actor id> <reason>
//     The way back on the day: version '1', the single-entry book emptied. Refused once anything else was written to it.
// <data dir> is the folder of books.sqlite3 (and payments.sqlite3, read by the steps when it is there). Output never
// contains names, amounts or account numbers.

function open(dir: string | undefined): BooksStore {
  if (!dir) throw new Error('帳簿のフォルダを指定してください。');
  const root = path.resolve(dir);
  if (!existsSync(path.join(root, 'books.sqlite3'))) throw new Error('そのフォルダに books.sqlite3 がありません（新しく作りません）。');
  return new BooksStore(root);
}

/** The payments screen's file beside the books, when it is there (never made here). */
function openPayments(dir: string | undefined): PaymentsStore | null {
  if (!dir || !existsSync(path.join(path.resolve(dir), PAYMENTS_FILE))) return null;
  return new PaymentsStore(path.resolve(dir));
}

function printPreview(books: BooksStore, payments: PaymentsStore | null): void {
  const p = conversionPreview(books, undefined, payments);
  const s = p.summary;
  const lines = [
    `帳簿の版: ${p.version}${p.switchedAt ? `（切り替え ${p.switchedAt}）` : ''}`,
    `計画の印（切り替えに渡す）: ${p.planHash}`,
    `古い仕訳: ${s.journals} 件（立替精算の仕訳 ${p.claimJournals.length} 件は計画の外）`,
    `取引: 収入 ${s.txs.income}・支出 ${s.txs.expense}・移動 ${s.txs.move}・付け替え ${s.txs.reclass}`,
    `一覧の項目: ${s.items.total} 件（決済で減る ${s.items.settled}・残る ${s.items.open}）`,
    `口座の起点: ${p.plan.openings.length} 件`,
    `組: 案 ${s.pairs.sum}・人が決めた ${s.pairs.decision}`,
    `合わない仕訳: ${p.plan.mismatches.length} 件${p.plan.mismatches.length ? `（${Object.entries(s.mismatches).map(([k, v]) => `${k} ${v}`).join('・')}）` : ''}`,
    `日ごとの残高のずれ: ${p.dailyDiffCount} 日`,
    `科目の年度の合計の差: ${p.categoryDiffs.map((y) => `${y.fiscalYear} 年度 ${y.rows.length} 科目`).join('・') || 'なし'}`,
    `入金確認との対応: 記帳 ${p.depositLinks.booked}・別に記帳済み ${p.depositLinks.marked}`,
    `決めた内容: ${p.decisions.decisions.length} 件（版 ${p.decisions.version}）`,
    `単式の帳簿にある記録: ${p.ledgerRows} 件`,
    ...p.notes.map((n) => `注意: ${n}`),
    p.blockers.length ? '切り替えを止めているもの:' : '切り替えを止めているもの: なし',
    ...p.blockers.map((b) => `  - ${b.message}`),
  ];
  console.log(lines.join('\n'));
}

const [command, dir, ...rest] = process.argv.slice(2);
let books: BooksStore | null = null;
let payments: PaymentsStore | null = null;
try {
  books = open(dir);
  payments = openPayments(dir);
  const now = new Date().toISOString();
  if (command === 'preview') {
    printPreview(books, payments);
  } else if (command === 'switch' && rest.length >= 3) {
    const [planHash, actor, ...why] = rest;
    const r = switchToLedger(books, { planHash: planHash!, actor: actor!, reason: why.join(' '), now, payments });
    console.log(`切り替えました（${r.switchedAt}）。取引 ${r.txs} 件・一覧の項目 ${r.items} 件・口座の起点 ${r.openings} 件・ほかの手順 ${r.steps.join('・') || 'なし'}。`);
    console.log(`領収書: ${r.receipts.moved} 枚を取引へ移しました${r.receipts.kept.length ? `（古い仕訳に残したもの: ${r.receipts.kept.join('・')}）` : ''}。`);
  } else if (command === 'revert' && rest.length >= 2) {
    const [actor, ...why] = rest;
    const r = revertSwitch(books, { actor: actor!, reason: why.join(' '), now });
    console.log(`版 '1' に戻しました。単式の帳簿から ${r.removed} 件を外しました。`);
  } else {
    console.error('使い方: switch-cli.js preview <dir> | switch <dir> <plan hash> <actor id> <reason> | revert <dir> <actor id> <reason>');
    process.exitCode = 2;
  }
} catch (err) {
  if (err instanceof ConversionCheckFailed) {
    console.error(LEDGER_REFUSALS.conversion_check.message);
    for (const p of err.problems.slice(0, 50)) console.error(`  - ${p}`);
  } else if (err instanceof RevertRefused) {
    console.error(LEDGER_REFUSALS.ledger_has_new.message);
    for (const r of err.reasons.slice(0, 20)) console.error(`  - ${r}`);
  } else if (err instanceof LedgerRefused) {
    console.error(LEDGER_REFUSALS[err.reason].message);
  } else {
    console.error(err instanceof Error ? err.message : String(err));
  }
  process.exitCode = 1;
} finally {
  payments?.close();
  books?.close();
}
