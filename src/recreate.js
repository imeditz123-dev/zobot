// Recreate tool: isolated add-on to the Fanvue app. Nothing here touches the chatbot.
//
// Flow:
//   1. Get a source video: paste a TikTok / Instagram / X / YouTube link (yt-dlp, kept fresh
//      automatically; optional cobalt API fallback) or upload a file from the phone.
//   2. Edit: trim (Wan reference videos must be 1 to 15 s) + crop (aspect presets, freeform,
//      zoom/pan). Rendered server-side with ffmpeg.
//   3. Pick reference images from your library (Supabase Storage, tiny thumbs for the grid).
//   4. Prompt: pick a template, Gemini writes a Wan 3.0 prompt that refers to inputs by
//      position ("Image 1", "Video 1") using what it sees in the refs + the clip.
//   5. WaveSpeed alibaba/wan-3.0-prime/reference-to-video renders the result.
//
// Egress rules (learned the hard way): videos NEVER go through Supabase. They live as temp
// files on Railway and are served to WaveSpeed via unguessable public tokens at /rf/:token.
// Only small reference images live in Supabase Storage, with ~20 KB thumbnails for browsing.

import express from 'express';
import { randomUUID, randomBytes } from 'node:crypto';
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { tmpdir } from 'node:os';
import { join, extname } from 'node:path';
import { GoogleGenerativeAI, HarmCategory, HarmBlockThreshold } from '@google/generative-ai';
import { config } from './config.js';
import { db } from './db.js';
import { wavespeedRun } from './reels.js';
import { run, FFMPEG, getYtDlp, ytFfmpegArgs } from './bin.js';

// ---- knobs ----
const WORK_ROOT = process.env.RECREATE_WORK_DIR || join(tmpdir(), 'recreate-jobs');
const FFPROBE = process.env.FFPROBE_BIN || 'ffprobe';
const WAN_MODEL = process.env.RECREATE_VIDEO_MODEL || 'alibaba/wan-3.0-prime/reference-to-video';
const VISION_MODEL = process.env.RECREATE_VISION_MODEL || 'gemini-2.5-flash';
const BUCKET = 'ref-library';
const JOB_TTL_MS = 6 * 60 * 60 * 1000;         // temp videos are deleted after 6 h
const MAX_UPLOAD_BYTES = 500 * 1024 * 1024;
const PRICE_PER_SEC = { '480p': 0.075, '720p': 0.15, '1080p': 0.30 };
const WAN_ASPECTS = ['16:9', '9:16', '1:1', '4:3', '3:4'];

const jobs = new Map();   // jobId -> job
const files = new Map();  // token -> { path, type, jobId }

// ---------------------------------------------------------------- helpers
function makeJob() {
  const id = randomUUID();
  const job = {
    id, dir: join(WORK_ROOT, id), createdAt: Date.now(),
    status: 'idle',          // idle | downloading | ready | error
    error: null, log: [],
    src: null,               // { path, token, w, h, dur }
    edit: null,              // { path, token, w, h, dur }
    gens: [],                // [{ id, status, url, error, params, startedAt }]
  };
  jobs.set(id, job);
  return job;
}
function logLine(job, msg) {
  job.log.push(msg);
  if (job.log.length > 80) job.log.shift();
  console.log(`[recreate ${job.id.slice(0, 8)}] ${msg}`);
}
function registerFile(path, jobId) {
  const token = randomBytes(14).toString('hex') + extname(path);
  files.set(token, { path, jobId, type: mime(path) });
  return token;
}
function mime(p) {
  const e = extname(p).toLowerCase();
  return e === '.mp4' ? 'video/mp4' : e === '.mov' ? 'video/quicktime' : e === '.webm' ? 'video/webm'
    : e === '.png' ? 'image/png' : e === '.webp' ? 'image/webp' : 'image/jpeg';
}
function publicBase(req) {
  if (process.env.PUBLIC_BASE_URL) return process.env.PUBLIC_BASE_URL.replace(/\/+$/, '');
  const proto = String(req.get('x-forwarded-proto') || req.protocol || 'https').split(',')[0].trim();
  return `${proto}://${req.get('host')}`;
}
const fileUrl = (req, token) => (token ? `${publicBase(req)}/rf/${token}` : null);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const even = (n) => Math.max(2, Math.round(n / 2) * 2);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));


// Instagram/private posts: paste the contents of a cookies.txt into YT_DLP_COOKIES_TXT on Railway.
let cookiesPath = null;
async function getCookiesPath() {
  if (process.env.YT_DLP_COOKIES && existsSync(process.env.YT_DLP_COOKIES)) return process.env.YT_DLP_COOKIES;
  if (!process.env.YT_DLP_COOKIES_TXT) return null;
  if (!cookiesPath) {
    cookiesPath = join(tmpdir(), 'recreate-cookies.txt');
    await writeFile(cookiesPath, process.env.YT_DLP_COOKIES_TXT.replace(/\\n/g, '\n'));
  }
  return cookiesPath;
}

