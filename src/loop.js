import { fanvue } from './fanvue.js';
import { decide, describeMedia } from './brain.js';
import { applyEmojiPolicy, applyEmojiPolicyStateful, splitIntoMessages, isTooSimilar, stripName, asksForName, tameElongation, mentionsBotTopic, offersOffPlatform, stripRoleplay, isBareAction, claimsSentContent, isBareGreeting } from './text.js';
import { emitActivity } from './bus.js';
import { config } from './config.js';
import * as db from './db.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ----- helpers mapped to Fanvue's real response shapes -----
const arr = (r) => (Array.isArray(r) ? r : r?.data || []);
const hasMore = (r) => Boolean(r?.pagination?.hasMore ?? r?.hasMore);
const senderUuid = (m) => m.sender?.uuid ?? m.senderUuid ?? null;
// A message is from the fan only if its sender is that fan (otherwise it's outgoing/creator).
const msgIsFromFan = (m, fanUuid) => senderUuid(m) === fanUuid;
const isAutomated = (m) => String(m.type || '').startsWith('AUTOMATED');
const msgUuid = (m) => m.uuid || m.messageUuid || m.id;
const msgText = (m) => m.text || m.content || '';
const msgTime = (m) => m.sentAt || m.createdAt || m.created_at || null;
const chatUserUuid = (c) => c.user?.uuid || c.userUuid || c.uuid;
const chatName = (c) => c.user?.displayName || c.user?.handle || c.displayName || null;

// A fan only counts as a genuine NEW SUB (auto-enable target in new_only mode) if their
// chat's latest activity is fresh. Old subscribers the app is seeing for the first time
// (e.g. during a sync or backlog scan) have stale activity and must NOT be auto-enabled.
const NEW_SUB_FRESH_MS = 45 * 60 * 1000; // 45 min
const isFreshSub = (chat) => {
  const t = chat.lastMessage?.sentAt || chat.lastMessage?.createdAt;
  if (!t) return false;
  return Date.now() - new Date(t).getTime() < NEW_SUB_FRESH_MS;
};

/** One full pass over the most recently-active chats.
 *  Chats are returned newest-first, so anyone who just messaged is at the top —
 *  capping the scan keeps each cycle fast even with thousands of fans, and a fan
 *  who messages jumps back to the top on the next cycle. */
export async function runCycle() {
  const settings = await db.getSettings();
  const botLive = settings.master_enabled;
  if (!botLive) console.log('[loop] master switch OFF — ingesting messages only (bot will not reply).');
  // Heartbeat so the dashboard can prove the bot is actually running (esp. on a server).
  await db.updateSettings({ last_cycle_at: new Date().toISOString() }).catch(() => {});

  const maxChats = config.pollMaxChats;
  let page = 1, seen = 0;
  for (;;) {
    const res = await fanvue.listChats(page, 50);
    const chats = arr(res);
    if (chats.length === 0) break;

    // Batch-load the fan rows for this page in ONE query (avoids a DB round-trip per chat).
    const uuids = chats.map((c) => chatUserUuid(c)).filter(Boolean);
    const existingFans = await db.getFansByUuids(uuids);

    for (const chat of chats) {
      try {
        const uuid = chatUserUuid(chat);
        const fan = await ingestChat(chat, settings, existingFans.get(uuid));
        if (botLive && fan) {
          // SPEED: only spend a reply cycle on chats with something to do —
          // a new fan message, OR a brand-new (bot-enabled) fan still owed an opener.
          const fanSaidLast = chat.lastMessage?.senderUuid === uuid;
          const hasNew = chat.unreadMessagesCount > 0 || chat.isRead === false || fanSaidLast;
          const needsOpener = settings.opener_enabled && fan.bot_enabled && !fan.opener_sent && !fanSaidLast;
          if (hasNew || needsOpener) startReply(uuid, chat, settings);
        }
      } catch (e) {
        console.error(`[loop] chat error: ${e.message}`);
      }
      if (++seen >= maxChats) return; // enough for one cycle; the rest are stale
    }

    if (!hasMore(res)) break;
    page += 1;
  }
}

// Replies run side by side (one per fan) instead of one fan after another: a fan used to wait
// while the bot "read", thought and "typed" to everyone ahead of them, which stacked into
// multi-minute delays. One fan is never handled twice at once.
const MAX_PARALLEL_REPLIES = 6;
const replying = new Set();
const replyQueue = [];
function startReply(uuid, chat, settings) {
  if (!uuid || replying.has(uuid) || replyQueue.some((q) => q.uuid === uuid)) return;
  replyQueue.push({ uuid, chat, settings });
  pumpReplies();
}
function pumpReplies() {
  while (replying.size < MAX_PARALLEL_REPLIES && replyQueue.length) {
    const { uuid, chat, settings } = replyQueue.shift();
    replying.add(uuid);
    handleChat(chat, settings)
      .catch((e) => console.error(`[loop] chat error: ${e.message}`))
      .finally(() => { replying.delete(uuid); pumpReplies(); });
  }
}

/** Log a chat's latest message into the DB (idempotent) so the inbox updates live.
 *  Uses the lastMessage already in listChats — no extra API call. */
async function ingestChat(chat, settings, existing) {
  const userUuid = chatUserUuid(chat);
  if (!userUuid) return null;

  // `existing` is passed in (batched); fall back to a lookup if not provided.
  if (existing === undefined) existing = await db.getFan(userUuid);
  let fan = existing;
  if (!fan) {
    const start = await db.startingStoryline();
    // "new_only" mode: auto-enable ONLY for genuinely new subs (fresh activity), never
    // for old subscribers the app happens to be ingesting for the first time.
    const autoOn = settings?.deployment_mode === 'new_only' && isFreshSub(chat);
    fan = await db.upsertFan(userUuid, { display_name: chatName(chat), current_storyline_id: start?.id || null, bot_enabled: autoOn });
    if (autoOn) console.log(`[loop] new fan ${chatName(chat) || userUuid} — auto-enabled (new-fans-only mode)`);
  } else if (chatName(chat) && !fan.display_name) {
    await db.updateFan(userUuid, { display_name: chatName(chat) });
    fan = { ...fan, display_name: chatName(chat) };
  }

  const lm = chat.lastMessage;
  if (!lm || !msgUuid(lm)) return fan;
  const fromFan = (lm.senderUuid ?? lm.sender?.uuid) === userUuid;
  // Bot-sent messages are already logged as 'bot'; the idempotent upsert skips dupes,
  // so this only adds NEW fan messages and messages you sent yourself in the Fanvue app.
  await db.logMessage(userUuid, fromFan ? 'fan' : 'creator', lm.text || lm.content || '', msgUuid(lm), lm.sentAt || lm.createdAt || null);
  return fan;
}

