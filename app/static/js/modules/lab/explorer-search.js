/** Folder and track search over the explorer's in-memory tree. No DOM here. */
import { matchesQuery, normalizeDashes, normalizeSearchQuery } from "../search-normalizer.js";

// The order Windows Explorer shows names in: "2" before "10", case ignored, Latin
// before Cyrillic whatever the interface language ("ru" would turn that around).
const _collator = new Intl.Collator("en", { numeric: true, sensitivity: "base" });

export function compareNodes(a, b) {
  if (a.type !== b.type) return a.type === "dir" ? -1 : 1;
  return _collator.compare(a.name, b.name);
}

export function nodeAt(tree, path) {
  let node = tree;
  for (const part of path) {
    node = node?.children?.[part];
    if (!node) return null;
  }
  return node;
}

// One flat list per tree object; the tree is rebuilt as a new object, so a stale
// list goes away with it.
const _indexes = new WeakMap();

function _indexOf(tree) {
  let index = _indexes.get(tree);
  if (index) return index;
  index = [];
  const walk = (node, path) => {
    for (const child of Object.values(node.children || {})) {
      const t = child.track;
      // Without the extension, or "3" finds every .mp3
      const text = t ? [child.name.replace(/\.\w{2,5}$/, ""), t.title, t.artist, t.album].filter(Boolean).join(" ") : child.name;
      index.push({ type: child.type, name: child.name, track: t, path, text: normalizeDashes(text).toLowerCase() });
      if (child.type === "dir") walk(child, [...path, child.name]);
    }
  };
  walk(tree, []);
  _indexes.set(tree, index);
  return index;
}

/** Every word of the query, each with its layout and transliteration variants. */
export function searchTerms(query) {
  return normalizeDashes(String(query || "")).split(/\s+/).map(normalizeSearchQuery).filter((v) => v.length);
}

/** Entries below `base` that hold every word: folders first, then tracks. */
export function searchTree(tree, base, terms) {
  if (!tree || !terms.length) return [];
  return _indexOf(tree)
    .filter((e) => base.every((part, i) => e.path[i] === part) && terms.every((v) => matchesQuery(e.text, v)))
    .sort(compareNodes);
}

/** [start, end] pieces of `name` to mark, in order and without overlaps. */
export function matchRanges(name, terms) {
  const lower = normalizeDashes(name).toLowerCase();
  if (lower.length !== name.length) return [];
  const found = [];
  for (const variants of terms) {
    for (const v of variants) {
      const at = lower.indexOf(v);
      if (at >= 0) { found.push([at, at + v.length]); break; }
    }
  }
  found.sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const [start, end] of found) {
    const last = out[out.length - 1];
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else out.push([start, end]);
  }
  return out;
}
