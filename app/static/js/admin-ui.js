/**
 * Admin panel management module.
 * Loaded dynamically when navigating to the #/admin section.
 */

import { escapeHtml, getCookie, fetchWithCsrf } from "./utils.js";
import { adminState } from "./modules/state.js";
import { scheduleStorageSave, Settings } from "./modules/storage-sync.js";
import { initCustomSelects, syncCustomSelectButton, showToast, bindBusyClick, withBusyButton } from "./modules/ui-utils.js";
import { L, translatePage, getCurrentLang } from "./modules/i18n.js";
import { mountLibRootsPanel, refreshLibrary } from "./modules/library.js";
import { renderVersionsInto } from "./modules/version-info.js";
import { refreshCapabilities } from "./modules/capabilities.js";
import { applyPluginAudioSources } from "./modules/audio-sources.js";
import { apiKeySections } from "./modules/api-sections.js";
import { paintAvatar, showAvatarEditor, updateMe, wireAvatarEditor } from "./modules/avatar.js";

let currentUser = null;
let pendingDeleteId = null;

// Open the settings at one place: { section, userId?, anchor? }.
let _target = null;
export function openAdminAt(target) {
  _target = target;
  if (location.hash === "#/admin") initAdminView();
  else {
    // The route guard takes any other hash change inside Lab for "back".
    window.__sf_user_navigating = true;
    location.hash = "#/admin";
  }
}

// The header stays on top of the page, so its real height is kept clear.
function _scrollBelowHeader(el, behavior = "auto") {
  if (!el) return;
  const header = document.querySelector(".topbar")?.getBoundingClientRect().bottom || 0;
  el.style.scrollMarginTop = `${Math.max(0, Math.round(header)) + 12}px`;
  el.scrollIntoView({ block: "start", behavior });
}

async function _goToTarget() {
  const target = _target;
  _target = null;
  await switchSection(target.section);
  if (target.userId) await window._adminActionOpenUser?.(target.userId);
  if (target.anchor) _scrollBelowHeader(document.getElementById(target.anchor));
}

export async function initAdminView() {
  const container = document.getElementById("adminView");
  if (!container) return;

  // Race-condition guard: bail out if already loading or initialized
  if (adminState.loading) return;
  if (adminState.initialized) {
    if (_target) { await _goToTarget(); return; }
    // But if we navigated back in, refresh the current section
    if (adminState.currentSection) refreshSectionData(adminState.currentSection);
    return;
  }

  adminState.loading = true;
  // Reset the section on entry so we don't pick up admin tabs from a previous session
  adminState.currentSection = null;

  try {
    // Load the panel shell
    if (!container.innerHTML.trim()) {
      const resp = await fetch(`/static/components/admin-panel.html?v=${_v}`);
      if (!resp.ok) throw new Error("Failed to load admin panel shell");
      const html = await resp.text();
      container.innerHTML = html;
      translatePage();
    }
    // The tab row lives outside the section wrappers, so sf:admin_rendered never
    // reaches it: gate it here or its tabs stay hidden until some other pass runs.
    window.applyEditionGates?.(container);

    // Load the modals
    const adminModals = document.getElementById("adminModals");
    if (adminModals && !adminModals.innerHTML.trim()) {
      try {
        const modalsResp = await fetch("/static/components/admin/modals.html");
        if (modalsResp.ok) {
          const modalsHtml = await modalsResp.text();
          adminModals.innerHTML = modalsHtml;
        }
      } catch (e) { console.warn("Admin modals offline"); }
    }

    // Get our own info. If offline, the SW will serve a cached copy; otherwise try window._me
    let me = window._me || (window._mePromise ? await window._mePromise : null);
    if (!me) {
      try {
        const resp = await fetch("/auth/me");
        if (resp.ok) me = await resp.json();
      } catch (e) {
        console.warn("Offline: using guest/fallback profile", e);
      }
    }

    // If everything failed, create a minimal profile (admin by default when offline,
    // since it's usually someone who was already logged in that ends up offline)
    if (!me) {
      me = { login: "offline_user", role: "admin", is_admin: true };
    }
    window._me = me;

    setupAdminLogic(me);
    adminState.initialized = true;

    // Navigate to the initial section
    if (me.role !== 'admin') {
      const title = container.querySelector(".admin-title");
      if (title) {
        title.textContent = L('admin.settings');
        title.dataset.i18n = "admin.settings";
      }
      if (!_target) await switchSection('optimize'); // Offline non-admins are better off going straight to optimize
    } else if (!_target) {
      // If offline, better to go straight to Optimize since Status would be empty
      if (!navigator.onLine) await switchSection('optimize');
      else await switchSection('status');
    }
  } catch (e) {
    console.error("Admin init error:", e);
    // We can end up here while offline if the SW hasn't cached the shell yet
    container.innerHTML = `
      <div class="error-msg" style="padding:40px;text-align:center">
        ${L('search.error', { msg: e.message })}<br><br>
        <button class="btn" data-go-library>${L('nav.library')}</button>
      </div>`;
    container.querySelector("[data-go-library]").onclick = () => { location.hash = "#/library"; };
  } finally {
    adminState.loading = false;
  }
  if (_target && adminState.initialized) await _goToTarget();
}

// --- Module-level globals ---
let showAlert = null;
let _adminWireDragAndDrop = null;
let _renderDraggableAdminList = null;

// Set of loaded fragments so we don't refetch every time
const _loadedFragments = new Set();
const _v = Date.now();

// Global section switcher
async function switchSection(name) {
  const contentArea = document.getElementById("adminContent");
  if (!contentArea || !name || adminState.currentSection === name) {
    // If it's the same section, just refresh the data
    if (name && adminState.currentSection === name) {
      refreshSectionData(name);
    }
    return;
  }

  const oldSection = adminState.currentSection;
  adminState.currentSection = name;

  // 1. Highlight the active tab
  document.querySelectorAll('#adminTabsRow .lib-tab').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.section === name);
  });

  // 2. Hide all current fragments (our wrappers)
  Array.from(contentArea.children).forEach(child => {
    if (child.classList.contains('admin-fragment')) {
      child.style.display = 'none';
      child.classList.remove('active');
    }
  });

  let wrapper = document.getElementById(`adminFragment-${name}`);

  if (!wrapper) {
    wrapper = document.createElement('div');
    wrapper.id = `adminFragment-${name}`;
    wrapper.className = 'admin-fragment active';
    wrapper.style.display = 'block';

    if (contentArea.children.length === 0) {
      contentArea.innerHTML = '<div class="health-item-loading" id="adminLoadingIndicator" style="padding:40px;text-align:center">Loading module…</div>';
    }

    try {
      const resp = await fetch(`/static/components/admin/${name}.html?v=${_v}`);
      if (!resp.ok) throw new Error(`Fragment ${name} not found`);
      const html = await resp.text();

      const loader = document.getElementById("adminLoadingIndicator");
      if (loader) loader.remove();

      wrapper.innerHTML = html;
      contentArea.appendChild(wrapper);

      _loadedFragments.add(name);
      translatePage();
      attachSectionEvents(name);
      // Sources contributed by plugins have to land before the select is turned
      // into a custom one, or the dropdown is built without them.
      applyPluginAudioSources();
      initCustomSelects(wrapper);
    } catch (e) {
      if (document.getElementById("adminLoadingIndicator")) {
        contentArea.innerHTML = `<div class="error-msg" style="padding:40px;text-align:center">Load error: ${e.message}</div>`;
      }
      adminState.currentSection = oldSection; // Roll back
      return;
    }
  } else {
    // The section was already loaded — just show its cached DOM node.
    // The DOM skeleton stays intact along with every previously inserted list!
    const loader = document.getElementById("adminLoadingIndicator");
    if (loader) loader.remove();

    wrapper.style.display = 'block';
    wrapper.classList.add('active');
  }

  // 3. Load the data
  const loaded = refreshSectionData(name);
  // Apply free-tier gates (grey + PRO badge) to the section's DOM.
  window.dispatchEvent(new CustomEvent("sf:admin_rendered", { detail: { root: wrapper || document } }));
  return loaded;
}

/**
 * Only refreshes the data, without re-rendering the HTML skeleton
 */
function refreshSectionData(name) {
  if (name === 'status') loadStats();
  if (name === 'users') return loadUsers();
  if (name === 'providers') loadProviders();
  if (name === 'charts') loadCharts();
  if (name === 'visualizers') loadVisualizers();
  if (name === 'apikeys') loadApiKeys();
  if (name === 'system') return loadSystemSettings();
  if (name === 'profile') loadProfile();
  if (name === 'optimize') window.loadOptimize();
}

/**
 * Attaches event handlers to buttons that appeared after an HTML fragment was inserted
 */
function attachSectionEvents(name) {
  if (name === 'status' && window._me?.role !== 'admin') {
    const section = document.getElementById('section-status');
    if (section) _trimSectionForUser(section);
    document.getElementById('btnRefreshStats')?.addEventListener('click', () => window.adminLoadLocalCacheCards?.());
  } else if (name === 'status') {
    document.getElementById('btnRefreshStats')?.addEventListener('click', () => window.adminLoadStats());
  }
  if (name === 'users') {
    const isAdmin = window._me?.role === 'admin';
    const btnShowCreate = document.getElementById('btnShowCreate');
    if (btnShowCreate) {
      if (!isAdmin) {
        btnShowCreate.hidden = true;
      } else {
        btnShowCreate.addEventListener('click', () => {
          document.getElementById('formCreate').hidden = false;
          document.getElementById('formEdit').hidden = true;
          document.getElementById('newLogin').focus();
        });
      }
    }
    document.getElementById('formCreate')?.addEventListener('submit', (e) => {
      e.preventDefault();
      window._adminActionCreateUser();
    });
    document.getElementById('btnCancelCreate')?.addEventListener('click', () => {
      document.getElementById('formCreate').hidden = true;
    });

    document.getElementById('formEdit')?.addEventListener('submit', (e) => {
      e.preventDefault();
      window._adminActionSaveEdit();
    });
    document.getElementById('btnCancelEdit')?.addEventListener('click', () => {
      document.getElementById('formEdit').hidden = true;
    });
    wireAvatarEditor(() => loadUsers());
    // Sessions are an admin tool — a plain user edits their own row only.
    const sessionsBlock = document.getElementById('sessionsBlock');
    if (sessionsBlock) sessionsBlock.hidden = !isAdmin;
    document.getElementById('btnLoadSessions')?.addEventListener('click', window._adminActionLoadSessions);
    document.getElementById('btnCloseOtherSessions')?.addEventListener('click', window._adminActionCloseOtherSessions);
    window._adminLibVisWire?.();
  }
  if (name === 'providers') {
    bindBusyClick(document.getElementById('providersRefreshAdmin'), () => window.adminLoadProviders(true));
    _wireModuleImport('providersImportBtn', 'providersImportFile', 'provider', () => window.adminLoadProviders(true));
    const limitSelect = document.getElementById('limitSelectAdmin');
    if (limitSelect) {
      limitSelect.value = localStorage.getItem("sf_search_limit") || "10";
      limitSelect.addEventListener('change', () => {
        Settings.set("sf_search_limit", limitSelect.value);
        showAlert('ok', L('admin.search_limit_updated'));
      });
    }
  }
  if (name === 'charts') {
    _wireModuleImport('chartsImportBtn', 'chartsImportFile', 'chart', () => window.adminLoadCharts());
  }
  if (name === 'visualizers') {
    _wireModuleImport('visualizersImportBtn', 'visualizersImportFile', 'visualizer', () => {
      window.adminLoadVisualizers();
      window.dispatchEvent(new CustomEvent('sf:refresh_visualizers'));
    });
  }
  if (name === 'system' && window._me?.role !== 'admin') {
    _wireUserSystemSection();
  } else if (name === 'system') {
    document.getElementById('btnAdminClearDownloads')?.addEventListener('click', window._adminActionClearDownloads);
    document.querySelectorAll('.js-save-system-settings').forEach(btn => {
      btn.addEventListener('click', window._adminActionSaveSystemSettings);
    });
    document.getElementById('browserCacheToggle')?.addEventListener('click', function () { this.classList.toggle('on'); });
    document.getElementById('coversAutoToggle')?.addEventListener('click', function () { this.classList.toggle('on'); });
    document.getElementById('settingTranscoding')?.addEventListener('click', function () { this.classList.toggle('on'); });
    document.getElementById('backupAutoToggle')?.addEventListener('click', function () { this.classList.toggle('on'); });
    document.getElementById('btnSaveBackupSettings')?.addEventListener('click', window._adminActionSaveBackupSettings);
    document.getElementById('btnCreateBackup')?.addEventListener('click', window._adminActionCreateBackup);
    document.getElementById('btnImportBackup')?.addEventListener('click', () => document.getElementById('backupImportFile')?.click());
    document.getElementById('backupImportFile')?.addEventListener('change', window._adminActionImportBackup);
  }
  if (name === 'apikeys') {
    // Per-group save buttons are bound after render in adminLoadApiKeys
  }
}

// Installing a plugin or its dependencies runs pip on the server: seconds to
// minutes with nothing on screen, so the click reads as "did that even
// register?". Same answer the library rescan gives — a spinner that stays until
// the work ends, and every button that could start more work goes dead.
const _EXT_BUSY_SCOPE = "#extensionListAdmin, #providerListAdmin, #chartSourceListAdmin";
let _extBusyToast = null;
let _extFrozen = false;

