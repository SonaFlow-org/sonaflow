/**
 * Download Task management
 */

import { api } from "../api.js";
import { taskRegistry, btnIndex, libState } from "./state.js";
import { setBtnLabel, setBtnProgress, makeRelPath } from "./ui-utils.js";
import { put as cachePut, isEnabled as cacheEnabled } from "./browser-track-cache.js";
import { storeTargets } from "./storages.js";

const L = (key, params) => (window.L ? window.L(key, params) : key);

let _applyDownloadedStateFn = null;
export function setApplyDownloadedStateFn(fn) { _applyDownloadedStateFn = fn; }

const PLAYER_DL_ID = "playerDownloadMp3";

const _playerIcons = {
  default: `<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12m0 0 4-4m-4 4-4-4M5 21h14"/></svg>`,
  loading: `<svg class="icon-spin loading-spinner" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round"><circle cx="12" cy="12" r="10" stroke-opacity="0.15"/><path d="M12 2a10 10 0 0 1 10 10" stroke-dasharray="15 150"/></svg>`,
  done:    `<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="#28ffcc" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12l5 5L20 7"/></svg>`,
  error:   `<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="#f87171" stroke-width="3.2" stroke-linecap="round"><path d="M6 6l12 12M6 18L18 6"/></svg>`,
};

function _isPlayerBtn(btn) {
  return btn.id === PLAYER_DL_ID;
}

function _syncSearchBtn(track, fmt, status, progress) {
  if (!track) return;
  const key = `${track.provider}|${track.source_id}|${fmt}`;
  const btnRef = btnIndex.get(key);
  const btn = btnRef?.deref();
  if (!btn) {
    btnIndex.delete(key);
    return;
  }
  btn.dataset.state = status;
  switch (status) {
    case "queued":
      setBtnLabel(btn, "…");
      setBtnProgress(btn, 0);
      break;
    case "downloading":
      setBtnProgress(btn, progress || 0);
      setBtnLabel(btn, `${Math.round((progress || 0) * 100)}%`);
      break;
    case "tagging":
      setBtnProgress(btn, 0.99);
      setBtnLabel(btn, "tag");
      break;
  }
}

function _setPlayerIcon(btn, icon) {
  btn.innerHTML = _playerIcons[icon] || _playerIcons.default;
  btn.classList.toggle("is-loading", icon === "loading");
}

export async function startDownload(btn, track, fmt) {
  const state = btn.dataset.state;
  const isPlayer = _isPlayerBtn(btn);

  if (state === "done" && btn.dataset.filePath && !isPlayer) {
    const url = `/files-dl/${btn.dataset.filePath.split("/").map(encodeURIComponent).join("/")}`;
    window.open(url, "_blank");
    return;
  }

  if (state === "queued" || state === "downloading") return;

  if (state === "failed") {
    btn.removeAttribute("data-state");
    if (isPlayer) {
      _setPlayerIcon(btn, "default");
    } else {
      setBtnLabel(btn, fmt.toUpperCase());
      setBtnProgress(btn, 0);
    }
  }

  btn.dataset.state = "queued";
  if (isPlayer) {
    _setPlayerIcon(btn, "loading");
    btn.disabled = true;
    _syncSearchBtn(track, fmt, "queued");
  } else {
    setBtnLabel(btn, "…");
  }

  try {
    // Get options from local storage or defaults
    const options = {
      save_to_disk: localStorage.getItem("sf_save_to_disk") !== "false",
      store_to: storeTargets(),
    };
    
    const task = await api.download(track.provider, track.source_id, fmt, options);
    taskRegistry.set(task.task_id, { btn, track, fmt });
    btn.dataset.taskId = task.task_id;
  } catch (e) {
    console.error("download:", e);
    btn.dataset.state = "failed";
    btn.title = e.message || L("tasks.error", "Error");
    if (isPlayer) {
      _setPlayerIcon(btn, "error");
      setTimeout(() => {
        _setPlayerIcon(btn, "default");
        btn.dataset.state = "";
        btn.disabled = false;
      }, 2500);
    } else {
      setBtnLabel(btn, "ERR");
    }
  }
}


