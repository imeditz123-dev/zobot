import { createClient } from '@supabase/supabase-js';
import { config } from './config.js';
import { bus } from './bus.js';

export const db = createClient(config.supabase.url, config.supabase.serviceRoleKey, {
  auth: { persistSession: false },
});

// --- Tiny TTL cache (egress saver) ------------------------------
// Progressions/steps rarely change but the loop reads them on every reply. Cache them briefly and
// clear the cache the moment they're edited, so behavior is identical but we stop re-downloading
// the same rows thousands of times a day.
const _cache = new Map();
function cacheGet(key, ttlMs) {
  const e = _cache.get(key);
  if (e && Date.now() - e.t < ttlMs) return e.v;
  return undefined;
}
function cacheSet(key, v) { _cache.set(key, { t: Date.now(), v }); return v; }
function cacheClearProgressions() {
  for (const k of _cache.keys()) if (k.startsWith('prog:')) _cache.delete(k);
}
const PROG_TTL = 120000; // 2 min

// --- Settings (the control panel) -------------------------------
// Read on every 45 s cycle; only this process changes it (dashboard + bot share it), so a short
// cache that is cleared on every save keeps behavior identical.
const SETTINGS_TTL = 60000;
export async function getSettings() {
  const c = cacheGet('settings', SETTINGS_TTL);
  if (c !== undefined) return { ...c };
  const { data, error } = await db.from('bot_settings').select('*').eq('id', 1).single();
  if (error) throw error;
  return { ...cacheSet('settings', data) };
}

export async function updateSettings(fields) {
  const { error } = await db.from('bot_settings').update({ ...fields, updated_at: new Date().toISOString() }).eq('id', 1);
  if (error) throw error;
  const c = _cache.get('settings');
  // the per-cycle heartbeat only touches last_cycle_at: patch the cached copy instead of re-reading
  if (c && Object.keys(fields).every((k) => k === 'last_cycle_at')) c.v = { ...c.v, ...fields };
  else _cache.delete('settings');
}

// --- Fan row cache (biggest egress saver) -----------------------
// The loop looks at up to 400 chats every 45 s. Re-downloading every full fan row each cycle
// was the main Supabase egress drain. All fan writes go through this file in this same process
// (bot + dashboard), so a write-through cache stays correct; entries still refresh every 6 h
// (only matters for edits made directly in the Supabase table editor).
const FAN_TTL = 6 * 60 * 60 * 1000;
const _fans = new Map();   // uuid -> { t, v }
const fanGet = (uuid) => { const e = _fans.get(uuid); return e && Date.now() - e.t < FAN_TTL ? e.v : undefined; };
const fanSet = (row) => { if (row?.uuid) _fans.set(row.uuid, { t: Date.now(), v: row }); return row; };
function fanPatch(uuid, fields) {
  const e = _fans.get(uuid);
  if (e) e.v = { ...e.v, ...fields };          // keep the original timestamp so it still refreshes
}

// --- Fans -------------------------------------------------------
export async function listFans() {
  const { data } = await db
    .from('fans')
    .select('uuid, display_name, known_name, status, bot_enabled, relationship_stage, interest_level, total_spend_cents, interests, summary, key_facts, current_step, last_seen_at, human_takeover_until')
    .order('last_seen_at', { ascending: false, nullsFirst: false });
  return data || [];
}

export async function upsertFan(uuid, fields = {}) {
  const { data, error } = await db
    .from('fans')
    .upsert({ uuid, ...fields }, { onConflict: 'uuid' })
    .select()
    .single();
  if (error) throw error;
  bus.emit('db:fan', { uuid });
  return fanSet(data);
}

export async function getFan(uuid) {
  const c = fanGet(uuid);
  if (c !== undefined) return { ...c };
  const { data } = await db.from('fans').select('*').eq('uuid', uuid).maybeSingle();
  if (data) fanSet(data);
  return data;
}

// Batched fan lookup -> Map(uuid -> fan). Only fans not already cached are fetched.
// Fans that don't exist yet are not cached (so a new sub is picked up on the next check).
export async function getFansByUuids(uuids) {
  const map = new Map();
  if (!uuids || uuids.length === 0) return map;
  const missing = [];
  for (const u of uuids) { const c = fanGet(u); if (c !== undefined) map.set(u, { ...c }); else missing.push(u); }
  if (missing.length) {
    const { data } = await db.from('fans').select('*').in('uuid', missing);
    for (const f of data || []) map.set(f.uuid, { ...fanSet(f) });
  }
  return map;
}

