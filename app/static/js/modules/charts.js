/**
 * Charts view logic
 */

import { api } from "../api.js";
import { chartsState } from "./state.js";
import { createSearchableDropdown } from "./searchable-dropdown.js";
import { escapeHtml, cssEscape } from "../utils.js";
import { renderTrack } from "./search.js";
import { coverPoolFrom } from "./track-ui.js";
import { playTrack } from "../player.js";
import { tracePlayback, trackRef, registerQueueSourceContext } from "../player/state.js";
import { scheduleStorageSave, Settings } from "./storage-sync.js";
import { animateTransition, bindBusyClick, showToast } from "./ui-utils.js";
import { attachSwipe } from "./gestures.js";
import { L, translatePage } from "./i18n.js";

// DOM references
let _chartsSourceTabs, _chartsContent, _chartsCountryDropdown;

function initDOM() {
  if (_chartsSourceTabs) return;
  _chartsSourceTabs = document.querySelector("#chartsSourceTabs");
  _chartsContent = document.querySelector("#chartsContent");
  _chartsCountryDropdown = document.querySelector("#chartsCountryDropdown");
}

export function initChartsListeners() {
  bindBusyClick(document.getElementById("chartsRefreshBtn"), () => {
    // Refresh only the currently open source, bypassing both client and server cache.
    if (chartsState.initialized && chartsState.activeSlug) {
      const slug = chartsState.activeSlug;
      delete chartsState.cache[`${slug}:${chartsState.country}`];
      return loadChartSource(slug, true);
    }
    return initChartsView(true);
  });
  document.getElementById("chartsShuffleBtn")?.addEventListener("click", shuffleCharts);

  registerQueueSourceContext("charts", () => (
    chartsState.activeSlug ? { slug: chartsState.activeSlug, country: chartsState.country } : null
  ));
  window.addEventListener("sf:jump_to_track", (e) => {
    const { track, hash, ctx } = e.detail || {};
    if (!track || String(hash || "").replace(/^#\/?/, "") !== "charts") return;
    e.detail.handled = true;
    _jumpToChartTrack(track, ctx).catch((err) => console.warn("charts jump failed:", err));
  });

  window.addEventListener("sf:chart_country_change", (e) => {
    const newCountry = e.detail;
    if (newCountry && chartsState.country !== newCountry) {
      chartsState.country = newCountry;
      if (chartsState.dropdown) chartsState.dropdown.setValue(newCountry);
      if (chartsState.activeSlug) {
        loadChartSource(chartsState.activeSlug);
      }
    }
  });
}

// One owner per init: the cover jump and the route change both ask for it.
let _initPromise = null;
export function initChartsView(forceRefresh = false) {
  initDOM();
  // Already drawn: the rendered chart stays in its hidden view.
  if (chartsState.initialized && !forceRefresh) return Promise.resolve();
  if (_initPromise && !forceRefresh) return _initPromise;
  const p = _initChartsView(forceRefresh).finally(() => {
    if (_initPromise === p) _initPromise = null;
  });
  _initPromise = p;
  return p;
}

async function _initChartsView(forceRefresh) {

  if (_chartsContent && !_chartsContent.dataset.swipeAttached) {
    attachSwipe(_chartsContent, {
      getSideContent: (direction) => getChartsSwipeContent(direction),
      onLeft: (isSwipe) => {
        const tabs = [..._chartsSourceTabs.querySelectorAll(".result-tab")];
        const activeIdx = tabs.findIndex(t => t.classList.contains("active"));
        if (activeIdx >= 0 && activeIdx < tabs.length - 1) {
          const nextTab = tabs[activeIdx + 1];
          if (isSwipe) loadChartSource(nextTab.dataset.slug);
          else _switchChartSource(nextTab.dataset.slug, "next");
        }
      },
      onRight: (isSwipe) => {
        const tabs = [..._chartsSourceTabs.querySelectorAll(".result-tab")];
        const activeIdx = tabs.findIndex(t => t.classList.contains("active"));
        if (activeIdx > 0) {
          const prevTab = tabs[activeIdx - 1];
          if (isSwipe) loadChartSource(prevTab.dataset.slug);
          else _switchChartSource(prevTab.dataset.slug, "prev");
        }
      }
    });
    _chartsContent.dataset.swipeAttached = "true";
  }

  if (forceRefresh) {
    chartsState.cache = {};
    chartsState.initialized = false;
  }

  if (_chartsSourceTabs) _chartsSourceTabs.innerHTML = `<span class="charts-loading-hint">${L("search.loading")}</span>`;
  if (_chartsContent) _chartsContent.innerHTML = renderChartSkeleton();

  try {
    const [sources] = await Promise.all([
      api.chartSources(chartsState.country),
      _initCountrySelect(),
    ]);

    // Pre-populate the cache with info about data availability in the DB
    for (const s of sources) {
      if (s.cached_count > 0) {
        const targetCountry = (!s.supports_country && s.effective_country) ? s.effective_country : chartsState.country;
        const key = `${s.slug}:${targetCountry}`;
        if (!chartsState.cache[key]) {
          chartsState.cache[key] = { loaded: false, tracks: [], count: s.cached_count };
        }
      }
    }
    chartsState.sources = sources;
    chartsState.initialized = true;
    renderChartSourceTabsUI();

    const first = sources.find(s => s.available);
    if (first) {
      await loadChartSource(first.slug);
    } else {
      if (_chartsContent) _chartsContent.innerHTML = `<div class="empty">${L("charts.no_sources")}</div>`;
    }
  } catch (e) {
    if (_chartsSourceTabs) _chartsSourceTabs.innerHTML = `<div class="error-msg">${L("charts.load_error", { msg: e.message })}</div>`;
    if (_chartsContent) _chartsContent.innerHTML = "";
  }
}

async function _initCountrySelect() {
  initDOM();
  try {
    const countries = await api.chartCountries();

    chartsState.dropdown = createSearchableDropdown({
      container: _chartsCountryDropdown,
      options: countries,
      initialValue: chartsState.country,
      onChange: (newVal) => {
        const prev = chartsState.country;
        chartsState.country = newVal;
        Settings.set("sf_chart_country", chartsState.country);

        if (chartsState.activeSlug) {
          delete chartsState.cache[`${chartsState.activeSlug}:${prev}`];
          loadChartSource(chartsState.activeSlug);
        }
        _updateCountryHints();
      }
    });
  } catch (e) {
    console.warn("chart countries:", e);
  }
}

export async function _updateCountryHints() {
  initDOM();
  if (!_chartsSourceTabs || !chartsState.activeSlug) return;

  const activeSrc = chartsState.sources.find(s => s.slug === chartsState.activeSlug);
  const supportsCountry = activeSrc ? activeSrc.supports_country : true;

  if (_chartsCountryDropdown) {
    _chartsCountryDropdown.style.opacity = supportsCountry ? "1" : "0.5";
    _chartsCountryDropdown.style.pointerEvents = supportsCountry ? "auto" : "none";
    _chartsCountryDropdown.title = supportsCountry ? "" : L("charts.no_country_support");
  }

  if (chartsState.dropdown) {
    try {
      const countries = await api.chartCountries(chartsState.activeSlug);
      chartsState.dropdown.updateOptions(countries);

      if (supportsCountry) {
        // If the current country isn't available for this source, reset to WW,
        // and if WW isn't available either (a source with its own short list), use the first item.
        if (!countries.find(c => c.code === chartsState.country)) {
          const fallback = countries.find(c => c.code === "WW") ? "WW" : (countries[0]?.code || "WW");
          console.log(`Country ${chartsState.country} not supported by ${chartsState.activeSlug}, falling back to ${fallback}`);
          chartsState.country = fallback;
          chartsState.dropdown.setValue(fallback);
          Settings.set("sf_chart_country", fallback);
        } else {
          chartsState.dropdown.setValue(chartsState.country);
        }
      } else {
        // Generic fallback: if the source is local, show its "native" country from the backend config
        if (activeSrc && activeSrc.effective_country) {
          chartsState.dropdown.setValue(activeSrc.effective_country);
        }
      }
    } catch (e) {
      console.warn("Failed to refresh country list for source:", e);
    }
  }
}

export function renderChartSourceTabsUI() {
  initDOM();
  if (!_chartsSourceTabs) return;
  _chartsSourceTabs.innerHTML = "";
  const enabledSources = JSON.parse(localStorage.getItem("sf_enabled_charts") || "[]");

  for (const s of chartsState.sources) {
    if (enabledSources.length > 0 && !enabledSources.includes(s.slug)) continue;

    const btn = document.createElement("button");
    btn.className = "result-tab";
    btn.dataset.slug = s.slug;
    if (!s.available) {
      btn.dataset.state = "empty";
      btn.disabled = true;
      btn.title = L("charts.api_key_required");
    }
    const cached = chartsState.cache[`${s.slug}:${chartsState.country}`];
    let count = "";
    if (cached) {
      count = cached.loaded ? cached.tracks.length : (cached.count || "");
    } else if (s.cached_count) {
      count = s.cached_count;
    }
    btn.innerHTML = `${escapeHtml(s.name)} <span class="tab-count">${count}</span>`;
    btn.addEventListener("click", () => {
      if (btn.disabled || btn.classList.contains("active")) return;
      const tabs = [..._chartsSourceTabs.querySelectorAll(".result-tab")];
      const oldIdx = tabs.findIndex(t => t.classList.contains("active"));
      const newIdx = tabs.indexOf(btn);
      const direction = newIdx > oldIdx ? "next" : "prev";

      _switchChartSource(s.slug, direction);
    });
    _chartsSourceTabs.appendChild(btn);
  }
}

export function renderChartSourceList() {
  const container = document.getElementById("chartSourceList");
  if (!container) return;
  container.innerHTML = "";

  const enabledSources = JSON.parse(localStorage.getItem("sf_enabled_charts") || "[]");
  const isAllEnabled = enabledSources.length === 0;

  for (const s of chartsState.sources) {
    const isActive = isAllEnabled || enabledSources.includes(s.slug);
    const li = document.createElement("li");
    li.className = "chart-source-item" + (isActive ? " active" : "");
    li.innerHTML = `
      <div class="chart-source-checkbox">
        ${isActive ? '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"><polyline points="20 6 9 17 4 12"/></svg>' : ''}
      </div>
      <div class="chart-source-name">${escapeHtml(s.name)}</div>
      ${!s.available ? `<div class="chart-source-meta">🔐 ${L("apikeys.tab_apikeys") || "key"}</div>` : ''}
    `;

    li.addEventListener("click", () => {
      let current = JSON.parse(localStorage.getItem("sf_enabled_charts") || "[]");
      if (current.length === 0) {
        current = chartsState.sources.map(x => x.slug);
      }

      if (current.includes(s.slug)) {
        if (current.length <= 1) return;
        current = current.filter(x => x !== s.slug);
      } else {
        current.push(s.slug);
      }

      if (current.length === chartsState.sources.length) current = [];

      Settings.set("sf_enabled_charts", JSON.stringify(current));
      renderChartSourceList();
      renderChartSourceTabsUI();
    });

    container.appendChild(li);
  }
}

export function updateChartTabCount(slug, count) {
  initDOM();
  if (!_chartsSourceTabs) return;
  const btn = _chartsSourceTabs.querySelector(`[data-slug="${cssEscape(slug)}"]`);
  if (btn) {
    const span = btn.querySelector(".tab-count");
    if (span) span.textContent = count;
  }
}

export async function loadChartSource(slug, force = false) {
  initDOM();
  chartsState.activeSlug = slug;
  window.dispatchEvent(new CustomEvent("sf:chart_tab", { detail: { slug } }));

  if (_chartsSourceTabs) {
    for (const t of _chartsSourceTabs.querySelectorAll(".result-tab")) {
      t.classList.toggle("active", t.dataset.slug === slug);
    }
  }
  // Heal chartsState.country for this source before computing the fetch key.
  await _updateCountryHints();

  const activeSrc = chartsState.sources.find(s => s.slug === slug);
  const targetCountry = (activeSrc && !activeSrc.supports_country && activeSrc.effective_country)
    ? activeSrc.effective_country
    : chartsState.country;

  const cacheKey = `${slug}:${targetCountry}`;

  const cached = chartsState.cache[cacheKey];
  if (!force && cached?.loaded) {
    // A swipe has put this very content on screen already.
    const onScreen = _swipedContent && _swipedContent === cached.content && _swipedContent.parentNode === _chartsContent;
    _swipedContent = null;
    if (!onScreen) {
      const node = renderChartContent(cacheKey);
      if (node && _chartsContent) _chartsContent.replaceChildren(node);
    }
    if (cached.stale) _refreshStaleChart(slug, targetCountry, cacheKey);
    return;
  }

  if (_chartsContent) _chartsContent.innerHTML = renderChartSkeleton();

  try {
    const data = await api.chartTracks(slug, targetCountry, 100, force);
    const tracks = data.tracks || [];
    // An empty answer is asked again at the next opening.
    chartsState.cache[cacheKey] = { loaded: tracks.length > 0, tracks, stale: !!data.stale, content: cached?.content };
    updateChartTabCount(slug, tracks.length);
    if (chartsState.activeSlug !== slug) return; // swiped on while it loaded
    if (!tracks.length) {
      const text = L(data.source_failed ? "charts.source_down" : "search.no_results");
      if (_chartsContent) _chartsContent.innerHTML = `<div class="empty">${escapeHtml(text)}</div>`;
      return;
    }
    const node = renderChartContent(cacheKey);
    if (node && _chartsContent) _chartsContent.replaceChildren(node);
    if (data.source_failed) showToast(L("charts.source_down_last"), "warning");
  } catch (e) {
    chartsState.cache[cacheKey] = { loaded: false, tracks: [] };
    if (_chartsContent) _chartsContent.innerHTML = `<div class="error-msg" style="padding:24px">${L("search.error", { msg: e.message })}</div>`;
  }
}

// The server answered with its last saved list and went for a new one: the next opening
// of the chart asks again, with the saved list on screen meanwhile.
async function _refreshStaleChart(slug, country, cacheKey) {
  const old = chartsState.cache[cacheKey];
  old.stale = false;
  try {
    const data = await api.chartTracks(slug, country, 100, false);
    if (chartsState.cache[cacheKey] !== old || !data.tracks?.length) return;
    chartsState.cache[cacheKey] = { loaded: true, tracks: data.tracks, stale: !!data.stale, content: old.content };
    updateChartTabCount(slug, data.tracks.length);
    // Not redrawn when it left the screen or nothing new came.
    if (data.stale || old.content?.parentNode !== _chartsContent) return;
    const node = renderChartContent(cacheKey);
    if (node) _chartsContent.replaceChildren(node);
  } catch {
    old.stale = true;
  }
}

let _swipedContent = null;

export function renderChartContent(cacheKey) {
  const state = chartsState.cache[cacheKey];
  if (!state?.tracks?.length) return null;

  const container = document.createElement("div");
  container.className = "charts-tracks-container";

  // Add update-date info
  const firstTrack = state.tracks[0];
  const fetchedAt = firstTrack?.extra?.charts_fetched_at;
  if (fetchedAt) {
    const date = new Date(fetchedAt * 1000);
    const dateStr = date.toLocaleString("en-US", {
      year: 'numeric', month: 'long', day: 'numeric',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
    });
    const info = document.createElement("div");
    info.className = "charts-date-info";
    info.textContent = L("charts.last_update", { date: dateStr });
    container.appendChild(info);
  }

  const tracksBox = document.createElement("div");
  tracksBox.className = "tracks";

  const coverPool = coverPoolFrom(state.content);
  for (const t of state.tracks) {
    tracksBox.appendChild(renderChartTrack(t, state.tracks, coverPool));
  }
  container.appendChild(tracksBox);
  state.content = container;
  translatePage();
  return container;
}


// Non-swipe source switch: animate a slide only when the target is already
// cached (synchronous render, no skeleton). For an uncached source, load
// directly — a single skeleton→content, avoiding the "double refresh" where the
// slide would replay after the network fetch resolves.
function _switchChartSource(slug, direction) {
  const activeSrc = chartsState.sources.find(s => s.slug === slug);
  const targetCountry = (activeSrc && !activeSrc.supports_country && activeSrc.effective_country)
    ? activeSrc.effective_country
    : chartsState.country;
  const cached = chartsState.cache[`${slug}:${targetCountry}`];

  if (cached?.loaded) {
    animateTransition(_chartsContent, () => loadChartSource(slug), direction);
  } else {
    loadChartSource(slug);
  }
}

export function getChartsSwipeContent(direction) {
    const tabs = [..._chartsSourceTabs.querySelectorAll(".result-tab")];
    const activeIdx = tabs.findIndex(t => t.classList.contains("active"));
    const targetIdx = activeIdx + (direction === 'next' ? 1 : -1);
    
    if (targetIdx < 0 || targetIdx >= tabs.length) return null;
    const slug = tabs[targetIdx].dataset.slug;
    
    const activeSrc = chartsState.sources.find(s => s.slug === slug);
    const targetCountry = (activeSrc && !activeSrc.supports_country && activeSrc.effective_country) 
      ? activeSrc.effective_country 
      : chartsState.country;
    
    const cacheKey = `${slug}:${targetCountry}`;
    const cached = chartsState.cache[cacheKey];
    
    // The swipe moves the children of what it gets, so the content needs a box around it.
    const box = document.createElement('div');
    if (cached?.loaded) {
        _swipedContent = renderChartContent(cacheKey);
        if (!_swipedContent) return null;
        box.appendChild(_swipedContent);
    } else {
        box.innerHTML = renderChartSkeleton();
    }
    return box;
}

export function renderChartTrack(t, queue, coverPool = null) {
  const node = renderTrack(t, queue, { coverPool });
  const pos = t.extra?.chart_position;
  if (pos) {
    const sub = node.querySelector(".track-sub");
    if (sub) {
      const orig = sub.textContent;
      sub.innerHTML = `<span class="chart-pos-badge">#${pos}</span>${escapeHtml(orig)}`;
    }
  }
  return node;
}

export function renderChartSkeleton() {
  return `
    <div class="result-group" style="opacity:.45">
      <div class="tracks">
        ${Array.from({ length: 8 }).map(() => `
          <div class="track" style="opacity:.5">
            <div class="track-cover"></div>
            <div class="track-meta">
              <div class="track-title" style="width:55%;background:var(--border);height:14px;border-radius:4px">&nbsp;</div>
              <div class="track-sub"  style="width:35%;background:var(--border);height:11px;border-radius:4px;margin-top:6px">&nbsp;</div>
            </div>
          </div>`).join("")}
      </div>
    </div>`;
}

export function shuffleCharts() {
  const all = [];
  for (const cached of Object.values(chartsState.cache)) {
    if (cached.loaded && cached.tracks.length) all.push(...cached.tracks);
  }
  if (!all.length) return;

  const seen = new Set();
  const unique = all.filter(t => {
    const k = `${t.provider}|${t.source_id}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });

  for (let i = unique.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [unique[i], unique[j]] = [unique[j], unique[i]];
  }

  tracePlayback("click.charts.shuffle", {
    track: trackRef(unique[0]),
    queueLen: unique.length,
  });
  playTrack(unique[0], unique);
}


function _chartCountryFor(slug, country) {
  const src = chartsState.sources.find(s => s.slug === slug);
  return (src && !src.supports_country && src.effective_country) ? src.effective_country : country;
}

function _chartHasTrack(slug, country, track) {
  const tracks = chartsState.cache[`${slug}:${_chartCountryFor(slug, country)}`]?.tracks || [];
  return tracks.some(t => t.provider === track.provider && t.source_id === track.source_id);
}

// The chart holding the track: the one the queue was started from first, then
// every other source (a queue started before the source was remembered, or a
// shuffle across charts). Lists come from our server and are kept in the cache.
async function _findChartWithTrack(track, country, prefer) {
  const slugs = chartsState.sources.filter(s => s.available !== false).map(s => s.slug);
  const order = prefer ? [prefer, ...slugs.filter(s => s !== prefer)] : slugs;
  for (const slug of order) {
    const c = _chartCountryFor(slug, country);
    const key = `${slug}:${c}`;
    if (!chartsState.cache[key]?.loaded) {
      try {
        const data = await api.chartTracks(slug, c, 100, false);
        chartsState.cache[key] = { loaded: true, tracks: data.tracks || [] };
        updateChartTabCount(slug, chartsState.cache[key].tracks.length);
      } catch {
        continue;
      }
    }
    if (_chartHasTrack(slug, country, track)) return slug;
  }
  return null;
}

function _waitForVisible(selector, timeoutMs = 3000) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const tick = () => {
      const el = _chartsContent?.querySelector(selector);
      if (el && el.offsetParent !== null) return resolve(el);
      if (performance.now() - t0 > timeoutMs) return resolve(null);
      setTimeout(tick, 50);
    };
    tick();
  });
}

async function _jumpToChartTrack(track, ctx) {
  await initChartsView();
  if (!chartsState.sources.length) return;
  if (ctx?.country && ctx.country !== chartsState.country) {
    chartsState.country = ctx.country;
    chartsState.dropdown?.setValue(ctx.country);
    Settings.set("sf_chart_country", ctx.country);
  }
  const prefer = ctx?.slug && chartsState.sources.some(s => s.slug === ctx.slug) ? ctx.slug : null;
  const found = await _findChartWithTrack(track, chartsState.country, prefer);
  const slug = found || prefer || chartsState.activeSlug;
  tracePlayback("charts.jump", { track: trackRef(track), ctx, found, slug });
  if (!slug) return;
  const selector = `.track[data-provider="${cssEscape(track.provider)}"][data-source-id="${cssEscape(track.source_id)}"]`;
  if (slug !== chartsState.activeSlug || !_chartsContent?.querySelector(selector)) {
    await loadChartSource(slug);
  }
  const node = await _waitForVisible(selector);
  if (!node) return;
  node.scrollIntoView({ block: "center", behavior: "smooth" });
  node.classList.add("jump-highlight");
  setTimeout(() => node.classList.remove("jump-highlight"), 2000);
}
