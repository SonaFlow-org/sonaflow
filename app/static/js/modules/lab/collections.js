import { L } from "../i18n.js";
import { showToast } from "../ui-utils.js";
import { LPH_ICONS, lphAvatar, lphBtn, lphPills, renderLabHeader } from "./header.js";
import { buildCollections, escapeAttr, escapeHtml, hueFor, labCoverUrl, labPlayTracks, labState, renderLabRoot, saveLabSession } from "./state.js";
import { setCachedImage } from "../browser-image-cache.js";

// Device-folder covers are a device-cover: key, not a URL an <img> can load;
// the image cache resolves those (as in the Explorer).
function coverImg(url, cls) {
  if (!url) return "";
  if (url.startsWith("device-cover:")) return `<img class="${cls}" data-cover-url="${escapeAttr(url)}" decoding="async">`;
  return `<img class="${cls}" src="${escapeAttr(url)}" loading="lazy" decoding="async" data-drop-broken>`;
}

function hydrateCovers(root) {
  root.querySelectorAll("img[data-drop-broken]").forEach((img) => {
    img.removeAttribute("data-drop-broken");
    img.addEventListener("error", () => img.remove(), { once: true });
  });
  root.querySelectorAll("img[data-cover-url]:not([data-cover-bound])").forEach((img) => {
    img.dataset.coverBound = "1";
    setCachedImage(img, img.dataset.coverUrl, () => img.remove(), { priority: "low", size: "thumb" });
  });
}

const MODE_ICONS = {
  artists: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="8" r="3.4"/><path d="M5 20c0-3.6 3.1-6 7-6s7 2.4 7 6"/></svg>',
  albums: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1.6"/><rect x="14" y="3" width="7" height="7" rx="1.6"/><rect x="3" y="14" width="7" height="7" rx="1.6"/><rect x="14" y="14" width="7" height="7" rx="1.6"/></svg>',
};

const NOTE_SVG = '<svg viewBox="0 0 24 24" width="36" height="36" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>';
const PLAY_SVG = '<svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>';

/** Newest album art of an artist, or null when nothing in the shelf has a cover. */
function artistCoverUrl(albums) {
  let best = null;
  for (const tracks of albums.values()) {
    for (const t of tracks) {
      if (!t.has_cover) continue;
      if (!best || (t.year || 0) > (best.year || 0)) best = t;
    }
  }
  return labCoverUrl(best);
}

// Grids grow with the library; a card per artist or album in one innerHTML is
// tens of thousands of nodes. Render a page, offer the rest on demand.
const GRID_PAGE = 120;

function minYear(tracks) {
  let min = null;
  for (const t of tracks) if (t.year && (min === null || t.year < min)) min = t.year;
  return min;
}

function moreButton(remaining) {
  return `<div class="lph-actions"><button type="button" class="btn" data-lab-more>${L("search.load_more")} (${remaining})</button></div>`;
}

// Fill the grid page by page: the first page inline, the rest appended when
// the "load more" button is pressed.
function bindGridPaging(container, gridSelector, items, renderItem) {
  const grid = container.querySelector(gridSelector);
  let shown = Math.min(GRID_PAGE, items.length);
  const more = container.querySelector("[data-lab-more]");
  if (!grid || !more) return;
  more.addEventListener("click", () => {
    const next = items.slice(shown, shown + GRID_PAGE);
    grid.insertAdjacentHTML("beforeend", next.map(renderItem).join(""));
    hydrateCovers(grid);
    shown += next.length;
    if (shown >= items.length) more.parentElement.remove();
    else more.textContent = `${L("search.load_more")} (${items.length - shown})`;
  });
  // The button is pressed by scrolling to it.
  new IntersectionObserver((seen) => { if (seen[0].isIntersecting) more.click(); }, { root: grid.parentElement, rootMargin: "800px" }).observe(more);
}

/** Every album in the library, flattened, for the albums mode. */
function allAlbums(artistsMap) {
  const rows = [];
  for (const [artist, albums] of artistsMap) {
    for (const [album, tracks] of albums) {
      rows.push({
        artist, album, tracks,
        year: minYear(tracks),
        coverTrack: tracks.find(t => t.has_cover) || tracks[0],
      });
    }
  }
  const { compare } = new Intl.Collator();
  return rows.sort((a, b) => compare(a.artist, b.artist) || (a.year || 0) - (b.year || 0) || compare(a.album, b.album));
}

function modeSwitch() {
  return `<div class="cosmos-layout-seg">` + ["artists", "albums"].map(mode =>
    `<button type="button" class="cosmos-layout-btn${labState.collectionsMode === mode ? " active" : ""}" data-coll-mode="${mode}">`
    + `${MODE_ICONS[mode]}<span>${escapeHtml(L(mode === "artists" ? "lab.artists" : "lab.albums"))}</span></button>`
  ).join("") + `</div>`;
}

