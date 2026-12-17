// Test variants: one finished video in -> 2 to 6 copies out, each aimed at a different audience,
// for trial-reel A/B testing. Round 1 spreads across audiences; round 2 ("more like this") makes
// fresh copies for the audience that won.
//
// Every copy differs in several ways at once so Instagram does not see them as the same upload:
// start point, length, zoom + framing, mirror, speed, colour, light grain, and its own hook text.
// Gemini writes the hook (on-screen text), caption and hashtags for each audience (about 1 cent).
// All edits are free (ffmpeg on our server); results go through the usual metadata cleaner.
//
// Egress: nothing here touches Supabase. Everything is a Railway temp file like the rest of Recreate.

import express from 'express';
import { randomBytes } from 'node:crypto';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createWriteStream, existsSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { join } from 'node:path';
import { GoogleGenerativeAI, HarmCategory, HarmBlockThreshold } from '@google/generative-ai';
import { config } from './config.js';
import { core } from './recreate.js';
import { run, FFMPEG } from './bin.js';
import { cleanFile } from './clean.js';
import { saveToDrive } from './drive.js';
import { noteGemini } from './alerts.js';
import { accountGuide, rememberPosts } from './insta.js';
import { parseCues } from './twist.js';

const { jobs, files, makeJob, logLine, registerFile, fileUrl, probe, getEncoderArgs, WORK_ROOT } = core;
const VISION_MODEL = process.env.VARIANT_VISION_MODEL || 'gemini-2.5-flash';
const MAX_VARIANTS = 6;

export const DEFAULT_AUDIENCES = ['Latina', 'Petite', 'Thick / curvy', 'Gym girl', 'Height difference', 'Girl next door',
  'Baddie', 'Alt / goth', 'Blonde', 'Brunette', 'Asian', 'Ebony', 'Redhead', 'Country girl', 'Nerdy / gamer', 'Older guys'];

// ---- font for the hook text: a bold free font (OFL), fetched once; system fonts as backup ----
// default = bold poster look; tt = TikTok's own text look (bold sans, white with black outline);
// ig = Instagram's "Strong" look (white text on a black box)
const FONT_URLS = {
  default: process.env.VARIANT_FONT_URL || 'https://github.com/google/fonts/raw/main/ofl/archivoblack/ArchivoBlack-Regular.ttf',
  tt: 'https://github.com/google/fonts/raw/main/ofl/poppins/Poppins-Bold.ttf',
  ig: 'https://github.com/google/fonts/raw/main/ofl/poppins/Poppins-SemiBold.ttf',
};
const fontPaths = {};
async function getFont(style = 'default') {
  if (process.env.VARIANT_FONT && existsSync(process.env.VARIANT_FONT)) return process.env.VARIANT_FONT;
  const key = FONT_URLS[style] ? style : 'default';
  if (fontPaths[key] && existsSync(fontPaths[key])) return fontPaths[key];
  const FONT_URL = FONT_URLS[key];
  let fontPath;
  const p = join(WORK_ROOT, 'fonts', `hook_${key}.ttf`);
  try {
    await mkdir(join(WORK_ROOT, 'fonts'), { recursive: true });
    const up = await fetch(FONT_URL);
    if (!up.ok) throw new Error(`HTTP ${up.status}`);
    await pipeline(Readable.fromWeb(up.body), createWriteStream(p));
    return (fontPaths[key] = p);
  } catch (e) {
    console.warn(`[variants] font download failed (${e.message}), trying system fonts`);
    for (const f of ['C:/Windows/Fonts/arialbd.ttf', '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
      '/usr/share/fonts/TTF/DejaVuSans-Bold.ttf', '/System/Library/Fonts/Supplemental/Arial Bold.ttf'])
      if (existsSync(f)) return (fontPaths[key] = f);
    return null;
  }
}

