// Browsers that cannot hand a folder to the page (Safari and every iOS browser,
// Firefox): the visitor picks a folder with <input webkitdirectory>, its audio
// files are copied into the browser's own storage (OPFS), and that copy becomes
// an ordinary device folder — scan, tags, covers and playback work unchanged.

import { dlog, dwarn } from "./debug.js";

export const IMPORT_ROOT = "sf-imported";
const AUDIO_RE = /\.(mp3|flac|m4a|aac|alac|ogg|oga|opus|wav|aiff?|webm|mp4)$/i;
// Folder art the cover lookup reads (covers.js): copied along with the audio.
const FOLDER_ART_RE = /^(cover|folder|front|album|orig)\.(jpe?g|png|webp)$/i;

export function canImportCopy() {
  try {
    return typeof navigator.storage?.getDirectory === "function"
      && "webkitdirectory" in document.createElement("input");
  } catch {
    return false;
  }
}

export function pickFiles() {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = true;
    input.webkitdirectory = true;
    input.style.display = "none";
    input.addEventListener("change", () => {
      resolve([...(input.files || [])]);
      input.remove();
    }, { once: true });
    input.addEventListener("cancel", () => { resolve([]); input.remove(); }, { once: true });
    document.body.appendChild(input);
    input.click();
  });
}

export async function importRoot() {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle(IMPORT_ROOT, { create: true });
}

let _worker = null;
function _writer() {
  if (!_worker) _worker = new Worker(new URL("./opfs-writer.js", import.meta.url));
  return _worker;
}

// createWritable where the browser has it; Safari only writes OPFS from a
// worker through a sync access handle.
async function writeFile(dir, pathParts, file) {
  const name = pathParts[pathParts.length - 1];
  let target = dir;
  for (const part of pathParts.slice(0, -1)) target = await target.getDirectoryHandle(part, { create: true });
  const fh = await target.getFileHandle(name, { create: true });
  if (typeof fh.createWritable === "function") {
    const w = await fh.createWritable();
    await w.write(file);
    await w.close();
    return;
  }
  await new Promise((resolve, reject) => {
    const w = _writer();
    const onMsg = (e) => {
      if (e.data?.path?.join("/") !== pathParts.join("/")) return;
      w.removeEventListener("message", onMsg);
      e.data.ok ? resolve() : reject(new Error(e.data.error || "write failed"));
    };
    w.addEventListener("message", onMsg);
    w.postMessage({ root: [IMPORT_ROOT, dir.name], path: pathParts, file });
  });
}

/** Copy the picked audio files and their folder art; returns { id, name, count } (count = audio). */
export async function copyIntoBrowser(files, onProgress, folderName = "") {
  const audio = files.filter((f) => AUDIO_RE.test(f.name));
  const art = files.filter((f) => FOLDER_ART_RE.test(f.name));
  const first = audio[0]?.webkitRelativePath || "";
  const name = folderName || (first.includes("/") ? first.split("/")[0] : "Imported");
  const id = crypto.randomUUID();
  const dir = await (await importRoot()).getDirectoryHandle(id, { create: true });
  let done = 0;
  for (const file of audio) {
    const rel = (file.webkitRelativePath || file.name).split("/").filter(Boolean);
    const parts = rel.length > 1 ? rel.slice(1) : rel;
    try {
      await writeFile(dir, parts, file);
    } catch (err) {
      dwarn("copy failed", file.name, err);
    }
    done += 1;
    onProgress?.(done, audio.length);
  }
  for (const file of art) {
    const rel = (file.webkitRelativePath || file.name).split("/").filter(Boolean);
    try {
      await writeFile(dir, rel.length > 1 ? rel.slice(1) : rel, file);
    } catch (err) {
      dwarn("folder art copy failed", file.name, err);
    }
  }
  try { await navigator.storage.persist?.(); } catch {}
  dlog("imported", id, name, done);
  return { id, name, count: audio.length };
}

export async function removeImported(opfsId) {
  try {
    await (await importRoot()).removeEntry(opfsId, { recursive: true });
  } catch (err) {
    dwarn("remove imported copy failed", opfsId, err);
  }
}