export async function handleChat(chat, settings) {
  const userUuid = chatUserUuid(chat);
  if (!userUuid) return;

  // Ensure a fan row exists (new fans start on the starting storyline).
  let fan = await db.getFan(userUuid);
  if (!fan) {
    const start = await db.startingStoryline();
    fan = await db.upsertFan(userUuid, {
      display_name: chatName(chat),
      current_storyline_id: start?.id || null,
      bot_enabled: settings.deployment_mode === 'new_only' && isFreshSub(chat), // only genuinely new subs
    });
    console.log(`[loop] new fan ${fan.display_name || userUuid}`);
  }

  // ---- SAFETY GATES ----
  if (fan.status === 'paused') return;
  // whitelist AND new_only both gate on the per-fan toggle; new_only just auto-flips
  // that toggle ON the moment a brand-new fan appears (existing fans stay off).
  if ((settings.deployment_mode === 'whitelist' || settings.deployment_mode === 'new_only') && !fan.bot_enabled) return;

  // ---- READ MESSAGES ----
  const msgRes = await fanvue.getMessages(userUuid, 1, 30);
  const messages = arr(msgRes);
  if (messages.length === 0) return;

  // Sort oldest->newest by sentAt.
  const sorted = [...messages].sort((a, b) =>
    new Date(msgTime(a) || 0) - new Date(msgTime(b) || 0)
  );
  const newest = sorted[sorted.length - 1];
  // The message we actually reply to is the newest FAN message. (Fanvue sometimes
  // timestamps its automated welcome AFTER the fan's reply, so we must NOT rely on the
  // absolute-newest message — otherwise an auto-message on top blocks the reply.)
  const fanMsgs = sorted.filter((m) => msgIsFromFan(m, userUuid));
  const newestFan = fanMsgs[fanMsgs.length - 1] || null;

  // ---- HUMAN TAKEOVER: pause until the fan replies ----
  // When YOU send a manual message the bot pauses. It stays paused as long as YOUR message
  // is the newest — i.e. until the FAN responds. Once their message is newest again, the
  // pause clears and the bot resumes. This is what stops the bot replying on top of you.
  if (fan.human_takeover_until && new Date(fan.human_takeover_until) > new Date()) {
    if (msgIsFromFan(newest, userUuid)) {
      await db.updateFan(userUuid, { human_takeover_until: null });
      fan.human_takeover_until = null;
    } else {
      return; // still your turn — the fan hasn't replied yet
    }
  }

  // ---- NEW-FAN OPENER ----
  // Fan has NEVER sent a message (only the automated welcome). Wait the delay, then
  // send a friendly opener only if they still haven't replied.
  if (settings.opener_enabled && !fan.opener_sent && !newestFan) {
    await db.updateFan(userUuid, { opener_sent: true });
    const delaySec = settings.opener_delay_seconds || 60;
    emitActivity(userUuid, 'typing', delaySec); // show the countdown in the dashboard
    setTimeout(() => sendOpener(userUuid, settings).catch((e) =>
      console.error(`[loop] opener send failed (${userUuid}): ${e.message}`)), delaySec * 1000);
    console.log(`[loop] opener queued for ${userUuid} in ${delaySec}s`);
    return;
  }

  // ---- HUMAN TAKEOVER DETECTION ----
  // Only a REAL (non-automated) outgoing message that we didn't send counts as you
  // jumping in. Automated welcomes are ignored.
  if (!msgIsFromFan(newest, userUuid) && !isAutomated(newest)) {
    const ours = await db.botSentUuids(userUuid);
    if (!ours.has(msgUuid(newest))) {
      const until = new Date(Date.now() + settings.takeover_minutes * 60_000).toISOString();
      await db.updateFan(userUuid, { human_takeover_until: until });
      await db.logMessage(userUuid, 'creator', msgText(newest), msgUuid(newest));
      console.log(`[loop] human takeover on ${userUuid}, paused ${settings.takeover_minutes}m`);
      return;
    }
  }

  // Nothing from the fan to reply to yet, or we already handled their latest message.
  if (!newestFan) return;
  if (fan.last_fan_message_uuid && fan.last_fan_message_uuid === msgUuid(newestFan)) return;

  // ---- ADVANCE PPV (did they buy the last step we sent?) ----
  await checkPurchases(fan, settings);
  fan = await db.getFan(userUuid); // refresh after possible updates

  // ---- BUILD CONTEXT ----
  // Log every new fan message since we last replied (handles the fan firing off
  // several texts in a row) so the burst is all in context. Idempotent by uuid.
  const lastIdx = fan.last_fan_message_uuid
    ? sorted.findIndex((m) => msgUuid(m) === fan.last_fan_message_uuid) : -1;
  const newMediaUuids = [];
  for (let i = lastIdx + 1; i < sorted.length; i++) {
    if (msgIsFromFan(sorted[i], userUuid)) {
      await db.logMessage(userUuid, 'fan', msgText(sorted[i]), msgUuid(sorted[i]));
      // Did the fan attach a photo/video? Collect its media so we can "see" it below.
      if (sorted[i].hasMedia || sorted[i].mediaUuids?.length) {
        for (const u of sorted[i].mediaUuids || []) newMediaUuids.push(u);
      }
    }
  }

  // Pull the chat's media list ONCE — the ground truth of everything actually sent/received in
  // this chat (incl. content sent MANUALLY, which our DB never recorded). Used both to "see" fan
  // photos and to know which PPV steps were already delivered so we resume at the right stage.
  let chatMediaList = [];
  try { chatMediaList = arr(await fanvue.listChatMedia(userUuid)); }
  catch (e) { console.warn(`[loop] listChatMedia failed (${userUuid}): ${e.message}`); }
  const chatMediaByUuid = new Map(chatMediaList.map((it) => [it.uuid, it]));
  const chatMediaUuids = new Set(chatMediaList.map((it) => it.uuid));
  // Media the fan has actually UNLOCKED/paid for (reliable purchase signal — the media's own
  // purchasedAt, which our old message-based check kept missing).
  const purchasedMedia = new Set(chatMediaList.filter((it) => it.purchasedAt).map((it) => it.uuid));

  // ---- RECONCILE PURCHASES (chat media is the source of truth) ----
  // If a paid step we sent now has all its media unlocked, mark it purchased, credit the spend,
  // advance, and clear any cooldown — so the bot actually moves to the next step (this is why
  // Sean's $19.99 unlock wasn't advancing him).
  if (purchasedMedia.size) {
    const slRec = await db.getStoryline(fan.current_storyline_id);
    const stepsRec = slRec ? await db.getSteps(slRec.id) : [];
    const progRec = await db.progressFor(userUuid);
    for (const p of progRec) {
      if (p.status === 'purchased') continue;
      const step = stepsRec.find((s) => s.id === p.step_id);
      if (!step || (step.price_cents || 0) <= 0) continue;
      if (step.media_uuids?.length && step.media_uuids.every((u) => purchasedMedia.has(u))) {
        await db.markPpvPurchased(userUuid, step.id);
        const spend = (fan.total_spend_cents || 0) + (p.price_cents || step.price_cents || 0);
        const cs = Math.max(fan.current_step || 0, step.step_number);
        await db.updateFan(userUuid, { current_step: cs, total_spend_cents: spend, ppv_cooldown_until: null });
        fan.current_step = cs; fan.total_spend_cents = spend; fan.ppv_cooldown_until = null;
        console.log(`[loop] ${userUuid} PURCHASE reconciled — step ${step.step_number} unlocked ($${(step.price_cents / 100).toFixed(2)})`);
      }
    }
  }

  // ---- "SEE" A PHOTO THE FAN SENT ----
  // Fan-uploaded media isn't reachable via getMedia (404), but the chat media list has signed
  // URLs — download the image/video and run it through Gemini vision so the bot reacts to it.
  let fanMediaNote = '';
  if (newMediaUuids.length) {
    try {
      const descs = [];
      let mediaKind = '';
      for (const u of newMediaUuids.slice(0, 2)) {
        const item = chatMediaByUuid.get(u);
        mediaKind = item?.mediaType === 'video' ? 'video' : 'photo';
        const url = item?.variants?.find((v) => v.variantType === 'main')?.url || item?.variants?.[0]?.url;
        if (!url) continue;
        const d = await describeMedia(url, item?.mediaType);
        if (d) descs.push(d);
      }
      fanMediaNote = descs.join(' || ').slice(0, 700);
      if (!fanMediaNote && mediaKind) fanMediaNote = `(the fan sent a ${mediaKind} — couldn't analyze it, so acknowledge it warmly and playfully without inventing specific details)`;
    } catch (e) { console.warn(`[loop] fan media analyze failed (${userUuid}): ${e.message}`); }
    if (fanMediaNote) console.log(`[loop] ${userUuid} sent media — vision note: ${fanMediaNote.slice(0, 60)}`);
  }

  // ---- WHAT'S ALREADY BEEN DELIVERED (so we resume at the right stage, never re-send) ----
  const withSteps = await db.listStorylinesWithSteps(); // ordered by order_index
  const progressRows = await db.progressFor(userUuid);
  const purchasedIds = new Set(progressRows.filter((p) => p.status === 'purchased').map((p) => p.step_id));
  const sentIds = new Set(progressRows.filter((p) => p.status === 'sent').map((p) => p.step_id));
  const { received: receivedMedia } = await db.fanMediaHistory(userUuid);
  // Ground truth of delivered media = everything in the CHAT (incl. manual sends the DB never
  // recorded) plus anything our DB logged. This is how we know Bryson already got the intro.
  const deliveredMedia = new Set([...chatMediaUuids, ...receivedMedia]);
  // A step is DONE (never send again) if: they bought it, it's a FREE gift already sent (bot), or
  // ALL its media was already delivered in this chat and there's no pending bot send for it.
  const stepDone = (s) => {
    if (purchasedIds.has(s.id)) return true;
    if ((s.price_cents || 0) === 0 && sentIds.has(s.id)) return true;
    if (!sentIds.has(s.id) && !purchasedIds.has(s.id)
        && s.media_uuids?.length && s.media_uuids.every((u) => deliveredMedia.has(u))) return true;
    return false;
  };

  // Resolve the fan's storyline. SELF-HEAL: if it's missing/empty (placeholder id, etc.), resume
  // on the first active storyline that still has an UNDELIVERED step — so we never restart an arch
  // they already finished, and we pick up right where they left off.
  let storyline = await db.getStoryline(fan.current_storyline_id);
  let steps = storyline ? await db.getSteps(storyline.id) : [];
  if (!storyline || steps.length === 0) {
    const ordered = (withSteps || []).filter((s) => s.active !== false && (s.steps?.length || 0) > 0);
    const target = ordered.find((s) => s.steps.some((st) => !stepDone(st))) || ordered[0] || null;
    if (target && target.id !== fan.current_storyline_id) {
      await db.updateFan(userUuid, { current_storyline_id: target.id, current_step: 0 });
      fan.current_storyline_id = target.id;
      storyline = await db.getStoryline(target.id);
      steps = await db.getSteps(target.id);
      console.log(`[loop] ${userUuid} had no valid progression — resumed on "${storyline?.name}"`);
    }
  }
  // AUTO-ADVANCE after the STARTING arch (intro): once the fan has finished it AND the 24h
  // between-progression buffer has passed, move them to the default next arch (script2). We only
  // auto-advance FROM the starting arch — any further arch is assigned manually. The offer of the
  // new arch's first step still waits for a natural moment (normal pacing), not forced instantly.
  if (storyline?.is_starting && steps.length > 0 && steps.every(stepDone)
      && fan.next_progression_allowed_at && new Date(fan.next_progression_allowed_at) <= new Date()) {
    const nextArch = await db.nextStorylineAfter(storyline.order_index || 0);
    if (nextArch && nextArch.id !== fan.current_storyline_id) {
      await db.updateFan(userUuid, {
        current_storyline_id: nextArch.id, current_step: 0,
        next_progression_allowed_at: null, messages_since_last_step: 0,
      });
      fan.current_storyline_id = nextArch.id; fan.current_step = 0;
      fan.next_progression_allowed_at = null; fan.messages_since_last_step = 0;
      storyline = await db.getStoryline(nextArch.id);
      steps = await db.getSteps(nextArch.id);
      console.log(`[loop] ${userUuid} finished intro + 24h passed — advanced to "${storyline?.name}"`);
    }
  }
  const history = await db.recentMessages(userUuid, 35);

  const deliveredStepIds = new Set(steps.filter(stepDone).map((s) => s.id));
  // nextStep = first step they haven't completed. A PAID step WE sent but they DIDN'T buy is NOT
  // "done" (it has a 'sent' progress row), so nextStep stays on it — we retry the SAME step later.
  const nextStep = steps.find((s) => !deliveredStepIds.has(s.id)) || null;
  const isResendStep = Boolean(nextStep && sentIds.has(nextStep.id)); // sent before, still not unlocked
  const availableProgressions = withSteps
    .filter((s) => s.active !== false)
    .map((s) => ({
      id: s.id, name: s.name, tier: s.tier,
      // completed = every step already delivered (bought or sent in-chat). Uses the global
      // delivered check so thinking-mode knows which arches are truly finished.
      completed: s.steps.length > 0 && s.steps.every((st) => stepDone(st)),
    }));

  // If they've finished the current progression (all steps delivered), start the
  // between-progression buffer so the bot won't immediately jump to a new one.
  if (storyline && steps.length > 0 && !nextStep && !fan.next_progression_allowed_at) {
    const buf = settings.new_progression_buffer_minutes ?? 1440;
    await db.updateFan(userUuid, { next_progression_allowed_at: new Date(Date.now() + buf * 60_000).toISOString() });
    fan.next_progression_allowed_at = new Date(Date.now() + buf * 60_000).toISOString();
    console.log(`[loop] ${userUuid} completed "${storyline.name}" — next progression after ${buf}m`);
  }

  // ---- PPV PACING / COOLDOWN / RETRY ----
  const sinceStep = (fan.messages_since_last_step || 0) + 1;
  const suggested = nextStep?.buffer_messages ?? 0;
  const cdDate = fan.ppv_cooldown_until ? new Date(fan.ppv_cooldown_until) : null;
  let coolNow = cdDate && cdDate > new Date();
  const cooledAlready = cdDate && cdDate <= new Date(); // a cooldown ran and has now expired
  const isNewFan = fan.created_at ? (Date.now() - new Date(fan.created_at).getTime() < NEW_FAN_MS) : false;
  // Paid step sent + ignored a few messages, no cooldown yet -> start a break before any retry.
  // For a NEW fan (< 24h since sub) the break lasts until the 24h renewal mark.
  if (isResendStep && !coolNow && !cdDate && sinceStep >= 4) {
    const { until, newFan } = rejectionCooldown(fan, settings);
    await db.updateFan(userUuid, { ppv_cooldown_until: until });
    fan.ppv_cooldown_until = until;
    coolNow = true;
    console.log(`[loop] ${userUuid} ignored paid PPV ${sinceStep} msgs — ${newFan ? 'NEW fan: hold selling until 24h renewal' : 'cooldown'}`);
  }
  // After the cooldown expires we may RE-SEND the same locked step they skipped.
  const resendAllowed = isResendStep && !coolNow && cooledAlready;
  const paidNext = Boolean(nextStep && (nextStep.price_cents || 0) > 0);
  const warmEnough = (fan.interest_level || 0) >= (paidNext ? 6 : 3);
  const nextPriceStr = nextStep ? (paidNext ? `$${(nextStep.price_cents / 100).toFixed(2)}` : 'FREE') : '';
  const ppv_availability = (coolNow && isNewFan)
    ? `Do NOT offer, mention, or hint at ANY paid content. This is a NEW fan who didn't buy — they'll auto-renew their sub soon regardless, so there's ZERO need to sell. Just chat like a normal, fun, easygoing girl and build a real connection. No selling, no pressure, no shy act — just be genuine and keep them enjoying the conversation.`
    : coolNow
    ? `PPV is ON COOLDOWN (they declined or ignored a paid unlock). Do NOT offer, mention, or hint at paid content. Switch into a sweet, SHY, innocent-girl vibe — a little bashful, soft, with the occasional light playful tease, but mostly just rebuild rapport and connection. No selling at all right now.`
    : resendAllowed
      ? `The cooldown has passed, so you're ALLOWED to re-offer the same locked content — but ONLY when the moment is genuinely flirty/hot. If you're mid a flat/normal topic (sports, work, daily life), do NOT drop the PPV in; steer things sexual first and offer once there's tension. If they're not feeling it, just keep chatting.`
      : isResendStep
        ? `You sent a PAID PPV they have NOT unlocked yet (confirmed — they really didn't open it). Do NOT resend or offer NEW content. Give a DIRECT call-to-action to open it: if they're ignoring it or asking what's inside — "open it n see 😏", "unlock it babe i think u'll like what u see". After a couple messages with it still not opened, you may hit them with a soft guilt CTA ONCE: "u didn't even open what i sent :(", "kinda hurts u haven't opened it yet 🥺". Be clear it's the locked message. Say it once — don't nag on repeat.`
        : !nextStep
          ? 'No further PPV steps are available for this fan right now.'
          : sinceStep < suggested
            ? `PPV is available, but suggested pacing is ~${suggested} fan messages since the last step and only ${sinceStep} have passed. Prefer to wait unless the fan is actively asking for content.`
            : !warmEnough
              ? `The next step (${nextPriceStr} unlock) is available, but this fan isn't warm enough yet — build more attraction/flirtation first, don't offer cold.`
              : `The next step is a ${nextPriceStr} unlock: "${nextStep.teaser || ''}". You SHOULD move toward offering it — BUT timing matters: only drop it when there's real flirting/sexual TENSION in the moment. If the convo is currently on a flat/normal topic (sports, work, day-to-day), do NOT force the PPV into it — first steer things flirty and build a little heat, THEN offer it naturally. A PPV dropped into a random non-sexual moment feels robotic and kills the sale.`;

  // ---- DECIDE ----
  const decideCtx = {
    bot_name: settings.bot_name,
    persona: settings.persona,
    style_guide: settings.style_guide,
    facts: settings.facts,
    emoji_frequency: settings.emoji_frequency,
    thinking_mode: settings.thinking_mode,
    availableProgressions,
    fan, history, storyline, steps, nextStep, ppv_availability,
    fan_media_note: fanMediaNote,
  };
  const decision = await decide(decideCtx);
  // Closure so sendReply can ask for a fresh, non-repetitive reply if everything it produced
  // duplicates recent lines (avoids going silent while still killing repetition).
  const regenerate = (avoid) => decide({ ...decideCtx, avoid });

  // If the model produced NO messages (e.g. a content filter blocked the reply), do NOT
  // mark this fan message as handled — otherwise the bot goes permanently silent on this
  // fan. Bail here so the next cycle retries instead. (Safety filters are now off, so this
  // should be rare/transient.)
  if (!decision.messages || decision.messages.length === 0) {
    console.warn(`[loop] empty AI reply for ${userUuid} — NOT marking handled, will retry next cycle`);
    return;
  }

  // ---- IGNORE / LEAVE ON READ ----
  // Last resort: the fan is being annoying/disrespectful and won't listen after being told
  // repeatedly. Say nothing (they've already been seen via polling = left on read), mark this
  // message handled so we don't loop, and stop wasting message credits until they change tone.
  if (decision.ignore_fan) {
    await db.updateFan(userUuid, {
      last_fan_message_uuid: msgUuid(newestFan),
      last_seen_at: new Date().toISOString(),
    });
    console.log(`[loop] ${userUuid} left ON READ (ignore_fan) — annoying / not listening`);
    return;
  }

  // ---- THINKING MODE: begin a progression when the AI judges it's time ----
  let justAssigned = false;
  if (settings.thinking_mode && decision.start_progression_id) {
    const pick = availableProgressions.find((p) => p.id === decision.start_progression_id && !p.completed);
    // The between-progression buffer is skipped if the fan is actively asking for content.
    const bufferOk = decision.fan_requesting_content
      || !fan.next_progression_allowed_at || new Date(fan.next_progression_allowed_at) <= new Date();
    const currentDone = !fan.current_storyline_id || (fan.current_step || 0) === 0
      || availableProgressions.find((p) => p.id === fan.current_storyline_id)?.completed;
    if (pick && bufferOk && currentDone && pick.id !== fan.current_storyline_id) {
      await db.updateFan(userUuid, { current_storyline_id: pick.id, current_step: 0, messages_since_last_step: 0 });
      fan.messages_since_last_step = 0;
      justAssigned = true;
      console.log(`[loop] thinking mode assigned "${pick.name}" (${pick.tier}) to ${userUuid}`);
    }
  }

  // ---- DECLINE -> COOLDOWN ----
  // Only a PAID offer can be "declined". Ignore the flag unless there's an
  // outstanding paid step the fan actually pushed back on (prevents false cooldowns).
  // NEW fans (< 24h since sub): hold all selling until the 24h renewal mark (they'll be charged
  // ~$25 anyway). Established fans: normal cooldown, re-offer later when they warm up.
  if (decision.fan_declined_ppv && await hasOutstandingPaidStep(userUuid)) {
    const { until, newFan } = rejectionCooldown(fan, settings);
    await db.updateFan(userUuid, { ppv_cooldown_until: until });
    fan.ppv_cooldown_until = until;
    console.log(`[loop] ${userUuid} declined PAID PPV — ${newFan ? 'NEW fan: no selling until 24h renewal' : `cooldown ${settings.ppv_cooldown_minutes || 60}m`}`);
  }

  // ---- PERSIST MEMORY NOW ----
  // Mark this fan message handled immediately so the delayed send can't be
  // re-triggered by the next poll. Also save refreshed memory + name + buffer counter.
  await db.updateFan(userUuid, {
    last_fan_message_uuid: msgUuid(newestFan),
    last_seen_at: new Date().toISOString(),
    known_name: decision.known_name || fan.known_name,
    summary: decision.updated_summary || fan.summary,
    interests: decision.updated_interests || fan.interests,
    key_facts: mergeFacts(fan.key_facts, decision.new_facts),
    relationship_stage: decision.relationship_stage || fan.relationship_stage,
    interest_level: decision.interest_level ?? fan.interest_level,
    messages_since_last_step: (fan.messages_since_last_step || 0) + 1,
  });

  // Cooldown/decline hard-block the step; if we just assigned a NEW progression this
  // cycle, don't also push its first step now — build rapport first. Also enforce the
  // between-progression buffer before the FIRST step of a freshly-started progression.
  // Between-progression buffer: block the first step of a freshly-started progression
  // UNLESS the fan is explicitly asking for content.
  const withinProgBuffer = fan.next_progression_allowed_at
    && new Date(fan.next_progression_allowed_at) > new Date() && (fan.current_step || 0) === 0
    && !decision.fan_requesting_content;
  // HARD gap: never send PPV back-to-back — require a few fan messages since the last
  // one (unless they're explicitly begging for content). Stops content-dumping.
  const ppvGapOk = (fan.messages_since_last_step || 0) >= 3 || decision.fan_requesting_content;
  // A freshly-sent paid step that's still pending (isResendStep but not yet past a cooldown)
  // must NOT be re-sent — the bot nudges instead. Once the cooldown has passed, resendAllowed
  // lets the SAME step go out again. Fresh (never-sent) steps offer normally.
  const stepToOffer = (coolNow || decision.fan_declined_ppv || justAssigned || withinProgBuffer || !ppvGapOk
    || (isResendStep && !resendAllowed))
    ? null : nextStep;

  // Did the fan ACTUALLY bring up bots/AI recently? If not, the bot must not randomly defend
  // itself ("u think im a bot?") — that plants the idea and it kept doing it out of nowhere.
  const fanAccusedBot = sorted.filter((m) => msgIsFromFan(m, userUuid)).slice(-4)
    .some((m) => mentionsBotTopic(msgText(m)));

  // ANTI-STALL: a warm, calm fan with a fresh step waiting should NOT go dozens of messages with
  // no offer just because the model forgot to set offer_next_ppv (this stranded Sean for 73 msgs).
  // If it's clearly time and the vibe is fine, offer it even if the model didn't flag it.
  const calmVibe = !fanAccusedBot && !decision.fan_declined_ppv;
  // Only nudge an offer when THIS moment is actually hot — use the model's read of the CURRENT turn
  // (decision.interest_level), NOT the stored interest (which stays high from earlier flirting and
  // would fire a PPV into a flat topic like sports). Force it only if: the fan is BEGGING, or the
  // moment is genuinely flirty/heated AND it's been a while with no offer.
  const heatedNow = (decision.interest_level || 0) >= (paidNext ? 7 : 4);
  if (stepToOffer && calmVibe && !decision.offer_next_ppv
      && (decision.fan_requesting_content || (heatedNow && (fan.messages_since_last_step || 0) >= 10))) {
    decision.offer_next_ppv = true;
    console.log(`[loop] ${userUuid}: forcing offer — ${decision.fan_requesting_content ? 'fan begging' : 'heated moment + stalled'}`);
  }

  // ---- SEND (human typing simulation + optional multi-message), non-blocking ----
  // Pass the message we're replying to; if the fan sends another before we finish
  // "reading + typing", we abort and let the next cycle reply to everything at once.
  sendReply(userUuid, decision, stepToOffer, settings, msgUuid(newestFan), regenerate, fanAccusedBot, Boolean(fanMediaNote)).catch((e) =>
    console.error(`[loop] send failed (${userUuid}): ${e.message}`));
}

