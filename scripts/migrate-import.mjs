// One-time migration: load data from the old Supabase cluster dump into the NEW project.
// Prereqs: (1) schema-migrate.sql already run in the new project's SQL Editor,
//          (2) .env already updated to the NEW project's SUPABASE_URL + SERVICE_ROLE_KEY.
// Source: a supabase-export-*.json (direct DB export, includes messages) or a db_cluster-*.backup.gz
// dashboard dump (messages skipped, re-synced from Fanvue). Always skips `fanvue_auth` (reconnect fresh).
import zlib from 'node:zlib';
import fs from 'node:fs';
import { db } from '../src/db.js';

// Pass a file path, or it uses the newest export/backup in your Downloads folder.
const DL = 'C:/Users/Bhara/Downloads';
const SRC = process.argv[2] || (() => {
  const f = fs.readdirSync(DL)
    .filter((n) => /^supabase-export-.*\.json$/.test(n) || /^db_cluster-.*\.backup\.gz$/.test(n))
    .map((n) => ({ n, t: fs.statSync(DL + '/' + n).mtimeMs }))
    .sort((a, b) => b.t - a.t)[0];
  return f && DL + '/' + f.n;
})();
if (!SRC) { console.error('No supabase-export-*.json or db_cluster-*.backup.gz found in Downloads'); process.exit(1); }
console.log('Importing from', SRC);
const isJson = SRC.endsWith('.json');
const json = isJson ? JSON.parse(fs.readFileSync(SRC, 'utf8')) : null;
const lines = isJson ? [] : zlib.gunzipSync(fs.readFileSync(SRC)).toString('utf8').split('\n');

const BOOL = new Set(['master_enabled', 'multi_message_enabled', 'thinking_mode', 'opener_enabled',
  'opener_sent', 'bot_enabled', 'is_starting', 'active', 'is_nsfw', 'purchased']);
const ARR = new Set(['media_uuids', 'tags']);
const JSONB = new Set(['training_profile', 'last_cycle_stats']);

function unesc(v) {
  if (v === '\\N') return null;
  return v.replace(/\\(.)/g, (m, c) => ({ n: '\n', t: '\t', r: '\r', '\\': '\\', b: '\b', f: '\f', v: '\v' }[c] ?? c));
}
function parseArr(s) {
  if (s == null) return null;
  const inner = s.replace(/^\{|\}$/g, '');
  if (inner === '') return [];
  return inner.split(',').map((x) => x.replace(/^"|"$/g, ''));
}
function coerce(col, val) {
  if (val === null) return null;
  if (BOOL.has(col)) return val === 't' || val === 'true';
  if (ARR.has(col)) return parseArr(val);
  if (JSONB.has(col)) { try { return JSON.parse(val); } catch { return val; } }
  return val;
}
function parseCopy(table) {
  const re = new RegExp('^COPY public\\.' + table + ' \\(([^)]*)\\) FROM stdin;');
  const i = lines.findIndex((l) => re.test(l));
  if (i === -1) return [];
  const cols = lines[i].match(re)[1].split(',').map((s) => s.trim());
  const rows = [];
  for (let j = i + 1; j < lines.length; j++) {
    if (lines[j] === '\\.') break;
    const raw = lines[j].split('\t');
    const obj = {};
    cols.forEach((c, k) => { obj[c] = coerce(c, unesc(raw[k])); });
    rows.push(obj);
  }
  return rows;
}

// FK-safe order: parents before children.
const order = ['ppv_storylines', 'ppv_steps', 'fans', 'vault_media', 'bot_settings', 'fan_ppv_progress', ...(isJson ? ['messages'] : [])];
const pk = {
  ppv_storylines: 'id', ppv_steps: 'id', fans: 'uuid', vault_media: 'uuid',
  bot_settings: 'id', fan_ppv_progress: 'fan_uuid,step_id', messages: 'fanvue_message_uuid',
};

for (const t of order) {
  let rows = isJson ? (json.tables[t] || []) : parseCopy(t);
  if (t === 'messages') {
    // keep only columns the bot uses; rows without a Fanvue id (rare) are inserted as-is
    rows = rows.map((r) => { const { id, ...rest } = r; return rest; });
    const withId = rows.filter((r) => r.fanvue_message_uuid), noId = rows.filter((r) => !r.fanvue_message_uuid);
    for (let b = 0; b < noId.length; b += 500) await db.from('messages').insert(noId.slice(b, b + 500));
    rows = withId;
  }
  if (t === 'fan_ppv_progress') rows = rows.map((r) => { const { id, ...rest } = r; return rest; }); // drop identity id
  if (t === 'vault_media') rows = rows.map((r) => { const { duration_seconds, ...rest } = r; return rest; }); // legacy column not in schema
  if (!rows.length) { console.log(t.padEnd(18) + '0 rows'); continue; }
  let done = 0;
  for (let b = 0; b < rows.length; b += 500) {
    const batch = rows.slice(b, b + 500);
    const { error } = await db.from(t).upsert(batch, { onConflict: pk[t] });
    if (error) { console.log(t.padEnd(18) + 'ERROR after ' + done + ': ' + error.message); break; }
    done += batch.length;
  }
  console.log(t.padEnd(18) + 'imported ' + done + '/' + rows.length);
}
console.log('\n✅ data import complete');
process.exit(0);
