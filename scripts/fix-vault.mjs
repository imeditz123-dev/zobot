// Repairs the vault: pulls every vault item from Fanvue and writes
// name/description/tags/nsfw into Supabase, then prints what landed.
//   cd C:\Users\Bhara\Downloads\claude\fanvue-bot
//   node scripts/fix-vault.mjs
import { fanvue } from '../src/fanvue.js';
import { db } from '../src/db.js';

const arr = (r) => (Array.isArray(r) ? r : r?.data || []);
const hasMore = (r) => Boolean(r?.pagination?.hasMore ?? r?.hasMore);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function tagsOf(m) {
  const t = m.tags || {};
  return [...new Set([...(t.importantTags || []), ...(t.nsfwCategory || []), ...(t.tags || [])])].slice(0, 8);
}

let folders = 0, items = 0;
console.log('Fetching vault folders…');
let page = 1;
for (;;) {
  const res = await fanvue.listVaultFolders(page, 50);
  const fs = arr(res);
  if (fs.length === 0) break;
  for (const folder of fs) {
    const name = folder.name || folder.folderName || folder.uuid;
    folders++;
    let mp = 1;
    for (;;) {
      const mres = await fanvue.listVaultMedia(name, mp, 50);
      const media = arr(mres);
      if (media.length === 0) break;
      const rows = media.filter((m) => m.uuid).map((m) => ({
        uuid: m.uuid,
        folder_name: name,
        media_type: m.mediaType || m.type || null,
        title: m.name || m.caption || null,
        description: m.description || null,
        tags: tagsOf(m),
        is_nsfw: Boolean(m.tags?.isNsfw),
        recommended_price_cents: m.recommendedPrice ? Math.round(m.recommendedPrice) : null,
        preview_url: null,
        synced_at: new Date().toISOString(),
      }));
      if (rows.length) {
        const { error } = await db.from('vault_media').upsert(rows, { onConflict: 'uuid' });
        if (error) { console.error('\n❌ DB WRITE FAILED:', error.message); console.error('   (Did you run supabase/upgrade-v4.sql?)'); process.exit(1); }
        items += rows.length;
        process.stdout.write(`\r  ${folders} folders · ${items} items…`);
      }
      if (!hasMore(mres)) break;
      mp++; await sleep(150);
    }
    await sleep(150);
  }
  if (!hasMore(res)) break;
  page++;
}

console.log(`\n\n✅ Wrote ${items} items across ${folders} folders.`);
const { data } = await db.from('vault_media').select('title, media_type, folder_name, is_nsfw, tags, description').limit(5);
console.log('\nSample rows now in your app:');
for (const r of data) {
  console.log(`\n• ${r.title || '(no name!)'}  [${r.media_type}]  folder=${r.folder_name}  nsfw=${r.is_nsfw}`);
  console.log(`  tags: ${(r.tags || []).join(', ')}`);
  console.log(`  desc: ${(r.description || '').slice(0, 90)}…`);
}
process.exit(0);
