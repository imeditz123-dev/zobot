import { runCycle } from './loop.js';
import { startDashboard } from './server.js';
import { config } from './config.js';

console.log('🤖 Fanvue AI chatbot starting...');
console.log(`   reply model: ${config.llmProvider === 'anthropic' ? config.anthropic.model : config.gemini.model}`);
console.log(`   poll every ${config.pollIntervalSeconds}s`);
console.log('   (master switch lives in the dashboard / Supabase bot_settings)');

startDashboard();

let running = false;

async function tick() {
  if (running) return; // never overlap cycles
  running = true;
  try {
    await runCycle();
  } catch (e) {
    console.error('[main] cycle failed:', e.message);
  } finally {
    running = false;
  }
}

await tick();
setInterval(tick, config.pollIntervalSeconds * 1000);
