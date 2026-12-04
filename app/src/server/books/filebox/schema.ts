// The box of 証憑 (2026-12-04) in books.sqlite3. The file itself is a receipt (receipts, owner 'box' while it waits);
// this row keeps its number and what a person wrote about it. What it is attached to is read from the receipt's owner,
// never copied here, so a journal turned into a transaction (the switch to 版 '2') moves with its receipt.
// thumb: a small picture (about 480px) the phone made when the file was put in, for the list; a phone's photo is a
// few MB: twelve of them took 14 seconds (17 MB) to show the list's first screen on a 10 Mbps line (2026-12-04,
// measured on the demo). None for a PDF.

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
  thumb BLOB,
  thumb_type TEXT,
  origin_ref TEXT,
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