/** Newest fan-sent message uuid on Fanvue right now (to detect the fan typing more). */
async function newestFanMsgUuid(userUuid) {
  try {
    const res = await fanvue.getMessages(userUuid, 1, 5);
    const fanMsgs = arr(res).filter((m) => msgIsFromFan(m, userUuid));
    if (fanMsgs.length === 0) return null;
    fanMsgs.sort((a, b) => new Date(msgTime(a) || 0) - new Date(msgTime(b) || 0));
    return msgUuid(fanMsgs[fanMsgs.length - 1]);
  } catch { return null; }
}

/** True if YOU (the creator) just sent a manual message — so an in-flight bot reply should
 *  abort instead of stacking on top of what you typed. */
async function creatorJustInterrupted(userUuid) {
  try {
    const res = await fanvue.getMessages(userUuid, 1, 5);
    const sorted = arr(res).sort((a, b) => new Date(msgTime(a) || 0) - new Date(msgTime(b) || 0));
    const newest = sorted[sorted.length - 1];
    if (!newest || msgIsFromFan(newest, userUuid) || isAutomated(newest)) return false;
    const ours = await db.botSentUuids(userUuid);
    return !ours.has(msgUuid(newest)); // outgoing, not automated, not sent by the bot = you
  } catch { return false; }
}

