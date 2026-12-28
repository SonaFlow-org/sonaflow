/**
 * Per-user rights (/auth/me → rights) as body classes: rules in base.css hide
 * the controls, including ones drawn later. The server refuses on its own.
 */
import { busEvents } from "./remote/bus.js";
import { authState } from "./state.js";

const KEY = "__sf_active_user_rights"; // last answer, so a reload never flashes a refused button
const CLASS_OF = {
  can_upload: "no-upload",
  can_download: "no-download",
  can_mark_18plus: "no-mark-18plus",
};

function paint(rights) {
  for (const [right, cls] of Object.entries(CLASS_OF)) {
    document.body.classList.toggle(cls, rights?.[right] === false);
  }
}

export function applyUserRights(me) {
  paint(me?.rights);
  try { localStorage.setItem(KEY, JSON.stringify(me?.rights || {})); } catch {}
}

export function initUserRights() {
  try { paint(JSON.parse(localStorage.getItem(KEY) || "null")); } catch {}
  // The admin changed something for this account: take it without a reload
  busEvents.addEventListener("library_access_changed", async () => {
    try {
      const res = await fetch("/auth/me");
      if (!res.ok) return;
      const me = await res.json();
      authState.user = me;
      window._me = me;
      applyUserRights(me);
    } catch (e) {
      console.warn("rights refresh failed", e);
    }
  });
}
