// Strip ALL metadata from a generated image or video, then verify the result is clean.
// Runs locally with ffmpeg + byte parsing: free, no external API, no rate limits.
//
// Images are cleaned LOSSLESSLY (metadata blocks are cut out, pixels untouched):
//   JPEG: drops every APPn / COM segment (Exif, XMP, C2PA/JUMBF content credentials, IPTC, MPF,
//         comments). Keeps only the colour profile (ICC) and Adobe colour-transform flag so colours
//         look identical.
//   PNG:  keeps only image chunks (IHDR, PLTE, IDAT, IEND, tRNS, colour chunks); drops tEXt, iTXt,
//         zTXt, eXIf, tIME, caBX (C2PA) and anything unknown.
//   WebP/other: converted to PNG without metadata.
// Videos are remuxed without re-encoding: no global/stream metadata, no chapters, no data/uuid boxes,
// no encoder tags, and the codec's SEI messages (where x264 writes its settings string) are removed.
//
// Note: this removes METADATA. It does not touch pixels, so invisible pixel watermarks some models
// embed (e.g. Google SynthID) are not affected.

import { readFile, writeFile, rm } from 'node:fs/promises';
import { run, FFMPEG } from './bin.js';

// Text that shows up in AI / provenance / tool metadata. Long ones are safe to search the whole
// file for; short ones only in metadata areas (random compressed data could contain 4 letters).
const LONG_MARKERS = ['xmpmeta', 'ns.adobe.com/xap', 'contentauth', 'ContentCredentials', 'DigitalSourceType',
  'trainedAlgorithmic', 'OpenAI', 'openai', 'Google', 'google.com', 'Gemini', 'WaveSpeed', 'wavespeed',
  'Alibaba', 'alibaba', 'x264 - core', 'x265 (build', 'Lavc5', 'Lavc6', 'Lavf5', 'Lavf6', 'Exif\0\0',
  'GPT-Image', 'gpt-image', 'nano-banana', 'Nano Banana', 'DALL-E', 'SynthID', 'ai_generated', 'AI generated'];
// (an empty MP4 "udta" box is normal; its contents are checked via the tag list instead)
const SHORT_MARKERS = ['c2pa', 'C2PA', 'jumb', 'jumd', 'AIGC', 'caBX', 'XMP_', 'Wan2', 'Wan3', '©too', '©cmt', '©nam'];

const hit = (buf, list) => list.filter((m) => buf.includes(Buffer.from(m, 'latin1')));

export function sniff(buf) {
  if (buf[0] === 0xff && buf[1] === 0xd8) return 'jpeg';
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  if (buf.toString('latin1', 4, 8) === 'ftyp') return 'mp4';
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return 'webm';
  return 'unknown';
}

// ---------------------------------------------------------------- JPEG
const SEG_NAME = (m, seg) => {
  const id = seg.toString('latin1', 4, 18);
  if (m === 0xfe) return 'comment';
  if (m === 0xe1) return id.startsWith('Exif') ? 'Exif' : id.includes('ns.adobe.com/xap') || id.includes('http://ns') ? 'XMP' : 'APP1';
  if (m === 0xe2) return id.startsWith('ICC_PROFILE') ? 'ICC' : id.startsWith('MPF') ? 'MPF' : 'APP2';
  if (m === 0xeb) return 'C2PA/JUMBF';
  if (m === 0xed) return 'IPTC/Photoshop';
  return 'APP' + (m - 0xe0);
};
function jpegSegments(buf) {
  const segs = [];
  let i = 2;
  while (i < buf.length - 1) {
    if (buf[i] !== 0xff) throw new Error('JPEG structure not recognised');
    const m = buf[i + 1];
    if (m === 0xff) { i++; continue; }
    if (m === 0xd9) { segs.push({ m, start: i, end: i + 2 }); break; }
    if (m === 0xda) { segs.push({ m, start: i, end: buf.length, scan: true }); break; }   // image data to the end
    if (m >= 0xd0 && m <= 0xd7) { i += 2; continue; }
    const len = buf.readUInt16BE(i + 2);
    segs.push({ m, start: i, end: i + 2 + len });
    i += 2 + len;
  }
  return segs;
}
const keepJpegSeg = (m, seg) => {
  if (m === 0xfe) return false;                                                     // COM
  if (m >= 0xe0 && m <= 0xef) {
    const id = seg.toString('latin1', 4, 16);
    if (m === 0xe2 && id.startsWith('ICC_PROFILE')) return true;                   // colours
    if (m === 0xee && id.startsWith('Adobe')) return true;                          // colour transform flag
    return false;                                                                   // Exif, XMP, C2PA, IPTC, MPF, JFIF...
  }
  return true;                                                                      // image structure
};
function stripJpeg(buf) {
  const out = [buf.subarray(0, 2)], removed = [];
  for (const s of jpegSegments(buf)) {
    const seg = buf.subarray(s.start, s.end);
    if (s.scan || keepJpegSeg(s.m, seg)) out.push(seg);
    else removed.push(SEG_NAME(s.m, seg));
  }
  return { buf: Buffer.concat(out), removed };
}

