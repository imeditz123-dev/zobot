import { GoogleGenerativeAI } from '@google/generative-ai';
import Anthropic from '@anthropic-ai/sdk';
import { config } from './config.js';
import { db } from './db.js';
import * as store from './db.js';

// ============================================================
// TRAINING ANALYSIS
// Scrapes your synced outgoing messages (role='creator') and distills
// a structured profile: writing style, personality, interests,
// behavioral rules, signature phrases, selling style.
// The profile is saved as a DRAFT (training_profile) for you to review
// and edit in the dashboard before clicking "Train bot".
// ============================================================

const PROFILE_SECTIONS = {
  writing_style:
    'Exactly how she types: casing (e.g. all lowercase), message length, punctuation habits, emoji usage and which emojis, abbreviations, typos she keeps, how she greets and signs off.',
  personality:
    'Her personality in chats: tone, energy, flirtiness level, humor, how affectionate she is, how she handles compliments and rudeness.',
  interests:
    'Things she says she loves or does: hobbies, travel, food, shows, lifestyle details she brings up.',
  behavioral_rules:
    'Repeatable strategies and rules she follows in conversation. E.g. how she handles the "where do you live" question (does she let the fan answer first, then claim somewhere nearby?), how she dodges meetups, how she handles personal questions, when she gets flirty vs keeps it friendly.',
  signature_phrases:
    'Pet names, recurring phrases, openers and reactions she uses word-for-word, with examples.',
  selling_style:
    'How she brings up paid content: how direct, what teasing language, how she prices/justifies, how she reacts to a purchase or a decline.',
};

async function generateJSON(prompt, schemaProps) {
  if (config.llmProvider === 'anthropic' && config.anthropic.apiKey) {
    const anthropic = new Anthropic({ apiKey: config.anthropic.apiKey });
    const res = await anthropic.messages.create({
      model: config.anthropic.model,
      max_tokens: 3000,
      tools: [{
        name: 'profile',
        description: 'Structured analysis output.',
        input_schema: { type: 'object', properties: schemaProps, required: Object.keys(schemaProps) },
      }],
      tool_choice: { type: 'tool', name: 'profile' },
      messages: [{ role: 'user', content: prompt }],
    });
    const tu = res.content.find((c) => c.type === 'tool_use');
    return tu.input;
  }
  const genAI = new GoogleGenerativeAI(config.gemini.apiKey);
  const model = genAI.getGenerativeModel({
    model: config.gemini.model,
    generationConfig: {
      responseMimeType: 'application/json',
      responseSchema: { type: 'object', properties: schemaProps, required: Object.keys(schemaProps) },
    },
  });
  const res = await model.generateContent(prompt);
  return JSON.parse(res.response.text());
}

/** Analyze synced creator messages -> draft profile sections. */
export async function analyzeVoice() {
  // Pull your outgoing messages (skip empty/media-only ones).
  const { data, error } = await db
    .from('messages')
    .select('content, created_at')
    .eq('role', 'creator')
    .neq('content', '')
    .order('created_at', { ascending: false })
    .limit(2000);
  if (error) throw error;
  const texts = (data || []).map((m) => m.content).filter(Boolean);
  if (texts.length < 5) {
    throw new Error(`Only ${texts.length} of your sent messages are synced — click "Sync messages" first.`);
  }

  const sample = texts.join('\n---\n').slice(0, 150_000);
  const schemaProps = Object.fromEntries(
    Object.entries(PROFILE_SECTIONS).map(([k, desc]) => [k, { type: 'string', description: desc }])
  );

  const prompt =
    'Below are real chat messages a content creator sent to her fans on Fanvue (separated by ---). ' +
    'Study them closely and produce a detailed profile of how she communicates. ' +
    'Every section must be concrete and grounded in the actual messages — quote examples. ' +
    'Write each section as concise bullet points another writer could follow to impersonate her perfectly. ' +
    'If the messages do not show something, say what is unknown rather than inventing it.\n\n' +
    Object.entries(PROFILE_SECTIONS).map(([k, d]) => `SECTION ${k}: ${d}`).join('\n') +
    '\n\n=== HER MESSAGES ===\n' + sample;

  const profile = await generateJSON(prompt, schemaProps);
  profile._analyzed_at = new Date().toISOString();
  profile._message_count = texts.length;
  await store.updateSettings({ training_profile: profile });
  return profile;
}

/** Apply the (possibly edited) profile: compose persona/style_guide/facts and mark trained. */
export async function applyTraining(profile) {
  const persona = [
    profile.personality && `## Personality\n${profile.personality}`,
    profile.interests && `## Interests\n${profile.interests}`,
  ].filter(Boolean).join('\n\n');

  const style_guide = [
    profile.writing_style && `## Writing style\n${profile.writing_style}`,
    profile.signature_phrases && `## Signature phrases\n${profile.signature_phrases}`,
    profile.selling_style && `## Selling style\n${profile.selling_style}`,
  ].filter(Boolean).join('\n\n');

  const facts = [
    profile.behavioral_rules && `## Conversation rules (always follow)\n${profile.behavioral_rules}`,
    profile.custom_facts && `## Extra facts\n${profile.custom_facts}`,
  ].filter(Boolean).join('\n\n');

  await store.updateSettings({
    training_profile: profile,
    persona: persona || undefined,
    style_guide: style_guide || undefined,
    facts: facts || undefined,
    trained_at: new Date().toISOString(),
  });
}

export { PROFILE_SECTIONS };
