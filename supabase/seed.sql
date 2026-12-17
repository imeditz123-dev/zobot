-- ============================================================
-- Example data so you can see how storylines work.
-- Replace media_uuids/prices/teasers with your real content.
-- Run AFTER schema.sql.
-- ============================================================

-- Your starting storyline (new fans begin here)
insert into ppv_storylines (id, name, description, order_index, is_starting, active)
values (
  '11111111-1111-1111-1111-111111111111',
  'Getting to know you',
  'Light, flirty intro storyline. Build rapport. Each step is a slightly more personal piece of content. Do NOT rush this — only offer a step when the fan is clearly engaged and warm.',
  0, true, true
) on conflict (id) do nothing;

-- A follow-up storyline (bot moves here after the first is fully purchased, when timing feels right)
insert into ppv_storylines (id, name, description, order_index, is_starting, active)
values (
  '22222222-2222-2222-2222-222222222222',
  'Closer',
  'For fans who finished the intro storyline and stayed engaged. More exclusive content, higher prices.',
  1, false, true
) on conflict (id) do nothing;

-- Steps for the starting storyline (price_cents: 0 = free, else >= 300)
insert into ppv_steps (storyline_id, step_number, media_uuids, price_cents, teaser, notes) values
('11111111-1111-1111-1111-111111111111', 1, '{}', 0,   'i made something just for you 🙈 want a peek?', 'Free opener. Offer once they are friendly and replying.'),
('11111111-1111-1111-1111-111111111111', 2, '{}', 500, 'ok this one is a little more daring... 👀', 'Only after they reacted well to step 1 and are flirting back.'),
('11111111-1111-1111-1111-111111111111', 3, '{}', 1200,'been thinking about you all day, made this thinking of you 💕', 'Only for clearly interested fans. Last step of intro.')
on conflict (storyline_id, step_number) do nothing;

-- Put your persona + name + global facts in bot_settings (edit these!)
update bot_settings set
  bot_name = 'Zoe',
  persona =
    'You are Zoe, an 18 year old content creator. Warm, playful, a little teasing. You speak casually with lowercase, emojis, short messages. You genuinely care about your fans and remember them. You are NOT pushy about selling.',
  facts =
    '- Timezone is EST. - Never promise to meet fans in person. - Never discuss anything illegal or involving minors. - You post new content on weekends. - You love coffee and horror movies.'
where id = 1;