// ---------------------------------------------------------------- PNG
const PNG_KEEP = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'cHRM', 'gAMA', 'iCCP', 'sBIT', 'sRGB', 'cICP', 'bKGD', 'pHYs']);
function pngChunks(buf) {
  const chunks = [];
  let i = 8;
  while (i + 8 <= buf.length) {
    const len = buf.readUInt32BE(i), type = buf.toString('latin1', i + 4, i + 8);
    chunks.push({ type, start: i, end: i + 12 + len, dataStart: i + 8, dataEnd: i + 8 + len });
    i += 12 + len;
    if (type === 'IEND') break;
  }
  return chunks;
}
function stripPng(buf) {
  const out = [buf.subarray(0, 8)], removed = [];
  for (const c of pngChunks(buf)) {
    if (PNG_KEEP.has(c.type)) out.push(buf.subarray(c.start, c.end));
    else removed.push(c.type === 'caBX' ? 'C2PA (caBX)' : c.type === 'iTXt' && buf.includes('xmpmeta', c.dataStart) ? 'XMP (iTXt)' : c.type);
  }
  return { buf: Buffer.concat(out), removed };
}

// ---------------------------------------------------------------- video
function mp4TopBoxes(buf) {
  const boxes = [];
  let i = 0;
  while (i + 8 <= buf.length) {
    let size = buf.readUInt32BE(i);
    const type = buf.toString('latin1', i + 4, i + 8);
    if (size === 1) size = Number(buf.readBigUInt64BE(i + 8));
    else if (size === 0) size = buf.length - i;
    if (size < 8) break;
    boxes.push({ type, start: i, end: Math.min(buf.length, i + size) });
    i += size;
  }
  return boxes;
}
// Text shown by ffmpeg under "Metadata:" (anything besides the container's own fixed fields counts).
const OK_VIDEO_TAGS = new Set(['major_brand', 'minor_version', 'compatible_brands', 'handler_name', 'vendor_id', 'language']);
// full ffmpeg header dump (a plain "-i" exits with an error, which would cut the text short)
const ffInfo = async (path) => (await run(FFMPEG, ['-hide_banner', '-i', path, '-map', '0:v:0', '-frames:v', '1', '-f', 'null', '-'], { timeoutMs: 60000 })).err;
async function videoTags(path) {
  const err = String(await ffInfo(path)).split(/Output #0|Stream mapping/)[0];   // input section only
  const tags = [];
  for (const line of err.split(/\r?\n/)) {
    const m = line.match(/^\s{4,}([A-Za-z0-9_\-:.]+)\s*:\s?(.*)$/);
    if (m && !/^(Stream|Duration|Metadata|Side data|Chapter|Input|Output)$/i.test(m[1]) && !/^(displaymatrix|cpb|Ambient)/i.test(m[1])) tags.push(`${m[1]}=${m[2].trim()}`);
  }
  return tags;
}
async function videoCodec(path) {
  return (String(await ffInfo(path)).match(/Video:\s*(\w+)/) || [])[1] || '';
}

// ---------------------------------------------------------------- verify
export async function verifyClean(path) {
  const buf = await readFile(path);
  const kind = sniff(buf);
  const problems = [];
  if (kind === 'jpeg') {
    for (const s of jpegSegments(buf)) if (!s.scan && !keepJpegSeg(s.m, buf.subarray(s.start, s.end))) problems.push(`JPEG ${SEG_NAME(s.m, buf.subarray(s.start, s.end))} block`);
    const meta = Buffer.concat(jpegSegments(buf).filter((s) => !s.scan).map((s) => buf.subarray(s.start, s.end)));
    problems.push(...hit(meta, SHORT_MARKERS).map((m) => `"${m}" in header`));
    problems.push(...hit(buf, LONG_MARKERS).map((m) => `"${m.replace('\0', '')}" found`));
  } else if (kind === 'png') {
    const chunks = pngChunks(buf);
    for (const c of chunks) if (!PNG_KEEP.has(c.type)) problems.push(`PNG ${c.type} chunk`);
    const meta = Buffer.concat(chunks.filter((c) => c.type !== 'IDAT').map((c) => buf.subarray(c.start, c.end)));
    problems.push(...hit(meta, SHORT_MARKERS).map((m) => `"${m}" in header`));
    problems.push(...hit(buf, LONG_MARKERS).map((m) => `"${m.replace('\0', '')}" found`));
  } else if (kind === 'mp4') {
    const boxes = mp4TopBoxes(buf);
    for (const b of boxes) if (!['ftyp', 'moov', 'mdat', 'free'].includes(b.type)) problems.push(`MP4 "${b.type}" box`);
    const meta = Buffer.concat(boxes.filter((b) => b.type !== 'mdat').map((b) => buf.subarray(b.start, b.end)));
    problems.push(...hit(meta, SHORT_MARKERS).map((m) => `"${m}" in header`));
    problems.push(...hit(buf, LONG_MARKERS).map((m) => `"${m.replace('\0', '')}" found`));
    problems.push(...(await videoTags(path)).filter((t) => !OK_VIDEO_TAGS.has(t.split('=')[0])).map((t) => `tag ${t}`));
  } else {
    problems.push(`unrecognised file type (${kind})`);
  }
  return { ok: problems.length === 0, kind, problems: [...new Set(problems)] };
}

// ---------------------------------------------------------------- clean
// Returns { path, kind, ext, removed[], verify }. Deletes the original file.
export async function cleanFile(inPath, outBase) {
  const raw = await readFile(inPath);
  const kind = sniff(raw);
  const removed = [];
  let out, ext;

  if (kind === 'jpeg' || kind === 'png') {
    ext = kind === 'jpeg' ? '.jpg' : '.png';
    out = outBase + ext;
    const r = kind === 'jpeg' ? stripJpeg(raw) : stripPng(raw);
    removed.push(...r.removed);
    await writeFile(out, r.buf);
  } else if (kind === 'webp' || kind === 'unknown') {
    ext = '.png'; out = outBase + ext;
    await run(FFMPEG, ['-y', '-i', inPath, '-map_metadata', '-1', '-fflags', '+bitexact', '-flags', '+bitexact', '-frames:v', '1', out], { timeoutMs: 60000 });
    const r = stripPng(await readFile(out));
    await writeFile(out, r.buf);
    removed.push(`converted ${kind} to PNG (all metadata dropped)`, ...r.removed);
  } else {
    ext = '.mp4'; out = outBase + ext;
    const before = await videoTags(inPath);
    const vcodec = await videoCodec(inPath);
    const sei = vcodec === 'h264' ? ['-bsf:v', 'filter_units=remove_types=6']
      : vcodec === 'hevc' ? ['-bsf:v', 'filter_units=remove_types=39|40'] : [];
    // video is copied untouched; audio is re-encoded because AAC files carry the encoder's name inside
    const args = (bsf) => ['-y', '-i', inPath, '-map', '0:v:0', '-map', '0:a?', '-c:v', 'copy', ...bsf,
      '-c:a', 'aac', '-b:a', '192k',
      '-map_metadata', '-1', '-map_chapters', '-1', '-dn', '-sn',
      '-fflags', '+bitexact', '-flags:v', '+bitexact', '-flags:a', '+bitexact',
      '-movflags', '+faststart', out];
    try { await run(FFMPEG, args(sei), { timeoutMs: 180000 }); }
    catch { await run(FFMPEG, args([]), { timeoutMs: 180000 }); }        // codec without SEI support
    removed.push(...before.filter((t) => !OK_VIDEO_TAGS.has(t.split('=')[0])).map((t) => t.split('=')[0]));
    if (sei.length) removed.push('encoder info (SEI)');
  }

  let verify = await verifyClean(out);
  // Belt and braces: if anything slipped through, rebuild it from pixels only.
  if (!verify.ok && kind !== 'mp4' && kind !== 'webm') {
    const png = outBase + '_rebuilt.png';
    await run(FFMPEG, ['-y', '-i', out, '-map_metadata', '-1', '-fflags', '+bitexact', '-flags', '+bitexact', '-frames:v', '1', png], { timeoutMs: 60000 });
    await writeFile(png, stripPng(await readFile(png)).buf);
    await rm(out, { force: true });
    out = png; ext = '.png';
    removed.push('rebuilt from pixels');
    verify = await verifyClean(out);
  } else if (!verify.ok) {
    // A video that still carries a tag gets fully re-encoded (pixels only, nothing else).
    const mp4 = outBase + '_rebuilt.mp4';
    await run(FFMPEG, ['-y', '-i', out, '-map', '0:v:0', '-map', '0:a?', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18',
      '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '192k', '-map_metadata', '-1', '-map_chapters', '-1', '-dn', '-sn',
      '-fflags', '+bitexact', '-flags:v', '+bitexact', '-flags:a', '+bitexact', '-movflags', '+faststart', mp4], { timeoutMs: 300000 });
    await rm(out, { force: true });
    out = mp4; ext = '.mp4';
    removed.push('rebuilt by re-encode');
    verify = await verifyClean(out);
  }
  await rm(inPath, { force: true });
  return { path: out, kind, ext, removed: [...new Set(removed)], verify };
}
