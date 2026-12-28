// Everything expensive about a device file happens here, off the main thread:
// tag parsing, artwork extraction and the canvas cover render. The main thread
// only hands over a File (a handle reference, not bytes) and gets a result.

import { paintCover } from "./painter.js";
import { usableTag } from "./text-heal.js";

const VENDOR_URL = "/static/js/vendor/jsmediatags.min.js";
const TAGGED_EXTS = new Set(["mp3", "flac", "m4a", "aac"]);

let _readerPromise = null;

// The vendored reader is a classic script: it finds its global through top-level `this`,
// which is undefined in a module (import() failed on every file). A module worker has no
// importScripts, so it is wrapped in a function with `this` = the worker global and
// imported as a blob module: the play page's CSP allows no eval.
async function reader() {
  if (self.jsmediatags) return self.jsmediatags;
  if (!_readerPromise) {
    _readerPromise = fetch(VENDOR_URL)
      .then((res) => {
        if (!res.ok) throw new Error(`${VENDOR_URL}: HTTP ${res.status}`);
        return res.text();
      })
      .then(async (src) => {
        const url = URL.createObjectURL(new Blob([`(function () {${src}\n}).call(self);`], { type: "text/javascript" }));
        try { await import(url); } finally { URL.revokeObjectURL(url); }
        return self.jsmediatags || null;
      });
    _readerPromise.catch(() => { _readerPromise = null; });
  }
  return _readerPromise;
}

function extOf(name) {
  const dot = String(name || "").lastIndexOf(".");
  return dot < 0 ? "" : name.slice(dot + 1).toLowerCase();
}

function fromFilename(name) {
  const stem = String(name || "").replace(/\.[^.]+$/, "");
  const dash = stem.indexOf(" - ");
  if (dash > 0) return { artist: stem.slice(0, dash).trim(), title: stem.slice(dash + 3).trim() };
  return { artist: "", title: stem.trim() };
}

function yearOf(raw) {
  const digits = String(raw ?? "").match(/\d{4}/);
  return digits ? Number(digits[0]) : null;
}

function readTagsRaw(lib, file) {
  return new Promise((resolve) => {
    lib.read(file, {
      onSuccess: (result) => resolve(result?.tags || null),
      onError: () => resolve(null),
    });
  });
}

async function tagsOf(file, wantPicture) {
  const base = fromFilename(file?.name);
  const meta = { artist: base.artist, title: base.title, album: "", year: null, hasPicture: false, picture: null };
  if (!TAGGED_EXTS.has(extOf(file?.name))) return meta;

  const lib = await reader();
  if (!lib) return meta;

  const tags = await readTagsRaw(lib, file);
  if (!tags) return meta;

  meta.artist = usableTag(tags.artist) || base.artist || "";
  meta.title = usableTag(tags.title) || base.title || "";
  meta.album = usableTag(tags.album);
  meta.year = yearOf(tags.year);
  meta.hasPicture = !!tags.picture?.data?.length;
  if (wantPicture && meta.hasPicture) {
    meta.picture = new Blob([new Uint8Array(tags.picture.data)], { type: tags.picture.format || "image/jpeg" });
  }
  return meta;
}

self.onmessage = async (event) => {
  const { id, kind, file, meta, edge, withPicture } = event.data || {};
  try {
    if (kind === "tags") {
      self.postMessage({ id, ok: true, result: await tagsOf(file, !!withPicture) });
      return;
    }
    if (kind === "paint") {
      self.postMessage({ id, ok: true, result: await paintCover(meta, edge || 512) });
      return;
    }
    self.postMessage({ id, ok: false, error: `unknown kind: ${kind}` });
  } catch (err) {
    self.postMessage({ id, ok: false, error: String(err?.message || err) });
  }
};
