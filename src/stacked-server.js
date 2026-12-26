import express from 'express';
import { config } from './config.js';
import * as db from './stacked-db.js';
import { decide } from './stacked-brain.js';
import { stacked } from './stacked.js';

export function mountStacked(app) {
  const r = express.Router();
  const safe = (fn) => async (req, res) => { try { await fn(req, res); } catch (e) { res.status(500).json({ error: e.message.slice(0, 300) }); } };

  r.get('/status', async (_req, res) => {
    let connected = false, who = null, err = null;
    if (config.stacked.apiKey) {
      try { const m = await stacked.me(); connected = true; who = { type: m.account?.type, id: m.account?.id, scopes: m.scopes }; }
      catch (e) { err = e.message.slice(0, 200); }
    }
    res.json({ enabled: config.stacked.enabled, hasKey: Boolean(config.stacked.apiKey), creatorId: config.stacked.creatorId || null, connected, who, error: err });
  });

  r.get('/settings', safe(async (_req, res) => res.json(await db.getSettings())));
  r.put('/settings', safe(async (req, res) => {
    const allow = ['bot_name', 'master_enabled', 'deployment_mode', 'takeover_minutes', 'reply_min_seconds', 'reply_max_seconds',
      'view_delay_max_seconds', 'emoji_frequency', 'multi_message_enabled', 'opener_enabled', 'opener_text', 'persona', 'facts'];
    await db.updateSettings(Object.fromEntries(Object.entries(req.body || {}).filter(([k]) => allow.includes(k))));
    res.json(await db.getSettings());
  }));

  r.get('/fans', safe(async (_req, res) => res.json(await db.listFans())));
  r.get('/inbox', safe(async (_req, res) => res.json(await db.inboxData())));
  r.get('/fans/:uuid/messages', safe(async (req, res) => res.json(await db.recentMessages(req.params.uuid, 200))));
  r.put('/fans/:uuid', safe(async (req, res) => {
    const allow = ['display_name', 'known_name', 'status', 'bot_enabled', 'interests', 'summary', 'key_facts', 'relationship_stage'];
    await db.updateFan(req.params.uuid, Object.fromEntries(Object.entries(req.body || {}).filter(([k]) => allow.includes(k))));
    res.json(await db.getFan(req.params.uuid));
  }));

  r.post('/test', safe(async (req, res) => {
    const s = await db.getSettings();
    const msg = String(req.body?.message || '').slice(0, 1000);
    const fan = { uuid: 'test', display_name: 'tester', known_name: req.body?.known_name || '', relationship_stage: 'new',
      interest_level: 0, interests: '', summary: '', key_facts: '', total_spend_cents: 0 };
    const history = [...(Array.isArray(req.body?.history) ? req.body.history : []), { role: 'fan', content: msg }];
    const d = await decide({ bot_name: s.bot_name, persona: s.persona, facts: s.facts, fan, history });
    res.json(d);
  }));

  app.use('/api/stacked', r);
}
