// Reels tool — isolated add-on to the Fanvue app. Nothing here touches the chatbot.
//
// Pipeline:
//   1. yt-dlp downloads an Instagram reel to a temp job folder.
//   2. ffmpeg builds a motion timeline (how much the picture changes frame-to-frame)
//      so we can find the "standing still" moments, then extracts those candidate frames.
//   3. Gemini vision (the key you already have) picks the cleanest frame:
//      still, sharp, relaxed neutral face, mouth closed, eyes open, facing camera.
//   4. WaveSpeed "nano-banana-pro/edit" generates an image from your reference + prompt.
//   5. WaveSpeed "kling-v3.0-std/motion-control" animates that image using the reel as the
//      driving motion video.
//
// Files the external APIs need to fetch are served publicly at /r/:token (unguessable id).
// The action endpoints live under /api/reels and inherit the dashboard password gate.

import express from 'express';
import { randomUUID, randomBytes } from 'node:crypto';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { cleanFile } from './clean.js';
import { saveToDrive } from './drive.js';
import { tmpdir } from 'node:os';
import { join, extname } from 'node:path';
import { config } from './config.js';
import { GoogleGenerativeAI } from '@google/generative-ai';
import { run, FFMPEG, getYtDlp, ytFfmpegArgs } from './bin.js';

// ---- knobs (all overridable via env; sensible defaults so it runs out of the box) ----
const WORK_ROOT   = process.env.REELS_WORK_DIR   || join(tmpdir(), 'reels-jobs');
const IMAGE_MODEL = process.env.REELS_IMAGE_MODEL || 'google/nano-banana-pro/edit';
const VIDEO_MODEL = process.env.REELS_VIDEO_MODEL || 'kwaivgi/kling-v3.0-std/motion-control';
const VISION_MODEL = process.env.REELS_VISION_MODEL || 'gemini-2.5-flash';
const MAX_CANDIDATES = Number(process.env.REELS_MAX_CANDIDATES || 12);
const wavespeedKey = () => process.env.WAVESPEED_API_KEY || '';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- in-memory state (single-user tool; fine to reset on redeploy) ----
const jobs = new Map();   // jobId -> job object (see makeJob)
const files = new Map();  // token -> { path, type }

function makeJob() {
  const id = randomUUID();
  const dir = join(WORK_ROOT, id);
  const job = {
    id, dir,
    status: 'starting',        // starting | downloading | analyzing | frame_ready | error
    log: [],
    error: null,
    videoPath: null,           // downloaded reel
    videoToken: null,          // public token for the reel (Kling driving video)
    candidates: [],            // [{ index, t, motion, path, token }]
    selectedIndex: null,       // index into candidates
    referenceToken: null,      // uploaded reference image
    imageTask: { status: 'idle', url: null, error: null },  // idle|running|done|error
    videoTask: { status: 'idle', url: null, error: null },
  };
  jobs.set(id, job);
  return job;
}

function logLine(job, msg) {
  job.log.push(msg);
  if (job.log.length > 100) job.log.shift();
  console.log(`[reels ${job.id.slice(0, 8)}] ${msg}`);
}

// Every generated file is stripped of metadata + verified before the app shows it.
async function cleanResult(job, req, url, name) {
  const raw = join(job.dir, `${name}_raw`);
  let last;
  for (let a = 1; a <= 3; a++) {
    try {
      const up = await fetch(url);
      if (!up.ok) throw new Error(`HTTP ${up.status}`);
      await pipeline(Readable.fromWeb(up.body), createWriteStream(raw));
      last = null; break;
    } catch (e) { last = e; await sleep(2000 * a); }
  }
  if (last) throw new Error(`could not download the result (${last.message})`);
  const c = await cleanFile(raw, join(job.dir, `${name}_clean`));
  logLine(job, c.verify.ok ? `metadata removed and verified clean (${c.removed.join(', ') || 'nothing was there'})`
    : `metadata check found: ${c.verify.problems.join(', ')}`);
  const token = registerFile(c.path);
  const image = name.includes('image');
  const drive = await saveToDrive(c.path, { name: `reels-${name}`, kind: image ? 'Images' : 'Reels' });
  return { url: `${publicBase(req)}/r/${token}`, clean: c.verify, drive };
}

