import Anthropic from '@anthropic-ai/sdk';
import { GoogleGenerativeAI, HarmCategory, HarmBlockThreshold } from '@google/generative-ai';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { config } from './config.js';
import { noteGemini } from './alerts.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const TEMPLATE = readFileSync(join(__dirname, '..', 'prompts', 'system-prompt.md'), 'utf8')
  .split('\n---\n').slice(1).join('\n---\n').trim();

function fill(str, vars) {
  return str.replace(/\{\{(\w+)\}\}/g, (_, k) => (vars[k] ?? '').toString());
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Retries transient provider errors (503 overloaded, 429 rate limit, network blips)
// with short backoff. Does NOT retry real errors (bad key, invalid request, etc).
async function withRetry(fn, { attempts = 4, baseMs = 1500 } = {}) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (e) {
      lastErr = e;
      const msg = String(e?.message || '');
      // Daily free-tier quota won't recover in seconds — fail fast so the model
      // fallback chain moves on instead of burning retries.
      if (/PerDay|free_tier|quota/i.test(msg) && /429|quota/i.test(msg)) throw e;
      const transient = /503|overloaded|429|too many requests|fetch failed|ECONNRESET|ETIMEDOUT/i.test(msg);
      if (!transient || i === attempts - 1) throw e;
      const delay = baseMs * 2 ** i + Math.random() * 500;
      console.warn(`[brain] transient error (attempt ${i + 1}/${attempts}), retrying in ${Math.round(delay)}ms: ${msg.slice(0, 120)}`);
      await sleep(delay);
    }
  }
  throw lastErr;
}

// The structured decision we want back (shared JSON schema for both providers).
const DECISION_SCHEMA = {
  messages: { type: 'array', items: { type: 'string' },
    description: '1-2 short messages to send in order. Usually one; occasionally two for a natural texting feel.' },
  known_name: { type: 'string', description: "The fan's real name if known/just learned, else empty." },
  start_progression_id: { type: 'string', description: 'Id of a progression to BEGIN now, or empty. Only when timing is right.' },
  offer_next_ppv: { type: 'boolean', description: 'True only if fan is clearly interested, PPV available, and it feels natural now.' },
  fan_declined_ppv: { type: 'boolean', description: 'True ONLY if the fan clearly refused to BUY a PAID offer (e.g. "too expensive", "can\'t afford", "no thanks", "not paying"). NOT for free content, NOT for enthusiasm, teasing, or being playful. When unsure, false.' },
  fan_requesting_content: { type: 'boolean', description: 'True if the fan is explicitly asking for more content right now ("send me something", "got videos?", "show me more"). False otherwise.' },
  ppv_price_adjust_pct: { type: 'integer', description: 'When offering a PAID step, a slight price nudge as a percent (negative = small discount for a hesitant/price-sensitive fan, positive = for an eager big spender). 0 = use the set price. Kept small (the system clamps it). Ignored for free steps.' },
  interest_level: { type: 'integer', description: '0-10, how warm this fan is toward buying right now.' },
  relationship_stage: { type: 'string', enum: ['new', 'warming', 'engaged', 'loyal'] },
  updated_interests: { type: 'string', description: 'What this fan is into (topics/kinks/hobbies).' },
  updated_summary: { type: 'string', description: 'Refreshed rolling memory: name, pet name, likes, how they like to be talked to.' },
  new_facts: { type: 'array', items: { type: 'string' },
    description: 'NEW durable facts to remember forever (pets, job, birthday, promises). Empty if none.' },
  ignore_fan: { type: 'boolean', description: 'LAST RESORT. True ONLY when the fan is being genuinely annoying/disrespectful/weird and NOT listening after you have ALREADY told them the same thing multiple times (e.g. relentlessly demanding your socials, repeatedly calling you a bot, insulting you). Setting true means you say NOTHING and leave them on read to cool off. Do NOT use for normal pushiness, a first refusal, or anything you can still handle with a reply. When unsure, false.' },
};

