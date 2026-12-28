/**
 * Remote Control module entry point.
 * Bus is connected by network-gate heartbeat (bus.js starts with
 * _explicitDisconnect=false, otherwise wantsConnection() remains false).
 *
 * The three roles are Pro and are imported dynamically: editions without remote
 * control delete those files, and this module still loads — it is also the way
 * the core reaches the devices panel (initDevicesPanelOnly).
 */

import { busEvents } from "./bus.js";
import { initDevicesPanel } from "./devices-panel.js";

let _inited = false;
let _panelBound = false;

function _bindDevicesPanelWhenReady() {
  if (_panelBound) return;
  if (document.getElementById("drawerDevicesList")) {
    _panelBound = true;
    initDevicesPanel();
    return;
  }
  window.addEventListener("sf:burger_ready", () => {
    if (_panelBound) return;
    _panelBound = true;
    initDevicesPanel();
  }, { once: true });
}

// Free tier: account/devices panel only (list, rename, revoke, logout) —
// remote-control roles stay off, the control toggle is inert via edition gates.
export function initDevicesPanelOnly() {
  _bindDevicesPanelWhenReady();
}

export function initRemote() {
  if (_inited) return Promise.resolve();
  _inited = true;
  // Before the await: the panel belongs to the core and must not wait on — or be
  // lost to — a role module that is missing or slow to arrive.
  _bindDevicesPanelWhenReady();
  // Audio sync listens for follow requests from the moment the bus is up: a
  // device can be asked to lead without ever opening the panel itself. Loaded
  // lazily so the calibration code is not in the boot path.
  import("./sync/index.js").then(m => m.initSync()).catch(() => {});
  // bus.connect() removed — network-gate auto-connects during heartbeat
  return Promise.all([
    import("./target-role.js"),
    import("./controller-role.js"),
    import("./ui-driver.js"),
  ]).then(([target, controller, driver]) => {
    // Same order as when these were static imports: the target subscribes first,
    // then the controller UI, then the view mirror.
    target.initTargetRole();
    controller.wireControllerUi();
    driver.initUiDriver();
  }).catch((e) => {
    // A build that gates remote on but ships no roles, or a network hiccup: the
    // devices panel above still works. Allow a later retry.
    _inited = false;
    console.warn("remote roles unavailable", e);
  });
}

export { busEvents };
