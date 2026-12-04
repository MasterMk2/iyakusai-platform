import type { RevertCheck } from '../ledger/switch.js';
import type { BooksStore } from '../store.js';
import { YAYOI_LEDGER_TABLES } from './schema.js';

// The way back on the day of the switch (revertSwitch) is refused once P1y has a record of its own after the switch
// (P1y, 2026-12-04): the old books do not know what was sent to 弥生 in 版 '2', so after the way back the same
// transactions' journals could go to 弥生 again. Registered in ledger/switch.ts (BOOKS_REVERT_CHECKS). This file
// imports nothing that imports switch.ts (only its type), so the list there does not make a loop.

export const yayoiLedgerRevertCheck: RevertCheck = {
  key: 'yayoi',
  owner: 'P1y',
  blockers(books: BooksStore): string[] {
    const count = (table: string) => Number((books.db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n);
    const rows = YAYOI_LEDGER_TABLES.reduce((n, t) => n + count(t), 0);
    if (rows === 0) return [];
    const exports = count('yayoi_ledger_exports');
    const imports = count('yayoi_ledger_imports');
    const what = imports > 0 ? `弥生への書き出し ${exports} 回・弥生からの取り込み ${imports} 回` : `弥生への書き出し ${exports} 回`;
    return [
      `切り替えのあとの弥生との往復の記録が ${rows} 件あります（${what}を含む）。前の帳簿はこれを知らないので、戻すと同じ取引を弥生へもう一度書き出せてしまいます。`,
    ];
  },
};
