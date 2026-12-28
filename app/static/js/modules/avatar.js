// Account pictures: painting them, and the editor block inside the user form.
import { fetchWithCsrf } from "../utils.js";
import { L } from "./i18n.js";
import { showToast, withBusyButton } from "./ui-utils.js";

const SILHOUETTE = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="8" r="4"/><path d="M4 20c0-4 3.6-7 8-7s8 3 8 7"/></svg>`;

const ERRORS = { 400: "users.avatar_email_bad", 404: "users.avatar_not_found", 413: "users.avatar_bad", 415: "users.avatar_bad", 502: "users.avatar_offline" };

const urlFor = (id) => `/api/admin/users/${Number(id)}/avatar`;

export function paintAvatar(el, user) {
  if (!el) return;
  if (!user?.avatar) { el.innerHTML = SILHOUETTE; return; }
  const img = new Image();
  img.alt = "";
  img.onerror = () => { el.innerHTML = SILHOUETTE; };
  img.src = `${urlFor(user.id)}?v=${user.avatar}`;
  el.replaceChildren(img);
}

// The burger header and anything else showing the signed-in user listens to this.
export function updateMe(patch) {
  if (!window._me) return;
  Object.assign(window._me, patch);
  window.dispatchEvent(new CustomEvent("sf:me_updated"));
}

async function send(id, suffix, opts) {
  const res = await fetchWithCsrf(urlFor(id) + suffix, { ...opts, timeoutMs: 60000 });
  if (!res.ok) throw new Error(L(ERRORS[res.status] || "users.avatar_failed"));
  return (await res.json()).avatar;
}

let _user = null;

export function showAvatarEditor(user) {
  _user = { id: user.id, avatar: user.avatar || 0 };
  const email = document.getElementById("editAvatarEmail");
  if (email) email.value = "";
  _paintEditor();
}

function _paintEditor() {
  paintAvatar(document.getElementById("editAvatarPreview"), _user);
  const remove = document.getElementById("btnAvatarRemove");
  if (remove) remove.hidden = !_user?.avatar;
}

export function wireAvatarEditor(onChange) {
  const file = document.getElementById("editAvatarFile");
  const email = document.getElementById("editAvatarEmail");
  const find = document.getElementById("btnAvatarFind");
  if (!file || !find) return;

  const apply = async (btn, suffix, opts) => {
    const user = _user;
    if (!user) return;
    try {
      await withBusyButton(btn, async () => { user.avatar = await send(user.id, suffix, opts); });
      if (user.id === window._me?.id) updateMe({ avatar: user.avatar });
      if (user === _user) _paintEditor();
      onChange?.();
    } catch (e) {
      showToast(e.message, "error");
    }
  };

  const upload = document.getElementById("btnAvatarUpload");
  upload.addEventListener("click", () => file.click());
  file.addEventListener("change", () => {
    const picked = file.files?.[0];
    file.value = "";
    if (picked) apply(upload, "", { method: "PUT", headers: { "Content-Type": "application/octet-stream" }, body: picked });
  });
  const remove = document.getElementById("btnAvatarRemove");
  remove.addEventListener("click", () => apply(remove, "", { method: "DELETE" }));

  const lookup = () => apply(find, "/lookup", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: email.value.trim() }),
  });
  find.addEventListener("click", lookup);
  // Enter here means "find", not "save the whole form".
  email.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); lookup(); } });
}
