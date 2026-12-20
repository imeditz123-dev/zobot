// Daily drops: every day the finder (finder.js) adds 3 rising reels from the creators you watch, chosen
// with your playbook. At 12:00 PM Central you get a push with today's picks. You can also ask for a reel
// in your own words, or paste a link. Nothing paid runs until you tap "Make it"; then it runs by itself:
//   download -> trim to the model's limit (45 s) -> age check and twist plan (twist.js) -> you see the photos, the final prompt and the
//   texts, correct it in your own words or by hand, and approve ->
//   Happy Wan with your locked references (face, top, lower body, guy), today's outfit and the twist -> audience copies for Instagram and
//   TikTok (different hooks, captions, hashtags and text style) -> one zip "folder" per platform.
//
// Egress: picks + outfits are a tiny JSON file in Supabase Storage (written when it changes, read once
// per boot). Videos, copies and zips are Railway temp files like the rest of Recreate.

import express from 'express';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { db } from './db.js';
import { core } from './recreate.js';
import { saveToDrive } from './drive.js';
import { wavespeedRun, wavespeedCheck, wavespeedBalance } from './reels.js';
import { run, FFMPEG } from './bin.js';
import { notify } from './alerts.js';
import { accountGuide, brainInfo, tracker } from './insta.js';
import { planTwist, rewriteTexts, describeGarments, cleanTwist, cleanTexts, twistText, soundsUnderage, checkPhoto, TWIST_FIELDS } from './twist.js';
import { buildPlatformCopies, writeZip, DEFAULT_AUDIENCES } from './variants.js';
import { addCreators, removeCreator, listCreators, suggest, progress, keepScrolling, explore, directLink, refFor } from './finder.js';

const { jobs, files, makeJob, logLine, registerFile, fileUrl, localRefUrls, probe, getEncoderArgs, processDownload,
  finishGen, listLibrary, saveToLibrary, imageToJpegs, WAN_MODEL, MAX_IN, MAX_OUT, wanCost, renderEdit, readRef, WORK_ROOT } = core;

const TZ = process.env.DAILY_TZ || 'America/Chicago';
const PUSH_AT = process.env.DAILY_PUSH_AT || '12:00';
const MIN_TEXTS = 5;          // different on-screen texts per video, to split test (plus one copy without text)
const RESOLUTION = '720p';   // every daily render is 720p
// Extra photos she adds to a video: what they can be for, and how many (Wan gets our 4 plus these).
const PHOTO_ROLES = {
  face: 'her face and hair', top: 'top and chest, breast size', lower: 'body shape, waist hips ass',
  full: 'her full body', guy: 'the male model and bulge', topExtra: 'her top', bottoms: 'her bottoms', shoes: 'her shoes', other: 'something else',
}, MAX_EXTRAS = 8;
const ROLE_LABEL = {
  face: 'Her face + hair', top: 'Top + chest / breast size', lower: 'Body shape (waist, hips, ass)',
  full: 'Full body', guy: 'Male model + bulge', other: 'Other (custom)', topExtra: 'Top', bottoms: 'Bottoms', shoes: 'Shoes',
};
const MAX_PICKS = 10, MAX_MAKES = 3, DAILY_PICKS = 3;
const FIND_AT = addMinutes(PUSH_AT, -30);
const LOCAL_FILE = process.env.DAILY_STATE_FILE || '';      // tests only: keep state on disk
const BUCKET = 'ref-library', STATE_FILE = 'daily/state.json';
// Locked references: library photo names (from the file name, e.g. face__id__img-9039.jpg -> "img 9039")
const PINS = {
  face: process.env.DAILY_PIN_FACE || 'img 9039',
  upper: process.env.DAILY_PIN_UPPER || 'img 0686',
  lower: process.env.DAILY_PIN_LOWER || 'img 0627',
  guy: process.env.DAILY_PIN_GUY || 'img 0801',
};

// ---------------------------------------------------------------- state
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const nowHM = () => new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date());
// seen = links already suggested, so the daily finder never repeats itself. done = links already made.
let S = { date: today(), picks: [], outfits: [], notified: '', usedOutfits: [], usedTops: [], seen: [], done: [], twists: [], taste: [], foundOn: '', findNote: '' };
const drops = new Map();   // dropId -> drop (temp, like every other result)
let loading = null;      // shared, so nobody can save before the saved state has arrived

const loadState = () => (loading ||= readState());
async function readState() {
  try {
    if (LOCAL_FILE) { S = { ...S, ...JSON.parse(await readFile(LOCAL_FILE, 'utf8')) }; return; }
    const { data } = await db.storage.from(BUCKET).download(STATE_FILE);
    if (data) S = { ...S, ...JSON.parse(await data.text()) };
  } catch { /* first run */ }
}
let saveT = null;
async function persist() {
  try {
    if (LOCAL_FILE) return await writeFile(LOCAL_FILE, JSON.stringify(S));
    await db.storage.from(BUCKET).upload(STATE_FILE, Buffer.from(JSON.stringify(S)), { contentType: 'application/json', upsert: true, cacheControl: '0' });
  } catch (e) { console.warn(`[daily] could not save state: ${e.message}`); }
}
function saveState() {
  clearTimeout(saveT);
  saveT = setTimeout(persist, 1500);
}
export async function flushState() { clearTimeout(saveT); await persist(); }
function rollDay() {
  const d = today();
  if (S.date !== d) { S.date = d; S.picks = []; S.outfits = []; S.findNote = ''; saveState(); }
}

