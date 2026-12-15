// Instagram connection + reel tracker (read only: it never posts, likes, comments or messages).
//   Connect button -> Facebook Login -> long-lived token -> every Instagram professional account
//   linked to your Facebook Pages. Every 3 h it reads your reels' stats from Meta's official API.
//
// Egress: one small JSON file in a PRIVATE Supabase bucket, downloaded once per boot and only
// uploaded after that (uploads are not egress). Thumbnails load straight from Instagram.
// The token lives in that private file and is never sent to the browser.

import { randomBytes, createHmac } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { db } from './db.js';
import { notify } from './alerts.js';
import { analyzeBatch, analyzeCaption, freeSummary, needsNotes, scoreReel, MATURE_DAYS, MAX_VISION_PER_RUN } from './insta-analyze.js';
import { buildPlaybook, playbookText } from './playbook.js';

const APP_ID = () => (process.env.META_APP_ID || '').trim();
const APP_SECRET = () => (process.env.META_APP_SECRET || '').trim();
const VERSION = process.env.META_GRAPH_VERSION || 'v27.0';
const GRAPH = (process.env.META_GRAPH_BASE || 'https://graph.facebook.com').replace(/\/+$/, '');
const SCOPES = process.env.META_SCOPES || 'instagram_basic,instagram_manage_insights,pages_show_list,pages_read_engagement';
const BUCKET = 'insta-private', STATE_FILE = 'state.json';
const LOCAL_FILE = process.env.INSTA_STATE_FILE || '';      // tests only: keep state on disk
const HOUR = 3600_000, DAY = 24 * HOUR;
const REFRESH_MS = 3 * HOUR, MAX_REELS = 300, MAX_POINTS = 40;
const AUTO_MS = 6 * HOUR;   // how often reels that turned 7 days old get their AI notes

// ---------------------------------------------------------------- state
const blank = () => ({ auth: null, accounts: [], reels: {}, lastRefresh: 0, lastError: '', warned: '', lastAuto: 0, lastAnalysis: null,
  backfill: null,                  // { startedAt, total, pausedUntil } while "Analyze all reels" is not finished
  playbook: null, playbookAt: 0, playbookNotes: 0,   // what works for this account, see playbook.js
  watch: [], found: [], blocked: [],   // creators the finder watches: yours, discovered, and never again (finder.js)
  trends: '', trendsAt: 0, exploredAt: 0,
  made: [] });                     // captions this app wrote, to recognize the reel once it is posted
let S = blank();
let loading = null, loaded = false;

function load() {
  if (loaded) return Promise.resolve();
  if (!loading) loading = doLoad().then(() => { loaded = true; }).finally(() => { loading = null; });
  return loading;
}
async function doLoad() {
  if (LOCAL_FILE) {
    try { S = { ...blank(), ...JSON.parse(await readFile(LOCAL_FILE, 'utf8')) }; } catch (e) { if (e.code !== 'ENOENT') throw e; }
    return;
  }
  // Only "it does not exist yet" may start empty. Any other error throws, so an outage can never
  // make us overwrite the saved stats with a blank file.
  const { data: buckets, error } = await db.storage.listBuckets();
  if (error) throw new Error(`storage unavailable: ${error.message}`);
  const b = buckets.find((x) => x.name === BUCKET);
  if (!b) {
    const { error: e } = await db.storage.createBucket(BUCKET, { public: false, fileSizeLimit: '5MB' });
    if (e) throw new Error(`could not create private storage: ${e.message}`);
    return;
  }
  if (b.public) throw new Error(`storage bucket ${BUCKET} must be private`);
  const { data: list, error: le } = await db.storage.from(BUCKET).list('', { limit: 10 });
  if (le) throw new Error(`storage unavailable: ${le.message}`);
  if (!list.some((f) => f.name === STATE_FILE)) return;
  const { data, error: de } = await db.storage.from(BUCKET).download(STATE_FILE);
  if (de) throw new Error(`could not read saved stats: ${de.message}`);
  S = { ...blank(), ...JSON.parse(await data.text()) };
}
let saving = Promise.resolve();
function save() {
  const body = JSON.stringify(S);
  const job = saving.then(async () => {
    if (LOCAL_FILE) return writeFile(LOCAL_FILE, body);
    const { error } = await db.storage.from(BUCKET).upload(STATE_FILE, Buffer.from(body), { contentType: 'application/json', upsert: true, cacheControl: '0' });
    if (error) throw new Error(`could not save: ${error.message}`);
  });
  saving = job.catch(() => {});
  return job;
}

