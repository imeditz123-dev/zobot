// Diagnoses why a chat isn't showing. Checks the DB and live Fanvue side by side.
//   node scripts/diag-chat.mjs dinosaur
import { db } from '../src/db.js';
import { fanvue } from '../src/fanvue.js';

const term = (process.argv[2] || 'dinosaur').toLowerCase();
const arr = (r) => (Array.isArray(r) ? r : r?.data || []);

// 1) Is the fan in the DB?
const { data: fans } = await db.from('fans').select('uuid, display_name, known_name, bot_enabled, status, last_seen_at');
const match = (fans || []).filter((f) => (f.display_name || '').toLowerCase().includes(term) || (f.known_name || '').toLowerCase().includes(term));
console.log(`\n=== fans in DB matching "${term}" ===`);
if (match.length === 0) {
  console.log('  NONE. (Total fans in DB:', (fans || []).length, ')');
} else {
  for (const f of match) console.log(`  ${f.display_name} | uuid=${f.uuid} | bot_enabled=${f.bot_enabled} | status=${f.status}`);
}

// 2) Find them live on Fanvue (search first few pages of chats)
console.log(`\n=== searching Fanvue chats for "${term}" ===`);
let found = null;
for (let page = 1; page <= 5 && !found; page++) {
  const chats = arr(await fanvue.listChats(page, 50));
  for (const c of chats) {
    const name = (c.user?.displayName || c.user?.handle || '').toLowerCase();
    if (name.includes(term)) { found = c; break; }
  }
  if (chats.length < 50) break;
}
if (!found) {
  console.log('  Not found in your first 250 Fanvue chats.');
} else {
  const uid = found.user?.uuid;
  console.log(`  FOUND on Fanvue: ${found.user?.displayName} | uuid=${uid}`);
  console.log(`  lastMessage: "${(found.lastMessage?.text || '').slice(0, 60)}" at ${found.lastMessage?.sentAt} (senderUuid=${found.lastMessage?.senderUuid})`);
  console.log(`  fan uuid === sender? ${found.lastMessage?.senderUuid === uid} (true = last msg is FROM the fan)`);

  // 3) messages in DB for this fan
  const { data: dbMsgs, count } = await db.from('messages').select('role, content, created_at', { count: 'exact' }).eq('fan_uuid', uid).order('created_at', { ascending: false }).limit(5);
  console.log(`\n=== messages in DB for this fan: ${count} total ===`);
  for (const m of (dbMsgs || []).reverse()) console.log(`  [${m.role}] ${(m.content || '').slice(0, 50)}`);

  // 4) live messages from Fanvue
  const live = arr(await fanvue.getMessages(uid, 1, 5));
  console.log(`\n=== last messages LIVE from Fanvue (${live.length}) ===`);
  for (const m of live) console.log(`  from ${m.sender?.uuid === uid ? 'FAN' : 'you/bot'}: ${(m.text || '').slice(0, 50)}`);
}
process.exit(0);
