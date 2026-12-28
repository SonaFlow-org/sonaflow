/**
 * Burger menu
 * Settings bindings live in settings-panel.js.
 */

import { L, translatePage, setLanguage, getCurrentLang } from "./modules/i18n.js";
import { Settings, prepareUserLogout } from "./modules/storage-sync.js";
import { getCookie, fetchWithCsrf, formatBytes, escapeHtml, demoRefused } from "./utils.js";
import { paintAvatar } from "./modules/avatar.js";
import { warmLibraryCache, cancelLibraryCache } from "./modules/library.js";
import { getCachedKeys, getTotalSize, isEnabled as cacheEnabled } from "./modules/browser-track-cache.js";
import { getTrackCacheKeys } from "./modules/playback-availability.js";
import { libState } from "./modules/state.js";
import { renderVersionsInto } from "./modules/version-info.js";
import { clearApiSnapshots } from "./modules/api-cache.js";

let _menuInitialized = false;
let _shares = null;
let _collapseAllExceptFn = null;

export function collapseDrawerSectionsExcept(exceptHeaderId) {
  _collapseAllExceptFn?.(exceptHeaderId);
}

export async function initBurgerMenu() {
  if (_menuInitialized) return;

  if (!document.getElementById("settingsDrawer")) {
    const resp = await fetch("/static/components/burger-menu.html");
    const html = await resp.text();
    document.body.insertAdjacentHTML("beforeend", html);
  }

  const drawer = document.getElementById("settingsDrawer");
  const backdrop = document.getElementById("drawerBackdrop");
  const closeBtn = document.getElementById("drawerClose");
  const langSelect = document.getElementById("langSelect");
  const accountBtn = document.getElementById("drawerAccountButton");
  // No server, no account to show: the header carries the brand instead.
  const brand = document.getElementById("drawerBrand");
  if (brand && window.SF_EDITION?.sf_server === false) brand.hidden = false;

  if (!drawer) return;

  const setOpen = (open) => {
    drawer.hidden = !open;
    backdrop.hidden = !open;
    document.body.classList.toggle("drawer-open", open);
    if (!open) {
      drawer.classList.remove("submenu-open");
      for (const level of drawer.querySelectorAll(".drawer-level--sub")) {
        level.classList.remove("active");
        level.hidden = true;
      }
      drawer.querySelector(".drawer-level--main").hidden = false;
    }
  };

  window.openSettingsDrawer = (submenu = null) => {
    translatePage();
    updateAdminLabel();
    setOpen(true);
    _refreshCacheSize?.();
    _shares?.refreshSharesPanel?.();
    if (submenu) setTimeout(() => openSubmenu(submenu), 50);
  };
  window.closeSettingsDrawer = () => setOpen(false);

  closeBtn?.addEventListener("click", () => setOpen(false));
  backdrop?.addEventListener("click", () => setOpen(false));

  const openSubmenu = (id) => {
    const target = {
      "providers": document.getElementById("drawerSubProviders"),
      "charts": document.getElementById("drawerSubCharts"),
    }[id];
    if (!target) return;
    for (const level of drawer.querySelectorAll(".drawer-level--sub")) {
      level.hidden = true;
      level.classList.remove("active");
    }
    target.hidden = false;
    requestAnimationFrame(() => {
      target.classList.add("active");
      drawer.classList.add("submenu-open");
    });
  };

  const closeSubmenu = () => {
    drawer.classList.remove("submenu-open");
    const active = drawer.querySelector(".drawer-level--sub.active");
    if (active) {
      active.classList.remove("active");
      setTimeout(() => { if (!drawer.classList.contains("submenu-open")) active.hidden = true; }, 300);
    }
  };

  for (const item of drawer.querySelectorAll("[data-submenu]")) {
    item.addEventListener("click", () => openSubmenu(item.dataset.submenu));
  }
  for (const btn of drawer.querySelectorAll(".drawer-back")) {
    btn.addEventListener("click", closeSubmenu);
  }

  if (langSelect) {
    langSelect.disabled = false;
    langSelect.value = getCurrentLang();
    langSelect.addEventListener("change", () => {
      setLanguage(langSelect.value);
      updateAdminLabel();
    });
  }

  window.addEventListener("sf:logout_requested", async () => {
    setOpen(false);
    await prepareUserLogout();
    await fetchWithCsrf("/auth/logout", { method: "POST" }).catch(() => {});
    await clearApiSnapshots();
    location.replace("/login");
  });

  const _collapseAllExcept = (exceptHeaderId) => {
    const list = [
      { hId: "drawerDevicesHeader", bId: "drawerDevicesBody", key: "sf_remote_panel_collapsed" },
      { hId: "drawerSharesHeader", bId: "drawerSharesBody", key: "sf_shares_panel_collapsed" },
      { hId: "drawerVizHeader", bId: "drawerVizBody", key: "sf_viz_collapsed" },
      { hId: "drawerPlaybackHeader", bId: "drawerPlaybackBody", key: "sf_playback_collapsed" },
      { hId: "drawerSystemHeader", bId: "drawerSystemBody", key: "sf_system_collapsed" },
      { hId: "drawerLicenseHeader", bId: "drawerLicenseBody", key: "sf_license_collapsed" }
    ];
    list.forEach(item => {
      if (item.hId === exceptHeaderId) return;
      const header = document.getElementById(item.hId);
      const body = document.getElementById(item.bId);
      if (header && body) {
        body.hidden = true;
        header.setAttribute("aria-expanded", "false");
        try { localStorage.setItem(item.key, "1"); } catch {}
      }
    });
  };
  _collapseAllExceptFn = _collapseAllExcept;

  const openSettingsAt = async (target) => {
    setOpen(false);
    collapsePlayer();
    (await import("./admin-ui.js")).openAdminAt(target);
  };

  accountBtn?.addEventListener("click", () => {
    const me = window._me;
    if (me?.id && !demoRefused("GET", "/api/admin/users")) {
      openSettingsAt({ section: "users", userId: me.id });
      return;
    }
    const body = document.getElementById("drawerDevicesBody");
    const header = document.getElementById("drawerDevicesHeader");
    if (!body || !header) return;
    _collapseAllExcept("drawerDevicesHeader");
    body.hidden = false;
    header.setAttribute("aria-expanded", "true");
    try { Settings.set("sf_remote_panel_collapsed", "0", { sync: true, emit: false }); } catch {}
    body.scrollIntoView({ block: "nearest" });
  });

  // Lazy: the panel ships only in editions that have sharing.
  if ((window.SF_EDITION?.features?.sharing) !== false) {
    import("./modules/shares-panel.js")
      .then((m) => { _shares = m; m.initSharesPanel(); })
      .catch((e) => console.warn("shares panel unavailable", e));
  }

  const _initCollapsible = (headerId, bodyId, storageKey, defaultCollapsed = true) => {
    const header = document.getElementById(headerId);
    const body = document.getElementById(bodyId);
    if (!header || !body) return;
    const collapsed = localStorage.getItem(storageKey) !== "0" ? defaultCollapsed : false;
    body.hidden = collapsed;
    header.setAttribute("aria-expanded", String(!collapsed));
    header.addEventListener("click", () => {
      const nowCollapsed = !body.hidden;
      body.hidden = nowCollapsed;
      header.setAttribute("aria-expanded", String(!nowCollapsed));
      try { localStorage.setItem(storageKey, nowCollapsed ? "1" : "0"); } catch {}
    });
  };

  _initCollapsible("drawerVizHeader", "drawerVizBody", "sf_viz_collapsed");
  _initCollapsible("drawerPlaybackHeader", "drawerPlaybackBody", "sf_playback_collapsed");
  _initCollapsible("drawerSystemHeader", "drawerSystemBody", "sf_system_collapsed");

  const collapsibles = [
    { hId: "drawerDevicesHeader", bId: "drawerDevicesBody" },
    { hId: "drawerSharesHeader", bId: "drawerSharesBody" },
    { hId: "drawerVizHeader", bId: "drawerVizBody" },
    { hId: "drawerPlaybackHeader", bId: "drawerPlaybackBody" },
    { hId: "drawerSystemHeader", bId: "drawerSystemBody" }
  ];
  collapsibles.forEach(item => {
    const header = document.getElementById(item.hId);
    if (!header) return;
    header.addEventListener("click", () => {
      const body = document.getElementById(item.bId);
      if (body && body.hidden) {
        _collapseAllExcept(item.hId);
      }
    }, { capture: true });
  });

  const collapsePlayer = () => {
    if (document.body.classList.contains("player-expanded")) {
      const btnExpandDesktop = document.getElementById("playerExpandToggleDesktop");
      const btnExpandMobile = document.getElementById("playerExpandToggle");
      if (btnExpandDesktop && window.getComputedStyle(btnExpandDesktop).display !== "none") {
        btnExpandDesktop.click();
      } else if (btnExpandMobile) {
        btnExpandMobile.click();
      }
    }
  };
  document.getElementById("drawerAdmin")?.addEventListener("click", () => {
    setOpen(false);
    collapsePlayer();
  });

  const paintMe = () => {
    const me = window._me;
    const nameEl = document.getElementById("drawerUsername");
    if (nameEl) nameEl.textContent = me.display_name || me.login;
    paintAvatar(document.getElementById("drawerAvatar"), me);
  };

  const updateAdminLabel = () => {
    const me = window._me;
    const adminLabel = document.getElementById("drawerAdminLabel");
    if (adminLabel && me) {
      adminLabel.textContent = (me.role === 'admin') ? L('admin.control_panel') : L('admin.settings');
    }
  };

  (async () => {
    try {
      const me = window._me || (window._mePromise ? await window._mePromise : null) || await (await fetch("/auth/me")).json();
      window._me = me;
      paintMe();
      window.addEventListener("sf:me_updated", paintMe);
      
      const adminLink = document.getElementById("drawerAdmin");
      if (adminLink) adminLink.removeAttribute("hidden");

      if (me.role === 'admin') {
        document.getElementById("burgerTranscodingItem")?.removeAttribute("hidden");
      }

      updateAdminLabel();
    } catch {}
  })();

  // Cache section
  const _getLibraryTracksForCacheStats = () => {
    if (Array.isArray(libState.cache?.all) && libState.cache.all.length) {
      return libState.cache.all;
    }
    try {
      const cached = JSON.parse(localStorage.getItem("sf_library_cache_v1") || "[]");
      return Array.isArray(cached) ? cached : [];
    } catch {
      return [];
    }
  };

  const _refreshCacheSize = async () => {
    const sizeEl = document.getElementById("drawerCacheSize");
    const countEl = document.getElementById("drawerCacheCount");
    if (!sizeEl && !countEl) return;
    const tracks = _getLibraryTracksForCacheStats();

    if (!cacheEnabled()) {
      if (sizeEl) sizeEl.textContent = L('admin.visualizer_off');
      if (countEl) countEl.textContent = `0/${tracks.length}`;
      return;
    }

    const bytes = await getTotalSize();
    if (sizeEl) sizeEl.textContent = bytes > 0 ? formatBytes(bytes) : "0 B";

    if (countEl) {
      const cachedKeys = await getCachedKeys();
      if (tracks.length > 0) {
        const cached = tracks.reduce((sum, track) => {
          const isCached = getTrackCacheKeys(track).some(k => cachedKeys.has(k));
          return sum + (isCached ? 1 : 0);
        }, 0);
        if (cachedKeys.size > cached) {
          countEl.textContent = `${cachedKeys.size} (${cached}/${tracks.length})`;
        } else {
          countEl.textContent = `${cached}/${tracks.length}`;
        }
      } else {
        countEl.textContent = `${cachedKeys.size}`;
      }
    }
  };

  const warmBtn = document.getElementById("drawerCacheWarmBtn");
  const cancelBtn = document.getElementById("drawerCacheCancelBtn");
  const progressEl = document.getElementById("drawerCacheProgress");
  const progressBar = document.getElementById("drawerCacheProgressBar");
  const progressText = document.getElementById("drawerCacheProgressText");

  let _cacheWarming = false;

  const _setCacheWarming = (on) => {
    _cacheWarming = on;
    if (warmBtn) warmBtn.disabled = on;
    if (progressEl) progressEl.style.display = on ? "block" : "none";
    if (!on && progressBar) progressBar.style.width = "0%";
  };

  const cacheItem = document.getElementById("drawerCacheItem");
  const openCacheSettings = () => openSettingsAt({ section: "system", anchor: "browserCacheHead" });
  cacheItem?.addEventListener("click", (e) => { if (!e.target.closest("button")) openCacheSettings(); });
  cacheItem?.addEventListener("keydown", (e) => {
    if (e.target === cacheItem && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); openCacheSettings(); }
  });

  warmBtn?.addEventListener("click", () => {
    if (_cacheWarming) return;
    warmLibraryCache();
  });

  cancelBtn?.addEventListener("click", () => {
    cancelLibraryCache();
  });

  window.addEventListener("sf:cache_warmup_progress", (e) => {
    const { done, total, cancelled } = e.detail;
    if (cancelled || (total > 0 && done >= total)) {
      _setCacheWarming(false);
      _refreshCacheSize();
      return;
    }
    _setCacheWarming(true);
    if (progressBar) progressBar.style.width = `${Math.round((done / total) * 100)}%`;
    if (progressText) progressText.textContent = L("cache.progress", { done, total });
  });

  window.addEventListener("sf:cache_updated", _refreshCacheSize);
  _refreshCacheSize();

  document.getElementById("drawerAboutItem")?.addEventListener("click", () => {
    setOpen(false);
    openAboutModal();
  });

  _menuInitialized = true;
  window.dispatchEvent(new CustomEvent("sf:burger_ready"));
}

