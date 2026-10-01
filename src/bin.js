// Shared binaries for the media tools (Reels + Recreate).
//
// Railway now builds with Railpack, which ignores nixpacks.toml, so we can't count on a system
// ffmpeg / yt-dlp. Instead:
//   - ffmpeg comes from the `ffmpeg-static` npm package (installed with the app's dependencies)
//   - yt-dlp is downloaded as the newest standalone release at runtime (refreshed daily)
// Both can still be overridden with FFMPEG_BIN / YT_DLP_BIN.

import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { createWriteStream, existsSync } from 'node:fs';
import { chmod } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const require = createRequire(import.meta.url);

function staticFfmpeg() {
  try {
    const p = require('ffmpeg-static');
    return p && existsSync(p) ? p : null;
  } catch { return null; }
}

export const FFMPEG = process.env.FFMPEG_BIN || staticFfmpeg() || 'ffmpeg';

// ---- shell helper ----
export function run(cmd, args, { timeoutMs = 180000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { windowsHide: true });
    let out = '', err = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`${cmd} timed out`)); }, timeoutMs);
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => { clearTimeout(timer); reject(new Error(`${cmd} not found or failed to start: ${e.message}`)); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve({ out, err });
      else reject(new Error(`${cmd} exited ${code}: ${err.slice(-500) || out.slice(-500)}`));
    });
  });
}

// ---- yt-dlp: newest standalone build on Linux (sites break old versions), daily refresh ----
let ytBin = null, ytBinAt = 0, ytLoading = null;
export async function getYtDlp() {
  if (process.env.YT_DLP_BIN) return process.env.YT_DLP_BIN;
  if (ytBin && Date.now() - ytBinAt < 24 * 3600 * 1000) return ytBin;
  if (ytLoading) return ytLoading;
  ytLoading = (async () => {
    if (process.platform === 'linux') {
      const p = join(tmpdir(), 'yt-dlp-latest');
      try {
        const res = await fetch('https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux');
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        await pipeline(Readable.fromWeb(res.body), createWriteStream(p));
        await chmod(p, 0o755);
        const { out } = await run(p, ['--version'], { timeoutMs: 60000 });
        console.log(`[media] using fresh yt-dlp ${out.trim()}`);
        ytBin = p; ytBinAt = Date.now();
        return p;
      } catch (e) {
        console.warn(`[media] fresh yt-dlp unavailable (${e.message}), falling back to system yt-dlp`);
      }
    }
    ytBin = 'yt-dlp'; ytBinAt = Date.now();
    return ytBin;
  })();
  try { return await ytLoading; } finally { ytLoading = null; }
}

// Args that point yt-dlp at our ffmpeg (needed to merge separate video + audio streams).
export function ytFfmpegArgs() {
  return FFMPEG.includes('/') || FFMPEG.includes('\\') ? ['--ffmpeg-location', FFMPEG] : [];
}

console.log(`[media] ffmpeg: ${FFMPEG}`);