// A task nobody clicked on this page (bulk run, another tab, a refresh) still owns
// a row on screen: find its button by the track the task carries.
function _entryFromRow(task) {
  const tr = task.track;
  if (!tr) return null;
  for (const fmt of new Set([task.format, "mp3", "m4a"])) {
    const btn = btnIndex.get(`${tr.provider}|${tr.source_id}|${fmt}`)?.deref();
    if (btn?.isConnected) return { btn, fmt, track: tr };
  }
  return null;
}

export function onTaskUpdate(task) {
  const entry = taskRegistry.get(task.task_id) || _entryFromRow(task);
  if (entry) {
    const { btn, fmt, track } = entry;
    const isPlayer = _isPlayerBtn(btn);
    btn.dataset.state = task.status;

    switch (task.status) {
      case "queued":
        if (isPlayer) {
          _setPlayerIcon(btn, "loading");
          _syncSearchBtn(track, fmt, "queued");
        } else {
          setBtnLabel(btn, "…");
          setBtnProgress(btn, 0);
        }
        break;
      case "downloading":
        if (isPlayer) {
          _setPlayerIcon(btn, "loading");
          _syncSearchBtn(track, fmt, "downloading", task.progress);
        } else {
          setBtnProgress(btn, task.progress || 0);
          setBtnLabel(btn, `${Math.round((task.progress || 0) * 100)}%`);
        }
        break;
      case "tagging":
        if (isPlayer) {
          _setPlayerIcon(btn, "loading");
          _syncSearchBtn(track, fmt, "tagging");
        } else {
          setBtnProgress(btn, 0.99);
          setBtnLabel(btn, "tag");
        }
        break;
      case "done": {
        const relPath = makeRelPath(task.file_path);

        if (isPlayer) {
          _setPlayerIcon(btn, "done");
          btn.disabled = true;
          setTimeout(() => {
            btn.style.display = "none";
            btn.removeAttribute("data-state");
            btn.removeAttribute("data-task-id");
            _setPlayerIcon(btn, "default");
            btn.disabled = false;
          }, 2000);
        } else {
          setBtnProgress(btn, 1);
          setBtnLabel(btn, "✓");
          btn.title = `${L("tasks.done", "Done")}: ${task.file_path}\n(${L("tasks.click_to_open", "click to open file")})`;
          btn.dataset.filePath = relPath;
        }

        const { track: doneTrack } = entry;
        const a = (doneTrack.artist || "").toLowerCase().trim().replace(/\s+/g, " ");
        const t = (doneTrack.title  || "").toLowerCase().trim().replace(/\s+/g, " ");
        const doneKey = `${a}:${t}`;
        
        if (doneKey && doneKey !== ":") {
          const existing = libState.downloadedMap.get(doneKey) || { mp3: null };
          existing[fmt] = relPath;
          if (task.storage_refs && Object.keys(task.storage_refs).length) {
            existing.libTrack = existing.libTrack || { ...doneTrack };
            existing.libTrack.storage_refs = { ...task.storage_refs };
          }
          libState.downloadedMap.set(doneKey, existing);
          
          if (_applyDownloadedStateFn) {
            for (const node of document.querySelectorAll(`.track[data-dl-title="${CSS.escape(doneTrack.title || "")}"]`)) {
              _applyDownloadedStateFn(node);
            }
          }
        }
        
        if (cacheEnabled() && relPath) {
          const key = `local:${relPath}`;
          const url = `/files?path=${encodeURIComponent(relPath)}`;
          cachePut(key, url, { priority: "low" }).catch(e => console.warn("Auto-cache failed:", e));
        }
        taskRegistry.delete(task.task_id);
        break;
      }


      case "failed":
        if (isPlayer) {
          _setPlayerIcon(btn, "error");
          setTimeout(() => {
            _setPlayerIcon(btn, "default");
            btn.dataset.state = "";
            btn.disabled = false;
          }, 2500);
        } else {
          setBtnProgress(btn, 0);
          setBtnLabel(btn, "ERR");
          btn.title = task.error || L("tasks.download_error", "Download error");
        }
        taskRegistry.delete(task.task_id);
        break;
    }
  }

  window.dispatchEvent(new CustomEvent("sf:task", { detail: task }));
}
