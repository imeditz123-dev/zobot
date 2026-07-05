// Runs the bot's reply pipeline for ONE fan right now (proves it works + delivers a reply).
//   node scripts/reply-now.mjs swordtail
import { fanvue } from '../src/fanvue.js';
import { getSettings } from '../src/db.js';
import { handleChat } from '../src/loop.js';

const term = (process.argv[2] || '').toLowerCase();
const arr = (r) => (Array.isArray(r) ? r : r?.data || []);

const settings = await getSettings();
console.log('master_enabled:', settings.master_enabled, '| mode:', settings.deployment_mode);

let chat = null;
for (let page = 1; page <= 6 && !chat; page++) {
  const chats = arr(await fanvue.listChats(page, 50));
  chat = chats.find((c) => (c.user?.displayName || '').toLowerCase().includes(term));
  if (chats.length < 50) break;
}
if (!chat) { console.log('chat not found'); process.exit(0); }
console.log('found:', chat.user.displayName, chat.user.uuid);

console.log('running handleChat… (watch for [loop] logs; reply sends after the human delay)');
await handleChat(chat, settings);

// handleChat schedules the actual send in the background — keep alive so it completes.
await new Promise((r) => setTimeout(r, 75000));
console.log('done (waited 75s for the delayed send).');
process.exit(0);
