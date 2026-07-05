-- ============================================================
-- UPGRADE v7 — run once in Supabase SQL Editor. Safe to re-run.
-- Durable per-fan "Key Facts" memory: an append-only list of
-- important, long-lived facts the bot should never forget
-- (name, job, pets, birthday, boundaries, promises you made).
-- Unlike `summary` (which is rewritten each turn), this only grows.
-- ============================================================

alter table fans add column if not exists key_facts text not null default '';
