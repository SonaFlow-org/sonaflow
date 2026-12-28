import { libState } from "../state.js";
import { escapeHtml, isDemo } from "../../utils.js";
import { L } from "../i18n.js";
import { showToast } from "../ui-utils.js";
import { LPH_ICONS, lphIconBtn, lphPills, lphSearch, renderLabHeader } from "./header.js";
import { buildCollections, labState, labTrackCount, normalizeLabText, renderLabRoot, saveLabSession } from "./state.js";
import { renderArtistAlbums } from "./collections.js";

let _galaxyAnimId = null;
let _galaxyCleanup = null;
let _cosmosLegendHidden = true;

// ── Layout plugins ────────────────────────────────────────────────────────────
// Each plugin: { id, label, icon(svg string), build(groupKeys) -> [{k, cx, cy}] }
const _COSMOS_LAYOUTS = [
  {
    id: "phyllotaxis",
    get label() { return L("lab.galaxy"); },
    icon: `<svg viewBox="0 0 16 16" fill="currentColor" width="15" height="15"><circle cx="8" cy="8" r="1.5"/><circle cx="8" cy="2.5" r="1"/><circle cx="12" cy="4.5" r="1"/><circle cx="13.5" cy="8" r="1"/><circle cx="12" cy="11.5" r="1"/><circle cx="8" cy="13.5" r="1"/><circle cx="4" cy="11.5" r="1"/><circle cx="2.5" cy="8" r="1"/><circle cx="4" cy="4.5" r="1"/></svg>`,
    build(groupKeys) {
      const N = groupKeys.length;
      const GOLDEN = Math.PI * (3 - Math.sqrt(5));
      const spread = Math.max(75, 14 * Math.sqrt(N));
      return groupKeys.map((k, i) => {
        const r = i === 0 ? 0 : spread * Math.sqrt(i);
        const a = i * GOLDEN;
        return { k, cx: Math.cos(a) * r, cy: Math.sin(a) * r };
      });
    },
  },
  {
    id: "ring",
    get label() { return L("lab.galaxy.ring"); },
    icon: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" width="15" height="15"><circle cx="8" cy="8" r="5.5"/><circle cx="8" cy="2.5" r="1" fill="currentColor" stroke="none"/><circle cx="13.5" cy="8" r="1" fill="currentColor" stroke="none"/><circle cx="8" cy="13.5" r="1" fill="currentColor" stroke="none"/><circle cx="2.5" cy="8" r="1" fill="currentColor" stroke="none"/></svg>`,
    build(groupKeys) {
      const N = groupKeys.length;
      const r0 = Math.max(120, 40 + N * 16);
      return groupKeys.map((k, i) => {
        const angle = (i / Math.max(1, N)) * Math.PI * 2 - Math.PI / 2;
        const jitter = (Math.sin(i * 12.97) * 0.5 + 0.5) * 18;
        const r = r0 + jitter;
        return { k, cx: Math.cos(angle) * r, cy: Math.sin(angle) * r };
      });
    },
  },
  {
    id: "sphere",
    get label() { return L("lab.galaxy.sphere"); },
    icon: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2" width="15" height="15"><circle cx="8" cy="8" r="5.8"/><path d="M2.5 8h11"/><path d="M8 2.2c1.7 1.6 2.5 3.5 2.5 5.8s-.8 4.2-2.5 5.8"/><path d="M8 2.2C6.3 3.8 5.5 5.7 5.5 8s.8 4.2 2.5 5.8"/></svg>`,
    build(groupKeys) {
      const N = groupKeys.length;
      const R = Math.max(260, 42 * Math.sqrt(Math.max(1, N)));
      const GOLDEN = Math.PI * (3 - Math.sqrt(5));
      return groupKeys.map((k, i) => {
        const y = N <= 1 ? 0 : 1 - (i / (N - 1)) * 2;
        const lat = Math.asin(Math.max(-0.92, Math.min(0.92, y)));
        const lon = i * GOLDEN;
        const c = Math.cos(lat);
        return { k, lon, lat, cx: Math.sin(lon) * c * R, cy: -Math.sin(lat) * R };
      });
    },
  },
  {
    id: "semantic",
    get label() { return L("lab.vectors.semantic"); },
    icon: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" width="15" height="15"><circle cx="4" cy="12" r="1.6" fill="currentColor" stroke="none"/><circle cx="9" cy="4" r="1.6" fill="currentColor" stroke="none"/><circle cx="13" cy="10" r="1.6" fill="currentColor" stroke="none"/><circle cx="6.5" cy="8" r="1" fill="currentColor" stroke="none"/><line x1="4.8" y1="10.5" x2="5.8" y2="9"/><line x1="7.3" y1="7.1" x2="8.2" y2="5.6"/><line x1="7.5" y1="8.3" x2="11.4" y2="9.5"/></svg>`,
    build(groupKeys) {
      // Placeholder — semantic positions come from embedding coords, not this function
      const N = groupKeys.length;
      return groupKeys.map((k, i) => ({ k, cx: (i - N / 2) * 60, cy: 0 }));
    },
  },
];

// The semantic layout is drawn from audio embeddings, which editions without
// the advanced Lab do not ship.
const _semanticAllowed = () => (window.SF_EDITION?.features?.lab_advanced) !== false && !isDemo();
const _layoutAllowed = (l) => l.id !== "semantic" || _semanticAllowed();

function _groupKey(name) {
  const c = (name || "").trim().charAt(0).toUpperCase();
  if (/[A-Z]/.test(c)) return c;
  if (/[А-ЯЁ]/.test(c)) return c;
  if (/[0-9]/.test(c)) return "0-9";
  return "·";
}

// measureText per label per frame adds up; widths only depend on text and size.
const _labelWidths = new Map();
function _textWidth(ctx, text, fontSize) {
  const key = fontSize + "|" + text;
  let w = _labelWidths.get(key);
  if (w === undefined) {
    if (_labelWidths.size > 20000) _labelWidths.clear();
    w = ctx.measureText(text).width;
    _labelWidths.set(key, w);
  }
  return w;
}

