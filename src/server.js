import express from 'express';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { config } from './config.js';
import * as db from './db.js';
import { trainVoice } from './brain.js';
import { beginLogin, completeLogin, isConnected, disconnect } from './oauth.js';
import { runSync, syncStatus, runVaultSync, vaultStatus } from './sync.js';
import { analyzeVoice, applyTraining } from './analyze.js';
import { asksForContent, offerBlock, problemWith, whatsInside } from './convo.js';
import { decide } from './brain.js';
import { applyEmojiPolicyStateful, splitIntoMessages } from './text.js';
import { dynamicPrice } from './loop.js';
import { bus } from './bus.js';
import { checkHealth } from './health.js';
import { mountReels } from './reels.js';
import { mountRecreate } from './recreate.js';
import { mountShop } from './shop.js';
import { mountVariants } from './variants.js';
import { mountDaily } from './daily.js';
import { mountInsta } from './insta.js';
import { mountStacked } from './stacked-server.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const app = express();
app.use(express.json({ limit: '5mb' }));
app.use(express.static(join(__dirname, '..', 'public')));

// --- /health: public OK / DOWN page for an outside uptime monitor (UptimeRobot etc.) ---
// Returns 200 "OK" or 503 "DOWN: <reason>". Reveals nothing private. The Supabase check is
// cached for 60 s so frequent pings cost almost no egress.
app.get('/health', async (_req, res) => {
  const h = await checkHealth();
  res.set('Cache-Control', 'no-store');
  if (!h.ok) return res.status(503).type('text').send('DOWN: ' + h.problems.map((p) => p.text).join(' | '));
  res.type('text').send(`OK: Supabase reachable, bot loop last finished ${h.lastOkMinAgo} min ago`);
});

// --- tiny optional password gate (OAuth browser-redirect routes are exempt) ---
app.use('/api', (req, res, next) => {
  if (req.path.startsWith('/oauth')) return next();      // browser redirects can't send the header
  if (!config.dashboard.password) return next();
  // Header for fetch(); ?pass= for EventSource (SSE can't set headers).
  const provided = req.get('x-dash-pass') || req.query.pass;
  if (provided === config.dashboard.password) return next();
  res.status(401).json({ error: 'unauthorized' });
});

// --- Reels tool (isolated add-on): /api/reels/* + public /r/:token file serving ---
mountReels(app);
// --- Recreate tool (isolated add-on): /api/recreate/* + public /rf/:token file serving ---
mountRecreate(app);
// --- TikTok Shop recreate (add-on): /api/shop/* ---
mountShop(app);
mountVariants(app);
mountDaily(app);
mountInsta(app);
mountStacked(app);

// --- Fanvue OAuth: connect button -> Fanvue -> callback ---
app.get('/api/oauth/login', (req, res) => {
  if (!config.fanvue.clientId || !config.fanvue.redirectUri) {
    return res.redirect('/?error=' + encodeURIComponent('Set FANVUE_CLIENT_ID and FANVUE_REDIRECT_URI in .env first'));
  }
  res.redirect(beginLogin());
});
app.get('/api/oauth/callback', async (req, res) => {
  try {
    if (req.query.error) throw new Error(String(req.query.error_description || req.query.error));
    await completeLogin(String(req.query.code), String(req.query.state));
    res.redirect('/?connected=1');
  } catch (e) {
    res.redirect('/?error=' + encodeURIComponent(e.message));
  }
});
app.get('/api/auth/status', async (_req, res) => res.json({ connected: await isConnected() }));
app.post('/api/auth/disconnect', async (_req, res) => { await disconnect(); res.json({ connected: false }); });

// --- Scrape / sync messages (the button) ---
app.post('/api/sync', (_req, res) => {
  if (syncStatus.running) return res.json({ started: false, ...syncStatus });
  runSync().catch((e) => console.error('[sync] ', e.message)); // run in background
  res.json({ started: true });
});
app.get('/api/sync/status', (_req, res) => res.json(syncStatus));

