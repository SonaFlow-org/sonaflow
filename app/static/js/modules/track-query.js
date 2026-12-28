/**
 * The query language of the library and the playlist search: one place for what
 * may be typed there (search-help.js explains it to the user).
 *
 *   word word      every word, in any order; wrong layout and translit are tried too
 *   "two words"    a phrase
 *   * ?            any characters / one character
 *   -word          without it
 *   artist:x       one field: artist, title, album, folder, year (2020, 2020-2024)
 *   10-15, 20      places in the list; together with words as #10-15
 *
 * No DOM, no state besides a small cache of compiled queries.
 */
import { normalizeSearchQuery, normalizeDashes, foldAccents } from "./search-normalizer.js";

const FIELD_NAMES = {
  artist: "artist", исполнитель: "artist", артист: "artist",
  title: "title", название: "title",
  album: "album", альбом: "album",
  folder: "folder", папка: "folder",
  year: "year", год: "year",
};

const FIELD_TEXT = {
  artist: (t) => t.artist,
  title: (t) => t.title || t.filename,
  album: (t) => t.album,
  folder: (t) => t.folder_path || t.library_rel_path || t.rel_path || t.device_rel_path,
};

const PLACES = /^\d+(\s*-\s*\d+)?(\s*,\s*\d+(\s*-\s*\d+)?)*$/;

function parsePlaces(text) {
  return text.split(",").map((part) => {
    const [a, b = a] = part.split("-").map((n) => parseInt(n, 10));
    return a <= b ? [a, b] : [b, a];
  });
}

const isLetter = (ch) => !!ch && /[\p{L}\p{N}]/u.test(ch);

function indexOfPart(hay, part, from) {
  if (!part.includes("?")) return hay.indexOf(part, from);
  for (let at = from; at + part.length <= hay.length; at++) {
    let i = 0;
    while (i < part.length && (part[i] === "?" || part[i] === hay[at + i])) i++;
    if (i === part.length) return at;
  }
  return -1;
}

/** * and ? without a RegExp: a few stars in one would hang the tab on a large library. */
function wildcardTest(text) {
  const parts = text.split("*").filter(Boolean);
  return (hay) => {
    let from = 0;
    for (const part of parts) {
      const at = indexOfPart(hay, part, from);
      if (at < 0) return false;
      from = at + part.length;
    }
    return true;
  };
}

/** A guessed spelling counts only from the start of a word: "love" is not "чеЛОВЕк". */
function wordStartTest(text) {
  return (hay) => {
    for (let at = hay.indexOf(text); at >= 0; at = hay.indexOf(text, at + 1)) {
      if (!isLetter(hay[at - 1])) return true;
    }
    return false;
  };
}

/** A test of lower-case text for one word or phrase, in any of its spellings. */
function textTest(word) {
  const typed = word.toLowerCase();
  const own = foldAccents(typed.trim());
  const spellings = new Set(normalizeSearchQuery(typed).map(foldAccents));
  const tests = [...spellings].map((v) => {
    if (/[*?]/.test(typed)) return wildcardTest(v);
    return v === own ? (hay) => hay.includes(v) : wordStartTest(v);
  });
  return (hay) => tests.some((test) => test(hay));
}

function yearTest(value) {
  const m = /^(\d{4})?(-)?(\d{4})?$/.exec(value);
  if (!m || (!m[1] && !m[3])) return null;
  const a = Number(m[1] || 1);
  const b = m[2] ? Number(m[3] || 9999) : a;
  const [from, to] = a <= b ? [a, b] : [b, a];
  return (t) => Number(t.year) >= from && Number(t.year) <= to;
}

function fieldTest(field, value) {
  if (field === "year") return yearTest(value);
  const test = textTest(value);
  return (t) => test(foldAccents(normalizeDashes(String(FIELD_TEXT[field](t) || "").toLowerCase())));
}

// A field value or a phrase may be quoted: artist:"daft punk"
const TOKEN = /(-?)(?:(\p{L}+):)?(?:"([^"]*)"|(#\d+(?:\s*[-,]\s*\d+)*(?!\S)|\S+))/gu;

function parse(query) {
  const out = { words: [], fields: [], places: null };
  if (/[-,]/.test(query) && PLACES.test(query)) {
    out.places = parsePlaces(query);
    return out;
  }
  for (const [raw, minus, name, quoted, bare] of query.matchAll(TOKEN)) {
    let value = quoted ?? bare.replace(/"/g, ""); // a phrase still being typed has one quote
    // A lone dash is a separator from a pasted title, not a word.
    if (!value || /^-+$/.test(raw)) continue;
    if (!name && value.endsWith(":") && Object.hasOwn(FIELD_NAMES, value.slice(0, -1))) continue; // no value yet
    if (!name && bare?.startsWith("#") && PLACES.test(bare.slice(1))) {
      out.places = parsePlaces(bare.slice(1));
      continue;
    }
    const field = Object.hasOwn(FIELD_NAMES, name ?? "") ? FIELD_NAMES[name] : null;
    const test = field && fieldTest(field, value);
    if (test) {
      out.fields.push({ test, want: !minus });
      continue;
    }
    if (name) value = `${name}:${value}`;
    out.words.push({ test: textTest(value), want: !minus });
  }
  return out;
}

const _compiled = new Map();
function compile(query) {
  const key = normalizeDashes(query || "").trim().toLowerCase();
  let hit = _compiled.get(key);
  if (!hit) {
    if (_compiled.size > 8) _compiled.clear();
    hit = parse(key);
    _compiled.set(key, hit);
  }
  return hit;
}

/** Everything of a track that words are looked up in. */
export function searchTextOf(t, extra = "") {
  return foldAccents(normalizeDashes(
    `${t.title || ""} ${t.artist || ""} ${t.album || ""} ${t.filename || ""} ${t.rel_path || ""} ${t.folder_path || ""} ${t.library_root_name || ""} ${extra}`.toLowerCase(),
  ));
}

/**
 * @param {Array} list
 * @param {string} query
 * @param {(track) => string} textOf search text, cached by the caller
 * @param {(item) => object} trackOf when the list holds wrappers of tracks
 */
export function filterByQuery(list, query, textOf, trackOf = (x) => x) {
  const { words, fields, places } = compile(query);
  let out = list;
  if (words.length || fields.length) {
    out = list.filter((item) => {
      const t = trackOf(item);
      if (!fields.every((f) => f.test(t) === f.want)) return false;
      if (!words.length) return true;
      const text = textOf(t);
      return words.every((w) => w.test(text) === w.want);
    });
  }
  if (!places) return out;
  return out.filter((_, i) => places.some(([a, b]) => i + 1 >= a && i + 1 <= b));
}

/** Plain words against a name (a folder); fields and places say nothing about it. */
export function matchesName(name, query) {
  const { words, fields, places } = compile(query);
  if (!words.some((w) => w.want) || fields.length || places) return false;
  const text = foldAccents(normalizeDashes(String(name || "").toLowerCase()));
  return words.every((w) => w.test(text) === w.want);
}