export function renderGalaxy(container) {
  if (!labState.collections.artists) buildCollections();
  const artistsMap = labState.collections.artists;

  if (!artistsMap || artistsMap.size === 0) {
    const isLoading = labTrackCount() === 0;
    container.innerHTML = `<div class="lab-placeholder">${isLoading
      ? '<svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" stroke-width="1.5" style="animation:spin 1s linear infinite;opacity:.5"><path d="M21 12a9 9 0 1 1-6.219-8.56"/></svg>'
      : L("lab.galaxy.empty")
    }</div>`;
    return;
  }

  // Aggregate stats
  const artistStats = Array.from(artistsMap.entries()).map(([name, albums]) => {
    let trackCount = 0;
    const yearsSet = new Set();
    let coverPath = null;
    for (const tracks of albums.values()) {
      trackCount += tracks.length;
      for (const t of tracks) {
        if (t.year) yearsSet.add(t.year);
        if (!coverPath && t.rel_path) coverPath = t.rel_path;
      }
    }
    const years = Array.from(yearsSet).sort();
    return {
      name,
      searchKey: normalizeLabText(name),
      albumCount: albums.size,
      trackCount,
      letter: _groupKey(name),
      yearRange: years.length ? (years[0] === years[years.length - 1] ? `${years[0]}` : `${years[0]}–${years[years.length - 1]}`) : null,
      coverPath,
    };
  });

  const totalAlbums = artistStats.reduce((s, a) => s + a.albumCount, 0);
  const totalTracks = artistStats.reduce((s, a) => s + a.trackCount, 0);

  const headerHtml = renderLabHeader({
    title: L("lab.galaxy.title"),
    subtitle: L("lab.galaxy.subtitle"),
    middle: lphSearch("cosmosSearch", L("lab.galaxy.search")) + lphPills([
      { value: artistStats.length, label: artistStats.length === 1 ? L("lab.artist") : L("lab.artists") },
      { value: totalAlbums, label: totalAlbums === 1 ? L("lab.album") : L("lab.albums") },
      { value: totalTracks, label: totalTracks === 1 ? L("lab.track") : L("lab.tracks") },
    ]),
    actions:
      lphIconBtn("cosmosFit",     LPH_ICONS.fit,     L("lab.galaxy.fit")) +
      lphIconBtn("cosmosZoomOut", LPH_ICONS.zoomOut, L("lab.galaxy.zoom_out")) +
      lphIconBtn("cosmosZoomIn",  LPH_ICONS.zoomIn,  L("lab.galaxy.zoom_in")) +
      lphIconBtn("cosmosLegendToggle", LPH_ICONS.legend, _cosmosLegendHidden ? L("lab.galaxy.show_legend") : L("lab.galaxy.hide_legend")) +
      `<span class="lph-vsep"></span>` +
      `<div class="cosmos-layout-seg">${_COSMOS_LAYOUTS.filter((l) => _layoutAllowed(l) || (l.id === "semantic" && isDemo())).map(l =>
        `<button type="button" class="cosmos-layout-btn${labState.cosmosLayout === l.id ? " active" : ""}${l.id === "semantic" && isDemo() ? " demo-locked" : ""}" data-layout="${l.id}" title="${l.label}">${l.icon}<span>${l.label}</span></button>`
      ).join("")}</div>`,
  });

  container.innerHTML = `
    <div class="cosmos-view">
      ${headerHtml}
      <div class="cosmos-stage">
        <canvas id="cosmosCanvas"></canvas>
        <div class="cosmos-legend" id="cosmosLegend"${_cosmosLegendHidden ? " hidden" : ""}></div>
        <div class="cosmos-card" id="cosmosCard" hidden></div>
        <div class="cosmos-hint" id="cosmosHint">${L(labState.cosmosLayout === "sphere" ? "lab.galaxy.sphere_hint" : "lab.galaxy.hint")}</div>
      </div>
    </div>
  `;

  initCosmosEngine(container, artistStats);
}

/** Stops the render loop and listeners; the next renderGalaxy() rebuilds them. */
export function suspendGalaxy() {
  if (_galaxyAnimId) { cancelAnimationFrame(_galaxyAnimId); _galaxyAnimId = null; }
  if (_galaxyCleanup) { try { _galaxyCleanup(); } catch (_) {} _galaxyCleanup = null; }
}

