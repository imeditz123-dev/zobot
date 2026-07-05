-- ============================================================
-- UPGRADE v5 — run once in Supabase SQL Editor. Safe to re-run.
-- Emoji control, human typing, new-fan opener, thinking mode,
-- multi-message, progression cooldown, known name.
-- ============================================================

-- Emoji frequency: roughly 1 message in N carries emojis (higher = fewer emojis).
alter table bot_settings add column if not exists emoji_frequency int not null default 10;

-- Thinking mode: let the AI assign which progression a fan gets, based on
-- spend + engagement, instead of only the fixed "starting" progression.
alter table bot_settings add column if not exists thinking_mode boolean not null default true;

-- Minimum gap (minutes) between finishing one progression and starting the next.
alter table bot_settings add column if not exists new_progression_buffer_minutes int not null default 60;

-- New-fan opener follow-up (sent shortly after Fanvue's automated welcome).
alter table bot_settings add column if not exists opener_enabled boolean not null default true;
alter table bot_settings add column if not exists opener_text text not null default 'hiii whats ur name?';
alter table bot_settings add column if not exists opener_delay_seconds int not null default 60;

-- Multi-message: allow the bot to occasionally split a reply into 2 short texts.
alter table bot_settings add column if not exists multi_message_enabled boolean not null default true;

-- Human typing simulation timings.
alter table bot_settings add column if not exists view_delay_max_seconds int not null default 20;
-- reply_min_seconds / reply_max_seconds already exist — repurpose as per-message typing time.
update bot_settings set reply_min_seconds = 20, reply_max_seconds = 40 where id = 1;

-- Per-fan additions
alter table fans add column if not exists known_name text;                      -- their actual name once learned
alter table fans add column if not exists opener_sent boolean not null default false;
alter table fans add column if not exists next_progression_allowed_at timestamptz; -- buffer after finishing a progression