// ---- pick an H.264 encoder that actually exists in this ffmpeg build ----
let encoderArgs = null;
async function getEncoderArgs() {
  if (encoderArgs) return encoderArgs;
  let list = '';
  try { list = (await run(FFMPEG, ['-hide_banner', '-encoders'], { timeoutMs: 20000 })).out; } catch { /* ignore */ }
  if (/\blibx264\b/.test(list)) encoderArgs = ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p'];
  else if (/\blibopenh264\b/.test(list)) encoderArgs = ['-c:v', 'libopenh264', '-b:v', '6M', '-pix_fmt', 'yuv420p'];
  else encoderArgs = ['-c:v', 'mpeg4', '-q:v', '3', '-pix_fmt', 'yuv420p'];
  console.log(`[recreate] video encoder: ${encoderArgs[1]}`);
  return encoderArgs;
}

// Some ffmpeg installs (Railway's nix ffmpeg) ship without ffprobe. Remember if it's missing and
// read the same info from ffmpeg's own stream report instead.
let ffprobeMissing = false;
async function probe(path) {
  if (!ffprobeMissing) {
    try { return await probeWithFfprobe(path); }
    catch (e) {
      if (!/not found|ENOENT|failed to start/i.test(e.message)) throw e;
      ffprobeMissing = true;
      console.warn('[recreate] ffprobe not available, reading video info with ffmpeg instead');
    }
  }
  return probeWithFfmpeg(path);
}

async function probeWithFfmpeg(path) {
  // Decoding one frame to the null muxer exits 0 and prints the full input report on stderr.
  const { err } = await run(FFMPEG, ['-hide_banner', '-i', path, '-map', '0:v:0', '-frames:v', '1', '-f', 'null', '-'], { timeoutMs: 60000 });
  const d = err.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  const dur = d ? Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3]) : 0;
  const vline = (err.match(/Stream #\d+:\d+[^\n]*?: Video: [^\n]*/) || [''])[0];
  const vcodec = (vline.match(/Video: (\w+)/) || [])[1] || '';
  const size = vline.match(/, (\d{2,5})x(\d{2,5})[ ,]/);
  let w = size ? Number(size[1]) : 0, h = size ? Number(size[2]) : 0;
  const rot = Number((err.match(/rotation of (-?\d+(?:\.\d+)?) degrees/) || err.match(/rotate\s*:\s*(-?\d+)/) || [])[1] || 0);
  if (Math.abs(Math.round(rot)) % 180 === 90) [w, h] = [h, w]; // ffmpeg auto-rotates
  return { w, h, vcodec, dur, hasAudio: /Stream #\d+:\d+[^\n]*?: Audio:/.test(err) };
}

async function probeWithFfprobe(path) {
  const { out } = await run(FFPROBE, ['-v', 'error', '-show_entries',
    'stream=codec_type,codec_name,width,height:stream_tags=rotate:stream_side_data=rotation:format=duration',
    '-of', 'json', path], { timeoutMs: 30000 });
  const j = JSON.parse(out || '{}');
  const v = (j.streams || []).find((s) => s.codec_type === 'video') || {};
  const vcodec = v.codec_name || '';
  let rot = Number(v.tags?.rotate || 0);
  for (const sd of v.side_data_list || []) if (sd.rotation != null) rot = Number(sd.rotation);
  let w = v.width || 0, h = v.height || 0;
  if (Math.abs(rot) % 180 === 90) [w, h] = [h, w]; // ffmpeg auto-rotates, so use displayed size
  return { w, h, vcodec, dur: Number(j.format?.duration || 0), hasAudio: (j.streams || []).some((s) => s.codec_type === 'audio') };
}

async function finishSource(job, path) {
  let info = await probe(path);
  if (!info.w || !info.h) throw new Error('could not read the video (no video stream)');
  // H.265/VP9/AV1 won't preview in many phone browsers; convert once to H.264 so it plays
  // everywhere (and WaveSpeed gets the most compatible input even if you skip editing).
  if (info.vcodec && info.vcodec !== 'h264') {
    logLine(job, `converting ${info.vcodec} to H.264 for playback…`);
    const out = join(job.dir, 'src_h264.mp4');
    const enc = await getEncoderArgs();
    await run(FFMPEG, ['-y', '-i', path, ...enc, '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', out], { timeoutMs: 300000 });
    path = out;
    info = await probe(path);
  }
  job.src = { path, token: registerFile(path, job.id), ...info };
  job.edit = null;
  job.status = 'ready';
  logLine(job, `source ready: ${info.w}x${info.h}, ${info.dur.toFixed(1)}s`);
}

// ---------------------------------------------------------------- 1. download
async function downloadWithYtDlp(job, url) {
  const bin = await getYtDlp();
  const args = [
    '--no-playlist', '--no-warnings', '--max-filesize', '400M',
    // Skip TikTok's watermarked "download" rendition; prefer H.264 MP4 up to 1080p.
    '-f', 'bv*[format_id!*=download]+ba/b[format_id!*=download]/bv*+ba/b',
    '-S', 'vcodec:h264,res:1080,ext:mp4:m4a',
    '--merge-output-format', 'mp4',
    ...ytFfmpegArgs(),
    '-o', join(job.dir, 'src.%(ext)s'),
  ];
  const cookies = await getCookiesPath();
  if (cookies) args.push('--cookies', cookies);
  args.push(url);
  await run(bin, args, { timeoutMs: 180000 });
  const found = (await readdir(job.dir)).find((f) => /^src\.(mp4|mov|mkv|webm)$/i.test(f));
  if (!found) throw new Error('yt-dlp produced no video file');
  return join(job.dir, found);
}

// TikTok fallback: TikWM returns the no-watermark file and usually works for posts TikTok marks
// "sensitive" / "log in for access" (which yt-dlp can't fetch without cookies).
const isTikTok = (u) => /(^|[./])tiktok\.com\//i.test(u);
const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';

// Ask TikWM about the post. Retries (rate limits / hiccups) and alternates its two endpoints.
async function tikwmInfo(url) {
  let last = 'no response';
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await sleep(1500 * attempt);
    try {
      const r = attempt % 2 === 0
        ? await fetch('https://www.tikwm.com/api/', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': UA },
          body: new URLSearchParams({ url, hd: '1' }),
        })
        : await fetch(`https://tikwm.com/api/?hd=1&url=${encodeURIComponent(url)}`, { headers: { 'User-Agent': UA } });
      const j = await r.json().catch(() => null);
      if (j?.code === 0 && j.data) return j.data;
      last = j?.msg || `HTTP ${r.status}`;
    } catch (e) { last = e.message; }
  }
  throw new Error(last);
}

