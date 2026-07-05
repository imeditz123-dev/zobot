import * as db from './db.js';

// ============================================================
// Recognize PPV steps that a fan ALREADY received/bought — including
// content you sent manually before the bot existed — so the bot never
// re-sends the same thing. Marks fan_ppv_progress accordingly.
// A step counts as delivered if every media UUID in that step already
// appears in the fan's message history.
// ============================================================

export async function reconcileFan(fanUuid, storylines) {
  const { received, purchased } = await db.fanMediaHistory(fanUuid);
  if (received.size === 0) return 0;

  const lists = storylines || (await db.listStorylinesWithSteps());
  let marked = 0;

  for (const s of lists) {
    let maxPurchasedStep = 0;
    for (const step of s.steps) {
      const media = step.media_uuids || [];
      if (media.length === 0) continue;
      const delivered = media.every((u) => received.has(u));
      if (!delivered) continue;

      const wasPurchased = step.price_cents === 0 || media.every((u) => purchased.has(u));
      await db.recordPpvSent(fanUuid, step.id, step.price_cents, null);
      if (wasPurchased) {
        await db.markPpvPurchased(fanUuid, step.id);
        maxPurchasedStep = Math.max(maxPurchasedStep, step.step_number);
      }
      marked++;
    }
    // If this is the fan's current storyline, advance their step pointer.
    const fan = await db.getFan(fanUuid);
    if (fan?.current_storyline_id === s.id && maxPurchasedStep > (fan.current_step || 0)) {
      await db.updateFan(fanUuid, { current_step: maxPurchasedStep });
    }
  }
  return marked;
}

export async function reconcileAll() {
  const storylines = await db.listStorylinesWithSteps();
  const fans = await db.listFans();
  let total = 0;
  for (const f of fans) total += await reconcileFan(f.uuid, storylines);
  console.log(`[reconcile] marked ${total} already-delivered PPV steps across ${fans.length} fans`);
  return { fans: fans.length, marked: total };
}