export async function updateFan(uuid, fields) {
  const { error } = await db.from('fans').update(fields).eq('uuid', uuid);
  if (error) throw error;
  fanPatch(uuid, fields);
  bus.emit('db:fan', { uuid });
}

// For writes that bypass updateFan (bulk edits): drop cached copies so they are re-read.
export function forgetFans(uuids) {
  if (!uuids) _fans.clear();
  else for (const u of uuids) _fans.delete(u);
}

// --- Inbox: most recently ACTIVE chats first (scales past 1000+ fans) -------
// Driven by recent messages so brand-new subscribers show instantly at the top,
// regardless of how many total fans you have.
// The dashboard inbox is kept IN MEMORY. It used to re-download ~700 messages + 250 fan profiles
// on every refresh (up to 3x a minute while the bot was busy), which is what kept blowing the free
// Supabase egress quota. Now: one load, then every new message is added as it is logged (all
// message writes go through logMessage in this process). A full reload happens at most every
// 30 min, and only while someone has the dashboard open.
let _inbox = null;                 // newest-first [{ fan_uuid, role, content, created_at }]
let _inboxAt = 0;
const INBOX_KEEP = 700, INBOX_RELOAD_MS = 30 * 60 * 1000;
const INBOX_FAN_FIELDS = ['uuid', 'display_name', 'known_name', 'status', 'bot_enabled', 'relationship_stage', 'interest_level',
  'total_spend_cents', 'interests', 'summary', 'key_facts', 'current_step', 'last_seen_at', 'human_takeover_until'];
bus.on('db:message', (m) => {
  if (!_inbox) return;
  _inbox.unshift(m);
  if (_inbox.length > INBOX_KEEP) _inbox.length = INBOX_KEEP;
});
export function resetInbox() { _inbox = null; }   // after a bulk sync
export async function inboxData(limit = 250) {
  // DASHBOARD display only: it does NOT affect which fans the bot replies to (that is driven by
  // Fanvue's live chat list).
  if (!_inbox || Date.now() - _inboxAt > INBOX_RELOAD_MS) {
    const { data: msgs } = await db
      .from('messages')
      .select('fan_uuid, role, content, created_at')
      .order('created_at', { ascending: false })
      .limit(INBOX_KEEP);
    _inbox = msgs || [];
    _inboxAt = Date.now();
  }
  const order = [];
  const latest = new Map();
  for (const m of _inbox) {
    if (!latest.has(m.fan_uuid)) { latest.set(m.fan_uuid, m); order.push(m.fan_uuid); }
  }
  const uuids = order.slice(0, limit);
  if (uuids.length === 0) return [];
  const fans = await getFansByUuids(uuids);       // served from the fan cache after the first time
  return uuids
    .filter((u) => fans.has(u))
    .map((u) => ({ ...Object.fromEntries(INBOX_FAN_FIELDS.map((k) => [k, fans.get(u)[k]])), last: latest.get(u) }));
}

// --- Messages (memory) ------------------------------------------
// Fanvue message uuids already stored by this process. The loop sees each chat's latest message
// every 45 s; without this it re-sent the same message to Supabase hundreds of times a day.
const _logged = new Set();
function rememberLogged(u) {
  _logged.add(u);
  if (_logged.size > 20000) _logged.delete(_logged.values().next().value);
}
const MSG_COLS = 'fan_uuid, role, content, created_at';
export async function logMessage(fan_uuid, role, content, fanvue_message_uuid = null, created_at = null) {
  const row = { fan_uuid, role, content };
  if (created_at) row.created_at = created_at;
  let data, error;
  // Idempotent when a Fanvue uuid is present (unique index) so burst-logging can't crash.
  if (fanvue_message_uuid) _botSent.get(fan_uuid)?.add(fanvue_message_uuid);   // same rows the query returns
  if (fanvue_message_uuid) {
    if (_logged.has(fanvue_message_uuid)) return;
    row.fanvue_message_uuid = fanvue_message_uuid;
    ({ data, error } = await db.from('messages')
      .upsert(row, { onConflict: 'fanvue_message_uuid', ignoreDuplicates: true }).select(MSG_COLS));
    if (!error) rememberLogged(fanvue_message_uuid);
  } else {
    ({ data } = await db.from('messages').insert(row).select(MSG_COLS));
  }
  // only genuinely new rows come back; tell the dashboard (replaces Supabase Realtime, no egress)
  for (const m of data || []) bus.emit('db:message', m);
}

