// 弥生との往復 after the switch (版 '2', 担当 P1y, 2026-12-04): P1y's own records in books.sqlite3. What the old books
// knew about 弥生 (from 弥生, sent, changed since) is not copied at the switch: it is read from the old journals, which
// stay (legacy.ts). These tables keep only what happens after the switch. Prefixed yayoi_ledger_ (not ledger_, which
// is the single-entry book's own; not yayoi_exports・yayoi_imports, the old books'). CREATE … IF NOT EXISTS only: an
// earlier image opens the file as before.
// The tables of the import from 弥生 (the keys of 弥生's journals, the imports) come with it (P1y-3).

export const YAYOI_LEDGER_SCHEMA = `
CREATE TABLE IF NOT EXISTS yayoi_ledger_exports(
  id TEXT PRIMARY KEY,
  at TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  fiscal_year INTEGER NOT NULL,
  journals INTEGER NOT NULL,
  date_from TEXT,
  date_to TEXT,
  csv BLOB NOT NULL
);
CREATE TABLE IF NOT EXISTS yayoi_ledger_halves(
  tx_id TEXT NOT NULL,
  half TEXT NOT NULL,
  piece TEXT NOT NULL,
  how TEXT NOT NULL,
  ref TEXT NOT NULL,
  digest TEXT NOT NULL,
  at TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  PRIMARY KEY(tx_id, half)
);
CREATE INDEX IF NOT EXISTS yayoi_ledger_halves_ref ON yayoi_ledger_halves(ref);
CREATE TABLE IF NOT EXISTS yayoi_ledger_fixes(
  subject TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  digest TEXT NOT NULL,
  at TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  PRIMARY KEY(subject, subject_id)
);
`;

// - yayoi_ledger_exports: a file sent to 弥生 (kept, to save again), its year (of the 弥生 journals' days) and count.
// - yayoi_ledger_halves: a half of a transaction that 弥生 has: half accrual・payment (収入・支出) or whole (移動・付け替え);
//   piece is how it went (both: one journal for both halves; accrual・payment・whole: that one); how 'exported' with ref
//   the export's id; digest what was written (to see a change since). One row a half: a half is never sent twice.
// - yayoi_ledger_fixes: "fixed in 弥生 by hand" (subject half・tx・item・journal・categorized), with what 弥生 has now.

/** The tables, for the backup's counts and the check of the way back on the day of the switch. */
export const YAYOI_LEDGER_TABLES = ['yayoi_ledger_exports', 'yayoi_ledger_halves', 'yayoi_ledger_fixes'] as const;
