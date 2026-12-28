/**
 * SonaFlow - The Lab entrypoint/router.
 */

import { L } from "./i18n.js";
import { authState, hasAcquireProvider } from "./state.js";
import { renderArtistAlbums, renderCollections } from "./lab/collections.js";
import { LPH_ICONS, renderLabHeader } from "./lab/header.js";
import { renderGalaxy, suspendGalaxy } from "./lab/galaxy.js";
import { buildCollections, buildVirtualTree, escapeAttr, escapeHtml, labState, resolveLabArtistName, saveLabSession, setLabAllowStreaming, setLabBgCover, setLabDeduplicate, setLabDeviceSource, setLabRenderer } from "./lab/state.js";
import { isDemo } from "../utils.js";
import { getDeviceTracks, refreshDeviceTracks } from "./library.js";
import { pluginLabView, pluginLabViews } from "./lab/plugin-views.js";

// Advanced Lab tools (optable, vectors) are licensed-only.
// Free mode keeps the explorer, collections and galaxy.
const _LAB_ADV = (window.SF_EDITION?.features?.lab_advanced) !== false;
const _FREE_LAB_VIEWS = ["explorer", "collections", "galaxy"];
// Embedding generation (the Vectors tab) is admin-only.
const _ADMIN_ONLY_VIEWS = ["vectors"];

function _isLabAdmin() {
  return authState.user?.role === "admin" || authState.user?.is_admin === true;
}

function _labViewAllowed(view) {
  // A view a plugin brought is allowed by the plugin being installed.
  if (pluginLabView(view)) return true;
  if (view === "vectors" && isDemo()) return false;
  if (_ADMIN_ONLY_VIEWS.includes(view) && !_isLabAdmin()) return false;
  return _LAB_ADV || _FREE_LAB_VIEWS.includes(view);
}

let _labContainer = null;

// Streaming in the Lab means a source plugin; without one the switch does nothing.
window.addEventListener("sf:providers_names_changed", () => {
  const row = document.getElementById("labStreamSwitch");
  if (row) row.hidden = !hasAcquireProvider();
});

let _labRendered = false;
let _labSuspended = false;

// Vectors ships only where lab_advanced does, so it stays out of the static import
// graph: an edition without it must not fail to load the Lab. The explorer is free.
let _explorer = null;
let _vectors = null;
const _advancedViews = Promise.all([
  import("./lab/explorer.js").then((m) => { _explorer = m; }),
  (window.SF_EDITION?.features?.lab_advanced) === false
    ? Promise.resolve()
    : import("./lab/vectors.js").then((m) => { _vectors = m; }),
]).catch((e) => console.warn("[Lab] views unavailable:", e));

// The router only hides the view, so the galaxy loop, the status pollers and the
// OpTable preview would keep running behind every other tab. Stop them on leave;
// initLabView re-renders the active view on return.
window.addEventListener("sf:view_change", (e) => {
  if (e.detail?.view === "lab" || !_labRendered || _labSuspended) return;
  _labSuspended = true;
  suspendGalaxy();
  _vectors?.suspendVectors();
  pluginLabViews().forEach((v) => { try { v.suspend?.(); } catch (_) {} });
  window.dispatchEvent(new CustomEvent("sf:lab_suspend"));
});

function _applyLabNav(view) {
  if (!_labViewAllowed(view)) view = "collections";
  labState.activeView = view;
  labState.currentArtist = null;
  saveLabSession();
  renderLabUI();
}

// Entry point for remote control (target-role.js) — same effect as a local
// sidebar click, just driven by a ui_lab_nav command.
export function setLabViewRemote(view) {
  if (!["explorer", "collections", "galaxy", "vectors", "optable"].includes(view) && !pluginLabView(view)) return;
  _applyLabNav(view);
}

window.addEventListener("sf:lab_views_changed", () => { if (_labRendered) renderLabUI(); });

// Device-folder tracks: the library defers reading them while its own tab is
// hidden, so the Lab asks for them itself and rebuilds when the list changes.
setLabDeviceSource(getDeviceTracks);
let _labDeviceList = null;

async function _syncLabDeviceTracks() {
  const container = document.querySelector('[data-view="lab"]');
  if (!container || container.hidden) return;
  try { await refreshDeviceTracks({ force: true, render: false }); } catch { return; }
  const list = getDeviceTracks();
  if (list === _labDeviceList) return;
  const first = _labDeviceList === null;
  _labDeviceList = list;
  if (first && !list.length) return;
  _rebuildLabFromLibrary();
}

window.addEventListener("sf:localfs-changed", () => { _syncLabDeviceTracks(); });

export async function initLabView() {
  _labContainer = document.querySelector('[data-view="lab"]');
  if (!_labContainer) return;
  _syncLabDeviceTracks();

  if (_labRendered) {
    if (!labState.fs.tree || Object.keys(labState.fs.tree.children).length === 0) {
      buildVirtualTree();
      renderLabUI();
    } else if (_labSuspended) {
      renderLabUI();
    }
    _labSuspended = false;
    return;
  }
  _labRendered = true;
  setLabRenderer(renderLabUI);

  if (!labState.fs.tree || Object.keys(labState.fs.tree.children).length === 0) {
    buildVirtualTree();
  }
  renderLabUI();
}

