// One-time repair: fixes blank fan names and pulls the latest messages for every
// chat into the DB right now (what the running bot does automatically each poll).
//   node scripts/ingest-now.mjs
import { fanvue } from '../src/fanvue.js';
import * as db from '../src/db.js';
import { refreshChatMessages } from '../src/sync.js';

const arr = (r) => (Array.isArray(r) ? r : r?.data || []);
const hasMore = (r) => Boolean(r?.pagination?.hasMore ?? r?.hasMore);
const recent = (t) => t && (Date.now() - new Date(t)) < 5 * 864e5; // active in last 5 days

let namesFixed = 0, threads = 0, page = 1;
for (;;) {
  const res = await fanvue.listChats(page, 50);
  const chats = arr(res);
  if (chats.length === 0) break;

  for (const c of chats) {
    const uid = c.user?.uuid;
    if (!uid) continue;
    const name = c.user?.displayName || c.user?.handle || null;

    const existing = await db.getFan(uid);
    if (!existing) {
      const start = await db.startingStoryline();
      await db.upsertFan(uid, { display_name: name, current_storyline_id: start?.id || null, bot_enabled: false });
    } else if (name && existing.display_name !== name) {
      await db.updateFan(uid, { display_name: name });
      namesFixed++;
    }

    // Pull the full recent thread for anyone active recently (so the inbox is complete now).
    if (recent(c.lastMessage?.sentAt)) {
      try { await refreshChatMessages(uid, 2); threads++; } catch (e) { console.warn('  refresh failed', uid, e.message); }
    } else if (c.lastMessage?.uuid) {
      const fromFan = c.lastMessage.senderUuid === uid;
      await db.logMessage(uid, fromFan ? 'fan' : 'creator', c.lastMessage.text || '', c.lastMessage.uuid, c.lastMessage.sentAt || null);
    }
    process.stdout.write(`\r  names fixed: ${namesFixed} | active threads pulled: ${threads}`);
  }
  if (!hasMore(res)) break;
  page++;
}
console.log('\n✅ done. Refresh your dashboard Fans tab.');
process.exit(0);
