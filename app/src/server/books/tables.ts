import { CASH_SCHEMA, CASH_TABLES } from './cash/schema.js';
import { CLAIMS_SCHEMA } from './claims/schema.js';
import { FILEBOX_SCHEMA, FILEBOX_TABLES } from './filebox/schema.js';
import { LEDGER_SCHEMA, LEDGER_TABLES } from './ledger/schema.js';
import { YAYOI_LEDGER_SCHEMA, YAYOI_LEDGER_TABLES } from './yayoi-ledger/schema.js';

// The tables each part of the books adds to books.sqlite3 (2026-12-03, P0a), so a part does not touch store.ts.
// - BooksStore runs every schema below when it opens the file, after its own. Write "CREATE TABLE IF NOT EXISTS" /
//   "CREATE INDEX IF NOT EXISTS" only, with the part's own name prefix (cash_, stmt_, doc_, purchase_, sub_…), and
//   never change journals or lines. The file's version (meta 'schema' = '1') stays as it is: an earlier image opens a
//   file with more tables, and the books open after a roll back.
// - A part adds its schema and the tables the backup counts, one line each.
// - Import a part's schema file directly (not its index), so this file does not pull the part's store into store.ts.

/** The SQL each part runs when the books open. */
export const BOOKS_MODULE_SCHEMAS: readonly string[] = [
  CLAIMS_SCHEMA, // 立替精算 (claims/)
  LEDGER_SCHEMA, // 単式の帳簿 (ledger/, P0b-2): made at start, written from the switch (版 '2') on
  FILEBOX_SCHEMA, // 証憑 (filebox/, 担当 UI)
  CASH_SCHEMA, // 現金出納帳・金庫 (cash/, 担当 B)
  YAYOI_LEDGER_SCHEMA, // 弥生との往復・版 '2' (yayoi-ledger/, 担当 P1y)
];

/**
 * The tables whose row counts the backup writes in its manifest (`books.<table>`). A table missing from a file (a file
 * an earlier version wrote) is left out rather than stopping the backup.
 */
export const BOOKS_BACKUP_TABLES: readonly string[] = [
  'accounts',
  'journals',
  'lines',
  'claims', // 立替精算
  'claim_imports', // 立替精算の過去分（claims/import.ts）
  'receipts',
  'history',
  ...LEDGER_TABLES, // 単式の帳簿
  ...FILEBOX_TABLES, // 証憑
  ...CASH_TABLES, // 現金出納帳・金庫
  ...YAYOI_LEDGER_TABLES, // 弥生との往復・版 '2'
];
