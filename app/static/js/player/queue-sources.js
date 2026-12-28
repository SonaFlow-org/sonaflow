// What a queued track needs behind it to play, and what to do with the queue
// when the server says that source is gone. The queue owns order; this owns the
// question of what is left to play from.

import { pruneQueue } from "./queue.js";

/** Chart entries belong to their chart source, not to the shell provider. */
export function sourceTag(track) {
  const slug = track?.extra?.chart_source_slug;
  return slug ? `chart:${slug}` : `provider:${track?.provider || ""}`;
}

/**
 * Called only once the server has confirmed a 404, never on a guess.
 *
 * A chart is one cached list: when the server no longer has the track, it no
 * longer has the list, and the other hundred entries are just as dead. Search
 * results are independent tracks, so there only the track itself goes.
 */
export function pruneDeadSource(track) {
  if (!track) return 0;
  const tag = sourceTag(track);
  const wholeSource = tag.startsWith("chart:");
  const removed = pruneQueue(t => (wholeSource ? sourceTag(t) === tag : t.key === track.key));
  if (removed) console.debug(`[Queue] dropped ${removed} tracks from ${tag}`);
  return removed;
}