// ---------------------------------------------------------------- finding picks
// Returns the picks for these videos, whether they are new or were already on today's list.
function addPicks(list, source) {
  const out = list.map((p) => {
    const c = cleanPick({ ...p, source });
    if (!c) return null;
    const there = S.picks.find((x) => x.url === c.url);
    if (there) return there;
    const pick = { ...c, ref: p.ref || null, isNew: Boolean(p.isNew), concept: String(p.concept || '').slice(0, 120), twist: String(p.twist || '').slice(0, 400), hook: String(p.hook || '').slice(0, 90), caption: String(p.caption || '').slice(0, 200),
      seconds: p.seconds || null, what: String(p.what || '').slice(0, 300), draw: String(p.draw || '').slice(0, 200), original: String(p.original || '').slice(0, 300) };
    S.picks.push(pick);
    return pick;
  }).filter(Boolean);
  S.picks = S.picks.slice(-MAX_PICKS * 2);
  S.seen = [...new Set([...S.seen, ...out.map((p) => p.url)])].slice(-600);
  saveState();
  return out;
}
let finding = null, findTry = 0;
/** Throw the current picks away and search again from scratch (still skips videos already seen or made). */
export async function forceFindPicks() {
  await loadState(); rollDay();
  S.picks = []; S.findNote = '';
  saveState();
  await findPicks();
  await flushState();
  return S.picks;
}
function findPicks() {
  if (!finding) finding = (async () => {
    const r = await suggest({ message: `Find today's best concepts for her, each a different kind of idea with its own twist, best first.`,
      max: DAILY_PICKS, mix: true, taste: S.taste, skip: new Set([...S.seen, ...S.done, ...S.picks.map((p) => p.url)]) });
    addPicks(r.picks, 'finder');
    S.findNote = r.reply; saveState();
  })().finally(() => { finding = null; });
  return finding;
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
  if (hm >= FIND_AT && S.foundOn !== S.date && !finding && Date.now() - findTry > 10 * 60_000) {
    findTry = Date.now();
    findPicks().then(() => { S.foundOn = S.date; saveState(); })
      .catch((e) => { S.findNote = `The finder did not work: ${e.message}`; console.warn(`[daily] finder: ${e.message}`); });
  }
  if (hm < PUSH_AT || S.notified === S.date) return;
  if (S.picks.length) {
    S.notified = S.date; saveState();
    await notify(`🔥 ${S.picks.length} picks ready`, `Today's rising reels are in. Tap to pick up to ${MAX_MAKES} to make.`, { priority: 'high', tags: 'fire', click: publicLink() });
  } else if (hm >= addMinutes(PUSH_AT, 45)) {
    S.notified = S.date; saveState();
    await notify('No picks today', `${S.findNote || 'Nothing stood out.'} Add more creators to watch, or ask the AI on the Daily page.`.slice(0, 400), { priority: 'default', tags: 'warning', click: publicLink() });
  }
}
function addMinutes(hm, m) { const [h, mm] = hm.split(':').map(Number); const t = h * 60 + mm + m; return `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`; }

// ---------------------------------------------------------------- references
async function pinned() {
  const lib = await listLibrary();
  const byName = (n) => lib.find((i) => i.name === n);
  const out = Object.fromEntries(Object.entries(PINS).map(([k, n]) => [k, byName(n) || null]));
  // Rotate the top from the reference photos: prefer today's fresh outfits, least used first,
  // and never the one used for the last plan when there is another choice.
  const pick = (arr, used = S.usedOutfits) => arr.slice().sort((a, b) => used.indexOf(a.file) - used.indexOf(b.file))[0] || null;
  const isTop = (i) => i.tags.includes('upper') && (i.tags.includes('bust') || i.tags.includes('outfit'));
  const dailyUpper = lib.filter((i) => S.outfits.includes(i.file) && isTop(i));
  const anyUpper = lib.filter(isTop);
  const topPool = (dailyUpper.length ? dailyUpper : anyUpper).slice()
    .sort((a, b) => S.usedTops.indexOf(a.file) - S.usedTops.indexOf(b.file));
  const lastTop = S.usedTops.at(-1);
  const top = topPool.find((i) => i.file !== lastTop) || topPool[0] || out.upper;
  const dailyLower = lib.filter((i) => S.outfits.includes(i.file) && i.tags.includes('lower'));
  return { ...out, outfitUpper: top, outfitLower: pick(dailyLower) };
}
// Chosen once per video, before you approve it, so the photos you see are the photos that get used.
async function lockRefs(d) {
  const P = await pinned();
  if (!P.face) throw new Error(`face photo "${PINS.face}" is not in your library`);
  const upper = P.outfitUpper || P.upper;
  if (!upper) throw new Error(`top photo "${PINS.upper}" is not in your library`);
  d.refs = { face: P.face, upper, lower: P.outfitLower || P.lower, guy: P.guy,
    upperIsDaily: S.outfits.includes(upper.file), lowerIsDaily: Boolean(P.outfitLower),
    roles: { face: 'face', upper: 'top', lower: 'lower', guy: 'guy' }, hidden: [] };
  d.outfit = upper.name;
  S.usedTops = [...S.usedTops.filter((f) => f !== upper.file), upper.file].slice(-300);
  if (P.outfitUpper) S.usedOutfits = [...S.usedOutfits.filter((f) => f !== upper.file), upper.file].slice(-300);
  saveState();
}
const isWoman = (t) => /\b(wom[ae]n|girls?|girlfriend|lady|ladies|female)\b/i.test(t || '');
const MALE_DEFAULT = 'her saved male model';
/** The photos that go to Wan, in order (Image 1, 2, ...), and the exact prompt, for the plan as it is now. */
function renderInput(d) {
  const R = d.refs, hidden = new Set(R.hidden || []), roles = R.roles || {};
  const guyRef = d.hasGuy && !isWoman(d.twist.guy) && R.guy && !hidden.has('guy') ? R.guy : null;
  const use = (role, note) => [ROLE_LABEL[role] || PHOTO_ROLES[role] || role, note].filter(Boolean).join(': ');
  const base = [
    ['face', roles.face || 'face', R.face],
    ['upper', roles.upper || 'top', R.upper],
    ['lower', roles.lower || 'lower', R.lower],
    ['guy', roles.guy || 'guy', guyRef],
  ].filter(([k, , img]) => img && !hidden.has(k)).map(([k, role, img]) => ({ ...img, photo: k, role, use: use(role, img === R.upper && R.upperIsDaily ? "today's outfit" : '') }));
  const extras = (d.extras || []).map((e, i) => ({ ...e, n: base.length + i + 1, photo: e.id, role: e.role, use: use(e.role, e.note) }));
  const refs = [...base, ...extras];
  const at = (role) => refs.findIndex((r) => r.role === role) + 1;
  const idx = { face: at('face'), top: at('top'), lower: at('lower'), guy: at('guy') };
  return { refs, idx, prompt: dailyPrompt({ extras, idx, upperIsDaily: R.upperIsDaily, lowerIsDaily: R.lowerIsDaily, twist: d.twist, garments: d.garments,
    useRefs: d.useRefs !== false, hasLower: Boolean(idx.lower), hasGuy: Boolean(d.hasGuy), hasGuyRef: Boolean(idx.guy), removeText: d.removeText }) };
}