// ---- public file serving (so WaveSpeed can fetch our local frames/reel/reference) ----
function registerFile(path) {
  const token = randomBytes(12).toString('hex') + extname(path);
  files.set(token, { path, type: contentType(path) });
  return token;
}
function contentType(path) {
  const e = extname(path).toLowerCase();
  return e === '.mp4' ? 'video/mp4'
    : e === '.png' ? 'image/png'
    : e === '.webp' ? 'image/webp'
    : 'image/jpeg';
}
function publicBase(req) {
  return process.env.PUBLIC_BASE_URL || `https://${req.get('host')}`;
}

// ---- 1. download ----
async function downloadReel(job, url) {
  job.status = 'downloading';
  logLine(job, 'downloading reel…');
  const outTpl = join(job.dir, 'reel.%(ext)s');
  const args = [
    '--no-playlist', '--no-warnings',
    '-S', 'ext:mp4:m4a', '--merge-output-format', 'mp4',
    ...ytFfmpegArgs(),
    '-o', outTpl,
  ];
  if (process.env.YT_DLP_COOKIES && existsSync(process.env.YT_DLP_COOKIES)) {
    args.push('--cookies', process.env.YT_DLP_COOKIES); // for private/age-gated reels
  }
  args.push(url);
  await run(await getYtDlp(), args, { timeoutMs: 120000 });
  const found = (await readdir(job.dir)).find((f) => f.startsWith('reel.') && /\.(mp4|mov|mkv|webm)$/i.test(f));
  if (!found) throw new Error('download produced no video file');
  job.videoPath = join(job.dir, found);
  job.videoToken = registerFile(job.videoPath);
  logLine(job, `downloaded ${found}`);
}

// ---- 2. motion timeline -> candidate still frames ----
// tblend difference + signalstats gives per-frame YAVG ≈ how much moved since the last frame.
// Low YAVG = the subject is holding still.
async function motionTimeline(job) {
  const motionFile = join(job.dir, 'motion.txt');
  await run(FFMPEG, [
    '-y', '-i', job.videoPath,
    '-vf', `fps=6,scale=240:-1,tblend=all_mode=difference,signalstats,metadata=print:file=${motionFile}`,
    '-an', '-f', 'null', '-',
  ], { timeoutMs: 120000 });
  const txt = await readFile(motionFile, 'utf8').catch(() => '');
  const times = [...txt.matchAll(/pts_time:([\d.]+)/g)].map((m) => Number(m[1]));
  const yavg = [...txt.matchAll(/YAVG=([\d.]+)/g)].map((m) => Number(m[1]));
  const n = Math.min(times.length, yavg.length);
  const frames = [];
  for (let i = 0; i < n; i++) frames.push({ t: times[i], motion: yavg[i] });
  return frames;
}

// Pick the lowest-motion frames, spread apart so we don't get 12 near-identical stills.
function pickCandidateTimes(frames) {
  if (!frames.length) return [0];
  const byStill = [...frames].sort((a, b) => a.motion - b.motion);
  const chosen = [];
  const minGap = 0.6; // seconds
  for (const f of byStill) {
    if (chosen.length >= MAX_CANDIDATES) break;
    if (chosen.every((c) => Math.abs(c.t - f.t) >= minGap)) chosen.push(f);
  }
  return chosen.sort((a, b) => a.t - b.t);
}

async function extractFrame(job, t, index) {
  const path = join(job.dir, `cand_${String(index).padStart(2, '0')}.jpg`);
  // accurate seek (decode from start) — reels are short so this is fine and precise
  await run(FFMPEG, ['-y', '-i', job.videoPath, '-ss', String(t), '-frames:v', '1', '-q:v', '2', path], { timeoutMs: 60000 });
  return path;
}

// ---- 3. Gemini picks the cleanest frame ----
const PICK_INSTRUCTION = `You are choosing the single best frame from an Instagram reel to use as a still portrait.
Pick the image where ALL of these are most true:
- the person is standing/holding STILL (sharp, no motion blur, not mid-step or mid-gesture)
- body is upright and settled
- face is RELAXED and neutral
- mouth is CLOSED (no talking, no wide smile showing teeth, no open mouth)
- eyes are open and looking toward the camera
- well lit and in focus, face clearly visible
Respond with ONLY compact JSON: {"best_index": <1-based image number>, "reason": "<short>"}.`;