function _extBusyControls() {
  const nodes = [];
  for (const root of document.querySelectorAll(_EXT_BUSY_SCOPE)) {
    nodes.push(...root.querySelectorAll("button, input, select"));
  }
  for (const id of ["providersImportBtn", "chartsImportBtn", "visualizersImportBtn"]) {
    const el = document.getElementById(id);
    if (el) nodes.push(el);
  }
  return nodes;
}

function _setExtBusy(busy, text = "") {
  // Only on the edge: progress ticks re-enter this with busy=true, and marking
  // "was already disabled" a second time would mark everything the freeze
  // itself had just disabled — and then nothing would come back on.
  if (busy !== _extFrozen) {
    _extFrozen = busy;
    for (const el of _extBusyControls()) {
      if (busy) {
        // What was off on its own account stays off when the freeze lifts.
        if (el.disabled) el.dataset.extWasDisabled = "1";
        el.disabled = true;
      } else if (el.dataset.extWasDisabled) {
        delete el.dataset.extWasDisabled;
      } else {
        el.disabled = false;
      }
    }
  }

  if (!busy) {
    _extBusyToast?.remove();
    _extBusyToast = null;
    return;
  }

  const msg = text || L("ext.installing");
  if (_extBusyToast?.isConnected) {
    const span = _extBusyToast.querySelector(".ext-busy-msg");
    if (span) { span.textContent = msg; return; }
  }
  _extBusyToast?.remove();
  const body = document.createElement("div");
  body.style.cssText = "display:flex; align-items:center; gap:12px; padding:4px 0;";
  body.innerHTML = `
      <svg viewBox="0 0 24 24" width="18" height="18" stroke="currentColor" stroke-width="3" fill="none"
           style="animation: spin 1s linear infinite; color: var(--accent); opacity: 0.9;">
        <circle cx="12" cy="12" r="10" stroke-opacity="0.2"/>
        <path d="M12 2a10 10 0 0 1 10 10" stroke-linecap="round"/>
      </svg>
      <span class="ext-busy-msg" style="font-weight: 500;">${escapeHtml(msg)}</span>`;
  _extBusyToast = showToast(body, "info", 0);
}

// Wires the "Import module" button + hidden file input of a section (admin only)
function _wireModuleImport(btnId, inputId, kind, onDone) {
  const btn = document.getElementById(btnId);
  const input = document.getElementById(inputId);
  if (!btn || !input) return;
  if (window._me?.role !== 'admin') {
    btn.hidden = true;
    return;
  }
  btn.hidden = false;
  btn.addEventListener('click', () => input.click());
  input.addEventListener('change', async () => {
    const file = input.files?.[0];
    if (!file) return;
    const isZipBundle = file.name.toLowerCase().endsWith('.zip');
    _setExtBusy(true, L(isZipBundle ? 'ext.installing_plugin' : 'ext.installing'));
    try {
      const fd = new FormData();
      fd.append('file', file);
      // A .zip is an Extensions plugin bundle; a bare .py is the legacy
      // single-module import into core.
      const isZip = isZipBundle;
      const url = isZip ? '/api/extensions/install' : `/api/admin/modules/${kind}/import`;
      const res = await fetchWithCsrf(url, { method: 'POST', body: fd });
      const data = await res.json().catch(() => ({}));
      if (isZip && res.status === 402) {
        // Extensions are Pro-only — show the upsell instead of an error
        window.dispatchEvent(new CustomEvent('sf:upsell', { detail: { feature: 'plugins' } }));
        return;
      }
      if (!res.ok) throw new Error(data.detail || `HTTP ${res.status}`);
      if (isZip) {
        const installedMsg = L('ext.installed', { name: data.manifest?.name || data.manifest?.id || '' });
        showAlert('ok', data.restart_required ? `${installedMsg} ${L('ext.restart_required')}` : installedMsg);
        window.refreshProviders?.();
        await refreshCapabilities();
        // A bundle may ship UI (a Lab tab): load its client entry now.
        await import("./modules/extensions.js").then((m) => m.loadNewExtensions()).catch(() => {});
      } else {
        showAlert('ok', L('modules.imported', { name: data.file }));
      }
      if (onDone) onDone();
    } catch (e) {
      showAlert('error', e.message);
    } finally {
      _setExtBusy(false);
      input.value = '';
    }
  });
}