/** Adds what is in a photo or video he sent to the stored message, so it stays part of the chat. */
export async function describeMessage(fanvue_message_uuid, content) {
  if (fanvue_message_uuid) await db.from('messages').update({ content }).eq('fanvue_message_uuid', fanvue_message_uuid).eq('role', 'fan');
}

// All media UUIDs this fan has already received, and which were purchased.
export async function fanMediaHistory(fan_uuid) {
  const { data } = await db
    .from('messages')
    .select('media_uuids, purchased')
    .eq('fan_uuid', fan_uuid)
    .not('media_uuids', 'eq', '{}');
  const received = new Set(), purchased = new Set();
  for (const m of data || []) {
    for (const u of m.media_uuids || []) {
      received.add(u);
      if (m.purchased) purchased.add(u);
    }
  }
  return { received, purchased };
}

export async function recentMessages(fan_uuid, limit = 20) {
  const { data } = await db
    .from('messages')
    .select('role, content, created_at')
    .eq('fan_uuid', fan_uuid)
    .order('created_at', { ascending: false })
    .limit(limit);
  return (data || []).reverse(); // oldest first
}

export async function recentBotMessages(fan_uuid, limit = 8) {
  const { data } = await db
    .from('messages')
    .select('content')
    .eq('fan_uuid', fan_uuid)
    .eq('role', 'bot')
    .order('created_at', { ascending: false })
    .limit(limit);
  return (data || []).map((r) => r.content).filter(Boolean);
}

// Fanvue uuids of messages already logged for a fan (what botSentUuids always returned). Loaded once per fan, then kept up to date by
// logMessage (every bot message is logged by this process). Was re-read millions of times.
const _botSent = new Map();   // fan_uuid -> Set
export function forgetLoggedFor(fan_uuid) { _botSent.delete(fan_uuid); }   // after a bulk sync
export async function botSentUuids(fan_uuid) {
  if (_botSent.has(fan_uuid)) return _botSent.get(fan_uuid);
  const { data, error } = await db
    .from('messages')
    .select('fanvue_message_uuid')
    .eq('fan_uuid', fan_uuid)
    .not('fanvue_message_uuid', 'is', null);
  const set = new Set((data || []).map((r) => r.fanvue_message_uuid));
  if (!error) _botSent.set(fan_uuid, set);
  return set;
}

// --- What works on high spenders ---------------------------------
// A few short excerpts from the chats of the fans who spent the most. Cached for 6 h: it is only a
// style reference for the model, so it does not need to be fresh every reply.
let _spendExamples = '', _spendAt = 0;
export async function highSpenderExamples() {
  if (_spendExamples && Date.now() - _spendAt < 6 * 3600_000) return _spendExamples;
  try {
    const { data: fans } = await db.from('fans').select('uuid')
      .gt('total_spend_cents', 0).order('total_spend_cents', { ascending: false }).limit(3);
    const blocks = [];
    for (const f of fans || []) {
      const rows = (await recentMessages(f.uuid, 14)).filter((m) => m.content && !m.content.startsWith('📎'));
      if (rows.length < 4) continue;
      blocks.push(rows.map((m) => `${m.role === 'fan' ? 'HIM' : 'YOU'}: ${m.content}`).join('\n'));
    }
    if (blocks.length) _spendExamples = blocks.join('\n\n---\n\n').slice(0, 5000);
    _spendAt = Date.now();
  } catch {}
  return _spendExamples;
}

// --- PPV --------------------------------------------------------
export async function startingStoryline() {
  const c = cacheGet('prog:starting', PROG_TTL);
  if (c !== undefined) return c;
  const { data } = await db
    .from('ppv_storylines')
    .select('*')
    .eq('is_starting', true)
    .eq('active', true)
    .order('order_index')
    .limit(1)
    .maybeSingle();
  return cacheSet('prog:starting', data || null);
}

export async function nextStorylineAfter(orderIndex) {
  const key = 'prog:after:' + orderIndex;
  const c = cacheGet(key, PROG_TTL);
  if (c !== undefined) return c;
  const { data } = await db
    .from('ppv_storylines')
    .select('*')
    .eq('active', true)
    .gt('order_index', orderIndex)
    .order('order_index')
    .limit(1)
    .maybeSingle();
  return cacheSet(key, data || null);
}