function buildSystem(ctx) {
  const history = ctx.history
    .map((m) => {
      const who = m.role === 'fan' ? (ctx.fan.display_name || 'Fan')
        : m.role === 'creator' ? 'You(human)' : ctx.bot_name;
      return `${who}: ${m.content}`;
    })
    .join('\n');

  const progList = (ctx.availableProgressions || [])
    .map((p) => `- id ${p.id} · "${p.name}" (tier: ${p.tier}${p.completed ? ', already completed' : ''})`)
    .join('\n') || '(none available)';
  const thinkingNote = ctx.thinking_mode
    ? 'THINKING MODE is on: you decide if/when to start one of these based on rapport, engagement, and spending. Do not start one too early — build the relationship first unless they are asking for content.'
    : 'You only progress the fan through their currently-assigned progression; do not start a new one on your own.';

  const base = fill(TEMPLATE, {
    bot_name: ctx.bot_name,
    persona: ctx.persona,
    style_guide: ctx.style_guide || '(use the persona voice)',
    facts: ctx.facts || '(none)',
    emoji_frequency: ctx.emoji_frequency || 10,
    known_name: ctx.fan.known_name || 'unknown',
    display_name: ctx.fan.display_name || 'there',
    relationship_stage: ctx.fan.relationship_stage,
    interests: ctx.fan.interests || '(unknown so far)',
    total_spend: ((ctx.fan.total_spend_cents || 0) / 100).toFixed(2),
    summary: ctx.fan.summary || '(nothing yet)',
    key_facts: ctx.fan.key_facts || '(none recorded yet)',
    history: history || '(no prior messages)',
    recent_bot_lines: ctx.history.filter((m) => m.role === 'bot').slice(-6).map((m) => `- ${m.content}`).join('\n') || '(none yet)',
    storyline_name: ctx.storyline?.name || '(none)',
    storyline_description: ctx.storyline?.description || '',
    current_step: ctx.fan.current_step || 0,
    total_steps: ctx.steps?.length || 0,
    next_step_teaser: ctx.nextStep?.teaser || '(no further steps)',
    next_step_price: ctx.nextStep ? (ctx.nextStep.price_cents === 0 ? 'free' : `$${(ctx.nextStep.price_cents / 100).toFixed(2)}`) : 'n/a',
    next_step_notes: ctx.nextStep?.notes || '',
    ppv_availability: ctx.ppv_availability || 'PPV offers are allowed if the moment is right.',
    available_progressions: progList,
    thinking_mode_note: thinkingNote,
  });
  // The fan just sent a photo/video — give the bot Fanvue's description so it reacts to the
  // ACTUAL image instead of complimenting blindly.
  let sys = base;
  if (ctx.fan_media_note) {
    sys += `\n\n## 📸 THE FAN JUST SENT YOU A PHOTO/VIDEO — react to it FIRST!\nWhat's actually in it: "${ctx.fan_media_note}"\n` +
      `Your VERY FIRST message must be your reaction to this photo/video — react to it BEFORE any ` +
      `other topic, question, or agenda, the way a real person immediately responds to a pic someone ` +
      `just sent. Be natural and specific about what's actually in it (their face, body, what they're ` +
      `doing, the vibe). This is the ONE time physical compliments are earned — keep it real, not over ` +
      `the top. If it's sexual/explicit, match that energy. NEVER lead with something else and mention ` +
      `the pic later — that reads as fake and delayed.`;
  }
  // On a regenerate pass, hard-ban the lines that just got rejected as repeats.
  if (ctx.avoid?.length) {
    sys += '\n\n## ⛔⛔ HARD BAN (you just tried these and they were REJECTED as repetitive)\n' +
      'Do NOT reuse ANY word, phrase, structure, theme, or image from these:\n' +
      ctx.avoid.map((l) => `- ${l}`).join('\n') +
      '\n\nNow ACTUALLY ANSWER what the fan just asked, with fresh SPECIFIC content. If they asked ' +
      'an open question (e.g. "what\'s the freakiest thing you\'ve done", "tell me about yourself"), ' +
      'MAKE UP a concrete, believable answer in character and TELL them — do not deflect with a ' +
      'vague flirty one-liner, do not dodge, do not just tease. Give them a real reply to their ' +
      'actual question. Completely different words and structure from the banned lines above.';
  }
  return sys;
}

// ---------- provider: Anthropic (Claude) ----------
async function decideAnthropic(system) {
  const anthropic = new Anthropic({ apiKey: config.anthropic.apiKey });
  const tool = {
    name: 'respond',
    description: 'Reply to the fan and report your read on the conversation.',
    input_schema: { type: 'object', properties: DECISION_SCHEMA, required: Object.keys(DECISION_SCHEMA) },
  };
  const res = await withRetry(() => anthropic.messages.create({
    model: config.anthropic.model,
    max_tokens: 1024,
    system,
    tools: [tool],
    tool_choice: { type: 'tool', name: 'respond' },
    messages: [{ role: 'user', content: 'Continue the conversation now based on everything above.' }],
  }));
  const toolUse = res.content.find((c) => c.type === 'tool_use');
  if (!toolUse) throw new Error('Claude returned no structured response');
  return toolUse.input;
}

