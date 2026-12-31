-- 009_budget_mode.sql: Support live card-balance daily budget recalculation alongside salary thirds mode

ALTER TABLE budget_configs ADD COLUMN budget_mode TEXT NOT NULL DEFAULT 'wallets';
ALTER TABLE budget_configs ADD COLUMN apply_thirds_to_wallets INTEGER NOT NULL DEFAULT 0;
