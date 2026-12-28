// The signed-in user as this device last saw it, usable before /auth/me answers.
// A new session always passes the login page, which marks identity unverified;
// storage-sync clears the mark once /auth/me confirms the user.

export const ACTIVE_USER_KEY = "__sf_active_user_id";
export const IDENTITY_UNVERIFIED_KEY = "__sf_identity_unverified";
// The browser player and Pro in the browser share one address: the player's own
// user id, the tab-to-tab channel of a sign-in, and the mark a taken-over tab leaves.
export const PLAY_USER_KEY = "__sf_play_user_id";
export const HANDOFF_CHANNEL = "sf-demo-handoff";
export const HANDOFF_FLAG = "sf_handoff_done";

const USER_ROLE_KEY = "__sf_active_user_role";

export function trustedUserId() {
  try {
    if (localStorage.getItem(IDENTITY_UNVERIFIED_KEY)) return null;
    return localStorage.getItem(ACTIVE_USER_KEY) || null;
  } catch { return null; }
}

// Role flags of the trusted user, so role-gated controls (admin, 18+) are drawn
// right before /auth/me answers instead of on a second full redraw.
export function rememberUserRole(me) {
  try {
    localStorage.setItem(USER_ROLE_KEY, JSON.stringify({ role: me?.role ?? null, is_admin: me?.is_admin === true }));
  } catch {}
}

// authState.user, else the trusted last user with the role remembered for it
export function knownUser(authUser) {
  if (authUser) return authUser;
  const id = trustedUserId();
  if (!id) return null;
  try {
    const flags = JSON.parse(localStorage.getItem(USER_ROLE_KEY) || "null");
    return flags ? { id, ...flags } : null;
  } catch { return null; }
}

export function roleSignature(user) {
  return user ? `${user.role ?? ""}:${user.is_admin === true}` : "";
}