// ---- how each copy is changed (index-based so copies always differ from each other) ----
const LOOKS = [
  { trim: 0.00, zoom: 1.05, fx: 0.50, fy: 0.45, flip: false, speed: 1.00, bri: 0.00,  con: 1.04, sat: 1.06, hue: 0,  grain: 0, textY: 0.13 },
  { trim: 0.30, zoom: 1.11, fx: 0.40, fy: 0.50, flip: true,  speed: 1.04, bri: 0.02,  con: 1.00, sat: 1.12, hue: 4,  grain: 3, textY: 0.20 },
  { trim: 0.15, zoom: 1.08, fx: 0.60, fy: 0.40, flip: false, speed: 0.97, bri: -0.02, con: 1.08, sat: 0.96, hue: -4, grain: 0, textY: 0.16 },
  { trim: 0.45, zoom: 1.14, fx: 0.50, fy: 0.55, flip: true,  speed: 1.06, bri: 0.01,  con: 1.06, sat: 1.02, hue: 2,  grain: 4, textY: 0.11 },
  { trim: 0.10, zoom: 1.06, fx: 0.45, fy: 0.42, flip: false, speed: 1.02, bri: 0.03,  con: 0.98, sat: 1.15, hue: -2, grain: 2, textY: 0.24 },
  { trim: 0.60, zoom: 1.10, fx: 0.55, fy: 0.48, flip: true,  speed: 0.96, bri: -0.01, con: 1.10, sat: 1.00, hue: 6,  grain: 0, textY: 0.15 },
];
// round 2+ keep going with fresh combinations
function lookFor(i) {
  const b = LOOKS[i % LOOKS.length], r = Math.floor(i / LOOKS.length);
  if (!r) return { ...b };
  return { ...b, trim: +((b.trim + 0.2 * r) % 0.8).toFixed(2), zoom: +(b.zoom + 0.015 * r).toFixed(3), fx: +(1 - b.fx).toFixed(2),
    flip: (r % 2) ? !b.flip : b.flip, hue: b.hue + 3 * r, sat: +(b.sat + (r % 2 ? -0.05 : 0.04)).toFixed(2), textY: b.textY + 0.02 * (r % 3) };
}

// Hook text: drawtext does not wrap, so wrap by words here. Emojis are dropped (the font can't draw them).
export function wrapHook(text, maxChars = 18) {
  const clean = String(text || '').replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{200D}]/gu, '').replace(/\s+/g, ' ').trim();
  const lines = []; let cur = '';
  for (const w of clean.split(' ')) {
    if (!w) continue;
    if ((cur + ' ' + w).trim().length > maxChars && cur) { lines.push(cur); cur = w; } else cur = (cur + ' ' + w).trim();
  }
  if (cur) lines.push(cur);
  return lines.slice(0, 6).join('\n');
}
const ffPath = (p) => p.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'");

export function buildFilters({ w, h, dur, hasAudio }, look, { textFile, cues, font, fontSize, style = 'default' }) {
  const W = Math.max(2, Math.round(w / 2) * 2), H = Math.max(2, Math.round(h / 2) * 2);
  const cw = Math.round(W / look.zoom / 2) * 2, ch = Math.round(H / look.zoom / 2) * 2;
  const cx = Math.round((W - cw) * look.fx), cy = Math.round((H - ch) * look.fy);
  const deco = (file, when) => `drawtext=fontfile='${ffPath(font)}':textfile='${ffPath(file)}':fontsize=${fontSize}:fontcolor=white`
    + (style === 'ig'
      ? `:box=1:boxcolor=black@0.88:boxborderw=${Math.round(fontSize * 0.45)}:line_spacing=${Math.round(fontSize * 0.3)}`
      : `:borderw=${Math.max(3, Math.round(fontSize / (style === 'tt' ? 7 : 9)))}:bordercolor=black:line_spacing=${Math.round(fontSize * 0.25)}`)
    + `:text_align=C:x=(w-text_w)/2:y=h*${look.textY.toFixed(3)}${when ? `:enable='between(t,${when.start},${when.end})'` : ''}`;
  const texts = cues?.length && font ? cues.map((c) => deco(c.file, c))
    : (textFile && font ? [deco(textFile)] : []);
  const v = [
    `crop=${cw}:${ch}:${cx}:${cy}`, `scale=${W}:${H}:flags=lanczos`, 'setsar=1',
    ...(look.flip ? ['hflip'] : []),
    `setpts=PTS/${look.speed}`,
    `eq=brightness=${look.bri}:contrast=${look.con}:saturation=${look.sat}`,
    ...(look.hue ? [`hue=h=${look.hue}`] : []),
    ...(look.grain ? [`noise=alls=${look.grain}:allf=t`] : []),
    ...texts,
    'format=yuv420p',
  ].join(',');
  const a = hasAudio ? `atempo=${look.speed}` : null;
  // output length: drop the trimmed start, also shave a little off the end so lengths differ
  const outDur = Math.max(1, (dur - look.trim - 0.1 * (look.trim > 0.3 ? 1 : 0)) / look.speed);
  return { v, a, outDur: +outDur.toFixed(2) };
}

