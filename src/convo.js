// The rules of a good chat that should not depend on the AI's mood:
//   - what she can really give him right now (so a tease always has something behind it)
//   - catching brush-offs ("prove it", "you wish") and promises with nothing attached, before they go out

// ---------------------------------------------------------------- what he wants
/** Is he asking to see something? (The AI also judges this, this catches the clear ones.) */
export function asksForContent(text) {
  const t = (text || '').toLowerCase().replace(/’/g, "'");
  if (/\b(address|number|insta(gram)?|snap(chat)?|location)\b/.test(t)) return false;
  return /\b(send|show)( \w+){0,2} (some|more|something|sumn|anything|one|a (pic|vid|photo|video|lil)|pics?|pictures?|photos?|vids?|videos?|nudes?|ur|your|that|those|it|me|the (whole )?(show|rest))\b/.test(t)
    || /\b(lemme|let me|wanna|want to|need to|can i|could i|love to) (just )?see (u|you|ur|your|that|those|them|it|more|some|what)\b/.test(t)
    || /\b(got|have|any) (any |some |more )+(pics?|pictures?|vids?|videos?|photos?|nudes?|content)\b/.test(t)
    || /^(more|send it|show me|send more|show me more|another one)[.!?\s]*$/.test(t.trim());
}

/** She lost him, or he is annoyed: clear that up before anything else. */
export function lostHim(text) {
  return /\?\?+|\b(making (any |no )?sense|what (do|did) (u|you) mean|what are (u|you) (talking|on) about|did ?n'?t answer|(don'?t|do not) even know what|too many games|playing games|answer (me|my|the))\b/i.test((text || '').replace(/’/g, "'"));
}
// Talking down to him is only for men who show they like it.
const DOWN = /\b(goo+d+ (lil |little )?boy+|mommy|pathetic|beneath me|(know|remember) (ur|your) place|(lil|little|tiny) (dick|cock|thing|brain)|watch (ur|your) tone|on (ur|your) knees|who owns (u|you))\b/i;
const LIKES_IT = /\b(mommy|mistress|goddess|worship|obey|serve (u|you)|humiliat\w*|degrade|cuck\w*|bbc|beta|own me|ur slave|your slave|good boy|pathetic|not worthy|(my|a) (small|little|tiny) (dick|cock))\b/i;
/** Only HIS words count. The AI's own notes about him once turned "i'll do what it takes" into "submissive" and it ran with it. */
export const likesBeingBelow = (history) => (history || []).some((m) => m.role === 'fan' && LIKES_IT.test(m.content || ''));