// ---------------------------------------------------------------- the Wan prompt
// Same sentence as CLEAN_LINE in public/recreate.html.
const REMOVE_TEXT = 'Erase all on-screen text, captions, stickers, emojis and watermarks from Video 1 and fill in the real scene behind them, so the video shows only clean camera footage from start to finish. Add no new text, captions or emojis.';
export function dailyPrompt({ idx = {}, upperIsDaily, lowerIsDaily, twist = {}, garments = null, useRefs = true, hasLower, hasGuy, hasGuyRef, removeText, extras = [] }) {
  const s = [], photo = (role) => extras.find((e) => e.role === role)?.n;
  const bare = (t) => String(t || '').replace(/^(a|an|the)\s+/i, '').trim();
  const refTop = bare(garments?.top) || (garments ? '' : bare(twist.top));
  const refBottoms = bare(garments?.bottoms) || (garments ? '' : bare(twist.lower));
  const im = (n, fallback) => n ? `Image ${n}` : fallback;
  s.push(`Completely replace ${twist.her || 'the woman'} in Video 1 with the woman in ${im(idx.face, 'the reference face photo')}. She has the exact face, hair and skin tone from ${im(idx.face, 'that photo')}, fully overriding the original woman's face, hair and skin tone even where they look different. No blend.`);
  if (photo('top')) s.push(`She wears the exact top from Image ${photo('top')}. Use ${im(idx.top, 'the top reference')} only for her chest size and skin tone.`);
  else if (useRefs) s.push(`She wears ${refTop ? `the exact ${refTop} from` : 'the exact top from'} ${im(idx.top, 'the top reference photo')}, with the same fit and cleavage. Give her the exact breast size of the woman in ${im(idx.top, 'the top reference photo')}.`);
  else s.push(`She wears the exact top from Video 1.${idx.top ? ` Give her the exact breast size of the woman in Image ${idx.top}.` : ''}`);
  if (photo('bottoms')) s.push(`She wears the exact bottoms from Image ${photo('bottoms')}.`);
  else if (useRefs) s.push(`She wears ${refBottoms ? `the exact ${refBottoms} from` : 'the exact bottoms from'} ${im(idx.lower, 'the lower reference photo')}.`);
  else s.push('She wears the exact bottoms and shoes from Video 1.');
  if (photo('shoes')) s.push(`She wears the exact shoes from Image ${photo('shoes')}.`);
  if (useRefs) s.push('Use only the clothing and body from the reference images, not from Video 1.');
  else s.push('Keep the clothing from Video 1 and ignore the clothing in the reference images.');
  if (hasLower) s.push(`Give her the exact waist, hips, thigh and butt size of the woman in ${im(idx.lower, 'the lower reference photo')}. Use that photo only for her lower body shape.`);
  if (twist.guy || hasGuy) s.push(hasGuyRef
    ? `Replace ${twist.other || 'the man'} in Video 1 with the man from Image ${idx.guy}. He has the exact face and long dreadlocks from that Image and the noticeable bulge in his sweatpants. Use that Image only for him. His build and clothes are as described here: ${twist.guy || MALE_DEFAULT}.`
    : `Replace ${twist.other || 'the man'} in Video 1 with ${twist.guy || MALE_DEFAULT}.`);
  if (photo('other')) s.push(`The new outfit for ${twist.other || 'the other person'} is the exact outfit from Image ${photo('other')}, instead of any other clothes described.`);
  if (twist.swap) s.push(`${twist.swap}.`);
  if (twist.edit) s.push(String(twist.edit).replace(/[.\s]+$/, '') + '.');
  for (const e of extras) if (e.line) s.push(e.line.replaceAll('IMAGE_N', `Image ${e.n}`).replace(/([^.!])$/, '$1.'));
  if (extras.length) s.push(`From ${extras.map((e) => `Image ${e.n}`).join(' and ')} use only what is described here, never the person in the photo.`);
  s.push(`Everyone does exactly the same movements, gestures, timing and facial expressions as in Video 1, with the same ${twist.swap ? 'camera angle, camera movement and lighting. Everything else in the scene stays as in Video 1' : 'background, camera angle, camera movement and lighting'}.`);
  if (removeText) s.push(REMOVE_TEXT);
  s.push('Realistic, natural skin texture, looks like a real phone video.');
  return s.join(' ');
}

// ---------------------------------------------------------------- one drop
function dropState(d) {
  const inp = d.refs && d.twist ? renderInput(d) : null;
  return { id: d.id, pickId: d.pickId, url: d.url, status: d.status, step: d.step, error: d.error, startedAt: d.startedAt,
    summary: d.summary, hasGuy: d.hasGuy, twist: d.twist, edit: d.twist?.edit || '', twistWhy: d.twistWhy, brain: d.brain, texts: d.texts || [], reply: d.reply || '', asks: d.asks || [],
    refs: (d.usedRefs || inp?.refs || []).map((r) => ({ id: r.n ? r.id : '', photo: r.photo || (r.n ? r.id : ''), role: r.role || '', name: r.name, use: r.use, thumb: r.thumb })), prompt: d.prompt || inp?.prompt || '',
    estimate: d.clip ? wanCost(d.resolution, d.clip.dur, d.duration, 'happy') : null, resolution: d.resolution, removeText: Boolean(d.removeText),
    useRefs: d.useRefs !== false, garments: d.garments || null, notice: d.notice || '', cut: d.cut || null,
    src: d.job?.src ? { url: `/rf/${d.job.src.token}`, w: d.job.src.w, h: d.job.src.h, dur: d.job.src.dur } : null, clip: d.clip ? { url: `/rf/${d.clip.token}`, dur: d.clip.dur } : null, outfit: d.outfit, cost: d.cost, video: d.video, drive: d.drive, igZip: d.igZip, ttZip: d.ttZip, igDrive: d.igDrive, ttDrive: d.ttDrive,
    items: (d.job?.variants?.items || []).map(({ look, ...it }) => it) };
}

