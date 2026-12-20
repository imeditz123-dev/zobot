# Recreate tool (add-on)

Phone app for recreating any video with your own model, using WaveSpeed **Happy Wan
reference-to-video**. Lives inside this Railway app, so there is no extra hosting.
It does not touch the Fanvue chatbot.

Open it on your phone: `https://<your-app>.up.railway.app/recreate.html`
(then Share, Add to Home Screen, so it opens like an app).

## Flow
1. **Video:** copy a TikTok / Instagram / X / YouTube link and open the app (or tap Paste),
   or upload a video from your camera roll. Downloads are watermark-free where the site allows.
2. **Trim & crop:** trim to the part you want (Happy Wan accepts 2 to 45 seconds), pick an aspect
   preset (9:16, 1:1, 16:9, 4:3, 3:4), freeform, or zoom/pinch inside a preset. Tap Apply.
3. **Your model:** your saved reference library. Tap images in order: the first is "Image 1",
   the second "Image 2", and so on. Upload images or add one from a link (on WaveSpeed: open
   the asset, long-press, Copy image address).
4. **Prompt:** pick a template (Face swap, Full body swap, Swap + new outfit, Recreate scene,
   Custom) and tap Auto-write. Gemini looks at your images and the clip and writes a Happy Wan
   prompt that refers to "Image 1" / "Video 1". Edit it if you like.
5. **Generate:** pick Happy Wan (up to 45 s) or Wan 3.0 (15 s clip, 30 s combined), 720p, output aspect and length,
   audio, optional seed. Live cost estimate. Results save to a list on your phone.

## Image mode (Recreate an image)
The app opens on a landing screen: **Recreate a video** or **Recreate an image**
(`/recreate.html?mode=image` jumps straight to image mode; Shortcut links with `?url=` go straight to video).
1. **Reference photo:** upload, or paste a direct image link. It becomes **Image 1** (kept on
   Railway temp storage for 6 h, never Supabase).
2. **Your model:** same library; your picks become Image 2, 3, ...
3. **Prompt:** same instant simple prompt (face swap / full body swap / recreate, outfit and
   background choices). **AI version** uses free Gemini to look at the photo.
4. **Generate (paid, WaveSpeed):** Nano Banana Pro edit ($0.14 at 1k/2k, $0.24 at 4k),
   GPT Image 2 edit ($0.02 to $0.73 by quality and size, plus $0.012 per extra input image),
   or Wan 2.7 Image Edit ($0.03, keeps the photo's shape).

## Google Drive (automatic save)
When `GOOGLE_DRIVE_ENABLED` is on, every finished video and image is uploaded to a dated folder
(`Fanvue/Reels/YYYY-MM-DD` or `Fanvue/Images/YYYY-MM-DD`, with Instagram/TikTok subfolders for copies)
and a Drive link is shown. Local temp files remain server-side for preview and expire normally.
Use a Google OAuth refresh token or a service account shared into the folder.

## Metadata removal (automatic, free)
Every finished video and image is downloaded once by the app, stripped of all metadata, verified,
and only then shown (`src/clean.js`, runs on Railway with ffmpeg, no API calls, no rate limits):
- JPEG/PNG: Exif, XMP, C2PA / Content Credentials (JUMBF, caBX), IPTC, text chunks, comments,
  timestamps are cut out losslessly (pixels are bit-for-bit identical; colour profile kept).
- MP4: title/comment/encoder/creation-time tags, C2PA `uuid` boxes and the encoder settings
  string are removed; video is copied untouched, audio re-encoded to AAC 192k.
- Then the file is re-scanned (block by block plus a search for AI / C2PA / tool names). Each
  result shows "All metadata removed and verified clean" or a warning saying what was left.
- Pixel watermarks (e.g. Google SynthID) live in the image itself, not metadata, and are not touched.
- Cleaned files are kept on Railway for 24 h (a redeploy clears them sooner): save them promptly.

## One-tap iOS Shortcut (copy link, tap icon, it starts)
Shortcuts app: **+**, name it **Recreate**, then add:
1. **Get Clipboard**
2. **URL Encode** (the Clipboard)
3. **Text:** `https://<your-app>.up.railway.app/recreate.html?url=` + the URL Encoded Text + `&auto=1`
4. **Open URLs** (the Text)

Then **Add to Home Screen**. Optional: enable **Show in Share Sheet** to send links straight
from TikTok / IG / X. The exact Text line with your real address is shown at the bottom of the app.

## Railway variables
Already set for the bot / Reels tool: `WAVESPEED_API_KEY`, `GEMINI_API_KEY`, Supabase keys.

Optional, for tougher links:
```
YT_DLP_COOKIES_TXT=<paste the contents of an Instagram cookies.txt>   # private / login-walled IG posts
COBALT_API_URL=https://...        # any cobalt-compatible downloader API, used if yt-dlp fails
COBALT_API_KEY=...                # if that API needs a key
PUBLIC_BASE_URL=https://<your-app>.up.railway.app   # only if WaveSpeed can't fetch clips
```
yt-dlp updates itself to the newest release on each Railway start (sites break old versions).

Downloaders are tried in order: **yt-dlp**, then **TikWM** (TikTok links only, no setup needed;
it gets past most "sensitive / log in for access" posts and returns the no-watermark HD file),
then **cobalt** (only if you set it up). Any download in H.265/VP9/AV1 is auto-converted to
H.264 so it previews on every phone.

## Costs and limits
- Happy Wan: $0.0475/s (480p), $0.095/s (720p), $0.19/s (1080p) of output. Daily renders always use 720p.
- Reference video: 2 to 45 s, max 100 MB (the app enforces this). Output: up to 45 s, billed together with the clip.
- Up to 10 reference images per generation.

## Why it will not blow your free limits
- **Videos never touch Supabase.** They are temp files on Railway (deleted after 6 hours),
  handed to WaveSpeed through unguessable public links (`/rf/<token>`).
- **Only reference images live in Supabase Storage** (bucket `ref-library`, created
  automatically), with ~25 KB thumbnails cached by your phone for a year, so browsing your
  library costs almost no egress.
- Railway does the downloading and trimming. Light use fits the Hobby plan; heavy daily use of
  long, high-res videos uses more Railway bandwidth.

## Local testing (does NOT start the chatbot)
```
node scripts/recreate-dev.mjs
```
then open http://localhost:3999/recreate.html. Link downloads need yt-dlp installed locally.