// --- Vault sync + browse ---
app.post('/api/vault/sync', (_req, res) => {
  if (vaultStatus.running) return res.json({ started: false, ...vaultStatus });
  runVaultSync().catch((e) => console.error('[vault]', e.message));
  res.json({ started: true });
});
app.get('/api/vault/status', (_req, res) => res.json(vaultStatus));
app.get('/api/vault', async (_req, res) => res.json(await db.listVault()));

// --- Recognize already-sent/purchased PPV (manual history) ---
app.post('/api/reconcile', async (_req, res) => {
  try {
    const { reconcileAll } = await import('./reconcile.js');
    res.json(await reconcileAll());
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Visual preview: fetch a fresh signed URL from Fanvue and redirect the <img>/<video> to it.
// Cached 10 min so scrolling the grid doesn't burn the rate limit.
const previewCache = new Map(); // uuid -> { url, exp }
app.get('/api/media/:uuid/preview', async (req, res) => {
  try {
    const hit = previewCache.get(req.params.uuid);
    if (hit && hit.exp > Date.now()) return res.redirect(hit.url);
    const { fanvue } = await import('./fanvue.js');
    const m = await fanvue.getMedia(req.params.uuid);
    // `variants` is an array of size/url entries when present (often empty for vault media).
    const fromVariants = Array.isArray(m?.variants)
      ? (m.variants.find((v) => /thumb|preview|small/i.test(v?.type || v?.name || ''))?.url
         || m.variants[0]?.url)
      : (m?.variants?.thumbnail || m?.variants?.preview);
    const url =
      m?.thumbnailUrl || m?.previewUrl || m?.url ||
      m?.urls?.thumbnail || m?.urls?.preview || m?.urls?.original ||
      fromVariants;
    if (!url) return res.status(404).end();
    previewCache.set(req.params.uuid, { url, exp: Date.now() + 10 * 60_000 });
    res.redirect(url);
  } catch {
    res.status(404).end();
  }
});

// --- Training: analyze synced chats -> draft profile ---
app.post('/api/analyze', async (_req, res) => {
  try {
    res.json({ profile: await analyzeVoice() });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});
// Save edited draft without training
app.put('/api/profile', async (req, res) => {
  await db.updateSettings({ training_profile: req.body.profile || {} });
  res.json({ ok: true });
});
// Apply: compose persona/style/facts from the (edited) profile and mark trained
app.post('/api/train/apply', async (req, res) => {
  try {
    await applyTraining(req.body.profile || {});
    res.json({ ok: true, trained_at: new Date().toISOString() });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// --- Live test chat (you play the fan; nothing is sent to Fanvue) ---
app.post('/api/test-chat', async (req, res) => {
  try {
    const { history = [], message, storyline_id, current_step = 0, thinking = false, known_name = '', key_facts = '', emoji_counter = 0 } = req.body;
    const settings = await db.getSettings();

    // In thinking mode the AI picks the progression; otherwise use the chosen (or starting) one.
    const storyline = storyline_id ? await db.getStoryline(storyline_id) : await db.startingStoryline();
    const steps = storyline ? await db.getSteps(storyline.id) : [];
    const nextStep = steps.find((s) => s.step_number === Number(current_step) + 1) || null;
    const withSteps = await db.listStorylinesWithSteps();
    const availableProgressions = withSteps.filter((s) => s.active !== false)
      .map((s) => ({ id: s.id, name: s.name, tier: s.tier, completed: false }));

    // A realistic fake fan — NO fake display name, so the bot asks for the real one.
    const fakeFan = {
      uuid: 'test-fan', display_name: null, known_name: known_name || null,
      relationship_stage: 'new', interest_level: 0, total_spend_cents: 0,
      interests: '', summary: '', key_facts: key_facts || '', current_step: Number(current_step),
    };
    const fullHistory = [...history, { role: 'fan', content: message }];
    const asking = asksForContent(message);
    const ppv_availability = offerBlock({ state: nextStep ? 'ready' : 'none', step: nextStep, inside: whatsInside(nextStep, await db.vaultNotes()), asking });
    const ctx = {
      bot_name: settings.bot_name, persona: settings.persona, style_guide: settings.style_guide,
      facts: settings.facts, emoji_frequency: settings.emoji_frequency,
      thinking_mode: Boolean(thinking), availableProgressions,
      fan: fakeFan, history: fullHistory, storyline, steps, nextStep, ppv_availability,
    };
    const decision = await decide(ctx);
    // Same check as the live bot: no brush-offs, no offers with nothing attached.
    const before = history.filter((m) => m.role === 'bot').map((m) => m.content).reverse(), sending = Boolean(nextStep && decision.offer_next_ppv);
    const fix = (decision.messages || []).map((text) => ({ text, why: problemWith(text, { before, sending }) })).filter((f) => f.why);
    if (fix.length) { const again = await decide({ ...ctx, fix, sending }).catch(() => null); if (again?.messages?.length) decision.messages = again.messages; }
    // Apply the SAME exact-pacing emoji policy the live bot uses.
    const pol = applyEmojiPolicyStateful(splitIntoMessages(decision.messages || []), settings.emoji_frequency, emoji_counter);
    decision.messages = pol.messages;
    res.json({
      emoji_counter: pol.counter,
      decision, // includes messages[], known_name, start_progression_id, ...
      nextStep: nextStep && {
        id: nextStep.id, step_number: nextStep.step_number, price_cents: nextStep.price_cents,
        adjusted_price_cents: dynamicPrice(nextStep.price_cents, decision.ppv_price_adjust_pct, settings.price_flex_pct),
        teaser: nextStep.teaser, media_count: (nextStep.media_uuids || []).length,
        media: await db.getVaultByUuids(nextStep.media_uuids || []),
        buffer_messages: nextStep.buffer_messages,
      },
      startedProgression: (thinking && decision.start_progression_id)
        ? availableProgressions.find((p) => p.id === decision.start_progression_id) : null,
      storyline: storyline && { id: storyline.id, name: storyline.name, tier: storyline.tier },
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// --- Progressions (storylines + steps CRUD) ---
app.get('/api/progressions', async (_req, res) => res.json(await db.listStorylinesWithSteps()));
app.post('/api/progressions', async (req, res) => {
  const { name, description, tier, order_index, is_starting } = req.body;
  res.json(await db.createStoryline({ name, description, tier, order_index, is_starting }));
});
app.put('/api/progressions/:id', async (req, res) => {
  const allow = ['name', 'description', 'tier', 'order_index', 'is_starting', 'active'];
  const fields = Object.fromEntries(Object.entries(req.body).filter(([k]) => allow.includes(k)));
  await db.updateStoryline(req.params.id, fields);
  res.json({ ok: true });
});
app.delete('/api/progressions/:id', async (req, res) => {
  await db.deleteStoryline(req.params.id);
  res.json({ ok: true });
});
app.post('/api/progressions/:id/steps', async (req, res) => {
  const { step_number, media_uuids, price_cents, teaser, notes, buffer_messages } = req.body;
  res.json(await db.createStep({
    storyline_id: req.params.id, step_number, media_uuids, price_cents, teaser, notes, buffer_messages,
  }));
});
app.put('/api/steps/:id', async (req, res) => {
  const allow = ['step_number', 'media_uuids', 'price_cents', 'teaser', 'notes', 'buffer_messages'];
  const fields = Object.fromEntries(Object.entries(req.body).filter(([k]) => allow.includes(k)));
  await db.updateStep(req.params.id, fields);
  res.json({ ok: true });
});
app.delete('/api/steps/:id', async (req, res) => {
  await db.deleteStep(req.params.id);
  res.json({ ok: true });
});

// --- Quick stats for the overview page ---
app.get('/api/stats', async (_req, res) => {
  const [fans, msgs, vault] = await Promise.all([
    db.db.from('fans').select('uuid', { count: 'exact', head: true }),
    db.db.from('messages').select('id', { count: 'exact', head: true }),
    db.db.from('vault_media').select('uuid', { count: 'exact', head: true }),
  ]);
  res.json({ fans: fans.count || 0, messages: msgs.count || 0, vault: vault.count || 0 });
});

// --- Settings (control panel) ---
app.get('/api/settings', async (_req, res) => res.json(await db.getSettings()));
app.put('/api/settings', async (req, res) => {
  const allow = ['bot_name', 'master_enabled', 'deployment_mode', 'takeover_minutes',
    'reply_min_seconds', 'reply_max_seconds', 'view_delay_max_seconds', 'ppv_cooldown_minutes',
    'emoji_frequency', 'multi_message_enabled', 'thinking_mode', 'new_progression_buffer_minutes', 'price_flex_pct',
    'opener_enabled', 'opener_text', 'opener_delay_seconds', 'persona', 'facts', 'style_guide'];
  const fields = Object.fromEntries(Object.entries(req.body).filter(([k]) => allow.includes(k)));
  await db.updateSettings(fields);
  res.json(await db.getSettings());
});

// --- Voice training: paste past chats -> style guide ---
app.post('/api/train', async (req, res) => {
  try {
    const text = String(req.body.pastChats || '');
    if (text.length < 50) return res.status(400).json({ error: 'paste more of your past chats' });
    const styleGuide = await trainVoice(text);
    await db.updateSettings({ style_guide: styleGuide });
    res.json({ style_guide: styleGuide });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// --- Fans + memory ---
app.get('/api/fans', async (_req, res) => res.json(await db.listFans()));
app.get('/api/inbox', async (_req, res) => res.json(await db.inboxData()));
app.get('/api/fans/:uuid/messages', async (req, res) => {
  // ?live=1 pulls the latest messages straight from Fanvue first, so an opened
  // chat always shows the complete, current thread (not just what's synced).
  if (req.query.live) {
    try {
      const { refreshChatMessages } = await import('./sync.js');
      await refreshChatMessages(req.params.uuid);
    } catch (e) { console.warn('[inbox] live refresh failed:', e.message); }
  }
  res.json(await db.recentMessages(req.params.uuid, 200));
});
app.put('/api/fans/:uuid', async (req, res) => {
  const allow = ['display_name', 'known_name', 'status', 'bot_enabled', 'interests', 'summary', 'key_facts', 'relationship_stage'];
  const fields = Object.fromEntries(Object.entries(req.body).filter(([k]) => allow.includes(k)));
  await db.updateFan(req.params.uuid, fields);
  res.json(await db.getFan(req.params.uuid));
});

// --- Realtime feed via Server-Sent Events (keys stay server-side) ---
const sseClients = new Set();
app.get('/api/stream', (req, res) => {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  res.flushHeaders();
  res.write(': connected\n\n');
  sseClients.add(res);
  req.on('close', () => sseClients.delete(res));
});
function broadcast(event, payload) {
  const data = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const c of sseClients) c.write(data);
}

// Live dashboard updates. Every message/fan write happens in this process (db.js emits them), so
// we forward those events directly instead of a 24/7 Supabase Realtime stream, which streamed
// every row change out of Supabase and counted against the egress quota even with no one watching.
bus.on('db:message', (m) => broadcast('message', m));
bus.on('db:fan', (f) => broadcast('fan', f));

// Live bot activity (reading / typing countdowns) -> browser.
bus.on('activity', (a) => broadcast('activity', a));

// Stacked bot stream (separate page).
bus.on('stacked:message', (m) => broadcast('stacked:message', m));
bus.on('stacked:fan', (f) => broadcast('stacked:fan', f));
bus.on('stacked:activity', (a) => broadcast('stacked:activity', a));

export function startDashboard() {
  app.listen(config.dashboard.port, () =>
    console.log(`🖥️  Dashboard: http://localhost:${config.dashboard.port}`));
}
