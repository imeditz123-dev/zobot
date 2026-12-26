import { stacked } from './stacked.js';
import { decide } from './stacked-brain.js';
import * as db from './stacked-db.js';
import { config } from './config.js';
import { bus } from './bus.js';
import { tameElongation, stripRoleplay, isBareGreeting, isTooSimilar, mentionsBotTopic, offersOffPlatform, applyEmojiPolicyStateful } from './text.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = (a, b) => Math.floor(Math.random() * (b - a + 1)) + a;
const activity = (fan, phase, seconds = 0) => bus.emit('stacked:activity', { fan_uuid: fan, phase, seconds, at: Date.now() });

const me = () => stacked.creatorId();
const other = (chat, meId) => (chat.members || []).map((m) => m.userId).find((u) => u && u !== meId)
  || (chat.memberUserIds || []).find((u) => u && u !== meId) || null;
const nameOf = (chat, fanId) => chat.members?.find((m) => m.userId === fanId)?.nickname
  || chat.members?.find((m) => m.userId === fanId)?.displayName || null;

export async function runCycle() {
  const settings = await db.getSettings();
  const meId = await me();
  if (!meId) throw new Error('Stacked creator id unknown');
  await db.updateSettings({ last_cycle_at: new Date().toISOString() }).catch(() => {});
  const live = settings.master_enabled;

  let cursor = null, seen = 0;
  for (;;) {
    const res = await stacked.listChats(cursor, 50);
    const chats = res?.chats || [];
    if (!chats.length) break;
    for (const chat of chats) {
      try {
        const fanId = other(chat, meId);
        if (!fanId) continue;
        const fan = await ingest(chat, fanId, settings);
        if (!live || !fan) continue;
        if (fan.status === 'paused') continue;
        if (settings.deployment_mode === 'whitelist' && !fan.bot_enabled) continue;
        const lastFan = chat.lastMessage?.userId === fanId;
        const hasNew = (chat.unreadMessageCount || 0) > 0 || lastFan;
        const needsOpener = settings.opener_enabled && fan.bot_enabled && !fan.opener_sent && !lastFan;
        if (hasNew || needsOpener) startReply(fanId, chat.channelUrl, settings);
      } catch (e) { console.error(`[stacked] chat: ${e.message}`); }
      if (++seen >= config.stacked.maxChats) return;
    }
    cursor = res?.nextCursor;
    if (!cursor) break;
  }
}

async function ingest(chat, fanId, settings) {
  let fan = await db.getFan(fanId);
  if (!fan) {
    fan = await db.upsertFan(fanId, { display_name: nameOf(chat, fanId), bot_enabled: settings.deployment_mode === 'all' });
  } else if (!fan.display_name && nameOf(chat, fanId)) {
    await db.updateFan(fanId, { display_name: nameOf(chat, fanId) });
    fan.display_name = nameOf(chat, fanId);
  }
  const lm = chat.lastMessage;
  if (lm?.messageId) {
    const meId = await me();
    await db.logMessage(fanId, lm.userId === fanId ? 'fan' : 'creator', lm.text || '', lm.messageId, lm.createdAt ? new Date(lm.createdAt) : null);
  }
  return fan;
}

const replying = new Set(), queue = [];
function startReply(fanId, channelUrl, settings) {
  if (replying.has(fanId) || queue.some((q) => q.fanId === fanId)) return;
  queue.push({ fanId, channelUrl, settings });
  pump();
}
function pump() {
  while (replying.size < 6 && queue.length) {
    const q = queue.shift();
    replying.add(q.fanId);
    handle(q).catch((e) => console.error(`[stacked] reply: ${e.message}`)).finally(() => { replying.delete(q.fanId); pump(); });
  }
}

