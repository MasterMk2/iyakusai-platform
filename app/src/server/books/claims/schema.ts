// The claims' table (立替精算) in books.sqlite3, moved here from store.ts unchanged (2026-12-03, P0a). BooksStore runs it
// when it opens the file (tables.ts), so the table is there for the years, the backup and the spreadsheet even before
// anything reads a claim. A column added later goes in as "ALTER TABLE … ADD COLUMN" only when it is missing.

export const CLAIMS_SCHEMA = `
CREATE TABLE IF NOT EXISTS claims(
  id TEXT PRIMARY KEY,
  seq INTEGER NOT NULL,
  client_token TEXT UNIQUE,
  fiscal_year INTEGER NOT NULL,
  claimant_id TEXT NOT NULL,
  claimant_name TEXT NOT NULL,
  spent_on TEXT NOT NULL,
  amount_yen INTEGER NOT NULL,
  payee TEXT NOT NULL,
  purpose TEXT NOT NULL,
  department TEXT NOT NULL,
  account_id TEXT,
  preapproval TEXT NOT NULL,
  state TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  accrual_journal_id TEXT,
  payment_journal_id TEXT,
  approved_at TEXT,
  approved_by TEXT,
  paid_on TEXT,
  paid_from TEXT,
  version INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS claims_seq ON claims(fiscal_year, seq);
CREATE INDEX IF NOT EXISTS claims_claimant ON claims(claimant_id);
`;