function albumTile({ artist, album, tracks, year, coverTrack }) {
  const coverUrl = labCoverUrl(coverTrack);
  const initial = (album.trim().charAt(0) || "·").toUpperCase();
  const hue = hueFor(album + "·" + artist);
  return `
    <div class="album-card" data-artist="${escapeAttr(artist)}" data-album="${escapeAttr(album)}">
      <div class="album-cover-wrap">
        <div class="album-cover-placeholder" style="--h:${hue}deg">
          <div class="album-cover-note">${NOTE_SVG}</div>
          <div class="album-cover-initial">${escapeHtml(initial)}</div>
        </div>
        ${coverImg(coverUrl, "album-cover")}
        <div class="album-play">${PLAY_SVG}</div>
      </div>
      <div class="album-info">
        <div class="album-name" title="${escapeAttr(album)}">${escapeHtml(album)}</div>
        <div class="album-meta">
          <span class="album-artist" title="${escapeAttr(artist)}">${escapeHtml(artist)}</span>
          <span class="dot">·</span><span>${tracks.length}</span>
          ${year ? `<span class="dot">·</span><span>${year}</span>` : ""}
        </div>
      </div>
    </div>`;
}


export function renderCollections(container) {
  if (!labState.collections.artists) buildCollections();

  const artistsMap = labState.collections.artists;
  const artists = Array.from(artistsMap.keys()).sort();
  let totalAlbums = 0, totalTracks = 0;
  for (const name of artists) {
    const albums = artistsMap.get(name);
    totalAlbums += albums.size;
    for (const tracks of albums.values()) totalTracks += tracks.length;
  }

  const headerHtml = renderLabHeader({
    title: L("lab.collections"),
    subtitle: L("lab.artists_from_library"),
    middle: lphPills([
      { value: artists.length, label: artists.length === 1 ? L("lab.artist") : L("lab.artists") },
      { value: totalAlbums, label: totalAlbums === 1 ? L("lab.album") : L("lab.albums") },
      { value: totalTracks, label: totalTracks === 1 ? L("lab.track") : L("lab.tracks") },
    ]),
    actions: modeSwitch(),
  });

  if (labState.collectionsMode === "albums") {
    renderAlbumsMode(container, headerHtml, artistsMap);
    return;
  }

  const artistCard = (name) => {
    const albums = artistsMap.get(name);
    const hue = hueFor(name);
    const initial = (name.trim().charAt(0) || "·").toUpperCase();
    const coverUrl = artistCoverUrl(albums);
    let trackCount = 0;
    for (const t of albums.values()) trackCount += t.length;
    return `
      <div class="artist-card" data-artist="${escapeAttr(name)}">
        <div class="artist-avatar" style="--h:${hue}deg"><span>${escapeHtml(initial)}</span>${
          coverImg(coverUrl, "artist-cover")
        }</div>
        <div class="artist-name">${escapeHtml(name)}</div>
        <div class="artist-meta">${albums.size} ${albums.size === 1 ? L("lab.album") : L("lab.albums")} · ${trackCount} ${trackCount === 1 ? L("lab.track") : L("lab.tracks")}</div>
      </div>
    `;
  };
  container.innerHTML = `
    <div class="collections-view">
      ${headerHtml}
      <div class="collections-scroll">
        <div class="collections-grid">
          ${artists.slice(0, GRID_PAGE).map(artistCard).join("")}
        </div>
        ${artists.length > GRID_PAGE ? moreButton(artists.length - GRID_PAGE) : ""}
      </div>
    </div>
  `;
  hydrateCovers(container);

  bindModeSwitch(container);
  bindGridPaging(container, ".collections-grid", artists, artistCard);

  // One listener for every card, present or appended later.
  container.querySelector(".collections-grid").addEventListener("click", (e) => {
    const card = e.target.closest(".artist-card");
    if (!card) return;
    const artistName = card.dataset.artist;
    labState.currentArtist = artistName;
    saveLabSession();
    renderArtistAlbums(container, artistName);
  });
}

function bindModeSwitch(container) {
  container.querySelectorAll("[data-coll-mode]").forEach(btn => {
    btn.addEventListener("click", () => {
      const mode = btn.dataset.collMode;
      if (mode === labState.collectionsMode) return;
      labState.collectionsMode = mode;
      saveLabSession();
      renderCollections(container);
    });
  });
}

/** Every album of the library as one wall of covers. */
function renderAlbumsMode(container, headerHtml, artistsMap) {
  const rows = allAlbums(artistsMap);
  container.innerHTML = `
    <div class="albums-view">
      ${headerHtml}
      <div class="albums-scroll">
        <div class="albums-grid">
          ${rows.slice(0, GRID_PAGE).map(albumTile).join("")}
        </div>
        ${rows.length > GRID_PAGE ? moreButton(rows.length - GRID_PAGE) : ""}
      </div>
    </div>
  `;
  hydrateCovers(container);

  bindModeSwitch(container);
  bindGridPaging(container, ".albums-grid", rows, albumTile);

  container.querySelector(".albums-grid").addEventListener("click", (e) => {
    const card = e.target.closest(".album-card");
    if (!card) return;
    const albums = artistsMap.get(card.dataset.artist);
    const tracks = albums && albums.get(card.dataset.album);
    if (tracks && tracks.length) labPlayTracks(tracks[0], tracks);
  });
}

