// Sending device tracks to the server.
//
// Nothing but hashes and metadata leaves the phone until the server has said
// which files it lacks, so duplicates never cost a byte of upload. What did go
// up is marked in the local index, so a second run re-sends nothing.

import { L } from "../i18n.js";
import { showToast } from "../ui-utils.js";
import { escapeHtml, fetchWithCsrf } from "../../utils.js";
import { listTracks, markUploaded, patchTrack } from "./store.js";
import { fileForTrackId } from "./playback.js";
import { fastHash } from "./hash.js";
import { dlog, dwarn } from "./debug.js";

const LABEL_NAME = "From phone";
const MODAL_ID = "lfsSendModal";

async function ensureLabel() {
  const list = await fetchWithCsrf("/api/labels");
  if (list.ok) {
    const data = await list.json().catch(() => null);
    const rows = Array.isArray(data) ? data : (data?.labels || data?.folders || []);
    const hit = rows.find((row) => String(row?.name || "").trim().toLowerCase() === LABEL_NAME.toLowerCase());
    if (hit) return hit;
  }
  const res = await fetchWithCsrf("/api/labels", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: LABEL_NAME }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function withHashes(records, onProgress) {
  const items = [];
  let done = 0;
  for (const record of records) {
    let hash = record.fastHash;
    if (!hash) {
      const found = await fileForTrackId(record.id);
      if (found?.file) {
        hash = await fastHash(found.file);
        await patchTrack(record.id, { fastHash: hash });
      }
    }
    if (hash) {
      items.push({
        id: record.id,
        fast_hash: hash,
        artist: record.artist || "",
        title: record.title || record.name,
      });
    }
    done += 1;
    onProgress?.(done, records.length);
  }
  return items;
}

async function askServer(items) {
  const res = await fetchWithCsrf("/api/library/dedup-check", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ items }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  return new Map((data.results || []).map((row) => [row.id, row.state]));
}

function row(record, checked) {
  const label = [record.artist, record.title || record.name].filter(Boolean).join(" — ");
  return `
    <label class="lfs-send-row">
      <input type="checkbox" value="${escapeHtml(record.id)}"${checked ? " checked" : ""}>
      <span class="lfs-send-row-name">${escapeHtml(label)}</span>
      <span class="lfs-send-row-path">${escapeHtml(record.relPath)}</span>
    </label>`;
}

function group(title, records, checked) {
  if (!records.length) return "";
  return `
    <div class="lfs-send-group">
      <div class="lfs-send-group-title">${escapeHtml(title)} · ${records.length}</div>
      ${records.map((record) => row(record, checked)).join("")}
    </div>`;
}

function close() {
  document.getElementById(MODAL_ID)?.remove();
}

function selectedIds(modal) {
  return [...modal.querySelectorAll(".lfs-send-row input:checked")].map((input) => input.value);
}

async function sendOne(record, labelId) {
  const found = await fileForTrackId(record.id);
  if (!found?.file) return false;
  const form = new FormData();
  form.append("files", found.file, record.name);
  if (labelId) form.append("label_id", String(labelId));
  const res = await fetchWithCsrf("/api/upload", { method: "POST", body: form });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const results = await res.json().catch(() => []);
  const status = Array.isArray(results) ? results[0]?.status : null;
  dlog("uploaded", record.relPath, status);
  return status !== "skipped";
}

// One at a time on purpose: /api/upload reads the whole file into memory
// server-side, and a phone on mobile data cannot afford parallel uploads.
async function sendAll(records, statusEl) {
  const label = await ensureLabel().catch((err) => {
    dwarn("label failed", err);
    return null;
  });
  const sent = [];
  let done = 0;
  for (const record of records) {
    statusEl.textContent = L("localfs.send_progress", { done: done + 1, total: records.length });
    try {
      if (await sendOne(record, label?.id)) sent.push(record.id);
    } catch (err) {
      dwarn("upload failed", record.relPath, err);
    }
    done += 1;
  }
  if (sent.length) await markUploaded(sent);
  return sent.length;
}

export async function openSendModal(folder) {
  close();
  const records = (await listTracks(folder.id)).filter((record) => !record.uploadedAt);
  if (!records.length) {
    showToast(L("localfs.send_none"), "info");
    return;
  }

  const modal = document.createElement("div");
  modal.id = MODAL_ID;
  modal.className = "modal";
  modal.innerHTML = `
    <div class="modal-backdrop"></div>
    <div class="modal-dialog lfs-send-dialog">
      <h3 class="lfs-send-title">${escapeHtml(folder.name)}</h3>
      <div class="lfs-send-status" id="lfsSendStatus">${escapeHtml(L("localfs.send_checking"))}</div>
      <div class="lfs-send-body" id="lfsSendBody" hidden></div>
      <div class="modal-actions">
        <button class="btn btn-ghost" id="lfsSendCancel" type="button">${escapeHtml(L("localfs.cancel"))}</button>
        <button class="btn btn-primary" id="lfsSendGo" type="button" disabled>${escapeHtml(L("localfs.send"))}</button>
      </div>
    </div>`;
  document.body.appendChild(modal);

  const statusEl = modal.querySelector("#lfsSendStatus");
  const bodyEl = modal.querySelector("#lfsSendBody");
  const goBtn = modal.querySelector("#lfsSendGo");
  modal.querySelector("#lfsSendCancel").addEventListener("click", close);
  modal.querySelector(".modal-backdrop").addEventListener("click", close);

  try {
    const items = await withHashes(records, (done, total) => {
      statusEl.textContent = `${L("localfs.send_checking")} ${done} / ${total}`;
    });
    const states = await askServer(items);
    const byId = new Map(records.map((record) => [record.id, record]));
    const fresh = [];
    const similar = [];
    for (const [id, state] of states) {
      const record = byId.get(id);
      if (!record) continue;
      if (state === "new") fresh.push(record);
      else if (state === "known_by_meta") similar.push(record);
    }

    statusEl.textContent = L("localfs.send_summary", { missing: fresh.length, total: records.length });
    bodyEl.hidden = false;
    bodyEl.innerHTML = fresh.length || similar.length
      ? group(L("localfs.group_new"), fresh, true) + group(L("localfs.group_similar"), similar, false)
      : `<div class="lfs-send-empty">${escapeHtml(L("localfs.send_none"))}</div>`;
    goBtn.disabled = !fresh.length;
    goBtn.textContent = L("localfs.send_action", { count: fresh.length });

    bodyEl.addEventListener("change", () => {
      const count = selectedIds(modal).length;
      goBtn.textContent = L("localfs.send_action", { count });
      goBtn.disabled = !count;
    });
  } catch (err) {
    dwarn("dedup check failed", err);
    statusEl.textContent = String(err?.message || err);
    return;
  }

  goBtn.addEventListener("click", async () => {
    const ids = new Set(selectedIds(modal));
    // Rebuilt from the store, not from the closure: a rescan may have run while
    // the modal was open, and stale records point at stale handles.
    const live = await listTracks(folder.id);
    const chosen = live.filter((record) => ids.has(record.id) && !record.uploadedAt);
    if (!chosen.length) return;
    goBtn.disabled = true;
    bodyEl.hidden = true;
    const count = await sendAll(chosen, statusEl);
    showToast(L("localfs.send_done", { count }), "info");
    close();
    window.dispatchEvent(new CustomEvent("sf:localfs-changed"));
  });
}