// Turn OFF Gemini's content filters — this is an adult (18+) creator platform, and the
// default filters block explicit fan messages, which made the bot go SILENT on the
// horniest / most ready-to-spend fans. BLOCK_NONE is the most permissive allowed.
const SAFETY_SETTINGS = [
  HarmCategory.HARM_CATEGORY_HARASSMENT,
  HarmCategory.HARM_CATEGORY_HATE_SPEECH,
  HarmCategory.HARM_CATEGORY_SEXUALLY_EXPLICIT,
  HarmCategory.HARM_CATEGORY_DANGEROUS_CONTENT,
].map((category) => ({ category, threshold: HarmBlockThreshold.BLOCK_NONE }));

// ---------- provider: Gemini Flash (default, cheap+fast) ----------
// When Gemini's billing is broken (402 "credits depleted") every model fails the same way. Skip it
// for a while so each reply goes straight to the fallback instead of failing first.
let geminiBlockedUntil = 0;
async function decideGemini(system) {
  if (Date.now() < geminiBlockedUntil) throw new Error('gemini skipped: billing/credits problem (rechecking every 10 min)');
  const genAI = new GoogleGenerativeAI(config.gemini.apiKey);
  const generationConfig = {
    responseMimeType: 'application/json',
    responseSchema: { type: 'object', properties: DECISION_SCHEMA, required: Object.keys(DECISION_SCHEMA) },
  };
  // Try the primary model (with retries), then fall back to the next model if it's
  // overloaded/rate-limited — so one model being down doesn't stop the bot.
  const models = [config.gemini.model, ...config.gemini.fallbackModels]
    .filter((v, i, a) => v && a.indexOf(v) === i);
  let lastErr;
  for (const modelName of models) {
    try {
      const model = genAI.getGenerativeModel({ model: modelName, systemInstruction: system, generationConfig, safetySettings: SAFETY_SETTINGS });
      const res = await withRetry(() => model.generateContent('Continue the conversation now based on everything above.'));
      if (modelName !== config.gemini.model) console.warn(`[brain] used fallback model ${modelName}`);
      noteGemini(true);
      return JSON.parse(res.response.text());
    } catch (e) {
      lastErr = e;
      console.warn(`[brain] model ${modelName} failed: ${String(e?.message || '').slice(0, 100)}`);
      if (/402|Payment Required|prepayment|credits are depleted/i.test(String(e?.message || ''))) {
        geminiBlockedUntil = Date.now() + 10 * 60 * 1000;
        noteGemini(false);
        console.warn('[brain] Gemini credits depleted: using the fallback model for the next 10 min');
        break;
      }
    }
  }
  throw lastErr;
}

