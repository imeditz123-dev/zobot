-- ============================================================
-- UPGRADE v11 — run once in Supabase SQL Editor. Safe to re-run.
-- Bot heartbeat: the loop stamps this every cycle so the dashboard
-- can show whether the bot is actually running.
-- ============================================================

alter table bot_settings add column if not exists last_cycle_at timestamptz;
alter table bot_settings add column if not exists last_cycle_stats jsonb default '{}'::jsonb;
