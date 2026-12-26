import { cache } from "cloudflare:workers";

// Workers Cache tagging for drops. Every public response under /p/<slug>
// carries this tag, so one purge clears the viewer, raw HTML and OG cards for
// all versions. Tags match case-insensitively, so a purge may also clear a drop
// whose slug differs only by case; that costs one extra render.
export function dropCacheTag(slug: string): string {
  return `drop-${slug}`;
}

// Call after any write that changes what /p/<slug> shows, before responding.
// A failed purge doesn't fail the write: the edge TTL caps staleness at 60s.
// `wrangler dev` has no purge, so expect a logged error there; there's no edge
// cache to clear either.
// Uses the module-level `cache` rather than `ctx.cache`, because Sentry hands
// our handlers a wrapped copy of `ctx`.
export async function purgeDrop(slug: string): Promise<void> {
  try {
    const res = await cache.purge({ tags: [dropCacheTag(slug)] });
    if (!res.success) console.error("drop purge failed", slug, res.errors);
  } catch (e) {
    console.error("drop purge failed", slug, e);
  }
}
