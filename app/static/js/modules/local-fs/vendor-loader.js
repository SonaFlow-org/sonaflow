// Vendored universal-module scripts are loaded once, on demand, from our own origin.

const _loading = new Map();

export function loadVendor(url, globalName) {
  if (globalName && window[globalName]) return Promise.resolve(window[globalName]);
  if (_loading.has(url)) return _loading.get(url);

  const promise = new Promise((resolve, reject) => {
    const el = document.createElement("script");
    el.src = url;
    el.async = true;
    el.onload = () => {
      if (globalName && !window[globalName]) {
        reject(new Error(`${url} loaded but ${globalName} is missing`));
        return;
      }
      resolve(globalName ? window[globalName] : true);
    };
    el.onerror = () => reject(new Error(`Failed to load ${url}`));
    document.head.appendChild(el);
  });

  _loading.set(url, promise);
  promise.catch(() => _loading.delete(url));
  return promise;
}
