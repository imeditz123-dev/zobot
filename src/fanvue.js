import { config } from './config.js';
import { getAccessToken } from './oauth.js';

// ============================================================
// Fanvue API client.
//
// Auth + versioning are confirmed from the docs:
//   - Header  X-Fanvue-API-Key: <key>
//   - Header  X-Fanvue-API-Version: 2025-06-26  (required on every request)
//   - Base    https://api.fanvue.com
//   - Send msg: POST /chats/{userUuid}/message  body {text, mediaUuids, price, templateUuid}
//   - Rate limit: 100 req / 60s  (429 -> respect Retry-After)
//
// A few READ paths/field names below are best-guess from the docs index and
// are marked TODO(verify). They're all isolated here so once you see one real
// API response you only fix it in this file. Run `node src/probe.js` (see README)
// to dump a real response and confirm the shapes.
// ============================================================

const BASE = config.fanvue.baseUrl;

// Prefer the OAuth bearer token (auto-refreshing); fall back to a legacy API key.
async function authHeaders() {
  const token = await getAccessToken();
  if (token) return { Authorization: `Bearer ${token}` };
  if (config.fanvue.apiKey) return { 'X-Fanvue-API-Key': config.fanvue.apiKey };
  throw new Error('[fanvue] not authenticated — connect via OAuth or set FANVUE_API_KEY');
}

async function headers(extra = {}) {
  return {
    ...(await authHeaders()),
    'X-Fanvue-API-Version': config.fanvue.apiVersion,
    'Content-Type': 'application/json',
    ...extra,
  };
}

async function request(method, path, { query, body } = {}) {
  const url = new URL(BASE + path);
  if (query) for (const [k, v] of Object.entries(query)) if (v != null) url.searchParams.set(k, v);

  const reqHeaders = await headers();
  for (let attempt = 0; attempt < 4; attempt++) {
    const res = await fetch(url, {
      method,
      headers: reqHeaders,
      body: body ? JSON.stringify(body) : undefined,
    });

    if (res.status === 429) {
      const retryAfter = Number(res.headers.get('Retry-After') || 5);
      console.warn(`[fanvue] 429 rate limited, waiting ${retryAfter}s`);
      await sleep(retryAfter * 1000);
      continue;
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`[fanvue] ${method} ${path} -> ${res.status} ${text}`);
    }
    if (res.status === 204) return null;
    return res.json();
  }
  throw new Error(`[fanvue] ${method} ${path} failed after retries (rate limited)`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- Chats -------------------------------------------------------
// GET /chats?page=&size=  -> { data: [...], hasMore, ... }
export async function listChats(page = 1, size = 50) {
  return request('GET', '/chats', { query: { page, size } });
}

// GET /chats/{userUuid}/messages  -> { data: [...] }
// TODO(verify) exact path + message fields. Expected per message:
//   uuid, text, sentByCreator (bool) OR senderUuid, createdAt
export async function getMessages(userUuid, page = 1, size = 30) {
  return request('GET', `/chats/${userUuid}/messages`, { query: { page, size } });
}

// POST /chats/{userUuid}/message  (CONFIRMED)
// price is in cents, minimum 300 when set. Omit price for a free message.
export async function sendMessage(userUuid, { text, mediaUuids, price, templateUuid } = {}) {
  const body = {};
  if (text) body.text = text;
  if (mediaUuids?.length) body.mediaUuids = mediaUuids;
  if (price) body.price = price;
  if (templateUuid) body.templateUuid = templateUuid;
  return request('POST', `/chats/${userUuid}/message`, { body });
}

// --- PPV purchase check -----------------------------------------
// The docs describe an endpoint: "Check if the authenticated user has purchased
// a media link" -> returns paid-invoice status. We use it to know when a fan
// bought a PPV step so we can advance the storyline.
// TODO(verify) exact path + response field (assumed { hasPurchased: bool }).
export async function hasPurchasedMedia(userUuid, mediaUuid) {
  try {
    const r = await request('GET', `/media/${mediaUuid}/purchase-status`, { query: { userUuid } });
    return Boolean(r?.hasPurchased ?? r?.purchased ?? r?.paid);
  } catch (e) {
    console.warn(`[fanvue] purchase check failed (${mediaUuid}): ${e.message}`);
    return false;
  }
}

// --- Vault ------------------------------------------------------
// GET /vault/folders -> { data: [{ uuid, name, ... }], pagination }
export async function listVaultFolders(page = 1, size = 50) {
  return request('GET', '/vault/folders', { query: { page, size } });
}

// GET /vault/folders/{folderName}/media -> { data: [{ uuid, type, url... }], pagination }
export async function listVaultMedia(folderName, page = 1, size = 50) {
  return request('GET', `/vault/folders/${encodeURIComponent(folderName)}/media`, { query: { page, size } });
}

// GET /media/{uuid} -> media item with fresh signed url variants (CREATOR's own media only)
export async function getMedia(mediaUuid) {
  return request('GET', `/media/${mediaUuid}`);
}

// GET /chats/{userUuid}/media -> all media in a chat, INCLUDING fan-uploaded images, each with
// signed variant URLs. This is the only way to access what a FAN sent (getMedia 404s on those).
export async function listChatMedia(userUuid) {
  return request('GET', `/chats/${userUuid}/media`);
}

export const fanvue = {
  listChats, getMessages, sendMessage, hasPurchasedMedia,
  listVaultFolders, listVaultMedia, getMedia, listChatMedia,
};
