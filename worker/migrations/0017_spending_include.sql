-- Duesy — migration 0017: choose which groups count in My spending (Dec 2026)
--
-- Per person, per group: whether this group's expenses count towards the
-- member's My spending screen and Home card. Default 1 (included), so
-- existing and new groups count until the person turns one off. Only
-- affects that person's own view; budgets and balances are unaffected.
-- Apply BEFORE the code that reads include_in_spending goes live.
ALTER TABLE group_members ADD COLUMN include_in_spending INTEGER NOT NULL DEFAULT 1;
