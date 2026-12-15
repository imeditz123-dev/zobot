// Emoji handling — the model is told to be sparing, and this is a hard backstop
// so the toggle is reliable regardless of what the model does.

const EMOJI_RE = /(\p{Extended_Pictographic}|‍|️|[\u{1F1E6}-\u{1F1FF}])/gu;
// Text emoticons the model loves to spam on EVERY line — ;) :) :( :D :P <3 etc. These are NOT
// unicode emoji, so the emoji limiter used to ignore them entirely (why ";)" was everywhere).
const EMOTICON_RE = /[:;=]-?[)(dpDP]+|<3+/g;
// A "decoration" = an emoji OR an emoticon. The pacing policy limits both together.
const DECOR_RE = /(\p{Extended_Pictographic}|‍|️|[\u{1F1E6}-\u{1F1FF}])|[:;=]-?[)(dpDP]+|<3+/gu;

export function stripEmojis(text) {
  return (text || '')
    .replace(EMOJI_RE, '')
    .replace(EMOTICON_RE, '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\s+([,.!?])/g, '$1')
    .trim();
}

// --- Anti-repetition (deterministic backstop) ---
function normalizeForCompare(s) {
  return (s || '').toLowerCase().replace(EMOJI_RE, '').replace(/[^a-z0-9\s]/g, '').replace(/\s+/g, ' ').trim();
}
// Common words that don't make a phrase distinctive (so we key on real content words).
const STOP = new Set(('a an the you your ur youre youll youd u i im me my we so if it its is are was be been to of on in and or but for with that this these those what when where why how huh tho rly rlly really just like get got too even about yall lol lmao lmaoo haha hahaha omg omgg aww awww hey heyy yeah nah ok okay do does did will would can could not no yes at as up out here there then now gonna wanna bett bet think').split(' '));
// Distinctive multi-word "motifs" (e.g. "cherry red", "pretty face"). Single words do not count: banning every longer word
// she used in the last 10 messages blocked real answers ("unlock", "posted") and let empty ones through.
function motifs(s) {
  const w = normalizeForCompare(s).split(' ').filter(Boolean);
  const sig = w.filter((x) => x.length > 2 && !STOP.has(x));
  const out = new Set();
  for (let i = 0; i < sig.length - 1; i++) out.add(sig[i] + ' ' + sig[i + 1]); // content bigrams
  return out;
}
// First "real" word + whether it ends in a question — catches structural crutches like
// "lmaoo <X> chrisss?" repeated over and over.
function shape(s) {
  const w = normalizeForCompare(s).split(' ').filter(Boolean);
  return { first: w[0] || '', endsQ: /\?\s*$/.test((s || '').trim()) };
}
// Is `candidate` the same as — or the same MOTIF/STRUCTURE as — something already said?
export function isTooSimilar(candidate, priors) {
  const a = normalizeForCompare(candidate);
  if (a.length < 6) return false;
  const aw = new Set(a.split(' ').filter(Boolean));
  const am = motifs(candidate);
  const ash = shape(candidate);
  for (const [i, p] of (priors || []).entries()) {
    const b = normalizeForCompare(p);
    if (!b) continue;
    if (a === b) return true;
    if (a.length > 15 && (b.includes(a) || a.includes(b))) return true;
    const bw = new Set(b.split(' ').filter(Boolean));
    const inter = [...aw].filter((w) => bw.has(w)).length;
    const uni = new Set([...aw, ...bw]).size;
    if (uni > 0 && inter / uni > 0.5) return true; // >50% word overlap = a repeat
    // Shared distinctive motif ("cherry red", "pretty face", "burning up") = fixation repeat.
    const bm = motifs(p);
    const shared = [...am].filter((ph) => bm.has(ph)).length;
    if (shared >= 2 || (shared && shared / am.size >= 0.5)) return true;
    // Same crutch template: same opener word AND both end in a question ("lmaoo …?" x N).
    const bsh = shape(p);
    if (i < 3 && ash.endsQ && bsh.endsQ && ash.first && ash.first === bsh.first) return true;
  }
  return false;
}

// Tone down over-dramatic texting: collapse extreme letter-stretching ("ageeee" -> "agee",
// "reallyyy" -> "really"... 3+ identical letters become 2) and multiple !!! / ??? to one. Keeps a
// casual "heyy"/"soo" feel while killing the theatrical drama.
export function tameElongation(text) {
  return (text || '')
    .replace(/([a-zA-Z])\1{2,}/g, '$1$1')
    .replace(/!{2,}/g, '!')
    .replace(/\?{2,}/g, '?')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

// Does this message CLAIM to have sent/attached content (when the system isn't actually sending
// any), or use bot-sounding / wrong-platform words ("freebie", "dms")? The bot kept saying "i just
// sent u a freebie" / "check your dms" while nothing went out — hard-block it.
export function claimsSentContent(text) {
  const t = (text || '').toLowerCase();
  return /\b(i (just )?sent (u|you|ya|that|it)|just sent (u|you|ya|that|it)|check (ur|your|the) dms?|in (ur|your) dms?|sent (u|you|ya) (a|somethin|something|somthin|a lil|the|that|it)|here(’|')?s? (a )?(lil|little) (sum|something|somethin|gift|freebie|treat)|i got (u|you) (somethin|something|a lil|a little))\b/.test(t)
    || /\bdms?\b/.test(t)        // Fanvue has no DMs — everything is in this chat
    || /\bfreebie\b/.test(t);    // sounds like a bot
}

// Is the whole message just a bare greeting ("hey", "heyy nick", "whats good")? These only make
// sense as an opener — mid-conversation they mean the model deflected/glitched, so drop them.
export function isBareGreeting(text) {
  const t = (text || '').toLowerCase().replace(/[^a-z\s]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!t || t.split(' ').length > 3) return false;
  return /^(hey+|hi+|hello+|yo+|heya|hiya|sup|wsp|wassup|whats good|whats up|what up|wyd|hey there)( \w+)?$/.test(t);
}

// Roleplay emotes the bot must never text ("smirk", "*bites lip*", "giggles"). Real people
// don't narrate their actions in a text.
const ACTION_RE = /\b(smirks?|smirking|giggles?|giggling|winks?|winking|blushes?|blushing|bites?\s+(?:my|her)?\s*lips?|licks?\s+(?:my|her)?\s*lips?|moans?|moaning|purrs?|grins?|smiles?|smiling|shrugs?|laughs?|leans?\s+in|whispers?|pouts?|twirls?)\b/gi;
// Remove *asterisk actions* from a message.
export function stripRoleplay(text) {
  return (text || '').replace(/\*[^*]*\*/g, ' ').replace(/\s{2,}/g, ' ').replace(/\s+([,.!?])/g, '$1').trim();
}
// Is the WHOLE message just a bare roleplay emote (e.g. "smirk", "bites lip", "giggles")?
export function isBareAction(text) {
  const t = (text || '').toLowerCase().replace(/[^a-z\s]/g, ' ').replace(/\s{2,}/g, ' ').trim();
  if (!t) return false;
  if (t.split(' ').length > 3) return false; // long messages are real replies, leave them
  ACTION_RE.lastIndex = 0;
  if (!ACTION_RE.test(t)) return false; // no emote at all
  ACTION_RE.lastIndex = 0;
  const remainder = t.replace(ACTION_RE, '').replace(/\b(and|then|she|he|i|a|the|softly|slowly)\b/g, '').trim();
  return remainder.length <= 3; // basically nothing but the emote(s) left
}

// Does this message try to hand over off-platform contact (socials / number)? Hard-blocked so
// the bot can never move a fan off Fanvue (they do this to dodge the subscription renewal).
export function offersOffPlatform(text) {
  const t = (text || '').toLowerCase();
  const platform = 'insta|ig|snap|snapchat|instagram|kik|telegram|whatsapp|discord|onlyfans';
  return new RegExp(`\\b(add me on|follow me on|dm me on|hit me up on|find me on|message me on|my (${platform}|number|socials|other page)|heres my|here is my|text me at|my \\w+ is @)\\b`).test(t)
    || new RegExp(`\\b(talk|chat|move|switch|go|come|meet|hmu|dm|message)\\s+(to |on |over on |over to |me on )?(${platform})\\b`).test(t)
    || /@[a-z0-9._]{3,}/.test(t)
    || /\b\d{3}[-.\s]?\d{3}[-.\s]?\d{4}\b/.test(t)
    || /\b(yeah|ok|sure|fine),? (add|follow|dm|hmu|message) me\b/.test(t);
}

// Is this message ABOUT being a bot / AI / real person? Used both to detect a fan accusation
// and to stop the bot from randomly bringing up "you think im a bot" when nobody asked.
export function mentionsBotTopic(text) {
  return /\b(a bot|is this a bot|u a bot|ur a bot|youre a bot|you're a bot|chat ?bot|chat box|automated|auto.?reply|a\.?i\.?|\bai\b|robot|real person|are u real|are you real|is this real|talking to a real|is this a person)\b/i.test(text || '');
}

// Does this message ask the fan for their name? Used to BLOCK the bot from re-asking a name
// it already knows (a classic "you're a bot" giveaway).
export function asksForName(text) {
  const t = (text || '').toLowerCase();
  return /\b(what'?s|whats|wats|wut'?s)\s+(ur|your|yo|u)\s+name\b/.test(t)
    || /\bwhat.?s? ?(ur|your) name\b/.test(t)
    || /\b(can|could) i (get|kno|know|have) (ur|your) name\b/.test(t)
    || /\b(tell|lemme kno|whats) ?(me )?(ur|your) name\b/.test(t)
    || /\byour name\s*\??\s*$/.test(t.trim())
    || /\bwhat (do|should) i call (u|you)\b/.test(t);
}

// Remove the fan's name from a message (used when the PREVIOUS bot message already used it,
// so the name never appears in back-to-back messages).
export function stripName(text, name) {
  if (!text || !name || name.toLowerCase() === 'unknown') return text;
  const n = name.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return (text || '')
    .replace(new RegExp(`[,\\s]*\\b${n}\\w*\\b[!?.]*`, 'gi'), '') // matches chris / chrisss + punctuation
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+([,.!?])/g, '$1')
    .trim();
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

// Keep only the FIRST decoration (emoji OR emoticon) in the text, strip the rest.
export function keepOneEmoji(text) {
  let kept = false;
  return (text || '')
    .replace(DECOR_RE, (m) => { if (!kept) { kept = true; return m; } return ''; })
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\s+([,.!?])/g, '$1')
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
    const hasDecor = DECOR_RE.test(m); DECOR_RE.lastIndex = 0;
    if (hasDecor && c >= freq) { c = 0; return keepOneEmoji(m); }
    return stripEmojis(m);
  });
  return { messages: out, counter: c };
}