const stepper = (d) => (t) => { d.step = t; logLine(d.job, `daily: ${t}`); };
function failDrop(d, e) {
  d.status = 'error'; d.error = e.message.slice(0, 300);
  d.job.variants.busy = false;
  logLine(d.job, `daily failed: ${d.error}`);
}

function setPlan(d, p) {
  d.summary = p.summary; d.hasGuy = p.hasGuy; d.twistWhy = p.why; d.moment = p.moment; d.reply = p.reply;
  d.twist = p.twist; if (d.hasGuy && !d.twist.guy) d.twist.guy = MALE_DEFAULT;
  if (p.edit && !d.twist.edit) d.twist.edit = p.edit;
  d.texts = p.texts; d.aiTexts = p.texts;
}
/** What she changed by hand: { twist: { some fields }, texts }. Fields that are not sent stay. */
function applyEdits(d, b) {
  if (b?.twist) {
    const t = cleanTwist({ ...d.twist, ...Object.fromEntries(TWIST_FIELDS.filter((k) => b.twist[k] != null).map((k) => [k, b.twist[k]])) });
    if (soundsUnderage(t)) throw new Error('Everyone in the video has to be an adult. Change that description first.');
    d.twist = t;
  }
  d.resolution = RESOLUTION;
  if (b?.useRefs != null) d.useRefs = Boolean(b.useRefs);
  if (b?.texts != null) d.texts = cleanTexts(b.texts);
}

// Part 1, free: get the video, check it and plan the twist.
async function prepareDrop(d, req) {
  const job = d.job, step = stepper(d);
  try {
    if (!d.uploaded) {
      step('downloading');
      await processDownload(job, d.url, d.ref ? { direct: () => directLink(d.ref) } : {});
      if (job.status !== 'ready') throw new Error(/instagram\.com/i.test(d.url)
        ? 'Instagram does not give this video to the app without a login. Save it on your phone or record your screen, then upload it here.' : job.error || 'download failed');
    }
    if (d.trimFirst || (d.canTrim && job.src.dur > MAX_IN + 0.2)) { d.status = 'trim'; step('pick the part you want'); job.variants.busy = false; return; }
  } catch (e) { return failDrop(d, e); }
  await planDrop(d, req);
}

// Still free: cut the clip, check it and plan the twist. d.cut = { start, end, crop } when she picked the part herself.
async function planDrop(d, req) {
  const job = d.job, step = stepper(d);
  try {
    step(d.cut ? 'cutting your clip' : `trimming to ${MAX_IN} s`);
    let clip = job.src;
    if (d.cut) clip = await renderEdit(job, d.cut);
    else if (clip.dur > MAX_IN + 0.2) {
      const out = join(job.dir, 'clip.mp4');
      await run(FFMPEG, ['-y', '-i', clip.path, '-t', String(MAX_IN), ...(await getEncoderArgs()), '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', out], { timeoutMs: 300000 });
      clip = { path: out, token: registerFile(out, job.id), ...(await probe(out)) };
    }

    step('watching the video and picking what to change');
    const guide = await accountGuide();
    d.brain = guide ? brainInfo().reels : 0;
    const chk = await planTwist(clip, job.dir, { source: clip === job.src ? null : job.src,   // the age check also sees what was cut off
      idea: [d.idea, d.hook && `Text idea: ${d.hook}`, ...(d.asks || [])].filter(Boolean).join('. '), audiences: d.audiences, count: Math.max(MIN_TEXTS, d.audiences.length), small: d.small, recent: S.twists.slice(-8), guide, trends: tracker.state().trends });
    setPlan(d, chk);
    if (chk.unsafe) throw new Error(`skipped: ${chk.unsafeReason || 'may show minors or a school setting'}`);
    if (chk.tattoos) throw new Error('skipped: tattoos are a main focus and her model has none');
    step('choosing your reference photos');
    if (!d.refs) await lockRefs(d);
    if (d.useRefs !== false && !d.garments) {
      try {
        const R = d.refs, hidden = new Set(R.hidden || []), roles = R.roles || {};
        const all = [['face', R.face, roles.face || 'face'], ['upper', R.upper, roles.upper || 'top'], ['lower', R.lower, roles.lower || 'lower'], ['guy', R.guy, roles.guy || 'guy']];
        const byRole = (role) => all.find(([key, img, r]) => img && !hidden.has(key) && r === role)?.[1];
        const imgs = [];
        const top = byRole('top'), lower = byRole('lower');
        if (top?.url) imgs.push(await readRef(top.url));
        if (lower?.url) imgs.push(await readRef(lower.url));
        if (imgs.length) d.garments = await describeGarments(imgs);
      } catch (e) { console.warn(`[daily] garment describe failed: ${e.message}`); }
    }
    if (!d.hasGuy) d.extras = d.extras.filter((e) => e.role !== 'other');   // the new part of the clip has only her in it
    d.clip = clip;
    d.duration = Math.max(2, Math.min(MAX_OUT, Math.round(clip.dur)));
    if (d.review) {
      d.status = 'review'; step('waiting for your OK');
      job.variants.busy = false;             // waits as long as the video is kept (6 h)
      notify('👀 Ready to check', `${d.summary} Check the photos, the changes and the texts, then tap Render.`, { priority: 'default', tags: 'performing_arts', click: publicLink() });
      return;
    }
  } catch (e) { return failDrop(d, e); }
  await renderDrop(d, req);
}

