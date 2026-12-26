// Minimal Stacked External API client. It only does what the chat bot needs.
// Every creator-scoped call names the creator with X-Stacked-Creator-User-Id.
import { config } from './config.js';

const BASE = config.stacked.baseUrl.replace(/\/+$/, '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let creatorId = config.stacked.creatorId;

async function ensureCreator() {
  if (creatorId) return creatorId;
  const res = await fetch(`${BASE}/me`, { headers: { Authorization: `Bearer ${config.stacked.apiKey}` } });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`[stacked] cannot resolve creator: ${res.status} ${JSON.stringify(j).slice(0, 200)}`);
  if (j?.account?.type === 'agency') {
    const c = await fetch(`${BASE}/creators`, { headers: { Authorization: `Bearer ${config.stacked.apiKey}` } });
    const cj = await c.json().catch(() => ({}));
    if (!c.ok) throw new Error(`[stacked] agency key cannot list creators: ${c.status}`);
    creatorId = cj?.creators?.[0]?.userId || '';
    if (!creatorId) throw new Error('[stacked] agency key has no accessible creator; set STACKED_CREATOR_USER_ID');
    if (cj.creators.length > 1) console.warn(`[stacked] agency key sees ${cj.creators.length} creators, using ${creatorId}; set STACKED_CREATOR_USER_ID to choose`);
  } else creatorId = j?.account?.id || '';
  return creatorId;
}

async function request(method, path, { query, body } = {}) {
  if (!config.stacked.apiKey) throw new Error('STACKED_API_KEY is not set');
  const url = new URL(BASE + path);
  for (const [k, v] of Object.entries(query || {})) if (v != null && v !== '') url.searchParams.set(k, v);
  const headers = {
    Authorization: `Bearer ${config.stacked.apiKey}`,
    'Content-Type': 'application/json',
  };
  if (!['/me', '/creators'].includes(path)) headers['X-Stacked-Creator-User-Id'] = await ensureCreator();

  for (let attempt = 0; attempt < 4; attempt++) {
    const res = await fetch(url, { method, headers, body: body ? JSON.stringify(body) : undefined });
    if (res.status === 429) {
      const wait = Number(res.headers.get('Retry-After') || 5);
      console.warn(`[stacked] 429, retry in ${wait}s`);
      await sleep(wait * 1000);
      continue;
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      const e = new Error(`[stacked] ${method} ${path} -> ${res.status} ${text.slice(0, 300)}`);
      e.status = res.status;
      throw e;
    }
    if (res.status === 204) return null;
    return res.json();
  }
  throw new Error(`[stacked] ${method} ${path} still rate limited`);
}

export const stacked = {
  creatorId: () => ensureCreator(),
  me: () => request('GET', '/me'),
  creators: () => request('GET', '/creators'),
  listChats: (cursor, limit = 50) => request('GET', '/chats', { query: { limit, cursor, showEmpty: false } }),
  listMessages: (channelUrl, beforeMessageId, limit = 30) =>
    request('GET', `/chats/${encodeURIComponent(channelUrl)}/messages`, { query: { limit, beforeMessageId } }),
  sendText: (channelUrl, text, sendIdempotencyKey) =>
    request('POST', `/chats/${encodeURIComponent(channelUrl)}/messages`, { body: { text, sendIdempotencyKey } }),
  createChat: (recipientUserId) => request('POST', '/chats', { body: { recipientUserId } }),
};