/** New-fan opener follow-up — only if the fan STILL hasn't replied. */
async function sendOpener(userUuid, settings) {
  const fan = await db.getFan(userUuid);
  if (fan?.human_takeover_until && new Date(fan.human_takeover_until) > new Date()) { emitActivity(userUuid, 'idle'); return; }
  // If the fan replied during the wait, don't send the opener — normal handling takes over.
  if (await newestFanMsgUuid(userUuid)) {
    console.log(`[loop] opener skipped for ${userUuid} — fan already replied`);
    emitActivity(userUuid, 'idle');
    return;
  }
  const [text] = applyEmojiPolicy([settings.opener_text || 'hiii whats ur name?'], settings.emoji_frequency);
  const sent = await fanvue.sendMessage(userUuid, { text });
  await db.logMessage(userUuid, 'bot', text, sent?.messageUuid);
  emitActivity(userUuid, 'idle');
  console.log(`[loop] sent opener to ${userUuid}`);
}

/**
 * Sends the reply with human timing: a short "view" delay, then a per-message
 * typing delay before EACH message (supports 1-2 messages), then the optional PPV.
 * Re-checks human takeover before every send so you can always cut in.
 */
async function sendReply(userUuid, decision, nextStep, settings, replyToUuid, regenerate, fanAccusedBot, reactingToMedia) {
  // Stop this reply if YOU took over, OR the fan sent a newer message (they're still
  // typing) — in which case the next cycle replies to the whole burst at once.
  const shouldAbort = async () => {
    const f = await db.getFan(userUuid);
    if (f?.human_takeover_until && new Date(f.human_takeover_until) > new Date()) return 'human took over';
    const newest = await newestFanMsgUuid(userUuid);
    if (replyToUuid && newest && newest !== replyToUuid) return 'fan sent another message';
    // You typed a manual message mid-send -> abort so the bot never stacks on top of you.
    if (await creatorJustInterrupted(userUuid)) return 'creator sent a manual message';
    return null;
  };

  const done = () => emitActivity(userUuid, 'idle');

  // "See" the message a little after it arrives ("reading…" countdown), then re-check. When
  // reacting to a photo/video, react FAST (people respond to a pic right away) — the vision
  // analysis already cost time, so don't add more reading delay on top.
  const viewSec = reactingToMedia ? 0 : randInt(0, settings.view_delay_max_seconds ?? 20);
  emitActivity(userUuid, 'reading', viewSec);
  await sleep(viewSec * 1000);
  let stop = await shouldAbort();
  if (stop) { console.log(`[loop] abort ${userUuid} (${stop})`); done(); return; }

  const fanRow = await db.getFan(userUuid);
  const recentBot = await db.recentBotMessages(userUuid, 10);
  const lastBot = recentBot[0]; // most recent bot line (recentBotMessages is newest-first)

  const name = (fanRow?.known_name || '').trim();
  const hasName = name.length > 1 && name.toLowerCase() !== 'unknown';
  const lineHasName = (s) => hasName && s.toLowerCase().includes(name.toLowerCase());

  // Turn a decision's messages into clean, name-limited candidate lines. `dropRepeats` also
  // filters lines that duplicate recent ones; the lenient pass (false) keeps them as a last
  // resort so the fan is never left in silence.
  const prepare = (rawMessages, dropRepeats = true) => {
    let out = splitIntoMessages(rawMessages || []).map((m) => tameElongation(stripRoleplay((m || '').trim()))).filter(Boolean);
    // Drop bare roleplay emotes the bot should never text ("smirk", "*bites lip*", "giggles").
    out = out.filter((m) => !isBareAction(m));
    // Mid-conversation, drop bare greetings ("heyy", "hey nick", "whats good") — they only belong
    // in an opener; here they mean the model glitched/deflected. (recentBot non-empty = established.)
    if (recentBot.length) out = out.filter((m) => !isBareGreeting(m));
    // Don't repeat the fan's name in back-to-back messages: if the last bot line already used
    // it, strip it from new lines; never use it more than once within this batch either.
    let nameUsed = Boolean(lastBot && lineHasName(lastBot));
    out = out.map((m) => {
      if (nameUsed) return stripName(m, name);
      if (lineHasName(m)) nameUsed = true;
      return m;
    }).map((m) => m.trim()).filter(Boolean);
    // If we already know their name, NEVER send a message asking for it again.
    if (hasName) out = out.filter((m) => !asksForName(m));
    // Don't randomly bring up being a bot/AI unless the fan JUST accused you.
    if (!fanAccusedBot) out = out.filter((m) => !mentionsBotTopic(m));
    // NEVER hand over socials / a number / move off Fanvue.
    out = out.filter((m) => !offersOffPlatform(m));
    // NEVER claim to have sent content (nothing is actually attached to a normal reply), and never
    // say "freebie" or "dms". The system sends real media only via the PPV mechanism.
    out = out.filter((m) => !claimsSentContent(m));
    // Kill the "…huh?" echo crutch if it was used recently (so it can't become a pattern).
    const endsHuh = (s) => /\bhuh\b[!?.\s]*$/i.test((s || '').trim());
    if (recentBot.some(endsHuh)) out = out.filter((m) => !endsHuh(m));
    if (dropRepeats) out = out.filter((m) => !isTooSimilar(m, recentBot));
    return out;
  };

  let msgs = prepare(decision.messages);
  // If everything was a repeat, ask the model AGAIN for a fresh reply that actually answers the
  // fan — up to 2 tries. We never send a repeat; instead we insist on a genuinely new answer.
  for (let attempt = 0; attempt < 2 && msgs.length === 0 && regenerate; attempt++) {
    try {
      console.log(`[loop] reply for ${userUuid} was all repeats — regenerating (try ${attempt + 1})`);
      const d2 = await regenerate(recentBot);
      if (d2?.messages?.length) msgs = prepare(d2.messages);
    } catch (e) { console.warn(`[loop] regenerate failed for ${userUuid}: ${e.message}`); }
  }
  if (msgs.length === 0) {
    // Still nothing NON-repetitive after retries. Do NOT send a repeat; revert the handled flag
    // so the fan isn't left on seen and the next cycle tries fresh again.
    console.log(`[loop] no fresh reply for ${userUuid} — reverting handled flag to retry`);
    if (replyToUuid) await db.updateFan(userUuid, { last_fan_message_uuid: null }).catch(() => {});
    done(); return;
  }

  // Emoji policy (exact pacing via per-fan counter) + multi-message toggle.
  const pol = applyEmojiPolicyStateful(msgs, settings.emoji_frequency, fanRow?.msgs_since_emoji || 0);
  msgs = pol.messages;
  await db.updateFan(userUuid, { msgs_since_emoji: pol.counter });
  if (!settings.multi_message_enabled && msgs.length > 1) msgs = [msgs.join(' ')];
  msgs = msgs.filter((m) => m && m.trim());
  if (msgs.length === 0) { done(); return; }

  for (const text of msgs) {
    const typeSec = randInt(settings.reply_min_seconds, settings.reply_max_seconds);
    emitActivity(userUuid, 'typing', typeSec); // "typing…" countdown
    await sleep(typeSec * 1000);
    stop = await shouldAbort();
    if (stop) { console.log(`[loop] abort ${userUuid} mid-reply (${stop})`); done(); return; }
    const sent = await fanvue.sendMessage(userUuid, { text: text.trim() });
    await db.logMessage(userUuid, 'bot', text.trim(), sent?.messageUuid);
  }

  // Optional PPV step after the text reply. nextStep is the first UNDELIVERED step,
  // so we only ever send content this fan hasn't gotten — never a repeat.
  // Free steps go out readily once the AI wants to (a gift to build excitement);
  // paid steps still require a genuinely warm fan (interest >= 6).
  // Use the higher of this turn's read and the stored interest, so a genuinely warm fan isn't
  // blocked just because the model under-rated interest on one adversarial/quiet turn.
  const interest = Math.max(decision.interest_level || 0, fanRow?.interest_level || 0);
  const ppvOk = decision.offer_next_ppv && nextStep &&
    (nextStep.price_cents === 0 ? interest >= 3 : (interest >= 6 || decision.fan_requesting_content));
  if (ppvOk) {
    if (await shouldAbort()) { done(); return; }
    const ppvSec = randInt(settings.reply_min_seconds, settings.reply_max_seconds);
    emitActivity(userUuid, 'typing', ppvSec);
    await sleep(ppvSec * 1000);
    const price = dynamicPrice(nextStep.price_cents, decision.ppv_price_adjust_pct, settings.price_flex_pct);
    const ppv = await fanvue.sendMessage(userUuid, {
      text: nextStep.teaser || msgs[msgs.length - 1] || '',
      mediaUuids: nextStep.media_uuids,
      price: price > 0 ? price : undefined,
    });
    await db.recordPpvSent(userUuid, nextStep.id, price, ppv?.messageUuid);
    await db.logMessage(userUuid, 'bot', `📎 [PPV step ${nextStep.step_number}${price ? ' $' + (price / 100).toFixed(2) : ' FREE'}] ${nextStep.teaser || ''}`, ppv?.messageUuid);
    await db.updateFan(userUuid, { messages_since_last_step: 0, ppv_cooldown_until: null }); // restart buffer + retry cycle
    if (price === 0) {
      await db.markPpvPurchased(userUuid, nextStep.id);
      await db.updateFan(userUuid, { current_step: nextStep.step_number });
    }
    console.log(`[loop] offered PPV step ${nextStep.step_number} ($${(price / 100).toFixed(2)}) to ${userUuid}`);
  }
  done();
}

