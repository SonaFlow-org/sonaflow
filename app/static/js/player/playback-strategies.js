/**
 * Per-provider playback strategies.
 *
 * The core plays files and streams; anything a particular source needs on top —
 * resolving a URL through an API, picking a format, a video track, a quality
 * menu, a session to release afterwards — is a strategy that provider's plugin
 * registers here. The player asks the registry and knows no provider by name.
 *
 * A strategy is an object; every field except `provider` is optional:
 *
 *   provider      "acme" — matched against track.provider
 *   label         fallback artist label in the player subtitle
 *   videoEnabled()          the user wants video for this source
 *   resolve(track, signal, startSeconds, opts) -> {url, mode, start, duration, quality, session_id}
 *   preload(track, signal)  warm the next track up
 *   release()               drop whatever the last resolve() started
 *   useMse(track)           this source is played through MSE
 *   sourceKind(src)         name for the current source in diagnostics
 *   onError(info)           playback failed on a source this strategy resolved
 *   onHooks(hooks)          the player hands over {getCurrentTrack, restartCurrent,
 *                           restartKeepingPosition, rememberPosition, switchQuality}
 */
const _byProvider = new Map();
let _hooks = null;

export function registerPlaybackStrategy(strategy) {
  if (!strategy || !strategy.provider) {
    console.warn("[player] ignoring a strategy without a provider", strategy);
    return;
  }
  _byProvider.set(strategy.provider, strategy);
  if (_hooks) {
    try { strategy.onHooks?.(_hooks); } catch (e) { console.warn("[player] strategy hooks failed", e); }
  }
  window.dispatchEvent(new CustomEvent("sf:playback_strategies_changed", { detail: { provider: strategy.provider } }));
}

/** Strategy for a track (or a provider name), or null for the ordinary path. */
export function strategyFor(track) {
  const provider = typeof track === "string" ? track : track?.provider;
  return (provider && _byProvider.get(provider)) || null;
}

export function playbackStrategies() {
  return [..._byProvider.values()];
}

/** The player calls this once; late strategies get the hooks on registration. */
export function setPlaybackHooks(hooks) {
  _hooks = hooks;
  playbackStrategies().forEach((s) => {
    try { s.onHooks?.(hooks); } catch (e) { console.warn("[player] strategy hooks failed", e); }
  });
}
