-- ============================================================
-- UPGRADE v6 — run once in Supabase SQL Editor. Safe to re-run.
-- Store media + purchase info on synced messages so the bot can
-- recognize PPV content you already sent/sold manually and never
-- re-send it after the bot goes live.
-- ============================================================

alter table messages add column if not exists media_uuids text[] default '{}';
alter table messages add column if not exists purchased boolean default false;
alter table messages add column if not exists ppv_price_cents int;

create index if not exists idx_messages_media on messages using gin (media_uuids);