// Part 2, paid: render it with the twist, then make the copies and folders.
async function renderDrop(d, req) {
  const job = d.job, step = stepper(d), clip = d.clip;
  let rendered = false;
  d.notice = '';
  try {
    const { refs, prompt } = renderInput(d);
    d.usedRefs = refs;
    const duration = d.duration;
    d.prompt = prompt;
    const said = twistText(d.twist);
    const input = {
      prompt, reference_videos: [fileUrl(req, clip.token)], reference_images: await localRefUrls(req, refs.map((r) => (r.token ? fileUrl(req, r.token) : r.url))),
      resolution: d.resolution, aspect_ratio: '9:16', duration, generate_audio: true, enable_prompt_expansion: false,
    };
    step('checking the price and your WaveSpeed credits');
    d.cost = (await wavespeedCheck(WAN_MODEL, input)) ?? wanCost(d.resolution, clip.dur, duration, 'happy');

    step(`rendering on Happy Wan (${duration}s, $${d.cost.toFixed(2)})`);
    const rawUrl = await wavespeedRun(WAN_MODEL, input, { pollMs: 4000, timeoutMs: 20 * 60 * 1000 });
    rendered = true;
    if (said) { S.twists = [...S.twists, said].slice(-40); saveState(); }
    const gen = { id: randomBytes(6).toString('hex'), status: 'running', url: null, startedAt: Date.now(),
      params: { resolution: d.resolution, aspect_ratio: '9:16', duration, cost: d.cost, outfit: d.outfit, daily: true } };
    job.gens.unshift(gen);
    await finishGen(job, gen, req, rawUrl);
    d.video = gen.url; d.drive = gen.drive || null;
    const tok = (gen.url.match(/\/rf\/([a-f0-9]+\.\w+)/) || [])[1];
    const base = tok && files.get(tok)?.path;
    if (!base) throw new Error('the video finished but could not be saved on the server');

    step('making the copies: one without text, one for each text');
    const set = await buildPlatformCopies(job, req, base, d.audiences,
      [d.summary && `Original video: ${d.summary}`, said && `Changed in this version: ${said}`,
        d.moment && `What happens: ${d.moment}`].filter(Boolean).join('. '), said, d.texts);

    step('packing folders');
    const pack = async (platform, label) => {
      const ok = set[platform].filter((i) => i.status === 'done');
      const entries = [];
      ok.forEach((it, k) => {
        const p = files.get((it.url.match(/\/rf\/([a-f0-9]+\.\w+)/) || [])[1])?.path;
        const slug = (it.audience || 'copy').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
        if (p) entries.push({ name: `${label}/${String(k + 1).padStart(2, '0')}-${slug}.mp4`, path: p });
      });
      const txt = ok.map((it, k) => `${String(k + 1).padStart(2, '0')} · ${it.audience}\nText on screen: ${it.hook || 'none'}\n\n${it.caption}\n\n${(it.hashtags || []).map((h) => '#' + h).join(' ')}\n`).join('\n----------\n\n');
      entries.push({ name: `${label}/captions.txt`, data: Buffer.from(txt, 'utf8') });
      const zp = join(job.dir, `${label}-${S.date}-${d.id.slice(0, 4)}.zip`);
      await writeZip(zp, entries);
      const link = fileUrl(req, registerFile(zp, job.id));
      const drive = await saveToDrive(zp, { name: `${label}-${S.date}`, kind: 'Reels', platform: label });
      return { link, drive };
    };
    const ig = await pack('ig', 'Instagram'); d.igZip = ig.link; d.igDrive = ig.drive;
    const tt = await pack('tt', 'TikTok'); d.ttZip = tt.link; d.ttDrive = tt.drive;
    d.status = 'done'; step('done');
    notify('✅ Drop ready', `${d.summary || 'Your video'}: Instagram + TikTok folders are ready.`, { priority: 'default', tags: 'white_check_mark', click: publicLink() });
  } catch (e) {
    if (rendered || /timed out/.test(e.message)) failDrop(d, e);
    else {                                               // no video was made: keep the plan, so she can change something and try again
      d.status = 'review'; d.notice = e.message.slice(0, 400); d.usedRefs = null; d.prompt = ''; d.cost = null;
      step('waiting for your OK');
      notify('⚠️ The render did not start', d.notice, { priority: 'default', tags: 'warning', click: publicLink() });
    }
  } finally {
    if (job.variants) job.variants.busy = false;
  }
}