export function renderArtistAlbums(container, artistName) {
  const albums = labState.collections.artists.get(artistName);
  if (!albums) return;

  // Aggregate stats
  const albumNames = Array.from(albums.keys());
  let totalTracks = 0;
  const yearsSet = new Set();
  const allTracks = [];
  for (const name of albumNames) {
    const t = albums.get(name);
    totalTracks += t.length;
    for (const x of t) {
      allTracks.push(x);
      if (x.year) yearsSet.add(x.year);
    }
  }
  const years = Array.from(yearsSet).sort();
  const yearRange = years.length ? (years[0] === years[years.length - 1] ? `${years[0]}` : `${years[0]} – ${years[years.length - 1]}`) : null;

  const artistInitial = (artistName.trim().charAt(0) || "·").toUpperCase();
  const artistHue = hueFor(artistName);

  const noteSvg = '<svg viewBox="0 0 24 24" width="36" height="36" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>';
  const playSvg = '<svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>';

  // Sort albums: by min year asc (then name)
  const sortedAlbums = albumNames
    .map(name => {
      const tracks = albums.get(name);
      const minY = minYear(tracks);
      const coverTrack = tracks.find(t => t.has_cover) || tracks[0];
      return { name, tracks, minY, coverTrack };
    })
    .sort((a, b) => {
      if (a.minY && b.minY && a.minY !== b.minY) return a.minY - b.minY;
      if (a.minY && !b.minY) return -1;
      if (!a.minY && b.minY) return 1;
      return a.name.localeCompare(b.name);
    });

  const headerSubtitle = `<span><b>${albumNames.length}</b> ${albumNames.length === 1 ? L("lab.album") : L("lab.albums")}</span>` +
    `<span class="lph-sep">·</span><span><b>${totalTracks}</b> ${totalTracks === 1 ? L("lab.track") : L("lab.tracks")}</span>` +
    (yearRange ? `<span class="lph-sep">·</span><span>${yearRange}</span>` : "");

  const headerHtml = renderLabHeader({
    back: true,
    leading: lphAvatar(artistInitial, artistHue),
    title: escapeHtml(artistName),
    subtitle: headerSubtitle,
    actions:
      lphBtn("labPlayAll", LPH_ICONS.play, L("lab.play_all"), { primary: true }) +
      lphBtn("labAddAll",  LPH_ICONS.add,  L("lab.add_to_playlist")),
  });

  container.innerHTML = `
    <div class="albums-view">
      ${headerHtml}
      <div class="albums-scroll">
        <div class="albums-grid">
          ${sortedAlbums.map(({ name, tracks, minY, coverTrack }) => {
            const coverUrl = labCoverUrl(coverTrack);
            const initial = (name.trim().charAt(0) || "·").toUpperCase();
            const hue = hueFor(name + "·" + artistName);
            return `
              <div class="album-card" data-album="${escapeAttr(name)}">
                <div class="album-cover-wrap">
                  <div class="album-cover-placeholder" style="--h:${hue}deg">
                    <div class="album-cover-note">${noteSvg}</div>
                    <div class="album-cover-initial">${escapeHtml(initial)}</div>
                  </div>
                  ${coverImg(coverUrl, "album-cover")}
                  <div class="album-play">${playSvg}</div>
                </div>
                <div class="album-info">
                  <div class="album-name" title="${escapeAttr(name)}">${escapeHtml(name)}</div>
                  <div class="album-meta">
                    <span>${tracks.length} ${tracks.length === 1 ? L("lab.track") : L("lab.tracks")}</span>
                    ${minY ? `<span class="dot">·</span><span>${minY}</span>` : ""}
                  </div>
                </div>
              </div>
            `;
          }).join("")}
        </div>
      </div>
    </div>
  `;
  hydrateCovers(container);

  // Back returns to whichever lab view we came from (cosmos / collections / explorer).
  container.querySelector("[data-lph-back]")?.addEventListener("click", () => {
    labState.currentArtist = null;
    saveLabSession();
    renderLabRoot();
  });

  container.querySelector("#labPlayAll")?.addEventListener("click", () => {
    if (allTracks.length === 0) return;
    labPlayTracks(allTracks[0], allTracks, { forcePlay: true });
  });

  container.querySelector("#labAddAll")?.addEventListener("click", () => {
    if (allTracks.length === 0) return;
    import("../../player.js").then(async (m) => {
      await m.whenQueueReady();
      const n = m.addToQueue(allTracks);
      showToast(n ? L("library.batch_added", { count: n, name: L("nav.playlist") }) : L("library.batch_add_error"), n ? "success" : "info");
    });
  });

  container.querySelector(".albums-grid")?.addEventListener("click", (e) => {
    const card = e.target.closest(".album-card");
    if (!card) return;
    const tracks = albums.get(card.dataset.album);
    if (tracks && tracks.length) labPlayTracks(tracks[0], tracks);
  });
}
