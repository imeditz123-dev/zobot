// Live health status: shared by the /health page (outside uptime monitor) and the phone alerts.
// index.js records each bot cycle; checkHealth() turns that plus a Supabase ping into problems.
import { db } from './db.js';

export const health = {
  startedAt: Date.now(),
  cycleStartedAt: null,   // set while a cycle is running
  lastOkAt: null,         // last cycle that finished without throwing (Supabase + Fanvue both worked)
  lastErrAt: null,
  lastErr: null,
};

// Supabase ping is cached for 60 s so frequent checks cost almost no egress.
let sbCheck = { at: 0, ok: true, err: null };

// Returns { ok, problems: [{ key, text }], lastOkMinAgo }.
export async function checkHealth() {
  const now = Date.now(), problems = [];
  if (now - sbCheck.at > 60000) {
    const { error } = await db.from('bot_settings').select('id').eq('id', 1).maybeSingle()
      .then((r) => r, (e) => ({ error: e }));
    const msg = error && (error.message || error.code || JSON.stringify(error));
    sbCheck = { at: now, ok: !error, err: msg || null };
  }
  if (!sbCheck.ok) problems.push({ key: 'supabase', text: `Supabase unreachable (${String(sbCheck.err || 'request failed').slice(0, 160)})` });

  const ageMin = (t) => (t ? Math.round((now - t) / 60000) : null);
  const running = health.cycleStartedAt && now - health.cycleStartedAt < 15 * 60000;
  const lastOk = health.lastOkAt || 0;
  const bootGrace = now - health.startedAt < 5 * 60000;
  if (!running && !bootGrace && now - lastOk > 10 * 60000) {
    problems.push({ key: 'loop', text: `bot loop has not completed a cycle in ${lastOk ? ageMin(lastOk) + ' min' : 'since start'}`
      + (health.lastErr ? ` (last error: ${String(health.lastErr).slice(0, 160)})` : '') });
  }
  if (health.lastErr && /invalid_grant|unauthor|401|not connected|token/i.test(health.lastErr)) {
    problems.push({ key: 'fanvue', text: 'Fanvue connection needs reconnecting (Disconnect, then Connect Fanvue)' });
  }
  return { ok: problems.length === 0, problems, lastOkMinAgo: ageMin(lastOk) ?? 0 };
}
