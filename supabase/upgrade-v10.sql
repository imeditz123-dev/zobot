-- ============================================================
-- UPGRADE v10 — run once in Supabase SQL Editor. Safe to re-run.
-- Dynamic (suggested) pricing: the AI may nudge a paid step's price
-- up/down by at most this percent based on how likely a fan is to buy.
-- Set to 0 to make prices fixed.
-- ============================================================

alter table bot_settings add column if not exists price_flex_pct int not null default 15;