// ---- Gemini: hook + caption + hashtags per audience ----
const COPY_SYSTEM = `You write Instagram Reels copy for an adult (18+) female creator's trial reels.
You get frames from one short video and a list of target audiences. For EACH audience write:
- hook: the on-screen text, 3 to 9 words, scroll-stopping (curiosity, a bold claim, playful rage bait or
  a flirty POV line), written so that audience feels it is about them (e.g. "POV: you finally found a
  latina who games"). Plain words only, no emojis, no hashtags.
- caption: 1 short line (max 15 words) that fits the hook, can end with a soft question to drive comments.
  It may include up to 2 emojis.
- hashtags: 3 to 5 niche hashtags for that audience, lowercase, without the # sign.
Rules: keep it Instagram-safe (suggestive is fine, explicit words are not); never mention OnlyFans,
Fanvue, links, prices or nudity; never refer to minors, teens, school, students or anyone under 18.
Each audience must get clearly different wording. If no audiences are given, choose the most fitting
ones yourself from what you see in the video.`;
const COPY_SCHEMA = {
  type: 'object',
  properties: {
    summary: { type: 'string', description: 'one sentence: what happens in the video' },
    variants: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          audience: { type: 'string' }, hook: { type: 'string' }, caption: { type: 'string' },
          hashtags: { type: 'array', items: { type: 'string' } },
        },
        required: ['audience', 'hook', 'caption', 'hashtags'],
      },
    },
  },
  required: ['summary', 'variants'],
};

async function frames(V, dir) {
  const out = [];
  for (const [i, f] of [0.12, 0.5, 0.85].entries()) {
    const p = join(dir, `vf_${i}.jpg`);
    await run(FFMPEG, ['-y', '-ss', (V.dur * f).toFixed(2), '-i', V.path, '-frames:v', '1', '-vf', 'scale=480:-2', '-q:v', '4', p], { timeoutMs: 30000 });
    out.push(p);
  }
  return out;
}

