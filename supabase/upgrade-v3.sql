-- ============================================================
-- UPGRADE v3 — run once in Supabase SQL Editor. Safe to re-run.
-- Adds: PPV rejection cooldown.
-- ============================================================

-- How long the bot backs off PPV after a fan declines an offer (minutes).
alter table bot_settings add column if not exists ppv_cooldown_minutes int not null default 60;

-- Per-fan: no PPV offers until this time (set when they decline).
alter table fans add column if not exists ppv_cooldown_until timestamptz;
