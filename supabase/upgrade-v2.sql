-- ============================================================
-- UPGRADE v2 — run this once in Supabase SQL Editor.
-- Adds: sync state, training profile, vault, tiered progressions.
-- Safe to re-run (all statements are IF NOT EXISTS / idempotent).
-- ============================================================

-- Sync + training state on the settings row
alter table bot_settings add column if not exists last_synced_at timestamptz;
alter table bot_settings add column if not exists last_vault_synced_at timestamptz;
alter table bot_settings add column if not exists training_profile jsonb default '{}'::jsonb; -- draft analysis sections (editable)
alter table bot_settings add column if not exists trained_at timestamptz;                     -- when "Train bot" was last applied

-- Buffer tracking per fan (messages since the last PPV step was sent)
alter table fans add column if not exists messages_since_last_step int not null default 0;

-- Vault media synced from Fanvue
create table if not exists vault_media (
  uuid        text primary key,          -- Fanvue media uuid
  folder_name text,
  media_type  text,                      -- image | video | ...
  preview_url text,
  synced_at   timestamptz not null default now()
);

-- Progression tiers + per-step controls
alter table ppv_storylines add column if not exists tier text not null default 'new';
  -- 'new' = new convos | 'experienced' = been through intro | 'vip' = top spenders
alter table ppv_steps add column if not exists buffer_messages int not null default 3;
  -- how many fan messages must pass after the previous step before this one can be offered

comment on column ppv_steps.teaser is 'Suggested text sent with the step — the AI may adapt it to the conversation.';
