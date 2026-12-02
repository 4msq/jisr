-- 002_downloads_hub.sql: Cross-device synced Downloads catalog & Assistant state extension

CREATE TABLE IF NOT EXISTS downloads_catalog (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  device_name TEXT NOT NULL,
  device_kind TEXT NOT NULL CHECK(device_kind IN ('phone', 'desktop')),
  name TEXT NOT NULL,
  mime TEXT NOT NULL DEFAULT 'application/octet-stream',
  size INTEGER NOT NULL DEFAULT 0,
  sha256 TEXT,
  source TEXT NOT NULL CHECK(source IN ('transfer', 'win_downloads', 'imported')),
  local_ref TEXT,
  completed_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_downloads_account_time ON downloads_catalog(account_id, completed_at DESC);
CREATE INDEX IF NOT EXISTS idx_downloads_device ON downloads_catalog(device_id);
CREATE INDEX IF NOT EXISTS idx_downloads_sha256 ON downloads_catalog(account_id, sha256);

ALTER TABLE assistant_state ADD COLUMN last_downloads_json TEXT;