export function initCosmosEngine(container, artistStats, layoutId = labState.cosmosLayout, coordsMap = null) {
  if (layoutId === "semantic" && !_semanticAllowed()) layoutId = "phyllotaxis";
  labState.cosmosLayout = layoutId;
  saveLabSession();

  // Tear down a previous instance if any
  if (_galaxyCleanup) { try { _galaxyCleanup(); } catch (_) {} _galaxyCleanup = null; }
  if (_galaxyAnimId) { cancelAnimationFrame(_galaxyAnimId); _galaxyAnimId = null; }

  // Semantic layout needs embedding coords — fetch them first
  if (layoutId === "semantic" && !coordsMap) {
    fetch("/api/embeddings/result")
      .then(r => r.ok ? r.json() : null)
      .then(data => {
        if (data && data.artists && data.artists.length > 0) {
          initCosmosEngine(container, artistStats, "semantic",
            new Map(data.artists.map(a => [a.name, a])));
        } else {
          showToast(L("lab.galaxy.no_embeddings"), "info");
          container.querySelectorAll(".cosmos-layout-btn")
            .forEach(b => b.classList.toggle("active", b.dataset.layout === "phyllotaxis"));
          initCosmosEngine(container, artistStats, "phyllotaxis");
        }
      })
      .catch(() => initCosmosEngine(container, artistStats, "phyllotaxis"));
    return;
  }

  const isSemanticMode = (layoutId === "semantic" && coordsMap && coordsMap.size > 0);
  const isSphereMode = layoutId === "sphere";

  const canvas = container.querySelector("#cosmosCanvas");
  const stage = container.querySelector(".cosmos-stage");
  const cardEl = container.querySelector("#cosmosCard");
  const legendEl = container.querySelector("#cosmosLegend");
  const legendToggleEl = container.querySelector("#cosmosLegendToggle");
  const searchEl = container.querySelector("#cosmosSearch");
  const hintEl = container.querySelector("#cosmosHint");
  if (!canvas || !stage) return;
  const ctx = canvas.getContext("2d");
  if (hintEl) hintEl.textContent = L(isSphereMode ? "lab.galaxy.sphere_hint" : "lab.galaxy.hint");

  function syncLegendToggle() {
    if (!legendEl || !legendToggleEl) return;
    legendEl.hidden = _cosmosLegendHidden;
    const title = _cosmosLegendHidden ? L("lab.galaxy.show_legend") : L("lab.galaxy.hide_legend");
    legendToggleEl.title = title;
    legendToggleEl.setAttribute("aria-label", title);
    legendToggleEl.setAttribute("aria-pressed", _cosmosLegendHidden ? "true" : "false");
    legendToggleEl.classList.toggle("active", !_cosmosLegendHidden);
  }
  syncLegendToggle();

  // Top artists always get a label
  const topByTracks = [...artistStats].sort((a, b) => b.trackCount - a.trackCount);
  const topNamesAlways = new Set(topByTracks.slice(0, Math.min(24, Math.ceil(artistStats.length * 0.18))).map(a => a.name));
  const topNamesMid    = new Set(topByTracks.slice(0, Math.min(75, Math.ceil(artistStats.length * 0.42))).map(a => a.name));

  // Group artists — by first letter normally, or by embedding cluster in semantic mode
  const groups = new Map();
  let groupKeys;

  if (isSemanticMode) {
    for (const a of artistStats) {
      const c = coordsMap.get(a.name);
      const k = c != null ? `C${c.cluster}` : "C?";
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(a);
    }
    groupKeys = Array.from(groups.keys()).sort();
  } else {
    for (const a of artistStats) {
      if (!groups.has(a.letter)) groups.set(a.letter, []);
      groups.get(a.letter).push(a);
    }
    groupKeys = Array.from(groups.keys()).sort((a, b) => {
      const rank = (k) => (k === "·" ? 999 : k === "0-9" ? -1 : k.charCodeAt(0));
      return rank(a) - rank(b);
    });
  }

  // Build group positions (cluster centroids for semantic, layout-plugin positions otherwise)
  const N = groupKeys.length;
  const groupInfo = new Map();
  const sphereRadius = Math.max(160, 36 * Math.sqrt(Math.max(1, artistStats.length)));

  // Pre-compute scale factors for semantic coords
  let semScale = null;
  if (isSemanticMode) {
    // Loops, not spread: Math.min(...arr) throws past the argument limit.
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const c of coordsMap.values()) {
      if (c.x < minX) minX = c.x;
      if (c.x > maxX) maxX = c.x;
      if (c.y < minY) minY = c.y;
      if (c.y > maxY) maxY = c.y;
    }
    if (!Number.isFinite(minX)) minX = maxX = minY = maxY = 0;
    const scale = 800 / Math.max(maxX - minX, maxY - minY, 1);
    const cX = (minX + maxX) / 2, cY = (minY + maxY) / 2;
    semScale = { cX, cY, scale };

    // Cluster centroids from averaged star positions
    const sumX = new Map(), sumY = new Map(), cnt = new Map();
    for (const [, c] of coordsMap) {
      const k = `C${c.cluster}`;
      sumX.set(k, (sumX.get(k) || 0) + (c.x - cX) * scale);
      sumY.set(k, (sumY.get(k) || 0) + (c.y - cY) * scale);
      cnt.set(k, (cnt.get(k) || 0) + 1);
    }
    groupKeys.forEach((k, i) => {
      const n = cnt.get(k) || 1;
      const hue = Math.round((i / Math.max(1, N)) * 360);
      groupInfo.set(k, { hue, cx: (sumX.get(k) || 0) / n, cy: (sumY.get(k) || 0) / n, color: `hsl(${hue}, 80%, 62%)` });
    });
  } else {
    const activeLayout = _COSMOS_LAYOUTS.find(l => l.id === layoutId) ?? _COSMOS_LAYOUTS[0];
    const positions = activeLayout.build(groupKeys);
    positions.forEach(({ k, cx, cy, lon, lat }, i) => {
      const hue = Math.round((i / Math.max(1, N)) * 360);
      groupInfo.set(k, { hue, cx, cy, lon, lat, color: `hsl(${hue}, 80%, 62%)` });
    });
  }

  // Pre-render glow sprites per hue for speed
  const SPRITE = 96;
  const spriteCache = new Map();
  for (const [k, info] of groupInfo) {
    const off = document.createElement("canvas");
    off.width = off.height = SPRITE;
    const c = off.getContext("2d");
    const cx = SPRITE / 2;
    const grad = c.createRadialGradient(cx, cx, 0, cx, cx, SPRITE / 2);
    grad.addColorStop(0.00, `hsla(${info.hue}, 100%, 88%, 1)`);
    grad.addColorStop(0.10, `hsla(${info.hue}, 95%, 70%, 0.85)`);
    grad.addColorStop(0.30, `hsla(${info.hue}, 85%, 55%, 0.35)`);
    grad.addColorStop(0.65, `hsla(${info.hue}, 80%, 50%, 0.08)`);
    grad.addColorStop(1.00, `hsla(${info.hue}, 80%, 50%, 0)`);
    c.fillStyle = grad;
    c.fillRect(0, 0, SPRITE, SPRITE);
    spriteCache.set(k, off);
  }

  // Place stars — direct embedding coords in semantic mode, phyllotaxis within clusters otherwise
  const stars = [];
  const GOLDEN = Math.PI * (3 - Math.sqrt(5));

  if (isSemanticMode) {
    const { cX, cY, scale } = semScale;
    for (const a of artistStats) {
      const c = coordsMap.get(a.name);
      if (!c) continue;
      const wx = (c.x - cX) * scale;
      const wy = (c.y - cY) * scale;
      const info = groupInfo.get(`C${c.cluster}`);
      const size = 2.5 + Math.log2(a.trackCount + 1) * 1.6;
      stars.push({
        artist: a,
        groupKey: `C${c.cluster}`,
        baseX: wx, baseY: wy, x: wx, y: wy,
        size,
        hue: info ? info.hue : 180,
        twinkle: Math.random() * Math.PI * 2,
        twinkleSpeed: 0.4 + Math.random() * 1.1,
        driftAmpX: 0.4 + Math.random() * 0.7,
        driftAmpY: 0.4 + Math.random() * 0.7,
        driftPhase: Math.random() * Math.PI * 2,
        always: topNamesAlways.has(a.name),
        mid: topNamesMid.has(a.name),
      });
    }
  } else if (isSphereMode) {
    for (const k of groupKeys) {
      const list = groups.get(k);
      list.sort((a, b) => b.trackCount - a.trackCount);
      const info = groupInfo.get(k);
      list.forEach((a, idx) => {
        const r = Math.sqrt(idx + 1) * 0.018;
        const phi = idx * GOLDEN;
        const lon = info.lon + Math.cos(phi) * r;
        const lat = Math.max(-1.42, Math.min(1.42, info.lat + Math.sin(phi) * r));
        const cosLat = Math.cos(lat);
        const x = Math.sin(lon) * cosLat * sphereRadius;
        const y = -Math.sin(lat) * sphereRadius;
        const z = Math.cos(lon) * cosLat * sphereRadius;
        const size = 2.5 + Math.log2(a.trackCount + 1) * 1.6;
        stars.push({
          artist: a,
          groupKey: k,
          lon,
          lat,
          sphereX: x,
          sphereY: y,
          sphereZ: z,
          baseX: x,
          baseY: y,
          x,
          y,
          depth: 1,
          visible: true,
          screenScale: 1,
          size,
          hue: info.hue,
          twinkle: Math.random() * Math.PI * 2,
          twinkleSpeed: 0.4 + Math.random() * 1.1,
          driftAmpX: 0.15 + Math.random() * 0.35,
          driftAmpY: 0.15 + Math.random() * 0.35,
          driftPhase: Math.random() * Math.PI * 2,
          always: topNamesAlways.has(a.name),
          mid: topNamesMid.has(a.name),
        });
      });
    }
  } else {
    for (const k of groupKeys) {
      const list = groups.get(k);
      list.sort((a, b) => b.trackCount - a.trackCount);
      const info = groupInfo.get(k);
      list.forEach((a, idx) => {
        const r = 5 + Math.sqrt(idx + 1) * 8;
        const phi = idx * GOLDEN;
        const ox = Math.cos(phi) * r;
        const oy = Math.sin(phi) * r;
        const size = 2.5 + Math.log2(a.trackCount + 1) * 1.6;
        stars.push({
          artist: a,
          groupKey: k,
          baseX: info.cx + ox,
          baseY: info.cy + oy,
          x: info.cx + ox,
          y: info.cy + oy,
          size,
          hue: info.hue,
          twinkle: Math.random() * Math.PI * 2,
          twinkleSpeed: 0.4 + Math.random() * 1.1,
          driftAmpX: 0.7 + Math.random() * 1.2,
          driftAmpY: 0.7 + Math.random() * 1.2,
          driftPhase: Math.random() * Math.PI * 2,
          always: topNamesAlways.has(a.name),
          mid: topNamesMid.has(a.name),
        });
      });
    }
  }

  // Initialize twinkling labels
  for (const k of groupKeys) {
    const list = stars.filter(s => s.groupKey === k);
    const targetCount = Math.max(3, Math.min(9, Math.ceil(list.length * 0.4)));
    const countToShow = Math.min(list.length, targetCount);
    
    // Shuffle list to pick random initial labels
    const shuffled = [...list].sort(() => Math.random() - 0.5);
    shuffled.forEach((s, idx) => {
      s.isTwinklingActive = (idx < countToShow);
      s.labelTargetAlpha = s.isTwinklingActive ? 1 : 0;
      s.labelAlpha = s.labelTargetAlpha;
    });
  }

  // Background twinkle field (parallax dust)
  const dust = [];
  for (let i = 0; i < 220; i++) {
    dust.push({
      x: (Math.random() - 0.5) * 1600,
      y: (Math.random() - 0.5) * 1600,
      r: Math.random() * 1.2 + 0.3,
      a: Math.random() * 0.4 + 0.1,
      tw: Math.random() * Math.PI * 2,
      tws: 0.2 + Math.random() * 0.7,
    });
  }

  // Camera
  let camX = 0, camY = 0, zoom = 1, targetZoom = 1;
  let sphereYaw = -0.35;
  let spherePitch = 0.12;
  let sphereTargetYaw = sphereYaw;
  let sphereTargetPitch = spherePitch;
  let sphereDragYaw = sphereYaw;
  let sphereDragPitch = spherePitch;
  let labelSwapTimer = 0;
  let canvasW = 0, canvasH = 0;
  let mouseX = -9999, mouseY = -9999;
  let mouseInside = false;
  let isDragging = false;
  let dragStartX, dragStartY, dragCamX, dragCamY;
  const activePointers = new Map();
  let pinchStartDistance = 0;
  let pinchStartZoom = 1;
  let pinchWorldX = 0;
  let pinchWorldY = 0;
  let didDrag = false;
  let hoveredStar = null;
  let filterText = "";
  let sphereSearchFocus = null;
  let sphereSearchMatchCount = 0;
  // Set while the globe is turning itself towards a target (legend letter or a
  // search hit); the idle spin must not overwrite that target mid-flight.
  let sphereSteering = false;

  const dpr = Math.max(1, Math.min(2, window.devicePixelRatio || 1));
  function resize() {
    canvasW = canvas.clientWidth || canvas.offsetWidth;
    canvasH = canvas.clientHeight || canvas.offsetHeight;
    canvas.width = canvasW * dpr;
    canvas.height = canvasH * dpr;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.scale(dpr, dpr);
  }
  resize();

  function fitToContent() {
    if (isSphereMode) {
      camX = 0;
      camY = 0;
      const diameter = sphereRadius * 2.25;
      const z = Math.min(canvasW / Math.max(1, diameter), canvasH / Math.max(1, diameter));
      targetZoom = Math.max(0.08, Math.min(3, z));
      zoom = targetZoom;
      return;
    }
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const s of stars) {
      if (s.baseX < minX) minX = s.baseX;
      if (s.baseY < minY) minY = s.baseY;
      if (s.baseX > maxX) maxX = s.baseX;
      if (s.baseY > maxY) maxY = s.baseY;
    }
    const pad = 70;
    const w = (maxX - minX) + pad * 2;
    const h = (maxY - minY) + pad * 2;
    const z = Math.min(canvasW / Math.max(1, w), canvasH / Math.max(1, h));
    targetZoom = Math.max(0.25, Math.min(3, z));
    zoom = targetZoom;
    camX = (minX + maxX) / 2;
    camY = (minY + maxY) / 2;
  }
  fitToContent();

  // Render legend
  legendEl.innerHTML = groupKeys.map(k => {
    const info = groupInfo.get(k);
    const count = groups.get(k).length;
    return `<button class="cosmos-legend-item" data-letter="${k}" style="--c:${info.color}">
      <span class="dot"></span><span class="ltr">${k}</span><span class="cnt">${count}</span>
    </button>`;
  }).join("");

  legendEl.querySelectorAll(".cosmos-legend-item").forEach(el => {
    el.addEventListener("click", () => {
      const k = el.dataset.letter;
      const info = groupInfo.get(k);
      if (!info) return;
      if (isSphereMode && Number.isFinite(info.lon) && Number.isFinite(info.lat)) {
        steerSphereTo(info.lon, info.lat, 1.55);
      } else {
        camX = info.cx; camY = info.cy;
        targetZoom = Math.max(targetZoom, 2.2);
      }
    });
  });

  function worldToScreen(x, y) {
    return {
      sx: (x - camX) * zoom + canvasW / 2,
      sy: (y - camY) * zoom + canvasH / 2,
    };
  }
  function screenToWorld(sx, sy) {
    return {
      x: (sx - canvasW / 2) / zoom + camX,
      y: (sy - canvasH / 2) / zoom + camY,
    };
  }

  function clampSpherePitch(v) {
    return Math.max(-1.25, Math.min(1.25, v));
  }

  function shortestAngleDelta(from, to) {
    return Math.atan2(Math.sin(to - from), Math.cos(to - from));
  }

  function steerSphereTo(lon, lat, zoomLevel = 2.4) {
    sphereTargetYaw = -lon;
    sphereTargetPitch = clampSpherePitch(-lat);
    targetZoom = Math.max(targetZoom, zoomLevel);
    sphereSteering = true;
  }

  function refreshSphereSearchFocus() {
    if (!isSphereMode) return;
    if (!filterText) {
      sphereSearchFocus = null;
      sphereSearchMatchCount = 0;
      return;
    }
    const matches = stars.filter(s => s.artist.searchKey.includes(filterText));
    sphereSearchMatchCount = matches.length;
    // Turn to the closest thing to what was typed — an exact hit, else the
    // shortest name. Waiting for a single match left hits on the far side unseen.
    sphereSearchFocus = matches.find(s => s.artist.searchKey === filterText)
      || matches.slice().sort((a, b) => a.artist.searchKey.length - b.artist.searchKey.length)[0]
      || null;
    if (sphereSearchFocus) steerSphereTo(sphereSearchFocus.lon, sphereSearchFocus.lat);
  }

  function projectSpherePoint(x, y, z) {
    const cy = Math.cos(sphereYaw), sy = Math.sin(sphereYaw);
    const cp = Math.cos(spherePitch), sp = Math.sin(spherePitch);
    const x1 = x * cy + z * sy;
    const z1 = z * cy - x * sy;
    const y2 = y * cp - z1 * sp;
    const z2 = z1 * cp + y * sp;
    const depth = (z2 / sphereRadius + 1) / 2;
    const perspective = 0.74 + depth * 0.44;
    return {
      x: x1 * perspective,
      y: y2 * perspective,
      z: z2,
      depth,
      visible: z2 > -sphereRadius * 0.28,
      scale: perspective,
    };
  }

  function updateSphereProjection() {
    if (!isSphereMode) return;
    for (const k of groupKeys) {
      const info = groupInfo.get(k);
      if (!info || !Number.isFinite(info.lon) || !Number.isFinite(info.lat)) continue;
      const cosLat = Math.cos(info.lat);
      const p = projectSpherePoint(
        Math.sin(info.lon) * cosLat * sphereRadius,
        -Math.sin(info.lat) * sphereRadius,
        Math.cos(info.lon) * cosLat * sphereRadius
      );
      info.cx = p.x;
      info.cy = p.y;
      info.depth = p.depth;
      info.visible = p.visible;
    }
    for (const s of stars) {
      const p = projectSpherePoint(s.sphereX, s.sphereY, s.sphereZ);
      const drift = p.visible ? p.scale : 0.2;
      s.x = p.x + Math.sin(s.twinkle * 0.45 + s.driftPhase) * s.driftAmpX * drift;
      s.y = p.y + Math.cos(s.twinkle * 0.55 + s.driftPhase) * s.driftAmpY * drift;
      s.depth = p.depth;
      s.visible = p.visible;
      s.screenScale = p.scale;
    }
  }

  function findStarAt(sx, sy) {
    const matchActive = filterText.length > 0;
    let best = null;
    let bestDist = Infinity;
    for (const s of stars) {
      if (isSphereMode && !s.visible) continue;
      const matches = !matchActive || s.artist.searchKey.includes(filterText);
      if (!matches) continue;
      const p = worldToScreen(s.x, s.y);
      const hitR = Math.max(14, s.size * zoom * 1.6);
      const d = Math.hypot(p.sx - sx, p.sy - sy);
      if (d < hitR && d < bestDist) {
        bestDist = d;
        best = s;
        best._sx = p.sx;
        best._sy = p.sy;
      }
    }
    return best;
  }

  const ac = new AbortController();
  const sig = ac.signal;

  function canvasPoint(e) {
    const rect = canvas.getBoundingClientRect();
    return {
      x: e.clientX - rect.left,
      y: e.clientY - rect.top,
    };
  }
  function clampZoom(z) {
    return Math.max(0.08, Math.min(6, z));
  }
  function pointerPair() {
    return Array.from(activePointers.values()).slice(0, 2);
  }
  function pinchMetrics() {
    const [a, b] = pointerPair();
    if (!a || !b) return null;
    const cx = (a.x + b.x) / 2;
    const cy = (a.y + b.y) / 2;
    return {
      cx,
      cy,
      distance: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)),
    };
  }
  function beginPinch() {
    const m = pinchMetrics();
    if (!m) return;
    pinchStartDistance = m.distance;
    pinchStartZoom = zoom;
    pinchWorldX = (m.cx - canvasW / 2) / zoom + camX;
    pinchWorldY = (m.cy - canvasH / 2) / zoom + camY;
    isDragging = false;
    didDrag = true;
  }
  function continueSinglePointerDrag() {
    const [p] = Array.from(activePointers.values());
    if (!p) return;
    isDragging = true;
    dragStartX = p.clientX;
    dragStartY = p.clientY;
    dragCamX = camX;
    dragCamY = camY;
    sphereDragYaw = sphereYaw;
    sphereDragPitch = spherePitch;
  }

  function onPointerDown(e) {
    const p = canvasPoint(e);
    activePointers.set(e.pointerId, { clientX: e.clientX, clientY: e.clientY, x: p.x, y: p.y });
    canvas.setPointerCapture?.(e.pointerId);
    if (activePointers.size >= 2) {
      canvas.style.cursor = "grabbing";
      beginPinch();
      return;
    }
    isDragging = true;
    didDrag = false;
    dragStartX = e.clientX;
    dragStartY = e.clientY;
    dragCamX = camX;
    dragCamY = camY;
    sphereDragYaw = sphereYaw;
    sphereDragPitch = spherePitch;
    canvas.style.cursor = "grabbing";
  }
  function onPointerMove(e) {
    const p = canvasPoint(e);
    mouseX = p.x;
    mouseY = p.y;
    mouseInside = mouseX >= 0 && mouseX <= canvasW && mouseY >= 0 && mouseY <= canvasH;
    if (activePointers.has(e.pointerId)) {
      activePointers.set(e.pointerId, { clientX: e.clientX, clientY: e.clientY, x: p.x, y: p.y });
    }
    if (activePointers.size >= 2) {
      const m = pinchMetrics();
      if (!m) return;
      const nextZoom = clampZoom(pinchStartZoom * (m.distance / pinchStartDistance));
      zoom = nextZoom;
      targetZoom = nextZoom;
      camX = pinchWorldX - (m.cx - canvasW / 2) / nextZoom;
      camY = pinchWorldY - (m.cy - canvasH / 2) / nextZoom;
      didDrag = true;
      return;
    }
    if (isDragging) {
      const dx = e.clientX - dragStartX;
      const dy = e.clientY - dragStartY;
      if (Math.hypot(dx, dy) > 4) didDrag = true;
      if (isSphereMode) {
        const sens = 1.68 / (sphereRadius * zoom);
        sphereYaw = sphereDragYaw + dx * sens;
        spherePitch = clampSpherePitch(sphereDragPitch - dy * sens);
        sphereTargetYaw = sphereYaw;
        sphereTargetPitch = spherePitch;
        sphereSteering = false;  // the hand wins over an in-flight steer
      } else {
        camX = dragCamX - dx / zoom;
        camY = dragCamY - dy / zoom;
      }
    }
  }
  function onPointerUp(e) {
    if (activePointers.has(e.pointerId)) activePointers.delete(e.pointerId);
    if (activePointers.size >= 2) {
      beginPinch();
    } else if (activePointers.size === 1) {
      continueSinglePointerDrag();
    } else if (isDragging || activePointers.size === 0) {
      isDragging = false;
      canvas.style.cursor = hoveredStar ? "pointer" : "grab";
    }
    canvas.releasePointerCapture?.(e.pointerId);
  }
  function onPointerLeave() {
    mouseInside = false;
    mouseX = mouseY = -9999;
  }
  function onClick(e) {
    if (didDrag) return;
    const p = canvasPoint(e);
    const targetStar = findStarAt(p.x, p.y) || hoveredStar;
    if (targetStar) {
      labState.currentArtist = targetStar.artist.name;
      saveLabSession();
      const labContent = container.closest(".lab-content") || container;
      renderArtistAlbums(labContent, targetStar.artist.name);
    }
  }
  function onWheel(e) {
    e.preventDefault();
    const factor = e.deltaY > 0 ? 0.88 : 1.135;
    if (isSphereMode) {
      zoom = clampZoom(zoom * factor);
      targetZoom = zoom;
      return;
    }
    // Pivot around cursor: compute world point before zoom, apply zoom, recompute, fix cam
    const wx = (mouseX - canvasW / 2) / zoom + camX;
    const wy = (mouseY - canvasH / 2) / zoom + camY;
    zoom = Math.max(0.18, Math.min(6, zoom * factor));
    targetZoom = zoom; // snap target to avoid lerp fighting
    camX = wx - (mouseX - canvasW / 2) / zoom;
    camY = wy - (mouseY - canvasH / 2) / zoom;
  }

  canvas.addEventListener("pointerdown", onPointerDown, { signal: sig });
  canvas.addEventListener("pointermove", onPointerMove, { signal: sig });
  canvas.addEventListener("pointerup", onPointerUp, { signal: sig });
  canvas.addEventListener("pointercancel", onPointerUp, { signal: sig });
  canvas.addEventListener("pointerleave", onPointerLeave, { signal: sig });
  canvas.addEventListener("click", onClick, { signal: sig });
  canvas.addEventListener("wheel", onWheel, { passive: false, signal: sig });

  searchEl?.addEventListener("input", e => {
    filterText = normalizeLabText(e.target.value || "");
    refreshSphereSearchFocus();
  }, { signal: sig });

  // Layout switcher buttons
  container.querySelectorAll(".cosmos-layout-btn").forEach(btn => {
    btn.addEventListener("click", () => {
      const newLayout = btn.dataset.layout;
      if (newLayout === layoutId) return;
      container.querySelectorAll(".cosmos-layout-btn").forEach(b => b.classList.toggle("active", b.dataset.layout === newLayout));
      initCosmosEngine(container, artistStats, newLayout);
    }, { signal: sig });
  });

  container.querySelector("#cosmosFit")?.addEventListener("click", fitToContent, { signal: sig });
  container.querySelector("#cosmosZoomIn")?.addEventListener("click", () => { targetZoom = Math.min(6, targetZoom * 1.25); }, { signal: sig });
  container.querySelector("#cosmosZoomOut")?.addEventListener("click", () => { targetZoom = Math.max(0.18, targetZoom * 0.8); }, { signal: sig });
  legendToggleEl?.addEventListener("click", () => {
    _cosmosLegendHidden = !_cosmosLegendHidden;
    syncLegendToggle();
  }, { signal: sig });

  let ro;
  try {
    ro = new ResizeObserver(resize);
    ro.observe(stage);
  } catch (_) {
    window.addEventListener("resize", resize, { signal: sig });
  }

  _galaxyCleanup = () => {
    ac.abort();
    ro?.disconnect();
  };

  // Render loop
  let t0 = performance.now();
  function loop() {
    if (!document.contains(canvas)) {
      _galaxyCleanup?.();
      _galaxyCleanup = null;
      cancelAnimationFrame(_galaxyAnimId);
      _galaxyAnimId = null;
      return;
    }
    const now = performance.now();
    const dt = Math.min(0.05, (now - t0) / 1000);
    t0 = now;

    const matchActive = filterText.length > 0;

    // Twinkling labels swap logic
    labelSwapTimer += dt;
    if (labelSwapTimer > 0.4) {
      labelSwapTimer = 0;
      const k = groupKeys[Math.floor(Math.random() * groupKeys.length)];
      if (k) {
        const list = stars.filter(s => s.groupKey === k && (isSphereMode ? s.visible : true));
        if (list.length > 3) {
          const active = list.filter(s => s.isTwinklingActive);
          const inactive = list.filter(s => !s.isTwinklingActive);
          if (active.length > 0 && inactive.length > 0) {
            const toFadeOut = active[Math.floor(Math.random() * active.length)];
            const toFadeIn = inactive[Math.floor(Math.random() * inactive.length)];
            toFadeOut.isTwinklingActive = false;
            toFadeIn.isTwinklingActive = true;
          }
        }
      }
    }

    // Set target alphas and update transition
    for (const s of stars) {
      if (matchActive) {
        const matches = s.artist.searchKey.includes(filterText);
        s.labelTargetAlpha = matches ? 1 : 0;
      } else if (zoom >= 1.8) {
        s.labelTargetAlpha = 1;
      } else {
        s.labelTargetAlpha = s.isTwinklingActive ? 1 : 0;
      }
      s.labelAlpha += (s.labelTargetAlpha - s.labelAlpha) * Math.min(1, dt * 2.5);
    }

    // Smooth zoom in log-space (buttons only; wheel snaps immediately)
    if (Math.abs(targetZoom - zoom) > 0.001) {
      const lz = Math.log(zoom), lt = Math.log(targetZoom);
      zoom = Math.exp(lz + (lt - lz) * Math.min(1, dt * 10));
      if (Math.abs(zoom - targetZoom) < 0.001) zoom = targetZoom;
    }

    if (isSphereMode && !isDragging && activePointers.size === 0) {
      if (sphereSteering || sphereSearchFocus) {
        const f = Math.min(1, dt * 2.8);
        const dYaw = shortestAngleDelta(sphereYaw, sphereTargetYaw);
        const dPitch = sphereTargetPitch - spherePitch;
        sphereYaw += dYaw * f;
        spherePitch += dPitch * f;
        if (Math.abs(dYaw) < 0.002 && Math.abs(dPitch) < 0.002) sphereSteering = false;
      } else {
        sphereYaw += dt * 0.035;
        sphereTargetYaw = sphereYaw;
        sphereTargetPitch = spherePitch;
      }
    }

    ctx.clearRect(0, 0, canvasW, canvasH);

    // --- Background dust (parallax: moves slower than cam) ---
    ctx.save();
    for (const d of dust) {
      d.tw += dt * d.tws;
      const px = (d.x - camX * 0.35) * zoom + canvasW / 2;
      const py = (d.y - camY * 0.35) * zoom + canvasH / 2;
      if (px < -10 || px > canvasW + 10 || py < -10 || py > canvasH + 10) continue;
      const a = d.a * (0.5 + 0.5 * Math.sin(d.tw));
      ctx.fillStyle = `rgba(220, 230, 255, ${a.toFixed(3)})`;
      ctx.beginPath();
      ctx.arc(px, py, d.r, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();

    if (isSphereMode) {
      updateSphereProjection();
      const globe = worldToScreen(0, 0);
      const globeR = sphereRadius * zoom;
      const grad = ctx.createRadialGradient(
        globe.sx - globeR * 0.28,
        globe.sy - globeR * 0.34,
        globeR * 0.1,
        globe.sx,
        globe.sy,
        globeR
      );
      grad.addColorStop(0, "rgba(93, 205, 255, 0.16)");
      grad.addColorStop(0.55, "rgba(28, 54, 84, 0.12)");
      grad.addColorStop(1, "rgba(2, 8, 18, 0.42)");
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(globe.sx, globe.sy, globeR, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = "rgba(180, 225, 255, 0.22)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.arc(globe.sx, globe.sy, globeR, 0, Math.PI * 2);
      ctx.stroke();
      ctx.strokeStyle = "rgba(180, 225, 255, 0.08)";
      for (let i = -2; i <= 2; i++) {
        const rr = globeR * Math.cos(i * 0.34);
        const yy = globe.sy + Math.sin(i * 0.34 + spherePitch * 0.25) * globeR * 0.55;
        ctx.beginPath();
        ctx.ellipse(globe.sx, yy, rr, Math.max(3, globeR * 0.12), 0, 0, Math.PI * 2);
        ctx.stroke();
      }
      for (let i = 0; i < 6; i++) {
        const rot = sphereYaw + i * Math.PI / 6;
        ctx.beginPath();
        ctx.ellipse(globe.sx, globe.sy, globeR * Math.abs(Math.cos(rot)), globeR, 0, 0, Math.PI * 2);
        ctx.stroke();
      }
    }

    // --- Cluster auras + faded letter labels (behind stars) ---
    for (const k of groupKeys) {
      const info = groupInfo.get(k);
      if (isSphereMode && !info.visible) continue;
      if (info.alpha === undefined) info.alpha = 0.06;

      const isTarget = hoveredStar && hoveredStar.groupKey === k;
      const targetAlpha = isTarget ? 0.18 : 0.06;
      info.alpha += (targetAlpha - info.alpha) * Math.min(1, dt * 8);

      const { sx, sy } = worldToScreen(info.cx, info.cy);
      const auraR = Math.max(60, 80 * zoom);
      if (sx < -auraR || sx > canvasW + auraR || sy < -auraR || sy > canvasH + auraR) continue;
      // big translucent letter
      const fontSize = Math.max(48, Math.min(160, 110 * zoom));
      ctx.font = `900 ${fontSize}px Inter, system-ui, sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillStyle = `hsla(${info.hue}, 75%, 65%, ${info.alpha.toFixed(3)})`;
      ctx.fillText(k, sx, sy);
    }

    // Update star positions (drift)
    for (const s of stars) {
      s.twinkle += dt * s.twinkleSpeed;
      if (isSphereMode) continue;
      const dx = Math.sin(s.twinkle * 0.45 + s.driftPhase) * s.driftAmpX;
      const dy = Math.cos(s.twinkle * 0.55 + s.driftPhase) * s.driftAmpY;
      s.x = s.baseX + dx;
      s.y = s.baseY + dy;
    }

    // --- Star halos (additive blending) ---

    ctx.globalCompositeOperation = "lighter";
    for (const s of stars) {
      if (isSphereMode && !s.visible) continue;
      const matches = !matchActive || s.artist.searchKey.includes(filterText);
      const searchHit = matchActive && matches;
      const dimAlpha = (matches ? (searchHit ? 1.35 : 1) : 0.08) * (isSphereMode ? Math.max(0.35, s.depth) : 1);

      const { sx, sy } = worldToScreen(s.x, s.y);
      const tw = 0.7 + 0.3 * Math.sin(s.twinkle);
      const haloR = Math.max(6, s.size * zoom * (searchHit ? 6.5 : 4)) * tw;
      if (sx < -haloR || sx > canvasW + haloR || sy < -haloR || sy > canvasH + haloR) continue;

      const sprite = spriteCache.get(s.groupKey);
      if (sprite) {
        ctx.globalAlpha = 0.85 * dimAlpha;
        ctx.drawImage(sprite, sx - haloR, sy - haloR, haloR * 2, haloR * 2);
      }
    }
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = "source-over";

    hoveredStar = mouseInside ? findStarAt(mouseX, mouseY) : null;

    // --- Star bright cores ---
    for (const s of stars) {
      if (isSphereMode && !s.visible) continue;
      const matches = !matchActive || s.artist.searchKey.includes(filterText);
      const searchHit = matchActive && matches;
      const { sx, sy } = worldToScreen(s.x, s.y);
      const tw = 0.7 + 0.3 * Math.sin(s.twinkle);
      const r = Math.max(0.8, s.size * zoom * (searchHit ? 0.9 : 0.55) * (s.screenScale || 1)) * tw;
      if (sx < -r - 4 || sx > canvasW + r + 4 || sy < -r - 4 || sy > canvasH + r + 4) continue;
      ctx.fillStyle = matches ? (searchHit ? `hsla(${s.hue}, 100%, 84%, ${(0.98 * tw).toFixed(3)})` : `rgba(255, 255, 255, ${(0.92 * tw).toFixed(3)})`) : `rgba(255, 255, 255, 0.15)`;
      ctx.beginPath();
      ctx.arc(sx, sy, r, 0, Math.PI * 2);
      ctx.fill();
      if (searchHit) {
        ctx.strokeStyle = `hsla(${s.hue}, 95%, 72%, ${sphereSearchMatchCount === 1 ? 0.95 : 0.7})`;
        ctx.lineWidth = sphereSearchMatchCount === 1 ? 2 : 1.2;
        ctx.beginPath();
        ctx.arc(sx, sy, r * 2.2, 0, Math.PI * 2);
        ctx.stroke();
      }
    }

    // --- Hovered star: highlight ring + crosshair ---
    if (hoveredStar) {
      const s = hoveredStar;
      const sx = s._sx, sy = s._sy;
      const r = Math.max(6, s.size * zoom * 1.1);
      ctx.strokeStyle = `hsla(${s.hue}, 90%, 70%, 0.95)`;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(sx, sy, r, 0, Math.PI * 2);
      ctx.stroke();
      // outer faint ring
      ctx.strokeStyle = `hsla(${s.hue}, 90%, 70%, 0.25)`;
      ctx.beginPath();
      ctx.arc(sx, sy, r * 1.8, 0, Math.PI * 2);
      ctx.stroke();
    }

    // --- Labels with overlap avoidance (top + zoom-conditional + matches + hover) ---
    const placedRects = [];
    function noOverlap(x, y, w, h) {
      for (const r of placedRects) {
        if (x < r.x + r.w && x + w > r.x && y < r.y + r.h && y + h > r.y) return false;
      }
      return true;
    }
    // priority: hovered, then matches, then others (which have dynamic fading alphas)
    // Only on-screen stars compete for a label: sorting every star of a big
    // library each frame is what made the galaxy crawl.
    const labelCandidates = [];
    if (hoveredStar) labelCandidates.push({ s: hoveredStar, prio: 0, hovered: true, sx: hoveredStar._sx, sy: hoveredStar._sy });
    for (const s of stars) {
      if (isSphereMode && !s.visible) continue;
      if (s === hoveredStar) continue;
      const isMatch = matchActive && s.artist.searchKey.includes(filterText);
      if (!isMatch && (matchActive || s.labelAlpha <= 0.005)) continue;
      const { sx, sy } = worldToScreen(s.x, s.y);
      if (sx < -100 || sx > canvasW + 100 || sy < -50 || sy > canvasH + 60) continue;
      labelCandidates.push({ s, prio: isMatch ? 1 : 2, hovered: false, sx, sy });
    }
    labelCandidates.sort((a, b) => a.prio - b.prio || b.s.labelAlpha - a.s.labelAlpha || b.s.size - a.s.size);

    for (const { s, hovered, sx, sy } of labelCandidates) {
      const fontSize = hovered ? 13 : 11;
      ctx.font = `${hovered ? 700 : 600} ${fontSize}px Inter, system-ui, sans-serif`;
      const text = s.artist.name;
      const tw = _textWidth(ctx, text, fontSize);
      const padX = 4, padY = 2;
      const bx = Math.round(sx - tw / 2 - padX);
      const by = Math.round(sy - fontSize / 2 - padY);
      const bw = Math.round(tw + padX * 2);
      const bh = Math.round(fontSize + padY * 2);

      if (!hovered && !noOverlap(bx, by, bw, bh)) continue;
      placedRects.push({ x: bx, y: by, w: bw, h: bh });

      let alpha = hovered ? 1 : s.labelAlpha;
      if (alpha < 0.005) continue;

      ctx.save();
      ctx.globalAlpha = alpha;

      ctx.textAlign = "center";
      ctx.textBaseline = "middle";

      ctx.fillStyle = hovered ? "rgba(0,0,0,0.75)" : "rgba(0,0,0,0.6)";
      const r = 3;
      ctx.beginPath();
      ctx.moveTo(bx + r, by);
      ctx.lineTo(bx + bw - r, by);
      ctx.arcTo(bx + bw, by, bx + bw, by + r, r);
      ctx.lineTo(bx + bw, by + bh - r);
      ctx.arcTo(bx + bw, by + bh, bx + bw - r, by + bh, r);
      ctx.lineTo(bx + r, by + bh);
      ctx.arcTo(bx, by + bh, bx, by + bh - r, r);
      ctx.lineTo(bx, by + r);
      ctx.arcTo(bx, by, bx + r, by, r);
      ctx.closePath();
      ctx.fill();

      ctx.fillStyle = hovered ? "#ffffff" : "rgba(235, 240, 245, 0.95)";
      ctx.fillText(text, sx, sy);

      ctx.restore();
    }

    // --- Update side card ---
    if (hoveredStar) {
      const a = hoveredStar.artist;
      const info = groupInfo.get(hoveredStar.groupKey);
      if (cardEl.dataset.name !== a.name) {
        cardEl.dataset.name = a.name;
        cardEl.innerHTML = `
          <div class="cosmos-card-strip" style="background: linear-gradient(90deg, hsl(${info.hue},85%,60%), hsl(${(info.hue+30)%360},85%,55%))"></div>
          <div class="cosmos-card-body">
            <div class="cosmos-card-head">
              <div class="cosmos-card-letter" style="color: ${info.color}; text-shadow: 0 0 24px hsla(${info.hue},90%,60%,0.6)">${escapeHtml(hoveredStar.groupKey)}</div>
              <div class="cosmos-card-titles">
                <div class="cosmos-card-name">${escapeHtml(a.name)}</div>
                <div class="cosmos-card-stats">
                  <span><b>${a.albumCount}</b> ${a.albumCount === 1 ? "album" : "albums"}</span>
                  <span class="sep">·</span>
                  <span><b>${a.trackCount}</b> ${a.trackCount === 1 ? "track" : "tracks"}</span>
                  ${a.yearRange ? `<span class="sep">·</span><span>${escapeHtml(a.yearRange)}</span>` : ""}
                </div>
              </div>
            </div>
            <div class="cosmos-card-cta">Click star to open →</div>
          </div>
        `;
      }
      cardEl.hidden = false;
      canvas.style.cursor = isDragging ? "grabbing" : "pointer";
    } else {
      if (!cardEl.hidden) {
        cardEl.hidden = true;
        cardEl.dataset.name = "";
      }
      canvas.style.cursor = isDragging ? "grabbing" : "grab";
    }

    _galaxyAnimId = requestAnimationFrame(loop);
  }

  _galaxyAnimId = requestAnimationFrame(loop);
}