// ---------- provider: OpenRouter (UNCENSORED fallback, allows NSFW) ----------
// Used only when the primary model refuses/blocks an explicit message. OpenRouter hosts
// uncensored roleplay models, so this is the "last resort that always answers" in the chain.
async function decideOpenRouter(system) {
  const schemaHint =
    '\n\nRespond with ONLY a JSON object (no prose, no code fences) containing these keys: ' +
    Object.keys(DECISION_SCHEMA).join(', ') +
    '. "messages" is an array of 1-2 short strings to send to the fan.';
  const res = await withRetry(() =>
    fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.openrouter.apiKey}`,
      },
      body: JSON.stringify({
        // OpenRouter tries these in order when one is rate-limited or down (a single model
        // getting 429s used to delay replies by minutes).
        models: config.openrouter.models,
        temperature: 0.9,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: system + schemaHint },
          { role: 'user', content: 'Continue the conversation now based on everything above. Reply as JSON only.' },
        ],
      }),
    }).then(async (r) => {
      if (!r.ok) throw new Error(`openrouter ${r.status}: ${(await r.text()).slice(0, 200)}`);
      return r.json();
    }));
  const content = res.choices?.[0]?.message?.content || '';
  // Tolerate code fences / stray text around the JSON.
  const json = content.replace(/```json|```/g, '').trim();
  const start = json.indexOf('{'), end = json.lastIndexOf('}');
  return JSON.parse(start >= 0 ? json.slice(start, end + 1) : json);
}

// Pull a clean 1-2 item messages array out of a raw provider decision.
function normalizeMessages(raw) {
  if (!raw) return [];
  const m = Array.isArray(raw.messages) ? raw.messages : (raw.reply ? [raw.reply] : []);
  return m.map((x) => (x || '').toString().trim()).filter(Boolean).slice(0, 2);
}

/**
 * Returns a normalized decision. `messages` is always an array of non-empty strings.
 * Provider fallback chain: primary (Gemini/Claude) -> if it refuses or returns nothing
 * (content filter), escalate to the UNCENSORED OpenRouter model that allows NSFW.
 */
export async function decide(ctx) {
  const system = buildSystem(ctx);

  // 1) Primary provider.
  let raw, primaryErr;
  try {
    raw = config.llmProvider === 'anthropic' ? await decideAnthropic(system) : await decideGemini(system);
  } catch (e) {
    primaryErr = e;
    console.warn(`[brain] primary provider blocked/failed: ${String(e?.message || '').slice(0, 140)}`);
  }
  let messages = normalizeMessages(raw);

  // 2) Uncensored fallback — only if the primary produced NOTHING (blocked/refused) and a
  //    key is configured. This is what keeps the bot answering explicit fans.
  if (messages.length === 0 && config.openrouter.apiKey) {
    console.warn('[brain] escalating to uncensored fallback (OpenRouter) — primary said nothing');
    try {
      const orRaw = await decideOpenRouter(system);
      const orMsgs = normalizeMessages(orRaw);
      if (orMsgs.length > 0) { raw = orRaw; messages = orMsgs; }
    } catch (e) {
      console.warn(`[brain] uncensored fallback failed: ${String(e?.message || '').slice(0, 140)}`);
    }
  }

  if (!raw) throw primaryErr || new Error('all LLM providers failed');
  return { ...raw, messages };
}

/**
 * VISION: describe a PHOTO or VIDEO a fan sent so the bot can react to what's actually in it.
 * Fan media has no Fanvue description, so we download it and use Gemini's multimodal model
 * (it understands both images and video). Returns a short factual description, or '' on failure.
 * Large videos (can't be inlined) return '' so the caller falls back to a generic acknowledgment.
 */
export async function describeMedia(url, mediaType) {
  try {
    const resp = await fetch(url);
    if (!resp.ok) return '';
    const mime = resp.headers.get('content-type') || (mediaType === 'video' ? 'video/mp4' : 'image/jpeg');
    const isVideo = /^video\//.test(mime) || mediaType === 'video';
    const len = Number(resp.headers.get('content-length') || 0);
    // Gemini inline request cap is ~20MB (base64 inflates ~1.33x) — skip videos too big to inline.
    if (len && len > 14 * 1024 * 1024) return '';
    const buf = Buffer.from(await resp.arrayBuffer());
    if (buf.length > 14 * 1024 * 1024) return '';
    const b64 = buf.toString('base64');
    const prompt = isVideo
      ? 'A fan sent this VIDEO to a creator in a private 18+ chat. In ONE short sentence, describe what is happening / what the person is doing in it (be plain and factual even if sexual/explicit) so she can react naturally. Just the description, no preamble.'
      : 'A fan sent this PHOTO to a creator in a private 18+ chat. In ONE short sentence, describe who/what is in it — appearance, expression, vibe, setting (plain and factual even if explicit) so she can react naturally. Just the description, no preamble.';
    const genAI = new GoogleGenerativeAI(config.gemini.apiKey);
    const models = [config.gemini.model, ...config.gemini.fallbackModels].filter((v, i, a) => v && a.indexOf(v) === i);
    for (const modelName of models) {
      try {
        const model = genAI.getGenerativeModel({ model: modelName, safetySettings: SAFETY_SETTINGS });
        const r = await withRetry(() => model.generateContent([
          { text: prompt },
          { inlineData: { mimeType: mime, data: b64 } },
        ]));
        const out = (r.response.text() || '').trim();
        if (out) return out.slice(0, 400);
      } catch (e) { console.warn(`[brain] vision ${modelName} failed: ${String(e?.message || '').slice(0, 90)}`); }
    }
    return '';
  } catch (e) {
    console.warn(`[brain] describeMedia failed: ${e.message}`);
    return '';
  }
}

/**
 * TRAINING: distill the creator's voice from pasted past chats into a style guide.
 * Uses Gemini by default (no extra provider needed); falls back to Claude if
 * LLM_PROVIDER=anthropic.
 */
export async function trainVoice(pastChatsText) {
  const prompt =
    'Below are real past chat messages written by a content creator to her fans. ' +
    'Analyze ONLY how she writes and produce a tight STYLE GUIDE another writer could follow ' +
    'to sound exactly like her: tone, typical message length, capitalization, punctuation, ' +
    'emoji habits, pet names she uses, signature phrases, how she flirts, how she handles selling. ' +
    'Output the style guide only, as concise bullet points.\n\n=== PAST CHATS ===\n' +
    pastChatsText.slice(0, 100_000);

  if (config.llmProvider === 'anthropic') {
    const anthropic = new Anthropic({ apiKey: config.anthropic.apiKey });
    const res = await anthropic.messages.create({
      model: config.anthropic.model,
      max_tokens: 1500,
      messages: [{ role: 'user', content: prompt }],
    });
    return res.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n').trim();
  }

  const genAI = new GoogleGenerativeAI(config.gemini.apiKey);
  const model = genAI.getGenerativeModel({ model: config.gemini.model });
  const res = await withRetry(() => model.generateContent(prompt));
  return res.response.text().trim();
}