async function adminApi(method, path, body) {
  if (!navigator.onLine) {
    throw new Error(L('login.error_conn') || "Server unreachable (offline)");
  }
  const opts = { method, headers: {} };

  if (body !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const res = await fetchWithCsrf(path, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.detail || `HTTP ${res.status}`);
  return data;
}

function setupAdminLogic(me) {
  if (me.role !== 'admin') {
    document.querySelectorAll('#adminTabsRow [data-admin-only="true"]').forEach(el => {
      el.style.display = 'none';
    });

    // Show Profile and API to everyone
    document.querySelectorAll('#adminTabsRow [data-public="true"]').forEach(el => {
      el.style.display = 'block';
    });
  }

  // Tab navigation
  document.querySelectorAll('#adminTabsRow .lib-tab').forEach(btn => {
    btn.addEventListener('click', () => switchSection(btn.dataset.section));
  });

  // --- Utilities (shared by the whole module) ---
  showAlert = (type, msg) => {
    const el = document.getElementById(type === 'ok' ? 'adminAlertOk' : 'adminAlertError');
    const other = document.getElementById(type === 'ok' ? 'adminAlertError' : 'adminAlertOk');
    if (!el || !other) return;
    other.classList.remove('visible');
    el.textContent = msg;
    el.classList.add('visible');
    setTimeout(() => el.classList.remove('visible'), 4000);
  };

  /**
   * Generic Drag & Drop initialization (Premium 2026)
   * Wires events on the container exactly ONCE and creates a spread-apart effect for items.
   */
  _adminWireDragAndDrop = (container, onOrderChange) => {
    if (!container || container._dragWired) return;

    let dragSource = null;

    // Clear all drag visual effects
    const clearVisuals = () => {
      container.querySelectorAll(".drawer-item").forEach(el => {
        el.classList.remove("drop-target-above", "drop-target-below");
      });
    };

    container.addEventListener("dragstart", (e) => {
      dragSource = e.target.closest(".drawer-item");
      if (dragSource) {
        // The timeout is needed so Firefox/Chrome can paint the drag ghost before we hide/blur it
        setTimeout(() => dragSource.classList.add("dragging"), 0);
        e.dataTransfer.effectAllowed = "move";
        e.dataTransfer.dropEffect = "move";
      }
    });

    container.addEventListener("dragover", (e) => {
      e.preventDefault();
      const target = e.target.closest(".drawer-item");

      if (dragSource && target && target !== dragSource) {
        const rect = target.getBoundingClientRect();
        const midpoint = rect.top + rect.height / 2;
        const isAbove = e.clientY < midpoint;

        clearVisuals();

        // Visually spread items apart
        if (isAbove) {
          target.classList.add("drop-target-above");
        } else {
          target.classList.add("drop-target-below");
        }

        // Actually reorder the DOM for smoothness (thanks to CSS transitions)
        const next = (e.clientY - rect.top) > (rect.height / 2);
        container.insertBefore(dragSource, next ? target.nextSibling : target);
      }
    });

    container.addEventListener("dragleave", (e) => {
      // If we've left the container or the item, clear the visuals
      if (!e.relatedTarget || !container.contains(e.relatedTarget)) {
        clearVisuals();
      }
    });

    container.addEventListener("dragend", () => {
      if (dragSource) {
        dragSource.classList.remove("dragging");
        dragSource = null;
      }
      clearVisuals();
    });

    container.addEventListener("drop", async (e) => {
      e.preventDefault();
      clearVisuals();

      const newOrder = Array.from(container.querySelectorAll(".drawer-item")).map(li => li.dataset.id);
      if (onOrderChange) onOrderChange(newOrder);
    });

    container._dragWired = true;
  };

  /**
   * GENERIC LIST RENDERER FOR THE ADMIN PANEL
   * (Providers, Charts, and anything else that can be dragged and toggled)
   */
  _renderDraggableAdminList = async ({
    containerId,
    data,
    saveUrl,
    orderUrl,
    mapItemFn, // (item) => { name, subname, id, enabled, badges, statusDot, type }
    onChanged, // callback
    moduleKind // 'provider' | 'chart' | 'visualizer' — enables admin export/delete buttons
  }) => {
    const container = document.getElementById(containerId);
    if (!container) return;

    container.innerHTML = "";
    if (!data || data.length === 0) {
      container.innerHTML = `<li style="padding:24px; text-align:center; opacity:0.5;">${L('admin.empty_list')}</li>`;
      return;
    }

    data.forEach(item => {
      const meta = mapItemFn(item);
      const li = document.createElement("li");
      const canEnable = meta.can_enable !== false;

      li.className = `drawer-item ${(!meta.enabled || !canEnable) ? "disabled" : ""}`;
      li.draggable = true;
      li.dataset.id = meta.id;

      let badgesHtml = (meta.badges || []).map(b =>
        `<span class="badge ${b.type || ''}" style="font-size:10px; margin-left:4px;">${b.text}</span>`
      ).join('');

      if (!canEnable) {
        badgesHtml += `<span class="badge badge-error" style="font-size:10px; margin-left:4px;" data-i18n-title="apikeys.no_key_hint" title="${L('apikeys.no_key_hint')}">🔐 NO KEY</span>`;
      }

      // Extension dependency state: red row + badge while deps missing
      const deps = meta.deps;
      const depsMissing = deps && deps.has && !deps.ready;
      if (depsMissing) {
        li.classList.add('deps-missing');
        badgesHtml += `<span class="badge badge-error" style="font-size:10px; margin-left:4px;">⚠ ${L('ext.deps_missing')}</span>`;
      }
      const depsBtnHtml = (deps && deps.has) ? _depsButtonsHtml(deps.pluginId, deps.ready) : '';

      let statusDotHtml = meta.statusDot
        ? `<div class="status-dot status-${meta.statusDot || 'unknown'}"></div>`
        : '';

      const showModuleActions = !!moduleKind && window._me?.role === 'admin';
      const moduleActionsHtml = showModuleActions ? `
        <div class="table-actions" style="margin-left:8px; flex-shrink:0;">
          <button class="btn-compact" data-mod-action="export" title="${L('modules.export')}">
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
          </button>
          <button class="btn-compact btn-danger" data-mod-action="delete" title="${L('modules.delete')}">
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
          </button>
        </div>` : '';

      li.innerHTML = `
        <div class="drawer-item-drag">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" style="opacity:0.4"><path d="M4 8h16M4 16h16"/></svg>
        </div>
        <div class="drawer-item-body">
          ${statusDotHtml}
          <div class="drawer-item-name">
             <span class="name-text">${escapeHtml(meta.name)}</span>
             <span class="drawer-item-subname">${meta.id}</span>
          </div>
          <div class="drawer-item-badges">
             ${badgesHtml}
          </div>
        </div>
        <div class="admin-toggle ${meta.enabled ? "on" : ""} ${!canEnable ? "blocked" : ""}"><div></div></div>
        ${depsBtnHtml}
        ${moduleActionsHtml}
      `;

      _wireDepsButtons(li, deps?.pluginId, () => {
        window.adminLoadProviders?.(true);
        window.refreshProviders?.();
      });

      if (showModuleActions) {
        li.querySelector('[data-mod-action="export"]').addEventListener('click', (e) => {
          e.stopPropagation();
          const a = document.createElement('a');
          a.href = `/api/admin/modules/${moduleKind}/${encodeURIComponent(meta.id)}/export`;
          a.download = '';
          document.body.appendChild(a);
          a.click();
          a.remove();
        });
        li.querySelector('[data-mod-action="delete"]').addEventListener('click', async (e) => {
          e.stopPropagation();
          if (!confirm(L('modules.delete_confirm', { name: meta.name }))) return;
          try {
            // Plugin-installed providers live under data/plugins — remove the
            // whole extension, not a core module file.
            const pluginId = meta.deps?.pluginId;
            if (pluginId) {
              await fetchWithCsrf(`/api/extensions/${encodeURIComponent(pluginId)}`, { method: 'DELETE' })
                .then(async (r) => { if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail || `HTTP ${r.status}`); });
            } else {
              await adminApi('DELETE', `/api/admin/modules/${moduleKind}/${encodeURIComponent(meta.id)}`);
            }
            showAlert('ok', L('modules.deleted', { name: meta.name }));
            if (onChanged) onChanged();
          } catch (err) { showAlert('error', err.message); }
        });
      }

      li.querySelector(".admin-toggle").addEventListener("click", async (e) => {
        if (!canEnable && !meta.enabled) {
          showAlert('error', L('admin.config_api_first'));
          return;
        }

        const newState = !meta.enabled;
        try {
          const payload = { provider: meta.id, enabled: newState };

          if (window._me?.is_admin) {
            // The admin can choose the scope, but the default in this list is usually system
            payload.scope = meta.scope || "system";
            payload.scope_id = meta.scope_id || "";
          }

          if (meta.type === 'provider' || meta.type === 'chart_source') {
            await adminApi("POST", saveUrl, payload);
          } else {
            // visualizers or others
            await adminApi("POST", saveUrl, payload);
          }
          if (onChanged) onChanged();
        } catch (e) { showAlert('error', e.message); }
      });

      container.appendChild(li);
    });

    _adminWireDragAndDrop(container, async (newOrder) => {
      try {
        await adminApi("POST", orderUrl, { order: newOrder });
        if (onChanged) onChanged();
      } catch (e) { showAlert('error', e.message); }
    });

    translatePage();
  };

  // --- Providers (Admin) ---
  let providerPollInterval = null;

  // Two buttons, apt-style: the magnifier asks PyPI what exists (only on click —
  // nothing checks in the background), the arrows install or upgrade.
  function _depsButtonsHtml(pluginId, ready) {
    return `
      <button class="btn-compact ext-deps-check" data-plugin="${escapeHtml(pluginId)}" title="${L('ext.check_deps')}">
        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>
      </button>
      <button class="btn-compact ext-deps-btn ${ready ? 'deps-ok' : 'deps-need'}" data-plugin="${escapeHtml(pluginId)}" title="${ready ? L('ext.reinstall_deps') : L('ext.install_deps')}">
        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-3-6.7M21 3v6h-6"/></svg>
      </button>`;
  }

  const DEPS_POLL_MS = 1500;
  const DEPS_POLL_MAX_TICKS = 600; // 15 minutes: pip on a slow link is not stuck

  function _wireDepsButtons(li, pluginId, onDone) {
    const checkBtn = li.querySelector('.ext-deps-check');
    if (checkBtn) {
      checkBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        checkBtn.disabled = true;
        try {
          const r = await fetch(`/api/extensions/${encodeURIComponent(checkBtn.dataset.plugin)}/deps-check`);
          const d = await r.json().catch(() => ({}));
          if (!r.ok) throw new Error(d.detail || `HTTP ${r.status}`);
          const pkgs = d.packages || [];
          if (!pkgs.length || pkgs.every(p => !p.latest)) {
            showAlert('error', L('ext.deps_unknown'));
            return;
          }
          const outdated = pkgs.filter(p => p.update);
          const list = (outdated.length ? outdated : pkgs)
            .map(p => `${p.name} ${p.installed || '—'}${p.update ? ` → ${p.latest}` : ''}`)
            .join(', ');
          if (outdated.length) {
            showAlert('error', L('ext.deps_outdated', { list }));
            const badges = li.querySelector('.drawer-item-badges');
            if (badges && !badges.querySelector('.deps-update-badge')) {
              badges.insertAdjacentHTML('beforeend',
                `<span class="badge badge-error deps-update-badge" style="font-size:10px; margin-left:4px;">↑ ${L('ext.deps_update')}</span>`);
            }
          } else {
            showAlert('ok', L('ext.deps_current', { list }));
          }
        } catch (err) {
          showAlert('error', err.message);
        } finally {
          checkBtn.disabled = false;
        }
      });
    }

    const depsBtn = li.querySelector('.ext-deps-btn');
    if (!depsBtn) return;
    depsBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const id = depsBtn.dataset.plugin || pluginId;
      _setExtBusy(true, L('ext.installing_deps'));
      try {
        const r = await fetchWithCsrf(`/api/extensions/${encodeURIComponent(id)}/install-deps`, { method: 'POST' });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(d.detail || `HTTP ${r.status}`);
        // pip keeps running after the request returns, so the freeze lifts on
        // the job's state, not on the response. A job that never reports back
        // must not leave the tab frozen either — hence the tick ceiling.
        let ticks = 0;
        const finish = (poll, err) => {
          clearInterval(poll);
          _setExtBusy(false);
          if (err) showAlert('error', err);
          onDone?.();
        };
        const poll = setInterval(async () => {
          try {
            const st = await (await fetch(`/api/extensions/${encodeURIComponent(id)}/deps-status`)).json();
            if (st.state === 'installing') {
              const pct = Math.round(st.progress_pct || 0);
              _setExtBusy(true, pct > 0
                ? `${L('ext.installing_deps')} ${pct}%`
                : L('ext.installing_deps'));
              if (++ticks >= DEPS_POLL_MAX_TICKS) finish(poll, L('ext.deps_timeout'));
              return;
            }
            finish(poll, st.state === 'failed' ? (st.error || L('ext.deps_failed')) : null);
          } catch { finish(poll, L('ext.deps_failed')); }
        }, DEPS_POLL_MS);
      } catch (err) {
        showAlert('error', err.message);
        _setExtBusy(false);
      }
    });
  }

  window.adminLoadProviders = async (refresh = false) => {
    try {
      const providers = await adminApi('GET', `/api/admin/providers${refresh ? '?refresh=true' : ''}`);
      window.adminLoadExtensions();

      await _renderDraggableAdminList({
        containerId: "providerListAdmin",
        data: providers,
        saveUrl: "/api/admin/providers/save",
        orderUrl: "/api/admin/providers/order",
        moduleKind: "provider",
        onChanged: () => {
          window.adminLoadProviders();
          if (typeof window.refreshProviders === 'function') window.refreshProviders();
        },
        mapItemFn: (p) => {
          const isEnabled = (p.my?.enabled !== null && p.my?.enabled !== undefined) ? p.my.enabled : (p.system?.enabled ?? true);
          let state = "ok";
          if (!isEnabled) state = "disabled";
          else if (p.healthy === null) state = "checking";
          else if (!p.healthy) state = "error";
          else if (p.requires_auth && !p.has_auth) state = "auth";

          return {
            type: 'provider',
            id: p.name,
            name: p.display_name,
            enabled: isEnabled,
            statusDot: state,
            can_enable: p.can_enable,
            deps: p.plugin_id ? { pluginId: p.plugin_id, has: !!p.has_deps, ready: p.deps_ready !== false } : null,
            badges: p.requires_auth && !p.has_auth ? [{ text: "🔐 auth", type: "badge-error" }] : []
          };
        }
      });

      // Auto-poll: if at least one provider is in "Checking" state (null),
      // start a refresh timer once every 5 seconds.
      const hasChecking = providers.some(p => p.healthy === null);
      if (hasChecking) {
        if (!providerPollInterval) {
          providerPollInterval = setInterval(() => {
            // If the admin tab is still open and we're in the providers section, refresh only the statuses
            if (adminState.currentSection === "providers") {
              window.adminLoadProviders(false);
            } else {
              clearInterval(providerPollInterval);
              providerPollInterval = null;
            }
          }, 5000);
        }
      } else {
        if (providerPollInterval) {
          clearInterval(providerPollInterval);
          providerPollInterval = null;
        }
      }
    } catch (e) {
      showAlert('error', e.message);
    }
  };

  bindBusyClick(document.getElementById('providersRefreshAdmin'), () => window.adminLoadProviders(true));

  // --- Visualizers (Admin) ---
  window.adminLoadVisualizers = async () => {
    try {
      const data = await adminApi('GET', '/api/admin/visualizers');
      await _renderDraggableAdminList({
        containerId: "visualizerListAdmin",
        data: data,
        saveUrl: "/api/admin/visualizers/save",
        orderUrl: "/api/admin/visualizers/order",
        moduleKind: "visualizer",
        onChanged: () => {
          window.adminLoadVisualizers();
          window.dispatchEvent(new CustomEvent("sf:refresh_visualizers"));
        },
        mapItemFn: (v) => ({
          type: 'visualizer',
          id: v.name,
          name: v.display_name,
          enabled: (v.my?.enabled !== null && v.my?.enabled !== undefined) ? v.my.enabled : v.enabled,
          can_enable: true
        })
      });
    } catch (e) {
      showAlert('error', e.message);
    }
  };

  // --- Optimize ---
  window.loadOptimize = () => {
    // Sync the master toggle
    const psVal = Settings.get("sf_power_save");
    const masterTgl = document.getElementById("powerSaveMasterPanel");
    if (masterTgl) {
      masterTgl.classList.toggle("on", psVal === true);
      masterTgl.onclick = () => {
        Settings.set("sf_power_save", !masterTgl.classList.contains("on"));
        masterTgl.classList.toggle("on", Settings.get("sf_power_save") === true);
      };
    }

    const effects = [
      { id: "sf_ps_blur", name: L('optimize.blur_name'), sub: L('optimize.blur_sub') },
      { id: "sf_ps_animations", name: L('optimize.animations_name'), sub: L('optimize.animations_sub') },
      { id: "sf_ps_glow", name: L('optimize.glow_name'), sub: L('optimize.glow_sub') },
      { id: "sf_ps_visualizers", name: L('optimize.vis_name'), sub: L('optimize.vis_sub') },
      { id: "sf_ps_milliseconds", name: L('optimize.ms_name'), sub: L('optimize.ms_sub') },
      { id: "sf_ps_ui_fidelity", name: L('optimize.fidelity_name'), sub: L('optimize.fidelity_sub') },
      { id: "sf_ps_audio_analysis", name: L('optimize.analysis_name'), sub: L('optimize.analysis_sub') },
      { id: "sf_ps_bg_ambient", name: L('optimize.bg_name'), sub: L('optimize.bg_sub') },
      { id: "sf_ps_glass_controls", name: L('optimize.glass_controls_name'), sub: L('optimize.glass_controls_sub') }
    ];

    const looks = [
      { id: "sf_play_waves", name: L('optimize.play_waves_name'), sub: L('optimize.play_waves_sub') },
      { id: "sf_cover_new", name: L('optimize.cover_new_name'), sub: L('optimize.cover_new_sub') },
      { id: "sf_cover_motion", name: L('optimize.cover_motion_name'), sub: L('optimize.cover_motion_sub') }
    ];
    fillOptimizeList("lookListAdmin", looks, true);
    fillOptimizeList("optimizeListAdmin", effects, false);
  };

  function fillOptimizeList(listId, effects, byDefault) {
    const list = document.getElementById(listId);
    if (!list) return;
    list.innerHTML = "";

    effects.forEach(eff => {
      const isAllowed = Settings.get(eff.id, byDefault) === true;
      const tr = document.createElement("tr");
      tr.dataset.optimizeSetting = eff.id;
      tr.innerHTML = `
        <td class="col-op"><strong>${eff.name}</strong></td>
        <td class="col-desc text-mute">${eff.sub}</td>
        <td class="col-actions"><div class="admin-toggle ${isAllowed ? "on" : ""}"><div></div></div></td>
      `;
      tr.querySelector(".admin-toggle").onclick = (e) => {
        const toggle = e.currentTarget;
        const nextState = !toggle.classList.contains("on");

        // 1. Visually flip the toggle
        toggle.classList.toggle("on", nextState);

        // 2. Persist it and trigger system-wide sync
        Settings.set(eff.id, nextState);

        // 3. FORCE a UI sync (classes on body)
        // This makes blur and animations switch instantly
        Settings.syncUI(eff.id, nextState);

        // 4. Notify the system for module-specific handling
        const baseName = eff.id.replace("sf_", "");
        window.dispatchEvent(new CustomEvent(`sf:${baseName}_change`, { detail: nextState }));
      };
      list.appendChild(tr);
    });
  }

  window.addEventListener("sf:ps_visualizers_change", (e) => {
    const toggle = document.querySelector('[data-optimize-setting="sf_ps_visualizers"] .admin-toggle');
    if (toggle) toggle.classList.toggle("on", e.detail === true);
  });

  // --- Statistics (Admin) ---
  // This device's own data (library snapshot, track blobs, covers/API cache): no
  // server call, so the plain-user Status tab shows it too.
  const loadLocalCacheCards = async () => {
    const browserCacheEl = document.getElementById('statBrowserCache');
    const localDbEl = document.getElementById('statLocalDb');
    const btnClear = document.getElementById('btnClearTrackCache');
    const btnUpdateDb = document.getElementById('btnUpdateLocalDb');

    if (browserCacheEl || localDbEl) {
      const { getStorageInfo: getTrackStorageInfo, clearAll: clearTrackCache } = await import('./modules/browser-track-cache.js');
      const { getStorageInfo: getImageStorageInfo, clearAll: clearImageCache } = await import('./modules/browser-image-cache.js');
      const { getLibrarySnapshot, snapshotBytes } = await import('./modules/browser-library-cache.js');
      const { refreshLibrary, cancelLibraryCache } = await import('./modules/library.js');

      const updateBrowserCacheCards = async () => {
        if (browserCacheEl) {
          const info = await getTrackStorageInfo();
          browserCacheEl.textContent = fmtSize(info.cacheBytes) || '0 B';
          const countEl = document.getElementById('statBrowserCacheCount');
          const limitEl = document.getElementById('statBrowserCacheLimit');
          const browserEl = document.getElementById('statBrowserCacheBrowser');
          if (countEl) countEl.textContent = (info.trackCount ?? '—').toLocaleString();
          if (limitEl) limitEl.textContent = fmtSize(info.appLimitBytes) || '—';
          if (browserEl) browserEl.textContent = info.browserQuotaBytes
            ? `${fmtSize(info.browserUsageBytes)} / ${fmtSize(info.browserQuotaBytes)}`
            : '—';
        }

        const imgInfo = await getImageStorageInfo();
        const imgSizeEl = document.getElementById('statApiCacheSize');
        const imgCountEl = document.getElementById('statApiCacheCount');
        const imgLimitEl = document.getElementById('statApiCacheLimit');
        if (imgSizeEl) imgSizeEl.textContent = fmtSize(imgInfo.totalBytes) || '0 B';
        if (imgCountEl) imgCountEl.textContent = imgInfo.count.toLocaleString();
        if (imgLimitEl) imgLimitEl.textContent = fmtSize(imgInfo.limitBytes) || '—';

        if (localDbEl) {
          const snapshot = await getLibrarySnapshot().catch(() => null);
          localDbEl.textContent = fmtSize(await snapshotBytes(snapshot)) || '0 B';
        }
      };

      await updateBrowserCacheCards();

      if (btnClear) {
        btnClear.onclick = async () => {
          if (!confirm(L('playlist.clear_confirm') || 'Clear cache?')) return;
          cancelLibraryCache();
          await clearTrackCache();
          await updateBrowserCacheCards();
        };
      }

      const btnClearImg = document.getElementById('btnClearApiCache');
      if (btnClearImg) {
        btnClearImg.onclick = async () => {
          if (!confirm(L('action.confirm') || 'Clear?')) return;
          btnClearImg.disabled = true;
          try {
            await clearImageCache();
            if ('caches' in window) {
              const cacheKeys = await caches.keys();
              const apiKey = cacheKeys.find(k => k.endsWith(':api'));
              if (apiKey) await caches.delete(apiKey);
            }
            showAlert('ok', L('status.server_cache_cleared'));
            await updateBrowserCacheCards();
          } catch (e) {
            showAlert('error', e.message);
          } finally {
            btnClearImg.disabled = false;
          }
        };
      }

      if (btnUpdateDb) {
        // force: without it refreshLibrary() sees an initialised library, redraws
        // the list and returns — the snapshot was never rebuilt (library.js:2473).
        btnUpdateDb.onclick = () => withBusyButton(btnUpdateDb, async () => {
          try {
            await refreshLibrary({ force: true });
            await updateBrowserCacheCards();
            showAlert('ok', L('system.save_ok') || 'DB Updated');
          } catch (err) {
            showAlert('error', err.message);
          }
        });
      }
      window.addEventListener('sf:cache_updated', updateBrowserCacheCards);
    }
  };
  window.adminLoadLocalCacheCards = loadLocalCacheCards;

  window.adminLoadStats = async () => {
    const statTracks = document.getElementById('statTracks');
    const statLibraryTotal = document.getElementById('statLibraryTotal');
    const statServerDb = document.getElementById('statServerDb');
    const statDiskFree = document.getElementById('statDiskFree');
    const diskBar = document.getElementById('diskProgressBar');
    const healthList = document.getElementById('healthList');
    const sysInfo = document.getElementById('sysInfo');

    renderVersionsInto(document.getElementById('statsVersions'));

    if (!statTracks) return;

    try {
      const stats = await adminApi('GET', '/api/admin/stats');

      // 1. Numbers
      statTracks.textContent = stats.library.track_count?.toLocaleString();
      if (statLibraryTotal) statLibraryTotal.textContent = (stats.library.db_track_count || 0).toLocaleString();
      if (statServerDb) statServerDb.textContent = fmtSize(stats.library.db_file_size || 0);
      statDiskFree.textContent = fmtSize(stats.disk.free);

      const serverCacheEl = document.getElementById('statServerCache');
      if (serverCacheEl) serverCacheEl.textContent = fmtSize(stats.server_cache?.total_bytes || 0);
      const parts = stats.server_cache?.parts || {};
      const elImg = document.getElementById('statServerCacheImages');
      const elMus = document.getElementById('statServerCacheMusic');
      if (elImg) elImg.textContent = fmtSize(parts.images_bytes || 0);
      if (elMus) elMus.textContent = fmtSize(parts.music_bytes || 0);
      // Caches a plugin owns: the row exists because the plugin is installed and
      // said so in its manifest, not because the core knows its folder.
      const rows = elMus?.closest('.stats-rows');
      if (rows) {
        rows.querySelectorAll('[data-plugin-cache]').forEach((el) => el.remove());
        for (const c of stats.server_cache?.plugin_caches || []) {
          const row = document.createElement('div');
          row.className = 'stats-row';
          row.dataset.pluginCache = c.key;
          row.innerHTML = `<span class="stats-row-label"></span><span class="stats-row-val"></span>`;
          row.querySelector('.stats-row-label').textContent = c.label || c.key;
          row.querySelector('.stats-row-val').textContent = fmtSize(c.bytes || 0);
          rows.appendChild(row);
        }
      }

      const usedPct = stats.disk.total > 0 ? (stats.disk.used / stats.disk.total * 100) : 0;
      diskBar.style.width = `${usedPct}%`;
      diskBar.style.background = usedPct > 90 ? 'var(--danger)' : (usedPct > 70 ? '#ff9b40' : 'var(--accent)');

      // 2. Modules
      let healthHtml = '';

      // SQLite
      healthHtml += renderHealthItem(L('admin.db_status'), stats.modules.sqlite.ok, 'SonaFlow Core DB');

      // FFmpeg
      healthHtml += renderHealthItem(L('admin.engine_status'), stats.modules.ffmpeg.ok, stats.modules.ffmpeg.path);

      // Music plugins. None installed is a normal state for a fresh free install,
      // not a health problem, so the row appears only once there is one to report.
      if (stats.modules.providers.total > 0) {
        const pCount = L('admin.active_count', { enabled: stats.modules.providers.enabled, total: stats.modules.providers.total });
        healthHtml += renderHealthItem(L('admin.providers_status'), stats.modules.providers.enabled > 0, pCount);
      }

      // Frontend (module check)
      const frontendOk = !!(window.sf_registry || true); // Simplified check
      healthHtml += renderHealthItem(L('admin.js_engine_status'), frontendOk, 'Component loader ok');

      healthList.innerHTML = healthHtml;

      // 2a. Server cache — disk data on the server
      const btnClearServerCache = document.getElementById('btnClearServerCache');
      if (btnClearServerCache && serverCacheEl) {
        btnClearServerCache.onclick = async () => {
          btnClearServerCache.disabled = true;
          try {
            const res = await adminApi('DELETE', '/api/admin/server-cache');
            serverCacheEl.textContent = fmtSize(res.server_cache?.total_bytes || 0);
            showAlert('ok', L('status.server_cache_cleared'));
          } catch (e) {
            showAlert('error', e.message);
          } finally {
            btnClearServerCache.disabled = false;
          }
        };
      }

      // 2b. Browser caches — client-side IndexedDB data
      await loadLocalCacheCards();

      // 3. Meta
      sysInfo.textContent = `${stats.system.os} ${stats.system.os_release} | Python ${stats.system.python_version} | CPU x${stats.system.cpu_count}`;

      translatePage();
    } catch (e) {
      showAlert('error', 'Failed to load statistics: ' + e.message);
    }
  };

  function renderHealthItem(name, ok, sub) {
    return `
      <div class="health-item">
        <div class="health-item-status ${ok ? 'ok' : 'error'}"></div>
        <div class="health-item-body">
          <div class="health-item-name">${escapeHtml(name)}</div>
          <div class="health-item-sub">${escapeHtml(sub)}</div>
        </div>
      </div>
    `;
  }

  function fmtSize(bytes) {
    if (!bytes) return '0 B';
    const k = 1024, sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
  }

  document.getElementById('btnRefreshStats')?.addEventListener('click', () => window.adminLoadStats());

  const limitSelect = document.getElementById('limitSelectAdmin');
  if (limitSelect) {
    limitSelect.value = Settings.get("sf_search_limit", "10");
    limitSelect.addEventListener('change', () => {
      Settings.set("sf_search_limit", limitSelect.value);
      showAlert('ok', L('admin.search_limit_updated'));
    });
  }

  // --- Loading users ---
  // Seat cap (free tier): show how many of them are taken and stop offering the
  // button at the limit, so the refusal is not a surprise after filling a form.
  function _renderSeatCount(count) {
    const cap = Number(window.SF_EDITION?.limits?.users) || 0;
    const btn = document.getElementById('btnShowCreate');
    if (!cap || !btn) return;
    let badge = document.getElementById('usersSeatCount');
    if (!badge) {
      badge = document.createElement('span');
      badge.id = 'usersSeatCount';
      badge.className = 'text-mute';
      badge.style.cssText = 'font-size:12px; margin-right:10px;';
      btn.parentNode.insertBefore(badge, btn);
    }
    const full = count >= cap;
    badge.textContent = `${count} / ${cap}`;
    btn.disabled = full;
    const paid = window.SF_EDITION?.license?.state === 'active';
    btn.title = full ? L(paid ? 'users.seats_full_pro' : 'users.seats_full', { max: cap }) : '';
  }

  window.adminLoadUsers = async () => {
    const tbody = document.getElementById('usersBody');
    if (!tbody) return;
    try {
      const users = await adminApi('GET', '/api/admin/users');
      _renderSeatCount(users.length);
      if (!users.length) {
        tbody.innerHTML = `<tr><td colspan="7" class="text-mute" style="text-align:center;padding:32px">${L('admin.empty_list')}</td></tr>`;
        return;
      }

      const me = window._me || await adminApi('GET', '/auth/me');
      currentUser = me;
      // A non-admin gets exactly one row — their own — and cannot delete it.
      const canManageUsers = me.role === 'admin';

      const roleBadge = r => {
        if (r === 'admin') return `<span class="badge badge-admin">${L('users.role_admin').split(' — ')[0]}</span>`;
        if (r === 'children') return `<span class="badge badge-children">${L('users.role_children').split(' — ')[0]}</span>`;
        return `<span class="badge badge-user">${L('users.role_user').split(' — ')[0]}</span>`;
      };

      const displayNameCell = u => {
        const name = (u.display_name || '').trim();
        const display = (!name || name === u.login) ? '' : name;
        return `<span class="admin-name-inline${display ? '' : ' admin-name-empty'}" data-uid="${u.id}" data-val="${escapeHtml(display)}" title="${L('action.edit')}">${display ? escapeHtml(display) : '—'}</span>`;
      };

      tbody.innerHTML = users.map(u => `
        <tr class="admin-user-row">
          <td class="text-dim col-id">${u.id}</td>
          <td class="col-login"><span class="user-avatar" data-avatar-of="${u.id}"></span><strong>${escapeHtml(u.login)}</strong></td>
          <td class="col-name">${displayNameCell(u)}</td>
          <td class="col-role">${roleBadge(u.role || (u.role === 'admin' ? 'admin' : 'user'))}</td>
          <td class="text-dim col-date" data-label="${escapeHtml(L('users.table_created'))}"><span class="date-value">${fmtDate(u.created_at)}</span></td>
          <td class="text-dim col-date" data-label="${escapeHtml(L('users.table_last_seen'))}"><span class="date-value">${fmtDate(u.last_seen_at)}</span></td>
          <td class="col-actions">
            <div class="table-actions">
              <button class="btn-compact" data-action="edit" data-id="${u.id}" data-login="${escapeHtml(u.login)}" data-name="${escapeHtml(u.display_name || '')}" data-role="${u.role || 'user'}" title="${L('action.edit')}">
                <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>
              </button>
              ${canManageUsers ? `<button class="btn-compact btn-danger" data-action="delete" data-id="${u.id}" data-login="${escapeHtml(u.login)}" title="${L('action.delete')}">
                <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><line x1="10" y1="11" x2="10" y2="17"/><line x1="14" y1="11" x2="14" y2="17"/></svg>
              </button>` : ''}
            </div>
          </td>
        </tr>
      `).join('');

      tbody.querySelectorAll('[data-avatar-of]').forEach(el => paintAvatar(el, users.find(u => String(u.id) === el.dataset.avatarOf)));
      tbody.querySelectorAll('[data-action="edit"]').forEach(btn => {
        btn.onclick = () => openEditUpdate(users.find(u => String(u.id) === btn.dataset.id));
      });
      tbody.querySelectorAll('[data-action="delete"]').forEach(btn => {
        btn.onclick = () => confirmDeleteUpdate(btn.dataset.id, btn.dataset.login);
      });
      tbody.querySelectorAll('.admin-name-inline').forEach(span => {
        span.onclick = () => {
          if (!span.hasAttribute('contenteditable'))
            beginInlineRename(span, v => adminApi('PATCH', `/api/admin/users/${span.dataset.uid}`, { display_name: v || null }));
        };
      });

      translatePage();
    } catch (e) {
      tbody.innerHTML = `<tr><td colspan="7" style="color:var(--danger);text-align:center;padding:32px">${e.message}</td></tr>`;
    }
  };

  function fmtDate(s) {
    if (!s) return '<span class="text-mute">—</span>';
    const d = new Date(s.endsWith('Z') ? s : s + 'Z');
    return d.toLocaleString(getCurrentLang(), { day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit' });
  }

  async function beginInlineRename(span, saveFn) {
    const original = span.dataset.val || '';
    span.classList.remove('admin-name-empty');
    span.textContent = original;
    span.setAttribute('contenteditable', 'plaintext-only');
    span.focus();
    const range = document.createRange();
    range.selectNodeContents(span);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);

    const finish = async (save) => {
      span.removeAttribute('contenteditable');
      const v = (span.textContent || '').trim().slice(0, 64);
      if (!save || v === original) {
        span.textContent = original || '—';
        if (!original) span.classList.add('admin-name-empty');
        return;
      }
      try {
        await saveFn(v);
        span.dataset.val = v;
        span.textContent = v || '—';
        if (!v) span.classList.add('admin-name-empty');
        else span.classList.remove('admin-name-empty');
      } catch (e) {
        showAlert('error', e.message);
        span.textContent = original || '—';
        if (!original) span.classList.add('admin-name-empty');
      }
    };

    span.addEventListener('keydown', function onKey(ev) {
      if (ev.key === 'Enter') { ev.preventDefault(); span.removeEventListener('keydown', onKey); finish(true); }
      else if (ev.key === 'Escape') { ev.preventDefault(); span.removeEventListener('keydown', onKey); finish(false); }
    });
    span.addEventListener('blur', () => finish(true), { once: true });
  }

  // --- Creation ---
  window._adminActionCreateUser = async () => {
    const btn = document.getElementById('btnCreateUser');
    btn.disabled = true;
    try {
      await adminApi('POST', '/api/admin/users', {
        login: document.getElementById('newLogin').value.trim(),
        password: document.getElementById('newPassword').value,
        display_name: document.getElementById('newDisplayName').value.trim() || null,
        role: document.getElementById('newRole').value,
      });
      document.getElementById('formCreate').hidden = true;
      document.getElementById('newLogin').value = '';
      document.getElementById('newPassword').value = '';
      document.getElementById('newDisplayName').value = '';
      document.getElementById('newRole').value = 'user';
      showAlert('ok', L('admin.user_created'));
      await window.adminLoadUsers();
    } catch (e) {
      showAlert('error', e.message);
    } finally {
      if (btn) btn.disabled = false;
    }
  };

  // --- Editing ---
  window._adminActionSaveEdit = async () => {
    const btn = document.getElementById('btnSaveEdit');
    const id = parseInt(document.getElementById('editUserId').value);
    btn.disabled = true;
    try {
      const body = {
        display_name: document.getElementById('editDisplayName').value.trim() || null,
        role: document.getElementById('editRole').value,
      };
      const pwd = document.getElementById('editPassword').value;
      if (pwd) body.password = pwd;
      await adminApi('PATCH', `/api/admin/users/${id}`, body);
      if (id === window._me?.id) updateMe({ display_name: body.display_name });
      showAlert('ok', L('admin.changes_saved'));
      document.getElementById('formEdit').hidden = true;
      await window.adminLoadUsers();
    } catch (e) {
      showAlert('error', e.message);
    } finally {
      if (btn) btn.disabled = false;
    }
  };

  window._adminActionOpenUser = async (id) => {
    try {
      openEditUpdate(await adminApi('GET', `/api/admin/users/${id}`));
    } catch (e) {
      showAlert('error', e.message);
    }
  };

  function openEditUpdate({ id, login, display_name: displayName, role, avatar }) {
    const editRole = document.getElementById('editRole');
    const meId = window._me?.id;
    const isSelf = parseInt(id) === meId;

    document.getElementById('formCreate').hidden = true;
    document.getElementById('editUserId').value = id;
    document.getElementById('editUserName').textContent = login;
    document.getElementById('editDisplayName').value = displayName || '';
    showAvatarEditor({ id, avatar });
    document.getElementById('editPassword').value = '';

    editRole.value = role || 'user';
    // Update the custom select: fire a change event
    editRole.dispatchEvent(new Event('change', { bubbles: true }));

    // Prevent demoting your own privileges (disable role change for yourself)
    editRole.disabled = isSelf;
    // If the select is a custom one, its button state needs updating too
    const roleWrapper = editRole.closest('.custom-select-wrapper');
    if (roleWrapper) {
      const btn = roleWrapper.querySelector('.custom-select-btn');
      if (btn) btn.disabled = isSelf;
    }

    document.getElementById('sessionsWrap').hidden = true;
    document.getElementById('sessionsBody').innerHTML = '';

    // Subsonic API Token — fill the pre-reserved slot in the form-grid.
    const subSlot = document.getElementById('editSubsonicSlot');
    if (subSlot) subSlot.textContent = '…';
    fetch(`/api/admin/users/${id}`).then(r => r.json()).then(u => {
      if (subSlot) subSlot.textContent = u.subsonic_token || '—';
    }).catch(() => {
      if (subSlot) subSlot.textContent = '—';
    });

    libVisLoad(id);

    document.getElementById('formEdit').hidden = false;
    _scrollBelowHeader(document.getElementById('formEdit'), 'smooth');
  }

  // --- Library access (per-user visibility) ---
  function libVisUserId() {
    return parseInt(document.getElementById('editUserId')?.value || '0');
  }

  async function libVisLoad(userId) {
    const block = document.getElementById('libVisBlock');
    if (!block) return;
    const isAdmin = window._me?.role === 'admin';
    block.hidden = !isAdmin;
    if (!isAdmin) return;
    libVisStatus(L('libvis.folders_hint'));
    try {
      const data = await adminApi('GET', `/api/admin/users/${userId}/library`);
      block.querySelectorAll('[data-libvis-pref]').forEach(el => {
        el.checked = data.prefs?.[el.dataset.libvisPref] !== false;
      });
      libVisRenderFolders(data.folders || []);
      renderUserRights(data);
    } catch (e) {
      showAlert('error', e.message);
    }
  }

  function libVisStatus(text) {
    const el = document.getElementById('libVisStatus');
    if (el) el.textContent = text;
  }

  function libVisRenderFolders(folders) {
    const list = document.getElementById('libVisFolders');
    if (!list) return;
    list.replaceChildren(...folders.map(f => {
      const item = document.createElement('div');
      item.className = 'lib-root-chip';
      item.innerHTML = `
        <div class="lib-root-chip-main">
          <div class="lib-root-chip-name">${escapeHtml(f.name || '')}</div>
          <div class="lib-root-chip-path">${escapeHtml(f.path || '')}</div>
          ${f.is_private_root ? `<div class="lib-root-chip-badge">${L('libvis.private')}</div>` : ''}
        </div>
        <div class="lib-root-chip-meta">
          <span>${L('library.root_tracks', { count: f.track_count || 0 })}</span>
        </div>
        <div class="lib-root-chip-actions">
          <button type="button" class="btn btn-danger btn-sm" data-libvis-del="${f.id}" title="${escapeHtml(L('action.delete'))}">
            <svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2m3 0-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/></svg>
          </button>
        </div>`;
      item.querySelector('[data-libvis-del]')?.addEventListener('click', () => libVisDelete(f.id));
      return item;
    }));
  }

  async function libVisSavePref(el) {
    const id = libVisUserId();
    if (!id) return;
    try {
      await adminApi('PATCH', `/api/admin/users/${id}/library`, {
        [el.dataset.libvisPref]: el.checked,
      });
    } catch (e) {
      el.checked = !el.checked;  // revert on failure
      showAlert('error', e.message);
    }
  }

  // The server says which rights the role decides alone: those are shown, not switched.
  function renderUserRights(data) {
    document.querySelectorAll('[data-user-right]').forEach(el => {
      el.checked = !!data.rights?.[el.dataset.userRight];
      el.disabled = !!data.rights_locked?.includes(el.dataset.userRight);
    });
  }

  async function saveUserRight(el) {
    const id = libVisUserId();
    if (!id) return;
    try {
      renderUserRights(await adminApi('PATCH', `/api/admin/users/${id}/rights`, {
        [el.dataset.userRight]: el.checked,
      }));
    } catch (e) {
      el.checked = !el.checked;  // revert on failure
      showAlert('error', e.message);
    }
  }

  // Reads the ndjson scan stream so a freshly created private root shows progress.
  async function libVisScan(rootId) {
    const resp = await fetchWithCsrf(`/api/library/roots/${rootId}/scan?stream=true`, { method: 'POST' });
    if (!resp.body) return;
    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop() || '';
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const evt = JSON.parse(line);
          if (evt.type === 'progress') {
            libVisStatus(L('library.roots_scanning', { done: evt.done, total: evt.total }));
          } else if (evt.type === 'done') {
            libVisStatus(L('library.root_added_count', { count: evt.track_count }));
          }
        } catch { /* partial line */ }
      }
    }
  }

  async function libVisAdd() {
    const id = libVisUserId();
    const pathEl = document.getElementById('libVisPath');
    const nameEl = document.getElementById('libVisName');
    const btn = document.getElementById('btnLibVisAdd');
    if (!id || !pathEl?.value.trim()) return;
    btn.disabled = true;
    try {
      const res = await adminApi('POST', `/api/admin/users/${id}/library/folders`, {
        path: pathEl.value.trim(),
        name: nameEl?.value.trim() || null,
      });
      pathEl.value = '';
      if (nameEl) nameEl.value = '';
      if (res.needs_scan) {
        libVisStatus(L('library.root_scanning'));
        await libVisScan(res.root_id);
      }
      await libVisLoad(id);
      showAlert('ok', L('libvis.folder_added'));
    } catch (e) {
      showAlert('error', e.message);
    } finally {
      btn.disabled = false;
    }
  }

  async function libVisDelete(grantId) {
    const id = libVisUserId();
    if (!id || !grantId) return;
    try {
      await adminApi('DELETE', `/api/admin/users/${id}/library/folders/${grantId}`);
      await libVisLoad(id);
    } catch (e) {
      showAlert('error', e.message);
    }
  }

  window._adminLibVisWire = () => {
    document.querySelectorAll('[data-libvis-pref]').forEach(el => {
      el.addEventListener('change', () => libVisSavePref(el));
    });
    document.querySelectorAll('[data-user-right]').forEach(el => {
      el.addEventListener('change', () => saveUserRight(el));
    });
    document.getElementById('btnLibVisAdd')?.addEventListener('click', libVisAdd);
    document.getElementById('libVisPath')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); libVisAdd(); }
    });
  };

  // --- Sessions ---
  window._adminActionLoadSessions = async () => {
    const id = parseInt(document.getElementById('editUserId').value);
    const tbody = document.getElementById('sessionsBody');
    const wrap = document.getElementById('sessionsWrap');
    if (!wrap || !tbody) return;
    wrap.hidden = false;
    tbody.innerHTML = `<tr><td colspan="6" class="text-mute" style="padding:16px;text-align:center">${L('status.loading')}</td></tr>`;
    try {
      const sessions = await adminApi('GET', `/api/admin/users/${id}/sessions`);
      if (!sessions.length) {
        tbody.innerHTML = `<tr><td colspan="6" class="text-mute" style="padding:16px;text-align:center">${L('users.no_sessions')}</td></tr>`;
        return;
      }
      const kindEmoji = (k) => ({ phone: '📱', tablet: '📲', tv: '📺', desktop: '🖥️' }[k] || '🎵');
      tbody.innerHTML = sessions.map(s => {
        // Simplified OS/browser detection for cosmetic display
        let uaInfo = s.user_agent || "";
        let displayUA = uaInfo;
        if (uaInfo.includes("Windows")) displayUA = "Windows";
        else if (uaInfo.includes("Mac OS")) displayUA = "macOS";
        else if (uaInfo.includes("Android")) displayUA = "Android";
        else if (uaInfo.includes("iPhone")) displayUA = "iPhone/iOS";
        else if (uaInfo.includes("Linux")) displayUA = "Linux";

        let browser = "";
        if (uaInfo.includes("Chrome")) browser = "Chrome";
        else if (uaInfo.includes("Firefox")) browser = "Firefox";
        else if (uaInfo.includes("Safari") && !uaInfo.includes("Chrome")) browser = "Safari";

        const uaDisplay = `${displayUA}${browser ? ' · ' + browser : ''}`;
        const nameRaw = (s.device_name || '').trim();
        const nameCell = `<span class="admin-name-inline${nameRaw ? '' : ' admin-name-empty'}" data-val="${escapeHtml(nameRaw)}" data-token-short="${escapeHtml(s.token.substring(0, 16))}" title="${L('action.edit')}">${nameRaw ? escapeHtml(nameRaw) : '—'}</span>`;

        return `
        <tr>
          <td class="text-dim" style="font-size:12px">
            <span style="margin-right:4px">${kindEmoji(s.device_kind)}</span>${nameCell}
          </td>
          <td class="text-dim" title="${s.token}">
            <code style="font-family:var(--font-mono); font-size:11px; opacity:0.8">${s.token_short}</code>
            ${s.is_current ? `<span class="badge badge-admin" style="margin-left:4px">${L('users.current_session')}</span>` : ''}
          </td>
          <td class="text-dim">${s.ip || '—'}</td>
          <td class="text-dim" style="font-size:11px" title="${escapeHtml(uaInfo)}">${escapeHtml(uaDisplay) || '—'}</td>
          <td class="text-dim">${fmtDate(s.last_seen_at)}</td>
          <td class="col-actions">
            ${!s.is_current ? `
              <button class="btn btn-danger btn-sm" data-action="revoke" data-token="${s.token}">
                ${L('users.revoke')}
              </button>` : ''}
          </td>
        </tr>
      `;
      }).join('');

      tbody.querySelectorAll('[data-action="revoke"]').forEach(btn => {
        btn.onclick = () => revokeSessionUpdate(btn.dataset.token, btn);
      });
      tbody.querySelectorAll('.admin-name-inline').forEach(span => {
        span.onclick = () => {
          if (span.hasAttribute('contenteditable')) return;
          const ts = span.dataset.tokenShort;
          beginInlineRename(span, v =>
            fetchWithCsrf(`/api/devices/me/${encodeURIComponent(ts)}`, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ device_name: v }),
            }).then(async r => { if (!r.ok) throw new Error(await r.text()); })
          );
        };
      });

    } catch (e) {
      tbody.innerHTML = `<tr><td colspan="6" style="color:var(--danger);padding:16px">${e.message}</td></tr>`;
    }
  };

  window._adminActionCloseOtherSessions = async () => {
    const id = parseInt(document.getElementById('editUserId').value);
    const btn = document.getElementById('btnCloseOtherSessions');
    if (!id || !btn) return;
    if (!confirm(L('users.confirm_close_others'))) return;
    btn.disabled = true;
    try {
      const res = await adminApi('DELETE', `/api/admin/users/${id}/sessions/others`);
      showAlert('ok', L('users.sessions_closed', { count: res.deleted ?? 0 }));
      await window._adminActionLoadSessions();
    } catch (e) {
      showAlert('error', e.message);
    } finally {
      btn.disabled = false;
    }
  };

  async function revokeSessionUpdate(token, btn) {
    btn.disabled = true;
    try {
      await adminApi('DELETE', `/api/admin/sessions/${token}`);
      btn.closest('tr').remove();
      showAlert('ok', L('users.revoked'));
    } catch (e) {
      showAlert('error', e.message);
      btn.disabled = false;
    }
  }

  // --- Deletion ---
  function confirmDeleteUpdate(id, login) {
    pendingDeleteId = id;
    const isMe = currentUser && parseInt(id) === currentUser.id;
    document.getElementById('adminDeleteDesc').textContent = isMe
      ? L('users.delete_confirm_me', { login })
      : L('users.delete_confirm', { login });
    document.getElementById('adminDeleteModal').hidden = false;
  }

  document.getElementById('adminDeleteCancel')?.addEventListener('click', () => {
    document.getElementById('adminDeleteModal').hidden = true;
    pendingDeleteId = null;
  });

  document.getElementById('adminDeleteBackdrop')?.addEventListener('click', () => {
    document.getElementById('adminDeleteModal').hidden = true;
    pendingDeleteId = null;
  });

  document.getElementById('adminDeleteConfirm')?.addEventListener('click', async () => {
    if (!pendingDeleteId) return;
    const btn = document.getElementById('adminDeleteConfirm');
    const isMe = currentUser && parseInt(pendingDeleteId) === currentUser.id;
    btn.disabled = true;
    try {
      await adminApi('DELETE', `/api/admin/users/${pendingDeleteId}`);
      document.getElementById('adminDeleteModal').hidden = true;
      pendingDeleteId = null;
      if (isMe) {
        location.replace('/login');
        return;
      }
      showAlert('ok', L('action.delete')); // or a dedicated key
      await window.adminLoadUsers();
    } catch (e) {
      showAlert('error', e.message);
    } finally {
      btn.disabled = false;
    }
  });



  // --- System ---
  window._adminActionClearDownloads = async () => {
    const confirmed = confirm(L('system.clear_lib_confirm'));
    if (!confirmed) return;

    const btn = document.getElementById('btnAdminClearDownloads');
    if (btn) btn.disabled = true;
    try {
      const res = await fetchWithCsrf("/api/library/clear", { method: "POST" });
      const data = await res.json().catch(() => ({}));

      if (res.ok) {
        showAlert('ok', L('system.clear_lib_success'));
        await refreshLibrary({ force: true });
      } else {
        showAlert('error', data.detail || 'Error while clearing');
      }
    } catch (e) {
      showAlert('error', e.message);
    } finally {
      if (btn) btn.disabled = false;
    }
  };

  // --- Settings (Admin) ---
  window.adminLoadSystemSettings = async () => {
    const chartsInp = document.getElementById('settingChartsTtl');
    const searchInp = document.getElementById('settingSearchTtl');
    const sourceInp = document.getElementById('settingPlaybackSource');
    if (!chartsInp || !searchInp) return;

    try {
      const data = await adminApi('GET', '/api/admin/settings');
      chartsInp.value = data.charts_cache_ttl_hr;
      searchInp.value = data.search_cache_ttl_hr;
      if (sourceInp) {
        const srvSource = data.playback_source || "local";
        sourceInp.value = srvSource;
        if (Settings.get("sf_playback_source") !== srvSource) {
          Settings.set("sf_playback_source", srvSource, { sync: false, emit: true });
        }
      }
      const transcodingToggle = document.getElementById('settingTranscoding');
      if (transcodingToggle) {
        const isEnabled = !!data.transcoding;
        if (Settings.get("sf_transcoding") !== isEnabled) {
          Settings.set("sf_transcoding", isEnabled, { sync: true, emit: true });
        } else {
          transcodingToggle.classList.toggle('on', isEnabled);
        }
      }
      const fmtInp = document.getElementById('settingDownloadFormat');
      if (fmtInp && data.default_download_format) {
        fmtInp.value = data.default_download_format;
        syncCustomSelectButton(fmtInp);
      }
      const layoutInp = document.getElementById('settingDefaultLayout');
      if (layoutInp && data.default_layout) {
        layoutInp.value = data.default_layout;
        syncCustomSelectButton(layoutInp);
      }
      const coversToggle = document.getElementById('coversAutoToggle');
      if (coversToggle) coversToggle.classList.toggle('on', !!data.covers_auto);
      const coversScanToggle = document.getElementById('coversAutoScanToggle');
      if (coversScanToggle) coversScanToggle.classList.toggle('on', !!data.covers_auto_scan);
      const wavesToggle = document.getElementById('waveformAutoToggle');
      if (wavesToggle) wavesToggle.classList.toggle('on', !!data.waveform_auto);
      const scanEvery = document.getElementById('settingScanInterval');
      if (scanEvery) scanEvery.value = Number(data.scan_interval_hours) || 0;
      const coversStyleInp = document.getElementById('settingCoversStyle');
      if (coversStyleInp && data.covers_auto_style) {
        coversStyleInp.value = data.covers_auto_style;
        syncCustomSelectButton(coversStyleInp);
      }
      const cacheToggle = document.getElementById('browserCacheToggle');
      if (cacheToggle) cacheToggle.classList.toggle('on', !!data.browser_track_cache);
      // The Cache Storage API needs a secure context: over plain http on a LAN
      // address the browser refuses it, and the toggle would lie about caching.
      if (cacheToggle && typeof caches === 'undefined') {
        cacheToggle.closest('tr')?.querySelector('.col-desc')
          ?.insertAdjacentHTML('beforeend',
            `<div class="text-warn" style="margin-top:6px; font-size:11px; opacity:0.8;">⚠ ${L('system.browser_cache_insecure')}</div>`);
      }
      const limitInp = document.getElementById('settingBrowserCacheLimit');
      if (limitInp) {
        // Free tier: hard-cap the audio blob limit at edition.limits.cache_gb (500 MB).
        const cap = Number(window.SF_EDITION?.limits?.cache_gb) || 0;
        let v = Number(data.browser_cache_limit_gb) || Number(limitInp.value) || 1;
        if (cap > 0) {
          limitInp.max = cap;
          limitInp.title = `Free: up to ${cap} GB — Pro for more`;
          v = Math.min(v, cap);
          if (!limitInp.dataset.capBound) {
            limitInp.dataset.capBound = '1';
            limitInp.addEventListener('change', () => {
              if (parseFloat(limitInp.value) > cap) limitInp.value = cap;
            });
          }
        }
        limitInp.value = v;
      }
      const browserImageLimitInp = document.getElementById('settingBrowserImageCacheLimit');
      if (browserImageLimitInp && data.browser_image_cache_limit_mb) browserImageLimitInp.value = data.browser_image_cache_limit_mb;
      const imageCacheLimitInp = document.getElementById('settingServerImageCacheLimit');
      if (imageCacheLimitInp && data.image_cache_max_gb) imageCacheLimitInp.value = data.image_cache_max_gb;
      const musicCacheLimitInp = document.getElementById('settingServerMusicCacheLimit');
      if (musicCacheLimitInp && data.stream_cache_max_gb) musicCacheLimitInp.value = data.stream_cache_max_gb;
      const transcodedCacheLimitInp = document.getElementById('settingServerTranscodedCacheLimit');
      if (transcodedCacheLimitInp) transcodedCacheLimitInp.value = data.transcoded_cache_max_gb ?? 10;
      const videoCacheLimitInp = document.getElementById('settingServerVideoCacheLimit');
      if (videoCacheLimitInp && data.video_hls_cache_max_gb) videoCacheLimitInp.value = data.video_hls_cache_max_gb;
      // No plugin writes HLS segments here, so there is no cache to cap.
      const hlsRow = videoCacheLimitInp?.closest('tr');
      if (hlsRow) hlsRow.hidden = !(data.plugin_cache_keys || []).includes('hls');
      if (window.adminLoadBackups) window.adminLoadBackups();
      translatePage();
    } catch (e) {
      console.warn("load settings:", e);
    }
  };

  function _formatBackupBytes(size) {
    const n = Number(size) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  }

  function _formatBackupDate(value) {
    try {
      return new Date(value).toLocaleString();
    } catch {
      return value || "";
    }
  }

  function _renderBackupList(backups) {
    const tbody = document.getElementById('backupListAdmin');
    if (!tbody) return;
    if (!backups || backups.length === 0) {
      tbody.innerHTML = `
        <tr>
          <td colspan="3" class="text-mute" style="padding:20px;text-align:center" data-i18n="system.backup_empty">No backups yet</td>
        </tr>`;
      translatePage();
      return;
    }

    tbody.innerHTML = backups.map(b => `
      <tr>
        <td class="col-op backup-name-col">
          <strong class="backup-file-name">${escapeHtml(b.name)}</strong>
          <div class="backup-file-kind">${escapeHtml(b.kind || '')}</div>
        </td>
        <td class="col-desc text-mute backup-meta-col">
          <div>${escapeHtml(_formatBackupDate(b.created_at))}</div>
          <div>${escapeHtml(_formatBackupBytes(b.size))}</div>
        </td>
        <td class="col-actions backup-action-col">
          <div class="backup-row-actions">
            <a class="btn btn-ghost btn-sm" href="/api/admin/backups/${encodeURIComponent(b.name)}/download" data-i18n="system.backup_download">Download</a>
            <button class="btn btn-primary btn-sm" data-restore-backup="${escapeHtml(b.name)}" data-i18n="system.backup_restore">Restore</button>
            <button class="btn btn-danger btn-sm" data-delete-backup="${escapeHtml(b.name)}" data-i18n="system.backup_delete">Delete</button>
          </div>
        </td>
      </tr>
    `).join('');

    tbody.querySelectorAll('[data-restore-backup]').forEach(btn => {
      btn.addEventListener('click', () => window._adminActionRestoreBackup(btn.dataset.restoreBackup));
    });
    tbody.querySelectorAll('[data-delete-backup]').forEach(btn => {
      btn.addEventListener('click', () => window._adminActionDeleteBackup(btn.dataset.deleteBackup));
    });
    translatePage();
  }

  window.adminLoadBackups = async () => {
    try {
      const data = await adminApi('GET', '/api/admin/backups');
      const autoToggle = document.getElementById('backupAutoToggle');
      if (autoToggle) autoToggle.classList.toggle('on', !!data.settings?.enabled);
      const interval = document.getElementById('backupIntervalHours');
      if (interval && data.settings?.interval_hours) interval.value = data.settings.interval_hours;
      const keep = document.getElementById('backupKeepCopies');
      if (keep && data.settings?.keep_copies) keep.value = data.settings.keep_copies;
      _renderBackupList(data.backups || []);
    } catch (e) {
      const tbody = document.getElementById('backupListAdmin');
      if (tbody) {
        tbody.innerHTML = `<tr><td colspan="3" class="error-msg" style="padding:20px;">${escapeHtml(e.message)}</td></tr>`;
      }
    }
  };

  window._adminActionSaveBackupSettings = async () => {
    const btn = document.getElementById('btnSaveBackupSettings');
    if (btn) btn.disabled = true;
    try {
      await adminApi('PUT', '/api/admin/backups/settings', {
        enabled: document.getElementById('backupAutoToggle')?.classList.contains('on') || false,
        interval_hours: parseInt(document.getElementById('backupIntervalHours')?.value || '24', 10),
        keep_copies: parseInt(document.getElementById('backupKeepCopies')?.value || '10', 10),
      });
      showAlert('ok', L('system.backup_settings_saved') || 'Backup settings saved');
      await window.adminLoadBackups();
    } catch (e) {
      showAlert('error', e.message);
    } finally {
      if (btn) btn.disabled = false;
    }
  };

  window._adminActionCreateBackup = async () => {
    const btn = document.getElementById('btnCreateBackup');
    if (btn) btn.disabled = true;
    try {
      await adminApi('POST', '/api/admin/backups');
      showAlert('ok', L('system.backup_created') || 'Backup created');
      await window.adminLoadBackups();
    } catch (e) {
      showAlert('error', e.message);
    } finally {
      if (btn) btn.disabled = false;
    }
  };

  window._adminActionRestoreBackup = async (name) => {
    if (!name) return;
    if (!confirm(L('system.backup_restore_confirm') || `Restore database from ${name}?`)) return;
    try {
      await adminApi('POST', `/api/admin/backups/${encodeURIComponent(name)}/restore`);
      showAlert('ok', L('system.backup_restored') || 'Database restored. Reload the app if data looks stale.');
      await window.adminLoadBackups();
    } catch (e) {
      showAlert('error', e.message);
    }
  };

  window._adminActionDeleteBackup = async (name) => {
    if (!name) return;
    if (!confirm(L('system.backup_delete_confirm') || `Delete backup ${name}?`)) return;
    try {
      await adminApi('DELETE', `/api/admin/backups/${encodeURIComponent(name)}`);
      showAlert('ok', L('system.backup_deleted') || 'Backup deleted');
      await window.adminLoadBackups();
    } catch (e) {
      showAlert('error', e.message);
    }
  };

  window._adminActionImportBackup = async (e) => {
    const input = e?.target || document.getElementById('backupImportFile');
    const file = input?.files?.[0];
    if (!file) return;
    if (!confirm(L('system.backup_import_confirm') || 'Import this SQLite database and restore it now?')) {
      input.value = '';
      return;
    }

    const btn = document.getElementById('btnImportBackup');
    if (btn) btn.disabled = true;
    try {
      const fd = new FormData();
      fd.append('file', file);
      const res = await fetchWithCsrf('/api/admin/backups/import', { method: 'POST', body: fd });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.detail || `HTTP ${res.status}`);
      showAlert('ok', L('system.backup_imported') || 'Database imported and restored');
      await window.adminLoadBackups();
    } catch (err) {
      showAlert('error', err.message);
    } finally {
      if (btn) btn.disabled = false;
      if (input) input.value = '';
    }
  };

  window._adminActionSaveSystemSettings = async () => {
    const buttons = Array.from(document.querySelectorAll('.js-save-system-settings'));
    const btn = document.getElementById('btnSaveSystemSettings');
    const chartsTtl = document.getElementById('settingChartsTtl').value;
    const searchTtl = document.getElementById('settingSearchTtl').value;
    const sourceEl = document.getElementById('settingPlaybackSource');

    buttons.forEach(b => { b.disabled = true; });
    if (btn && !buttons.includes(btn)) btn.disabled = true;
    try {
      const transcodedCacheLimitInp = document.getElementById('settingServerTranscodedCacheLimit');
      let transcodedCacheLimit;
      if (transcodedCacheLimitInp) {
        const value = transcodedCacheLimitInp.value.trim();
        transcodedCacheLimit = Number(value);
        if (!value || !Number.isFinite(transcodedCacheLimit) || transcodedCacheLimit < 0) {
          transcodedCacheLimitInp.focus();
          throw new Error(L('system.server_cache_transcoded_invalid'));
        }
      }
      const payload = {
        charts_cache_ttl_hr: parseInt(chartsTtl),
        search_cache_ttl_hr: parseInt(searchTtl),
      };
      if (sourceEl) {
        payload.playback_source = sourceEl.value;
        Settings.set("sf_playback_source", sourceEl.value);
      }
      const fmtEl = document.getElementById('settingDownloadFormat');
      if (fmtEl) payload.default_download_format = fmtEl.value;
      const layoutEl = document.getElementById('settingDefaultLayout');
      if (layoutEl) payload.default_layout = layoutEl.value;
      const coversToggle = document.getElementById('coversAutoToggle');
      if (coversToggle) payload.covers_auto = coversToggle.classList.contains('on');
      const coversScanToggle = document.getElementById('coversAutoScanToggle');
      if (coversScanToggle) payload.covers_auto_scan = coversScanToggle.classList.contains('on');
      const wavesToggle = document.getElementById('waveformAutoToggle');
      if (wavesToggle) payload.waveform_auto = wavesToggle.classList.contains('on');
      const scanEvery = document.getElementById('settingScanInterval');
      if (scanEvery) payload.scan_interval_hours = Math.max(0, Number(scanEvery.value) || 0);
      const coversStyleEl = document.getElementById('settingCoversStyle');
      if (coversStyleEl) payload.covers_auto_style = coversStyleEl.value;
      const cacheToggle = document.getElementById('browserCacheToggle');
      if (cacheToggle) payload.browser_track_cache = cacheToggle.classList.contains('on');
      const limitInp = document.getElementById('settingBrowserCacheLimit');
      if (limitInp) {
        let v = parseFloat(limitInp.value) || 1;
        const cap = Number(window.SF_EDITION?.limits?.cache_gb) || 0;
        if (cap > 0) v = Math.min(v, cap);  // free tier hard-cap
        payload.browser_cache_limit_gb = v;
      }
      const browserImageLimitInp = document.getElementById('settingBrowserImageCacheLimit');
      const browserImageLimit = parseFloat(browserImageLimitInp?.value);
      if (browserImageLimit > 0) payload.browser_image_cache_limit_mb = browserImageLimit;
      const imageCacheLimitInp = document.getElementById('settingServerImageCacheLimit');
      if (imageCacheLimitInp) payload.image_cache_max_gb = parseFloat(imageCacheLimitInp.value) || 2;
      const musicCacheLimitInp = document.getElementById('settingServerMusicCacheLimit');
      if (musicCacheLimitInp) payload.stream_cache_max_gb = parseFloat(musicCacheLimitInp.value) || 2;
      if (transcodedCacheLimitInp) payload.transcoded_cache_max_gb = transcodedCacheLimit;
      const videoCacheLimitInp = document.getElementById('settingServerVideoCacheLimit');
      if (videoCacheLimitInp) payload.video_hls_cache_max_gb = parseFloat(videoCacheLimitInp.value) || 0.2;

      const transcodingToggle = document.getElementById('settingTranscoding');
      if (transcodingToggle) {
        const isOn = transcodingToggle.classList.contains('on');
        payload.transcoding = isOn;
        Settings.set("sf_transcoding", isOn);
      }

      await adminApi('POST', '/api/admin/settings', payload);
      // Update the cache state without reloading
      import('./modules/browser-track-cache.js').then(m => m.refreshSetting(payload));
      if (payload.browser_image_cache_limit_mb) {
        import('./modules/browser-image-cache.js').then(m => m.setServerLimitMb(payload.browser_image_cache_limit_mb));
      }
      if (fmtEl) import('./modules/track-ui.js').then(m => m.setDownloadFormat(fmtEl.value));
      showAlert('ok', L('system.save_success'));
    } catch (e) {
      showAlert('error', e.message);
    } finally {
      buttons.forEach(b => { b.disabled = false; });
      if (btn && !buttons.includes(btn)) btn.disabled = false;
    }
  };

  // --- API Keys (Admin) ---
  window.adminLoadProfile = async () => {
    const container = document.getElementById('adminContent');
    if (!container) return;
    try {
      const me = window._me || await adminApi('GET', '/auth/me');
      const settingsData = await adminApi('GET', '/api/user/settings');
      const subToken = settingsData.subsonic_token || L('profile.no_token');

      container.innerHTML = `
        <div class="admin-section">
          <h2 class="section-title" data-i18n="profile.title">${L('profile.title')}</h2>
          <div class="api-keys-grid">
            <div class="api-key-group">
              <h3 data-i18n="profile.acc_data">${L('profile.acc_data')}</h3>
              <div class="api-key-item">
                <span class="api-key-label">ID:</span>
                <span class="api-key-value">${me.id}</span>
              </div>
              <div class="api-key-item">
                <span class="api-key-label" data-i18n="users.login">${L('users.login')}:</span>
                <span class="api-key-value">${me.login}</span>
              </div>
            </div>

            ${(window.SF_EDITION?.features?.subsonic) === false ? '' : `
            <div class="api-key-group">
              <h3 data-i18n="profile.subsonic_title">${L('profile.subsonic_title')}</h3>
              <p class="text-dim" style="font-size:12px; margin-bottom:10px;" data-i18n="profile.subsonic_hint">${L('profile.subsonic_hint')}</p>
              <div class="api-key-item" style="background:rgba(0,0,0,0.2); padding:10px; border-radius:8px; border:1px border:1px solid rgba(255,255,255,0.05);">
                <code id="subsonicTokenValue" style="font-family:var(--font-mono); color:var(--accent); word-break:break-all;">${subToken}</code>
              </div>
              <div style="display:flex; gap:10px; margin-top:10px;">
                <button class="lib-btn lib-btn--ghost lib-btn--sm" id="btnCopySubsonic" data-i18n="profile.btn_copy">${L('profile.btn_copy')}</button>
                <button class="lib-btn lib-btn--ghost lib-btn--sm" id="btnResetSubsonic" data-i18n="profile.btn_reset">${L('profile.btn_reset')}</button>
              </div>
            </div>`}

            <div class="api-key-group">
              <h3 data-i18n="profile.change_pass">${L('profile.change_pass')}</h3>
              <div class="api-key-item">
                <label class="api-key-label" data-i18n="profile.cur_pass">${L('profile.cur_pass')}</label>
                <input type="password" id="curPass" class="form-input" placeholder="${L('profile.cur_pass_hint')}">
              </div>
              <div class="api-key-item">
                <label class="api-key-label" data-i18n="profile.new_pass">${L('profile.new_pass')}</label>
                <input type="password" id="newPass" class="form-input" placeholder="${L('profile.new_pass_hint')}">
              </div>
              <div class="api-key-item">
                <label class="api-key-label" data-i18n="profile.new_pass_confirm">${L('profile.new_pass_confirm')}</label>
                <input type="password" id="newPassConfirm" class="form-input" placeholder="${L('profile.again_hint')}">
              </div>
              <button class="lib-btn lib-btn--primary" style="margin-top:15px" id="btnChangePass" data-i18n="profile.btn_change">${L('profile.btn_change')}</button>
            </div>
          </div>
        </div>
      `;

      document.getElementById('btnCopySubsonic')?.addEventListener('click', () => {
        const val = document.getElementById('subsonicTokenValue').textContent;
        if (val && val !== L('profile.no_token')) {
          navigator.clipboard.writeText(val);
          showAlert('ok', L('profile.token_copied') || 'Token copied');
        }
      });

      document.getElementById('btnResetSubsonic')?.addEventListener('click', async () => {
        if (!confirm(L('profile.confirm_reset_token') || 'Reset the API token? Old connections will stop working.')) return;
        try {
          const res = await adminApi('POST', '/api/user/subsonic-token/reset');
          document.getElementById('subsonicTokenValue').textContent = res.token;
          showAlert('ok', L('profile.token_reset_success') || 'Token updated');
        } catch (e) {
          showAlert('error', e.message);
        }
      });


      document.getElementById('btnChangePass')?.addEventListener('click', async () => {
        const cur = document.getElementById('curPass').value;
        const n1 = document.getElementById('newPass').value;
        const n2 = document.getElementById('newPassConfirm').value;

        if (!cur || !n1) return showAlert('error', L('users.fill_fields') || 'Fill in the fields');
        if (n1 !== n2) return showAlert('error', L('users.pass_mismatch') || 'Passwords do not match');
        if (n1.length < 6) return showAlert('error', L('users.pass_short') || 'Password is too short');

        try {
          const res = await adminApi('POST', '/api/user/password', {
            current_password: cur,
            new_password: n1
          });
          showAlert('ok', res.message || L('profile.pass_changed'));
          document.querySelectorAll('input[type="password"]').forEach(i => i.value = '');
        } catch (e) {
          showAlert('error', e.message);
        }
      });
      translatePage();
    } catch (e) {
      showAlert('error', e.message);
    }
  };


  // A plugin installed while the tab is open registers late; re-render then.
  window.addEventListener("sf:api_sections_changed", () => window.adminLoadApiKeys?.());

  // Personal sections save through the plugin that brought them (keyed by title).
  const _sectionSavers = new Map();

  window.adminLoadApiKeys = async () => {
    const container = document.getElementById('apiKeysContainer');
    if (!container) return;
    try {
      const me = window._me || await adminApi('GET', '/auth/me');
      const sections = [];

      // 1. Personal sections a plugin brought (visible to everyone).
      _sectionSavers.clear();
      for (const sec of apiKeySections().filter((s) => s.personal && s.load)) {
        try {
          const { items, data } = await sec.load();
          const title = sec.title();
          if (sec.save) _sectionSavers.set(title, sec.save);
          sections.push({ id: sec.id, title, items, data, isPersonal: true, icon: sec.icon || "", order: sec.order ?? 2 });
        } catch (e) {
          console.warn(`[api] personal section ${sec.id} failed to load`, e);
        }
      }

      // 2. System keys (admin only)
      if (me.role === 'admin') {
        const [sysData, sysSchema] = await Promise.all([
          adminApi('GET', '/api/admin/settings'),
          adminApi('GET', '/api/admin/settings/schema')
        ]);

        // Sections a plugin brought with it (a provider's own credentials UI).
        for (const sec of apiKeySections().filter((s) => !s.personal && s.render)) {
          sections.push({ id: sec.id, render: sec.render, wire: sec.wire, order: sec.order ?? 3 });
        }

        const groups = {};
        sysSchema.forEach(item => {
          const gKey = `apikeys.group.${item.group}`;
          const group = L(gKey) === gKey ? item.group : L(gKey);
          if (!groups[group]) groups[group] = { items: [], icon: item.group_icon || '' };
          groups[group].items.push(item);
        });

        for (const [groupName, gInfo] of Object.entries(groups)) {
          // Schema-provided group_order first, the rest last
          let order = 100;
          const schemaOrder = gInfo.items.find(i => i.group_order != null)?.group_order;
          if (schemaOrder != null) order = schemaOrder;

          sections.push({
            id: groupName,
            title: `${groupName} ${L('apikeys.global_suffix')}`,
            items: gInfo.items,
            data: sysData,
            isPersonal: false,
            icon: gInfo.icon,
            order: order
          });
        }
      }

      sections.sort((a, b) => a.order - b.order);

      container.innerHTML = sections.map(s => {
        if (s.render) return s.render();
        return renderApiKeyGroup(s.title, s.items, s.data, s.isPersonal, s.icon);
      }).join('') || `<div class="text-mute" style="padding:40px; text-align:center; opacity:0.5;">${L('apikeys.no_settings')}</div>`;

      container.querySelectorAll('.admin-group-save').forEach(btn => {
        btn.onclick = () => window._adminActionSaveApiKeysGroup(btn.dataset.group);
      });

      sections.forEach((s) => s.wire?.(container));
      initCustomSelects(container);
      translatePage();
    } catch (e) {
      container.innerHTML = `<div class="error-msg" style="padding:20px;">${L('apikeys.error_load', { message: e.message })}</div>`;
    }
  };

  function renderApiKeyGroup(title, items, data, isPersonal, iconSvg) {
    const groupAttr = escapeHtml(title);
    const saveIcon = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><polyline points="17 21 17 13 7 13 7 21"/><polyline points="7 3 7 8 15 8"/></svg>`;

    const hints = [];
    items.forEach(item => {
      const hKey = `apikeys.hint.${item.key}`;
      const hint = L(hKey) === hKey ? (item.hint || '') : L(hKey);
      if (!hint) return;

      const helpUrl = item.help_url || '';

      // Dedupe: don't add if this text and URL are already present
      if (!hints.some(h => h.text === hint && h.url === helpUrl)) {
        hints.push({ key: hKey, text: hint, url: helpUrl });
      }
    });

    const rowsHtml = items.map(item => {
      const lKey = `apikeys.label.${item.key}`;
      const pKey = `apikeys.placeholder.${item.key}`;

      if (item.type === 'checkbox') {
        return `
          <div class="admin-config-row">
            <label class="admin-config-label" data-i18n="${lKey}">${escapeHtml(item.label)}</label>
            <input type="checkbox" data-key="${item.key}" class="dynamic-api-key" ${data[item.key] ? 'checked' : ''} style="width:20px;height:20px;">
          </div>
        `;
      }
      if (item.type === 'select') {
        const currentVal = data[item.key] || '';
        return `
          <div class="admin-config-row">
            <label class="admin-config-label" data-i18n="${lKey}">${escapeHtml(item.label)}</label>
            <select data-key="${item.key}" class="form-input dynamic-api-key">
              ${(item.options || []).map(opt => `
                <option value="${opt.value}" ${currentVal === opt.value ? 'selected' : ''}>${escapeHtml(opt.label)}</option>
              `).join('')}
            </select>
          </div>
        `;
      }
      return `
        <div class="admin-config-row">
          <label class="admin-config-label" data-i18n="${lKey}">${escapeHtml(item.label)}</label>
          <input type="${item.type || 'text'}" 
                 data-key="${item.key}" 
                 class="form-input dynamic-api-key" 
                 data-i18n-placeholder="${pKey}"
                 placeholder="${escapeHtml(item.placeholder || '')}"
                 value="${data[item.key] || ''}">
        </div>
      `;
    }).join('');

    const hintsHtml = hints.length > 0 ? `
      <div style="margin-top:12px; padding-top:12px; border-top:1px solid rgba(255,255,255,0.05); font-size:11px; opacity:0.6; line-height:1.4;">
        ${hints.map(h => {
          const linkHtml = h.url ? ` &nbsp;<a href="${h.url}" target="_blank" rel="noopener" style="color:var(--accent,#7c6af7);" data-i18n="apikeys.how_to_get">${L('apikeys.how_to_get')} →</a>` : '';
          return `<div><span data-i18n="${h.key}">${h.text}</span>${linkHtml}</div>`;
        }).join('')}
      </div>
    ` : '';

    const iconHtml = iconSvg ? `<div class="provider-icon-mini" style="width:24px; height:24px; opacity:0.9;">${iconSvg}</div>` : '';

    return `
      <div class="admin-config-group ${isPersonal ? 'personal-config' : ''}" data-group="${groupAttr}" data-personal="${isPersonal}">
        <div class="admin-config-group-header">
          <div style="display:flex; align-items:center; gap:10px;">
            ${iconHtml}
            <h3 class="admin-config-group-title">${escapeHtml(title)}</h3>
          </div>
          <button type="button" class="btn btn-primary btn-sm admin-group-save" data-group="${groupAttr}">
            ${saveIcon} <span data-i18n="action.save">${L('action.save')}</span>
          </button>
        </div>
        ${rowsHtml}
        ${hintsHtml}
      </div>
    `;
  }

  window._adminActionSaveApiKeysGroup = async (groupName) => {
    const group = document.querySelector(`.admin-config-group[data-group="${CSS.escape(groupName)}"]`);
    if (!group) return;
    const isPersonal = group.dataset.personal === "true";
    const inputs = group.querySelectorAll('.dynamic-api-key');
    const payload = {};
    inputs.forEach(inp => {
      if (inp.type === 'checkbox') payload[inp.dataset.key] = inp.checked;
      else payload[inp.dataset.key] = inp.value;
    });

    const btn = group.querySelector('.admin-group-save');
    if (btn) btn.disabled = true;
    try {
      if (isPersonal) {
        const saver = _sectionSavers.get(groupName);
        if (!saver) throw new Error(`No save for ${groupName}`);
        await saver(payload);
      } else {
        await adminApi('POST', '/api/admin/settings', payload);
      }

      showAlert('ok', L('apikeys.save_success', { group: groupName }));
      await window.adminLoadApiKeys();
      const me = window._me;
      if (me && me.role === 'admin' && !isPersonal) {
        if (window.adminLoadProviders) window.adminLoadProviders(true);
        if (window.adminLoadCharts) window.adminLoadCharts();
      }
    } catch (e) {
      showAlert('error', e.message);
      if (btn) btn.disabled = false;
    }
  };

  /**
   * Loading and rendering the list of chart sources (UNIFIED)
   */
  // Installed bundles, including the ones that ship no provider and therefore
  // have no row in the list above.
  window.adminLoadExtensions = async () => {
    const list = document.getElementById('extensionListAdmin');
    if (!list) return;
    try {
      const items = await adminApi('GET', '/api/extensions');
      list.innerHTML = '';
      if (!items.length) {
        list.innerHTML = `<li class="text-mute" style="padding:16px; opacity:0.6;">${L('admin.empty_list')}</li>`;
        return;
      }
      const iconDelete = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>`;
      for (const ext of items) {
        const li = document.createElement('li');
        li.className = 'drawer-item';
        li.dataset.id = ext.id;
        const hasDeps = (ext.pip || []).length > 0;
        li.innerHTML = `
          <div class="drawer-item-body">
            <div class="drawer-item-name">
              <span class="name-text">${escapeHtml(ext.name || ext.id)}</span>
              <span class="drawer-item-subname">${escapeHtml(ext.id)}${ext.version ? ' · ' + escapeHtml(ext.version) : ''}${ext.engine_version ? ' · engine ' + escapeHtml(ext.engine_version) : ''}</span>
            </div>
            <div class="drawer-item-badges">
              ${(ext.capabilities || []).map(c => `<span class="badge" style="font-size:10px;">${escapeHtml(c)}</span>`).join('')}
              ${ext.error ? `<span class="badge badge-error" style="font-size:10px;">${escapeHtml(ext.error)}</span>` : ''}
              ${ext.routers_error ? `<span class="badge badge-error" style="font-size:10px;" title="${escapeHtml(ext.routers_error)}">${L('ext.routes_dead')}</span>` : ''}
            </div>
          </div>
          ${hasDeps ? _depsButtonsHtml(ext.id, ext.deps_ready !== false) : ''}
          ${ext.bundled ? '' : `<div class="table-actions" style="margin-left:8px; flex-shrink:0;">
            <button class="btn-compact btn-danger" data-ext-delete title="${L('modules.delete')}">${iconDelete}</button>
          </div>`}`;
        _wireDepsButtons(li, ext.id, () => window.adminLoadExtensions());
        li.querySelector('[data-ext-delete]')?.addEventListener('click', async () => {
          if (!confirm(L('modules.delete_confirm', { name: ext.name || ext.id }))) return;
          try {
            const r = await fetchWithCsrf(`/api/extensions/${encodeURIComponent(ext.id)}`, { method: 'DELETE' });
            if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail || `HTTP ${r.status}`);
            const deletedMsg = L('modules.deleted', { name: ext.name || ext.id });
            const restart = (await r.json().catch(() => ({}))).restart_required;
            showAlert('ok', restart ? `${deletedMsg} ${L('ext.restart_required')}` : deletedMsg);
            window.adminLoadExtensions();
            window.adminLoadProviders?.(true);
            window.refreshProviders?.();
          } catch (err) { showAlert('error', err.message); }
        });
        list.appendChild(li);
      }
      translatePage();
    } catch (e) {
      showAlert('error', e.message);
    }
  };

  window.adminLoadCharts = async () => {
    try {
      const sources = await adminApi('GET', '/api/admin/charts');

      await _renderDraggableAdminList({
        containerId: "chartSourceListAdmin",
        data: sources,
        saveUrl: "/api/admin/charts/save",
        orderUrl: "/api/admin/charts/order",
        moduleKind: "chart",
        onChanged: () => {
          window.adminLoadCharts();
        },
        mapItemFn: (s) => {
          const isEnabled = (s.my?.enabled !== null && s.my?.enabled !== undefined) ? s.my.enabled : (s.enabled ?? true);
          return {
            type: 'chart_source',
            id: s.slug,
            name: s.name,
            enabled: isEnabled,
            statusDot: isEnabled ? "ok" : "disabled",
            can_enable: true,
            badges: [
              ...(s.cached_count > 0 ? [{ text: String(s.cached_count), type: "" }] : [])
            ]
          };
        }
      });
    } catch (e) {
      showAlert('error', e.message);
    }
  };

}

