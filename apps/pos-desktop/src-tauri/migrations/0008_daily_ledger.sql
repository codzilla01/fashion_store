-- The day's ledger, the day closing, and physical stock counts.
--
-- Until now the shop could take a sale, a return and a backup, but a cashier
-- had no answer to the two questions every shop asks at the end of the day:
--
--   * what came in and what went out today?
--   * does the money in the drawer match what the books say?
--
-- The tables below answer both without ever rewriting history:
--
--   * `daily_ledger_entries` is an append-only journal. One row is written in
--     the same transaction as the business event it describes, so a sale can
--     never exist without its ledger line and a ledger line can never exist
--     without the sale. Each row carries the cash it moved (signed) and the
--     value of the document, plus a hash chain over the branch's history so a
--     row that is changed or removed stops matching.
--   * `daily_closings` records the moment the owner counted the drawer. The
--     expected cash is recomputed from the ledger at close time and stored
--     next to the counted amount, so a variance stays visible forever instead
--     of being corrected away.
--   * `stock_counts` already existed but nothing wrote to it. A count session
--     now posts its differences as ordinary movements, and a posted session is
--     immutable, exactly like an invoice.

CREATE TABLE IF NOT EXISTS daily_ledger_entries (
  id TEXT PRIMARY KEY,
  branch_id TEXT NOT NULL REFERENCES branches(id),
  -- Local calendar day (YYYY-MM-DD) the entry belongs to. Storing it makes a
  -- day cheap to read and keeps the closing stable when the machine timezone
  -- changes later.
  day TEXT NOT NULL CHECK(length(day) = 10),
  entry_type TEXT NOT NULL CHECK(entry_type IN (
    'SALE','RETURN','EXCHANGE','CASH_IN','CASH_OUT','STOCK_COUNT',
    'BACKUP_CREATED','BACKUP_RESTORED','IMPORT_COMMITTED','GOODS_RECEIPT','DAY_CLOSE'
  )),
  reference TEXT,
  document_total_minor INTEGER NOT NULL DEFAULT 0 CHECK(document_total_minor >= 0),
  tax_minor INTEGER NOT NULL DEFAULT 0 CHECK(tax_minor >= 0),
  -- Signed: a sale that took cash raises the drawer, a cash refund lowers it.
  cash_effect_minor INTEGER NOT NULL DEFAULT 0,
  actor_user_id TEXT REFERENCES users(id),
  details_json TEXT NOT NULL DEFAULT '{}',
  idempotency_key TEXT,
  occurred_at TEXT NOT NULL,
  previous_hash TEXT,
  event_hash TEXT NOT NULL,
  UNIQUE(branch_id, id)
);
CREATE INDEX IF NOT EXISTS idx_ledger_day ON daily_ledger_entries(branch_id, day, occurred_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_ledger_idempotency
  ON daily_ledger_entries(branch_id, idempotency_key);

CREATE TRIGGER IF NOT EXISTS daily_ledger_no_update
BEFORE UPDATE ON daily_ledger_entries
BEGIN SELECT RAISE(ABORT, 'the daily ledger is append-only'); END;
CREATE TRIGGER IF NOT EXISTS daily_ledger_no_delete
BEFORE DELETE ON daily_ledger_entries
BEGIN SELECT RAISE(ABORT, 'the daily ledger is append-only'); END;

CREATE TABLE IF NOT EXISTS daily_closings (
  id TEXT PRIMARY KEY,
  branch_id TEXT NOT NULL REFERENCES branches(id),
  day TEXT NOT NULL CHECK(length(day) = 10),
  closed_by TEXT NOT NULL REFERENCES users(id),
  closed_at TEXT NOT NULL,
  invoice_count INTEGER NOT NULL CHECK(invoice_count >= 0),
  gross_minor INTEGER NOT NULL CHECK(gross_minor >= 0),
  tax_minor INTEGER NOT NULL CHECK(tax_minor >= 0),
  returns_minor INTEGER NOT NULL CHECK(returns_minor >= 0),
  net_minor INTEGER NOT NULL,
  expected_cash_minor INTEGER NOT NULL,
  counted_cash_minor INTEGER NOT NULL,
  variance_minor INTEGER NOT NULL,
  -- The tail of the day's hash chain at the moment of closing: if a row of
  -- that day were ever rewritten, the closing would no longer point at it.
  ledger_head_hash TEXT NOT NULL,
  notes TEXT,
  UNIQUE(branch_id, day),
  UNIQUE(branch_id, id)
);
CREATE INDEX IF NOT EXISTS idx_closings_day ON daily_closings(branch_id, day, closed_at);

CREATE TRIGGER IF NOT EXISTS daily_closings_no_update
BEFORE UPDATE ON daily_closings
BEGIN SELECT RAISE(ABORT, 'a closed day is never rewritten'); END;
CREATE TRIGGER IF NOT EXISTS daily_closings_no_delete
BEFORE DELETE ON daily_closings
BEGIN SELECT RAISE(ABORT, 'a closed day is never deleted'); END;

-- A count session is submitted with a client key so a double click cannot
-- create two sessions (and two sets of movements) for the same count.
ALTER TABLE stock_counts ADD COLUMN client_request_key TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_stock_counts_request
  ON stock_counts(branch_id, client_request_key);

CREATE TRIGGER IF NOT EXISTS stock_counts_posted_are_immutable
BEFORE UPDATE ON stock_counts
WHEN OLD.status = 'POSTED'
BEGIN SELECT RAISE(ABORT, 'a posted stock count is immutable'); END;
CREATE TRIGGER IF NOT EXISTS stock_counts_no_delete
BEFORE DELETE ON stock_counts
BEGIN SELECT RAISE(ABORT, 'stock counts are never deleted'); END;
CREATE TRIGGER IF NOT EXISTS stock_count_lines_no_update
BEFORE UPDATE ON stock_count_lines
BEGIN SELECT RAISE(ABORT, 'stock count lines are immutable'); END;
CREATE TRIGGER IF NOT EXISTS stock_count_lines_no_delete
BEFORE DELETE ON stock_count_lines
BEGIN SELECT RAISE(ABORT, 'stock count lines are immutable'); END;

-- Reading the day is a cashier capability (it is their own till), while
-- moving cash and closing the day belong to a manager or the owner.
INSERT OR IGNORE INTO permissions(code, description) VALUES
  ('ledger.read', 'Read the daily cash and activity ledger'),
  ('cash.manage', 'Record petty cash movements and close the day');

INSERT OR IGNORE INTO role_permissions(role_code, permission_code) VALUES
  ('cashier', 'ledger.read'),
  ('manager', 'ledger.read'),
  ('owner', 'ledger.read'),
  ('manager', 'cash.manage'),
  ('owner', 'cash.manage');

-- A redemption is paid with points, so it is written in the same statement
-- that completes the sale. The key is therefore derived from the invoice and
-- the points spent: the same invoice cannot spend the same points twice, and a
-- genuine retry finds the row it already wrote.
CREATE INDEX IF NOT EXISTS idx_loyalty_ledger_invoice
  ON loyalty_ledger(branch_id, invoice_id, event_type);
