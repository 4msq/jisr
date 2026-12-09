-- Continuous Self-Learning Engine: Procedural Skills & Execution Lessons
CREATE TABLE IF NOT EXISTS learned_procedures (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  slug TEXT NOT NULL,
  trigger_phrase TEXT NOT NULL,
  summary_ar TEXT NOT NULL,
  steps_json TEXT NOT NULL,
  success_count INTEGER NOT NULL DEFAULT 1,
  fail_count INTEGER NOT NULL DEFAULT 0,
  avg_duration_ms INTEGER NOT NULL DEFAULT 0,
  last_used_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(account_id, slug)
);

CREATE INDEX IF NOT EXISTS idx_learned_proc_acc ON learned_procedures(account_id, success_count DESC, last_used_at DESC);

CREATE TABLE IF NOT EXISTS execution_lessons (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  context_key TEXT NOT NULL,
  lesson_ar TEXT NOT NULL,
  hit_count INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL,
  UNIQUE(account_id, tool_name, context_key)
);

CREATE INDEX IF NOT EXISTS idx_exec_lessons_acc ON execution_lessons(account_id, updated_at DESC);
