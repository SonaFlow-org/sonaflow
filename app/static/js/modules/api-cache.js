// The service worker's API snapshots (profile, storage, library) belong to the
// signed-in account: dropped when the account leaves this browser.
export async function clearApiSnapshots() {
  try {
    const names = await caches.keys();
    await Promise.all(names.filter((name) => name.endsWith(":api")).map((name) => caches.delete(name)));
  } catch {}
}
