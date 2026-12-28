// Debug console viewer (UI + export).
// Log capture is performed by an early inline <script> in index.html
// so even pre-module errors (hls.min.js, boot) land in the buffer.

import { showToast } from "./ui-utils.js";
import { escapeHtml } from "../utils.js";
import { Settings } from "./storage-sync.js";

const LEVEL_LABELS = { error: "ERR", warn: "WRN", info: "INF", log: "LOG", debug: "DBG" };
const SHARE_LIMIT_BYTES = 2 * 1024 * 1024;

let _modal = null;
let _logEl = null;
let _searchEl = null;
let _activeLevel = "all";
let _activeSearch = "";
let _initialized = false;
let _autoScroll = true;
let _pollTimer = null;
let _lastEntry = null;

function getBuf() {
  return (window.__sfDebugLog && window.__sfDebugLog.buf) || [];
}

function pad(n, w = 2) {
  return String(n).padStart(w, "0");
}

function fmtTime(ts) {
  const d = new Date(ts);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

function passesFilter(entry) {
  if (_activeLevel !== "all" && entry.level !== _activeLevel) return false;
  if (_activeSearch && !String(entry.msg).toLowerCase().includes(_activeSearch)) return false;
  return true;
}

function formatBytes(b) {
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / (1024 * 1024)).toFixed(2)} MB`;
}

function rowHtml(e) {
  return `<div class="dbg-row" data-level="${e.level}"><span class="dbg-time">${fmtTime(e.t)}</span><span class="dbg-level">${LEVEL_LABELS[e.level] || "?"}</span><span class="dbg-msg">${escapeHtml(e.msg)}</span></div>`;
}

function updateStats() {
  const buf = getBuf();
  let visible = 0;
  let bytes = 0;
  for (const e of buf) {
    if (passesFilter(e)) visible += 1;
    bytes += (e.msg ? e.msg.length : 0) + 32;
  }
  const countEl = document.getElementById("dbgStatCount");
  if (countEl) countEl.textContent = `${visible}/${buf.length}`;
  const sizeEl = document.getElementById("dbgStatSize");
  if (sizeEl) sizeEl.textContent = formatBytes(bytes);
}

function isSelectionInLog() {
  if (!_logEl) return false;
  const sel = window.getSelection && window.getSelection();
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return false;
  for (let i = 0; i < sel.rangeCount; i += 1) {
    const r = sel.getRangeAt(i);
    const node = r.commonAncestorContainer;
    if (_logEl === node || _logEl.contains(node)) return true;
  }
  return false;
}

function renderFull() {
  if (!_logEl) return;
  const buf = getBuf();
  let html = "";
  for (const e of buf) {
    if (!passesFilter(e)) continue;
    html += rowHtml(e);
  }
  _logEl.innerHTML = html;
  _lastEntry = buf.length > 0 ? buf[buf.length - 1] : null;
  if (_autoScroll) _logEl.scrollTop = _logEl.scrollHeight;
  updateStats();
}

function renderAppend() {
  if (!_logEl) return;
  // Never touch DOM while the user is selecting text — would reset the selection.
  if (isSelectionInLog()) {
    updateStats();
    return;
  }
  const buf = getBuf();
  if (!_lastEntry) {
    renderFull();
    return;
  }
  const idx = buf.lastIndexOf(_lastEntry);
  if (idx === -1) {
    // Ring buffer rotated past our anchor — rebuild.
    renderFull();
    return;
  }
  if (idx === buf.length - 1) {
    updateStats();
    return;
  }
  let html = "";
  for (let i = idx + 1; i < buf.length; i += 1) {
    const e = buf[i];
    if (!passesFilter(e)) continue;
    html += rowHtml(e);
  }
  if (html) _logEl.insertAdjacentHTML("beforeend", html);
  // Keep the DOM no longer than the ring buffer.
  while (_logEl.childElementCount > buf.length) _logEl.firstElementChild.remove();
  _lastEntry = buf[buf.length - 1];
  if (_autoScroll) _logEl.scrollTop = _logEl.scrollHeight;
  updateStats();
}

function buildText() {
  const buf = getBuf();
  const lines = [
    "SonaFlow Debug Log",
    `Generated: ${new Date().toISOString()}`,
    `User-Agent: ${navigator.userAgent}`,
    `URL: ${location.href}`,
    `Online: ${navigator.onLine}`,
    `Entries: ${buf.length}`,
    "---",
    "",
  ];
  for (const e of buf) {
    const lvl = (LEVEL_LABELS[e.level] || "?").padEnd(3);
    lines.push(`[${fmtTime(e.t)}] [${lvl}] ${e.msg}`);
  }
  return lines.join("\n");
}

function makeFile() {
  const text = buildText();
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  return new File([text], `sonaflow-debug-${stamp}.txt`, { type: "text/plain" });
}

function saveFile(file) {
  const url = URL.createObjectURL(file);
  const a = document.createElement("a");
  a.href = url;
  a.download = file.name;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function tryShare() {
  const file = makeFile();
  if (file.size > SHARE_LIMIT_BYTES) {
    showToast(`File too big (${formatBytes(file.size)}) — saving to disk`);
    saveFile(file);
    return;
  }
  if (!navigator.canShare || !navigator.canShare({ files: [file] })) {
    showToast("Share API unavailable — saving to disk");
    saveFile(file);
    return;
  }
  try {
    await navigator.share({ files: [file], title: "SonaFlow Debug Log" });
  } catch (err) {
    if (err && err.name !== "AbortError") {
      showToast("Share failed — saving to disk");
      saveFile(file);
    }
  }
}

function clearBuf() {
  const buf = getBuf();
  buf.length = 0;
  _lastEntry = null;
  renderFull();
}

// Screen-off diagnostics probe (modules/diag.js): a 1 Hz sampler plus media-event
// listeners. Off until switched on here — it costs battery, so nobody pays for
// it who did not ask. The choice is per-device and survives a cache wipe.
function diagMode() {
  try { return localStorage.getItem("sf_diag") || "off"; } catch { return "off"; }
}

function syncDiagButton(btn) {
  const mode = diagMode();
  const on = mode !== "off";
  btn.classList.toggle("is-active", on);
  btn.textContent = mode === "full" ? "DIAG+" : "DIAG";
  btn.title = mode === "full"
    ? "Diagnostics + audio recorder ON (costs the audio thread) — tap to turn off"
    : on
      ? "Diagnostics logs ON — tap for DIAG+ (audio recorder, gap probe; applies after reload)"
      : "Diagnostics OFF — tap to start the 1 Hz probe";
}

// AudioContext latency hint (visualizer-bridge reads it when the context is
// built): "interactive" = small frequent render buffers, clean under Android
// idle throttle but expensive in wakeups; the larger hints trade that back
//. Cycled from here because it is a battery/stutter A/B knob.
const LATENCY_MODES = ["interactive", "balanced", "playback"];
const LATENCY_LABELS = { interactive: "LAT INT", balanced: "LAT BAL", playback: "LAT PLB" };

function latencyMode() {
  try {
    const v = localStorage.getItem("sf_exp_latency") || "interactive";
    return LATENCY_MODES.includes(v) ? v : "interactive";
  } catch { return "interactive"; }
}

function syncLatencyButton(btn) {
  let sec = NaN;
  try { sec = parseFloat(localStorage.getItem("sf_exp_latency")); } catch {}
  const mode = Number.isFinite(sec) ? `${Math.round(sec * 1000)}ms` : latencyMode();
  btn.textContent = LATENCY_LABELS[mode] || `LAT ${mode}`;
  // Lit = not the default, i.e. an experiment is running on this device
  btn.classList.toggle("is-active", mode !== "interactive");
  btn.title = `AudioContext latency hint: ${mode} (applies on restart)`;
}

function attachUI() {
  if (_initialized) return;
  _modal = document.getElementById("debugLogModal");
  if (!_modal) return;
  _logEl = document.getElementById("dbgLog");
  _searchEl = document.getElementById("dbgSearch");

  _modal.querySelector(".modal-backdrop")?.addEventListener("click", closeDebugConsole);
  document.getElementById("dbgClose")?.addEventListener("click", closeDebugConsole);
  document.getElementById("dbgClear")?.addEventListener("click", clearBuf);
  document.getElementById("dbgSave")?.addEventListener("click", () => saveFile(makeFile()));
  document.getElementById("dbgShare")?.addEventListener("click", tryShare);

  const diagBtn = document.getElementById("dbgDiag");
  if (diagBtn) {
    syncDiagButton(diagBtn);
    // The device row arrives from the server after boot — follow it
    window.addEventListener("sf:diag_change", () => syncDiagButton(diagBtn));
    diagBtn.addEventListener("click", () => {
      const cur = diagMode();
      const next = cur === "off" ? "on" : cur === "on" ? "full" : "off";
      // Per-device key: Settings.set persists it to this device's server row,
      // so it survives a cache wipe without leaking to the other devices. It
      // also emits sf:diag_change itself — diag.js starts/stops on that.
      Settings.set("sf_diag", next);
      syncDiagButton(diagBtn);
    });
  }

  const audioBtn = document.getElementById("dbgAudio");
  audioBtn?.addEventListener("click", async () => {
    if (audioBtn.disabled) return;
    audioBtn.disabled = true;
    try {
      const { saveBlackbox } = await import("../player/blackbox.js");
      await saveBlackbox();
    } catch (e) {
      showToast(String(e?.message || e), "warning", 5000);
    } finally {
      audioBtn.disabled = false;
    }
  });

  const stressBtn = document.getElementById("dbgStress");
  stressBtn?.addEventListener("click", async () => {
    if (stressBtn.disabled) return;
    stressBtn.disabled = true;
    try {
      const { runAudioStress } = await import("./audio-stress.js");
      await runAudioStress({ onPhase: (i, n) => { stressBtn.textContent = `STRESS ${i}/${n}`; } });
    } catch (e) {
      console.warn("[STRESS] failed", e);
    } finally {
      stressBtn.disabled = false;
      stressBtn.textContent = "STRESS";
    }
  });

  const latBtn = document.getElementById("dbgLatency");
  if (latBtn) {
    syncLatencyButton(latBtn);
    window.addEventListener("sf:exp_latency_change", () => syncLatencyButton(latBtn));
    latBtn.addEventListener("click", () => {
      const next = LATENCY_MODES[(LATENCY_MODES.indexOf(latencyMode()) + 1) % LATENCY_MODES.length];
      Settings.set("sf_exp_latency", next);
      syncLatencyButton(latBtn);
      // A media element stays bound to its AudioContext for life, so the hint
      // only takes effect on a fresh context — same deal as direct output.
      import("../player/visualizer-bridge.js").then((m) => {
        if (!m.isAudioCtxReady?.()) {
          showToast(`Latency hint: ${next}`);
          return;
        }
        showToast(`Latency hint: ${next} — reloading to apply`);
        // pagehide/beforeunload persist position and queue on the way out
        setTimeout(() => window.location.reload(), 900);
      }).catch(() => showToast(`Latency hint: ${next}`));
    });
  }

  _modal.querySelectorAll(".dbg-filter").forEach((btn) => {
    btn.addEventListener("click", () => {
      _modal.querySelectorAll(".dbg-filter").forEach((b) => b.classList.remove("is-active"));
      btn.classList.add("is-active");
      _activeLevel = btn.dataset.level || "all";
      renderFull();
    });
  });

  _searchEl?.addEventListener("input", () => {
    _activeSearch = _searchEl.value.trim().toLowerCase();
    renderFull();
  });

  // Pause auto-scroll if user scrolls up; resume when at bottom.
  _logEl?.addEventListener("scroll", () => {
    const nearBottom = _logEl.scrollTop + _logEl.clientHeight >= _logEl.scrollHeight - 8;
    _autoScroll = nearBottom;
  });

  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && _modal && !_modal.hidden) closeDebugConsole();
  });

  const shareBtn = document.getElementById("dbgShare");
  if (shareBtn) {
    const supported = !!(navigator.canShare && navigator.share);
    shareBtn.hidden = !supported;
  }

  _initialized = true;
}

export function openDebugConsole() {
  attachUI();
  if (!_modal) return;
  _modal.hidden = false;
  _autoScroll = true;
  renderFull();
  // Live tail: append-only refresh while modal is open.
  if (!_pollTimer) {
    _pollTimer = setInterval(() => {
      if (_modal && !_modal.hidden) renderAppend();
    }, 700);
  }
}

export function closeDebugConsole() {
  if (_modal) _modal.hidden = true;
  if (_pollTimer) {
    clearInterval(_pollTimer);
    _pollTimer = null;
  }
}

window.openDebugConsole = openDebugConsole;
