// Sets the bot's name to Zoe everywhere it matters.
//   node scripts/set-name.mjs
import { db, getSettings, updateSettings } from '../src/db.js';

const NAME = 'Zoe';
const s = await getSettings();
const persona = (s.persona || '').replace(/\bMia\b/g, NAME);
let facts = s.facts || '';
if (!/your name is/i.test(facts)) facts = `Your name is ${NAME}. ` + facts;
else facts = facts.replace(/your name is \w+/i, `Your name is ${NAME}`);

await updateSettings({ bot_name: NAME, persona, facts });
console.log(`✅ bot_name set to "${NAME}", persona/facts updated.`);
process.exit(0);
