// TikTok Shop recreate: a TikTok Shop video in -> the same video, scene by scene, with your model
// and the same product out.
//
//   1. download   reuses Recreate's downloader (/api/recreate/start or /upload, then poll /job)
//   2. analyze    ffmpeg finds the cuts (free), one frame per scene, Gemini describes the product,
//                 each scene and a matching outfit (about 1 cent)
//   3. stills     each scene frame is redrawn with your face + hair photos (Nano Banana Pro / GPT
//                 Image 2), product kept, optional removal of captions / stickers / emojis
//   4. videos     every still is animated with an image-to-video model (new motion, never the
//                 original footage), then trimmed to the original scene lengths and stitched
//   5. clean      final file goes through the same metadata cleaner as every other result
//
// Egress: nothing here touches Supabase. Jobs, frames, stills and clips live on Railway's temp
// disk; library photos come from Recreate's Railway-side cache (each read from Supabase once).

import express from 'express';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createWriteStream, existsSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { join } from 'node:path';
import { GoogleGenerativeAI, HarmCategory, HarmBlockThreshold } from '@google/generative-ai';
import { config } from './config.js';
import { core } from './recreate.js';
import { wavespeedRun } from './reels.js';
import { run, FFMPEG } from './bin.js';
import { cleanFile } from './clean.js';
import { saveToDrive } from './drive.js';
import { noteGemini } from './alerts.js';

const { jobs, makeJob, logLine, registerFile, fileUrl, localRefUrls, readRef, probe, getEncoderArgs } = core;
const VISION_MODEL = process.env.SHOP_VISION_MODEL || 'gemini-2.5-flash';
const MAX_SCENES = 8;
const MAX_SCENE_SEC = 10;          // longer shots are split so each clip stays clean
const MAX_TOTAL_SEC = 60;

// ---- image models (stills). Prices: WaveSpeed docs, Dec 2026. ----
export const STILL_MODELS = {
  nano: { path: 'google/nano-banana-pro/edit', label: 'Nano Banana Pro', max: 14, price: (res) => (res === '4k' ? 0.24 : 0.14) },
  gpt:  { path: 'openai/gpt-image-2/edit', label: 'GPT Image 2', max: 16, quality: true,
    price: (res, q = 'medium', n = 1) => (({ low: { '1k': 0.02, '2k': 0.03 }, medium: { '1k': 0.07, '2k': 0.11 }, high: { '1k': 0.23, '2k': 0.41 } })[q]?.[res] ?? 0.07) + 0.012 * Math.max(0, n - 1) },
};
const STILL_ASPECTS = { '9:16': 9 / 16, '3:4': 3 / 4, '4:5': 4 / 5, '1:1': 1, '4:3': 4 / 3, '16:9': 16 / 9 };