async function geminiPickBest(job) {
  // Fallback if no key or the call fails: use the lowest-motion candidate.
  const lowestMotion = () => job.candidates.reduce((a, b) => (a.motion <= b.motion ? a : b)).index;
  if (!config.gemini.apiKey) { logLine(job, 'no GEMINI_API_KEY — using lowest-motion frame'); return lowestMotion(); }
  try {
    const genAI = new GoogleGenerativeAI(config.gemini.apiKey);
    const model = genAI.getGenerativeModel({ model: VISION_MODEL });
    const parts = [{ text: PICK_INSTRUCTION }];
    for (let i = 0; i < job.candidates.length; i++) {
      const data = await readFile(job.candidates[i].path);
      parts.push({ text: `Image ${i + 1}:` });
      parts.push({ inlineData: { mimeType: 'image/jpeg', data: data.toString('base64') } });
    }
    const res = await model.generateContent({ contents: [{ role: 'user', parts }] });
    const txt = res.response.text();
    const m = txt.match(/\{[\s\S]*\}/);
    const parsed = m ? JSON.parse(m[0]) : {};
    const oneBased = Number(parsed.best_index);
    if (oneBased >= 1 && oneBased <= job.candidates.length) {
      logLine(job, `Gemini picked frame ${oneBased}${parsed.reason ? ` — ${parsed.reason}` : ''}`);
      return job.candidates[oneBased - 1].index;
    }
    logLine(job, 'Gemini gave no usable index — using lowest-motion frame');
    return lowestMotion();
  } catch (e) {
    logLine(job, `Gemini pick failed (${e.message}) — using lowest-motion frame`);
    return lowestMotion();
  }
}

// ---- orchestrate download -> frame ----
async function processJob(job, url) {
  try {
    await mkdir(job.dir, { recursive: true });
    await downloadReel(job, url);

    job.status = 'analyzing';
    logLine(job, 'analyzing motion…');
    const frames = await motionTimeline(job);
    const times = pickCandidateTimes(frames);
    logLine(job, `extracting ${times.length} candidate frames…`);
    job.candidates = [];
    for (let i = 0; i < times.length; i++) {
      const path = await extractFrame(job, times[i].t, i);
      job.candidates.push({ index: i, t: times[i].t, motion: times[i].motion, path, token: registerFile(path) });
    }
    if (!job.candidates.length) throw new Error('no frames extracted');

    logLine(job, 'picking cleanest frame…');
    job.selectedIndex = await geminiPickBest(job);
    job.status = 'frame_ready';
    logLine(job, 'frame ready');
  } catch (e) {
    job.status = 'error';
    job.error = e.message;
    logLine(job, `ERROR: ${e.message}`);
  }
}