// The cold path fires this twice in a row (first page, then the full
// library); one rebuild of the tree is enough.
let _labRebuildTimer = null;
window.addEventListener("sf:library_cache_ready", () => {
  clearTimeout(_labRebuildTimer);
  _labRebuildTimer = setTimeout(_rebuildLabFromLibrary, 300);
});

function _rebuildLabFromLibrary() {
  const _t0 = performance.now();
  const container = document.querySelector('[data-view="lab"]');
  if (!container || container.hidden) {
    console.log(`[LibPerf] listener:lab skip(hidden) ${(performance.now() - _t0).toFixed(0)}ms`);
    return;
  }
  if (labState.activeView === "vectors") {
    console.log(`[LibPerf] listener:lab skip(vectors) ${(performance.now() - _t0).toFixed(0)}ms`);
    return;
  }

  console.log("[LAB] Library cache ready event received, rebuilding...");
  const _tBuild = performance.now();
  buildVirtualTree();
  const _tRender = performance.now();
  renderLabUI();
  console.log(`[LibPerf] listener:lab build=${(_tRender - _tBuild).toFixed(0)}ms render=${(performance.now() - _tRender).toFixed(0)}ms total=${(performance.now() - _t0).toFixed(0)}ms`);
}

window.addEventListener("sf:lang_change", () => {
  const container = document.querySelector('[data-view="lab"]');
  if (!container || container.hidden) return;

  console.log("[LAB] Language change event received, re-rendering...");
  buildVirtualTree();
  renderLabUI();
});
function _closeLabSettingsMini() {
  document.getElementById("labSettingsMini")?.classList.remove("is-open");
  document.getElementById("labSettingsBtn")?.classList.remove("is-active");
}

// Close the mobile settings dropdown on outside tap (registered once)
document.addEventListener("click", (e) => {
  const panel = document.getElementById("labSettingsMini");
  if (!panel?.classList.contains("is-open")) return;
  if (e.target.closest("#labSettingsMini") || e.target.closest("#labSettingsBtn")) return;
  _closeLabSettingsMini();
});

