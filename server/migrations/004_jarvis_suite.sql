-- Jarvis Scenes, Auto-Lock & Camera Guard, Proactive Alert Actions, and Mail Drafts

CREATE TABLE IF NOT EXISTS jarvis_scenes (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  icon TEXT NOT NULL DEFAULT 'sparkles',
  description TEXT NOT NULL DEFAULT '',
  steps_json TEXT NOT NULL,
  is_builtin INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(account_id, slug),
  FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_jarvis_scenes_account
  ON jarvis_scenes(account_id, is_builtin DESC, updated_at DESC);

CREATE TABLE IF NOT EXISTS guard_settings (
  account_id TEXT PRIMARY KEY,
  armed INTEGER NOT NULL DEFAULT 0,
  auto_lock_on_disconnect INTEGER NOT NULL DEFAULT 0,
  disconnect_grace_sec INTEGER NOT NULL DEFAULT 15,
  capture_on_activity INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS guard_events (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  desktop_id TEXT NOT NULL,
  desktop_name TEXT NOT NULL,
  kind TEXT NOT NULL,
  message TEXT NOT NULL,
  image_data_url TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_guard_events_account_created
  ON guard_events(account_id, created_at DESC);

CREATE TABLE IF NOT EXISTS mail_drafts (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  to_addr TEXT NOT NULL,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  in_reply_to TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL,
  sent_at TEXT,
  FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
);

ALTER TABLE pc_alerts ADD COLUMN image_url TEXT;
ALTER TABLE pc_alerts ADD COLUMN action_json TEXT;
