// The upload window: pick files, send them one by one, show what became of each.
// Sending itself lives in upload-client.js.

import { L } from "./i18n.js";
import { showToast, showConfirm } from "./ui-utils.js";
import { fetchWithCsrf, formatBytes } from "../utils.js";
import { storages } from "./storages.js";
import { uploadFile, UploadError } from "./upload-client.js";

const AUDIO_RE = /\.(mp3|flac|m4a|ogg|wav|aac|opus)$/i;
const TASK_POLL_MS = 1500;
const RATE_WINDOW_MS = 5000;

const svg = (paths, size = 16) =>
  `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
const ICON_X = svg('<path d="M18 6 6 18M6 6l12 12"/>', 14);
const ICON_UP = svg('<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m17 8-5-5-5 5"/><path d="M12 3v12"/>', 20);
const STATE_ICONS = {
  waiting: svg('<path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/>'),
  sending: '<span class="upload-spin"></span>',
  adding: '<span class="upload-spin"></span>',
  done: svg('<path d="m5 12.5 4.5 4.5L19 7.5"/>'),
  known: svg('<path d="m5 12.5 4.5 4.5L19 7.5"/>'),
  failed: svg('<path d="M12 8v5"/><path d="M12 16.5v.01"/><circle cx="12" cy="12" r="9"/>'),
};

/** Audio files of a drop, folders included. */
export async function collectUploadFiles(items) {
  // The list dies after the first await: take every entry before it.
  const roots = [...(items || [])]
    .filter((item) => item.kind === "file")
    .map((item) => item.webkitGetAsEntry?.() || item.getAsFile?.())
    .filter(Boolean);

  async function read(entry) {
    if (entry instanceof File) return [entry];
    if (entry.isFile) return [await new Promise((resolve, reject) => entry.file(resolve, reject))];
    const reader = entry.createReader();
    const files = [];
    for (;;) {
      const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
      if (!batch.length) return files;
      for (const child of batch) files.push(...await read(child));
    }
  }

  const files = [];
  for (const root of roots) files.push(...await read(root));
  return files.filter((f) => AUDIO_RE.test(f.name));
}

function skipReason(result) {
  return L(result.reason === "not audio" ? "upload.err_format" : "upload.err_bad");
}

/**
 * @param label {id, name}; id null = no folder
 * @param onAdded called when files reached the library
 */
export function showUploadPanel(label, preloaded = [], { onAdded } = {}) {
  if (document.querySelector(".upload-overlay")) return;

  const items = [];
  let sending = false;
  let stopped = false;
  let current = null;
  let samples = [];

  const overlay = document.createElement("div");
  overlay.className = "upload-overlay";
  overlay.innerHTML = `
    <div class="upload-panel" role="dialog" aria-modal="true" aria-labelledby="uploadTitle">
      <div class="upload-head">
        <span class="upload-head-icon">${ICON_UP}</span>
        <div class="upload-head-text">
          <h3 id="uploadTitle"></h3>
          <p data-to></p>
        </div>
        <button class="upload-x" type="button" data-close>${ICON_X}</button>
      </div>
      <div class="upload-drop" data-drop>
        <div class="upload-drop-text">
          <b data-drop-text></b>
          <span data-formats></span>
        </div>
        <div class="upload-drop-actions">
          <button class="btn btn-ghost" type="button" data-files></button>
          <button class="btn btn-ghost" type="button" data-folder></button>
        </div>
        <input type="file" multiple hidden accept="audio/*,.mp3,.flac,.m4a,.ogg,.wav,.aac,.opus" data-files-input>
        <input type="file" multiple hidden webkitdirectory data-folder-input>
      </div>
      <div class="upload-total" data-total hidden>
        <div class="upload-total-line"><b data-total-count></b><span data-total-info></span></div>
        <div class="upload-bar"><i data-total-bar></i></div>
      </div>
      <div class="upload-list" data-list hidden></div>
      <div data-targets></div>
      <div class="upload-foot">
        <button class="btn btn-ghost" type="button" data-retry hidden></button>
        <button class="btn btn-ghost" type="button" data-stop hidden></button>
        <button class="btn btn-primary" type="button" data-main></button>
      </div>
    </div>`;
  const $ = (name) => overlay.querySelector(`[data-${name}]`);
  const text = (name, value) => { $(name).textContent = value; };

  overlay.querySelector("#uploadTitle").textContent = L("upload.title");
  text("to", label.id == null ? L("upload.to_library") : L("upload.to_folder", { name: label.name }));
  text("drop-text", L("upload.drop"));
  text("formats", L("upload.formats"));
  text("files", L("upload.add_files"));
  text("folder", L("upload.add_folder"));
  text("retry", L("upload.retry"));
  text("stop", L("upload.stop"));
  $("close").setAttribute("aria-label", L("upload.close"));

  // One toggle per storage a plugin registered; none registered, no rows.
  const targets = storages().map((s) => {
    const row = document.createElement("label");
    row.className = "upload-target-toggle";
    row.innerHTML = `<input type="checkbox" checked>
      <span class="upload-target-track"><span class="upload-target-thumb"></span></span><span></span>`;
    row.lastElementChild.textContent = s.label();
    $("targets").appendChild(row);
    return { id: s.id, input: row.querySelector("input") };
  });

  // ---------- drawing ----------

  function makeRow(item) {
    const row = document.createElement("div");
    row.innerHTML = `<span class="upload-row-icon"></span>
      <span class="upload-row-text"><span class="upload-row-name"></span><span class="upload-row-note"></span></span>
      <span class="upload-row-size"></span>
      <button class="upload-x" type="button">${ICON_X}</button><i class="upload-row-bar"></i>`;
    const name = row.querySelector(".upload-row-name");
    name.textContent = name.title = item.file.name;
    const x = row.querySelector("button");
    x.setAttribute("aria-label", L("upload.remove"));
    x.addEventListener("click", () => {
      items.splice(items.indexOf(item), 1);
      row.remove();
      item.ctrl?.abort();
      paint();
    });
    item.row = row;
    $("list").appendChild(row);
  }

  function setState(item, state, note = "") {
    if (item.state !== state) {
      item.row.className = `upload-row is-${state}`;
      item.row.querySelector(".upload-row-icon").innerHTML = STATE_ICONS[state];
    }
    item.state = state;
    item.row.querySelector(".upload-row-note").textContent = note;
    item.row.querySelector("button").hidden = !["waiting", "sending", "failed"].includes(state);
    paintRow(item);
  }

  function paintRow(item) {
    const part = item.state === "sending" ? item.sent / item.file.size : 0;
    item.row.querySelector(".upload-row-bar").style.transform = `scaleX(${part})`;
    item.row.querySelector(".upload-row-size").textContent = item.state === "sending"
      ? `${Math.floor(part * 100)}%` : formatBytes(item.file.size);
  }

  function pace(sent) {
    const now = performance.now();
    samples.push([now, sent]);
    samples = samples.filter(([t]) => now - t <= RATE_WINDOW_MS);
    const [t0, s0] = samples[0];
    return now - t0 > 1000 ? Math.max(0, (sent - s0) / ((now - t0) / 1000)) : 0;
  }

  function paint() {
    const of = (...states) => items.filter((i) => states.includes(i.state));
    const waiting = of("waiting");
    const failed = of("failed");
    const settled = of("done", "known", "adding");
    const begun = sending || settled.length || failed.length;
    const sizeOf = (list) => list.reduce((sum, i) => sum + i.file.size, 0);

    overlay.classList.toggle("has-files", items.length > 0);
    $("list").hidden = !items.length;
    $("total").hidden = !begun || !items.length;

    if (begun && items.length) {
      const all = items.filter((i) => i.state !== "failed");
      const total = sizeOf(all);
      const sent = sizeOf(settled) + (current?.state === "sending" ? current.sent : 0);
      $("total-bar").style.transform = `scaleX(${total ? sent / total : 0})`;
      if (sending) {
        const rate = pace(sent);
        const secs = rate ? Math.ceil((total - sent) / rate) : 0;
        const time = `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}`;
        text("total-count", L("upload.progress", { done: settled.length, total: items.length }));
        text("total-info", [`${formatBytes(sent)} / ${formatBytes(total)}`,
          rate ? `${formatBytes(rate)}/${L("upload.sec")}` : "", secs ? L("upload.left", { time }) : ""].filter(Boolean).join(" · "));
      } else if (waiting.length) {
        text("total-count", L("upload.progress", { done: settled.length, total: items.length }));
        text("total-info", `${formatBytes(sent)} / ${formatBytes(total)}`);
      } else {
        const known = of("known").length;
        const adding = of("adding").length;
        text("total-count", adding ? L("upload.adding_count", { count: adding }) : L("upload.added_count", { count: of("done").length }));
        text("total-info", [known ? L("upload.known_count", { count: known }) : "",
          failed.length ? L("upload.failed_count", { count: failed.length }) : ""].filter(Boolean).join(" · "));
      }
    }

    for (const t of targets) t.input.disabled = sending;
    $("stop").hidden = !sending;
    $("retry").hidden = sending || !failed.some((i) => !i.refused);
    const main = $("main");
    main.hidden = sending;
    main.disabled = !items.length;
    main.dataset.act = waiting.length || !items.length ? "send" : "close";
    main.textContent = !items.length ? L("upload.pick_first")
      : waiting.length ? L("upload.start", { count: waiting.length, size: formatBytes(sizeOf(waiting)) })
        : L("upload.close");
  }

  function add(files) {
    let audio = 0;
    for (const file of files) {
      if (!AUDIO_RE.test(file.name)) continue;
      audio += 1;
      if (items.some((i) => i.file.name === file.name && i.file.size === file.size)) continue;
      const item = { file, sent: 0, state: "", ctrl: null, row: null, refused: false };
      makeRow(item);
      items.push(item);
      setState(item, "waiting");
    }
    if (files.length && !audio) showToast(L("upload.none_found"), "info");
    paint();
  }

  // ---------- sending ----------

  // The server has the file; a queue puts it into the library.
  async function watch(item, taskId) {
    while (overlay.isConnected) {
      await new Promise((resolve) => setTimeout(resolve, TASK_POLL_MS));
      const res = await fetchWithCsrf(`/api/tasks/${taskId}`).catch(() => null);
      if (!res) continue;
      if (res.status === 404) return setState(item, "failed", L("upload.err_server"));
      const task = res.ok ? await res.json().catch(() => null) : null;
      if (task?.status === "done") return setState(item, "done");
      if (task?.status === "failed") return setState(item, "failed", task.error || L("upload.err_server"));
    }
  }

  async function sendOne(item, storeTo) {
    current = item;
    item.sent = 0;
    item.ctrl = new AbortController();
    setState(item, "sending");
    try {
      const result = await uploadFile(item.file, {
        labelId: label.id,
        storeTo,
        signal: item.ctrl.signal,
        onProgress: (bytes) => { item.sent = bytes; paintRow(item); paint(); },
      });
      if (result.status === "queued") {
        setState(item, "adding", L("upload.adding"));
        watch(item, result.task_id).then(() => { if (overlay.isConnected) paint(); });
      } else if (result.status === "linked") {
        setState(item, "known", L("upload.known"));
      } else {
        item.refused = true;
        setState(item, "failed", skipReason(result));
      }
    } catch (err) {
      if (item.ctrl.signal.aborted) setState(item, "waiting");
      else setState(item, "failed", L(`upload.err_${err instanceof UploadError ? err.reason : "server"}`));
    }
    current = null;
  }

  async function send() {
    if (sending) return;
    sending = true;
    stopped = false;
    samples = [];
    const storeTo = targets.filter((t) => t.input.checked).map((t) => t.id);
    paint();
    for (;;) {
      const next = stopped ? null : items.find((i) => i.state === "waiting");
      if (!next) break;
      next.row.scrollIntoView({ block: "nearest" });
      await sendOne(next, storeTo);
      paint();
    }
    sending = false;
    paint();
    if (items.some((i) => ["adding", "done", "known"].includes(i.state))) await onAdded?.();
  }

  function stop() {
    stopped = true;
    current?.ctrl.abort();
  }

  async function close() {
    if (sending && !(await showConfirm({
      title: L("upload.stop_title"), text: L("upload.stop_text"), okLabel: L("upload.stop"),
    }))) return;
    stop();
    document.removeEventListener("keydown", onKey);
    window.removeEventListener("beforeunload", onLeave);
    overlay.remove();
  }

  const onKey = (e) => {
    if (e.key === "Escape" && !e.defaultPrevented && !document.getElementById("uiConfirmModal")) close();
  };
  const onLeave = (e) => { if (sending) e.preventDefault(); };
  document.addEventListener("keydown", onKey);
  window.addEventListener("beforeunload", onLeave);

  $("close").addEventListener("click", close);
  $("stop").addEventListener("click", stop);
  $("main").addEventListener("click", () => ($("main").dataset.act === "close" ? close() : send()));
  $("retry").addEventListener("click", () => {
    for (const item of items) if (item.state === "failed" && !item.refused) setState(item, "waiting");
    send();
  });

  for (const kind of ["files", "folder"]) {
    const input = $(`${kind}-input`);
    $(kind).addEventListener("click", () => input.click());
    input.addEventListener("change", () => { add([...input.files]); input.value = ""; });
  }

  const drop = $("drop");
  overlay.addEventListener("dragover", (e) => { e.preventDefault(); drop.classList.add("is-over"); });
  overlay.addEventListener("dragleave", (e) => { if (!overlay.contains(e.relatedTarget)) drop.classList.remove("is-over"); });
  overlay.addEventListener("drop", async (e) => {
    e.preventDefault();
    drop.classList.remove("is-over");
    try {
      const files = await collectUploadFiles(e.dataTransfer.items);
      if (files.length) add(files);
      else showToast(L("upload.none_found"), "info");
    } catch {
      showToast(L("upload.err_read"), "error");
    }
  });

  document.body.appendChild(overlay);
  add(preloaded);
}