/** Suggested price + AI's slight adjustment, clamped to ±flex% and Fanvue's $3 min. */
export function dynamicPrice(baseCents, adjustPct, flexPct = 15) {
  if (!baseCents || baseCents <= 0) return 0; // free stays free
  const flex = Math.max(0, Math.min(50, Number(flexPct) || 0));
  const pct = Math.max(-flex, Math.min(flex, Number(adjustPct) || 0));
  return Math.max(300, Math.round(baseCents * (1 + pct / 100)));
}

/** Check sent-but-unpurchased paid steps; mark purchased + handle completion. */
async function checkPurchases(fan, settings) {
  const progress = await db.progressFor(fan.uuid);
  const pending = progress.filter((p) => p.status === 'sent' && p.price_cents > 0);
  if (pending.length === 0) return;

  const storyline = await db.getStoryline(fan.current_storyline_id);
  const steps = storyline ? await db.getSteps(storyline.id) : [];

  // PRIMARY signal: pull the fan's recent messages and see which PPV messages we sent now
  // have `purchasedAt` set (they bought/unlocked it). This is far more reliable than the
  // inferred purchase-status endpoint, which was silently failing and making the bot nag
  // paying fans about content they already opened.
  let purchasedMsgUuids = new Set();
  try {
    const live = arr(await fanvue.getMessages(fan.uuid, 1, 50));
    purchasedMsgUuids = new Set(
      live.filter((m) => m.purchasedAt || m.purchased_at || m.isPurchased || m.pricing?.USD?.purchasedAt)
        .map((m) => msgUuid(m)));
  } catch (e) {
    console.warn(`[loop] purchase scan failed for ${fan.uuid}: ${e.message}`);
  }

  for (const p of pending) {
    const step = steps.find((s) => s.id === p.step_id);
    if (!step) continue;
    // Confirmed if the exact PPV message we sent is now purchased; fall back to the media
    // endpoint only if we couldn't match the message.
    let bought = p.fanvue_message_uuid && purchasedMsgUuids.has(p.fanvue_message_uuid);
    if (!bought && step.media_uuids?.length) {
      bought = await fanvue.hasPurchasedMedia(fan.uuid, step.media_uuids[0]);
    }
    if (bought) {
      await db.markPpvPurchased(fan.uuid, step.id);
      await db.updateFan(fan.uuid, {
        current_step: Math.max(fan.current_step || 0, step.step_number),
        total_spend_cents: (fan.total_spend_cents || 0) + (p.price_cents || 0),
      });
      console.log(`[loop] ${fan.uuid} purchased step ${step.step_number}`);

      // Finished the whole progression?
      const isLast = step.step_number === Math.max(...steps.map((s) => s.step_number));
      if (isLast) {
        // Enforce a gap of pure chatting before any new progression starts.
        const buffer = settings?.new_progression_buffer_minutes ?? 60;
        const allowedAt = new Date(Date.now() + buffer * 60_000).toISOString();
        await db.updateFan(fan.uuid, { next_progression_allowed_at: allowedAt });
        console.log(`[loop] ${fan.uuid} finished "${storyline.name}" — next progression after ${buffer}m`);

        // In thinking mode the AI picks the next progression later; otherwise advance linearly.
        if (!settings?.thinking_mode) {
          const next = await db.nextStorylineAfter(storyline.order_index);
          if (next) {
            await db.updateFan(fan.uuid, { current_storyline_id: next.id, current_step: 0 });
            console.log(`[loop] ${fan.uuid} advanced to "${next.name}"`);
          }
        }
      }
    }
  }
}