async function handle({ fanId, channelUrl, settings }) {
  let fan = await db.getFan(fanId);
  if (!fan || fan.status === 'paused') return;

  const res = await stacked.listMessages(channelUrl, null, 30);
  const messages = (res?.messages || []).slice().sort((a, b) => a.createdAt - b.createdAt);
  if (!messages.length) return;
  const meId = await me();
  const newest = messages[messages.length - 1];
  const fanMsgs = messages.filter((m) => m.userId === fanId && !m.isRemoved);
  const newestFan = fanMsgs[fanMsgs.length - 1];

  // human takeover: newest is yours and not one of the bot's messages
  if (!newest || newest.userId !== fanId) {
    const ours = await db.botSentIds(fanId);
    if (newest?.userId === meId && !ours.has(String(newest.messageId))) {
      const until = new Date(Date.now() + settings.takeover_minutes * 60_000).toISOString();
      await db.updateFan(fanId, { human_takeover_until: until });
      return;
    }
  }
  if (fan.human_takeover_until && new Date(fan.human_takeover_until) > new Date()) {
    if (newest?.userId === fanId) { await db.updateFan(fanId, { human_takeover_until: null }); fan.human_takeover_until = null; }
    else return;
  }

  // opener
  if (settings.opener_enabled && !fan.opener_sent && !newestFan) {
    await db.updateFan(fanId, { opener_sent: true });
    const wait = 45;
    activity(fanId, 'typing', wait);
    setTimeout(() => opener(fanId, channelUrl, settings).catch((e) => console.warn(`[stacked] opener: ${e.message}`)), wait * 1000);
    return;
  }
  if (!newestFan) return;
  if (fan.last_fan_message_id && String(fan.last_fan_message_id) === String(newestFan.messageId)) return;

  // log the burst since the last handled fan message
  const lastIdx = fan.last_fan_message_id ? messages.findIndex((m) => String(m.messageId) === String(fan.last_fan_message_id)) : -1;
  for (let i = Math.max(0, lastIdx + 1); i < messages.length; i++) {
    const m = messages[i];
    if (m.userId === fanId) await db.logMessage(fanId, 'fan', m.text || '', m.messageId, m.createdAt ? new Date(m.createdAt) : null);
  }

  const view = rand(0, settings.view_delay_max_seconds ?? 15);
  if (view) { activity(fanId, 'reading', view); await sleep(view * 1000); if (await stop(fanId, channelUrl, newestFan.messageId)) { activity(fanId, 'idle'); return; } }
  const history = await db.recentMessages(fanId, 50);
  const d = await decide({
    bot_name: settings.bot_name, persona: settings.persona, style_guide: '', facts: settings.facts,
    fan, history,
  });
  if (d.under_18) {
    await db.updateFan(fanId, {
      status: 'paused', bot_enabled: false, last_fan_message_id: newestFan.messageId,
      key_facts: `${fan.key_facts || ''}\nUNDER 18: no reply, no sales.`.trim(),
    });
    console.warn(`[stacked] ${fanId} stopped: under 18`);
    return;
  }
  if (!d.messages?.length) return;

  await db.updateFan(fanId, {
    last_fan_message_id: newestFan.messageId, last_seen_at: new Date().toISOString(),
    known_name: d.known_name || fan.known_name, interest_level: d.interest_level ?? fan.interest_level,
    relationship_stage: d.relationship_stage || fan.relationship_stage,
    interests: d.updated_interests || fan.interests, summary: d.updated_summary || fan.summary,
    key_facts: mergeFacts(fan.key_facts, d.new_facts),
  });
  if (d.ignore_fan) return;

  let msgs = d.messages.map((m) => tameElongation(stripRoleplay(String(m || '').trim()))).filter(Boolean);
  if ((await db.recentBotMessages(fanId, 12)).length) msgs = msgs.filter((m) => !isBareGreeting(m));
  const prior = await db.recentBotMessages(fanId, 8);
  msgs = msgs.filter((m) => !isTooSimilar(m, prior));
  if (!/bot|chatbot|\\bai\\b|real person|are you real/i.test(newestFan.text || '')) msgs = msgs.filter((m) => !mentionsBotTopic(m));
  msgs = msgs.filter((m) => !offersOffPlatform(m));
  if (!msgs.length) return;
  const pol = applyEmojiPolicyStateful(msgs, settings.emoji_frequency, fan.msgs_since_emoji || 0);
  msgs = pol.messages; await db.updateFan(fanId, { msgs_since_emoji: pol.counter });
  if (!settings.multi_message_enabled && msgs.length > 1) msgs = [msgs.join(' ')];

  for (const text of msgs) {
    const wait = rand(settings.reply_min_seconds, settings.reply_max_seconds);
    activity(fanId, 'typing', wait);
    await sleep(wait * 1000);
    const abort = await stop(fanId, channelUrl, newestFan.messageId);
    if (abort) { activity(fanId, 'idle'); return; }
    const sent = await stacked.sendText(channelUrl, text, `zb-${newestFan.messageId}-${Date.now()}`);
    await db.logMessage(fanId, 'bot', text, sent?.messageId || null);
  }
  activity(fanId, 'idle');
}

async function stop(fanId, channelUrl, replyTo) {
  const fan = await db.getFan(fanId);
  if (!fan || fan.status === 'paused') return true;
  if (fan.human_takeover_until && new Date(fan.human_takeover_until) > new Date()) return true;
  const r = await stacked.listMessages(channelUrl, null, 3);
  const newest = (r?.messages || [])[0];
  if (newest && newest.messageId && String(newest.messageId) !== String(replyTo) && newest.userId === fanId) return true;
  return false;
}

async function opener(fanId, channelUrl, settings) {
  const fan = await db.getFan(fanId);
  if (!fan || fan.status === 'paused') return;
  const [text] = applyEmojiPolicyStateful([settings.opener_text || 'yo'], settings.emoji_frequency).messages;
  const sent = await stacked.sendText(channelUrl, text, `zb-open-${fanId}-${Date.now()}`);
  await db.logMessage(fanId, 'bot', text, sent?.messageId || null);
  activity(fanId, 'idle');
}

function mergeFacts(existing, add) {
  if (!Array.isArray(add) || !add.length) return existing || '';
  const rows = String(existing || '').split('\n').filter(Boolean);
  const seen = new Set(rows.map((x) => x.toLowerCase()));
  for (const f of add) { const s = String(f || '').trim(); if (s && !seen.has(s.toLowerCase())) { rows.push(`- ${s}`); seen.add(s.toLowerCase()); } }
  return rows.slice(-40).join('\n');
}
