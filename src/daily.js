// Daily drops: every day the morning scout (a scheduled Claude task on your PC) posts up to 10
// rising reels + fresh outfit images here. At 12:00 PM Central you get a push with today's picks.
// Tap "Make it" on up to 3 and each one runs by itself:
//   download -> safety + "is there a guy?" check (Gemini) -> trim to 15 s -> Wan 3.0 with your locked
//   references (face, top, lower body, guy) and today's outfit -> audience copies for Instagram and
//   TikTok (different hooks, captions, hashtags and text style) -> one zip "folder" per platform.
//
// Egress: picks + outfits are a tiny JSON file in Supabase Storage (written when it changes, read once
// per boot). Videos, copies and zips are Railway temp files like the rest of Recreate.

import express from 'express';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { GoogleGenerativeAI, HarmCategory, HarmBlockThreshold } from '@google/generative-ai';
import { config } from './config.js';
import { db } from './db.js';
import { core } from './recreate.js';
import { wavespeedRun } from './reels.js';
import { run, FFMPEG } from './bin.js';
import { notify, noteGemini } from './alerts.js';
import { buildPlatformCopies, writeZip, DEFAULT_AUDIENCES } from './variants.js';

const { jobs, files, makeJob, logLine, registerFile, fileUrl, localRefUrls, probe, getEncoderArgs, processDownload,
  finishGen, listLibrary, saveToLibrary, imageToJpegs, WAN_MODEL, PRICE_PER_SEC, WORK_ROOT } = core;

const TZ = process.env.DAILY_TZ || 'America/Chicago';
const PUSH_AT = process.env.DAILY_PUSH_AT || '12:00';
const MAX_PICKS = 10, MAX_MAKES = 3;
const BUCKET = 'ref-library', STATE_FILE = 'daily/state.json';
// Locked references: library photo names (from the file name, e.g. face__id__img-9039.jpg -> "img 9039")
const PINS = {
  face: process.env.DAILY_PIN_FACE || 'img 9039',
  upper: process.env.DAILY_PIN_UPPER || 'img 0686',
  lower: process.env.DAILY_PIN_LOWER || 'img 0627',
  guy: process.env.DAILY_PIN_GUY || 'img 0801',
};
const GUY_LOOKS = [
  'a heavyset man with a round, chubby face, a scruffy beard and a big belly',
  'a 6 foot 5 tall, muscular Black man with long dreadlocks',
  'a tall, lanky man with a goofy grin, glasses and a buzz cut',
  'a huge bodybuilder with a shaved head and a thick neck',
  'a short, stocky older man with a balding head and a mustache',
  'a tall tattooed man with a fade haircut and a gold chain',
];

// ---------------------------------------------------------------- state
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const nowHM = () => new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date());
let S = { date: today(), picks: [], outfits: [], notified: '', usedOutfits: [] };
const drops = new Map();   // dropId -> drop (temp, like every other result)
let loaded = false;

async function loadState() {
  if (loaded) return;
  loaded = true;
  try {
    const { data } = await db.storage.from(BUCKET).download(STATE_FILE);
    if (data) S = { ...S, ...JSON.parse(await data.text()) };
  } catch { /* first run */ }
}
let saveT = null;
function saveState() {
  clearTimeout(saveT);
  saveT = setTimeout(async () => {
    try {
      await db.storage.from(BUCKET).upload(STATE_FILE, Buffer.from(JSON.stringify(S)), { contentType: 'application/json', upsert: true, cacheControl: '0' });
    } catch (e) { console.warn(`[daily] could not save state: ${e.message}`); }
  }, 1500);
}
function rollDay() {
  const d = today();
  if (S.date !== d) { S.date = d; S.picks = []; S.outfits = []; saveState(); }
}

// ---------------------------------------------------------------- 12:00 push
function publicLink() {
  const base = (process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, '');
  return base ? `${base}/recreate.html?mode=daily` : '';
}
async function tick() {
  await loadState();
  rollDay();
  const hm = nowHM();
  if (hm < PUSH_AT || S.notified === S.date) return;
  if (S.picks.length) {
    S.notified = S.date; saveState();
    await notify(`🔥 ${S.picks.length} picks ready`, `Today's rising reels are in. Tap to pick up to ${MAX_MAKES} to make.`, { priority: 'high', tags: 'fire', click: publicLink() });
  } else if (hm >= addMinutes(PUSH_AT, 45)) {
    S.notified = S.date; saveState();
    await notify('No picks today', 'The morning scout did not post anything (PC off or Claude closed?). You can still paste links on the Daily page.', { priority: 'default', tags: 'warning', click: publicLink() });
  }
}
function addMinutes(hm, m) { const [h, mm] = hm.split(':').map(Number); const t = h * 60 + mm + m; return `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`; }

