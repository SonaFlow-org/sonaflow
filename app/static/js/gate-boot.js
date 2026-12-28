/**
 * Early edition gate — a plain script, not a module, so it runs while the page
 * is parsed instead of waiting for the module graph.
 *
 * Gated elements start hidden in CSS and only appear once something stamps
 * data-gate-checked on them (see modules/base.css). That stamp used to come
 * from app.js, which is deferred: the Search and Top tabs popped in a second
 * after everything else. This pass makes the same decision from the boot
 * payload immediately; app.js re-runs the full logic (Pro badges, lock modes,
 * capabilities that arrive with a plugin) right after and stays the authority.
 *
 * It only ever hides — anything it cannot decide is left to app.js.
 */
(function () {
  var ed = window.SF_EDITION || {};
  var build = ed.features_build || ed.features || {};
  var caps = ed.capabilities || {};
  // Same rule as canSearch/canCharts/canStore: a boot-time capability only.
  var CAPS = { search: !!caps.search, acquire: !!caps.acquire, storage: !!caps.storage, charts: !!caps.charts };

  function hide(el) {
    if (el.tagName === "OPTION") el.disabled = true;
    el.style.display = "none";
  }

  function pass() {
    var nodes = document.querySelectorAll("[data-edition-feature], [data-capability]");
    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i];
      var feature = el.dataset.editionFeature;
      if (feature) {
        var names = feature.split(/\s+/);
        var present = false;
        for (var n = 0; n < names.length; n++) if (build[names[n]] !== false) present = true;
        if (!present) { hide(el); el.dataset.gateChecked = "1"; continue; }
      }
      var cap = el.dataset.capability;
      if (cap && cap in CAPS && !CAPS[cap]) { hide(el); el.dataset.gateChecked = "1"; continue; }
      // Visible as far as this pass can tell; app.js confirms and may re-hide.
      el.dataset.gateChecked = "1";
    }
  }

  // The tag sits after the markup it gates, so run now — waiting for
  // DOMContentLoaded put this after the other blocking scripts and the tabs
  // still arrived a couple of hundred milliseconds late. The second pass is for
  // anything the page adds afterwards.
  pass();
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", pass, { once: true });
  }
})();
