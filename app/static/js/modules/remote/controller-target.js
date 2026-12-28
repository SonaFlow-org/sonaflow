// Which device this browser is currently driving, stored where both halves can
// read it.
//
// The devices panel is core (every edition lists and renames its own devices),
// while the controller role is Pro and absent from editions without remote
// control. The panel needs the answer synchronously, in a dozen render paths, so
// it cannot reach for a module that may not exist — hence this shim between them.
//
// Per tab: with localStorage any closing tab cleared the target of the others,
// and a new tab took over a control it was never asked for.

const LS_TARGET = "sf_remote_target";

export function getRemoteTarget() {
  try {
    return sessionStorage.getItem(LS_TARGET) || null;
  } catch {
    return null;
  }
}

export function setRemoteTarget(tokenShort) {
  try {
    if (tokenShort) sessionStorage.setItem(LS_TARGET, tokenShort);
    else sessionStorage.removeItem(LS_TARGET);
  } catch {
    /* private mode or storage disabled: the in-memory target still drives this tab */
  }
}