// ---------------------------------------------------------------- references
async function pinned() {
  const lib = await listLibrary();
  const byName = (n) => lib.find((i) => i.name === n);
  const out = Object.fromEntries(Object.entries(PINS).map(([k, n]) => [k, byName(n) || null]));
  // today's outfits from the morning scout (ImageFX), least used first
  const dailyUpper = lib.filter((i) => S.outfits.includes(i.file) && i.tags.includes('upper'));
  const dailyLower = lib.filter((i) => S.outfits.includes(i.file) && i.tags.includes('lower'));
  const pick = (arr) => arr.slice().sort((a, b) => S.usedOutfits.indexOf(a.file) - S.usedOutfits.indexOf(b.file))[0] || null;
  return { ...out, outfitUpper: pick(dailyUpper), outfitLower: pick(dailyLower) };
}

// ---------------------------------------------------------------- Gemini check of the source
const CHECK_SYSTEM = `You check short social videos before an adult creator recreates them with her AI model.
Look at the frames and answer as JSON:
- unsafe: true if anyone who could be under 18 appears, or it is set in a school, or school uniforms /
  students are shown. When unsure about age, say true.
- unsafeReason: short reason when unsafe.
- hasGuy: true if a man appears as a main or important person (not a tiny background figure).
- womanMain: true if a woman is the main person.
- summary: one sentence on what happens and why it grabs attention.`;
const CHECK_SCHEMA = { type: 'object', properties: {
  unsafe: { type: 'boolean' }, unsafeReason: { type: 'string' }, hasGuy: { type: 'boolean' }, womanMain: { type: 'boolean' }, summary: { type: 'string' },
}, required: ['unsafe', 'hasGuy', 'womanMain', 'summary'] };

async function checkSource(clip, dir) {
  const genAI = new GoogleGenerativeAI(config.gemini.apiKey);
  const safetySettings = [HarmCategory.HARM_CATEGORY_HARASSMENT, HarmCategory.HARM_CATEGORY_HATE_SPEECH,
    HarmCategory.HARM_CATEGORY_SEXUALLY_EXPLICIT, HarmCategory.HARM_CATEGORY_DANGEROUS_CONTENT]
    .map((category) => ({ category, threshold: HarmBlockThreshold.BLOCK_NONE }));
  const parts = [{ text: 'Frames from the video (start, middle, end):' }];
  for (const [i, f] of [0.1, 0.5, 0.9].entries()) {
    const p = join(dir, `chk_${i}.jpg`);
    await run(FFMPEG, ['-y', '-ss', (clip.dur * f).toFixed(2), '-i', clip.path, '-frames:v', '1', '-vf', 'scale=480:-2', '-q:v', '4', p], { timeoutMs: 30000 });
    parts.push({ inlineData: { mimeType: 'image/jpeg', data: (await readFile(p)).toString('base64') } });
  }
  let lastErr;
  for (const name of ['gemini-2.5-flash', 'gemini-2.5-flash-lite']) {
    try {
      const model = genAI.getGenerativeModel({ model: name, systemInstruction: CHECK_SYSTEM, safetySettings,
        generationConfig: { responseMimeType: 'application/json', responseSchema: CHECK_SCHEMA } });
      const res = await model.generateContent({ contents: [{ role: 'user', parts }] });
      noteGemini(true);
      return JSON.parse(res.response.text());
    } catch (e) { lastErr = e; if (/402|prepayment|depleted/i.test(e.message)) { noteGemini(false); break; } }
  }
  throw new Error(`video check failed: ${String(lastErr?.message || lastErr).slice(0, 160)}`);
}

