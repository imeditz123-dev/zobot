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
  supabase: {
    url: required('SUPABASE_URL'),
    serviceRoleKey: required('SUPABASE_SERVICE_ROLE_KEY'),
  },
  pollIntervalSeconds: Number(process.env.POLL_INTERVAL_SECONDS || 45),
  // Max chats processed per cycle (newest-first). Keeps cycles fast with thousands of fans.
  pollMaxChats: Number(process.env.POLL_MAX_CHATS || 400),
  dashboard: {
    port: Number(process.env.PORT || 3000),
    password: process.env.DASHBOARD_PASSWORD || '',
  },
};