// New fans auto-renew (~$25) ~24h after subscribing, so if they reject/ignore a PPV in that
// window there's no point pushing another sale — we hold ALL selling until the 24h mark and just
// chat normally. Established fans (past 24h) get the normal short cooldown, then a re-offer when
// they warm up. Returns the cooldown end + whether this is the new-fan (long) hold.
const NEW_FAN_MS = 24 * 60 * 60 * 1000;
function rejectionCooldown(fan, settings) {
  const subAt = fan.created_at ? new Date(fan.created_at).getTime() : Date.now();
  if (Date.now() - subAt < NEW_FAN_MS) {
    return { until: new Date(subAt + NEW_FAN_MS).toISOString(), newFan: true };
  }
  return { until: new Date(Date.now() + (settings.ppv_cooldown_minutes || 60) * 60_000).toISOString(), newFan: false };
}

async function hasOutstandingPaidStep(fan_uuid) {
  const progress = await db.progressFor(fan_uuid);
  return progress.some((p) => p.status === 'sent' && p.price_cents > 0);
}

const randInt = (a, b) => Math.floor(Math.random() * (b - a + 1)) + a;

/** Append-only durable memory: add new facts, skip near-duplicates, cap total size. */
function mergeFacts(existing, newFacts) {
  if (!Array.isArray(newFacts) || newFacts.length === 0) return existing || '';
  const lines = (existing || '').split('\n').map((l) => l.replace(/^-\s*/, '').trim()).filter(Boolean);
  const seen = new Set(lines.map((l) => l.toLowerCase()));
  for (const f of newFacts) {
    const clean = (f || '').toString().trim();
    if (clean && !seen.has(clean.toLowerCase())) { lines.push(clean); seen.add(clean.toLowerCase()); }
  }
  // Keep the most recent ~40 facts so memory stays rich but bounded.
  const kept = lines.slice(-40);
  return kept.map((l) => `- ${l}`).join('\n');
}
