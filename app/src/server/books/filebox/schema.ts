// The box of 証憑 (2026-12-04) in books.sqlite3. The file itself is a receipt (receipts, owner 'box' while it waits);
// this row keeps its number and what a person wrote about it. What it is attached to is read from the receipt's owner,
// never copied here, so a journal turned into a transaction (the switch to 版 '2') moves with its receipt.

export const FILEBOX_SCHEMA = `
CREATE TABLE IF NOT EXISTS filebox_items(
  id TEXT PRIMARY KEY,
  no INTEGER NOT NULL UNIQUE,
  receipt_id TEXT NOT NULL UNIQUE,
  kind TEXT,
  doc_date TEXT,
  amount_yen INTEGER,
  partner TEXT NOT NULL DEFAULT '',
  memo TEXT NOT NULL DEFAULT '',
  ignored_at TEXT,
  ignored_by TEXT,
  version INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL
);
`;

export const FILEBOX_TABLES = ['filebox_items'] as const;