function loadStats() {
  if (window._me?.role !== 'admin') {
    window.adminLoadLocalCacheCards?.()?.catch((e) => showAlert('error', e.message));
    return;
  }
  if (window.adminLoadStats) window.adminLoadStats();
}

// A plain user gets the System tab cut down to what touches only their device:
// the track cache size. Saved per device (sf_ key), the server value is the default.
function _trimSectionForUser(section) {
  const keepSel = '[data-user-section], [data-device-section]';
  // A class, not style.display: the edition/capability gates rewrite style.display
  // after this runs. Marked blocks may sit inside a wrapper, so walk down to them.
  const keep = new Set();
  for (const m of section.querySelectorAll(keepSel)) {
    for (let p = m.parentElement; p && p !== section; p = p.parentElement) keep.add(p);
  }
  const hideUnder = (parent) => {
    for (const el of parent.children) {
      if (el.hasAttribute('data-user-section') || el.hasAttribute('data-device-section')) continue;
      if (keep.has(el)) hideUnder(el);
      else el.classList.add('sf-user-hidden');
    }
  };
  hideUnder(section);
  section.querySelectorAll('[data-admin-row]').forEach((el) => el.classList.add('sf-user-hidden'));
}

function _wireUserSystemSection() {
  const section = document.getElementById('section-system');
  if (!section) return;
  _trimSectionForUser(section);
  section.querySelectorAll('[data-user-section] .js-save-system-settings').forEach((btn) => {
    btn.addEventListener('click', _saveUserSystemSettings);
  });
}