// ---- WaveSpeed credits: the exact price of a job and what is left. null when WaveSpeed does not answer. ----
async function wavespeedAsk(path, body) {
  try {
    const r = await fetch(`https://api.wavespeed.ai/api/v3${path}`, { method: body ? 'POST' : 'GET', signal: AbortSignal.timeout(15000),
      headers: { Authorization: `Bearer ${wavespeedKey()}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return r.ok ? (await r.json())?.data ?? null : null;
  } catch { return null; }
}
let balanceCache = { at: 0, value: null };
export async function wavespeedBalance(maxAgeMs = 60_000) {
  if (wavespeedKey() && Date.now() - balanceCache.at > maxAgeMs) {
    const b = (await wavespeedAsk('/balance'))?.balance;
    balanceCache = { at: Date.now(), value: typeof b === 'number' ? b : null };
  }
  return balanceCache.value;
}
const shortOfCredits = (price, balance) => `Not enough WaveSpeed credits${price != null && balance != null ? `: this video costs $${price.toFixed(2)} and you have $${balance.toFixed(2)}` : ''}. WaveSpeed bills the seconds of the original clip and the seconds of the new video. Use a shorter clip, pick a lower quality, or top up. Nothing was charged.`;
/** Check the price of this exact job before sending it. Returns the price, or null when unknown. Throws when the balance is too low. */
export async function wavespeedCheck(modelPath, input) {
  const [p, balance] = await Promise.all([wavespeedAsk('/model/price', { model_id: modelPath, input }), wavespeedBalance(0)]);
  const price = typeof p?.discounted_price === 'number' ? p.discounted_price : null;
  if (price != null && balance != null && balance < price) throw new Error(shortOfCredits(price, balance));
  return price;
}

// ---- WaveSpeed: submit + poll, defensive across response shapes (also used by Recreate) ----
export async function wavespeedRun(modelPath, input, { pollMs = 2500, timeoutMs = 360000 } = {}) {
  const key = wavespeedKey();
  if (!key) throw new Error('WAVESPEED_API_KEY is not set');
  const submit = await fetch(`https://api.wavespeed.ai/api/v3/${modelPath}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  const sj = await submit.json().catch(() => ({}));
  if (!submit.ok && (sj?.code === 1407 || /insufficient|not enough (credit|balance)|top.?up/i.test(JSON.stringify(sj)))) throw new Error(shortOfCredits(null, null));
  if (!submit.ok) throw new Error(`WaveSpeed submit ${submit.status}: ${JSON.stringify(sj).slice(0, 400)}`);
  const id = sj?.data?.id || sj?.data?.request_id || sj?.id || sj?.request_id;
  if (!id) throw new Error(`WaveSpeed: no prediction id in ${JSON.stringify(sj).slice(0, 400)}`);

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(pollMs);
    const r = await fetch(`https://api.wavespeed.ai/api/v3/predictions/${id}/result`, {
      headers: { Authorization: `Bearer ${key}` },
    });
    const rj = await r.json().catch(() => ({}));
    const d = rj?.data || rj;
    const status = String(d?.status || '').toLowerCase();
    if (status === 'completed' || status === 'succeeded' || status === 'success') {
      const out = d.outputs || d.output || d.result;
      const url = Array.isArray(out) ? out[0]
        : (out?.image_url || out?.video_url || out?.url || (typeof out === 'string' ? out : null));
      if (!url) throw new Error(`WaveSpeed completed but no output url: ${JSON.stringify(d).slice(0, 400)}`);
      return url;
    }
    if (status === 'failed' || status === 'error') {
      throw new Error(`WaveSpeed failed: ${d?.error || d?.message || JSON.stringify(d).slice(0, 400)}`);
    }
  }
  throw new Error('WaveSpeed timed out');
}

// ================================ routes ================================
export function mountReels(app) {
  const r = express.Router();
  // Bigger JSON limit only for reels routes (reference image comes as a base64 data URL).
  r.use(express.json({ limit: '30mb' }));

  // Kick off download + frame selection; returns immediately, client polls /job/:id.
  r.post('/start', async (req, res) => {
    const url = String(req.body?.url || '').trim();
    if (!/^https?:\/\/\S+instagram\.com\/\S+/i.test(url) && !/^https?:\/\//i.test(url)) {
      return res.status(400).json({ error: 'provide an Instagram reel URL' });
    }
    const job = makeJob();
    processJob(job, url); // fire and forget
    res.json({ jobId: job.id });
  });

  // Job status + all the URLs the UI needs.
  r.get('/job/:id', (req, res) => {
    const job = jobs.get(req.params.id);
    if (!job) return res.status(404).json({ error: 'unknown job' });
    const base = publicBase(req);
    const fileUrl = (t) => (t ? `${base}/r/${t}` : null);
    res.json({
      id: job.id,
      status: job.status,
      error: job.error,
      log: job.log,
      reelUrl: fileUrl(job.videoToken),
      referenceUrl: fileUrl(job.referenceToken),
      selectedIndex: job.selectedIndex,
      selectedUrl: job.selectedIndex != null ? fileUrl(job.candidates[job.selectedIndex]?.token) : null,
      candidates: job.candidates.map((c) => ({ index: c.index, t: c.t, motion: c.motion, url: fileUrl(c.token) })),
      imageTask: job.imageTask,
      videoTask: job.videoTask,
    });
  });

  // Manually override which candidate frame to use.
  r.post('/pick-frame', (req, res) => {
    const job = jobs.get(req.body?.jobId);
    if (!job) return res.status(404).json({ error: 'unknown job' });
    const idx = Number(req.body?.index);
    if (!(idx >= 0 && idx < job.candidates.length)) return res.status(400).json({ error: 'bad index' });
    job.selectedIndex = idx;
    res.json({ ok: true, selectedIndex: idx });
  });

  // Upload the reference image (client sends a downscaled base64 data URL).
  r.post('/reference', async (req, res) => {
    const job = jobs.get(req.body?.jobId);
    if (!job) return res.status(404).json({ error: 'unknown job' });
    const dataUrl = String(req.body?.dataUrl || '');
    const m = dataUrl.match(/^data:(image\/\w+);base64,(.+)$/);
    if (!m) return res.status(400).json({ error: 'send a base64 image data URL' });
    const ext = m[1] === 'image/png' ? 'png' : m[1] === 'image/webp' ? 'webp' : 'jpg';
    const path = join(job.dir, `reference.${ext}`);
    await mkdir(job.dir, { recursive: true });
    await (await import('node:fs/promises')).writeFile(path, Buffer.from(m[2], 'base64'));
    job.referenceToken = registerFile(path);
    res.json({ ok: true, referenceUrl: `${publicBase(req)}/r/${job.referenceToken}` });
  });

  // Generate the still image (WaveSpeed nano-banana). Async; poll job.imageTask.
  r.post('/image', async (req, res) => {
    const job = jobs.get(req.body?.jobId);
    if (!job) return res.status(404).json({ error: 'unknown job' });
    if (job.selectedIndex == null) return res.status(400).json({ error: 'no frame selected yet' });
    const prompt = String(req.body?.prompt || '').trim();
    const aspect = String(req.body?.aspect_ratio || '9:16');
    const base = publicBase(req);
    const frameUrl = `${base}/r/${job.candidates[job.selectedIndex].token}`;
    const refUrl = job.referenceToken ? `${base}/r/${job.referenceToken}` : null;

    job.imageTask = { status: 'running', url: null, error: null };
    res.json({ started: true });
    try {
      // nano-banana-pro/edit: `images` = reference material, `prompt` drives the edit.
      // Order matters to the model; frame first (subject/pose), reference second (look).
      const input = {
        prompt: `Full identity replacement: match the face, hair and skin tone exactly from the model reference and fully override the original person's face, hair and skin tone, never a blend. ${prompt}`,
        images: [frameUrl, refUrl].filter(Boolean),
        aspect_ratio: aspect,
      };
      logLine(job, `image gen (${IMAGE_MODEL})…`);
      const url = await wavespeedRun(IMAGE_MODEL, input, { timeoutMs: 180000 });
      logLine(job, 'image ready, removing metadata…');
      const out = await cleanResult(job, req, url, 'result_image');
      job.imageTask = { status: 'done', url: out.url, clean: out.clean, drive: out.drive, error: null };
      logLine(job, 'image ready');
    } catch (e) {
      job.imageTask = { status: 'error', url: null, error: e.message };
      logLine(job, `image gen failed: ${e.message}`);
    }
  });

  // Generate the video (WaveSpeed Kling motion control). Async; poll job.videoTask.
  r.post('/video', async (req, res) => {
    const job = jobs.get(req.body?.jobId);
    if (!job) return res.status(404).json({ error: 'unknown job' });
    if (job.imageTask.status !== 'done' || !job.imageTask.url) {
      return res.status(400).json({ error: 'generate + confirm the image first' });
    }
    const prompt = String(req.body?.prompt || '').trim();
    const orientation = String(req.body?.orientation || 'image'); // 'image' or 'video'
    const base = publicBase(req);
    const reelUrl = `${base}/r/${job.videoToken}`;

    job.videoTask = { status: 'running', url: null, error: null };
    res.json({ started: true });
    try {
      const input = {
        image: job.imageTask.url,          // generated character image
        video: reelUrl,                    // the reel provides the driving motion
        character_orientation: orientation,
        prompt,
      };
      logLine(job, `video gen (${VIDEO_MODEL})…`);
      const url = await wavespeedRun(VIDEO_MODEL, input, { timeoutMs: 480000 });
      logLine(job, 'video ready, removing metadata…');
      const out = await cleanResult(job, req, url, 'result_video');
      job.videoTask = { status: 'done', url: out.url, clean: out.clean, drive: out.drive, error: null };
      logLine(job, 'video ready');
    } catch (e) {
      job.videoTask = { status: 'error', url: null, error: e.message };
      logLine(job, `video gen failed: ${e.message}`);
    }
  });

  app.use('/api/reels', r); // inherits the /api password gate defined in server.js

  // Public file serving for the external APIs (unguessable token; not under /api).
  app.get('/r/:token', (req, res) => {
    const f = files.get(req.params.token);
    if (!f || !existsSync(f.path)) return res.status(404).end();
    res.set('Content-Type', f.type);
    res.set('Cache-Control', 'public, max-age=3600');
    createReadStream(f.path).pipe(res);
  });

  console.log('🎬 Reels tool mounted at /reels.html');
}
