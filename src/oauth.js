import crypto from 'node:crypto';
import { config } from './config.js';
import { db } from './db.js';

// ============================================================
// Fanvue OAuth 2.0 (Authorization Code + PKCE)
//   authorize: https://auth.fanvue.com/oauth2/auth
//   token:     https://auth.fanvue.com/oauth2/token
// Tokens are stored in Supabase (fanvue_auth, single row id=1).
// ============================================================

const AUTHORIZE_URL = `${config.fanvue.authBaseUrl}/oauth2/auth`;
const TOKEN_URL = `${config.fanvue.authBaseUrl}/oauth2/token`;

const b64url = (buf) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

// Pending login attempts: state -> { verifier, createdAt }. In-memory (one server instance).
const pending = new Map();

export function beginLogin() {
  const verifier = b64url(crypto.randomBytes(64));            // 43-128 chars
  const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
  const state = b64url(crypto.randomBytes(32));
  pending.set(state, { verifier, createdAt: Date.now() });
  // expire old pending states (10 min)
  for (const [k, v] of pending) if (Date.now() - v.createdAt > 600_000) pending.delete(k);

  const url = new URL(AUTHORIZE_URL);
  url.searchParams.set('client_id', config.fanvue.clientId);
  url.searchParams.set('redirect_uri', config.fanvue.redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', config.fanvue.scopes);
  url.searchParams.set('state', state);
  url.searchParams.set('code_challenge', challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  return url.toString();
}

async function postToken(params) {
  // Fanvue's client uses 'client_secret_basic' — send credentials via HTTP Basic auth header.
  const basic = Buffer.from(`${config.fanvue.clientId}:${config.fanvue.clientSecret}`).toString('base64');
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Authorization: `Basic ${basic}`,
    },
    body: new URLSearchParams(params),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`[oauth] token endpoint ${res.status}: ${text}`);
  }
  return res.json();
}

async function saveTokens(tok) {
  const expires_at = new Date(Date.now() + (tok.expires_in ?? 3600) * 1000 - 30_000).toISOString();
  const row = {
    id: 1,
    access_token: tok.access_token,
    scope: tok.scope,
    expires_at,
    connected_at: new Date().toISOString(),
  };
  if (tok.refresh_token) row.refresh_token = tok.refresh_token; // rotate when provided
  const { error } = await db.from('fanvue_auth').upsert(row, { onConflict: 'id' });
  if (error) throw error;
  authCache = { ...(authCache || {}), ...row }; authCacheAt = Date.now();
}

export async function completeLogin(code, state) {
  const entry = pending.get(state);
  if (!entry) throw new Error('invalid or expired state');
  pending.delete(state);

  const tok = await postToken({
    grant_type: 'authorization_code',
    code,
    redirect_uri: config.fanvue.redirectUri,
    code_verifier: entry.verifier,
  });
  await saveTokens(tok);
  return tok;
}

// The token row is cached in memory: it used to be re-read from Supabase before EVERY Fanvue
// call (~3 per second, millions a month), which alone blew the free egress quota. Only this
// process writes it (saveTokens / disconnect update the cache), so the copy is always current.
let authCache = null, authCacheAt = 0;
const AUTH_TTL = 10 * 60 * 1000;
async function getAuthRow() {
  if (authCache && Date.now() - authCacheAt < AUTH_TTL) return authCache;
  const { data } = await db.from('fanvue_auth').select('*').eq('id', 1).maybeSingle();
  authCache = data || null; authCacheAt = Date.now();
  return authCache;
}

// One refresh at a time (parallel replies would otherwise all refresh at once).
let refreshing = null;
async function refresh(refresh_token) {
  if (!refreshing) {
    refreshing = (async () => {
      const tok = await postToken({ grant_type: 'refresh_token', refresh_token });
      await saveTokens(tok);
      return tok.access_token;
    })().finally(() => { refreshing = null; });
  }
  return refreshing;
}

/** Returns a valid access token, refreshing if needed. null if not connected. */
export async function getAccessToken() {
  const row = await getAuthRow();
  if (!row?.access_token) return null;
  if (row.expires_at && new Date(row.expires_at) <= new Date()) {
    if (!row.refresh_token) return null;
    return refresh(row.refresh_token);
  }
  return row.access_token;
}

export async function isConnected() {
  const row = await getAuthRow();
  return Boolean(row?.access_token);
}

export async function disconnect() {
  await db.from('fanvue_auth').update({
    access_token: null, refresh_token: null, scope: null, expires_at: null, connected_at: null,
  }).eq('id', 1);
  authCache = null; authCacheAt = 0;
}
