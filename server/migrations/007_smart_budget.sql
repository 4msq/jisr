-- 007_smart_budget.sql: Smart 1/3 Salary, Daily Rollover Budget, Multi-Wallet Tracker & Unnecessary-Spend Audit

CREATE TABLE IF NOT EXISTS budget_configs (
  account_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  monthly_salary REAL NOT NULL DEFAULT 0,
  currency TEXT NOT NULL DEFAULT 'ر.س',
  cycle_start_day INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS budget_wallets (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'bank' CHECK(kind IN ('bank', 'digital', 'cash', 'card', 'investment')),
  balance REAL NOT NULL DEFAULT 0,
  color TEXT NOT NULL DEFAULT '#0ea5e9',
  icon TEXT NOT NULL DEFAULT 'wallet',
  is_default INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_budget_wallets_account
  ON budget_wallets(account_id, is_default DESC, created_at ASC);

CREATE TABLE IF NOT EXISTS budget_obligations (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  amount REAL NOT NULL DEFAULT 0,
  category TEXT NOT NULL DEFAULT 'التزامات',
  wallet_id TEXT REFERENCES budget_wallets(id) ON DELETE SET NULL,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_budget_obligations_account
  ON budget_obligations(account_id, created_at DESC);

CREATE TABLE IF NOT EXISTS budget_expenses (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  wallet_id TEXT REFERENCES budget_wallets(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  amount REAL NOT NULL,
  category TEXT NOT NULL DEFAULT 'عام',
  necessity TEXT NOT NULL DEFAULT 'optional' CHECK(necessity IN ('essential', 'optional', 'unnecessary')),
  date_iso TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  ai_flag INTEGER NOT NULL DEFAULT 0,
  ai_reason TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_budget_expenses_account_date
  ON budget_expenses(account_id, date_iso DESC, created_at DESC);
