// Fires a few real requests at your Gemini key to see the CURRENT error (if any),
// post-billing. Helps tell "still propagating" apart from "wrong project/key".
//   node scripts/probe-gemini.mjs
import 'dotenv/config';
import { GoogleGenerativeAI } from '@google/generative-ai';

const KEY = process.env.GEMINI_API_KEY;
const MODELS = [process.env.GEMINI_MODEL || 'gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.0-flash'];

if (!KEY) { console.log('❌ No GEMINI_API_KEY found in .env'); process.exit(1); }
console.log(`Key prefix: ${KEY.slice(0, 8)}...  (masked)\n`);

const genAI = new GoogleGenerativeAI(KEY);

for (const modelName of MODELS) {
  process.stdout.write(`Testing ${modelName} ... `);
  try {
    const model = genAI.getGenerativeModel({ model: modelName });
    const res = await model.generateContent('Say "ok" and nothing else.');
    console.log(`✅ WORKS — replied: ${JSON.stringify(res.response.text().trim())}`);
  } catch (e) {
    const msg = String(e?.message || e);
    const isQuota = /quota|PerDay|free_tier|429/i.test(msg);
    console.log(`❌ FAILED${isQuota ? ' (QUOTA/RATE LIMIT)' : ''}`);
    console.log('   ' + msg.slice(0, 400).replace(/\n/g, '\n   '));
  }
  console.log();
}
process.exit(0);
