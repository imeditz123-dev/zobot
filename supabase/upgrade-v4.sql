-- ============================================================
-- UPGRADE v4 — run once in Supabase SQL Editor. Safe to re-run.
-- Vault media details so the picker shows what each item is.
-- (Fanvue's API returns no thumbnail URL, but it DOES return a
--  filename, an AI content description, tags, and NSFW flag.)
-- ============================================================

alter table vault_media add column if not exists title text;             -- filename (Fanvue "name")
alter table vault_media add column if not exists description text;        -- AI description of the content
alter table vault_media add column if not exists tags text[] default '{}';
alter table vault_media add column if not exists is_nsfw boolean default false;
alter table vault_media add column if not exists recommended_price_cents int;
alter table vault_media add column if not exists media_count int;         -- (unused on media rows)
