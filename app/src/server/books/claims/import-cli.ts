import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { BooksStore } from '../store.js';
import { applyPastClaims, PastClaimsRefused, planPastClaims, undoPastClaims } from './import.js';

// 立替精算の過去分の取り込み (claims/import.ts), run on the server as the service user with the chair's approval.
//   node dist/server/books/claims/import-cli.js preview <data dir> <file.json>
//     What would be recorded (counts only: no names, no amounts per person) and what stops it, with the plan's mark.
//   node dist/server/books/claims/import-cli.js apply <data dir> <file.json> <plan mark> <actor id>
//     Records the claims (返金済み) in one transaction; the books' journals are not touched.
//   node dist/server/books/claims/import-cli.js undo <data dir> <batch> <actor id> <reason>
//     Takes a batch back while none of its claims has changed.
// <file.json> is a list of { claimantId, claimantName, purpose, payee?, department?, accrualRef, paymentRef }. It holds
// members' names: keep it beside the data (not in the repository) and remove it when done.

function open(dir: string | undefined): BooksStore {
  if (!dir) throw new Error('帳簿のフォルダを指定してください。');
  const root = path.resolve(dir);
  if (!existsSync(path.join(root, 'books.sqlite3'))) throw new Error('そのフォルダに books.sqlite3 がありません（新しく作りません）。');
  return new BooksStore(root);
}

function readRows(file: string | undefined): unknown {
  if (!file) throw new Error('取り込むファイルを指定してください。');
  return JSON.parse(readFileSync(path.resolve(file), 'utf8')) as unknown;
}

const [command, dir, ...rest] = process.argv.slice(2);
let books: BooksStore | null = null;
try {
  books = open(dir);
  const now = new Date().toISOString();
  if (command === 'preview' && rest.length >= 1) {
    const p = planPastClaims(books, readRows(rest[0]));
    const s = p.summary;
    console.log(
      [
        `取り込む申請: ${s.claims} 件（返金済み）・合計 ${s.amountYen.toLocaleString('ja-JP')} 円・申請した人 ${s.claimants} 人・返金 ${s.payments} 回・年度 ${s.years.join('・') || 'なし'}`,
        `取り込み済み（同じ内容・入れない）: ${p.already.length} 件`,
        `計画の印（apply に渡す）: ${p.problems.length ? '（止めるものがあるので出しません）' : p.planHash}`,
        p.problems.length ? '取り込みを止めているもの:' : '取り込みを止めているもの: なし',
        ...p.problems.slice(0, 80).map((x) => `  - ${x}`),
        ...(p.problems.length > 80 ? [`  - ほかに ${p.problems.length - 80} 件`] : []),
      ].join('\n'),
    );
  } else if (command === 'apply' && rest.length >= 3) {
    const [file, planHash, actor] = rest;
    const r = applyPastClaims(books, readRows(file), { planHash: planHash!, actor: actor!, now });
    console.log(`取り込みました（${r.batch}）。${r.numbers.length} 件${r.numbers.length ? `：${r.numbers[0]}〜${r.numbers[r.numbers.length - 1]}` : ''}。戻すときは undo ${r.batch}。`);
  } else if (command === 'undo' && rest.length >= 3) {
    const [batch, actor, ...why] = rest;
    const r = undoPastClaims(books, batch!, { actor: actor!, reason: why.join(' '), now });
    console.log(`取り込み ${batch} を戻しました（${r.removed} 件）。`);
  } else {
    console.error('使い方: import-cli.js preview <dir> <file.json> | apply <dir> <file.json> <plan mark> <actor id> | undo <dir> <batch> <actor id> <reason>');
    process.exitCode = 2;
  }
} catch (err) {
  if (err instanceof PastClaimsRefused) {
    console.error('取り込みませんでした（帳簿は変わっていません）:');
    for (const p of err.problems.slice(0, 80)) console.error(`  - ${p}`);
  } else {
    console.error(err instanceof Error ? err.message : String(err));
  }
  process.exitCode = 1;
} finally {
  books?.close();
}
