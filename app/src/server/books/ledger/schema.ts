// The single-entry book's tables (単式の帳簿, 2026-12-03), added beside the double-entry ones in books.sqlite3. Every
// table is CREATE TABLE IF NOT EXISTS and the file's version is not raised: an older image of the app does not read
// them and still opens the books (要件 §3-3). The old journals and lines stay as they are.
// The design: _目録/設計/会計機能の拡張_20261203/書き込み口の形_v1.md §2.

export const LEDGER_SCHEMA = `
CREATE TABLE IF NOT EXISTS ledger_tx(
  id TEXT PRIMARY KEY,
  fiscal_year INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  ord INTEGER NOT NULL UNIQUE,
  client_token TEXT UNIQUE,
  kind TEXT NOT NULL,
  date TEXT NOT NULL,
  accrual_date TEXT NOT NULL,
  amount_yen INTEGER NOT NULL,
  account_id TEXT,
  to_account_id TEXT,
  category_id TEXT,
  to_category_id TEXT,
  counterparty TEXT NOT NULL,
  memo TEXT NOT NULL,
  department TEXT NOT NULL,
  source TEXT NOT NULL,
  source_ref TEXT,
  item_id TEXT,
  voided INTEGER NOT NULL DEFAULT 0,
  void_reason TEXT NOT NULL DEFAULT '',
  voided_at TEXT,
  voided_by TEXT,
  version INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS ledger_tx_number ON ledger_tx(fiscal_year, seq);
CREATE UNIQUE INDEX IF NOT EXISTS ledger_tx_source ON ledger_tx(source, source_ref) WHERE source_ref IS NOT NULL AND voided=0;
CREATE INDEX IF NOT EXISTS ledger_tx_date ON ledger_tx(date, ord);
CREATE INDEX IF NOT EXISTS ledger_tx_accrual ON ledger_tx(fiscal_year, accrual_date);
CREATE INDEX IF NOT EXISTS ledger_tx_item ON ledger_tx(item_id);
CREATE TABLE IF NOT EXISTS ledger_items(
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  owner TEXT NOT NULL,
  owner_ref TEXT NOT NULL,
  fiscal_year INTEGER NOT NULL,
  accrual_date TEXT NOT NULL,
  due_date TEXT,
  amount_yen INTEGER NOT NULL,
  category_id TEXT NOT NULL,
  counterparty TEXT NOT NULL,
  memo TEXT NOT NULL,
  department TEXT NOT NULL,
  voided INTEGER NOT NULL DEFAULT 0,
  void_reason TEXT NOT NULL DEFAULT '',
  voided_at TEXT,
  voided_by TEXT,
  version INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS ledger_items_owner ON ledger_items(owner, owner_ref) WHERE voided=0;
CREATE TABLE IF NOT EXISTS ledger_line_links(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  line_key TEXT NOT NULL,
  line_kind TEXT NOT NULL,
  line_id TEXT NOT NULL,
  account_id TEXT,
  line_date TEXT NOT NULL,
  direction TEXT NOT NULL,
  line_amount_yen INTEGER NOT NULL,
  tx_id TEXT,
  note TEXT NOT NULL DEFAULT '',
  linked_at TEXT NOT NULL,
  linked_by TEXT NOT NULL,
  unlinked_at TEXT,
  unlinked_by TEXT,
  unlink_reason TEXT NOT NULL DEFAULT ''
);
CREATE UNIQUE INDEX IF NOT EXISTS ledger_line_links_tx ON ledger_line_links(tx_id) WHERE unlinked_at IS NULL AND tx_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ledger_line_links_key ON ledger_line_links(line_key, unlinked_at);
CREATE INDEX IF NOT EXISTS ledger_line_links_line ON ledger_line_links(line_kind, line_id, unlinked_at);
CREATE TABLE IF NOT EXISTS ledger_openings(
  account_id TEXT PRIMARY KEY,
  on_date TEXT NOT NULL,
  amount_yen INTEGER NOT NULL,
  version INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ledger_revisions(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  subject TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  at TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  action TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  before_json TEXT,
  after_json TEXT
);
CREATE INDEX IF NOT EXISTS ledger_revisions_subject ON ledger_revisions(subject, subject_id, id);
CREATE INDEX IF NOT EXISTS ledger_revisions_at ON ledger_revisions(at);
`;

/** The tables, for the backup's counts (P0a's list) and the tests. */
export const LEDGER_TABLES = ['ledger_tx', 'ledger_items', 'ledger_line_links', 'ledger_openings', 'ledger_revisions'] as const;
