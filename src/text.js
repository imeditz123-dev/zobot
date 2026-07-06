// Emoji handling — the model is told to be sparing, and this is a hard backstop
// so the toggle is reliable regardless of what the model does.

const EMOJI_RE = /(\p{Extended_Pictographic}|‍|️|[\u{1F1E6}-\u{1F1FF}])/gu;

export function stripEmojis(text) {
  return (text || '')
    .replace(EMOJI_RE, '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\s+([,.!?])/g, '$1')
    .trim();
}

// --- Anti-repetition (deterministic backstop) ---
function normalizeForCompare(s) {
  return (s || '').toLowerCase().replace(EMOJI_RE, '').replace(/[^a-z0-9\s]/g, '').replace(/\s+/g, ' ').trim();
}
// Is `candidate` basically the same as something the bot already said (`priors`)?
export function isTooSimilar(candidate, priors) {
  const a = normalizeForCompare(candidate);
  if (a.length < 6) return false;
  const aw = new Set(a.split(' ').filter(Boolean));
  for (const p of priors || []) {
    const b = normalizeForCompare(p);
    if (!b) continue;
    if (a === b) return true;
    if (a.length > 15 && (b.includes(a) || a.includes(b))) return true;
    const bw = new Set(b.split(' ').filter(Boolean));
    const inter = [...aw].filter((w) => bw.has(w)).length;
    const uni = new Set([...aw, ...bw]).size;
    if (uni > 0 && inter / uni > 0.55) return true; // >55% word overlap = a repeat
  }
  return false;
}

// Split newline-separated lines into separate messages so each gets its own typing
// delay (models often cram two texts into one message with a line break).
export function splitIntoMessages(messages, max = 3) {
  const out = [];
  for (const m of messages || []) {
    for (const part of String(m || '').split(/\n+/)) {
      const t = part.trim();
      if (t) out.push(t);
    }
  }
  return out.slice(0, max);
}

// Keep only the FIRST emoji in the text, strip the rest.
export function keepOneEmoji(text) {
  let kept = false;
  return (text || '')
    .replace(EMOJI_RE, (m) => { if (!kept) { kept = true; return m; } return ''; })
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

/**
 * Enforce ~1-in-N emoji frequency. Each message has a 1/frequency chance of being
 * "allowed" an emoji (and even then only ONE); otherwise all emojis are stripped.
 * frequency<=1 means "always allow (one)".
 */
export function applyEmojiPolicy(messages, frequency = 10) {
  const freq = Math.max(1, Number(frequency) || 1);
  return messages.map((m) => (Math.random() < 1 / freq ? keepOneEmoji(m) : stripEmojis(m)));
}

/**
 * STATEFUL emoji policy — guarantees exact pacing: an emoji may appear only once
 * every `frequency` bot messages (counter carries across replies), so emojis can
 * never appear in consecutive messages. Returns the filtered messages + new counter.
 */
export function applyEmojiPolicyStateful(messages, frequency = 10, counter = 0) {
  const freq = Math.max(1, Number(frequency) || 1);
  let c = Number(counter) || 0;
  const out = messages.map((m) => {
    c += 1;
    const hasEmoji = EMOJI_RE.test(m); EMOJI_RE.lastIndex = 0;
    if (hasEmoji && c >= freq) { c = 0; return keepOneEmoji(m); }
    return stripEmojis(m);
  });
  return { messages: out, counter: c };
}
