# Fanvue AI Chatbot

An autonomous AI chatter for Fanvue. A second, separate Stacked bot runs at /stacked.html (see STACKED.md). It reads your DMs, replies in **your** voice (trained on your
past chats), remembers every fan, and drip-sells PPV "storylines" step-by-step — relationship first,
sales only when a fan is genuinely warm. Comes with a **live web dashboard**.

## What it does

- **Polls** your Fanvue chats every ~45s (Fanvue has no incoming-message webhook).
- **Replies** in character via **Gemini 2.5 Flash** by default (cheap + fast; switch to Claude with
  one env var). Waits a random **5–30s** before sending so it feels like a real person typing.
- **Trained on you**: paste your past chats and it builds a style guide so it writes like you. You
  give the bot a **name** and a set of **global facts/rules** it always follows.
- **Remembers** each fan in Supabase: their **name, interests, what they're into**, a rolling
  summary, relationship stage, and total spend.
- **PPV storylines**: an ordered sequence of paid content. The bot offers the next step only
  when the fan is interested, and advances **only after they buy the previous step**. When a
  storyline is fully purchased, it queues your next storyline and offers it when timing feels right.
- **Live dashboard** (`http://localhost:3000`): real-time message feed with **Bot / You (human) /
  Fan** labels, per-fan memory editor, voice-training panel, and all control switches.

## Your control switches (use the dashboard → Settings, or Supabase Table Editor)

| Want to… | Do this |
|---|---|
| **Turn the whole bot off instantly** | `bot_settings.master_enabled = false` |
| **Test on a few fans only** | `bot_settings.deployment_mode = 'whitelist'`, then set `fans.bot_enabled = true` per fan |
| **Full deployment (all fans)** | `bot_settings.deployment_mode = 'all'` |
| **Pause one fan** | `fans.status = 'paused'` |
| **Human takeover** | Just reply to that fan yourself in Fanvue — the bot auto-pauses that chat for 10 min (`bot_settings.takeover_minutes`) |
| **Change PPV / prices** | edit `ppv_storylines` and `ppv_steps` (`price_cents`: 0 = free, else ≥ 300) |
| **Set the starting PPV** | `ppv_storylines.is_starting = true` on one storyline; order the rest with `order_index` |

## Setup (Windows)

**1. Install Node deps**
```
cd C:\Users\Bhara\Downloads\claude\fanvue-bot
npm install
```

**2. Create the database**
- In Supabase, open **SQL Editor**, paste `supabase/schema.sql`, Run.
- Then paste `supabase/seed.sql`, Run (example storyline + persona — edit to taste).

**3. Configure secrets**
```
cd C:\Users\Bhara\Downloads\claude\fanvue-bot
copy .env.example .env
```
Fill in `.env`:
- `FANVUE_CLIENT_ID` / `FANVUE_CLIENT_SECRET` — create an **App** in the Fanvue Developer area.
- `FANVUE_REDIRECT_URI` — **must be HTTPS** and match the app's registered redirect exactly,
  ending in `/api/oauth/callback` (see the OAuth note below for local HTTPS).
- `GEMINI_API_KEY` — aistudio.google.com (the reply model — cheap + fast)
- `ANTHROPIC_API_KEY` — console.anthropic.com (used for voice-training; or as the reply model if `LLM_PROVIDER=anthropic`)
- `SUPABASE_URL` / `SUPABASE_SERVICE_ROLE_KEY` — Supabase → Settings → API

> You no longer need an API key — the bot authenticates with the OAuth tokens from "Connect Fanvue".
> `FANVUE_API_KEY` remains an optional fallback if you ever prefer key auth.

### Connecting Fanvue (OAuth) & local HTTPS
Fanvue requires the redirect URI to be **HTTPS**, so plain `http://localhost:3000` won't work for the
callback. Easiest local fix — run a tunnel to your dashboard and use its HTTPS URL:
```
cd C:\Users\Bhara\Downloads\claude\fanvue-bot
npx cloudflared tunnel --url http://localhost:3000
```
Take the `https://<something>.trycloudflare.com` URL it prints, then:
1. In the Fanvue App settings, set the redirect URI to `https://<something>.trycloudflare.com/api/oauth/callback`.
2. Put that exact same URL in `.env` as `FANVUE_REDIRECT_URI`.
3. Start the bot, open the dashboard, click **Connect Fanvue**, approve, and you're connected.