// ---------------------------------------------------------------- the Wan prompt
export function dailyPrompt({ hasGuy, upperIsDaily, lowerIsDaily, guyLook, hasLower, hasGuyRef }) {
  const s = [];
  s.push('Replace the woman in Video 1 with the woman in Image 1. She has the exact face and hair from Image 1.');
  s.push('She wears the exact top from Image 2, with the same fit, the same amount of cleavage and the same tan skin as in Image 2. Give her the exact breast size of the woman in Image 2.');
  if (hasLower) s.push(lowerIsDaily
    ? 'She wears the exact bottoms from Image 3, and has the exact wide hips, thighs and butt of the woman in Image 3.'
    : 'Give her the exact wide hips, thighs and butt size of the woman in Image 3. Use Image 3 only for her lower body shape.');
  if (hasGuy) s.push(hasGuyRef
    ? `Replace the man in Video 1 with ${guyLook}. He has the body build and the noticeable bulge in his pants from Image ${hasLower ? 4 : 3}. Use Image ${hasLower ? 4 : 3} only for his body and pants.`
    : `Replace the man in Video 1 with ${guyLook}.`);
  s.push('Everyone does exactly the same movements, gestures, timing and facial expressions as in Video 1, with the same background, camera angle, camera movement and lighting.');
  s.push('Realistic, natural skin texture, looks like a real phone video.');
  return s.join(' ');
}

// ---------------------------------------------------------------- one drop
function dropState(d) {
  return { id: d.id, pickId: d.pickId, url: d.url, status: d.status, step: d.step, error: d.error, startedAt: d.startedAt,
    summary: d.summary, hasGuy: d.hasGuy, outfit: d.outfit, cost: d.cost, video: d.video, igZip: d.igZip, ttZip: d.ttZip,
    items: (d.job?.variants?.items || []).map(({ look, ...it }) => it) };
}