const PLATFORM_NOTES = {
  tt: 'Platform: TikTok. Write hooks the way TikTok text overlays read: casual, often lowercase, "pov:", "me when", "nobody:", "tell me why". Caption short and casual. Hashtags: 3 to 5 niche tags (no #fyp spam).',
  ig: 'Platform: Instagram Reels. Hooks in sentence case, punchy, a bit more polished than TikTok. Caption can tease and ask a question. Hashtags: 3 to 5 niche tags.',
};
export async function writeCopy(V, dir, audiences, count, { notes = '', avoid = [], platform = '', texts = null } = {}) {
  if (PLATFORM_NOTES[platform]) notes = `${PLATFORM_NOTES[platform]} ${notes}`.trim();
  if (!config.gemini.apiKey) throw new Error('GEMINI_API_KEY is not set');
  const genAI = new GoogleGenerativeAI(config.gemini.apiKey);
  const safetySettings = [HarmCategory.HARM_CATEGORY_HARASSMENT, HarmCategory.HARM_CATEGORY_HATE_SPEECH,
    HarmCategory.HARM_CATEGORY_SEXUALLY_EXPLICIT, HarmCategory.HARM_CATEGORY_DANGEROUS_CONTENT]
    .map((category) => ({ category, threshold: HarmBlockThreshold.BLOCK_NONE }));
  const ask = texts
    ? `Write exactly ${texts.length} variants, in this order. The on-screen text is already decided: return it unchanged as hook, and write a caption and hashtags that fit that text and what happens in the video. Every caption must be different.\n${texts.map((t, i) => `${i + 1}. audience "${audiences[i]}": ${t ? JSON.stringify(t) : 'this copy has no text on screen, so the caption has to carry the idea (hook is an empty string)'}`).join('\n')}`
    : audiences.length
    ? `Write exactly ${audiences.length} variants, one per audience, in this order: ${audiences.map((a) => `"${a}"`).join(', ')}.`
    : `Choose ${count} different audiences yourself and write one variant for each.`;
  const guide = await accountGuide();
  const parts = [{ text: `${ask}${guide ? `\n${guide}\nLet this guide tone and angle, but still follow every rule and keep each audience clearly different.` : ''}${notes ? `\nCreator notes: ${notes}` : ''}${avoid.length ? `\nAlready used hooks (write new ones): ${avoid.join(' | ')}` : ''}\nFrames (start, middle, end):` }];
  for (const f of await frames(V, dir)) parts.push({ inlineData: { mimeType: 'image/jpeg', data: (await readFile(f)).toString('base64') } });
  let lastErr;
  for (const name of [...new Set([VISION_MODEL, 'gemini-2.5-flash', 'gemini-2.5-flash-lite'])]) {
    try {
      const model = genAI.getGenerativeModel({ model: name, systemInstruction: COPY_SYSTEM, safetySettings,
        generationConfig: { responseMimeType: 'application/json', responseSchema: COPY_SCHEMA, temperature: 1 } });
      const res = await model.generateContent({ contents: [{ role: 'user', parts }] });
      const out = JSON.parse(res.response.text());
      noteGemini(true);
      return out;
    } catch (e) {
      lastErr = e;
      if (/402|Payment Required|prepayment|credits are depleted/i.test(e.message)) { noteGemini(false); break; }
    }
  }
  throw new Error(`could not write hooks: ${String(lastErr?.message || lastErr).replace(/\[GoogleGenerativeAI Error\]:\s*/, '').slice(0, 200)}`);
}

// ---- render one copy ----
async function renderVariant(job, req, it) {
  const T = job.variants, V = T.src;
  it.status = 'rendering';
  const font = it.hookOn ? await getFont(it.style) : null;
  let textFile = null, cues = null, fallback = it.hook;
  const parsed = it.hookOn ? parseCues(it.hook) : null;
  if (parsed) fallback = parsed.map((c) => c.text).join(' / ');
  if (parsed && font) {
    cues = [];
    for (const [i, c] of parsed.entries()) {
      const start = (c.start - it.look.trim) / it.look.speed, end = (c.end - it.look.trim) / it.look.speed;
      if (end <= 0) continue;
      const file = join(job.dir, `hook_${it.n}_${i}.txt`);
      await writeFile(file, wrapHook(c.text));
      cues.push({ file, start: +Math.max(0, start).toFixed(2), end: +end.toFixed(2) });
    }
    if (cues.length < 2) cues = null;
  }
  if (!cues && it.hookOn && fallback && font) { textFile = join(job.dir, `hook_${it.n}.txt`); await writeFile(textFile, wrapHook(fallback)); }
  const fontSize = Math.round(Math.min(V.w, V.h) * (it.style === 'ig' ? 0.058 : 0.066));
  const f = buildFilters(V, it.look, { textFile, cues, font, fontSize, style: it.style });
  const out = join(job.dir, `var_${it.n}_raw.mp4`);
  await run(FFMPEG, ['-y', '-ss', String(it.look.trim), '-i', V.path, '-t', String(f.outDur * it.look.speed),
    '-map', '0:v:0', ...(f.a ? ['-map', '0:a:0', '-af', f.a, '-c:a', 'aac', '-b:a', '160k'] : ['-an']),
    '-vf', f.v, ...(await getEncoderArgs()), '-r', '30', '-movflags', '+faststart', out], { timeoutMs: 6 * 60 * 1000 });
  const c = await cleanFile(out, join(job.dir, `variant_${it.n}`));
  it.url = fileUrl(req, registerFile(c.path, job.id));
  it.clean = c.verify.ok;
  it.drive = await saveToDrive(c.path, { name: `variant-${it.code || it.n}-${it.audience || it.style}`, kind: 'Reels', platform: it.style === 'tt' ? 'TikTok' : 'Instagram' });
  it.dur = f.outDur;
  it.status = 'done';
}

