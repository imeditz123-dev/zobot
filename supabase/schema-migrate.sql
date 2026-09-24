-- ============================================================
-- Fanvue AI Chatbot — Supabase schema (memory + control state)
-- Run this in Supabase: SQL Editor -> New query -> paste -> Run
-- ============================================================

-- 1) GLOBAL CONTROL PANEL --------------------------------------
-- One row. This is your master switchboard. Flip values in the
-- Supabase Table Editor anytime; the bot reads it every cycle.
create table if not exists bot_settings (
  id              int primary key default 1,
  bot_name        text    not null default 'Bot',            -- the name your bot goes by
  master_enabled  boolean not null default false,           -- master kill switch (false = bot fully off)
  deployment_mode text    not null default 'whitelist',      -- 'whitelist' = only fans with bot_enabled=true | 'all' = every fan
  takeover_minutes int    not null default 10,               -- how long to pause a chat after YOU type in it
  reply_min_seconds int   not null default 5,                -- min per-message typing delay
  reply_max_seconds int   not null default 15,               -- max per-message typing delay
  view_delay_max_seconds int not null default 20,            -- random delay before "seeing" a new message
  emoji_frequency int     not null default 10,               -- ~1 message in N carries emojis
  multi_message_enabled boolean not null default true,       -- allow occasional 2-message replies
  thinking_mode   boolean not null default true,             -- AI decides which progression a fan gets
  new_progression_buffer_minutes int not null default 1440,  -- gap (min) after FINISHING a whole progression before the next (24h)
  opener_enabled  boolean not null default true,             -- send a follow-up opener to brand-new fans
  opener_text     text    not null default 'hiii whats ur name?',
  opener_delay_seconds int not null default 60,              -- how long after the automated welcome to send it
  ppv_cooldown_minutes int not null default 60,              -- back-off after a fan declines a PPV offer
  price_flex_pct  int not null default 15,                   -- max % the AI may nudge a suggested PPV price up/down
  persona         text    not null default '',               -- your creator persona / voice
  style_guide     text    not null default '',               -- AUTO-GENERATED from your past chats (how YOU talk)
  facts           text    not null default '',               -- global facts the bot should always know (your boundaries, schedule, do/don'ts)
  training_profile jsonb  default '{}'::jsonb,               -- draft auto-analysis sections (editable before training)
  trained_at      timestamptz,                               -- when "Train bot" was last applied
  last_cycle_at   timestamptz,                               -- heartbeat: last time the loop ran
  last_cycle_stats jsonb default '{}'::jsonb,                -- {chats, replies, ppv} from the last cycle
  last_synced_at  timestamptz,                               -- last message sync
  last_vault_synced_at timestamptz,                          -- last vault sync
  updated_at      timestamptz not null default now(),
  constraint single_row check (id = 1)
);
insert into bot_settings (id) values (1) on conflict (id) do nothing;

-- 2) FANS ------------------------------------------------------
-- One row per fan (keyed by Fanvue userUuid). Holds memory + per-fan state.
create table if not exists fans (
  uuid                 text primary key,                     -- Fanvue userUuid
  display_name         text,                                 -- Fanvue handle/display name
  known_name           text,                                 -- their ACTUAL name once they tell the bot
  opener_sent          boolean not null default false,       -- did we send the new-fan opener yet
  next_progression_allowed_at timestamptz,                   -- buffer before starting the next progression
  status               text not null default 'active',       -- 'active' | 'paused' (per-fan manual pause)
  bot_enabled          boolean not null default false,       -- TEST MODE toggle: in 'whitelist' mode only true fans get the bot
  human_takeover_until timestamptz,                          -- if in the future, bot stays silent for this fan
  relationship_stage   text not null default 'new',          -- new | warming | engaged | loyal
  interest_level       int  not null default 0,              -- 0-10, how warm they are toward buying right now
  total_spend_cents    int  not null default 0,
  interests            text default '',                      -- what this fan is into (kinks, hobbies, topics) — bot memory
  summary              text default '',                      -- rolling memory: who they are, likes, boundaries, inside jokes
  key_facts            text not null default '',             -- APPEND-ONLY durable facts (name, job, pets, promises) — never forgotten
  current_storyline_id uuid,                                 -- which PPV storyline they're on
  current_step         int  not null default 0,              -- 0 = not started; 1..N = furthest step reached
  messages_since_last_step int not null default 0,           -- buffer counter for progression pacing
  msgs_since_emoji     int not null default 0,               -- bot messages since last emoji (exact pacing)
  ppv_cooldown_until   timestamptz,                          -- no PPV offers until this time (set on decline)
  last_fan_message_uuid text,                                -- newest fan message we've already handled
  last_seen_at         timestamptz,
  created_at           timestamptz not null default now()
);