async function makeDrop(d, req) {
  const job = d.job;
  const step = (t) => { d.step = t; logLine(job, `daily: ${t}`); };
  try {
    step('downloading');
    await processDownload(job, d.url);
    if (job.status !== 'ready') throw new Error(job.error || 'download failed');

    step('trimming to 15 s');
    let clip = job.src;
    if (clip.dur > 15.2) {
      const out = join(job.dir, 'clip15.mp4');
      await run(FFMPEG, ['-y', '-i', clip.path, '-t', '15', ...(await getEncoderArgs()), '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', out], { timeoutMs: 300000 });
      clip = { path: out, token: registerFile(out, job.id), ...(await probe(out)) };
    }

    step('checking the video');
    const chk = await checkSource(clip, job.dir);
    d.summary = chk.summary; d.hasGuy = Boolean(chk.hasGuy);
    if (chk.unsafe) throw new Error(`skipped: ${chk.unsafeReason || 'may show minors or a school setting'}`);

    step('loading your references');
    const P = await pinned();
    if (!P.face) throw new Error(`face photo "${PINS.face}" is not in your library`);
    const upper = P.outfitUpper || P.upper;
    if (!upper) throw new Error(`top photo "${PINS.upper}" is not in your library`);
    const lower = P.outfitLower || P.lower;
    const refs = [P.face, upper, ...(lower ? [lower] : []), ...(d.hasGuy && P.guy ? [P.guy] : [])];
    d.outfit = upper.name;
    if (P.outfitUpper) { S.usedOutfits = [...S.usedOutfits.filter((f) => f !== upper.file), upper.file].slice(-300); saveState(); }

    const guyLook = GUY_LOOKS[Math.floor(Math.random() * GUY_LOOKS.length)];
    const prompt = dailyPrompt({ hasGuy: d.hasGuy, upperIsDaily: Boolean(P.outfitUpper), lowerIsDaily: Boolean(P.outfitLower),
      guyLook, hasLower: Boolean(lower), hasGuyRef: Boolean(d.hasGuy && P.guy) });
    const duration = Math.max(2, Math.min(15, Math.round(clip.dur)));
    d.cost = +(PRICE_PER_SEC[d.resolution] * duration).toFixed(2);
    d.prompt = prompt;

    step(`rendering on Wan 3.0 (${duration}s, about $${d.cost})`);
    const rawUrl = await wavespeedRun(WAN_MODEL, {
      prompt, reference_videos: [fileUrl(req, clip.token)], reference_images: await localRefUrls(req, refs.map((r) => r.url)),
      resolution: d.resolution, aspect_ratio: '9:16', duration, generate_audio: true, enable_prompt_expansion: false,
    }, { pollMs: 4000, timeoutMs: 20 * 60 * 1000 });
    const gen = { id: randomBytes(6).toString('hex'), status: 'running', url: null, startedAt: Date.now(),
      params: { resolution: d.resolution, aspect_ratio: '9:16', duration, cost: d.cost, outfit: d.outfit, daily: true } };
    job.gens.unshift(gen);
    await finishGen(job, gen, req, rawUrl);
    d.video = gen.url;
    const tok = (gen.url.match(/\/rf\/([a-f0-9]+\.\w+)/) || [])[1];
    const base = tok && files.get(tok)?.path;
    if (!base) throw new Error('the video finished but could not be saved on the server');

    step('making audience copies for Instagram and TikTok');
    const set = await buildPlatformCopies(job, req, base, d.audiences, d.summary ? `Video: ${d.summary}` : '');

    step('packing folders');
    const pack = async (platform, label) => {
      const ok = set[platform].filter((i) => i.status === 'done');
      const entries = [];
      ok.forEach((it, k) => {
        const p = files.get((it.url.match(/\/rf\/([a-f0-9]+\.\w+)/) || [])[1])?.path;
        const slug = (it.audience || 'copy').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
        if (p) entries.push({ name: `${label}/${String(k + 1).padStart(2, '0')}-${slug}.mp4`, path: p });
      });
      const txt = ok.map((it, k) => `${String(k + 1).padStart(2, '0')} · ${it.audience}\nHook: ${it.hook}\n\n${it.caption}\n\n${(it.hashtags || []).map((h) => '#' + h).join(' ')}\n`).join('\n----------\n\n');
      entries.push({ name: `${label}/captions.txt`, data: Buffer.from(txt, 'utf8') });
      const zp = join(job.dir, `${label}-${S.date}-${d.id.slice(0, 4)}.zip`);
      await writeZip(zp, entries);
      return fileUrl(req, registerFile(zp, job.id));
    };
    d.igZip = await pack('ig', 'Instagram');
    d.ttZip = await pack('tt', 'TikTok');
    d.status = 'done'; step('done');
    notify('✅ Drop ready', `${d.summary || 'Your video'}: Instagram + TikTok folders are ready.`, { priority: 'default', tags: 'white_check_mark', click: publicLink() });
  } catch (e) {
    d.status = 'error'; d.error = e.message.slice(0, 300);
    logLine(job, `daily failed: ${d.error}`);
  } finally {
    if (job.variants) job.variants.busy = false;
  }
}

// ---------------------------------------------------------------- routes
function cleanPick(p) {
  const url = String(p.url || '').trim().match(/https?:\/\/\S+/)?.[0];
  if (!url) return null;
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
  return {
    id: randomBytes(4).toString('hex'), url, thumb: /^https:\/\//.test(p.thumb || '') ? String(p.thumb) : '',
    creator: String(p.creator || '').slice(0, 60), platform: /tiktok/i.test(url) ? 'tiktok' : /instagram/i.test(url) ? 'instagram' : 'other',
    views: num(p.views), likes: num(p.likes), comments: num(p.comments), shares: num(p.shares), followers: num(p.followers),
    creatorAvg: num(p.creatorAvg), ageHours: num(p.ageHours), why: String(p.why || '').slice(0, 300),
    hasGuy: p.hasGuy == null ? null : Boolean(p.hasGuy), source: String(p.source || 'manual').slice(0, 20), addedAt: Date.now(),
  };
}
function publicPicks() { return { date: S.date, pushAt: PUSH_AT, tz: TZ, picks: S.picks, outfits: S.outfits.length, maxMakes: MAX_MAKES,
  drops: [...drops.values()].sort((a, b) => b.startedAt - a.startedAt).map(dropState), pins: PINS, audiences: DEFAULT_AUDIENCES }; }

