-- Universal Clipboard, Long-Term Personal Memory, Smart PC Alerts, and iOS Shortcuts API Key

CREATE TABLE IF NOT EXISTS clipboard_entries (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  source_device_id TEXT NOT NULL,
  source_device_name TEXT NOT NULL,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('phone', 'desktop')),
  text TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_clipboard_account_created
  ON clipboard_entries(account_id, created_at DESC);

CREATE TABLE IF NOT EXISTS assistant_memories (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'general',
  key_slug TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(account_id, key_slug),
  FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_memories_account_updated
  ON assistant_memories(account_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS pc_alerts (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  desktop_id TEXT NOT NULL,
  desktop_name TEXT NOT NULL,
  kind TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'info',
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  read_at TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_pc_alerts_account_created
  ON pc_alerts(account_id, created_at DESC);

CREATE TABLE IF NOT EXISTS shortcut_tokens (
  account_id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  token_plain TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
);
