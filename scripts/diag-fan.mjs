// Explains why the bot is / isn't replying to a given fan.
//   node scripts/diag-fan.mjs bryson
import { db, getSettings } from '../src/db.js';
import { fanvue } from '../src/fanvue.js';

const term = (process.argv[2] || '').toLowerCase();
const arr = (r) => (Array.isArray(r) ? r : r?.data || []);
const now = new Date();

const s = await getSettings();
console.log('\n=== global ===');
console.log('  master_enabled:', s.master_enabled, '| deployment_mode:', s.deployment_mode);

const { data: fans } = await db.from('fans').select('*');
const f = (fans || []).find((x) => (x.display_name || '').toLowerCase().includes(term) || (x.known_name || '').toLowerCase().includes(term));
if (!f) { console.log(`\nNo fan matching "${term}" in DB.`); process.exit(0); }

console.log('\n=== fan:', f.display_name, '===');
console.log('  uuid:', f.uuid);
console.log('  bot_enabled:', f.bot_enabled, '| status:', f.status);
console.log('  human_takeover_until:', f.human_takeover_until, f.human_takeover_until && new Date(f.human_takeover_until) > now ? '  <-- ACTIVE (bot muted!)' : '');
console.log('  ppv_cooldown_until:', f.ppv_cooldown_until);
console.log('  last_fan_message_uuid:', f.last_fan_message_uuid);

// what does the reply gate say?
const reasons = [];
if (!s.master_enabled) reasons.push('MASTER SWITCH IS OFF (bot paused globally)');
if (f.status === 'paused') reasons.push('this fan is PAUSED');
if ((s.deployment_mode === 'whitelist' || s.deployment_mode === 'new_only') && !f.bot_enabled) reasons.push(`mode is ${s.deployment_mode} and this fan has bot_enabled=false`);
if (f.human_takeover_until && new Date(f.human_takeover_until) > now) reasons.push('human-takeover is active (you typed recently)');

// live newest message
const live = arr(await fanvue.getMessages(f.uuid, 1, 6));
live.sort((a, b) => new Date(a.sentAt || 0) - new Date(b.sentAt || 0));
const newest = live[live.length - 1];
console.log('\n=== newest message on Fanvue ===');
if (newest) {
  const fromFan = (newest.sender?.uuid) === f.uuid;
  console.log(`  from ${fromFan ? 'FAN' : 'you/bot'}: "${(newest.text || '').slice(0, 50)}"  uuid=${newest.uuid}`);
  console.log(`  type: ${newest.type || 'normal'}`);
  if (!fromFan) reasons.push('newest message is OUTGOING (not from the fan) — bot only replies to a fan message');
  if (f.last_fan_message_uuid === newest.uuid) reasons.push('this fan message was ALREADY handled (last_fan_message_uuid matches)');
}

console.log('\n=== WHY THE BOT ' + (reasons.length ? 'is NOT replying' : 'SHOULD reply') + ' ===');
if (reasons.length === 0) console.log('  No blockers found — it should reply on the next poll (~45s). Is `npm start` running?');
else reasons.forEach((r) => console.log('  • ' + r));
process.exit(0);
