import { runCycle } from './loop.js';
import { runCycle as runStackedCycle } from './stacked-loop.js';
import { startDashboard } from './server.js';
import { config } from './config.js';
import { health } from './health.js';
import { startAlerts, notify } from './alerts.js';

console.log('🤖 Fanvue AI chatbot starting...');
console.log(`   reply model: ${config.llmProvider === 'anthropic' ? config.anthropic.model : config.gemini.model}`);
console.log(`   poll every ${config.pollIntervalSeconds}s`);
console.log('   (master switch lives in the dashboard / Supabase bot_settings)');

startDashboard();
startAlerts();
notify('🔄 Zobot restarted', 'The bot just started (normal after a deploy; if you did not deploy, it crashed and recovered).', { priority: 'low', tags: 'arrows_counterclockwise' });

let running = false;

async function tick() {
  if (running) return; // never overlap cycles
  running = true;
  health.cycleStartedAt = Date.now();
  try {
    await runCycle();
    health.lastOkAt = Date.now();
    health.lastErr = null;
  } catch (e) {
    console.error('[main] cycle failed:', e.message);
    health.lastErrAt = Date.now();
    health.lastErr = e.message;
  } finally {
    running = false;
    health.cycleStartedAt = null;
  }
}

await tick();
setInterval(tick, config.pollIntervalSeconds * 1000);

// Stacked: separate persona, separate tables, own loop.
if (config.stacked.enabled && config.stacked.apiKey) {
  let stackedRunning = false;
  const stackedTick = async () => {
    if (stackedRunning) return;
    stackedRunning = true;
    try { await runStackedCycle(); }
    catch (e) { console.error('[stacked] cycle failed:', e.message); }
    finally { stackedRunning = false; }
  };
  console.log(`🟣 Stacked bot starting on /stacked.html (poll ${config.stacked.pollSeconds}s)`);
  stackedTick();
  setInterval(stackedTick, config.stacked.pollSeconds * 1000);
}
