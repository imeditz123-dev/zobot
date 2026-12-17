// "Scrolls" TikTok without any account and looks for small outliers: videos under 1M views that did far better than
// that creator normally does. Those are proven, but not everywhere yet.
//   1. Doors to creators: the US trending feed, a few hashtags, creators the AI found, and creators of videos she liked.
//   2. TikTok's own public embed shows a creator's followers and the views of the last videos. The middle one is their
//      "usual", and every video far above it becomes a candidate. So what counts is the result, not the hashtag.
//   3. For the best ones: length, what people say in the comments, and a few frames of the real video.
// The feed, comments and files come from TikWM, the service the app already downloads TikToks with (one request a second).

import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FFMPEG, run } from './bin.js';
import { soundsUnderage } from './twist.js';
import { askGemini } from './playbook.js';

const HOUR = 3600_000, DAY = 24 * HOUR;
export const MAX_VIEWS = 1_000_000;         // above this it is already everywhere
const MIN_VIEWS = 8_000, MIN_TIMES = 4, MAX_AGE = 60 * DAY, MAX_SECONDS = 40, PROFILE_KEEP = 12 * HOUR;
const FEED_CALLS = 4, TAGS_PER_RUN = 10, PROFILES_PER_RUN = 120;
const REGIONS = new Set(['US', 'CA', 'GB', 'IE', 'AU', 'NZ']);
// Only doors to creators who film themselves and get a reaction. The videos that come out do not need the hashtag.
const TAGS = ['tallgirl', 'girlswholift', 'girlswithtattoos', 'countrygirl', 'socialexperiment', 'gymgirl', 'armwrestling', 'hottake', 'streetinterview', 'altgirl',
  'musclemommy', 'polefitness', 'dateprank', 'redhead', 'gamergirl', 'womeninbluecollar', 'flexibility', 'transformation', 'couplecomedy', 'bodybuildinggirl',
  'boxinggirl', 'shortgirlproblems', 'girlswhohunt', 'confidencetok', 'strongwoman', 'heightdifference', 'publicprank', 'curvygirl', 'mechanicgirl', 'storytime',
  'glowup', 'gymhumor', 'wouldyourather', 'rateme', 'girlswhofish', 'bartender', 'reactionvideo', 'dancechallenge'];
const PHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const DESKTOP = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const median = (a) => { const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return !s.length ? 0 : s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
export async function each(list, workers, fn) { const todo = [...list]; await Promise.all(Array.from({ length: workers }, async () => { while (todo.length) await fn(todo.shift()); })); }

// ---------------------------------------------------------------- TikWM, one request a second
let line = Promise.resolve(), nextAt = 0;
function ask(path) {
  const job = line.then(async () => {
    await sleep(Math.max(0, nextAt - Date.now()));
    nextAt = Date.now() + 1150;
    const r = await fetch(`https://www.tikwm.com/api/${path}`, { headers: { 'User-Agent': PHONE }, signal: AbortSignal.timeout(20000) });
    const j = await r.json().catch(() => null);
    if (j?.code !== 0) throw new Error(j?.msg || `HTTP ${r.status}`);
    return j.data;
  });
  line = job.catch(() => {});
  return job;
}
const ids = new Map();              // hashtag -> TikTok's id for it
async function byTag(tag) {
  if (!ids.has(tag)) {
    const list = (await ask(`challenge/search?keywords=${encodeURIComponent(tag)}&count=5`))?.challenge_list || [];
    ids.set(tag, (list.find((c) => c.cha_name?.toLowerCase() === tag) || list[0])?.id || '');
  }
  return ids.get(tag) ? (await ask(`challenge/posts?challenge_id=${ids.get(tag)}&count=35&cursor=0`))?.videos || [] : [];
}

// ---------------------------------------------------------------- one creator: what is normal, and what stood out
const profiles = new Map();         // name -> { at, followers, videos }
/** { followers, videos: [{ url, views, usual, times, ... }] } from TikTok's public embed. Throws when the account cannot be read. */
export async function readCreator(name) {
  const had = profiles.get(name);
  if (had && Date.now() - had.at < PROFILE_KEEP) return had;
  const r = await fetch(`https://www.tiktok.com/embed/@${encodeURIComponent(name)}`, { headers: { 'User-Agent': DESKTOP, 'Accept-Language': 'en' }, signal: AbortSignal.timeout(20000) });
  const state = (await r.text()).match(/<script id="__FRONTITY_CONNECT_STATE__"[^>]*>(.*?)<\/script>/s)?.[1];
  if (!r.ok || !state) throw new Error(`TikTok did not show this account (${r.status})`);
  const d = Object.values(JSON.parse(state).source?.data || {}).find((x) => x?.videoList);
  if (!d?.userInfo?.uniqueId) throw new Error('TikTok has no public account with this name');
  const all = d.videoList.filter((v) => v.id && !v.privateItem && v.playCount != null).map((v) => ({ v, posted: Number(BigInt(v.id) >> 32n) * 1000 }));
  const followers = d.userInfo.followerCount ?? null;
  const videos = all.map(({ v, posted }, i) => {
    const usual = Math.max(200, median(all.filter((x, n) => n !== i && Date.now() - x.posted > DAY).map((x) => x.v.playCount)));
    return { url: `https://www.tiktok.com/@${name}/video/${v.id}`, platform: 'tiktok', scrolled: true, creator: name, caption: String(v.desc || '').slice(0, 300), slides: !v.height,
      thumb: v.coverUrl || v.originCoverUrl || '', posted, views: v.playCount, likes: null, comments: null, shares: null, followers, by: 'views',
      usual: all.length > 4 ? Math.round(usual) : 0, times: all.length > 4 ? +(v.playCount / usual).toFixed(1) : 0 };
  });
  const out = { at: Date.now(), followers, videos };
  if (profiles.size > 1500) profiles.clear();
  profiles.set(name, out);
  return out;
}

/** Big jump over the usual, small enough to be new to most people, and recent. 0 = not an outlier. */
export function outlier(v) {
  if (!(v.views >= MIN_VIEWS && v.views < MAX_VIEWS) || v.slides || Date.now() - v.posted > MAX_AGE || Date.now() - v.posted < 6 * HOUR) return 0;
  const reach = v.followers ? v.views / v.followers : 0;
  if (!(v.times >= MIN_TIMES || (v.times >= 2 && reach >= 5))) return 0;
  return (Math.log2(Math.min(v.times, 150)) + Math.min(3, Math.log2(1 + reach)) * 0.7) * (v.views < 100_000 ? 2 : v.views < 300_000 ? 1.4 : v.views < 600_000 ? 1.15 : 1) / (1 + (Date.now() - v.posted) / (45 * DAY));
}

// ---------------------------------------------------------------- looking around
const WISH = `Turn her message into TikTok hashtags that lead to creators who make that kind of video. 3 to 6 real, popular hashtags that people actually use, without #, lowercase, no spaces,
from exact to broader. Adults only: never hashtags about teens, school, students or children. When she wants videos without saying which kind, use popular hashtags of women
who do something surprising. Return an empty list only when she asks a question and wants no videos.`;
const fit = (t) => t.length > 2 && t.length < 40 && !soundsUnderage(t) && !/teen|school|student|kid|minor|fyp|foryou|viral|trend/.test(t);
async function wishTags(wish) {
  const r = await askGemini({ system: WISH, temperature: 0.3, parts: [{ text: `Her message: ${wish}` }],
    schema: { type: 'object', required: ['tags'], properties: { tags: { type: 'array', items: { type: 'string' } } } } });
  return [...new Set((r.tags || []).map((t) => String(t).toLowerCase().replace(/[^a-z0-9]/g, '')).filter(fit))].slice(0, 6);
}

const known = new Map();            // creators seen while scrolling -> { topic, at: when their videos were last read }
let turn = Math.floor(Math.random() * TAGS.length), busy = Promise.resolve();
/**
 * wish: what she asked for. seeds: creators that are always read (liked, hers, found by the AI). taste: hashtags of videos she liked.
 * Returns { videos, topics, error }: outliers, best first.
 */
export function scroll(o = {}) {
  const run = busy.then(() => doScroll(o));
  busy = run.catch(() => {});
  return run;
}
let waiting = 0;
/** Enough found in the background already? Then a search only has to read her likes and go straight to judging. */
export const warm = () => waiting >= 150;
async function doScroll({ wish = '', seeds = [], taste = [], quick = false }) {
  const topics = wish ? await wishTags(wish).catch(() => []) : [];
  if (wish && !topics.length) return { videos: [], topics, error: '' };       // only a question
  const tags = wish ? topics : [...new Set([...taste.filter(fit).slice(0, 3), ...Array.from({ length: quick ? 0 : TAGS_PER_RUN }, () => TAGS[turn++ % TAGS.length])])];
  const errors = [];
  let fails = 0;
  const meet = (list, topic) => { for (const v of Array.isArray(list) ? list : []) {
    const name = v.author?.unique_id;
    if (name && REGIONS.has(v.region) && !v.is_ad && !soundsUnderage(v.title || '') && (!known.has(name) || wish)) known.set(name, { topic, at: known.get(name)?.at || 0 });
  } };
  for (const step of [...(wish ? [] : Array(quick ? 0 : FEED_CALLS).fill('')), ...tags]) {
    try { meet(step ? await byTag(step) : await ask('feed/list?region=US&count=30'), step || 'trending'); fails = 0; } catch (e) {
      errors.push(`TikWM: ${e.message}`);
      if (++fails >= 3) break;               // the service is down or refuses us: stop asking
    }
  }
  // Read the creators: hers and the liked ones every time, then the ones not read for longest.
  for (const s of seeds) known.set(s, { topic: 'known', at: 0 });
  const order = [...known].sort((a, b) => (b[1].topic === 'known') - (a[1].topic === 'known') || topics.includes(b[1].topic) - topics.includes(a[1].topic) || a[1].at - b[1].at);
  let read = 0, bad = 0;
  await each(order.slice(0, quick ? 40 : PROFILES_PER_RUN).map(([n]) => n), 12, async (name) => {
    if (bad > 12 && !read) return;
    try { await readCreator(name); read++; } catch (e) { bad++; if (bad < 3) errors.push(e.message); if (/no public account/.test(e.message)) known.delete(name); }
    if (known.has(name)) known.get(name).at = Date.now();
  });
  if (known.size > 1200) for (const [n] of order.slice(900)) known.delete(n);
  const videos = [...known].flatMap(([name, k]) => (profiles.get(name)?.videos || []).map((v) => ({ ...v, topic: k.topic, seed: k.topic === 'known' })))
    .filter((v) => outlier(v) && !soundsUnderage(v.caption)).sort((a, b) => outlier(b) - outlier(a));
  console.log(`[scroll] ${wish ? 'wish' : 'daily'}: ${tags.join(', ')}: ${read} creators read, ${videos.length} outliers${errors.length ? `, problems: ${[...new Set(errors)].join('; ').slice(0, 160)}` : ''}`);
  waiting = videos.length;
  return { videos, topics, error: !read && !videos.length ? `TikTok could not be read (${(errors[0] || 'no answer').slice(0, 120)})` : '' };
}

// ---------------------------------------------------------------- a closer look at one video
const details = new Map();
/** Adds seconds, likes, comments, shares and what people say. Returns { v, frames } or null when it is too long or gone. */
export async function closeLook(v) {
  if (!v.scrolled) return { v, frames: [] };
  let d = details.get(v.url);
  if (!d) {
    const info = await ask(`?url=${encodeURIComponent(v.url)}`).catch(() => null);
    if (!info?.duration || info.images?.length || info.duration > MAX_SECONDS || !REGIONS.has(info.region || 'US')) { details.set(v.url, { no: true }); return null; }
    const said = (await ask(`comment/list?count=30&url=${encodeURIComponent(v.url)}`).catch(() => null))?.comments || [];
    d = { seconds: info.duration, likes: info.digg_count ?? null, comments: info.comment_count ?? null, shares: info.share_count ?? null, play: info.play, id: info.id,
      said: said.sort((a, b) => b.digg_count - a.digg_count).map((c) => String(c.text || '').replace(/\s+/g, ' ').slice(0, 90)).filter(Boolean).slice(0, 10), frames: null };
    if (details.size > 800) details.clear();
    details.set(v.url, d);
  }
  if (d.no) return null;
  const { play, id, frames, no, ...facts } = d;
  return { v: { ...v, ...facts }, frames: await framesOf(d).catch(() => []) };
}
async function framesOf(d) {
  const dir = join(tmpdir(), `look_${randomBytes(5).toString('hex')}`), file = join(dir, 'v.mp4'), shots = [];
  await mkdir(dir, { recursive: true });
  try {
    for (const url of [d.play, `https://www.tikwm.com/video/media/play/${d.id}.mp4`]) {
      try {
        const r = await fetch(url, { headers: { 'User-Agent': PHONE, Referer: 'https://www.tikwm.com/' }, signal: AbortSignal.timeout(25000) });
        if (!r.ok || Number(r.headers.get('content-length') || 0) > 25e6) continue;
        const buf = Buffer.from(await r.arrayBuffer());
        if (buf.length > 20000) { await writeFile(file, buf); break; }
      } catch { /* next one */ }
    }
    for (const [i, f] of [0.05, 0.35, 0.65, 0.92].entries()) {
      const p = join(dir, `${i}.jpg`);
      await run(FFMPEG, ['-y', '-ss', (d.seconds * f).toFixed(2), '-i', file, '-frames:v', '1', '-vf', 'scale=384:384:force_original_aspect_ratio=decrease', '-q:v', '3', p], { timeoutMs: 20000 });
      shots.push({ inlineData: { mimeType: 'image/jpeg', data: (await readFile(p)).toString('base64') } });
    }
    return shots;
  } finally { await rm(dir, { recursive: true, force: true }).catch(() => {}); }
}
