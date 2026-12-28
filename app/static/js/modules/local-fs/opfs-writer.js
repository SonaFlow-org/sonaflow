// Safari writes OPFS only from a worker, through a sync access handle.
self.onmessage = async (e) => {
  const { root, path, file } = e.data || {};
  try {
    let dir = await navigator.storage.getDirectory();
    for (const part of [...root, ...path.slice(0, -1)]) dir = await dir.getDirectoryHandle(part, { create: true });
    const fh = await dir.getFileHandle(path[path.length - 1], { create: true });
    const handle = await fh.createSyncAccessHandle();
    const bytes = new Uint8Array(await file.arrayBuffer());
    handle.truncate(0);
    handle.write(bytes, { at: 0 });
    handle.flush();
    handle.close();
    self.postMessage({ ok: true, path });
  } catch (err) {
    self.postMessage({ ok: false, path, error: String(err) });
  }
};
