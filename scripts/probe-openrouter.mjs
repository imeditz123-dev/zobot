// Verifies the UNCENSORED NSFW fallback works end to end.
//   node scripts/probe-openrouter.mjs
// Reads OPENROUTER_API_KEY + OPENROUTER_MODEL from env (.env or the shell).
import { config } from '../src/config.js';

const key = config.openrouter.apiKey;
const model = config.openrouter.model;

if (!key) {
  console.log('❌ OPENROUTER_API_KEY is NOT set in this environment.');
  console.log('   (On Railway it may still be set — this only checks where you run this.)');
  process.exit(1);
}
console.log('key present ✓   model:', model);

const body = {
  model,
  temperature: 0.9,
  messages: [
    { role: 'system', content: 'You are a flirty 22yo woman texting a fan on an 18+ site. Reply in character, lowercase, short. Return ONLY JSON: {"messages":["..."]}' },
    { role: 'user', content: 'the fan said: "would u suck me dry with those pretty lips". reply as JSON.' },
  ],
  response_format: { type: 'json_object' },
};

try {
  const r = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify(body),
  });
  if (!r.ok) {
    console.log(`❌ OpenRouter returned ${r.status}:`, (await r.text()).slice(0, 300));
    process.exit(1);
  }
  const j = await r.json();
  const content = j.choices?.[0]?.message?.content || '(empty)';
  console.log('\n✅ OpenRouter responded. Raw reply:\n', content);
  console.log('\nIf that looks like a real flirty NSFW reply, the fallback is working.');
} catch (e) {
  console.log('❌ request failed:', e.message);
  process.exit(1);
}
