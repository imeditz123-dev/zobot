import { fanvue } from './fanvue.js';
import { db } from './db.js';
import * as store from './db.js';

// ============================================================
// Scrape: pull ALL chats + their full message history into Supabase.
// Triggered by the "Sync messages" button on the dashboard.
// Historical outgoing messages are labeled 'creator' (you typed them) —
// which doubles as great training data for the voice model.
// ============================================================

const arr = (r) => (Array.isArray(r) ? r : r?.data || []);
const hasMore = (r) => Boolean(r?.pagination?.hasMore ?? r?.hasMore);
const chatUserUuid = (c) => c.user?.uuid || c.userUuid || c.uuid;
const chatName = (c) => c.user?.displayName || c.user?.handle || c.displayName || null;
const senderUuid = (m) => m.sender?.uuid ?? m.senderUuid ?? null;
// from the fan only if the sender IS that fan; otherwise it's an outgoing (creator) message.
const msgIsFromFan = (m, fanUuid) => senderUuid(m) === fanUuid;
const msgUuid = (m) => m.uuid || m.messageUuid || m.id;
const msgText = (m) => m.text || m.content || '';
const msgTime = (m) =>
  m.createdAt || m.created_at || m.sentAt || m.sent_at ||
  m.timestamp || m.date || m.createdOn || m.updatedAt || null;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Live status the dashboard polls while a sync runs.
// `phase`: 'counting' (measuring total) then 'syncing'. `totalChats` powers the % bar.
export const syncStatus = {
  running: false, phase: null, chats: 0, totalChats: 0, messages: 0,
  startedAt: null, finishedAt: null, error: null,
};

// Fast pass over just the chat list (no messages) to learn the total up front.
async function countChats() {
  let total = 0, page = 1;
  for (;;) {
    const res = await fanvue.listChats(page, 50);
    const chats = arr(res);
    total += chats.length;
    if (chats.length === 0 || !hasMore(res)) break;
    page += 1;
    await sleep(120);
  }
  return total;
}

export async function runSync() {
  if (syncStatus.running) return syncStatus;
  Object.assign(syncStatus, {
    running: true, phase: 'counting', chats: 0, totalChats: 0, messages: 0,
    startedAt: new Date().toISOString(), finishedAt: null, error: null,
  });

  try {
    syncStatus.totalChats = await countChats();
    syncStatus.phase = 'syncing';

    let page = 1;
    for (;;) {
      const res = await fanvue.listChats(page, 50);
      const chats = arr(res);
      if (chats.length === 0) break;

      for (const chat of chats) {
        await syncChat(chat);
        syncStatus.chats += 1;
        await sleep(150); // gentle on the 100 req/60s limit
      }
      if (!hasMore(res)) break;
      page += 1;
    }
    // Recognize PPV you already sent/sold manually so the bot won't repeat it.
    const { reconcileAll } = await import('./reconcile.js');
    await reconcileAll();

    syncStatus.finishedAt = new Date().toISOString();
    await store.updateSettings({ last_synced_at: syncStatus.finishedAt });
  } catch (e) {
    syncStatus.error = e.message;
    console.error('[sync] failed:', e.message);
  } finally {
    syncStatus.running = false;
    store.resetInbox();   // pick up the bulk-synced messages on the next inbox view
  }
  return syncStatus;
}

// ============================================================
// Vault sync: pull all folders + media into vault_media.
// ============================================================
export const vaultStatus = {
  running: false, phase: null, folders: 0, totalFolders: 0, media: 0, error: null, finishedAt: null,
};

async function countFolders() {
  let total = 0, page = 1;
  for (;;) {
    const res = await fanvue.listVaultFolders(page, 50);
    const folders = arr(res);
    total += folders.length;
    if (folders.length === 0 || !hasMore(res)) break;
    page += 1;
    await sleep(120);
  }
  return total;
}

export async function runVaultSync() {
  if (vaultStatus.running) return vaultStatus;
  Object.assign(vaultStatus, {
    running: true, phase: 'counting', folders: 0, totalFolders: 0, media: 0, error: null, finishedAt: null,
  });
  try {
    vaultStatus.totalFolders = await countFolders();
    vaultStatus.phase = 'syncing';

    let page = 1;
    for (;;) {
      const res = await fanvue.listVaultFolders(page, 50);
      const folders = arr(res);
      if (folders.length === 0) break;
      for (const folder of folders) {
        const folderName = folder.name || folder.folderName || folder.uuid;
        await syncFolder(folderName);
        vaultStatus.folders += 1;
        await sleep(150);
      }
      if (!hasMore(res)) break;
      page += 1;
    }
    vaultStatus.finishedAt = new Date().toISOString();
    await store.updateSettings({ last_vault_synced_at: vaultStatus.finishedAt });
  } catch (e) {
    vaultStatus.error = e.message;
    console.error('[vault] failed:', e.message);
  } finally {
    vaultStatus.running = false;
  }
  return vaultStatus;
}

