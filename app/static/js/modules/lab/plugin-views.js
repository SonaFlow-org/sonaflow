/**
 * Lab views contributed by plugins.
 *
 * The Lab ships its own views (collections, galaxy, and the advanced ones); a
 * plugin adds another by calling registerLabView() from its client entry:
 *
 *   export async function init(api) {
 *     api.registerLabView({ id: "my-view", label: () => api.L("my_view.title"),
 *                           icon: "<svg…>", render: (el, ctx) => …, suspend: () => … });
 *   }
 *
 * render(el, ctx) gets ctx.renderHeader — the Lab pane header builder.
 *
 * The tab exists because a plugin is installed — there is no edition flag for
 * it. Registering fires sf:lab_views_changed so an open Lab re-renders its nav
 * without a reload.
 */
const _views = new Map();

export function registerLabView(view) {
  if (!view || !view.id || typeof view.render !== "function") {
    console.warn("[Lab] ignoring a plugin view without id/render", view);
    return;
  }
  _views.set(view.id, view);
  window.dispatchEvent(new CustomEvent("sf:lab_views_changed", { detail: { id: view.id } }));
}

export function pluginLabViews() {
  return [..._views.values()];
}

export function pluginLabView(id) {
  return _views.get(id) || null;
}
