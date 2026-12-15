// Phone alerts via ntfy (free push notifications: install the ntfy app, subscribe to NTFY_TOPIC).
// Every 10 min: Supabase / bot loop / Fanvue health, WaveSpeed + OpenRouter balances, and Gemini
// credits (Google has no balance API, so we alert the moment a request says credits are depleted).
// Each problem alerts once, repeats every 6 h while it lasts, and sends "fixed" when it clears.
import { checkHealth } from './health.js';

const TOPIC = (process.env.NTFY_TOPIC || '').trim();
const SERVER = (process.env.NTFY_SERVER || 'https://ntfy.sh').replace(/\/+$/, '');
const WAVESPEED_LOW = Number(process.env.ALERT_WAVESPEED_LOW || 3);    // dollars
const OPENROUTER_LOW = Number(process.env.ALERT_OPENROUTER_LOW || 1);  // dollars
const CHECK_MS = 10 * 60 * 1000;
const REPEAT_MS = 6 * 60 * 60 * 1000;

const active = new Map();   // key -> { since, lastSent, text }

export async function notify(title, message, { priority = 'high', tags = 'warning', click = '' } = {}) {
  if (!TOPIC) return false;
  try {
    // JSON publish (HTTP headers can't carry emoji in the title)
    const r = await fetch(SERVER, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ topic: TOPIC, title, message,
        priority: { max: 5, urgent: 5, high: 4, default: 3, low: 2, min: 1 }[priority] || 3,
        tags: String(tags).split(',').filter(Boolean), ...(click ? { click } : {}) }),
    });
    if (!r.ok) console.warn(`[alerts] ntfy ${r.status}`);
    return r.ok;
  } catch (e) { console.warn(`[alerts] ntfy failed: ${e.message}`); return false; }
}

// Called from brain.js when Gemini answers 402 "prepayment credits are depleted".
let geminiDepletedAt = 0, geminiOkAt = 0;
export function noteGemini(ok) { if (ok) geminiOkAt = Date.now(); else geminiDepletedAt = Date.now(); }

async function balances() {
  const out = [];
  if (process.env.WAVESPEED_API_KEY) {
    try {
      const r = await fetch('https://api.wavespeed.ai/api/v3/balance', { headers: { Authorization: `Bearer ${process.env.WAVESPEED_API_KEY}` } });
      const bal = Number((await r.json())?.data?.balance);
      if (Number.isFinite(bal) && bal < WAVESPEED_LOW) out.push({ key: 'wavespeed', text: `WaveSpeed balance is low: $${bal.toFixed(2)} left. Top up at wavespeed.ai before your next generation.` });
    } catch {}
  }
  if (process.env.OPENROUTER_API_KEY) {
    try {
      const r = await fetch('https://openrouter.ai/api/v1/credits', { headers: { Authorization: `Bearer ${process.env.OPENROUTER_API_KEY}` } });
      const d = (await r.json())?.data;
      const left = Number(d?.total_credits) - Number(d?.total_usage);
      if (Number.isFinite(left) && left < OPENROUTER_LOW) out.push({ key: 'openrouter', text: `OpenRouter (backup reply model) is low: $${left.toFixed(2)} left. Top up at openrouter.ai/settings/credits.` });
    } catch {}
  }
  return out;
}

export async function runChecks() {
  const now = Date.now();
  const problems = [];
  try { problems.push(...(await checkHealth()).problems); } catch (e) { problems.push({ key: 'health', text: `health check failed: ${e.message}` }); }
  problems.push(...await balances());
  if (geminiDepletedAt > geminiOkAt) problems.push({ key: 'gemini', text: 'Gemini credits are used up. Fans still get replies from the backup model, but top up at ai.studio/projects (Billing) for best replies, photo understanding and the Recreate AI prompt.' });

  const seen = new Set();
  for (const p of problems) {
    seen.add(p.key);
    const a = active.get(p.key);
    if (!a) {
      active.set(p.key, { since: now, lastSent: now, text: p.text });
      await notify('⚠️ Zobot: ' + label(p.key), p.text);
    } else if (now - a.lastSent > REPEAT_MS) {
      a.lastSent = now;
      await notify('⚠️ Still broken: ' + label(p.key), `${p.text}\n(since ${Math.round((now - a.since) / 3600000)} h ago)`);
    }
  }
  for (const [key] of active) {
    if (!seen.has(key)) {
      active.delete(key);
      await notify('✅ Zobot fixed', `Resolved: ${label(key)}. Back to normal.`, { priority: 'default', tags: 'white_check_mark' });
    }
  }
  return problems;
}
const label = (k) => ({ supabase: 'Supabase down', loop: 'bot loop stuck', fanvue: 'Fanvue disconnected',
  wavespeed: 'WaveSpeed credit low', openrouter: 'OpenRouter credit low', gemini: 'Gemini credits empty', health: 'health check' }[k] || k);

export function startAlerts() {
  if (!TOPIC) { console.log('[alerts] NTFY_TOPIC not set: phone alerts off'); return; }
  console.log('[alerts] phone alerts on (ntfy)');
  setTimeout(() => { runChecks().catch(() => {}); setInterval(() => runChecks().catch(() => {}), CHECK_MS); }, 6 * 60 * 1000);   // after boot grace
}