// ---- video models (image-to-video). rate = $ per output second. ----
// sound: 'param' = we pass soundParam, cost x soundMult (1 = free); 'always' = model always makes
// audio (we drop it if you pick no sound); null = no audio possible.
export const VIDEO_MODELS = {
  kling26std:  { path: 'kwaivgi/kling-v2.6-std/image-to-video', label: 'Kling 2.6 Std', durs: [5, 10], rate: { any: 0.042 }, sound: null },
  kling26pro:  { path: 'kwaivgi/kling-v2.6-pro/image-to-video', label: 'Kling 2.6 Pro', durs: [5, 10], rate: { any: 0.07 }, sound: 'param', soundParam: 'sound', soundMult: 2 },
  kling30std:  { path: 'kwaivgi/kling-v3.0-std/image-to-video', label: 'Kling 3.0 Std', range: [3, 15], rate: { any: 0.084 }, sound: 'param', soundParam: 'sound', soundMult: 1.5 },
  kling40flash:{ path: 'kwaivgi/kling-v4.0-flash/image-to-video', label: 'Kling 4.0 Flash', range: [3, 20], rate: { any: 0.094 }, sound: 'always', aspect: ['16:9', '9:16', '1:1'] },
  kling40:     { path: 'kwaivgi/kling-v4.0/image-to-video', label: 'Kling 4.0', range: [3, 30], rate: { '720p': 0.157, '1080p': 0.235 }, sound: 'always', aspect: ['16:9', '9:16', '1:1'] },
  viduq4:      { path: 'vidu/q4/image-to-video', label: 'Vidu Q4', range: [3, 16], rate: { '720p': 0.095, '1080p': 0.12 }, sound: 'param', soundParam: 'generate_audio', soundMult: 1 },
  happywan:    { path: 'alibaba/happywan/reference-to-video', label: 'Happy Wan', range: [2, 45], rate: { '480p': 0.0475, '720p': 0.095, '1080p': 0.19 }, sound: 'param', soundParam: 'generate_audio', soundMult: 1, aspect: ['16:9', '9:16', '1:1', '4:3', '3:4'], refModel: true },
  seed20mini:  { path: 'bytedance/seedance-2.0-mini/image-to-video', label: 'Seedance 2.0 Mini', range: [4, 15], rate: { '720p': 0.12, '1080p': 0.30 }, sound: 'param', soundParam: 'generate_audio', soundMult: 1, aspect: ['16:9', '9:16', '4:3', '3:4', '1:1'] },
  seed20:      { path: 'bytedance/seedance-2.0/image-to-video', label: 'Seedance 2.0', range: [4, 15], rate: { '720p': 0.24, '1080p': 0.60 }, sound: 'param', soundParam: 'generate_audio', soundMult: 1, aspect: ['16:9', '9:16', '4:3', '3:4', '1:1'] },
};

// Smallest clip length the model allows that covers the scene (we trim the extra when stitching).
export function clipSeconds(M, sceneSec) {
  const need = Math.max(1, Math.ceil(sceneSec - 0.05));
  if (M.durs) return M.durs.find((d) => d >= need) ?? M.durs[M.durs.length - 1];
  return Math.min(M.range[1], Math.max(M.range[0], need));
}
export function clipCost(M, sceneSec, { resolution = '720p', sound = false } = {}) {
  const rate = M.rate.any ?? M.rate[resolution] ?? M.rate['720p'];
  const mult = sound && M.sound === 'param' ? M.soundMult : 1;
  return clipSeconds(M, sceneSec) * rate * mult;
}

const r2 = (n) => Math.round(n * 100) / 100;
const getShopJob = (req, res) => {
  const job = jobs.get(req.body?.jobId || req.params.id);
  if (!job) { res.status(404).json({ error: 'job expired or unknown, start again' }); return null; }
  if (!job.src) { res.status(400).json({ error: 'no video yet' }); return null; }
  return job;
};

// ---------------------------------------------------------------- 2. analyze
async function detectScenes(job) {
  const src = job.src;
  const total = Math.min(src.dur, MAX_TOTAL_SEC);
  let cuts = [];
  try {
    const { err } = await run(FFMPEG, ['-hide_banner', '-t', String(total), '-i', src.path, '-an', '-vf', "select='gt(scene,0.32)',showinfo", '-f', 'null', '-'], { timeoutMs: 180000 });
    cuts = [...err.matchAll(/pts_time:([\d.]+)/g)].map((m) => Number(m[1])).filter((t) => t > 0.3 && t < total - 0.3);
  } catch (e) { logLine(job, `scene detection failed, using fixed chunks: ${e.message.slice(0, 120)}`); }
  // segments from cuts, short ones merged into the previous one
  const edges = [0, ...cuts, total];
  let segs = [];
  for (let i = 0; i < edges.length - 1; i++) {
    const s = edges[i], e = edges[i + 1];
    if (segs.length && e - s < 1.5) segs[segs.length - 1].end = e; else segs.push({ start: s, end: e });
  }
  if (segs.length > 1 && segs[0].end - segs[0].start < 1.5) { segs[1].start = 0; segs.shift(); }
  // split long shots
  segs = segs.flatMap((g) => {
    const len = g.end - g.start, n = Math.ceil(len / MAX_SCENE_SEC);
    return Array.from({ length: n }, (_, k) => ({ start: g.start + (len * k) / n, end: g.start + (len * (k + 1)) / n }));
  });
  // too many scenes: merge the shortest neighbours
  while (segs.length > MAX_SCENES) {
    let best = 0, bestLen = Infinity;
    for (let i = 0; i < segs.length - 1; i++) {
      const l = segs[i + 1].end - segs[i].start;
      if (l < bestLen) { bestLen = l; best = i; }
    }
    segs.splice(best, 2, { start: segs[best].start, end: segs[best + 1].end });
  }
  return segs.map((g, i) => ({ n: i + 1, start: r2(g.start), end: r2(g.end), len: r2(g.end - g.start) }));
}

