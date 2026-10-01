# Recreate tool (add-on)

Phone app for recreating any video with your own model, using WaveSpeed **Wan 3.0 Prime
reference-to-video**. Lives inside this Railway app, so there is no extra hosting.
It does not touch the Fanvue chatbot.

Open it on your phone: `https://<your-app>.up.railway.app/recreate.html`
(then Share, Add to Home Screen, so it opens like an app).

## Flow
1. **Video:** copy a TikTok / Instagram / X / YouTube link and open the app (or tap Paste),
   or upload a video from your camera roll. Downloads are watermark-free where the site allows.
2. **Trim & crop:** trim to the part you want (Wan accepts 1 to 15 seconds), pick an aspect
   preset (9:16, 1:1, 16:9, 4:3, 3:4), freeform, or zoom/pinch inside a preset. Tap Apply.
3. **Your model:** your saved reference library. Tap images in order: the first is "Image 1",
   the second "Image 2", and so on. Upload images or add one from a link (on WaveSpeed: open
   the asset, long-press, Copy image address).
4. **Prompt:** pick a template (Face swap, Full body swap, Swap + new outfit, Recreate scene,
   Custom) and tap Auto-write. Gemini looks at your images and the clip and writes a Wan 3.0
   prompt that refers to "Image 1" / "Video 1". Edit it if you like.
5. **Generate:** resolution, output aspect, length (clip + output must be 30 s or less),
   audio, optional seed. Live cost estimate. Results save to a list on your phone.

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
- Wan 3.0 Prime: $0.075/s (480p), $0.15/s (720p), $0.30/s (1080p) of output.
- Reference video: 1 to 15 s, max 100 MB (the app enforces this). Clip + output: 30 s max.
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