export function mountDaily(app) {
  const r = express.Router();
  r.use(async (_req, _res, next) => { await loadState(); rollDay(); next(); });

  r.get('/today', (_req, res) => res.json(publicPicks()));

  // From the morning scout or by hand: { picks: [{ url, thumb, creator, views, likes, comments, shares,
  // followers, creatorAvg, ageHours, why, hasGuy, source }], replace }
  r.post('/picks', (req, res) => {
    const list = (Array.isArray(req.body?.picks) ? req.body.picks : [req.body]).map(cleanPick).filter(Boolean);
    if (!list.length) return res.status(400).json({ error: 'send at least one video link' });
    if (req.body?.replace) S.picks = [];
    for (const p of list) if (!S.picks.some((x) => x.url === p.url)) S.picks.push(p);
    S.picks = S.picks.slice(-MAX_PICKS * 2);
    saveState();
    res.json(publicPicks());
  });
  r.post('/picks/remove', (req, res) => { S.picks = S.picks.filter((p) => p.id !== req.body?.id); saveState(); res.json(publicPicks()); });

  // Outfit images from the morning scout (ImageFX): { data: dataURL, kind: 'upper' | 'lower', name }
  r.post('/outfit', async (req, res) => {
    const m = String(req.body?.data || '').match(/^data:image\/[\w+.-]+;base64,(.+)$/);
    if (!m) return res.status(400).json({ error: 'send the image as a base64 data URL' });
    const kind = req.body?.kind === 'lower' ? 'lower' : 'upper';
    const tmp = join(WORK_ROOT, `daily_${randomBytes(5).toString('hex')}`);
    try {
      await mkdir(WORK_ROOT, { recursive: true });
      await writeFile(tmp, Buffer.from(m[1], 'base64'));
      const { full, thumb } = await imageToJpegs(tmp);
      const name = `daily ${S.date} ${String(req.body?.name || kind).slice(0, 24)}`;
      const tags = kind === 'lower' ? ['lower', 'butt', 'outfit'] : ['upper', 'bust', 'outfit'];
      const saved = await saveToLibrary({ tags, name, full, thumb });
      S.outfits.push(saved.file); saveState();
      res.json({ ok: true, file: saved.file, outfitsToday: S.outfits.length });
    } catch (e) { res.status(500).json({ error: e.message.slice(0, 300) }); }
  });

  // Green light: { pickId | url, audiences: [...], resolution }
  r.post('/make', async (req, res) => {
    const b = req.body || {};
    const pick = S.picks.find((p) => p.id === b.pickId);
    const url = pick?.url || String(b.url || '').trim().match(/https?:\/\/\S+/)?.[0];
    if (!url) return res.status(400).json({ error: 'pick a video first' });
    const running = [...drops.values()].filter((d) => d.status === 'running').length;
    if (running >= MAX_MAKES) return res.status(409).json({ error: `${MAX_MAKES} are already being made, wait for one to finish` });
    if (!process.env.WAVESPEED_API_KEY) return res.status(400).json({ error: 'WAVESPEED_API_KEY is not set' });
    const job = makeJob();
    job.kind = 'daily';
    job.variants = { busy: true, items: [] };   // keeps the cleanup loop away while it runs
    const audiences = (Array.isArray(b.audiences) ? b.audiences : []).map((a) => String(a).trim().slice(0, 40)).filter(Boolean).slice(0, 6);
    const d = { id: randomBytes(5).toString('hex'), pickId: pick?.id || null, url, job, status: 'running', step: 'starting', error: null,
      startedAt: Date.now(), resolution: ['480p', '720p', '1080p'].includes(b.resolution) ? b.resolution : '720p',
      audiences: audiences.length ? audiences : DEFAULT_AUDIENCES.slice(0, 4) };
    drops.set(d.id, d);
    if (pick) pick.madeAt = Date.now();
    saveState();
    res.json(dropState(d));
    makeDrop(d, req);
  });

  r.get('/drop/:id', (req, res) => {
    const d = drops.get(req.params.id);
    if (!d) return res.status(404).json({ error: 'drop expired (kept 24 h) or the app restarted' });
    res.json(dropState(d));
  });

  app.use('/api/daily', r);
  // only the live server sends the 12:00 push (a local test server must not double-send)
  if (process.env.RAILWAY_ENVIRONMENT || process.env.DAILY_PUSH === '1')
    setInterval(() => tick().catch((e) => console.warn(`[daily] ${e.message}`)), 60 * 1000).unref();
}

export const _forTests = { dailyPrompt, cleanPick, today, nowHM, addMinutes };
