-- ============================================================
-- UPGRADE v8 — run once in Supabase SQL Editor. Safe to re-run.
-- Adds the "fan is asking for content" awareness + sets the gap
-- after finishing a whole progression to 24 hours.
-- ============================================================

-- After a fan completes an ENTIRE progression, wait 24h before the next one
-- (unless they ask for more content). Change here or in Settings anytime.
update bot_settings set new_progression_buffer_minutes = 1440 where id = 1;
alter table bot_settings alter column new_progression_buffer_minutes set default 1440;