export function renderLabUI({ listOnly = false } = {}) {
  if (!_labContainer) return;
  const list = listOnly && labState.activeView === "explorer" && _labContainer.querySelector("#labContent");
  if (list && _explorer) { _explorer.renderExplorer(list); return; }

  // Guard against a persisted advanced view when advanced tools are locked
  if (!_labViewAllowed(labState.activeView)) labState.activeView = "collections";

  _labContainer.innerHTML = `
    <div class="lab-layout">
      <aside class="lab-sidebar">
        <div class="lab-nav">
          <button class="lab-nav-item ${labState.activeView === 'explorer' ? 'active' : ''}" data-view="explorer">
            <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>
            <span>${L("lab.explorer")}</span>
          </button>
          <button class="lab-nav-item ${labState.activeView === 'collections' ? 'active' : ''}" data-view="collections">
            <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="14" y="14" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/></svg>
            <span>${L("lab.collections")}</span>
          </button>
          <button class="lab-nav-item ${labState.activeView === 'galaxy' ? 'active' : ''}" data-view="galaxy">
            <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="2"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41"/></svg>
            <span>${L("lab.galaxy")}</span>
          </button>
          <button class="lab-nav-item ${labState.activeView === 'optable' ? 'active' : ''}" data-view="optable" data-edition-feature="lab_advanced">
            <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M20 4 8.12 15.88"/><path d="M14.47 14.48 20 20"/><path d="M8.12 8.12 12 12"/></svg>
            <span>${L("lab.optable")}</span>
          </button>
          ${_isLabAdmin() || isDemo() ? `
          <button class="lab-nav-item ${labState.activeView === 'vectors' ? 'active' : ''}" data-view="vectors" data-edition-feature="lab_advanced"${isDemo() ? ' data-demo-lock' : ''}>
            <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="5" cy="19" r="2.5"/><circle cx="12" cy="5" r="2.5"/><circle cx="19" cy="14" r="2.5"/><circle cx="8.5" cy="12" r="1.5"/><line x1="6" y1="17.5" x2="8" y2="13.5"/><line x1="9.5" y1="10.5" x2="11" y2="7.5"/><line x1="10" y1="12.5" x2="16.5" y2="13.5"/></svg>
            <span>${L("lab.vectors")}</span>
          </button>` : ""}
          ${pluginLabViews().map(v => `
          <button class="lab-nav-item ${labState.activeView === v.id ? 'active' : ''}" data-view="${escapeAttr(v.id)}">
            ${v.icon || ""}
            <span>${escapeHtml(typeof v.label === "function" ? v.label() : (v.label || v.id))}</span>
          </button>`).join("")}
        </div>

        <button class="lab-settings-btn" id="labSettingsBtn" title="${L("admin.settings")}" aria-label="${L("admin.settings")}">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="2" y1="14" x2="6" y2="14"/><line x1="10" y1="8" x2="14" y2="8"/><line x1="18" y1="16" x2="22" y2="16"/></svg>
        </button>

        <div class="lab-settings-mini" id="labSettingsMini">
           <label class="lab-switch">
              <input type="checkbox" id="labDedupToggle" ${labState.deduplicate ? 'checked' : ''}>
              <span>${L("lab.smart_dedupe")}</span>
           </label>
           ${window.SF_EDITION?.sf_server === false ? "" : `<label class="lab-switch" id="labStreamSwitch" ${hasAcquireProvider() ? "" : "hidden"}>
              <input type="checkbox" id="labStreamToggle" ${labState.allowStreaming ? 'checked' : ''}>
              <span>${L("lab.allow_streaming")}</span>
           </label>`}
           <label class="lab-switch">
              <input type="checkbox" id="labBgCoverToggle" ${labState.bgCover ? 'checked' : ''}>
              <span>${L("lab.bg_cover")}</span>
           </label>
           ${labState.activeView === "explorer" ? `
           ${_explorer?.folderHasItems() ? `
           <button type="button" class="btn btn-primary lab-folder-action" id="labPlayFolder">
             ${LPH_ICONS.play}<span>${L("lab.play_all")}</span>
           </button>
           <button type="button" class="btn lab-folder-action" id="labAddFolder">
             ${LPH_ICONS.add}<span>${L("lab.add_to_playlist")}</span>
           </button>` : ""}` : ""}
        </div>
      </aside>
      <main class="lab-content" id="labContent">
      </main>
    </div>
  `;

  // Advanced views render always now — grey the locked ones (PRO badge) instead
  // of omitting them, keeping the treatment consistent with the rest of the app.
  window.applyEditionGates?.(_labContainer);

  _labContainer.querySelector("#labDedupToggle")?.addEventListener("change", (e) => {
    setLabDeduplicate(e.target.checked);
    buildVirtualTree();
    renderLabUI();
  });

  _labContainer.querySelector("#labStreamToggle")?.addEventListener("change", (e) => {
    setLabAllowStreaming(e.target.checked);
  });

  _labContainer.querySelector("#labBgCoverToggle")?.addEventListener("change", (e) => {
    setLabBgCover(e.target.checked);
  });

  for (const [id, run] of [["labPlayFolder", () => _explorer?.playCurrentFolder()],
                           ["labAddFolder", () => _explorer?.addCurrentFolderToPlaylist()]]) {
    _labContainer.querySelector(`#${id}`)?.addEventListener("click", () => {
      _closeLabSettingsMini();
      run();
    });
  }

  // Mobile: toggles live in a dropdown behind the gear button
  _labContainer.querySelector("#labSettingsBtn")?.addEventListener("click", (e) => {
    e.stopPropagation();
    const panel = _labContainer.querySelector("#labSettingsMini");
    const open = panel?.classList.toggle("is-open");
    e.currentTarget.classList.toggle("is-active", !!open);
  });

  _labContainer.querySelectorAll(".lab-nav-item").forEach(btn => {
    btn.addEventListener("click", () => {
      _applyLabNav(btn.dataset.view);
      window.dispatchEvent(new CustomEvent("sf:lab_nav", { detail: { view: labState.activeView } }));
    });
  });

  const content = _labContainer.querySelector("#labContent");
  if (labState.activeView === "explorer") {
    _advancedViews.then(() => {
      if (labState.activeView === "explorer") _explorer?.renderExplorer(content);
    });
  } else if (labState.activeView === "collections") {
    if (labState.currentArtist) {
      if (!labState.collections.artists) buildCollections();
      const artistName = resolveLabArtistName(labState.currentArtist);
      const hasArtist = !!labState.collections.artists?.get(artistName);
      if (hasArtist) {
        labState.currentArtist = artistName;
        renderArtistAlbums(content, artistName);
      }
      else {
        labState.currentArtist = null;
        saveLabSession();
        renderCollections(content);
      }
    } else renderCollections(content);
  } else if (labState.activeView === "galaxy") {
    if (labState.currentArtist) {
      if (!labState.collections.artists) buildCollections();
      const artistName = resolveLabArtistName(labState.currentArtist);
      const hasArtist = !!labState.collections.artists?.get(artistName);
      if (hasArtist) {
        labState.currentArtist = artistName;
        renderArtistAlbums(content, artistName);
      }
      else {
        labState.currentArtist = null;
        saveLabSession();
        renderGalaxy(content);
      }
    } else renderGalaxy(content);
  } else if (labState.activeView === "vectors") {
    _advancedViews.then(() => {
      if (labState.activeView === "vectors") _vectors?.renderVectors(content);
    });
  } else if (pluginLabView(labState.activeView)) {
    pluginLabView(labState.activeView).render(content, { renderHeader: renderLabHeader });
  } else if (labState.activeView === "optable") {
    // Lazy: the editor pulls decode/render machinery, load it on first open only
    import("./lab/optable.js").then((m) => {
      if (labState.activeView === "optable") m.renderOpTable(content);
    }).catch((err) => console.warn("[Lab] optable load failed:", err));
  }
}