function newItems(T, list, hookOn, style) {
  if (style !== 'tt') rememberPosts(list.map((c) => ({ ...c, twist: T.twist })));          // so the Reel tracker can label the reel once it is posted
  return list.map((c) => {
    const n = ++T.counter;
    return { n, code: `${T.code}-${n}`, audience: String(c.audience || '').slice(0, 40), hook: String(c.hook || '').slice(0, 90),
      caption: String(c.caption || '').slice(0, 200), hashtags: (c.hashtags || []).map((h) => String(h).replace(/^#/, '').replace(/\s+/g, '')).filter(Boolean).slice(0, 6),
      hookOn, style: style || 'default', look: lookFor(n - 1), status: 'queued', url: null };
  });
}

async function renderAll(job, req, items) {
  const T = job.variants;
  for (const it of items) {                         // one at a time keeps the server responsive
    try { await renderVariant(job, req, it); }
    catch (e) { it.status = 'error'; it.error = e.message.slice(0, 300); logLine(job, `variant ${it.code} failed: ${it.error}`); }
  }
  T.busy = false; T.step = 'done';
}

// The source video: one of our own results (an /rf/ link) or a Recreate job (upload / link download).
function sourceFromRequest(b) {
  const token = (String(b.url || '').match(/\/rf\/([a-f0-9]+\.\w+)/) || [])[1];
  if (token && files.has(token) && existsSync(files.get(token).path)) return files.get(token).path;
  const j = b.jobId && jobs.get(b.jobId);
  if (j) {
    const g = j.gens.find((x) => x.status === 'done' && x.url && /\.mp4$/.test(x.url));
    const t = g && (g.url.match(/\/rf\/([a-f0-9]+\.\w+)/) || [])[1];
    if (t && files.has(t)) return files.get(t).path;
    if (j.edit?.path) return j.edit.path;
    if (j.src?.path) return j.src.path;
  }
  return null;
}

function publicState(job) {
  const T = job.variants;
  return { id: job.id, code: T.code, busy: T.busy, step: T.step, error: T.error, summary: T.summary, src: T.srcUrl,
    items: T.items.map(({ look, ...it }) => it) };
}

export function mountVariants(app) {
  const r = express.Router();
  const getV = (req, res) => {
    const job = jobs.get(req.body?.id || req.params.id);
    if (!job?.variants) { res.status(404).json({ error: 'variant set expired (kept 24 h), make a new one' }); return null; }
    return job;
  };

  r.get('/config', (_req, res) => res.json({ audiences: DEFAULT_AUDIENCES, max: MAX_VARIANTS, gemini: Boolean(config.gemini.apiKey) }));

  // Round 1: { url | jobId, audiences: [...], count, hookOn, notes }
  r.post('/start', async (req, res) => {
    const b = req.body || {};
    const srcPath = sourceFromRequest(b);
    if (!srcPath) return res.status(400).json({ error: 'that video is gone from the server (results are kept 24 h). Upload it again.' });
    const audiences = (Array.isArray(b.audiences) ? b.audiences : []).map((a) => String(a).trim().slice(0, 40)).filter(Boolean).slice(0, MAX_VARIANTS);
    const count = Math.min(MAX_VARIANTS, Math.max(2, Number(b.count) || audiences.length || 4));
    const job = makeJob();
    job.kind = 'variants';
    const path = join(job.dir, 'base.mp4');
    let info;
    try {
      await mkdir(job.dir, { recursive: true });
      await copyFile(srcPath, path);
      info = await probe(path);
      if (!info.w || !info.dur) throw new Error('could not read that video');
      if (info.dur > 90) throw new Error('video is longer than 90 s; trim it first');
    } catch (e) {
      jobs.delete(job.id);
      return res.status(400).json({ error: e.message.slice(0, 300) });
    }
    job.variants = { code: randomBytes(2).toString('hex').toUpperCase(), busy: true, step: 'writing hooks', error: null, summary: '',
      src: { path, ...info }, srcUrl: fileUrl(req, registerFile(path, job.id)), items: [], counter: 0, notes: String(b.notes || '').slice(0, 300) };
    const hookOn = b.hookOn !== false;
    res.json(publicState(job));
    try {
      const copy = await writeCopy(job.variants.src, job.dir, audiences, count, { notes: job.variants.notes });
      job.variants.summary = copy.summary || '';
      job.variants.items = newItems(job.variants, (copy.variants || []).slice(0, audiences.length || count), hookOn);
      if (!job.variants.items.length) throw new Error('no hooks came back, try again');
    } catch (e) {
      // still make the copies (without new text) so testing isn't blocked by Gemini
      job.variants.error = e.message;
      logLine(job, e.message);
      const list = (audiences.length ? audiences : DEFAULT_AUDIENCES.slice(0, count)).map((a) => ({ audience: a, hook: '', caption: '', hashtags: [] }));
      job.variants.items = newItems(job.variants, list, false);
    }
    job.variants.step = 'rendering';
    renderAll(job, req, job.variants.items);
  });

  // Round 2: more copies for the audience that won. { id, audience, count, hookOn }
  r.post('/more', async (req, res) => {
    const job = getV(req, res); if (!job) return;
    const T = job.variants;
    if (T.busy) return res.status(409).json({ error: 'still working on the last batch' });
    const audience = String(req.body?.audience || '').trim().slice(0, 40);
    if (!audience) return res.status(400).json({ error: 'which audience won?' });
    const count = Math.min(MAX_VARIANTS, Math.max(1, Number(req.body?.count) || 3));
    T.busy = true; T.step = 'writing hooks'; T.error = null;
    res.json(publicState(job));
    let list;
    try {
      const avoid = T.items.filter((i) => i.audience === audience).map((i) => i.hook).filter(Boolean);
      const copy = await writeCopy(T.src, job.dir, Array(count).fill(audience), count,
        { notes: `${T.notes} All for the "${audience}" audience, each with a different angle.`.trim(), avoid });
      list = (copy.variants || []).slice(0, count).map((c) => ({ ...c, audience }));
    } catch (e) {
      T.error = e.message;
      list = Array.from({ length: count }, () => ({ audience, hook: '', caption: '', hashtags: [] }));
    }
    const items = newItems(T, list, req.body?.hookOn !== false && !T.error);
    T.items.push(...items);
    T.step = 'rendering';
    renderAll(job, req, items);
  });

  // Edit a hook before (re)rendering one copy. { id, n, hook, caption, hashtags }
  r.post('/redo', async (req, res) => {
    const job = getV(req, res); if (!job) return;
    const T = job.variants;
    const it = T.items.find((i) => i.n === Number(req.body?.n));
    if (!it) return res.status(404).json({ error: 'unknown copy' });
    if (it.status === 'rendering') return res.status(409).json({ error: 'already rendering' });
    if (req.body?.hook != null) it.hook = String(req.body.hook).slice(0, 90);
    if (req.body?.caption != null) it.caption = String(req.body.caption).slice(0, 200);
    if (req.body?.hookOn != null) it.hookOn = Boolean(req.body.hookOn);
    if (it.style !== 'tt') rememberPosts([{ ...it, twist: T.twist }]);
    it.status = 'queued'; it.error = null;
    T.busy = true; T.step = 'rendering';
    res.json(publicState(job));
    renderAll(job, req, [it]);
  });

  r.get('/job/:id', (req, res) => { const job = getV(req, res); if (job) res.json(publicState(job)); });

  app.use('/api/variants', r);   // behind the same /api password as everything else
}

// ---- Daily drops: the same audiences, once styled for Instagram and once for TikTok ----
// texts = the on-screen texts she approved: one copy each, plus always one copy without any text.
// Returns { ig: [items], tt: [items] } once everything is rendered (job.variants holds the state).
export const NO_TEXT = 'No text';
export async function buildPlatformCopies(job, req, srcPath, audiences, notes = '', twist = '', texts = [], count = 3) {
  const info = await probe(srcPath);
  job.variants = { code: randomBytes(2).toString('hex').toUpperCase(), busy: true, step: 'writing hooks', error: null, summary: '',
    src: { path: srcPath, ...info }, srcUrl: fileUrl(req, registerFile(srcPath, job.id)), items: [], counter: 0, notes, twist };
  const T = job.variants;
  const out = {}, fixed = texts.length > 0;
  const all = fixed ? ['', ...texts] : [];
  const who = all.map((t, i) => (t ? audiences[(i - 1) % audiences.length] || '' : NO_TEXT));
  for (const platform of ['ig', 'tt']) {
    let written = [];
    try {
      const copy = await writeCopy(T.src, job.dir, fixed ? who : audiences, fixed ? all.length : Math.max(2, count),
        fixed ? { notes, platform, texts: all } : { notes, platform });
      T.summary = T.summary || copy.summary || '';
      written = copy.variants || [];
    } catch (e) { T.error = e.message; }                  // the approved texts still go on, only captions are missing
    out[platform] = fixed
      ? newItems(T, all.map((hook, i) => ({ caption: '', hashtags: [], ...written[i], hook, audience: who[i], platform })), true, platform)
      : newItems(T, written.map((v, i) => ({ ...v, audience: v.audience || audiences[i] || '', platform })), true, platform);
    T.items.push(...out[platform]);
  }
  T.step = 'rendering';
  await renderAll(job, req, T.items);
  return out;
}

// Minimal ZIP writer (stored, no compression: videos don't shrink anyway). Opens as a folder in iPhone Files.
export async function writeZip(path, entries) {
  const { crc32 } = await import('node:zlib');
  const chunks = [], central = [];
  let offset = 0;
  const dosTime = () => { const d = new Date(); return [((d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1)) & 0xffff,
    (((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()) & 0xffff]; };
  const [t, dt] = dosTime();
  for (const e of entries) {
    const data = e.data ?? await readFile(e.path);
    const name = Buffer.from(e.name, 'utf8');
    const crc = crc32(data) >>> 0;
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6); lh.writeUInt16LE(0, 8);
    lh.writeUInt16LE(t, 10); lh.writeUInt16LE(dt, 12); lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(data.length, 18);
    lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(name.length, 26); lh.writeUInt16LE(0, 28);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x0800, 8); ch.writeUInt16LE(0, 10);
    ch.writeUInt16LE(t, 12); ch.writeUInt16LE(dt, 14); ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(name.length, 28); ch.writeUInt32LE(offset, 42);
    chunks.push(lh, name, data);
    central.push(ch, name);
    offset += 30 + name.length + data.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  await writeFile(path, Buffer.concat([...chunks, cd, end]));
  return path;
}

export const _forTests = { lookFor, buildFilters, wrapHook, renderVariant, getFont, writeZip };