async function grabFrame(job, sc) {
  const p = join(job.dir, `shop_frame_${sc.n}.jpg`);
  const t = sc.start + Math.min(sc.len / 2, Math.max(0.3, sc.len * 0.4));
  await run(FFMPEG, ['-y', '-ss', t.toFixed(2), '-i', job.src.path, '-frames:v', '1', '-q:v', '2', p], { timeoutMs: 60000 });
  return p;
}

const ANALYZE_SYSTEM = `You analyze frames from a TikTok Shop product video so it can be recreated with a different
creator. Reply with JSON only, matching the schema.
- product: the ONE product being sold. "wearable" is true only if the product is clothing, swimwear,
  lingerie, shoes or an accessory worn on the body (jewelry, bag, hat, glasses).
- outfit: if the product is NOT wearable, describe one flattering, trendy outfit that tends to do well on
  TikTok and matches the product's aesthetic and setting (e.g. fitted ribbed tank and low-rise jeans for a
  kitchen gadget, matching gym set for fitness gear, satin slip top for beauty). Keep it social-media safe.
  If the product IS wearable, describe what she wears with it (bottoms / top it is paired with), or "".
- scenes: one entry per frame, in order. person = a person is visible. shot = framing + camera angle.
  action = what the person or product is doing. motion = a short image-to-video prompt (1-2 sentences)
  describing ONLY the movement in this moment (subject motion + camera motion), present tense.
  text = true if the frame has on-screen captions, stickers, emojis, price tags or app overlays.`;

const ANALYZE_SCHEMA = {
  type: 'object',
  properties: {
    product: { type: 'object', properties: { name: { type: 'string' }, description: { type: 'string' }, wearable: { type: 'boolean' } }, required: ['name', 'description', 'wearable'] },
    outfit: { type: 'string' },
    scenes: { type: 'array', items: { type: 'object', properties: { n: { type: 'integer' }, person: { type: 'boolean' }, shot: { type: 'string' }, action: { type: 'string' }, motion: { type: 'string' }, text: { type: 'boolean' } }, required: ['n', 'person', 'shot', 'action', 'motion', 'text'] } },
  },
  required: ['product', 'outfit', 'scenes'],
};

async function analyzeWithGemini(job, scenes) {
  if (!config.gemini.apiKey) throw new Error('GEMINI_API_KEY is not set');
  const genAI = new GoogleGenerativeAI(config.gemini.apiKey);
  const safetySettings = [HarmCategory.HARM_CATEGORY_HARASSMENT, HarmCategory.HARM_CATEGORY_HATE_SPEECH,
    HarmCategory.HARM_CATEGORY_SEXUALLY_EXPLICIT, HarmCategory.HARM_CATEGORY_DANGEROUS_CONTENT]
    .map((category) => ({ category, threshold: HarmBlockThreshold.BLOCK_NONE }));
  const parts = [{ text: `${scenes.length} scenes from one TikTok Shop video:` }];
  for (const sc of scenes) {
    const small = sc.frame.replace(/\.jpg$/, '_sm.jpg');
    await run(FFMPEG, ['-y', '-i', sc.frame, '-vf', 'scale=480:-2', '-q:v', '4', small], { timeoutMs: 30000 });
    parts.push({ text: `Scene ${sc.n} (${sc.start}s to ${sc.end}s):` });
    parts.push({ inlineData: { mimeType: 'image/jpeg', data: (await readFile(small)).toString('base64') } });
  }
  let lastErr;
  for (const name of [...new Set([VISION_MODEL, 'gemini-2.5-flash', 'gemini-2.5-flash-lite'])]) {
    try {
      const model = genAI.getGenerativeModel({ model: name, systemInstruction: ANALYZE_SYSTEM, safetySettings,
        generationConfig: { responseMimeType: 'application/json', responseSchema: ANALYZE_SCHEMA } });
      const res = await model.generateContent({ contents: [{ role: 'user', parts }] });
      const out = JSON.parse(res.response.text());
      noteGemini(true);
      return out;
    } catch (e) {
      lastErr = e;
      if (/402|Payment Required|prepayment|credits are depleted/i.test(e.message)) { noteGemini(false); break; }
    }
  }
  throw new Error(`scene analysis failed: ${String(lastErr?.message || lastErr).replace(/\[GoogleGenerativeAI Error\]:\s*/, '').slice(0, 200)}`);
}