/** He just finished, or he is leaving: a moment to be sweet, not to sell. */
export function windingDown(text) {
  return /\b(i|i've|ive) (just |already |finally )?(came|nutted|finished|busted)\b|\b(good ?night|gn|gtg|gotta go|going to (bed|sleep)|bye|talk (later|tmrw|tomorrow))\b/i.test((text || '').replace(/’/g, "'"));
}

// ---------------------------------------------------------------- what she must not say
// Lines that answer nothing. He says something real and gets pushed away.
const BRUSH_OFF = new RegExp(`\\b(${[
  'prove (it|that|urself|yourself|me)', "has ?n'?t proven", 'talk is (\\w+ )?(cheap|easy|all)', 'actions? speaks?', 'words are (easy|cheap)', '(just|all|full of|lot of|lots of) talk', 'big talk(er)?', 'talk(in|ing)? (a )?(big|lot)',
  'keep (on )?(dream|tell|talk|say)(in|ing)?', '(u|you) wish', 'in (ur|your) dreams', 'bold (words?|claim|of)', '(gotta|have to|need to|gonna have to|hafta) earn', 'earn(ing)? it',
  '(u|you) first', 'keep(ing)? (u|you) waiting', 'send what', '(do|send|show) it then', 'show me then', 'then (show me|do it|prove)', 'make me believe', 'see what (u|you)(\'?ve)? got', '(show|showing) me what (u|you)(\'?ve)? got', 'sure (u|you) are', 'give me a reason', '(ask|beg) (me )?(nice|real nice|nicely)', 'back (it|that|all that|up)( all)?( that)?( talk)?( up)?', '(im|i\'m) waiting?', 'got noth(in|ing) to say', 'instead of just (talk|typ)(in|ing)?( about it)?', 'enlighten me', '(u|you) crack me up', 'told (u|you) so', 'pull up',
].join('|')})\\b`, 'i');
// Fine once in a long while, a tic when repeated.
const WORN_OUT = [/\b(can|could|couldn'?t|think|sure) (u|you|ya) (can |could |even )*(really |actually )?handle\b|\bhandle (all )?(me+|this+|that|dat|it)\b/i, /\bwe'?ll see\b/i, /\bhuh\b[\s?!.]*$/i];
// Doubting his stamina ("bet u wont last") and "bet ..." lines: funny once, exhausting as a habit.
const TICS = [[/\b(wont|won't|couldn'?t|cant|can't|barely|if (u|you)|(u|you)'?d|would(n'?t)?|even|long (u|you)) (\w+ ){0,3}(last|survive|keep up|fold)\b|\b(two|five|ten|thirty|\d+|a) (seconds?|minutes?)\b|\bout of breath\b|\btoo fast\b|\bbeg(ging)?\b/i, 14], [/\bbet\b/i, 6]];
const POINTS_SOMEWHERE = /\b(page|posts?|posted|feed|unlock|open (it|that|the|what))\b/i;
const PROMISE = [
  /\b(want|wanna|should|do (u|you) want|would (u|you) like) (me |i |u |you )?(to )?(\w+ ){0,2}(turn around|show|send|strip|bend over|record|film|spoil|take (it|this|these|my|everything))/i,
  /\b(i'?ll|i will|lemme|let me|i'?m gonna|i'?m about to|i'?m boutta|gonna|maybe i|i might|i could) (\w+ ){0,3}(show|send|record|film|turn around|strip|take (it|this|these|my|everything) off)/i,
  /\b(look at (this|what|it)|wait (till|til|until) (u|you) see|see for (urself|yourself)|here (u|you) go|this (one|vid|pic) (is|for))\b/i,
  /\b(hold on|hang on|one sec|(give|gimme) (me )?a (sec|min|minute)|wait for it|be patient|patience|good things take|soon enough|maybe i (will|should)|coming (right )?up)\b/i,
  /\b(want|wanna) (to )?see (more|me|it|them|what|how|something)\b.*\?/i,
];
/** Does this line offer or promise to show him something in this chat? */
export const promisesContent = (text) => !POINTS_SOMEWHERE.test(text || '') && PROMISE.some((r) => r.test(text || ''));

/** Why this line should not go out, or ''. before: her earlier lines, newest first. sending: a photo or video goes out right after it. */
export function problemWith(text, { before = [], sending = false, below = false } = {}) {
  const t = (text || '').replace(/’/g, "'");
  if (/\b(i (cannot|can't|am unable to|am not able to) (engage|provide|help|assist|continue|discuss)|as an ai|explicit (material|content)|language model|another topic)\b/i.test(t)) return 'that is not her talking';
  if (BRUSH_OFF.test(t)) return 'it brushes him off instead of answering him';
  if (!below && DOWN.test(t)) return 'he never showed that he likes being talked down to, he wants to feel wanted';
  if (WORN_OUT.some((r) => r.test(t) && before.slice(0, 40).some((b) => r.test(b)))) return 'you already used that phrase in this chat';
  if (TICS.some(([r, n]) => r.test(t) && before.slice(0, n).some((b) => r.test(b)))) return 'that joke or opener (doubting his stamina, "bet ...") was just used, drop it and show that you want him';
  if (/\bnothing (is |else )?(ready|to send)|\b(cant|can't|cannot) send\b/i.test(t)) return 'she never talks about what can or cannot be sent';
  if (!sending && promisesContent(t)) return 'it offers or promises to show him something, but nothing is attached to this message';
  if (/\b(ppv|pay.?per.?view|bundles?)\b/i.test(t)) return 'it uses a word she never uses (ppv, bundle)';
  return '';
}

const FILLER = /^(ha(ha)+|lo+l|lma+o+|m+h*m*|aw+|oh|omg+|fu*c+k+|damn+|tru+e*)\b[\s,.!]*(?=\S)/i;
/** "haha ..." again and again: drop the opener when one of her last two lines already started that way. */
export function dropFiller(text, before = []) {
  if (!FILLER.test(text) || !before.slice(0, 2).some((b) => FILLER.test(b))) return text;
  const rest = text.replace(FILLER, '').trim();
  return rest.split(/\s+/).length >= 2 ? rest : text;
}

// ---------------------------------------------------------------- what she can give him
const money = (c) => (c > 0 ? `$${(c / 100).toFixed(2)}` : 'free');
/** "1 video, 1 photo: ..." from the vault descriptions, so she only teases what is really in it. notes: Map uuid -> { title, media_type, description } */
export function whatsInside(step, notes = new Map()) {
  const media = (step?.media_uuids || []).map((u) => notes.get(u)).filter(Boolean);
  if (!media.length) return '';
  const n = (t) => media.filter((m) => (m.media_type === 'video') === t).length;
  const count = [n(true) && `${n(true)} video${n(true) > 1 ? 's' : ''}`, n(false) && `${n(false)} photo${n(false) > 1 ? 's' : ''}`].filter(Boolean).join(' and ');
  return `${count}. ${media.slice(0, 2).map((m) => `"${m.title || m.media_type}": ${String(m.description || '').replace(/\s+/g, ' ').slice(0, 220)}`).join(' / ')}`;
}

// Her trained profile is made from old chats and tells the AI to question every fan all the time ("can u handle me", "prove
// yourself worthy"). As a standing order that is what made the chat go in circles, so those lines stay out of the instructions.
const STANDING_DARE = /with beta\/cuckold|challenging fan|maintaining control|constantly questions|can you handle all|nut in less than|prove themselves|how she handles rudeness|reaction to silence|reaction to purchase or decline/i;
export const calmProfile = (text) => String(text || '').split('\n').filter((l) => !STANDING_DARE.test(l)).join('\n')
  .replace(/, and sexually dominant\. Often challenges the fan's sexual prowess\. Can be demanding or teasing\./gi, ' and warm. Teasing, never demanding.').replace(/ but quickly pivots to turn them into a sexual challenge or reinforce her own desirability[^\n]*/gi, ' and gives one back.')
  .replace(/ but redirects the conversation to her sexual prowess or challenging the fan[^\n]*/gi, ' and gives one back.');

const PET = /[\s,]*\b(daddy|papi|bab(y+|e+)|bby|luv|lovee?)\b(?=\s*($|[.!?;:,<)]|\p{Extended_Pictographic}))/iu;
/** A pet name in every line sounds like a bot: leave it out when one of her last two lines had one. */
export const easePetNames = (text, before = []) => {
  if (!before.slice(0, 2).some((b) => PET.test(b))) return text;
  const rest = text.replace(PET, '').trim();
  return rest.split(/\s+/).length >= 2 ? rest : text;
};

/**
 * The "what you can give him right now" part of the instructions.
 * state: 'rest' (he is done or leaving) | 'ready' | 'early' (ready, but he is not warm yet) | 'fresh' (he got one a moment ago) | 'locked' | 'break' | 'none'. asking: he just asked to see something.
 */
export function offerBlock({ state, step, inside = '', asking = false, isNew = false }) {
  const page = 'your page. You have posts there he can unlock';
  if (state === 'rest') return 'Nothing now. He just finished or is leaving, so do not send, offer or sell anything. Be sweet with him and make him want to come back.';
  if (state === 'fresh') return 'Nothing new this very moment: he got the last one only a moment ago, so stay with that one. Let him enjoy it, react to what he says about it, tell him what you like about him seeing it, and build the next want. Do not offer the next one yet and do not send him to your page.';
  if (state === 'ready' || state === 'early') {
    const what = `READY: ${money(step.price_cents)}${step.price_cents > 0 ? ' to unlock' : ', a gift'}. ${inside ? `What is in it: ${inside}` : `It is about: "${step.teaser || ''}".`} The app adds its own caption to it, so do not write a caption: just answer him in a way that leads into it.${step.notes ? ` Note: ${step.notes}` : ''}`;
    if (asking) return `${what}\nHE IS ASKING TO SEE MORE: set offer_next_ppv to true now and lead into it from his exact words. Do not make him wait or beg, do not announce it like a menu, and make him feel this one is worth it.`;
    if (state === 'early') return `${what}\nHe is not there yet. Do not bring it up or hint at it. First make the chat good and build a little tension. The moment he asks to see something, send it.`;
    return `${what}\nSend it (offer_next_ppv true) as soon as the mood is flirty or hot. Tie the lead-in to the thing he just said so it feels like the natural next beat, then make him want to open it right now. If you two are talking about normal things, heat it up first, do not settle there.`;
  }
  if (state === 'locked') return `LOCKED: you already sent him "${step.teaser || 'one'}" (${money(step.price_cents)}) and he has not opened it.${inside ? ` What is in it: ${inside}` : ''} Nothing else can be sent.
${asking ? 'He is asking to see more: that one is your answer. Use his words, make him curious about exactly what is in it and tell him to open it now. Make him feel he is missing out.' : 'Mention it when the mood fits, unless you did so in your last few messages. Tease what is inside, no begging.'}`;
  if (state === 'break') return asking
    ? `Nothing new can be sent right now. He did not want to pay earlier but is asking again: be sweet about it and tell him the one you sent is still there for him, or ${page}. Say it once, easy, no pressure.`
    : `Nothing. He was not up for buying, so do not bring up anything paid. ${isNew ? 'He is new here: just be fun, easy company and get to know him.' : 'Be a little softer and sweeter than usual and just enjoy the chat.'}`;
  return `Nothing can be sent in this chat right now, so never offer to show or send something. What you DO have: ${page}.${asking ? ' He is asking to see more: send him there, tied to what he asked for.' : ' Bring it up only when he wants to see something.'}`;
}
