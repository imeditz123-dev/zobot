# Reels tool (add-on)

An isolated feature bolted onto this app. **It does not touch the Fanvue chatbot** — separate
route (`/api/reels/*`), separate page (`/reels.html`), separate public file route (`/r/:token`).
Runs on the same Railway service, so no extra hosting cost.

## Flow
1. Copy an Instagram reel link on your phone → open `/reels.html?url=…&auto=1` (via the Shortcut below).
2. `yt-dlp` downloads the reel; `ffmpeg` builds a motion timeline and pulls the stillest frames;
   Gemini vision picks the cleanest one (still, sharp, relaxed face, mouth closed, eyes open).
3. Upload your reference image + a prompt → WaveSpeed **nano-banana-pro** generates the image.
4. Confirm it → one tap → WaveSpeed **Kling v3 std motion-control** animates it, using the reel as
   the driving motion. Download the video.

## Setup (once)
Add these to Railway → Variables (see `.env.example` for the full list):
```
WAVESPEED_API_KEY=...            # your existing WaveSpeed key (image + video)
GEMINI_API_KEY=...               # already set for the bot; reused to pick the frame
PUBLIC_BASE_URL=https://<your-app>.up.railway.app   # so WaveSpeed can fetch your files
# Optional overrides if the model slugs differ on your dashboard:
# REELS_IMAGE_MODEL=google/nano-banana-pro/edit
# REELS_VIDEO_MODEL=kwaivgi/kling-v3.0-std/motion-control
```
`nixpacks.toml` already installs `ffmpeg` + `yt-dlp` on deploy. Push to Railway and you're live.

> ⚠️ Confirm the exact **input field names** for each model on WaveSpeed's dashboard "API" tab.
> The image call sends `{ prompt, images:[frameUrl, referenceUrl], aspect_ratio }`; the video call
> sends `{ image, video, character_orientation, prompt }`. If a model expects different keys, tweak
> the `input` objects in `src/reels.js` (`/image` and `/video` handlers).

## iOS Shortcut ("copy link → auto download")
1. Shortcuts app → **+** → Add Action.
2. **Get Clipboard**.
3. **Text** → `https://<your-app>.up.railway.app/reels.html?url=` then insert the *Clipboard*
   variable, then `&auto=1`. (Wrap the clipboard in "URL Encode" for safety: add **URL Encode**
   on the clipboard before building the text.)
4. **Open URLs** → pass the Text.
5. Name it e.g. "Reelify", then **Add to Home Screen** (or bind it to a Back Tap in
   Settings → Accessibility → Touch → Back Tap).

Now: copy a reel link in Instagram → tap the Home-Screen icon → it opens and auto-starts.