async function downloadWithTikwm(job, url) {
  const d = await tikwmInfo(url);
  if (!d.hdplay && !d.play && d.images?.length) throw new Error('this TikTok is a photo slideshow, not a video');
  const abs = (u) => (!u ? null : /^https?:\/\//.test(u) ? u : `https://www.tikwm.com${u}`);
  // Direct TikTok CDN links can be tied to the requesting server, so also try TikWM's own hosted
  // copies. Never the "wmplay" (watermarked) version.
  const sources = [
    abs(d.hdplay),
    d.id && `https://www.tikwm.com/video/media/hdplay/${d.id}.mp4`,
    abs(d.play),
    d.id && `https://www.tikwm.com/video/media/play/${d.id}.mp4`,
  ].filter((u, i, a) => u && a.indexOf(u) === i);
  if (!sources.length) throw new Error('TikWM returned no video');

  const path = join(job.dir, 'src.mp4');
  const fails = [];
  for (const link of sources) {
    try {
      const res = await fetch(link, { headers: { 'User-Agent': UA, Referer: 'https://www.tikwm.com/' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      await pipeline(Readable.fromWeb(res.body), createWriteStream(path));
      if ((await stat(path)).size < 20000) throw new Error('file too small (not a video)');
      return path;
    } catch (e) {
      fails.push(`${new URL(link).hostname}: ${e.message}`);
      logLine(job, `TikWM source failed (${fails.at(-1)}), trying next…`);
    }
  }
  throw new Error(`every TikWM file source failed (${fails.join('; ')})`);
}

// Optional fallback: any cobalt-compatible API (set COBALT_API_URL, optional COBALT_API_KEY).
async function downloadWithCobalt(job, url) {
  const api = process.env.COBALT_API_URL;
  if (!api) throw new Error('no fallback downloader configured');
  const headers = { Accept: 'application/json', 'Content-Type': 'application/json' };
  if (process.env.COBALT_API_KEY) headers.Authorization = `Api-Key ${process.env.COBALT_API_KEY}`;
  const r = await fetch(api, { method: 'POST', headers, body: JSON.stringify({ url, videoQuality: '1080', downloadMode: 'auto' }) });
  const j = await r.json().catch(() => ({}));
  let link = null;
  if (j.status === 'redirect' || j.status === 'tunnel') link = j.url;
  else if (j.status === 'picker') link = (j.picker || []).find((p) => p.type === 'video')?.url;
  if (!link) throw new Error(`cobalt: ${j.error?.code || j.status || r.status}`);
  const path = join(job.dir, 'src.mp4');
  const res = await fetch(link);
  if (!res.ok) throw new Error(`cobalt file HTTP ${res.status}`);
  await pipeline(Readable.fromWeb(res.body), createWriteStream(path));
  return path;
}

async function processDownload(job, url) {
  try {
    await mkdir(job.dir, { recursive: true });
    job.status = 'downloading';
    logLine(job, 'downloading…');
    // Try each downloader in turn: yt-dlp, then TikWM (TikTok only), then cobalt (if set up).
    const attempts = [['yt-dlp', downloadWithYtDlp]];
    if (isTikTok(url)) attempts.push(['TikWM', downloadWithTikwm]);
    if (process.env.COBALT_API_URL) attempts.push(['cobalt', downloadWithCobalt]);
    let path = null;
    const errors = [];
    for (const [name, fn] of attempts) {
      try {
        if (errors.length) logLine(job, `trying ${name}…`);
        path = await fn(job, url);
        break;
      } catch (e) {
        errors.push(`${name}: ${e.message.slice(0, 160)}`);
        logLine(job, `${name} failed: ${e.message.slice(0, 200)}`);
      }
    }
    if (!path) {
      // Show every downloader's REAL reason (yt-dlp always says "log in" on age-restricted
      // posts, which used to hide why the fallback failed).
      const tidy = (m) => m.replace(/^yt-dlp: .*?(log ?in|comfortable|age|private)[^|]*/i, 'yt-dlp: post needs a logged-in account (age-restricted)');
      throw new Error(`Couldn't download it. ${errors.map(tidy).join(' | ')}. `
        + 'Tip: try again in a minute, or save the video to your phone and use Upload.');
    }
    await finishSource(job, path);
  } catch (e) {
    job.status = 'error';
    job.error = e.message.slice(0, 400);
    logLine(job, `ERROR: ${job.error}`);
  }
}

// ---------------------------------------------------------------- 2. edit (trim + crop)
async function renderEdit(job, { start, end, crop }) {
  const src = job.src;
  const s = clamp(Number(start) || 0, 0, Math.max(0, src.dur - 1));
  let e = clamp(Number(end) || src.dur, s + 1, src.dur || s + 1);
  if (e - s > 15) e = s + 15;                       // Wan: each reference video is 1 to 15 s
  const len = Math.max(1, e - s);

  // crop arrives normalized (0..1) relative to the displayed frame
  const c = crop || { x: 0, y: 0, w: 1, h: 1 };
  let cw = even(clamp(c.w, 0.05, 1) * src.w), ch = even(clamp(c.h, 0.05, 1) * src.h);
  cw = Math.min(cw, src.w - (src.w % 2)); ch = Math.min(ch, src.h - (src.h % 2));
  const cx = even(clamp(c.x, 0, 1) * src.w), cy = even(clamp(c.y, 0, 1) * src.h);
  const x = Math.min(cx, src.w - cw), y = Math.min(cy, src.h - ch);

  // Keep the source resolution. Never downscale; only upscale if the short side is under Wan's
  // 240px minimum. Skip the crop filter entirely when the box is the full frame.
  const full = x === 0 && y === 0 && cw === src.w && ch === src.h;   // odd sizes still crop 1px (x264 needs even)
  const cropped = !(x === 0 && y === 0 && cw >= src.w - 1 && ch >= src.h - 1);
  const scale = Math.min(cw, ch) < 240 ? 240 / Math.min(cw, ch) : 1;
  const tw = even(cw * scale), th = even(ch * scale);
  const vf = [full ? null : `crop=${cw}:${ch}:${x}:${y}`, scale !== 1 ? `scale=${tw}:${th}:flags=lanczos` : null, 'setsar=1']
    .filter(Boolean).join(',');

  const out = join(job.dir, `edit_${Date.now()}.mp4`);
  const enc = await getEncoderArgs();
  await run(FFMPEG, [
    '-y', '-ss', s.toFixed(3), '-i', src.path, '-t', len.toFixed(3),
    '-vf', vf,
    ...enc, '-c:a', 'aac', '-b:a', '128k', '-ac', '2', '-movflags', '+faststart', out,
  ], { timeoutMs: 240000 });

  const info = await probe(out);
  const size = (await stat(out)).size;
  if (size > 100 * 1024 * 1024) throw new Error('edited clip is over 100 MB (Wan limit); trim it shorter');
  job.edit = { path: out, token: registerFile(out, job.id), ...info, start: s, end: e, cropped, srcW: src.w, srcH: src.h };
  logLine(job, `edited: ${info.w}x${info.h}, ${info.dur.toFixed(1)}s`);
  return job.edit;
}

// ---------------------------------------------------------------- 3. reference library
let bucketReady = false;
async function ensureBucket() {
  if (bucketReady) return;
  const { data } = await db.storage.getBucket(BUCKET);
  if (!data) {
    const { error } = await db.storage.createBucket(BUCKET, { public: true, fileSizeLimit: '15MB' });
    if (error && !/exist/i.test(error.message)) throw error;
  }
  bucketReady = true;
}
// One image can show several things (face + upper body, face + outfit, ...), so each image has a
// SET of tags. "upper" = upper body, "body" = full body.
const TAGS = ['face', 'upper', 'body', 'outfit', 'other'];
function normTags(input) {
  const raw = Array.isArray(input) ? input.join(' ') : String(input || '');
  const s = raw.toLowerCase()
    .replace(/upper[\s_-]*body/g, 'upper').replace(/full[\s_-]*body/g, 'body')
    .replace(/clothes|clothing|outfits?/g, 'outfit');
  const set = new Set(s.split(/[\s,+/&-]+/).filter((t) => TAGS.includes(t)));
  const out = TAGS.filter((t) => set.has(t));
  return out.length ? out : ['other'];
}
const slug = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'ref';
// file name encodes tags + name so we need no extra DB table: <tag-tag>__<id>__<name>.jpg
function parseName(file) {
  const m = file.match(/^([a-z-]+)__([a-z0-9]+)__(.*)\.jpg$/);
  if (!m) return null;
  const tags = m[1].split('-').filter((t) => TAGS.includes(t));
  return { tags: tags.length ? tags : ['other'], id: m[2], name: m[3].replace(/-/g, ' '), file };
}
function publicUrl(path) {
  return db.storage.from(BUCKET).getPublicUrl(path).data.publicUrl;
}
async function listLibrary() {
  await ensureBucket();
  const { data, error } = await db.storage.from(BUCKET).list('full', { limit: 500, sortBy: { column: 'created_at', order: 'desc' } });
  if (error) throw error;
  return (data || []).map((o) => parseName(o.name)).filter(Boolean).map((r) => ({
    ...r, url: publicUrl(`full/${r.file}`), thumb: publicUrl(`thumb/${r.file}`),
  }));
}
async function saveToLibrary({ tags, name, full, thumb }) {
  await ensureBucket();
  const id = randomBytes(5).toString('hex');
  const file = `${normTags(tags).join('-')}__${id}__${slug(name)}.jpg`;
  const opts = { contentType: 'image/jpeg', cacheControl: '31536000', upsert: false };
  let e1 = (await db.storage.from(BUCKET).upload(`full/${file}`, full, opts)).error;
  if (e1) throw e1;
  let e2 = (await db.storage.from(BUCKET).upload(`thumb/${file}`, thumb, opts)).error;
  if (e2) throw e2;
  return { id, file };
}
// Normalize any image (from a URL) to a 1280px full + 256px thumb using ffmpeg.
async function imageToJpegs(inputPath) {
  const full = inputPath + '.full.jpg', thumb = inputPath + '.thumb.jpg';
  await run(FFMPEG, ['-y', '-i', inputPath, '-vf', "scale='min(1280,iw)':-2", '-frames:v', '1', '-q:v', '3', full], { timeoutMs: 30000 });
  await run(FFMPEG, ['-y', '-i', inputPath, '-vf', 'scale=256:-2', '-frames:v', '1', '-q:v', '5', thumb], { timeoutMs: 30000 });
  return { full: await readFile(full), thumb: await readFile(thumb) };
}

// ---------------------------------------------------------------- 4. auto prompt
const TEMPLATES = {
  faceswap: 'Replace ONLY the face/identity of the main person in Video 1 with the person from the reference image(s). Keep the body, outfit, hair styling cues and everything else from Video 1 unless a reference image is marked as body/outfit.',
  fullswap: 'Replace the entire main person in Video 1 (face, body, skin, hair) with the person from the reference image(s), keeping Video 1\'s outfit unless an outfit reference is provided.',
  swap_newoutfit: 'Replace the main person in Video 1 with the person from the face/body reference image(s) and dress them in the outfit shown in the outfit reference image.',
  recreate: 'Recreate Video 1 shot-for-shot with the person from the reference image(s) as the performer: same choreography, timing, framing, camera movement, setting and lighting.',
  custom: '',
};

const PROMPT_SYSTEM = `You write prompts for the Alibaba Wan 3.0 reference-to-video model.
Inputs are referred to ONLY by position: "Image 1", "Image 2", ... (the reference images, in the
exact order listed below) and "Video 1" (the source clip). Use those exact names.

Write ONE prompt of 90 to 170 words, flowing prose, no lists, no headings.
Cover, in this order:
1. Subject: who appears and which Image supplies what (face, upper body, full body, outfit). One image
   may show several of these (e.g. face + outfit, or face + upper body); use it as the source for each
   thing it shows, and say so (e.g. "her face and outfit from Image 1"). Describe the reference
   identity precisely from the images so it locks: face shape, eye colour, eyebrows, nose, lips,
   skin tone, hair colour/length/style, body type, any distinctive features.
2. Action: reproduce Video 1's exact motion, choreography, gestures, timing, head turns and facial
   expressions, describing the actual movement you see in the frames.
3. Environment: keep Video 1's setting, background and props (describe them briefly).
4. Visual direction: match Video 1's camera framing and camera movement and its lighting; photorealistic,
   natural skin texture with pores, realistic hair movement, correct hands and fingers, identity
   consistent in every frame, real phone-camera look.
Rules: never mention resolution, aspect ratio, fps or duration. Never use negative phrasing
("no", "without", "avoid", "don't"); say what you want instead. Output ONLY the prompt text.`;

async function extractFrames(videoPath, dur, dir) {
  const out = [];
  for (const [i, f] of [0.15, 0.5, 0.85].entries()) {
    const p = join(dir, `pf_${Date.now()}_${i}.jpg`);
    await run(FFMPEG, ['-y', '-ss', (dur * f).toFixed(2), '-i', videoPath, '-frames:v', '1', '-vf', 'scale=512:-2', '-q:v', '4', p], { timeoutMs: 30000 });
    out.push(p);
  }
  return out;
}

async function writePrompt(job, refs, template, extra) {
  const clip = job.edit || job.src;
  const goal = [TEMPLATES[template] ?? '', String(extra || '').trim()].filter(Boolean).join(' ');
  if (!config.gemini.apiKey) throw new Error('GEMINI_API_KEY is not set');
  const genAI = new GoogleGenerativeAI(config.gemini.apiKey);
  const safetySettings = [HarmCategory.HARM_CATEGORY_HARASSMENT, HarmCategory.HARM_CATEGORY_HATE_SPEECH,
    HarmCategory.HARM_CATEGORY_SEXUALLY_EXPLICIT, HarmCategory.HARM_CATEGORY_DANGEROUS_CONTENT]
    .map((category) => ({ category, threshold: HarmBlockThreshold.BLOCK_NONE }));
  const model = genAI.getGenerativeModel({ model: VISION_MODEL, systemInstruction: PROMPT_SYSTEM, safetySettings });

  const parts = [{ text: `GOAL: ${goal || 'Recreate Video 1 with the reference person.'}` }];
  for (const [i, r] of refs.entries()) {
    const res = await fetch(r.url);
    if (!res.ok) throw new Error(`could not load reference ${i + 1}`);
    const buf = Buffer.from(await res.arrayBuffer());
    parts.push({ text: `Image ${i + 1} (role: ${r.role || 'reference'}):` });
    parts.push({ inlineData: { mimeType: res.headers.get('content-type') || 'image/jpeg', data: buf.toString('base64') } });
  }
  const frames = await extractFrames(clip.path, clip.dur, job.dir);
  parts.push({ text: 'Frames from Video 1 (start, middle, end):' });
  for (const f of frames) parts.push({ inlineData: { mimeType: 'image/jpeg', data: (await readFile(f)).toString('base64') } });

  const res = await model.generateContent({ contents: [{ role: 'user', parts }] });
  const txt = res.response.text().trim().replace(/^["'`]+|["'`]+$/g, '');
  if (!txt) throw new Error('Gemini returned an empty prompt');
  return txt;
}

// ---------------------------------------------------------------- cleanup
setInterval(async () => {
  const cutoff = Date.now() - JOB_TTL_MS;
  for (const [id, job] of jobs) {
    if (job.createdAt > cutoff) continue;
    if (job.gens.some((g) => g.status === 'running')) continue;
    jobs.delete(id);
    for (const [t, f] of files) if (f.jobId === id) files.delete(t);
    await rm(job.dir, { recursive: true, force: true }).catch(() => {});
  }
}, 30 * 60 * 1000).unref();

// ================================================================ routes
export function mountRecreate(app) {
  const r = express.Router();

  const getJob = (req, res) => {
    const job = jobs.get(req.body?.jobId || req.params.id);
    if (!job) { res.status(404).json({ error: 'job expired or unknown, start again' }); return null; }
    return job;
  };

  // Start from a link (async; poll /job/:id)
  r.post('/start', (req, res) => {
    const url = String(req.body?.url || '').trim().match(/https?:\/\/\S+/)?.[0];
    if (!url) return res.status(400).json({ error: 'paste a video link' });
    const job = makeJob();
    processDownload(job, url);
    res.json({ jobId: job.id });
  });

  // Start from a phone upload (raw body stream, Content-Type: application/octet-stream)
  r.post('/upload', async (req, res) => {
    const job = makeJob();
    try {
      await mkdir(job.dir, { recursive: true });
      const ext = (extname(String(req.get('x-filename') || '')).toLowerCase().match(/^\.(mp4|mov|webm|m4v)$/)?.[0]) || '.mp4';
      const path = join(job.dir, 'src' + ext);
      let bytes = 0;
      req.on('data', (chunk) => { bytes += chunk.length; if (bytes > MAX_UPLOAD_BYTES) req.destroy(new Error('file too large (500 MB max)')); });
      await pipeline(req, createWriteStream(path));
      await finishSource(job, path);
      res.json({ jobId: job.id });
    } catch (e) {
      jobs.delete(job.id);
      await rm(job.dir, { recursive: true, force: true }).catch(() => {});
      res.status(400).json({ error: e.message });
    }
  });

  r.get('/job/:id', (req, res) => {
    const job = getJob(req, res); if (!job) return;
    res.json({
      id: job.id, status: job.status, error: job.error, log: job.log,
      src: job.src && { url: fileUrl(req, job.src.token), w: job.src.w, h: job.src.h, dur: job.src.dur },
      edit: job.edit && { url: fileUrl(req, job.edit.token), w: job.edit.w, h: job.edit.h, dur: job.edit.dur, start: job.edit.start, end: job.edit.end },
      gens: job.gens.map((g) => ({ id: g.id, status: g.status, url: g.url, error: g.error, params: g.params, startedAt: g.startedAt })),
    });
  });

  r.post('/edit', async (req, res) => {
    const job = getJob(req, res); if (!job) return;
    if (!job.src) return res.status(400).json({ error: 'no source video yet' });
    try {
      const ed = await renderEdit(job, req.body || {});
      res.json({ url: fileUrl(req, ed.token), w: ed.w, h: ed.h, dur: ed.dur, start: ed.start, end: ed.end, cropped: ed.cropped, srcW: ed.srcW, srcH: ed.srcH });
    } catch (e) {
      logLine(job, `edit failed: ${e.message.slice(0, 300)}`);
      res.status(500).json({ error: e.message.slice(0, 400) });
    }
  });

  r.post('/autoprompt', async (req, res) => {
    const job = getJob(req, res); if (!job) return;
    if (!job.src) return res.status(400).json({ error: 'no video yet' });
    const refs = Array.isArray(req.body?.refs) ? req.body.refs.slice(0, 10) : [];
    if (!refs.length) return res.status(400).json({ error: 'pick at least one reference image first' });
    try {
      res.json({ prompt: await writePrompt(job, refs, req.body?.template, req.body?.extra) });
    } catch (e) {
      res.status(500).json({ error: e.message.slice(0, 400) });
    }
  });

  r.post('/generate', async (req, res) => {
    const job = getJob(req, res); if (!job) return;
    const clip = job.edit || job.src;
    if (!clip) return res.status(400).json({ error: 'no video yet' });
    if (clip.dur > 15.5) return res.status(400).json({ error: 'trim the video to 15 seconds or less first (Wan limit)' });
    const b = req.body || {};
    const prompt = String(b.prompt || '').trim();
    if (!prompt) return res.status(400).json({ error: 'write or auto-generate a prompt first' });
    const refUrls = (Array.isArray(b.refUrls) ? b.refUrls : []).filter((u) => /^https:\/\//.test(u)).slice(0, 10);
    const resolution = ['480p', '720p', '1080p'].includes(b.resolution) ? b.resolution : '720p';
    const aspect = WAN_ASPECTS.includes(b.aspect_ratio) ? b.aspect_ratio : '9:16';
    const maxOut = Math.max(2, Math.floor(30 - clip.dur));   // input + output <= 30 s
    const duration = clamp(Math.round(Number(b.duration) || clip.dur), 2, Math.min(30, maxOut));

    const input = {
      prompt,
      reference_videos: [fileUrl(req, clip.token)],
      ...(refUrls.length ? { reference_images: refUrls } : {}),
      resolution, aspect_ratio: aspect, duration,
      generate_audio: b.generate_audio !== false,
      enable_prompt_expansion: Boolean(b.enable_prompt_expansion),
      ...(Number.isInteger(b.seed) ? { seed: b.seed } : {}),
    };
    const gen = {
      id: randomBytes(6).toString('hex'), status: 'running', url: null, error: null, startedAt: Date.now(),
      params: { resolution, aspect_ratio: aspect, duration, refs: refUrls.length, cost: +(PRICE_PER_SEC[resolution] * duration).toFixed(2) },
    };
    job.gens.unshift(gen);
    res.json({ genId: gen.id, params: gen.params });
    try {
      logLine(job, `Wan 3.0: ${resolution} ${aspect} ${duration}s, ${refUrls.length} ref image(s)…`);
      gen.url = await wavespeedRun(WAN_MODEL, input, { pollMs: 4000, timeoutMs: 20 * 60 * 1000 });
      gen.status = 'done';
      logLine(job, 'video ready');
    } catch (e) {
      gen.status = 'error';
      gen.error = e.message.slice(0, 400);
      logLine(job, `generation failed: ${gen.error}`);
    }
  });

  // Download a finished result through us (lets the phone save it). Only our own outputs.
  r.get('/save', async (req, res) => {
    const u = String(req.query.u || '');
    const known = [...jobs.values()].some((j) => j.gens.some((g) => g.url === u));
    if (!known) return res.status(404).json({ error: 'unknown result (results are kept for 6 hours)' });
    const up = await fetch(u);
    if (!up.ok) return res.status(502).json({ error: `source HTTP ${up.status}` });
    res.set('Content-Type', up.headers.get('content-type') || 'video/mp4');
    res.set('Content-Disposition', `attachment; filename="recreate_${Date.now()}.mp4"`);
    await pipeline(Readable.fromWeb(up.body), res);
  });

  // ---- reference library ----
  r.get('/library', async (_req, res) => {
    try { res.json({ items: await listLibrary() }); }
    catch (e) { res.status(500).json({ error: e.message }); }
  });

  r.post('/library/upload', async (req, res) => {
    const dec = (d) => { const m = String(d || '').match(/^data:image\/[\w+.-]+;base64,(.+)$/); return m ? Buffer.from(m[1], 'base64') : null; };
    const full = dec(req.body?.full), thumb = dec(req.body?.thumb);
    if (!full || !thumb) return res.status(400).json({ error: 'send full + thumb as base64 image data URLs' });
    try {
      const saved = await saveToLibrary({ tags: req.body?.tags ?? req.body?.role, name: req.body?.name, full, thumb });
      console.log(`[recreate] library: saved ${saved.file} (${Math.round(full.length / 1024)} KB)`);
      res.json(saved);
    } catch (e) {
      console.error(`[recreate] library upload failed: ${e.message}`);
      res.status(500).json({ error: e.message });
    }
  });

  // Add from a link (e.g. "copy image address" on an asset in your WaveSpeed library)
  r.post('/library/from-url', async (req, res) => {
    const url = String(req.body?.url || '').trim();
    if (!/^https?:\/\//.test(url)) return res.status(400).json({ error: 'paste an image link' });
    const tmp = join(WORK_ROOT, `dl_${randomBytes(6).toString('hex')}`);
    try {
      await mkdir(WORK_ROOT, { recursive: true });
      const up = await fetch(url);
      if (!up.ok) throw new Error(`could not fetch image (HTTP ${up.status})`);
      await pipeline(Readable.fromWeb(up.body), createWriteStream(tmp));
      const { full, thumb } = await imageToJpegs(tmp);
      res.json(await saveToLibrary({ tags: req.body?.tags ?? req.body?.role, name: req.body?.name, full, thumb }));
    } catch (e) {
      res.status(500).json({ error: e.message.slice(0, 300) });
    } finally {
      for (const p of [tmp, tmp + '.full.jpg', tmp + '.thumb.jpg']) rm(p, { force: true }).catch(() => {});
    }
  });

  r.post('/library/update', async (req, res) => {
    const old = parseName(String(req.body?.file || ''));
    if (!old) return res.status(400).json({ error: 'bad file' });
    const newTags = req.body?.tags != null || req.body?.role != null ? normTags(req.body?.tags ?? req.body?.role) : old.tags;
    const file = `${newTags.join('-')}__${old.id}__${slug(req.body?.name ?? old.name)}.jpg`;
    if (file === old.file) return res.json({ file });
    try {
      for (const dir of ['full', 'thumb']) {
        const { error } = await db.storage.from(BUCKET).move(`${dir}/${old.file}`, `${dir}/${file}`);
        if (error) throw error;
      }
      res.json({ file });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  r.post('/library/delete', async (req, res) => {
    const old = parseName(String(req.body?.file || ''));
    if (!old) return res.status(400).json({ error: 'bad file' });
    const { error } = await db.storage.from(BUCKET).remove([`full/${old.file}`, `thumb/${old.file}`]);
    if (error) return res.status(500).json({ error: error.message });
    res.json({ ok: true });
  });

  r.get('/config', (_req, res) => res.json({
    prices: PRICE_PER_SEC, aspects: WAN_ASPECTS, templates: Object.keys(TEMPLATES),
    wavespeed: Boolean(process.env.WAVESPEED_API_KEY), gemini: Boolean(config.gemini.apiKey),
    fallbackDownloader: Boolean(process.env.COBALT_API_URL),
    igCookies: Boolean(process.env.YT_DLP_COOKIES_TXT || process.env.YT_DLP_COOKIES),
  }));

  app.use('/api/recreate', r); // inherits the /api password gate in server.js

  // Public, unguessable file links so WaveSpeed (and the phone's <video>) can fetch clips.
  app.get('/rf/:token', (req, res) => {
    const f = files.get(req.params.token);
    if (!f || !existsSync(f.path)) return res.status(404).end();
    res.set('Content-Type', f.type);
    res.set('Cache-Control', 'private, max-age=3600');
    res.set('Accept-Ranges', 'bytes');
    // Range support so iPhone Safari can play/scrub the video.
    stat(f.path).then(({ size }) => {
      const range = req.headers.range && /bytes=(\d*)-(\d*)/.exec(req.headers.range);
      if (range) {
        const startB = range[1] ? Number(range[1]) : 0;
        const endB = range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
        res.status(206).set({ 'Content-Range': `bytes ${startB}-${endB}/${size}`, 'Content-Length': endB - startB + 1 });
        createReadStream(f.path, { start: startB, end: endB }).pipe(res);
      } else {
        res.set('Content-Length', size);
        createReadStream(f.path).pipe(res);
      }
    }).catch(() => res.status(404).end());
  });

  getYtDlp().catch(() => {}); // warm the fresh yt-dlp download in the background
  console.log('🎞️  Recreate tool mounted at /recreate.html');
}
