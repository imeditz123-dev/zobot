import { GoogleGenerativeAI, HarmCategory, HarmBlockThreshold } from '@google/generative-ai';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { config } from './config.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROMPT = readFileSync(join(__dirname, '..', 'prompts', 'stacked-prompt.md'), 'utf8').replace(/\r\n/g, '\n');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const SCHEMA = {
  under_18: { type: 'boolean', description: 'True only if he says he is under 18.' },
  he_means: { type: 'string', description: 'One short sentence: what his message means, and who or what he talks about.' },
  he_wants: { type: 'string', description: 'One short sentence: what he wants from you right now.' },
  your_move: { type: 'string', description: 'One short sentence: how you answer that and pull him further.' },
  messages: { type: 'array', items: { type: 'string' }, description: '1 or 2 short texts. Usually one.' },
  known_name: { type: 'string', description: 'His real name if known or just learned, else empty.' },
  interest_level: { type: 'integer', description: '0-10 how ready he is to unlock or spend, this turn.' },
  relationship_stage: { type: 'string', enum: ['new', 'warming', 'engaged', 'loyal'] },
  updated_interests: { type: 'string', description: 'What he is into: kinks, kink roles, hobbies.' },
  updated_summary: { type: 'string', description: 'Refreshed 2 to 5 sentence memory. Keep what still matters.' },
  new_facts: { type: 'array', items: { type: 'string' }, description: 'New permanent facts. Empty if none.' },
  ignore_fan: { type: 'boolean', description: 'True only if he is annoying and not listening after several replies.' },
};

const SAFETY = [
  HarmCategory.HARM_CATEGORY_HARASSMENT, HarmCategory.HARM_CATEGORY_HATE_SPEECH,
  HarmCategory.HARM_CATEGORY_SEXUALLY_EXPLICIT, HarmCategory.HARM_CATEGORY_DANGEROUS_CONTENT,
].map((category) => ({ category, threshold: HarmBlockThreshold.BLOCK_NONE }));

async function withRetry(fn, attempts = 3) {
  let last;
  for (let i = 0; i < attempts; i++) {
    try { return await fn(); } catch (e) {
      last = e;
      const m = String(e?.message || '');
      if (/PerDay|free_tier|quota/i.test(m) && /429|quota/i.test(m)) throw e;
      if (!/503|overloaded|429|too many|fetch failed|ECONNRESET|ETIMEDOUT/i.test(m) || i === attempts - 1) throw e;
      await sleep(1200 * 2 ** i);
    }
  }
  throw last;
}

const fill = (s, vars) => s.replace(/\{\{(\w+)\}\}/g, (_, k) => (vars[k] ?? '').toString());
const lines = (history) => history.map((m) => `${m.role === 'fan' ? 'HIM' : 'YOU'}: ${m.content || '[media]'}`).join('\n');

export function buildPrompt(ctx) {
  const history = ctx.history || [];
  const lastMine = history.findLastIndex((m) => m.role !== 'fan');
  const vars = {
    bot_name: ctx.bot_name || 'Jay',
    persona: ctx.persona || '', style_guide: ctx.style_guide || '(his own voice)',
    facts: ctx.facts || '(none)', known_name: ctx.fan.known_name || 'unknown',
    display_name: ctx.fan.display_name || 'there', relationship_stage: ctx.fan.relationship_stage || 'new',
    total_spend: ((ctx.fan.total_spend_cents || 0) / 100).toFixed(2),
    interests: ctx.fan.interests || '(unknown)', summary: ctx.fan.summary || '(nothing yet)',
    key_facts: ctx.fan.key_facts || '(none)',
    history: lines(lastMine >= 0 ? history.slice(0, lastMine + 1) : []) || '(start)',
    recent_bot_lines: history.filter((m) => m.role === 'bot').slice(-10).map((m) => `- ${m.content}`).join('\n') || '(none)',
    unanswered: lines(history.slice(lastMine + 1)) || '(nothing new)',
  };
  return { system: fill(PROMPT, vars), user: 'Reply to his unanswered messages now.' };
}

async function gemini(system, user) {
  const genAI = new GoogleGenerativeAI(config.gemini.apiKey);
  const models = [config.gemini.model, ...config.gemini.fallbackModels].filter((v, i, a) => v && a.indexOf(v) === i);
  let last;
  for (const model of models) {
    try {
      const m = genAI.getGenerativeModel({ model, systemInstruction: system, safetySettings: SAFETY,
        generationConfig: { responseMimeType: 'application/json', responseSchema: { type: 'object', properties: SCHEMA, required: Object.keys(SCHEMA) } } });
      const r = await withRetry(() => m.generateContent(user));
      return JSON.parse(r.response.text());
    } catch (e) { last = e; }
  }
  throw last;
}

async function openrouter(system, user) {
  const schema = Object.entries(SCHEMA).map(([k, v]) => `${k} (${v.type}): ${v.description || ''}`).join('\n');
  const r = await withRetry(() => fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.openrouter.apiKey}` },
    body: JSON.stringify({ models: config.openrouter.models, temperature: 0.9, response_format: { type: 'json_object' },
      messages: [{ role: 'system', content: system }, { role: 'user', content: `${user}\nRespond ONLY as JSON with: ${schema}` }] }),
  }).then(async (x) => { if (!x.ok) throw new Error(`openrouter ${x.status}`); return x.json(); }));
  const raw = r.choices?.[0]?.message?.content || '';
  const a = raw.indexOf('{'), b = raw.lastIndexOf('}');
  return JSON.parse(a >= 0 ? raw.slice(a, b + 1) : raw);
}

export async function decide(ctx) {
  const p = buildPrompt(ctx);
  let raw;
  try { raw = await gemini(p.system, p.user); } catch (e) {
    console.warn(`[stacked-brain] primary failed: ${e.message.slice(0, 140)}`);
    if (config.openrouter.apiKey) raw = await openrouter(p.system, p.user);
    else throw e;
  }
  const msgs = (raw.messages || []).map((x) => String(x || '').trim()).filter(Boolean).slice(0, 2);
  return { ...raw, messages: msgs };
}