async function analyze(job, req) {
  const S = job.shop;
  S.step = 'analyzing';
  const scenes = await detectScenes(job);
  for (const sc of scenes) { sc.frame = await grabFrame(job, sc); sc.frameUrl = fileUrl(req, registerFile(sc.frame, job.id)); }
  logLine(job, `shop: ${scenes.length} scene(s) found`);
  let ai = { product: { name: 'the product', description: '', wearable: false }, outfit: '', scenes: [] };
  try { ai = await analyzeWithGemini(job, scenes); }
  catch (e) { S.analysisWarning = e.message; logLine(job, e.message); }
  for (const sc of scenes) {
    const a = (ai.scenes || []).find((x) => x.n === sc.n) || {};
    Object.assign(sc, { person: a.person ?? true, shot: a.shot || '', action: a.action || '', motion: a.motion || 'Natural subtle movement, handheld phone camera.', text: Boolean(a.text),
      include: true, still: null, clip: null });
  }
  S.product = ai.product || S.product;
  S.outfit = ai.outfit || '';
  S.scenes = scenes;
  S.step = 'analyzed';
}

// ---------------------------------------------------------------- 3. stills
function nearestAspect(w, h) {
  const r = w / h;
  return Object.entries(STILL_ASPECTS).reduce((a, b) => (Math.abs(b[1] - r) < Math.abs(a[1] - r) ? b : a))[0];
}
const theName = (S) => { const n = String(S.product?.name || 'product').trim(); return /^(the|a|an|my|her) /i.test(n) ? n : `the ${n}`; };
function stillPrompt(S, sc, opts, nRefs) {
  const refs = nRefs <= 1 ? 'Image 2' : `Images 2 to ${nRefs + 1}`;
  const name = theName(S);
  const clean = opts.removeText
    ? ' Remove all on-screen text, captions, subtitles, stickers, emojis, price tags, watermarks and app overlays so the image shows only the real scene. Keep any printing that is physically on the product itself.'
    : '';
  if (!sc.person) {
    return `Recreate Image 1 as a new photo with the same framing, camera angle, setting, lighting and composition. Keep ${name} exactly the same: shape, color, material, label and logo.${clean} Photorealistic, real phone photo look.`;
  }
  const custom = String(opts.outfit || '').trim();
  let outfit;
  if (S.product?.wearable && opts.outfitMode !== 'custom') outfit = `She wears ${name} exactly as shown in Image 1: same color, cut, fit, fabric and details${S.outfit ? `, styled with ${S.outfit}` : ''}.`;
  else if (custom) outfit = `She wears ${custom}.`;
  else outfit = `She wears ${S.outfit || 'a trendy, flattering casual outfit that fits the setting'}.`;
  const prod = S.product?.wearable ? '' : ` She holds and uses ${name} exactly as in Image 1, and the product stays identical: shape, color, material, label and logo.`;
  return `Recreate Image 1 as a new photo with the same framing, camera angle, pose, body position, facial expression, setting and lighting. `
    + `Completely replace the woman in Image 1 with the woman from ${refs}: her exact face, exact hair (color, length, style) and exact skin tone, fully overriding the original woman's face, hair and skin tone with no blend. `
    + `${outfit}${prod}${clean} Photorealistic, natural skin texture, real phone photo look.`;
}

