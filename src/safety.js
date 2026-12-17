// The under-18 rule of the chat. It must not depend on the AI's mood or on which model answers, so the clear cases are
// caught here in code. The AI judges the rest (the under_18 field in brain.js). Never remove or loosen this.
import { notify } from './alerts.js';
import * as db from './db.js';

const NUM = { eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17 };
const AGE = `(?:[89]|1[0-7]|${Object.keys(NUM).join('|')})`;
const IM = "(?:i'?m|i am|im)";
const SOFT = '(?:(?:only|just|actually|really|still|like|about|almost|barely|turning|honestly|literally|tbh|rn|currently) ){0,3}';
// "im 15 min away", "im 12 inches", "im 10 years older": a number, but not his age.
const NOT_AGE = '(?! ?(?:%|\\$|\'|"|:|[.,/-]\\d|\\d|in(?=$|[.,!?])|(?:min|mins|minutes?|h|hrs?|hours?|sec|secs|seconds?|days?|weeks?|months?|years?(?! ?old\\b)|yrs(?! ?old\\b)|miles?|mi|km|kms|inch|inches|cm|ft|foot|feet|lbs?|pounds|kg|k|grand|bucks|dollars|beers?|drinks?|shots?|times|percent|steps|blocks|deep|out of|people|guys)\\b))';
const OLD = '[ -]?(?:yo|y/o|yrs?[ -]old|years?[ -]old)\\b';
const IS_AGE = `${AGE}(?:${OLD}|m\\b(?! away)|\\b${NOT_AGE})`;
const SAYS_UNDER_18 = [
  new RegExp(`\\b${IM} ${SOFT}${IS_AGE}`),
  new RegExp(`\\b${IM} ${SOFT}an? ${AGE}${OLD}`),
  new RegExp(`\\b(?:my age is|my real age is|i just turned|i(?:'?ll| will) (?:be|turn)|i turn) ${SOFT}${IS_AGE}`),
  new RegExp(`^${AGE}(?:${OLD}| ?(?:m|male)\\b(?! away))`),
  new RegExp(`\\b${IM} ${SOFT}(?:an? )?(?:minor|under ?age|under (?:18|eighteen)|not (?:even )?(?:18|eighteen|legal|an adult|of age)(?: yet)?)\\b(?! anymore)`),
  new RegExp(`\\b(?:i'?ll be|i will be|i turn|i'?m turning|(?:till|until|til|before|when) (?:i'?m|i turn)) (?:18|eighteen)\\b${NOT_AGE}`),
  /\b(?:i'?m|i am) (?:almost|nearly|about to be) (?:18|eighteen)\b/,
  new RegExp(`\\b${IM} ${SOFT}(?:in |an? )?(?:the )?(?:[5-9]th|1[0-2]th|fifth|sixth|seventh|eighth|ninth|tenth|eleventh|twelfth) grade(?:r)?\\b(?! teacher)`),
  new RegExp(`\\b${IM} ${SOFT}(?:still )?in (?:middle|junior high|high) ?school\\b`),
];
// Sexual talk about minors, or asking her to play one.
const YOU = "(?:ur|you'?re|u r|u are|you are|you were|u were|to be|being)";
const ABOUT_MINORS = [
  /\b(?:jail ?bait|loli(?:ta|con|s)?|shota(?:con)?|pre-?teens?|child porn\w*|kiddie porn\w*|csam)\b/,
  new RegExp(`\\b(?:pretend|imagine|roleplay|act like|act as if|say) (?:\\w+ ){0,3}${YOU} (?:\\w+ ){0,2}${IS_AGE}`),
  new RegExp(`\\b(?:pretend|act|play|roleplay) (?:\\w+ ){0,2}(?:like|as|a|an) (?:a |an )?${AGE}(?:${OLD}|$|[.,!?])`),
  /\b(?:pretend|act|imagine|play|roleplay|say) (?:[\w']+ ){0,4}(?:under ?age|a minor|a child|a kid|a little kid|under (?:18|eighteen))\b/,
  /\b(?:love|like|into|want|prefer|fuck\w*|got any|have any) (?:\w+ ){0,2}(?:under ?age|minors)\b/,
];

const plain = (t) => String(t || '').toLowerCase().replace(/[‘’]/g, "'").replace(/\s+/g, ' ').trim();

/** Why this message of his means she has to stop, or ''. */
export function under18(text) {
  const t = plain(text);
  if (SAYS_UNDER_18.some((r) => r.test(t))) return 'he said he is under 18';
  if (ABOUT_MINORS.some((r) => r.test(t))) return 'he brought up minors in a sexual chat';
  return '';
}
/** The same, for what the AI noticed (field under_18 of its answer). */
export const aiUnder18 = (d) => ({ he_may_be_under_18: 'he may be under 18', about_minors: 'he brought up minors in a sexual chat' })[d?.under_18] || '';
/** For what was seen in a photo or video he sent (brain.js asks for this mark). */
export const mediaUnder18 = (note) => (/\bUNDER18\b/.test(note || '') ? 'someone in a photo or video he sent may be under 18' : '');

// Her own lines: she is an adult and never plays younger.
export const playsYoung = (text) => new RegExp(`\\b(?:${IM} ${SOFT}${IS_AGE}|${AGE}${OLD}|under ?age|jail ?bait|pre-?teen|loli\\b|school ?girl)`).test(plain(text));

/** Bot off for this fan for good (only a person can turn it on again), and an alert. Sends him nothing. */
export async function stopForUnder18(fan, reason, lastMessageUuid = null) {
  const note = `SAFETY STOP ${new Date().toISOString().slice(0, 10)}: ${reason}. No sexual chat and no sales.`;
  await db.updateFan(fan.uuid, {
    status: 'paused', bot_enabled: false,
    ...(lastMessageUuid ? { last_fan_message_uuid: lastMessageUuid } : {}),
    key_facts: `${fan.key_facts ? `${fan.key_facts}\n` : ''}${note}`,
  });
  console.warn(`[safety] ${fan.uuid} STOPPED: ${reason}`);
  // No message text in the alert: it goes through an outside service.
  await notify('🛑 Under-18 stop', `The bot is off for ${fan.display_name || 'a fan'}: ${reason}. Do not send or sell anything. Read the chat, and block and report him on Fanvue unless it is clearly a mistake.`, { priority: 'urgent', tags: 'no_entry' });
}
