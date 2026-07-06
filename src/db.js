import { createClient } from '@supabase/supabase-js';
import { config } from './config.js';

export const db = createClient(config.supabase.url, config.supabase.serviceRoleKey, {
  auth: { persistSession: false },
});

// --- Settings (the control panel) -------------------------------
export async function getSettings() {
  const { data, error } = await db.from('bot_settings').select('*').eq('id', 1).single();
  if (error) throw error;
  return data;
}

export async function updateSettings(fields) {
  const { error } = await db.from('bot_settings').update({ ...fields, updated_at: new Date().toISOString() }).eq('id', 1);
  if (error) throw error;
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
  return data;
}

export async function getFan(uuid) {
  const { data } = await db.from('fans').select('*').eq('uuid', uuid).maybeSingle();
  return data;
}

// Batched fan lookup -> Map(uuid -> fan). One query for a whole page of chats.
export async function getFansByUuids(uuids) {
  const map = new Map();
  if (!uuids || uuids.length === 0) return map;
  const { data } = await db.from('fans').select('*').in('uuid', uuids);
  for (const f of data || []) map.set(f.uuid, f);
  return map;
}

export async function updateFan(uuid, fields) {
  const { error } = await db.from('fans').update(fields).eq('uuid', uuid);
  if (error) throw error;
}

// --- Inbox: most recently ACTIVE chats first (scales past 1000+ fans) -------
// Driven by recent messages so brand-new subscribers show instantly at the top,
// regardless of how many total fans you have.
export async function inboxData(limit = 250) {
  const { data: msgs } = await db
    .from('messages')
    .select('fan_uuid, role, content, created_at')
    .order('created_at', { ascending: false })
    .limit(4000);
  const order = [];
  const latest = new Map();
  for (const m of msgs || []) {
    if (!latest.has(m.fan_uuid)) { latest.set(m.fan_uuid, m); order.push(m.fan_uuid); }
  }
  const uuids = order.slice(0, limit);
  if (uuids.length === 0) return [];
  const { data: fans } = await db
    .from('fans')
    .select('uuid, display_name, known_name, status, bot_enabled, relationship_stage, interest_level, total_spend_cents, interests, summary, key_facts, current_step, last_seen_at, human_takeover_until')
    .in('uuid', uuids);
  const byUuid = new Map((fans || []).map((f) => [f.uuid, f]));
  return uuids
    .map((u) => byUuid.get(u) && ({ ...byUuid.get(u), last: latest.get(u) }))
    .filter(Boolean);
}

// --- Messages (memory) ------------------------------------------
export async function logMessage(fan_uuid, role, content, fanvue_message_uuid = null, created_at = null) {
  const row = { fan_uuid, role, content };
  if (created_at) row.created_at = created_at;
  // Idempotent when a Fanvue uuid is present (unique index) so burst-logging can't crash.
  if (fanvue_message_uuid) {
    row.fanvue_message_uuid = fanvue_message_uuid;
    await db.from('messages').upsert(row, { onConflict: 'fanvue_message_uuid', ignoreDuplicates: true });
  } else {
    await db.from('messages').insert(row);
  }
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

export async function botSentUuids(fan_uuid) {
  const { data } = await db
    .from('messages')
    .select('fanvue_message_uuid')
    .eq('fan_uuid', fan_uuid)
    .not('fanvue_message_uuid', 'is', null);
  return new Set((data || []).map((r) => r.fanvue_message_uuid));
}

// --- PPV --------------------------------------------------------
export async function startingStoryline() {
  const { data } = await db
    .from('ppv_storylines')
    .select('*')
    .eq('is_starting', true)
    .eq('active', true)
    .order('order_index')
    .limit(1)
    .maybeSingle();
  return data;
}

export async function nextStorylineAfter(orderIndex) {
  const { data } = await db
    .from('ppv_storylines')
    .select('*')
    .eq('active', true)
    .gt('order_index', orderIndex)
    .order('order_index')
    .limit(1)
    .maybeSingle();
  return data;
}

export async function getStoryline(id) {
  if (!id) return null;
  const { data } = await db.from('ppv_storylines').select('*').eq('id', id).maybeSingle();
  return data;
}

export async function getSteps(storylineId) {
  const { data } = await db
    .from('ppv_steps')
    .select('*')
    .eq('storyline_id', storylineId)
    .order('step_number');
  return data || [];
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

// --- Progression CRUD (dashboard) -------------------------------
export async function listStorylinesWithSteps() {
  const { data: storylines } = await db.from('ppv_storylines').select('*').order('order_index');
  const { data: steps } = await db.from('ppv_steps').select('*').order('step_number');
  return (storylines || []).map((s) => ({
    ...s,
    steps: (steps || []).filter((st) => st.storyline_id === s.id),
  }));
}

export async function createStoryline(fields) {
  const { data, error } = await db.from('ppv_storylines').insert(fields).select().single();
  if (error) throw error;
  return data;
}

export async function updateStoryline(id, fields) {
  const { error } = await db.from('ppv_storylines').update(fields).eq('id', id);
  if (error) throw error;
}

export async function deleteStoryline(id) {
  const { error } = await db.from('ppv_storylines').delete().eq('id', id);
  if (error) throw error;
}

export async function createStep(fields) {
  const { data, error } = await db.from('ppv_steps').insert(fields).select().single();
  if (error) throw error;
  return data;
}

export async function updateStep(id, fields) {
  const { error } = await db.from('ppv_steps').update(fields).eq('id', id);
  if (error) throw error;
}

export async function deleteStep(id) {
  const { error } = await db.from('ppv_steps').delete().eq('id', id);
  if (error) throw error;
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
