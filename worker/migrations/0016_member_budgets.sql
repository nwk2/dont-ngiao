-- Duesy — migration 0016: personal budgets (Dec 2026)
--
-- One private budget per group member, covering that member's SHARE of
-- the group's expenses. kind 'total' = one amount for everything in the
-- group (end_date optional; with it the app derives a daily allowance);
-- kind 'monthly' = resets on the 1st. alert_pct NULL = notifications off.
-- alerts_sent is a small JSON object ({period, warn, over, lastAt}) so a
-- warning or over-budget push fires once per period, at most once a day.
-- Only the member themselves can read or change their budget.
-- Apply BEFORE the code that reads/writes member_budgets goes live.
CREATE TABLE IF NOT EXISTS member_budgets (
  id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  member_id TEXT NOT NULL UNIQUE REFERENCES group_members(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('total', 'monthly')),
  amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
  currency TEXT NOT NULL,
  end_date TEXT,
  alert_pct INTEGER,
  alerts_sent TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_member_budgets_group ON member_budgets(group_id);
