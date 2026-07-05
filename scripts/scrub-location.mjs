// Removes the real location (Florida / San Jose) that voice-training learned from
// past chats, and replaces the location behavior with the correct strategy.
//   node scripts/scrub-location.mjs
import { getSettings, updateSettings } from '../src/db.js';

const LOC = /florida|san jose/i;
const NEW_RULE =
  "- **Handling 'Where do you live'**: NEVER reveal a location until the fan says where THEY are from. Deflect playfully ('you first 😌'). Once they share, claim a real city about an hour away from them (or a random city in their state) and keep it consistent for that fan forever.";

const dropLocLines = (text) =>
  (text || '')
    .split('\n')
    .filter((l) => !LOC.test(l))
    .join('\n');

const s = await getSettings();

const persona = dropLocLines(s.persona);
let facts = dropLocLines(s.facts);
if (!/Handling 'Where do you live'/.test(facts)) facts += (facts ? '\n' : '') + NEW_RULE;

const style_guide = (s.style_guide || '').replace(/,?\s*'san josee?'/gi, '');

const tp = { ...(s.training_profile || {}) };
for (const k of Object.keys(tp)) {
  if (typeof tp[k] !== 'string') continue;
  tp[k] = k === 'writing_style' || k === 'signature_phrases'
    ? tp[k].replace(/,?\s*'san josee?'/gi, '')
    : dropLocLines(tp[k]);
}
if (tp.behavioral_rules != null) tp.behavioral_rules += '\n' + NEW_RULE;

await updateSettings({ persona, facts, style_guide, training_profile: tp });

const check = JSON.stringify({ persona, facts, style_guide, tp });
console.log('✅ scrubbed. remaining location mentions:', (check.match(LOC) || []).length ? 'STILL FOUND — tell Claude' : 'none');
process.exit(0);
