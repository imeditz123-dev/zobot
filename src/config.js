import 'dotenv/config';

function required(name) {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required env var: ${name} (see .env.example)`);
  return v;
}

export const config = {
  fanvue: {
    apiKey: process.env.FANVUE_API_KEY || '',         // optional fallback if not using OAuth
    apiVersion: process.env.FANVUE_API_VERSION || '2025-06-26',
    baseUrl: process.env.FANVUE_BASE_URL || 'https://api.fanvue.com',
    // OAuth app credentials (create the app in the Fanvue Developer area)
    clientId: process.env.FANVUE_CLIENT_ID || '',
    clientSecret: process.env.FANVUE_CLIENT_SECRET || '',
    redirectUri: process.env.FANVUE_REDIRECT_URI || '',  // MUST be HTTPS and match the Fanvue app exactly
    authBaseUrl: process.env.FANVUE_AUTH_BASE_URL || 'https://auth.fanvue.com',
    scopes: process.env.FANVUE_OAUTH_SCOPES ||
      'openid offline_access offline read:self read:chat write:chat read:media',
  },
  // 'gemini' (cheap+fast, default for replies) or 'anthropic'
  llmProvider: (process.env.LLM_PROVIDER || 'gemini').toLowerCase(),
  anthropic: {
    apiKey: process.env.ANTHROPIC_API_KEY, // still needed for voice training
    model: process.env.ANTHROPIC_MODEL || 'claude-opus-4-8',
  },
  gemini: {
    apiKey: process.env.GEMINI_API_KEY,
    model: process.env.GEMINI_MODEL || 'gemini-2.5-flash-lite',
    // If the primary model is overloaded/rate-limited, try these in order.
    fallbackModels: (process.env.GEMINI_FALLBACK_MODELS || 'gemini-2.5-flash-lite')
      .split(',').map((s) => s.trim()).filter(Boolean),
  },
  // FINAL fallback for NSFW: if Gemini refuses/blocks an explicit message, escalate to an
  // uncensored model on OpenRouter that allows adult content. Only used if a key is set.
  openrouter: {
    apiKey: process.env.OPENROUTER_API_KEY || '',
    // Uncensored / roleplay models that allow NSFW. Override via OPENROUTER_MODEL.
    model: process.env.OPENROUTER_MODEL || 'thedrummer/cydonia-24b-v4.1',
    // Backups OpenRouter switches to automatically if the first is busy (max 3).
    models: [...new Set([process.env.OPENROUTER_MODEL || 'thedrummer/cydonia-24b-v4.1',
      ...(process.env.OPENROUTER_FALLBACK_MODELS || 'cognitivecomputations/dolphin-mistral-24b-venice-edition,deepseek/deepseek-v4.1-flash')
        .split(',').map((s) => s.trim()).filter(Boolean)])].slice(0, 3),
  },
  supabase: {
    url: required('SUPABASE_URL'),
    serviceRoleKey: required('SUPABASE_SERVICE_ROLE_KEY'),
  },
  pollIntervalSeconds: Number(process.env.POLL_INTERVAL_SECONDS || 45),
  // Max chats processed per cycle (newest-first). Keeps cycles fast with thousands of fans.
  pollMaxChats: Number(process.env.POLL_MAX_CHATS || 400),
  // Stacked bot (separate male persona, its own tables and dashboard page).
  stacked: {
    apiKey: process.env.STACKED_API_KEY || '',
    creatorId: process.env.STACKED_CREATOR_USER_ID || '',
    baseUrl: process.env.STACKED_BASE_URL || 'https://api.stacked.com/external-service/v1',
    enabled: /^(1|true|yes)$/i.test(process.env.STACKED_ENABLED || ''),
    pollSeconds: Number(process.env.STACKED_POLL_SECONDS || 45),
    maxChats: Number(process.env.STACKED_MAX_CHATS || 300),
  },
  dashboard: {
    port: Number(process.env.PORT || 3000),
    password: process.env.DASHBOARD_PASSWORD || '',
  },
};