export function openBurger(submenu = null) {
  window.openSettingsDrawer?.(submenu);
}

export function closeBurger() {
  window.closeSettingsDrawer?.();
}

function openAboutModal() {
  document.getElementById("aboutModal")?.remove();

  const modal = document.createElement("div");
  modal.id = "aboutModal";
  modal.className = "modal about-modal";

  const version = window.APP_VERSION || "0.0.0";

  modal.innerHTML = `
    <div class="modal-backdrop"></div>
    <div class="modal-dialog about-dialog" role="dialog" aria-modal="true">
      <button class="about-close" type="button" aria-label="${escapeHtml(L("action.close"))}">
        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>
      </button>

      <div class="about-hero">
        <img class="about-logo" src="/static/img/logo.webp" alt="SonaFlow">
        <div class="about-title">SonaFlow</div>
        <div class="about-version">v${escapeHtml(version)}</div>
        <a class="about-site" href="https://sonaflow.org" target="_blank" rel="noopener">sonaflow.org</a>
      </div>

      <div class="about-info-group">
        ${escapeHtml(L(window.SF_EDITION?.play ? "about.description_play" : "about.description"))}
      </div>

      <div class="about-versions" id="aboutVersions"></div>

      <div class="about-footer">
        <button class="donate-btn" type="button">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z"/></svg>
          <span>${escapeHtml(L("about.donate"))}</span>
        </button>
      </div>
    </div>
  `;

  const close = () => modal.remove();
  modal.querySelector(".modal-backdrop").addEventListener("click", close);
  modal.querySelector(".about-close").addEventListener("click", close);
  modal.querySelector(".donate-btn").addEventListener("click", () => {
    // A link or other action could go here in the future
  });

  document.body.appendChild(modal);
  renderVersionsInto(modal.querySelector("#aboutVersions"));
}