export async function getStoryline(id) {
  if (!id) return null;
  const key = 'prog:sl:' + id;
  const c = cacheGet(key, PROG_TTL);
  if (c !== undefined) return c;
  const { data } = await db.from('ppv_storylines').select('*').eq('id', id).maybeSingle();
  return cacheSet(key, data || null);
}

export async function getSteps(storylineId) {
  const key = 'prog:steps:' + storylineId;
  const c = cacheGet(key, PROG_TTL);
  if (c !== undefined) return c;
  const { data } = await db
    .from('ppv_steps')
    .select('*')
    .eq('storyline_id', storylineId)
    .order('step_number');
  return cacheSet(key, data || []);
}

// --- Vault ------------------------------------------------------
export async function listVault() {
  const { data } = await db.from('vault_media').select('*').order('folder_name').order('uuid');
  return data || [];
}

export async function getVaultByUuids(uuids) {
  if (!uuids || uuids.length === 0) return [];
  const { data } = await db.from('vault_media')
    .select('uuid, title, media_type, folder_name').in('uuid', uuids);
  // Preserve the order the step defined them in.
  const byUuid = new Map((data || []).map((m) => [m.uuid, m]));
  return uuids.map((u) => byUuid.get(u) || { uuid: u, title: null, media_type: null });
}

// What is in each vault photo/video, so the bot only teases what is really there. Map uuid -> { title, media_type, description }.
// The vault hardly changes: read once every 6 hours.
let _notes = null, _notesAt = 0;
export async function vaultNotes() {
  if (_notes && Date.now() - _notesAt < 6 * 3600_000) return _notes;
  const { data, error } = await db.from('vault_media').select('uuid, title, media_type, description');
  if (error) return _notes || new Map();
  _notes = new Map((data || []).map((m) => [m.uuid, { ...m, description: String(m.description || '').slice(0, 260) }]));
  _notesAt = Date.now();
  return _notes;
}

// --- Progression CRUD (dashboard) -------------------------------
export async function listStorylinesWithSteps() {
  const c = cacheGet('prog:withSteps', PROG_TTL);
  if (c !== undefined) return c;
  const { data: storylines } = await db.from('ppv_storylines').select('*').order('order_index');
  const { data: steps } = await db.from('ppv_steps').select('*').order('step_number');
  const out = (storylines || []).map((s) => ({
    ...s,
    steps: (steps || []).filter((st) => st.storyline_id === s.id),
  }));
  return cacheSet('prog:withSteps', out);
}

export async function createStoryline(fields) {
  const { data, error } = await db.from('ppv_storylines').insert(fields).select().single();
  if (error) throw error;
  cacheClearProgressions();
  return data;
}

export async function updateStoryline(id, fields) {
  const { error } = await db.from('ppv_storylines').update(fields).eq('id', id);
  if (error) throw error;
  cacheClearProgressions();
}

export async function deleteStoryline(id) {
  const { error } = await db.from('ppv_storylines').delete().eq('id', id);
  if (error) throw error;
  cacheClearProgressions();
}

export async function createStep(fields) {
  const { data, error } = await db.from('ppv_steps').insert(fields).select().single();
  if (error) throw error;
  cacheClearProgressions();
  return data;
}

export async function updateStep(id, fields) {
  const { error } = await db.from('ppv_steps').update(fields).eq('id', id);
  if (error) throw error;
  cacheClearProgressions();
}

export async function deleteStep(id) {
  const { error } = await db.from('ppv_steps').delete().eq('id', id);
  if (error) throw error;
  cacheClearProgressions();
}

export async function recordPpvSent(fan_uuid, step_id, price_cents, fanvue_message_uuid) {
  await db
    .from('fan_ppv_progress')
    .upsert(
      { fan_uuid, step_id, status: 'sent', price_cents, fanvue_message_uuid },
      { onConflict: 'fan_uuid,step_id' }
    );
}

export async function markPpvPurchased(fan_uuid, step_id) {
  await db
    .from('fan_ppv_progress')
    .update({ status: 'purchased', purchased_at: new Date().toISOString() })
    .eq('fan_uuid', fan_uuid)
    .eq('step_id', step_id);
}

export async function progressFor(fan_uuid) {
  const { data } = await db.from('fan_ppv_progress').select('*').eq('fan_uuid', fan_uuid);
  return data || [];
}
