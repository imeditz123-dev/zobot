# Deploying the bot to Railway (24/7, laptop can be closed)

Railway runs your bot on a server so it keeps polling, replying, and selling even when
your laptop is off. ~15 minutes.

## Cost
- Railway has **no free tier** anymore. The **Hobby plan is $5/month** and includes $5 of usage.
- This bot is tiny (a Node process + light traffic), so it fits comfortably in the $5 —
  realistically **~$5/month total**. You can set a spending cap in Railway so it never surprises you.
- (Supabase Free is still fine for the database; upgrade to Supabase Pro $25/mo only when you want
  daily backups — recommended once you're making real money.)

## Step 1 — Put the code on GitHub
1. Create a **private** repo at github.com/new (private! it has your bot logic).
2. In this folder:
   ```
   cd C:\Users\Bhara\Downloads\claude\fanvue-bot
   git init
   git add .
   git commit -m "fanvue bot"
   git branch -M main
   git remote add origin https://github.com/<you>/<repo>.git
   git push -u origin main
   ```
   (`.env` and `node_modules` are gitignored — they won't be uploaded, which is correct.)

## Step 2 — Create the Railway service
1. Go to **railway.app** → sign in with GitHub → **New Project** → **Deploy from GitHub repo** →
   pick your repo. Railway auto-detects Node and runs `npm start`.

## Step 3 — Add your environment variables
In the Railway service → **Variables** tab, add everything from your local `.env`:
`FANVUE_CLIENT_ID`, `FANVUE_CLIENT_SECRET`, `FANVUE_AUTH_BASE_URL`, `FANVUE_OAUTH_SCOPES`,
`GEMINI_API_KEY`, `GEMINI_MODEL`, `GEMINI_FALLBACK_MODELS`, `SUPABASE_URL`,
`SUPABASE_SERVICE_ROLE_KEY`, `POLL_INTERVAL_SECONDS`.
- Do **NOT** set `PORT` — Railway sets it automatically.
- Set `DASHBOARD_PASSWORD` to a strong value (your dashboard is now public on the internet!).

## Step 4 — Get your public URL + fix the OAuth redirect
1. Railway → **Settings** → **Networking** → **Generate Domain**. You'll get something like
   `https://your-app.up.railway.app`.
2. Set the Railway variable `FANVUE_REDIRECT_URI` to `https://your-app.up.railway.app/api/oauth/callback`.
3. In your **Fanvue Developer app**, set the redirect URI to that same URL (exactly).
4. Railway redeploys automatically. Open `https://your-app.up.railway.app`, enter your dashboard
   password, click **Connect Fanvue**, and you're live 24/7.

## After deploying
- Your laptop no longer needs to run anything. Close it.
- The header shows **"bot running · Xs ago"** — that's your proof it's alive.
- To update the bot later: `git push` and Railway auto-redeploys.