// ---------------------------------------------------------------- routes
function cleanPick(p) {
  const url = String(p.url || '').trim().match(/https?:\/\/\S+/)?.[0];
  if (!url) return null;
  const num = (v) => (v != null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
  return {
    id: randomBytes(4).toString('hex'), url, thumb: /^https:\/\//.test(p.thumb || '') ? String(p.thumb) : '',
    creator: String(p.creator || '').slice(0, 60), platform: /tiktok/i.test(url) ? 'tiktok' : /instagram/i.test(url) ? 'instagram' : 'other',
    views: num(p.views), likes: num(p.likes), comments: num(p.comments), shares: num(p.shares), followers: num(p.followers),
    creatorAvg: num(p.creatorAvg), ageHours: num(p.ageHours), why: String(p.why || '').slice(0, 300),
    hasGuy: p.hasGuy == null ? null : Boolean(p.hasGuy), source: String(p.source || 'manual').slice(0, 20), addedAt: Date.now(),
  };
}
let balance = null;                                        // WaveSpeed credits, for the page
function publicPicks() { return { date: S.date, balance, metaBlocked: tracker.blocked(), pushAt: PUSH_AT, findAt: FIND_AT, tz: TZ, finding: Boolean(finding), step: progress(), taste: S.taste, findNote: S.findNote, brain: brainInfo(), picks: S.picks.map(({ ref, ...p }) => p), outfits: S.outfits.length, maxMakes: MAX_MAKES,
  drops: [...drops.values()].sort((a, b) => b.startedAt - a.startedAt).map(dropState), pins: PINS, audiences: DEFAULT_AUDIENCES }; }

export function mountDaily(app) {
  // Free background scrolling: soon after a start, then every 45 minutes. Not in tests.
  if (!LOCAL_FILE) {
    const look = () => loadState().then(() => keepScrolling(S.taste)).catch((e) => console.warn(`[daily] scrolling: ${e.message}`));
    for (const min of [1, 4, 8]) setTimeout(look, min * 60_000).unref();
    setInterval(look, 45 * 60_000).unref();
  }
  const r = express.Router();
  r.use(async (_req, _res, next) => { await loadState(); rollDay(); next(); });

  r.get('/today', async (_req, res) => { await tracker.ready().catch(() => {}); balance = await wavespeedBalance(); res.json(publicPicks()); });

  // From the morning scout or by hand: { picks: [{ url, thumb, creator, views, likes, comments, shares,
  // followers, creatorAvg, ageHours, why, hasGuy, source }], replace }
  r.post('/picks', (req, res) => {
    const list = (Array.isArray(req.body?.picks) ? req.body.picks : [req.body]).map(cleanPick).filter(Boolean);
    for (const p of list) if (p.source === 'manual') p.pasted = true;
    if (!list.length) return res.status(400).json({ error: 'send at least one video link' });
    if (req.body?.replace) S.picks = [];
    for (const p of list) if (!S.picks.some((x) => x.url === p.url)) S.picks.push(p);
    S.picks = S.picks.slice(-MAX_PICKS * 2);
    saveState();
    res.json(publicPicks());
  });
  const safe = (fn) => async (req, res) => { try { await fn(req, res); } catch (e) { res.status(500).json({ error: e.message.slice(0, 300) }); } };

  // Find today's picks right now instead of waiting for the daily run.
  // It takes a minute or two, so it runs in the background and the page keeps asking how far it is.
  r.post('/find', (req, res) => {
    S.findNote = '';
    if (req.body?.fresh) S.picks = [];
    saveState();
    findPicks().catch((e) => { S.findNote = `The search did not work: ${e.message}`; console.warn(`[daily] finder: ${e.message}`); });
    res.json(publicPicks());
  });
  // "More like this" / "Less like this": { id (the pick), like, note }. The finder reads all of these on every search. Less also takes the pick away.
  r.post('/taste', (req, res) => {
    const p = S.picks.find((x) => x.id === req.body?.id), like = Boolean(req.body?.like);
    const old = S.taste.find((t) => t.id === req.body?.id);
    if (!p && !old) return res.status(410).json({ error: 'that pick is gone' });
    const note = String(req.body?.note ?? old?.note ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
    const t = { ...(old || { id: p.id, concept: p.concept || p.creator, what: p.what || '', draw: p.draw || '', creator: p.creator, caption: p.original || '', url: p.url }), like, note, at: Date.now() };
    S.taste = [...S.taste.filter((x) => x.id !== t.id), t].slice(-60);
    if (!like) S.picks = S.picks.filter((x) => x.id !== t.id);
    saveState(); res.json(publicPicks());
  });
  r.post('/taste/remove', (req, res) => { S.taste = S.taste.filter((t) => t.id !== req.body?.id); saveState(); res.json(publicPicks()); });

  // Ask in your own words: { text, history: [{ me, ai }] }. Videos it suggests are added to today's picks.
  r.post('/ask', safe(async (req, res) => {
    const text = String(req.body?.text || '').trim().slice(0, 600);
    if (!text) return res.status(400).json({ error: 'type what you are looking for' });
    const link = text.match(/https?:\/\/\S+/)?.[0];
    if (link) {
      const note = text.replace(link, ' ').replace(/\s+/g, ' ').trim().slice(0, 400);       // "make the guy heavyset"
      const [p] = addPicks([{ url: link, ref: await refFor(link) }], 'ask');
      if (p) { p.pasted = true; if (note.length > 3) p.twist = note; saveState(); }
      return res.json({ reply: `Got it, I added that video${note.length > 3 ? ' with your instructions' : ''}. Tap Make it and I will watch it and suggest what to change. You read it and can edit it before anything is paid for.`, added: p ? [p.id] : [], today: publicPicks() });
    }
    const history = (Array.isArray(req.body?.history) ? req.body.history : []).slice(-5).map((h) => ({ me: String(h?.me || '').slice(0, 300), ai: String(h?.ai || '').slice(0, 400) }));
    // Looking for videos takes longer than a phone keeps waiting, so the page gets a ticket and asks again.
    const id = randomBytes(5).toString('hex'), job = { done: null };
    asks.set(id, job); setTimeout(() => asks.delete(id), 15 * 60_000).unref();
    suggest({ message: text, max: 4, skip: new Set([...S.done, ...S.taste.filter((t) => !t.like).map((t) => t.url)]), history, taste: S.taste })
      .then((ans) => { const added = addPicks(ans.picks, 'ask'); job.done = { reply: ans.reply, added: added.map((p) => p.id) }; })
      .catch((e) => { job.done = { error: e.message.slice(0, 300) }; });
    res.json({ wait: id });
  }));
  const asks = new Map();
  r.get('/ask/:id', (req, res) => {
    const job = asks.get(req.params.id);
    if (!job) return res.status(410).json({ error: 'the app restarted while it was looking, ask again' });
    if (!job.done) return res.json({ wait: req.params.id, step: progress() });
    if (job.done.error) return res.status(500).json(job.done);
    res.json({ ...job.done, today: publicPicks() });
  });

  // Search the web for new creators and trends right now.
  r.post('/explore', safe(async (_req, res) => { const added = await explore(); res.json({ added, creators: await listCreators() }); }));
  // Creators the finder watches: yours, and the ones it discovered (ai: true).
  r.get('/creators', safe(async (_req, res) => res.json({ creators: await listCreators() })));
  r.post('/creators', safe(async (req, res) => res.json({ creators: await addCreators(req.body?.text, req.body?.platform) })));
  r.post('/creators/remove', safe(async (req, res) => res.json({ creators: await removeCreator({ platform: String(req.body?.platform), username: String(req.body?.username) }) })));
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

  // Green light: { pickId | url | jobId (a video she uploaded), audiences: [...], resolution, removeText, review, idea }
  r.post('/make', async (req, res) => {
    const b = req.body || {};
    const pick = S.picks.find((p) => p.id === b.pickId);
    const up = b.jobId ? jobs.get(b.jobId) : null;
    if (b.jobId && (up?.status !== 'ready' || !existsSync(up.src?.path || ''))) return res.status(410).json({ error: 'that upload expired, upload the video again' });
    const url = pick?.url || (up ? 'your upload' : String(b.url || '').trim().match(/https?:\/\/\S+/)?.[0]);
    if (!url) return res.status(400).json({ error: 'pick a video first' });
    const running = [...drops.values()].filter((d) => d.status === 'running').length;
    if (running >= MAX_MAKES) return res.status(409).json({ error: `${MAX_MAKES} are already being made, wait for one to finish` });
    if (!process.env.WAVESPEED_API_KEY) return res.status(400).json({ error: 'WAVESPEED_API_KEY is not set' });
    const job = up || makeJob();
    job.kind = 'daily';
    job.variants = { busy: true, items: [] };   // keeps the cleanup loop away while it runs
    const audiences = (Array.isArray(b.audiences) ? b.audiences : []).map((a) => String(a).trim().slice(0, 40)).filter(Boolean).slice(0, 6);
    const d = { id: randomBytes(5).toString('hex'), pickId: pick?.id || null, ref: pick?.ref || null, hook: pick?.hook || '', caption: pick?.caption || '', removeText: b.removeText !== false, review: b.review !== false,
      canTrim: b.review !== false, trimFirst: b.review !== false && (up || !pick || Boolean(pick.pasted)), uploaded: Boolean(up), small: !b.idea && !(pick?.pasted && pick.twist), extras: [],
      idea: String(b.idea || pick?.twist || '').slice(0, 400), url, job, status: 'running', step: 'starting', error: null,
      startedAt: Date.now(), resolution: RESOLUTION, useRefs: b.useRefs !== false, garments: null,
      audiences: audiences.length ? audiences : DEFAULT_AUDIENCES.slice(0, 4) };
    drops.set(d.id, d);
    if (up && drops.get(b.dropId)?.status === 'error') drops.delete(b.dropId);   // the download that failed
    if (pick) pick.madeAt = Date.now();
    if (!up || pick) S.done = [...new Set([...S.done, url])].slice(-600);
    saveState();
    res.json(dropState(d));
    prepareDrop(d, req);
  });
  const inReview = (req, res) => {
    const d = drops.get(req.body?.id);
    if (!d || !existsSync(d.clip?.path || '')) { res.status(410).json({ error: 'this one expired, tap Make it again' }); return null; }
    if (d.status !== 'review') { res.status(409).json({ error: 'already started' }); return null; }
    if (d.fixing) { res.status(409).json({ error: 'the AI is still changing the plan, wait a few seconds' }); return null; }
    return d;
  };
  // Pick the part to use, before or after the plan was made: { id, start, end, crop: null | { x, y, w, h } in 0..1 }. The plan is made (again) for that part. Free.
  r.post('/trim', (req, res) => {
    const d = drops.get(req.body?.id);
    if (!d || !existsSync(d.job.src?.path || '')) return res.status(410).json({ error: 'this one expired, tap Make it again' });
    if (!['trim', 'review'].includes(d.status) || d.fixing) return res.status(409).json({ error: 'wait until the AI is done with this one' });
    if ([...drops.values()].filter((x) => x.status === 'running').length >= MAX_MAKES) return res.status(409).json({ error: `${MAX_MAKES} are already being made, wait for one to finish` });
    const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0), c = req.body.crop;
    d.cut = { start: n(req.body.start), end: n(req.body.end), crop: c ? { x: n(c.x), y: n(c.y), w: n(c.w) || 1, h: n(c.h) || 1 } : null };
    if (d.cut.end - d.cut.start < 1) return res.status(400).json({ error: 'the clip has to be at least 1 second' });
    d.status = 'running'; d.step = 'cutting your clip'; d.notice = ''; d.job.variants.busy = true;
    res.json(dropState(d));
    planDrop(d, req);
  });
  // Add a photo to the render: { id, role, note, file (from the library) | data (image data URL) }. Looked at by the AI first.
  r.post('/photo', safe(async (req, res) => {
    const d = inReview(req, res); if (!d) return;
    const b = req.body, note = String(b.note || '').replace(/\s+/g, ' ').trim().slice(0, 200);
    if (!PHOTO_ROLES[b.role]) return res.status(400).json({ error: 'pick what the photo is for' });
    if (['more', 'other'].includes(b.role) && note.length < 4) return res.status(400).json({ error: 'write what the photo is for' });
    if (b.role === 'guy' && !d.hasGuy) return res.status(400).json({ error: 'there is no other person in this video' });
    if (d.extras.length >= MAX_EXTRAS) return res.status(400).json({ error: `${MAX_EXTRAS} extra photos at most` });
    const baseKey = { face: 'face', top: 'upper', lower: 'lower', guy: 'guy' }[b.role];
    if (baseKey) { d.refs.hidden = (d.refs.hidden || []).filter((k) => k !== baseKey); d.refs.roles = { ...(d.refs.roles || {}), [baseKey]: b.role }; }
    d.garments = null; d.prompt = '';
    d.fixing = true;
    try {
      let e;
      const m = String(b.data || '').match(/^data:image\/[\w+.-]+;base64,(.+)$/);
      if (m) {                                           // her own upload: stays a temp file of this video
        const p = join(d.job.dir, `photo_${randomBytes(4).toString('hex')}`);
        await writeFile(p, Buffer.from(m[1], 'base64'));
        await imageToJpegs(p);
        e = { name: 'your upload', token: registerFile(`${p}.full.jpg`, d.job.id), thumb: `/rf/${registerFile(`${p}.thumb.jpg`, d.job.id)}` };
      } else {
        const i = (await listLibrary()).find((x) => x.file === b.file);
        if (!i) return res.status(400).json({ error: 'pick or upload a photo first' });
        e = { name: i.name, url: i.url, thumb: i.thumb };
      }
      const img = e.token ? { buf: await readFile(files.get(e.token).path), type: 'image/jpeg' } : await readRef(e.url);
      let seen;
      try { seen = await checkPhoto(img, { role: PHOTO_ROLES[b.role], note, twist: d.twist }); } catch (err) { return res.status(400).json({ error: err.message.slice(0, 300) }); }
      d.extras.push({ ...e, id: randomBytes(4).toString('hex'), role: b.role, note: note || seen.what, line: seen.line });
      res.json(dropState(d));
    } finally { d.fixing = false; }
  }));
  r.post('/photo/remove', (req, res) => {
    const d = inReview(req, res); if (!d) return;
    const p = String(req.body?.photo || '');
    if (['face', 'upper', 'lower', 'guy'].includes(p)) d.refs.hidden = [...new Set([...(d.refs.hidden || []), p])];
    else d.extras = d.extras.filter((e) => e.id !== p);
    d.garments = null; d.prompt = '';
    res.json(dropState(d));
  });
  // Re-label a photo (base or added): { id, photo, role, note }
  r.post('/photo/update', (req, res) => {
    const d = inReview(req, res); if (!d) return;
    const p = String(req.body?.photo || ''), role = String(req.body?.role || '');
    if (!PHOTO_ROLES[role] || !['face', 'top', 'lower', 'full', 'guy', 'other'].includes(role)) return res.status(400).json({ error: 'pick a valid role' });
    if (role === 'guy' && !d.hasGuy) return res.status(400).json({ error: 'there is no other person in this video' });
    const note = String(req.body?.note || '').replace(/\s+/g, ' ').trim().slice(0, 200);
    if (role === 'other' && note.length < 4) return res.status(400).json({ error: 'write what the photo is for' });
    if (['face', 'upper', 'lower', 'guy'].includes(p)) {
      if ((d.refs.hidden || []).includes(p)) d.refs.hidden = d.refs.hidden.filter((k) => k !== p);
      d.refs.roles = { ...(d.refs.roles || {}), [p]: role };
    } else {
      const e = d.extras.find((x) => x.id === p);
      if (!e) return res.status(404).json({ error: 'photo not found' });
      e.role = role; if (note) e.note = note;
      if (!e.line || role === 'other') e.line = `Use IMAGE_N for this: ${note || ROLE_LABEL[role]}`;
    }
    d.garments = null; d.prompt = '';
    res.json(dropState(d));
  });
  // Save what she typed, so the prompt on the page is always the one that gets used: { id, twist, texts }
  r.post('/edit', (req, res) => {
    const d = inReview(req, res); if (!d) return;
    try { applyEdits(d, req.body); } catch (e) { return res.status(400).json({ error: e.message }); }
    res.json(dropState(d));
  });
  // "The main person is the guy", "swap the guy for a girl": the AI corrects its plan. { id, text, twist, texts }. Free.
  r.post('/fix', safe(async (req, res) => {
    const text = String(req.body?.text || '').replace(/\s+/g, ' ').trim().slice(0, 500);
    if (!text) return res.status(400).json({ error: 'type what should be different' });
    const d = inReview(req, res); if (!d) return;
    applyEdits(d, req.body);
    d.fixing = true;
    try {
      const asks = [...(d.asks || []), text].slice(-8);
      const hers = d.texts.filter((t) => !d.aiTexts.includes(t));
      const p = await planTwist(d.clip, d.job.dir, { guide: await accountGuide(), audiences: d.audiences, count: Math.max(MIN_TEXTS, d.texts.length),
        fix: { twist: d.twist, texts: d.texts, hers, asks } });
      if (p.unsafe) return res.status(400).json({ error: `I kept the old plan: ${p.unsafeReason || 'everyone in the video has to be an adult'}` });
      setPlan(d, p); if (p.changed.length) d.asks = asks; d.aiTexts = p.texts.filter((t) => !hers.includes(t));
      res.json(dropState(d));
    } finally { d.fixing = false; }
  }));
  // "Fix the text split test for free": rewrite only the texts from her feedback.
  r.post('/fix-texts', safe(async (req, res) => {
    const note = String(req.body?.text || '').replace(/\s+/g, ' ').trim().slice(0, 500);
    if (!note) return res.status(400).json({ error: 'type what should change about the texts' });
    const d = inReview(req, res); if (!d) return;
    if (req.body?.texts != null) d.texts = cleanTexts(req.body.texts);
    if (!d.texts.length) return res.status(400).json({ error: 'there are no texts to rewrite' });
    d.fixing = true;
    try {
      const texts = await rewriteTexts(d.clip, d.job.dir, { texts: d.texts, note, moment: d.moment, twist: d.twist,
        guide: await accountGuide(), trends: tracker.state().trends });
      d.texts = texts; d.aiTexts = texts;
      res.json(dropState(d));
    } finally { d.fixing = false; }
  }));
  // You approved the plan: { id, twist, texts }. An empty field keeps the original. This is the paid step.
  r.post('/render', (req, res) => {
    const d = inReview(req, res); if (!d) return;
    if ([...drops.values()].filter((x) => x.status === 'running').length >= MAX_MAKES) return res.status(409).json({ error: `${MAX_MAKES} are already being made, wait for one to finish` });
    try { applyEdits(d, req.body); } catch (e) { return res.status(400).json({ error: e.message }); }
    d.status = 'running'; d.step = 'starting'; d.job.variants.busy = true;
    res.json(dropState(d));
    renderDrop(d, req);
  });
  r.post('/drop/remove', (req, res) => {
    const d = drops.get(req.body?.id);
    if (d && d.status !== 'running') drops.delete(d.id);
    res.json(publicPicks());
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
