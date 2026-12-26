// Storage for the Stacked bot. Isolated from the Fanvue tables.
import { createClient } from '@supabase/supabase-js';
import { config } from './config.js';
import { bus } from './bus.js';

export const db = createClient(config.supabase.url, config.supabase.serviceRoleKey, {
  auth: { persistSession: false },
});

const _settings = { v: null, at: 0 };
export async function getSettings() {
  if (_settings.v && Date.now() - _settings.at < 60_000) return { ..._settings.v };
  const { data, error } = await db.from('stacked_settings').select('*').eq('id', 1).single();
  if (error) throw error;
  _settings.v = data; _settings.at = Date.now();
  return { ...data };
}
export async function updateSettings(fields) {
  const { error } = await db.from('stacked_settings').update({ ...fields, updated_at: new Date().toISOString() }).eq('id', 1);
  if (error) throw error;
  if (_settings.v) _settings.v = { ..._settings.v, ...fields }; else _settings.at = 0;
}

const _fans = new Map();
const FAN_TTL = 6 * 3600_000;
export async function getFan(uuid) {
  const c = _fans.get(uuid);
  if (c && Date.now() - c.t < FAN_TTL) return { ...c.v };
  const { data } = await db.from('stacked_fans').select('*').eq('uuid', uuid).maybeSingle();
  if (data) _fans.set(uuid, { t: Date.now(), v: data });
  return data;
}
function cacheFan(row) { if (row?.uuid) _fans.set(row.uuid, { t: Date.now(), v: row }); return row; }
export async function upsertFan(uuid, fields = {}) {
  const { data, error } = await db.from('stacked_fans').upsert({ uuid, ...fields }, { onConflict: 'uuid' }).select().single();
  if (error) throw error;
  bus.emit('stacked:fan', { uuid });
  return cacheFan(data);
}
export async function updateFan(uuid, fields) {
  const { error } = await db.from('stacked_fans').update(fields).eq('uuid', uuid);
  if (error) throw error;
  const c = _fans.get(uuid); if (c) c.v = { ...c.v, ...fields };
  bus.emit('stacked:fan', { uuid });
}
export async function listFans() {
  const { data } = await db.from('stacked_fans')
    .select('uuid, display_name, known_name, status, bot_enabled, relationship_stage, interest_level, interests, summary, key_facts, last_seen_at, human_takeover_until')
    .order('last_seen_at', { ascending: false, nullsFirst: false }).limit(300);
  return data || [];
}

const _logged = new Set();
export async function logMessage(fan_uuid, role, content, messageId = null, createdAt = null) {
  const row = { fan_uuid, role, content };
  if (createdAt) row.created_at = createdAt;
  if (messageId) {
    if (_logged.has(String(messageId))) return;
    row.stacked_message_id = messageId;
  }
  let { data, error } = messageId
    ? await db.from('stacked_messages').upsert(row, { onConflict: 'stacked_message_id', ignoreDuplicates: true })
      .select('fan_uuid, role, content, created_at').then((r) => r, (e) => ({ error: e }))
    : await db.from('stacked_messages').insert(row).select('fan_uuid, role, content, created_at');
  if (error) return;
  if (messageId) _logged.add(String(messageId));
  for (const m of data || []) bus.emit('stacked:message', m);
}
export async function recentMessages(fan_uuid, limit = 40) {
  const { data } = await db.from('stacked_messages').select('role, content, created_at')
    .eq('fan_uuid', fan_uuid).order('created_at', { ascending: false }).limit(limit);
  return (data || []).reverse();
}
export async function recentBotMessages(fan_uuid, limit = 10) {
  const { data } = await db.from('stacked_messages').select('content')
    .eq('fan_uuid', fan_uuid).eq('role', 'bot').order('created_at', { ascending: false }).limit(limit);
  return (data || []).map((r) => r.content).filter(Boolean);
}
const _botSent = new Map();
export async function botSentIds(fan_uuid) {
  if (_botSent.has(fan_uuid)) return _botSent.get(fan_uuid);
  const { data } = await db.from('stacked_messages').select('stacked_message_id')
    .eq('fan_uuid', fan_uuid).not('stacked_message_id', 'is', null);
  const set = new Set((data || []).map((r) => String(r.stacked_message_id)));
  _botSent.set(fan_uuid, set);
  return set;
}

const INBOX_KEEP = 500;
let _inbox = null;
bus.on('stacked:message', (m) => {
  if (!_inbox) return;
  _inbox.unshift(m);
  if (_inbox.length > INBOX_KEEP) _inbox.length = INBOX_KEEP;
});
export async function inboxData(limit = 200) {
  if (!_inbox) {
    const { data } = await db.from('stacked_messages').select('fan_uuid, role, content, created_at')
      .order('created_at', { ascending: false }).limit(INBOX_KEEP);
    _inbox = data || [];
  }
  const seen = new Set(), out = [];
  for (const m of _inbox) {
    if (seen.has(m.fan_uuid)) continue;
    seen.add(m.fan_uuid);
    const fan = await getFan(m.fan_uuid);
    if (fan) out.push({ ...fan, last: m });
    if (out.length >= limit) break;
  }
  return out;
}
