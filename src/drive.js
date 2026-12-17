// Google Drive uploads: every finished video/image goes to a dated folder so it is on the phone
// through the Drive app. Auth: OAuth refresh token (personal Drive) or a service account (Shared Drive).
// Nothing here is required for generation; a failed upload never fails the render.
import { createSign } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { extname, basename } from 'node:path';

const API = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files';
const FOLDER = 'application/vnd.google-apps.folder';

const enabled = () =>
  /^(1|true|yes)$/i.test(process.env.GOOGLE_DRIVE_ENABLED || '') ||
  Boolean(process.env.GOOGLE_DRIVE_REFRESH_TOKEN || process.env.GOOGLE_SERVICE_ACCOUNT_JSON);
export const driveEnabled = enabled;

let token = '', tokenAt = 0;
async function accessToken() {
  if (token && Date.now() - tokenAt < 50 * 60_000) return token;

  if (process.env.GOOGLE_DRIVE_REFRESH_TOKEN) {
    const body = new URLSearchParams({
      client_id: process.env.GOOGLE_DRIVE_CLIENT_ID || '',
      client_secret: process.env.GOOGLE_DRIVE_CLIENT_SECRET || '',
      refresh_token: process.env.GOOGLE_DRIVE_REFRESH_TOKEN,
      grant_type: 'refresh_token',
    });
    const r = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body,
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.access_token) throw new Error(`Google token ${r.status}: ${JSON.stringify(j).slice(0, 200)}`);
    token = j.access_token; tokenAt = Date.now();
    return token;
  }

  const raw = process.env.GOOGLE_SERVICE_ACCOUNT_JSON || '';
  const sa = JSON.parse(raw.trim().startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8'));
  const now = Math.floor(Date.now() / 1000);
  const head = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const claim = Buffer.from(JSON.stringify({
    iss: sa.client_email, scope: 'https://www.googleapis.com/auth/drive', aud: sa.token_uri || 'https://oauth2.googleapis.com/token',
    iat: now, exp: now + 3600,
  })).toString('base64url');
  const sig = createSign('RSA-SHA256').update(`${head}.${claim}`).sign(sa.private_key, 'base64url');
  const r = await fetch(sa.token_uri || 'https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${head}.${claim}.${sig}` }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error(`Google service account ${r.status}: ${JSON.stringify(j).slice(0, 200)}`);
  token = j.access_token; tokenAt = Date.now();
  return token;
}

const auth = async () => ({ Authorization: `Bearer ${await accessToken()}` });
const qesc = (s) => String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'");

async function folderId(name, parent) {
  const q = `name='${qesc(name)}' and mimeType='${FOLDER}' and trashed=false${parent ? ` and '${parent}' in parents` : ''}`;
  const r = await fetch(`${API}/files?q=${encodeURIComponent(q)}&fields=files(id,name)&spaces=drive&supportsAllDrives=true&includeItemsFromAllDrives=true`, { headers: await auth() });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Drive folder lookup ${r.status}: ${JSON.stringify(j).slice(0, 160)}`);
  if (j.files?.[0]?.id) return j.files[0].id;
  const c = await fetch(`${API}/files?supportsAllDrives=true&fields=id`, {
    method: 'POST', headers: { ...(await auth()), 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, mimeType: FOLDER, ...(parent ? { parents: [parent] } : {}) }),
  });
  const cj = await c.json().catch(() => ({}));
  if (!c.ok || !cj.id) throw new Error(`Drive folder create ${c.status}: ${JSON.stringify(cj).slice(0, 160)}`);
  return cj.id;
}

async function pathFolder(parts) {
  let id = process.env.GOOGLE_DRIVE_ROOT_FOLDER_ID || '';
  for (const p of parts.filter(Boolean)) id = await folderId(p, id || undefined);
  return id;
}

const MIME = { '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.png': 'image/png', '.webp': 'image/webp' };

/** Upload one finished file. Returns { id, link } or null when Drive is off. Never throws. */
export async function saveToDrive(path, { name, kind = 'Reels', platform = '', date = new Date() } = {}) {
  if (!enabled()) return null;
  try {
    const d = date.toISOString().slice(0, 10);
    const folder = await pathFolder(['Fanvue', kind, d, platform]);
    if (!folder) throw new Error('no Drive folder');
    const mime = MIME[extname(path).toLowerCase()] || 'application/octet-stream';
    const safe = `${date.toISOString().slice(11, 19).replace(/:/g, '-')}-${(name || basename(path)).replace(/[^\w.-]+/g, '-').slice(0, 70)}${extname(path)}`;
    const size = (await stat(path)).size;
    const meta = JSON.stringify({ name: safe, ...(folder ? { parents: [folder] } : {}) });
    const boundary = 'zb' + Math.random().toString(16).slice(2);
    const head = Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${boundary}\r\nContent-Type: ${mime}\r\n\r\n`);
    const tail = Buffer.from(`\r\n--${boundary}--`);
    const body = Buffer.concat([head, await readFile(path), tail]);
    const r = await fetch(`${UPLOAD.replace('/files', '/files')}?uploadType=multipart&supportsAllDrives=true&fields=id,webViewLink`, {
      method: 'POST', headers: { ...(await auth()), 'Content-Type': `multipart/related; boundary=${boundary}` },
      body,
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.id) throw new Error(`Drive upload ${r.status}: ${JSON.stringify(j).slice(0, 200)} (${size} bytes)`);
    return { id: j.id, link: j.webViewLink || `https://drive.google.com/file/d/${j.id}/view` };
  } catch (e) {
    console.warn(`[drive] ${e.message}`);
    return null;
  }
}

/** Tiny status for the UI. */
export function driveStatus() {
  return { enabled: enabled(), root: Boolean(process.env.GOOGLE_DRIVE_ROOT_FOLDER_ID) };
}
