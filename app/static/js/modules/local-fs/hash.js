// The identity the server uses for "do I already have this file":
// md5 of the first 256 KB, a colon, the size — library.calculate_fast_hash.

import { loadVendor } from "./vendor-loader.js";

const VENDOR_URL = "/static/js/vendor/md5.min.js";
const HEAD_BYTES = 256 * 1024;

export async function fastHash(file) {
  if (!file || !file.size) return "empty";
  const md5 = await loadVendor(VENDOR_URL, "md5");
  const head = await file.slice(0, HEAD_BYTES).arrayBuffer();
  return `${md5(new Uint8Array(head))}:${file.size}`;
}
