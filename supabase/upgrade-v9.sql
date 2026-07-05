-- ============================================================
-- UPGRADE v9 — run once in Supabase SQL Editor. Safe to re-run.
-- Exact emoji pacing: tracks messages since the bot's last emoji
-- per fan, so emojis appear at most once every N messages and
-- never in consecutive messages.
-- ============================================================

alter table fans add column if not exists msgs_since_emoji int not null default 0;