**4. Confirm the API response shapes (recommended)**
```
cd C:\Users\Bhara\Downloads\claude\fanvue-bot
node src/probe.js
```
This prints a real `listChats` / `getMessages` response. Check the field names against the
`TODO(verify)` notes in `src/fanvue.js` and the helpers at the top of `src/loop.js`
(`msgIsFromFan`, `msgUuid`, `chatUserUuid`, etc.) and tweak if Fanvue names them differently.

**5. Run it**
```
cd C:\Users\Bhara\Downloads\claude\fanvue-bot
npm start
```
It starts with `master_enabled = false`, so nothing sends until you flip it on.
Recommended first run: `deployment_mode = 'whitelist'` + one test fan with `bot_enabled = true`.

**6. Open the dashboard** → `http://localhost:3000`
- **Connect Fanvue** (top of Live feed): runs the OAuth flow and links your account.
- **⟳ Sync messages**: one click scrapes **all** your chats + full message history into Supabase
  (deduped, so you can re-run it). Historical messages you sent are labeled "you (human)" and double
  as training data for the voice model. Progress shows live.
- **Live feed**: every message in real time, color-labeled **Fan** (blue) / **Bot** (green) / **You-human** (orange).
- **Fans**: click a fan to view/edit their memory (name, interests, summary) and toggle the bot per-fan.
- **Train voice**: paste a big batch of your past chats → "Analyze my voice" → it saves a style guide the bot follows.
- **Settings**: bot name, master switch, whitelist/all mode, takeover minutes, the 5–30s reply delay, persona, and global facts.

## Run it 24/7 (so polling never stops)

Easiest is **Railway** (or Render): push this folder to a private GitHub repo, create a new
service from it, add the same `.env` values as variables, and it stays online. Start command: `npm start`.

## Important notes / things to verify with a live key

- **API field names** for reading messages and the PPV **purchase-check** endpoint are best-guess
  from the docs and isolated in `src/fanvue.js`. Run `node src/probe.js` once and adjust if needed.
  The **send-message** endpoint is confirmed from the docs.
- **Reply delay**: the bot decides instantly but schedules the actual send for a random 5–30s later
  (set in Settings) without blocking other chats. If you start typing during that window, the queued
  bot send is cancelled (human takeover wins).
- **Rate limit**: 100 req/60s. The client auto-honors `Retry-After`. With many active chats, raise
  `POLL_INTERVAL_SECONDS`.
- **Realtime dashboard**: uses Supabase Realtime (enabled in `schema.sql`) streamed to the browser
  over SSE, so your API keys never leave the server.
- **Compliance**: you must create the Fanvue API key yourself under your own account (their policy
  forbids creating it "on behalf of" a service). Also review Fanvue's Acceptable Use Policy on AI
  messaging and disclosure for your region.

## Files

```
supabase/schema.sql      tables: bot_settings, fans, messages, ppv_storylines, ppv_steps, fan_ppv_progress
supabase/seed.sql        example storyline + persona + facts
prompts/system-prompt.md the bot's personality + decision rules (edit freely)
public/index.html        the live web dashboard (feed, fans, training, settings)
src/config.js            env loading (Gemini/Claude/Supabase/Fanvue)
src/oauth.js             Fanvue OAuth 2.0 (PKCE) — connect, store + refresh tokens
src/fanvue.js            Fanvue API client (uses OAuth bearer, auto-refresh)
src/sync.js              scrape all chats + message history into Supabase
src/db.js                Supabase helpers
src/brain.js             reply decisioning (Gemini or Claude) + voice training
src/loop.js              orchestration: gates, takeover, 5-30s delay, PPV state machine
src/safety.js            under-18 stop rule
src/drive.js             automatic Google Drive saves of finished results
src/server.js            dashboard web server + realtime SSE feed
src/index.js             entry point: starts dashboard + polling loop
src/probe.js             dump real API responses to confirm field names
```