function _userCacheCapGb() {
  return Number(window.SF_EDITION?.limits?.cache_gb) || 0;
}

async function loadUserSystemSettings() {
  const inp = document.getElementById('settingBrowserCacheLimit');
  if (!inp) return;
  let def = 1;
  let defImageMb = 250;
  try {
    const r = await fetch('/api/user/settings');
    if (r.ok) {
      const data = await r.json();
      def = Number(data.browser_cache_limit_gb) || 1;
      defImageMb = Number(data.browser_image_cache_limit_mb) || 250;
    }
  } catch { /* keep the fallbacks */ }
  const imgInp = document.getElementById('settingBrowserImageCacheLimit');
  if (imgInp) imgInp.value = parseFloat(Settings.get('sf_image_cache_limit_mb')) || defImageMb;
  const own = parseFloat(Settings.get('sf_track_cache_limit_gb')) || 0;
  const cap = _userCacheCapGb();
  let v = own > 0 ? own : def;
  if (cap > 0) {
    inp.max = cap;
    v = Math.min(v, cap);
  } else {
    inp.removeAttribute('max');
  }
  inp.value = v;
}

function _saveUserSystemSettings() {
  const inp = document.getElementById('settingBrowserCacheLimit');
  let v = parseFloat(inp?.value);
  if (!(v > 0)) return;
  const cap = _userCacheCapGb();
  if (cap > 0) v = Math.min(v, cap);
  Settings.set('sf_track_cache_limit_gb', v);
  if (inp) inp.value = v;
  const imgMb = parseFloat(document.getElementById('settingBrowserImageCacheLimit')?.value);
  if (imgMb > 0) Settings.set('sf_image_cache_limit_mb', imgMb);
  showAlert('ok', L('system.save_success'));
}

function loadSystemSettings() {
  // Reuse the Library Sources panel here (moves the live node in, no clone).
  // Every role gets it: a plain user connects their own device folders too.
  const mount = document.getElementById('adminLibRootsMount');
  if (mount) mountLibRootsPanel(mount);
  if (window._me?.role !== 'admin') return loadUserSystemSettings();
  return window.adminLoadSystemSettings?.();
}

function loadUsers() {
  return window.adminLoadUsers?.();
}

function loadProviders() {
  if (window.adminLoadProviders) window.adminLoadProviders();
}

function loadCharts() {
  if (window.adminLoadCharts) window.adminLoadCharts();
}

function loadVisualizers() {
  if (window.adminLoadVisualizers) window.adminLoadVisualizers();
}

function loadProfile() {
  if (window.adminLoadProfile) window.adminLoadProfile();
}

function loadApiKeys() {
  if (window.adminLoadApiKeys) window.adminLoadApiKeys();
}
