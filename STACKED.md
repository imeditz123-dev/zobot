# Stacked bot

Separate male persona, separate tables and its own dashboard at `/stacked.html`. It does not touch Zoe or Fanvue.

## 1. Database
Run `supabase/stacked-schema.sql` in the Supabase SQL Editor once.

## 2. API key
Create the key **while logged in as the creator account itself**.

Stacked shows the secret only once.

1. Open the creator account on Stacked (not your personal/agency dashboard).
2. Developer page → Apps → create a key.
3. Give it at least `chat:read` and `chat:write` (add `media:send` and `ppv:send` now for later).
4. Copy the `stk_live_...` value immediately.

If you lost the secret: revoke that key and create a new one — an existing key's secret cannot be shown again.

**"cannot manage another user's creator account"** means the key belongs to a different account than the creator. Fix it by creating the key from the creator's own developer page. If the creator is an owned model under an agency, use the agency key and set `STACKED_CREATOR_USER_ID` to the model's userId (find it with `GET /creators`).

## 3. Environment
```
STACKED_ENABLED=true
STACKED_API_KEY=stk_live_...
# only needed for an agency key or to force a creator on a multi-creator key
STACKED_CREATOR_USER_ID=
```

## 4. Run
Restart/redeploy, open `/stacked.html` (same dashboard password as Zoe).
Set the persona/facts, then turn the master switch on per fan or set deployment to all.

The bot starts in whitelist mode with every fan off, same safety pattern as Zoe.