-- 3) MESSAGE HISTORY (memory) ----------------------------------
create table if not exists messages (
  id                int generated by default as identity primary key,
  fan_uuid          text not null references fans(uuid) on delete cascade,
  role              text not null,                            -- 'fan' | 'bot' | 'creator' (creator = a human typed it)
  content           text,
  media_uuids       text[] default '{}',                      -- media attached (for PPV dedup)
  purchased         boolean default false,                    -- was this paid message purchased
  ppv_price_cents   int,                                      -- price if it was a PPV
  fanvue_message_uuid text,                                   -- so we never double-count our own sends
  created_at        timestamptz not null default now()
);
create index if not exists idx_messages_fan on messages(fan_uuid, created_at desc);
-- dedupe so re-scraping the same chat history doesn't create duplicates.
-- (plain unique index, not partial — NULLs are already distinct in Postgres, and a
--  partial index can't satisfy upsert ON CONFLICT inference.)
create unique index if not exists uq_messages_fvuuid on messages(fanvue_message_uuid);

-- 4) PPV STORYLINES --------------------------------------------
-- A storyline is an ordered sequence of paid content "steps" you drip-feed.
create table if not exists ppv_storylines (
  id           uuid primary key default gen_random_uuid(),
  name         text not null,
  description  text,                                          -- context for the AI: what this storyline is about / vibe
  order_index  int  not null default 0,                       -- storylines progress in this order
  tier         text not null default 'new',                   -- 'new' | 'experienced' | 'vip'
  is_starting  boolean not null default false,                -- the storyline new fans begin with
  active       boolean not null default true,
  created_at   timestamptz not null default now()
);

-- 5) PPV STEPS -------------------------------------------------
create table if not exists ppv_steps (
  id            uuid primary key default gen_random_uuid(),
  storyline_id  uuid not null references ppv_storylines(id) on delete cascade,
  step_number   int not null,                                 -- 1,2,3...
  media_uuids   text[] not null default '{}',                 -- Fanvue media UUIDs to attach
  price_cents   int not null default 0,                       -- 0 = free; otherwise min 300 per Fanvue
  teaser        text,                                         -- suggested text sent with the step (AI may adapt it)
  notes         text,                                         -- guidance for the AI on when this fits
  buffer_messages int not null default 3,                     -- fan messages required after previous step before offering this one
  unique (storyline_id, step_number)
);

-- Vault media synced from Fanvue
create table if not exists vault_media (
  uuid        text primary key,
  folder_name text,
  media_type  text,                        -- image | video
  title       text,                        -- filename (Fanvue "name")
  description text,                         -- AI description of what's in the media
  tags        text[] default '{}',         -- content tags
  is_nsfw     boolean default false,
  recommended_price_cents int,             -- Fanvue's suggested price, if any
  preview_url text,                         -- usually null (Fanvue exposes no thumbnail URL)
  synced_at   timestamptz not null default now()
);

-- 6) PER-FAN PPV PROGRESS --------------------------------------
create table if not exists fan_ppv_progress (
  id            int generated by default as identity primary key,
  fan_uuid      text not null references fans(uuid) on delete cascade,
  step_id       uuid not null references ppv_steps(id) on delete cascade,
  status        text not null default 'sent',                 -- 'sent' | 'purchased' | 'skipped'
  price_cents   int,
  fanvue_message_uuid text,
  sent_at       timestamptz not null default now(),
  purchased_at  timestamptz,
  unique (fan_uuid, step_id)
);
create index if not exists idx_progress_fan on fan_ppv_progress(fan_uuid);

-- 7) FANVUE OAUTH TOKENS ---------------------------------------
-- One row. Holds the OAuth tokens after you connect your Fanvue account.
create table if not exists fanvue_auth (
  id            int primary key default 1,
  access_token  text,
  refresh_token text,
  scope         text,
  expires_at    timestamptz,            -- when the access_token expires
  connected_at  timestamptz,
  account_label text,                   -- e.g. your Fanvue handle, for display
  constraint single_auth_row check (id = 1)
);
insert into fanvue_auth (id) values (1) on conflict (id) do nothing;

-- 8) REALTIME ---------------------------------------------------
-- Lets the dashboard receive live updates the instant a message is logged.
alter publication supabase_realtime add table messages;
alter publication supabase_realtime add table fans;

