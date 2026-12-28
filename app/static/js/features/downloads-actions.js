/**
 * Download-acquisition wiring: player download button -> task queue.
 * Loaded via guarded dynamic import from app.js.
 */
import { setApplyDownloadedStateFn, startDownload } from "../modules/tasks.js";
import { _applyDownloadedState } from "../modules/library.js";

export function init() {
  setApplyDownloadedStateFn(_applyDownloadedState);

  window.addEventListener("player:download-current", async (e) => {
    const { track, fmt = "mp3" } = e.detail || {};
    if (!track || track.provider === "local") return;
    const btn = document.getElementById("playerDownloadMp3");
    if (!btn) return;
    await startDownload(btn, track, fmt);
  });
}
