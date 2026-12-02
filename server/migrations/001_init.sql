-- 001_init.sql: Initial schema for Jisr (جسر)
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  timezone TEXT NOT NULL DEFAULT 'Asia/Riyadh',
  settings_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY,
  account_id TEXT REFERENCES accounts(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('phone', 'desktop')),
  name TEXT NOT NULL,
  public_key TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  last_seen_at TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_devices_account ON devices(account_id);
CREATE INDEX IF NOT EXISTS idx_devices_token_hash ON devices(token_hash);

CREATE TABLE IF NOT EXISTS pairing_sessions (
  id TEXT PRIMARY KEY,
  desktop_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  secret_hash TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('open', 'claimed', 'approved', 'rejected', 'expired')),
  phone_device_id TEXT,
  phone_public_key TEXT,
  phone_name TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pairing_sessions_desktop ON pairing_sessions(desktop_id);

CREATE TABLE IF NOT EXISTS pairings (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  phone_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  desktop_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  perm_view INTEGER NOT NULL DEFAULT 1,
  perm_control INTEGER NOT NULL DEFAULT 1,
  perm_files INTEGER NOT NULL DEFAULT 1,
  perm_unattended INTEGER NOT NULL DEFAULT 0,
  last_session_at TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(phone_id, desktop_id)
);
CREATE INDEX IF NOT EXISTS idx_pairings_account ON pairings(account_id);
CREATE INDEX IF NOT EXISTS idx_pairings_phone ON pairings(phone_id);
CREATE INDEX IF NOT EXISTS idx_pairings_desktop ON pairings(desktop_id);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  pairing_id TEXT NOT NULL REFERENCES pairings(id) ON DELETE CASCADE,
  purpose TEXT NOT NULL CHECK(purpose IN ('desktop', 'files')),
  started_at TEXT NOT NULL,
  ended_at TEXT,
  end_reason TEXT,
  connection_type TEXT
);
CREATE INDEX IF NOT EXISTS idx_sessions_pairing ON sessions(pairing_id);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL CHECK(kind IN ('appointment', 'flexible')),
  date TEXT NOT NULL,
  start_time TEXT,
  tz TEXT NOT NULL,
  duration_min INTEGER NOT NULL DEFAULT 30,
  priority INTEGER NOT NULL DEFAULT 1 CHECK(priority BETWEEN 0 AND 3),
  status TEXT NOT NULL DEFAULT 'todo' CHECK(status IN ('todo', 'done')),
  rrule TEXT,
  series_id TEXT,
  original_date TEXT,
  exdates_json TEXT NOT NULL DEFAULT '[]',
  reminder_json TEXT NOT NULL DEFAULT '{"type":"none","offsetMin":15}',
  version INTEGER NOT NULL DEFAULT 1,
  seq INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_tasks_account_seq ON tasks(account_id, seq);
CREATE INDEX IF NOT EXISTS idx_tasks_account_date ON tasks(account_id, date);
CREATE INDEX IF NOT EXISTS idx_tasks_series ON tasks(series_id);

CREATE TABLE IF NOT EXISTS counters (
  name TEXT PRIMARY KEY,
  value INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO counters (name, value) VALUES ('task_seq', 0);

CREATE TABLE IF NOT EXISTS sync_mutations (
  mutation_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  result_json TEXT NOT NULL,
  applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS assistant_messages (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK(role IN ('user', 'assistant')),
  text TEXT NOT NULL,
  cards_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_assistant_messages_account ON assistant_messages(account_id, created_at);

CREATE TABLE IF NOT EXISTS assistant_state (
  account_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  last_task_id TEXT,
  pending_json TEXT
);

CREATE TABLE IF NOT EXISTS assistant_actions (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  inverse_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  undone_at TEXT
);

CREATE TABLE IF NOT EXISTS phone_numbers (
  account_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  e164 TEXT NOT NULL,
  country TEXT NOT NULL,
  verified_at TEXT,
  consent_at TEXT,
  consent_version TEXT,
  test_call_at TEXT
);

CREATE TABLE IF NOT EXISTS call_settings (
  account_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  calls_enabled INTEGER NOT NULL DEFAULT 1,
  allow_anytime INTEGER NOT NULL DEFAULT 0,
  quiet_start TEXT NOT NULL DEFAULT '23:00',
  quiet_end TEXT NOT NULL DEFAULT '07:00',
  quiet_policy TEXT NOT NULL DEFAULT 'defer' CHECK(quiet_policy IN ('defer', 'notify', 'skip')),
  max_retries INTEGER NOT NULL DEFAULT 2,
  retry_interval_min INTEGER NOT NULL DEFAULT 3,
  privacy_mode INTEGER NOT NULL DEFAULT 0,
  fallback_push INTEGER NOT NULL DEFAULT 1,
  fallback_sms INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS call_jobs (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  task_id TEXT,
  occurrence_date TEXT,
  kind TEXT NOT NULL CHECK(kind IN ('reminder', 'test', 'direct', 'snooze', 'retry')),
  scheduled_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('scheduled', 'dialing', 'ringing', 'no_answer', 'failed', 'confirmed', 'snoozed', 'canceled', 'completed')),
  attempt INTEGER NOT NULL DEFAULT 1,
  parent_job_id TEXT,
  idempotency_key TEXT NOT NULL UNIQUE,
  provider TEXT NOT NULL,
  provider_call_id TEXT,
  message_text TEXT NOT NULL,
  last_error TEXT,
  locked_until TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_call_jobs_due ON call_jobs(status, scheduled_at);
CREATE INDEX IF NOT EXISTS idx_call_jobs_account ON call_jobs(account_id, created_at);
CREATE INDEX IF NOT EXISTS idx_call_jobs_task ON call_jobs(task_id);

CREATE TABLE IF NOT EXISTS call_events (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES call_jobs(id) ON DELETE CASCADE,
  provider_event_key TEXT NOT NULL UNIQUE,
  type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS push_subscriptions (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  endpoint TEXT NOT NULL UNIQUE,
  keys_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
