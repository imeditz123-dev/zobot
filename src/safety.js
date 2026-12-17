// The one under-18 rule of the chat: as soon as he says or hints that he is under 18, the bot stops for good.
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

const plain = (t) => String(t || '').toLowerCase().replace(/[‘’]/g, "'").replace(/\s+/g, ' ').trim();

/** Why this message of his means she has to stop, or ''. */
export function under18(text) {
  return SAYS_UNDER_18.some((r) => r.test(plain(text))) ? 'he said he is under 18' : '';
}
/** The same, for what the AI noticed (field under_18 of its answer). */
export const aiUnder18 = (d) => (d?.under_18 ? 'he said he is under 18' : '');

/** Bot off for this fan for good (only a person can turn it on again), and an alert. Sends him nothing. */
export async function stopForUnder18(fan, reason, lastMessageUuid = null) {
  const note = `SAFETY STOP ${new Date().toISOString().slice(0, 10)}: ${reason}. No reply while he is under 18.`;
  await db.updateFan(fan.uuid, {
    status: 'paused', bot_enabled: false,
    ...(lastMessageUuid ? { last_fan_message_uuid: lastMessageUuid } : {}),
    key_facts: `${fan.key_facts ? `${fan.key_facts}\n` : ''}${note}`,
  });
  console.warn(`[safety] ${fan.uuid} STOPPED: ${reason}`);
  // No message text in the alert: it goes through an outside service.
  await notify('🛑 Under-18 stop', `The bot is off for ${fan.display_name || 'a fan'}: ${reason}. Read the chat, and block and report him on Fanvue unless it is clearly a mistake.`, { priority: 'urgent', tags: 'no_entry' });
}
