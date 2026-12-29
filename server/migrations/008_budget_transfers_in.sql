-- 008_budget_transfers_in.sql: Track incoming transfers & deposits automatically per wallet

CREATE TABLE IF NOT EXISTS budget_incomes (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  wallet_id TEXT REFERENCES budget_wallets(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  amount REAL NOT NULL,
  source TEXT NOT NULL DEFAULT 'transfer_in',
  date_iso TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_budget_incomes_account_date
  ON budget_incomes(account_id, date_iso DESC, created_at DESC);