// Fanvue vault media shape (confirmed via probe):
//   { uuid, name, mediaType, description, recommendedPrice, tags:{ importantTags, nsfwCategory, tags, isNsfw } }
// There is no thumbnail/url — `variants` comes back empty — so preview_url stays null.
function mediaTags(m) {
  const t = m.tags || {};
  const set = new Set([...(t.importantTags || []), ...(t.nsfwCategory || []), ...(t.tags || [])]);
  return [...set].slice(0, 8);
}

async function syncFolder(folderName) {
  let page = 1;
  for (;;) {
    const res = await fanvue.listVaultMedia(folderName, page, 50);
    const media = arr(res);
    if (media.length === 0) break;
    const rows = media
      .filter((m) => m.uuid)
      .map((m) => ({
        uuid: m.uuid,
        folder_name: folderName,
        media_type: m.mediaType || m.type || null,
        title: m.name || m.caption || null,
        description: m.description || null,
        tags: mediaTags(m),
        is_nsfw: Boolean(m.tags?.isNsfw),
        recommended_price_cents: m.recommendedPrice ? Math.round(m.recommendedPrice) : null,
        preview_url: null,
        synced_at: new Date().toISOString(),
      }));
    if (rows.length) {
      const { error } = await db.from('vault_media').upsert(rows, { onConflict: 'uuid' });
      if (error) throw error;
      vaultStatus.media += rows.length;
    }
    if (!hasMore(res)) break;
    page += 1;
    await sleep(150);
  }
}

// Pull the most recent messages for ONE fan from Fanvue and store them (idempotent).
// Used when you OPEN a chat, so the thread is always complete + current.
export async function refreshChatMessages(userUuid, pages = 2) {
  for (let page = 1; page <= pages; page++) {
    const res = await fanvue.getMessages(userUuid, page, 50);
    const messages = arr(res);
    if (messages.length === 0) break;
    const rows = messages.filter((m) => msgUuid(m)).map((m) => ({
      fan_uuid: userUuid,
      role: msgIsFromFan(m, userUuid) ? 'fan' : 'creator',
      content: msgText(m),
      media_uuids: Array.isArray(m.mediaUuids) ? m.mediaUuids : [],
      purchased: Boolean(m.purchasedAt),
      ppv_price_cents: m.pricing?.USD?.price ?? null,
      fanvue_message_uuid: msgUuid(m),
      created_at: msgTime(m) || new Date().toISOString(),
    }));
    if (rows.length) {
      await db.from('messages').upsert(rows, { onConflict: 'fanvue_message_uuid', ignoreDuplicates: true });
      store.forgetLoggedFor(userUuid);
    }
    if (!hasMore(res)) break;
    await sleep(120);
  }
}

async function syncChat(chat) {
  const userUuid = chatUserUuid(chat);
  if (!userUuid) return;

  // Make sure the fan exists (new fans default to bot OFF / starting storyline).
  const existing = await store.getFan(userUuid);
  if (!existing) {
    const start = await store.startingStoryline();
    await store.upsertFan(userUuid, {
      display_name: chatName(chat),
      current_storyline_id: start?.id || null,
      bot_enabled: false,
    });
  } else if (chatName(chat) && !existing.display_name) {
    await store.updateFan(userUuid, { display_name: chatName(chat) });
  }

  // Pull every page of messages and bulk-insert (deduped by fanvue uuid).
  let page = 1;
  for (;;) {
    const res = await fanvue.getMessages(userUuid, page, 50);
    const messages = arr(res);
    if (messages.length === 0) break;

    const rows = messages
      .filter((m) => msgUuid(m))
      .map((m) => ({
        fan_uuid: userUuid,
        role: msgIsFromFan(m, userUuid) ? 'fan' : 'creator',
        content: msgText(m),
        media_uuids: Array.isArray(m.mediaUuids) ? m.mediaUuids : [],
        purchased: Boolean(m.purchasedAt),
        ppv_price_cents: m.pricing?.USD?.price ?? null,
        fanvue_message_uuid: msgUuid(m),
        created_at: msgTime(m) || new Date().toISOString(),
      }));

    if (rows.length) {
      const { error } = await db
        .from('messages')
        .upsert(rows, { onConflict: 'fanvue_message_uuid', ignoreDuplicates: true });
      if (error) throw error;
      syncStatus.messages += rows.length;
    }

    if (!hasMore(res)) break;
    page += 1;
    await sleep(150);
  }
}
