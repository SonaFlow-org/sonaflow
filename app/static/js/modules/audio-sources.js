/**
 * Server-side audio sources offered in Settings → Audio Source.
 *
 * The core knows exactly one: the local disk. Anything else — a track kept in
 * external storage and streamed back from there — belongs to the plugin that
 * implements it, so the plugin registers it from its client entry:
 *
 *   export async function init(api) {
 *     api.registerAudioSource({ id: "my_storage", label: () => api.L("…"), icon: "<svg…>" });
 *   }
 *
 * There is no edition flag and no placeholder option in the markup: an install
 * without the plugin has no such entry at all, rather than a greyed one naming a
 * service it cannot reach.
 *
 * The drawer is built lazily (sf:burger_ready), and a plugin may register before
 * or after that — registrations are kept and applied whenever the select appears.
 */

// The same setting is offered twice: in the drawer and in the admin System tab.
const SELECT_IDS = ["playbackSourceSelect", "settingPlaybackSource"];
const _sources = new Map();

function _selects() {
  return SELECT_IDS.map((id) => document.getElementById(id)).filter(Boolean);
}

function _applyOne(select, source) {
  let option = select.querySelector(`option[value="${CSS.escape(source.id)}"]`);
  if (!option) {
    option = document.createElement("option");
    option.value = source.id;
    select.appendChild(option);
  }
  option.dataset.pluginSource = "1";
  if (source.icon) option.dataset.icon = source.icon;
  if (source.i18nKey) option.dataset.i18n = source.i18nKey;
  const label = typeof source.label === "function" ? source.label() : source.label;
  option.textContent = label || source.id;
}

export function applyPluginAudioSources() {
  const selects = _selects();
  if (!selects.length) return;
  for (const select of selects) {
    for (const source of _sources.values()) _applyOne(select, source);
    // The stored value may name a source whose plugin has just arrived; re-assert
    // it so the control shows what the server actually uses.
    const wanted = select.dataset.pendingValue;
    if (wanted && select.querySelector(`option[value="${CSS.escape(wanted)}"]`)) {
      select.value = wanted;
      delete select.dataset.pendingValue;
    }
  }
  window.dispatchEvent(new CustomEvent("sf:audio_sources_changed"));
}

export function registerAudioSource(source) {
  if (!source || !source.id) {
    console.warn("[audio-sources] ignoring a source without an id", source);
    return;
  }
  _sources.set(source.id, source);
  applyPluginAudioSources();
}

export function pluginAudioSources() {
  return [..._sources.values()];
}

// The drawer is built lazily, later than the plugins load on a warm start. The
// admin System tab calls applyPluginAudioSources() itself, before it turns the
// select into a custom one.
window.addEventListener("sf:burger_ready", () => applyPluginAudioSources());
