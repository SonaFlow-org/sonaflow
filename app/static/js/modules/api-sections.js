/**
 * Sections a plugin contributes to the admin API tab.
 *
 * The tab builds itself from the settings schema providers declare, which fits
 * plain key/value fields. Anything with its own shape — a textarea, a file
 * upload, a toggle that reveals the rest — comes from here instead:
 *
 *   api.registerApiKeySection({
 *     id: "my_section",
 *     order: 3,
 *     render: () => "<div class='admin-config-group'>…</div>",
 *     wire: (container) => { … },   // optional, after the section is in the DOM
 *   });
 *
 * A section can instead hand its fields to the tab's own renderer, and be shown
 * to every user (not only admins) when it holds personal settings:
 *
 *   api.registerApiKeySection({
 *     id: "my_personal", personal: true, order: 2, icon: "<svg…>",
 *     title: () => api.L("my.title"),
 *     load: async () => ({ items: [{ key, label, type, options? }], data: { key: value } }),
 *     save: async (payload) => { … },   // the group's Save button
 *   });
 *
 * Registering fires sf:api_sections_changed, so an open tab re-renders.
 */
const _sections = new Map();

export function registerApiKeySection(section) {
  if (!section || !section.id || (typeof section.render !== "function" && typeof section.load !== "function")) {
    console.warn("[api] ignoring a section without id/render", section);
    return;
  }
  _sections.set(section.id, section);
  window.dispatchEvent(new CustomEvent("sf:api_sections_changed", { detail: { id: section.id } }));
}

export function apiKeySections() {
  return [..._sections.values()];
}
