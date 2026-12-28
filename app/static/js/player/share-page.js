// The guest page (/share/<token>) has no settings screen, so what a listener would pick
// there is decided here. A value stored in this browser still wins.

export const isSharePage = typeof location !== "undefined" && location.pathname.startsWith("/share/");

/** Ahead-of-time engine: Chromium only (userAgentData), Safari and Firefox are untried with it. */
export const aheadByDefault = isSharePage && typeof navigator !== "undefined" && !!navigator.userAgentData;

/** The iPhone engine (pcm-player.js): EQ, visualizer and quick switching need it. */
export const iosEngineByDefault = isSharePage;