async function makeStill(job, req, sc, opts) {
  const S = job.shop;
  const M = STILL_MODELS[opts.stillModel] || STILL_MODELS.nano;
  const refUrls = (opts.refUrls || []).filter((u) => /^https?:\/\//.test(u)).slice(0, M.max - 1);
  if (sc.person && !refUrls.length) throw new Error('pick your face/hair photos first');
  const images = [sc.frameUrl, ...(sc.person ? await localRefUrls(req, refUrls) : [])];
  const res = opts.stillRes === '2k' ? '2k' : '1k';
  const input = { prompt: stillPrompt(S, sc, opts, refUrls.length), images, aspect_ratio: nearestAspect(job.src.w, job.src.h), resolution: res,
    output_format: 'jpeg', ...(M.quality ? { quality: 'medium' } : {}) };
  sc.still = { status: 'running', cost: r2(M.price(res, 'medium', images.length)), model: M.label };
  logLine(job, `shop: scene ${sc.n} still with ${M.label}`);
  try {
    const url = await wavespeedRun(M.path, input, { pollMs: 2500, timeoutMs: 6 * 60 * 1000 });
    const p = join(job.dir, `shop_still_${sc.n}_${randomBytes(3).toString('hex')}.jpg`);
    const up = await fetch(url);
    if (!up.ok) throw new Error(`could not download still (HTTP ${up.status})`);
    await pipeline(Readable.fromWeb(up.body), createWriteStream(p));
    logLine(job, `shop: scene ${sc.n} still ready, removing metadata…`);
    const c = await cleanFile(p, join(job.dir, `shop_still_${sc.n}_${randomBytes(3).toString('hex')}_clean`));
    sc.still = { ...sc.still, status: 'done', path: c.path, url: fileUrl(req, registerFile(c.path, job.id)), clean: c.verify,
      drive: await saveToDrive(c.path, { name: `shop-still-${sc.n}`, kind: 'Images' }) };
    sc.clip = null;                                   // a new still makes the old clip stale
  } catch (e) {
    sc.still = { ...sc.still, status: 'error', error: e.message.slice(0, 300) };
  }
}

// ---------------------------------------------------------------- 4. clips + stitch
function videoPrompt(S, sc, opts) {
  const name = theName(S);
  return `${sc.motion} ${sc.person ? 'She keeps the exact same face, hair and skin tone throughout. ' : ''}`
    + `${name[0].toUpperCase() + name.slice(1)} stays exactly the same.`
    + `${opts.removeText ? ' Clean footage with no on-screen text, captions or stickers.' : ''} Realistic, natural, filmed on a phone.`;
}

async function makeClip(job, req, sc, opts) {
  const S = job.shop;
  const M = VIDEO_MODELS[opts.videoModel] || VIDEO_MODELS.kling26pro;
  if (sc.still?.status !== 'done') throw new Error(`scene ${sc.n} has no still yet`);
  const resolution = M.rate.any ? null : (opts.resolution === '1080p' ? '1080p' : '720p');
  const sound = Boolean(opts.sound) && M.sound !== null;
  const dur = clipSeconds(M, sc.len);
  const aspect = M.aspect ? (M.aspect.includes(nearestAspect(job.src.w, job.src.h)) ? nearestAspect(job.src.w, job.src.h) : (job.src.h >= job.src.w ? '9:16' : '16:9')) : null;
  const input = { prompt: M.refModel ? `Use Image 1 as the exact first frame. ${videoPrompt(S, sc, opts)}` : videoPrompt(S, sc, opts),
    ...(M.refModel ? { reference_images: [sc.still.url] } : { image: sc.still.url }), duration: dur,
    ...(resolution ? { resolution } : {}), ...(aspect ? { aspect_ratio: aspect } : {}),
    ...(M.sound === 'param' ? { [M.soundParam]: sound } : {}) };
  sc.clip = { status: 'running', cost: r2(clipCost(M, sc.len, { resolution: resolution || '720p', sound })), model: M.label, dur };
  logLine(job, `shop: scene ${sc.n} clip ${M.label} ${dur}s${sound ? ' with sound' : ''}`);
  try {
    const url = await wavespeedRun(M.path, input, { pollMs: 4000, timeoutMs: 20 * 60 * 1000 });
    const p = join(job.dir, `shop_clip_${sc.n}_${randomBytes(3).toString('hex')}.mp4`);
    const up = await fetch(url);
    if (!up.ok) throw new Error(`could not download clip (HTTP ${up.status})`);
    await pipeline(Readable.fromWeb(up.body), createWriteStream(p));
    logLine(job, `shop: scene ${sc.n} clip ready, removing metadata…`);
    const c = await cleanFile(p, join(job.dir, `shop_clip_${sc.n}_${randomBytes(3).toString('hex')}_clean`));
    sc.clip = { ...sc.clip, status: 'done', path: c.path, url: fileUrl(req, registerFile(c.path, job.id)), clean: c.verify,
      drive: await saveToDrive(c.path, { name: `shop-clip-${sc.n}`, kind: 'Reels' }) };
  } catch (e) {
    sc.clip = { ...sc.clip, status: 'error', error: e.message.slice(0, 300) };
  }
}

async function stitch(job, req, opts) {
  const S = job.shop;
  const parts = S.scenes.filter((s) => s.include && s.clip?.status === 'done');
  if (!parts.length) throw new Error('no finished clips to join');
  const W = job.src.w >= job.src.h ? 1920 : 1080, H = job.src.w >= job.src.h ? 1080 : 1920;
  const sound = Boolean(opts.sound);
  const infos = await Promise.all(parts.map((s) => probe(s.clip.path)));
  const args = ['-y'];
  parts.forEach((s) => args.push('-i', s.clip.path));
  const f = [];
  parts.forEach((s, i) => {
    f.push(`[${i}:v]trim=duration=${s.len},setpts=PTS-STARTPTS,scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},fps=30,setsar=1[v${i}]`);
    if (sound) {
      if (infos[i].hasAudio) f.push(`[${i}:a]atrim=duration=${s.len},asetpts=PTS-STARTPTS,aresample=44100,aformat=channel_layouts=stereo[a${i}]`);
      else f.push(`anullsrc=r=44100:cl=stereo,atrim=duration=${s.len}[a${i}]`);
    }
  });
  f.push(parts.map((_, i) => `[v${i}]${sound ? `[a${i}]` : ''}`).join('') + `concat=n=${parts.length}:v=1:a=${sound ? 1 : 0}[v]${sound ? '[a]' : ''}`);
  const out = join(job.dir, `shop_final_${randomBytes(3).toString('hex')}.mp4`);
  args.push('-filter_complex', f.join(';'), '-map', '[v]', ...(sound ? ['-map', '[a]', '-c:a', 'aac', '-b:a', '160k'] : ['-an']),
    ...(await getEncoderArgs()), '-movflags', '+faststart', out);
  await run(FFMPEG, args, { timeoutMs: 10 * 60 * 1000 });
  const c = await cleanFile(out, join(job.dir, `shop_result_${randomBytes(3).toString('hex')}`));
  const cost = r2(S.scenes.filter((s) => s.include).reduce((a, s) => a + (s.still?.cost || 0) + (s.clip?.cost || 0), 0));
  const gen = { id: randomBytes(6).toString('hex'), status: 'done', startedAt: Date.now(), url: fileUrl(req, registerFile(c.path, job.id)),
    clean: { ok: c.verify.ok, removed: c.removed, problems: c.verify.problems },
    params: { kind: 'video', model: `TikTok Shop · ${parts[0].clip.model}`, duration: r2(parts.reduce((a, s) => a + s.len, 0)), cost, recovered: false } };
  gen.drive = await saveToDrive(c.path, { name: 'shop-final', kind: 'Reels' });
  job.gens.unshift(gen);
  S.final = gen;
  logLine(job, `shop: final video ready (${gen.params.duration}s, about $${cost})`);
}

// Run fn over items, a few at a time.
async function pool(items, n, fn) {
  const q = [...items];
  await Promise.all(Array.from({ length: Math.min(n, q.length) }, async () => { while (q.length) await fn(q.shift()); }));
}

async function runSteps(job, req, opts, steps) {
  const S = job.shop;
  S.busy = true; S.error = null;
  try {
    if (steps.includes('analyze')) await analyze(job, req);
    const picked = () => S.scenes.filter((s) => s.include && (!opts.only || opts.only.includes(s.n)));
    if (steps.includes('stills')) {
      S.step = 'stills';
      const todo = picked().filter((s) => opts.only || s.still?.status !== 'done');
      await pool(todo, 4, (sc) => makeStill(job, req, sc, opts));
    }
    if (steps.includes('videos')) {
      S.step = 'videos';
      const todo = picked().filter((s) => s.still?.status === 'done' && (opts.only || s.clip?.status !== 'done' || s.clip.model !== (VIDEO_MODELS[opts.videoModel] || {}).label));
      await pool(todo, 4, (sc) => makeClip(job, req, sc, opts));
      const failed = S.scenes.filter((s) => s.include && s.clip?.status !== 'done');
      if (failed.length) throw new Error(`scene ${failed.map((s) => s.n).join(', ')} did not finish. Redo those scenes, then tap Join again.`);
      S.step = 'joining';
      await stitch(job, req, opts);
    }
    if (steps.includes('join')) { S.step = 'joining'; await stitch(job, req, opts); }
    S.step = 'idle';
  } catch (e) {
    S.error = e.message.slice(0, 400);
    S.step = 'idle';
    logLine(job, `shop error: ${S.error}`);
  } finally { S.busy = false; }
}

function publicState(job) {
  const S = job.shop || {};
  const strip = (x) => x && { status: x.status, url: x.url, error: x.error, cost: x.cost, model: x.model, dur: x.dur, drive: x.drive };
  return {
    id: job.id, status: job.status, error: job.error, log: job.log.slice(-12),
    src: job.src && { w: job.src.w, h: job.src.h, dur: job.src.dur },
    shop: {
      busy: Boolean(S.busy), step: S.step || 'idle', error: S.error || null, warning: S.analysisWarning || null,
      product: S.product || null, outfit: S.outfit || '',
      scenes: (S.scenes || []).map((s) => ({ n: s.n, start: s.start, end: s.end, len: s.len, person: s.person, text: s.text, shot: s.shot, action: s.action, motion: s.motion,
        include: s.include, frameUrl: s.frameUrl, still: strip(s.still), clip: strip(s.clip) })),
      final: S.final ? { id: S.final.id, url: S.final.url, clean: S.final.clean, drive: S.final.drive, params: S.final.params, startedAt: S.final.startedAt } : null,
    },
  };
}

function readOpts(b) {
  return {
    stillModel: STILL_MODELS[b.stillModel] ? b.stillModel : 'nano', stillRes: b.stillRes === '2k' ? '2k' : '1k',
    videoModel: VIDEO_MODELS[b.videoModel] ? b.videoModel : 'kling26pro', resolution: '720p',
    sound: Boolean(b.sound), removeText: b.removeText !== false,
    outfitMode: b.outfitMode === 'custom' ? 'custom' : 'auto', outfit: String(b.outfit || '').slice(0, 300),
    refUrls: Array.isArray(b.refUrls) ? b.refUrls.slice(0, 13) : [],
    only: Array.isArray(b.only) && b.only.length ? b.only.map(Number) : null,
  };
}

// ================================================================ routes
export function mountShop(app) {
  const r = express.Router();

  r.get('/config', (_req, res) => res.json({
    stillModels: Object.fromEntries(Object.entries(STILL_MODELS).map(([k, m]) => [k, { label: m.label, price1k: r2(m.price('1k', 'medium', 3)), price2k: r2(m.price('2k', 'medium', 3)) }])),
    videoModels: Object.fromEntries(Object.entries(VIDEO_MODELS).map(([k, m]) => [k, { label: m.label, durs: m.durs || null, range: m.range || null, rate: m.rate, sound: m.sound, soundMult: m.soundMult || 1 }])),
  }));

  r.get('/job/:id', (req, res) => {
    const job = jobs.get(req.params.id);
    if (!job) return res.status(404).json({ error: 'job expired or unknown, start again' });
    res.json(publicState(job));
  });

  // Start the whole thing on a downloaded video (from /api/recreate/start or /upload).
  r.post('/analyze', (req, res) => {
    const job = getShopJob(req, res); if (!job) return;
    if (job.shop?.busy) return res.status(409).json({ error: 'still working on this video' });
    job.shop = { busy: true, step: 'analyzing' };
    res.json({ ok: true });
    runSteps(job, req, readOpts(req.body || {}), ['analyze']);
  });

  // Edit the analysis before generating (product wearable, outfit, include/skip a scene, motion text).
  r.post('/update', (req, res) => {
    const job = getShopJob(req, res); if (!job) return;
    const S = job.shop; if (!S?.scenes) return res.status(400).json({ error: 'analyze first' });
    const b = req.body || {};
    if (typeof b.wearable === 'boolean') S.product = { ...(S.product || {}), wearable: b.wearable };
    if (typeof b.productName === 'string' && b.productName.trim()) S.product = { ...(S.product || {}), name: b.productName.trim().slice(0, 120) };
    if (typeof b.outfit === 'string') S.outfit = b.outfit.slice(0, 300);
    for (const u of Array.isArray(b.scenes) ? b.scenes : []) {
      const sc = S.scenes.find((s) => s.n === Number(u.n)); if (!sc) continue;
      if (typeof u.include === 'boolean') sc.include = u.include;
      if (typeof u.motion === 'string' && u.motion.trim()) sc.motion = u.motion.slice(0, 500);
      if (typeof u.person === 'boolean') sc.person = u.person;
    }
    res.json(publicState(job));
  });

  r.post('/stills', (req, res) => {
    const job = getShopJob(req, res); if (!job) return;
    if (!job.shop?.scenes) return res.status(400).json({ error: 'analyze first' });
    if (job.shop.busy) return res.status(409).json({ error: 'still working, wait for it to finish' });
    job.shop.busy = true;
    res.json({ ok: true });
    runSteps(job, req, readOpts(req.body || {}), ['stills']);
  });

  r.post('/videos', (req, res) => {
    const job = getShopJob(req, res); if (!job) return;
    if (!job.shop?.scenes) return res.status(400).json({ error: 'analyze first' });
    if (job.shop.busy) return res.status(409).json({ error: 'still working, wait for it to finish' });
    const missing = job.shop.scenes.filter((s) => s.include && s.still?.status !== 'done').map((s) => s.n);
    if (missing.length) return res.status(400).json({ error: `make the still for scene ${missing.join(', ')} first (or skip it)` });
    job.shop.busy = true;
    res.json({ ok: true });
    runSteps(job, req, readOpts(req.body || {}), ['videos']);
  });

  r.post('/join', (req, res) => {
    const job = getShopJob(req, res); if (!job) return;
    if (!job.shop?.scenes || job.shop.busy) return res.status(409).json({ error: 'not ready' });
    job.shop.busy = true;
    res.json({ ok: true });
    runSteps(job, req, readOpts(req.body || {}), ['join']);
  });

  // Batch: one call does everything for a link with the current settings.
  r.post('/auto', (req, res) => {
    const job = jobs.get(req.body?.jobId);
    if (!job) return res.status(404).json({ error: 'job expired or unknown' });
    const opts = readOpts(req.body || {});
    if (!opts.refUrls.length) return res.status(400).json({ error: 'pick your face/hair photos first' });
    job.shop = { busy: true, step: 'waiting for download', auto: true };
    res.json({ ok: true });
    (async () => {
      for (let i = 0; i < 300 && job.status !== 'ready' && job.status !== 'error'; i++) await new Promise((ok) => setTimeout(ok, 2000));
      if (job.status !== 'ready') { job.shop = { busy: false, step: 'idle', error: job.error || 'download failed' }; return; }
      await runSteps(job, req, opts, ['analyze', 'stills', 'videos']);
    })();
  });

  app.use('/api/shop', r);   // behind the same /api password gate as everything else
}

export const _forTests = { detectScenes, analyze, stitch, stillPrompt, videoPrompt };
