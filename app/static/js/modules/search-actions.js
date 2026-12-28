/**
 * Extra buttons in the search results toolbar, next to the refresh button.
 *
 * The core ships none: a plugin registers its own from its client entry:
 *
 *   api.registerSearchAction({ id: "my-action", create: () => HTMLElement });
 *
 * create() runs on every toolbar render and must return a fresh element.
 * A registration after the toolbar was drawn (plugins load late) fires
 * sf:search_actions_changed so the toolbar can add the button in place.
 */

const _actions = new Map();

export function registerSearchAction(action) {
  if (!action?.id || typeof action.create !== "function") return;
  _actions.set(action.id, action);
  window.dispatchEvent(new CustomEvent("sf:search_actions_changed"));
}

export function createSearchActionButtons() {
  return [..._actions.values()].map((a) => {
    const el = a.create();
    if (el) el.dataset.searchAction = a.id;
    return el;
  }).filter(Boolean);
}