// ---------------------------------------------------------------- Graph API
async function graph(path, params = {}, token = '') {
  const url = new URL(`${GRAPH}/${VERSION}/${path}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));
  if (token) {
    url.searchParams.set('access_token', token);
    url.searchParams.set('appsecret_proof', createHmac('sha256', APP_SECRET()).update(token).digest('hex'));
  }
  const r = await fetch(url, { signal: AbortSignal.timeout(30000) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) {
    const e = new Error(j.error?.error_user_msg || j.error?.message || `Meta answered ${r.status}`);
    e.code = j.error?.code;
    throw e;
  }
  return j;
}

const pending = new Map();   // state -> { redirect, at }
function redirectUri(req) {
  const base = (process.env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
  if (base) return `${base}/api/oauth/instagram/callback`;
  const host = req.get('x-forwarded-host') || req.get('host');
  const proto = (req.get('x-forwarded-proto') || req.protocol).split(',')[0];
  return `${proto}://${host}/api/oauth/instagram/callback`;
}

const IG_FIELDS = 'id,username,followers_count';
async function findAccounts(token) {
  const found = new Map(), pages = new Map();   // Instagram id -> account, Page id -> Page name
  const add = (ig, page, tok) => { if (ig?.id && !found.has(ig.id)) found.set(ig.id, { id: ig.id, username: ig.username, followers: ig.followers_count || 0, page, token: tok || token }); };
  const addPage = (p) => { pages.set(p.id, p.name || p.id); add(p.instagram_business_account, p.name, p.access_token); };
  const fields = `id,name,access_token,instagram_business_account{${IG_FIELDS}}`;
  let after = '';
  for (let n = 0; n < 5; n++) {
    const r = await graph('me/accounts', { fields, limit: 50, ...(after ? { after } : {}) }, token);
    (r.data || []).forEach(addPage);
    after = r.paging?.next ? r.paging.cursors?.after : '';
    if (!after) break;
  }
  if (found.size) return [...found.values()];

  // Pages owned by a business portfolio are often missing from me/accounts. The token itself still
  // records which Pages and Instagram accounts were ticked, so look those up directly.
  const notes = [];
  const info = (await graph('debug_token', { input_token: token }, `${APP_ID()}|${APP_SECRET()}`)).data || {};
  const ticked = (...names) => [...new Set((info.granular_scopes || []).filter((g) => names.includes(g.scope)).flatMap((g) => g.target_ids || []))];
  for (const id of ticked('pages_show_list', 'pages_read_engagement')) {
    if (pages.has(id)) continue;
    try { addPage(await graph(id, { fields }, token)); } catch (e) { notes.push(`Page ${id}: ${e.message}`); }
  }
  for (const id of ticked('instagram_basic', 'instagram_manage_insights')) {
    if (found.has(id)) continue;
    try { add({ id, ...(await graph(id, { fields: IG_FIELDS }, token)) }, '', ''); } catch (e) { notes.push(`Instagram ${id}: ${e.message}`); }
  }
  if (found.size) return [...found.values()];

  const missing = ['instagram_basic', 'instagram_manage_insights', 'pages_show_list', 'pages_read_engagement'].filter((x) => !(info.scopes || []).includes(x));
  let why;
  if (missing.length) why = `Facebook did not give Zobot these permissions: ${missing.join(', ')}. Add them to your Meta app, then connect again.`;
  else if (pages.size) why = `Zobot can see your Page (${[...pages.values()].join(', ')}), but no Instagram account is linked to it. Link your Instagram to that Page, then connect again.`;
  else why = 'Zobot was not given any Facebook Page. Create a Page if you have none, link your Instagram to it, then connect again and tick both.';
  throw new Error(`Facebook login worked, but: ${why}${notes.length ? ` (${notes.join('; ').slice(0, 300)})` : ''}`);
}

async function finishLogin(code, redirect) {
  const app = { client_id: APP_ID(), client_secret: APP_SECRET() };
  const short = await graph('oauth/access_token', { ...app, redirect_uri: redirect, code });
  const long = await graph('oauth/access_token', { ...app, grant_type: 'fb_exchange_token', fb_exchange_token: short.access_token });
  const accounts = await findAccounts(long.access_token);
  S.accounts = accounts;
  S.auth = { connectedAt: Date.now() };
  S.lastError = ''; S.warned = '';
  await save();
}

// ---------------------------------------------------------------- stats
// Meta marks some of these "in development", so fall back to a smaller set if one is refused.
const METRIC_SETS = [
  ['views', 'reach', 'likes', 'comments', 'shares', 'saved', 'reposts', 'ig_reels_avg_watch_time', 'reels_skip_rate'],
  ['views', 'reach', 'likes', 'comments', 'shares', 'saved', 'ig_reels_avg_watch_time'],
  ['views', 'reach', 'likes', 'comments', 'shares', 'saved'],
];
const SHORT = { saved: 'saves', ig_reels_avg_watch_time: 'watchMs', reels_skip_rate: 'skip' };
let setIdx = 0;
async function insights(mediaId, token) {
  for (let i = setIdx; ; i++) {
    try {
      const r = await graph(`${mediaId}/insights`, { metric: METRIC_SETS[i].join(',') }, token);
      setIdx = i;
      const out = {};
      for (const m of r.data || []) {
        const v = m.values?.[0]?.value ?? m.total_value?.value;
        if (typeof v === 'number') out[SHORT[m.name] || m.name] = v;
      }
      return out;
    } catch (e) {
      if (e.code !== 100 || i + 1 >= METRIC_SETS.length) throw e;
    }
  }
}

let refreshing = null;
function refresh() {
  if (!refreshing) refreshing = doRefresh().finally(() => { refreshing = null; });
  return refreshing;
}
async function doRefresh() {
  await load();
  if (!S.accounts.length) return;
  const now = Date.now();
  const errors = [];
  for (const acc of S.accounts) {
    try {
      const me = await graph(acc.id, { fields: 'username,followers_count' }, acc.token);
      acc.username = me.username || acc.username; acc.followers = me.followers_count ?? acc.followers;
      let after = '', list = [];
      for (let p = 0; p < MAX_REELS / 50; p++) {
        const r = await graph(`${acc.id}/media`, {
          fields: 'id,caption,media_product_type,permalink,thumbnail_url,timestamp', limit: 50, ...(after ? { after } : {}),
        }, acc.token);
        list.push(...(r.data || []));
        after = r.paging?.next ? r.paging.cursors?.after : '';
        if (!after) break;
      }
      list = list.filter((m) => m.media_product_type === 'REELS');
      const due = [];
      for (const m of list) {
        const old = S.reels[m.id];
        const r = S.reels[m.id] = { label: '', points: [], stats: {}, at: 0, ...old,
          id: m.id, account: acc.id, caption: String(m.caption || '').slice(0, 300), url: m.permalink,
          thumb: m.thumbnail_url || '', posted: Date.parse(m.timestamp) || now };
        // A reel posted with one of our captions gets its audience label and hook by itself.
        const made = !old && S.made.find((x) => captionKey(m.caption).startsWith(x.key));
        if (made) { r.label = made.audience; r.hook = made.hook; r.twist = made.twist; }
        // new reels every time, older ones once a day
        if (now - r.posted < 14 * DAY || now - r.at > DAY) due.push(r);
      }
      let cursor = 0, fatal = null;
      await Promise.all(Array.from({ length: 4 }, async () => {
        while (cursor < due.length && !fatal) {
          const r = due[cursor++];
          try {
            const s = await insights(r.id, acc.token);
            if (!Object.keys(s).length) { r.err = 'no stats yet'; continue; }   // Meta returns empty, not 0
            r.stats = { ...r.stats, ...s }; r.at = now; delete r.err;
            if (typeof s.views === 'number') {
              r.points.push([now, s.views]);
              if (r.points.length > MAX_POINTS) r.points.splice(1, 1);          // keep the first point
            }
          } catch (e) {
            r.err = e.message.slice(0, 160);
            if ([4, 17, 32, 190, 613].includes(e.code)) fatal = e;               // rate limit or dead login
          }
        }
      }));
      if (fatal) throw fatal;
    } catch (e) { errors.push({ acc, e }); }
  }
  const keep = Object.values(S.reels).sort((a, b) => b.posted - a.posted).slice(0, MAX_REELS);
  S.reels = Object.fromEntries(keep.map((r) => [r.id, r]));
  S.lastRefresh = now;
  S.lastError = errors.map(({ acc, e }) => `@${acc.username}: ${e.message}`).join(' | ');
  const expired = errors.some(({ e }) => e.code === 190);
  if (expired && S.warned !== 'expired') {
    S.warned = 'expired';
    await notify('Instagram disconnected', 'Open the Reel tracker and tap Connect Instagram again.', { priority: 'default' });
  } else if (!errors.length) S.warned = '';
  await save();
}

const median = (a) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
function speed(r, now) {   // views per hour over roughly the last day
  const last = r.points.at(-1);
  if (!last) return 0;
  const from = r.points.find((p) => last[0] - p[0] <= 26 * HOUR && p !== last);
  if (from) return Math.max(0, (last[1] - from[1]) / ((last[0] - from[0]) / HOUR));
  return now - r.posted < 3 * DAY ? last[1] / Math.max(1, (last[0] - r.posted) / HOUR) : 0;
}
// "Usual" = the middle reel of that account, using reels at least 2 days old.
function usualViews(now = Date.now()) {
  const all = Object.values(S.reels);
  return Object.fromEntries(S.accounts.map((a) => [a.id, median(all.filter((r) => r.account === a.id && now - r.posted > 2 * DAY && r.stats.views != null).map((r) => r.stats.views))]));
}
function view() {
  const now = Date.now();
  const all = Object.values(S.reels);
  const usual = usualViews(now);
  const name = Object.fromEntries(S.accounts.map((a) => [a.id, a.username]));
  const reels = all.filter((r) => name[r.account]).map((r) => {
    const { views, reach, shares = 0, saves = 0 } = r.stats;
    // Scored from the newest numbers every time. Reels under 2 days old are still climbing, so no score yet.
    const m = views != null && usual[r.account] && now - r.posted > 2 * DAY ? scoreReel(r, usual[r.account]) : null;
    const notes = r.analysis?.vision;
    return { id: r.id, account: name[r.account], caption: r.caption, url: r.url, thumb: r.thumb, posted: r.posted, label: r.label, err: r.err,
      ...r.stats, perHour: Math.round(speed(r, now)), times: usual[r.account] && views != null ? +(views / usual[r.account]).toFixed(1) : null,
      sharePct: reach ? +(((shares + saves) / reach) * 100).toFixed(2) : null,
      score: m?.score ?? null, tier: m?.tier ?? null, summary: notes?.overall || (m ? freeSummary(m, analyzeCaption(r.caption)) : ''),
      hasNotes: Boolean(notes), notesError: r.analysis?.error || '' };
  }).sort((a, b) => b.posted - a.posted);
  const groups = {};
  for (const r of reels) if (r.label && r.views != null) (groups[r.label] ||= []).push(r);
  const labels = Object.entries(groups).map(([label, rs]) => ({ label, count: rs.length, medianViews: Math.round(median(rs.map((r) => r.views))),
    medianShare: +median(rs.map((r) => r.sharePct || 0)).toFixed(2) })).sort((a, b) => b.medianViews - a.medianViews);
  return { accounts: S.accounts.map((a) => ({ username: a.username, followers: a.followers, usual: Math.round(usual[a.id]) })), reels, labels };
}

// ---------------------------------------------------------------- analysis
let analyzing = null;   // { startedAt, id } while running. Memory only, so a restart cannot leave it stuck on.
// Meta gives the video file of your own reels. The link is short lived, so ask right before downloading.
async function videoUrl(reel) {
  const acc = S.accounts.find((a) => a.id === reel.account);
  return acc ? (await graph(reel.id, { fields: 'media_url' }, acc.token)).media_url || '' : '';
}
async function analyze(reels, { auto = false, all = false, id = '' } = {}) {
  if (analyzing) return null;
  analyzing = { startedAt: Date.now(), id, all, done: 0, total: reels.length };
  let result;
  try {
    result = await analyzeBatch(reels, usualViews(), { videoUrl, shouldStop: () => all && !S.backfill,
      // Look the reel up again: a stats refresh may have replaced the object in the meantime.
      onResult: async (reelId, analysis) => {
        if (analyzing) analyzing.done++;
        if (!S.reels[reelId]) return;
        S.reels[reelId].analysis = analysis;
        await save().catch((e) => console.warn(`[insta] ${e.message}`));
      } });
  } catch (e) { result = { vision: 0, errors: 1, lastError: e.message.slice(0, 260) }; }
  finally { analyzing = null; }
  S.lastAnalysis = { at: Date.now(), auto, all, id, ...result };
  await save();
  if (result.vision && !result.quotaHit) await updatePlaybook(all).catch((e) => console.warn(`[insta] playbook: ${e.message}`));
  return result;
}
// "Analyze all reels". Saved in the state file, so it picks up where it stopped after a restart.
async function runBackfill() {
  if (!S.backfill || analyzing || S.backfill.pausedUntil > Date.now()) return;
  const result = await analyze(needsNotes(Object.values(S.reels), 0), { all: true });
  if (!S.backfill || !result) return;
  if (result.quotaHit) S.backfill.pausedUntil = Date.now() + AUTO_MS; else S.backfill = null;
  await save();
}

// The playbook is rewritten once 3 more reels have notes.
let playbookBusy = null;
function updatePlaybook(force) {
  if (!playbookBusy) playbookBusy = doPlaybook(force).finally(() => { playbookBusy = null; });
  return playbookBusy;
}
async function doPlaybook(force) {
  const usual = usualViews(), now = Date.now();
  let rows = Object.values(S.reels).filter((r) => r.analysis?.vision && r.stats.views != null && now - r.posted > 2 * DAY)
    .map((r) => ({ r, m: scoreReel(r, usual[r.account]) })).sort((a, b) => b.m.score - a.m.score);
  const count = rows.length;
  if (count < 3 || (!force && S.playbook && count - S.playbookNotes < 3)) return;
  if (count > 60) rows = [...rows.slice(0, 35), ...rows.slice(-25)];      // the best and the worst teach the most
  S.playbook = await buildPlaybook(rows.map(({ r, m }) => {
    const v = r.analysis.vision;
    return { timesUsual: m.times, tier: m.tier, views: r.stats.views, saveSharePct: m.saveShare, watchSec: r.stats.watchMs ? +(r.stats.watchMs / 1000).toFixed(1) : undefined,
      skipPct: r.stats.skip, audience: r.label || undefined, twist: r.twist || undefined, hookText: String(r.hook || v.onScreenText || '').slice(0, 100), caption: r.caption.slice(0, 140),
      video: String(v.story || '').slice(0, 180), people: v.people ? v.people.slice(0, 160) : undefined, outfits: v.outfits ? v.outfits.slice(0, 180) : undefined, worked: (v.strengths || []).slice(0, 3), failed: (v.weaknesses || []).slice(0, 3) };
  }));
  S.playbookAt = now; S.playbookNotes = count;
  await save();
}

// ---------------------------------------------------------------- shared with the finder and the caption writer
const captionKey = (t) => String(t || '').toLowerCase().replace(/\s+/g, ' ').trim().slice(0, 80);
/** Remember captions we wrote: [{ audience, hook, caption, twist }]. Never throws, it is only a nice extra. */
export async function rememberPosts(items) {
  try {
    const add = items.map((i) => ({ key: captionKey(i.caption), audience: String(i.audience || '').slice(0, 40), hook: String(i.hook || '').slice(0, 90), twist: String(i.twist || '').slice(0, 300) })).filter((i) => i.key.length >= 12);
    if (!add.length) return;
    await load();
    S.made = [...add, ...S.made.filter((x) => !add.some((a) => a.key === x.key))].slice(0, 400);
    await save();
  } catch (e) { console.warn(`[insta] ${e.message}`); }
}
/** What works for this account, as text for another prompt. Empty when unknown. */
/** For the page: how much the AI has learned so far. */
export const brainInfo = () => ({ reels: S.playbook ? S.playbookNotes : 0, at: S.playbookAt || 0, full: Boolean(S.playbook?.outfits), running: Boolean(S.backfill), toWatch: needsNotes(Object.values(S.reels), 0).length });
export async function accountGuide() {
  try { await load(); return playbookText(S.playbook); } catch { return ''; }
}
export const tracker = {
  ready: load, save, graph, state: () => S, account: () => S.accounts[0] || null,
  videoUrl: (id) => (S.reels[id] ? videoUrl(S.reels[id]) : ''),
  ownWinners() {
    const usual = usualViews(), now = Date.now(), name = Object.fromEntries(S.accounts.map((a) => [a.id, a.username]));
    return Object.values(S.reels).filter((r) => name[r.account] && r.stats.views != null && now - r.posted > 14 * DAY)
      .map((r) => ({ r, m: scoreReel(r, usual[r.account]) })).filter((x) => x.m.tier === 'top').sort((a, b) => b.m.score - a.m.score)
      .map(({ r, m }) => ({ own: true, url: r.url, platform: 'instagram', creator: name[r.account], caption: r.caption, thumb: r.thumb, posted: r.posted, by: 'views',
        usual: usual[r.account], times: m.times, views: r.stats.views, likes: r.stats.likes ?? null, comments: r.stats.comments ?? null, shares: r.stats.shares ?? null,
        followers: null, ref: { kind: 'own', mediaId: r.id } }));
  },
};

// ---------------------------------------------------------------- routes
export function mountInsta(app) {
  const wrap = (fn) => async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try { await load(); await fn(req, res); } catch (e) { res.status(500).json({ error: e.message }); }
  };
  app.get('/api/insta/state', wrap(async (req, res) => {
    res.json({ configured: Boolean(APP_ID() && APP_SECRET()), connected: S.accounts.length > 0, redirectUri: redirectUri(req),
      lastRefresh: S.lastRefresh, lastError: S.lastError, refreshing: Boolean(refreshing), analyzing, lastAnalysis: S.lastAnalysis, backfill: S.backfill, toWatch: needsNotes(Object.values(S.reels), 0).length,
      matureDays: MATURE_DAYS, playbook: S.playbook, playbookAt: S.playbookAt, playbookNotes: S.playbookNotes, ...view() });
  }));
  const findReel = (id) => (Object.hasOwn(S.reels, String(id)) ? S.reels[String(id)] : null);
  // AI notes for one reel, only sent when opened so the list stays small.
  app.get('/api/insta/notes', wrap(async (req, res) => {
    const v = findReel(req.query.id)?.analysis?.vision;
    if (!v) return res.status(404).json({ error: 'no AI notes for this reel yet' });
    res.json(v);
  }));
  // Watch one reel now, whatever its score. Runs in the background.
  app.post('/api/insta/analyze', wrap(async (req, res) => {
    if (!S.accounts.length) return res.status(400).json({ error: 'connect Instagram first' });
    const one = findReel(req.body?.id);
    if (!one) return res.status(404).json({ error: 'reel not found' });
    if (one.stats.views == null) return res.status(400).json({ error: 'this reel has no stats yet' });
    if (analyzing) return res.json({ started: false });
    analyze([one], { id: one.id }).catch((e) => console.warn(`[insta] analyze: ${e.message}`));
    res.json({ started: true });
  }));
  // Watch every reel that has no AI notes yet. { stop: true } ends it after the current reel.
  app.post('/api/insta/analyze-all', wrap(async (req, res) => {
    if (req.body?.stop) { S.backfill = null; await save(); return res.json({ started: false }); }
    if (!S.accounts.length) return res.status(400).json({ error: 'connect Instagram first' });
    if (!MAX_VISION_PER_RUN) return res.status(400).json({ error: 'AI notes are turned off (INSTA_VISION_BATCH is 0 in Railway)' });
    const total = needsNotes(Object.values(S.reels), 0).length;
    if (!total) return res.json({ started: false });
    S.backfill = { startedAt: Date.now(), total };
    await save();
    runBackfill().catch((e) => console.warn(`[insta] analyze all: ${e.message}`));
    res.json({ started: true });
  }));
  // Password-protected: only someone with the dashboard password can start a connection.
  app.post('/api/insta/connect', wrap(async (req, res) => {
    if (!APP_ID() || !APP_SECRET()) return res.status(400).json({ error: 'META_APP_ID and META_APP_SECRET are not set in Railway yet' });
    for (const [k, v] of pending) if (Date.now() - v.at > 10 * 60_000) pending.delete(k);
    const state = randomBytes(24).toString('hex');
    const redirect = redirectUri(req);
    pending.set(state, { redirect, at: Date.now() });
    const u = new URL(`https://www.facebook.com/${VERSION}/dialog/oauth`);
    u.searchParams.set('client_id', APP_ID());
    u.searchParams.set('redirect_uri', redirect);
    u.searchParams.set('state', state);
    u.searchParams.set('response_type', 'code');
    u.searchParams.set('auth_type', 'rerequest');   // ask again about anything skipped last time
    if (process.env.META_LOGIN_CONFIG_ID) u.searchParams.set('config_id', process.env.META_LOGIN_CONFIG_ID);
    else u.searchParams.set('scope', SCOPES);
    res.json({ url: u.toString() });
  }));
  // Facebook sends the browser back here; only a state we just created is accepted, once.
  app.get('/api/oauth/instagram/callback', async (req, res) => {
    try {
      const p = pending.get(String(req.query.state || ''));
      pending.delete(String(req.query.state || ''));
      if (!p || Date.now() - p.at > 10 * 60_000) throw new Error('That login link expired. Tap Connect again.');
      if (req.query.error) throw new Error(String(req.query.error_description || req.query.error));
      await load();
      await finishLogin(String(req.query.code || ''), p.redirect);
      refresh().catch((e) => console.warn(`[insta] refresh: ${e.message}`));
      res.redirect('/insta.html?connected=1');
    } catch (e) { res.redirect('/insta.html?error=' + encodeURIComponent(e.message)); }
  });
  app.post('/api/insta/refresh', wrap(async (_req, res) => {
    if (!S.accounts.length) return res.status(400).json({ error: 'connect Instagram first' });
    if (Date.now() - S.lastRefresh < 60_000) return res.json({ started: false });
    refresh().catch((e) => console.warn(`[insta] refresh: ${e.message}`));
    res.json({ started: true });
  }));
  app.post('/api/insta/label', wrap(async (req, res) => {
    const r = Object.hasOwn(S.reels, String(req.body.id)) && S.reels[String(req.body.id)];
    if (!r) return res.status(404).json({ error: 'reel not found' });
    r.label = String(req.body.label || '').trim().slice(0, 40);
    await save();
    res.json({ ok: true });
  }));
  app.post('/api/insta/disconnect', wrap(async (_req, res) => {
    S.accounts = []; S.auth = null; await save(); res.json({ ok: true });
  }));

  if (process.env.RAILWAY_ENVIRONMENT || process.env.INSTA_TRACK === '1') {
    const tick = async () => {
      await load();
      if (S.accounts.length && Date.now() - S.lastRefresh > REFRESH_MS) await refresh();
      if (!S.accounts.length || analyzing || !MAX_VISION_PER_RUN) return;
      if (S.backfill) return runBackfill();
      if (Date.now() - S.lastAuto > AUTO_MS) {
        S.lastAuto = Date.now();
        const ready = needsNotes(Object.values(S.reels)).slice(0, MAX_VISION_PER_RUN);
        if (ready.length) await analyze(ready, { auto: true });
      }
    };
    setInterval(() => tick().catch((e) => console.warn(`[insta] ${e.message}`)), 10 * 60_000).unref();
  }
}
