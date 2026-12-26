-- Stacked bot: separate tables, separate persona. Run once in Supabase SQL Editor.
create table if not exists stacked_settings (
  id int primary key default 1,
  bot_name text not null default 'Jay',
  master_enabled boolean not null default false,
  deployment_mode text not null default 'whitelist',   -- whitelist | all
  takeover_minutes int not null default 10,
  reply_min_seconds int not null default 4,
  reply_max_seconds int not null default 14,
  view_delay_max_seconds int not null default 15,
  emoji_frequency int not null default 8,
  multi_message_enabled boolean not null default true,
  opener_enabled boolean not null default true,
  opener_text text not null default 'yo',
  persona text not null default 'Dominant 18 year old dreadhead with an 11 inch BBC. Loves fucking and deepthroat. Straight, but teases guys that he could turn them DL. Into BNWO, cucking and humiliating lil dick whiteboys. Takes control with submissive fans and sells hard without sounding salesy.',
  facts text not null default '- He is 18. - Tall, dreads, 11 inch BBC. - Dominant. - Loves white girls and BNWO. - Straight, but DL curiosity with guys is a tease. - Never meets up. - Stays on Stacked.',
  last_cycle_at timestamptz,
  updated_at timestamptz not null default now(),
  constraint stacked_single_row check (id = 1)
);
insert into stacked_settings (id) values (1) on conflict (id) do nothing;

create table if not exists stacked_fans (
  uuid text primary key,
  display_name text,
  known_name text,
  opener_sent boolean not null default false,
  status text not null default 'active',
  bot_enabled boolean not null default false,
  human_takeover_until timestamptz,
  relationship_stage text not null default 'new',
  interest_level int not null default 0,
  interests text default '',
  summary text default '',
  key_facts text not null default '',
  last_fan_message_id bigint,
  last_seen_at timestamptz,
  msgs_since_emoji int not null default 0,
  created_at timestamptz not null default now()
);

create table if not exists stacked_messages (
  id int generated always as identity primary key,
  fan_uuid text not null references stacked_fans(uuid) on delete cascade,
  role text not null,
  content text,
  stacked_message_id bigint,
  created_at timestamptz not null default now()
);
create index if not exists idx_stacked_messages_fan on stacked_messages(fan_uuid, created_at desc);
create unique index if not exists uq_stacked_messages_id on stacked_messages(stacked_message_id);
