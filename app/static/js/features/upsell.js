/**
 * Demo upsell: Pro modal on locked-feature clicks + drawer entry.
 * Loaded only when SF_EDITION.features.upsell is true.
 *
 * Both are built once and kept, so every string carries data-i18n: without it
 * the text froze in whatever language was active when the drawer first opened
 * and never followed a language switch.
 */
import { L } from "../modules/i18n.js";
import { showToast } from "../modules/ui-utils.js";
import { PWA_INSTALL_CHANGE, isInstalled, promptInstall } from "../modules/pwa-install.js";

const UPSELL_URL = (window.SF_EDITION || {}).upsell_url || "";
// The demo explains itself instead of free mode, offers the install guide as
// well as Pro, and counts both clicks for the demo's day counters.
const DEMO = !!(window.SF_EDITION || {}).demo;
// The play edition (free player, no server) offers Pro in the browser: the demo sign-up.
const PLAY = !!(window.SF_EDITION || {}).play;
const TRY_PRO_URL = PLAY ? String((window.SF_EDITION || {}).demo_signup_url || "") : "";
const KEYS = PLAY
  ? { title: "upsell.play_title", body: "upsell.play_body", cta: "upsell.demo_cta", note: "upsell.play_note" }
  : DEMO
    ? { title: "upsell.demo_title", body: "upsell.demo_body", cta: "upsell.demo_cta", note: "upsell.demo_note_demo" }
    : { title: "upsell.title", body: "upsell.body", cta: "upsell.cta", note: "upsell.demo_note" };
const KEY = (k) => KEYS[k];
// The key ran out: the drawer row says so and leads to the renewal instead of the offer.
const LICENSE = (window.SF_EDITION || {}).license || {};
const RENEW_URL = LICENSE.state === "expired" ? String(LICENSE.renew_url || "") : "";
const INSTALL_URL = UPSELL_URL.replace(/\/pro\/?$/, "/start");

function demoEvent(kind) {
  if (!DEMO || PLAY) return;
  const csrf = (document.cookie.match(/(?:^|; )sf_csrf=([^;]+)/) || [])[1] || "";
  fetch("/api/demo/event", {
    method: "POST", keepalive: true,
    headers: { "Content-Type": "application/json", "X-CSRF-Token": decodeURIComponent(csrf) },
    body: JSON.stringify({ kind }),
  }).catch(() => {});
}

let _modal = null;

function ensureModal() {
  if (_modal) return _modal;
  const wrap = document.createElement("div");
  wrap.id = "upsellModal";
  wrap.style.cssText = "position:fixed;inset:0;z-index:9999;display:none;align-items:center;justify-content:center;background:rgba(0,0,0,.6);backdrop-filter:blur(4px);";
  wrap.innerHTML = `
    <div style="max-width:420px;margin:16px;padding:24px;border-radius:14px;background:var(--bg-card,#16161d);border:1px solid var(--border,rgba(255,255,255,.1));text-align:center;">
      <h3 style="margin:0 0 10px;font-size:18px;" data-i18n="${KEY("title")}">${L(KEY("title"))}</h3>
      <p style="margin:0 0 18px;font-size:13px;opacity:.8;line-height:1.5;" data-i18n="${KEY("body")}">${L(KEY("body"))}</p>
      <div style="display:flex;gap:10px;justify-content:center;flex-wrap:wrap;">
        ${TRY_PRO_URL ? `<a class="btn btn-primary" href="${TRY_PRO_URL}" target="_blank" rel="noopener" style="text-decoration:none;" data-i18n="upsell.play_try_pro">${L("upsell.play_try_pro")}</a>` : ""}
        ${DEMO && INSTALL_URL ? `<a class="btn${TRY_PRO_URL ? "" : " btn-primary"}" href="${INSTALL_URL}" target="_blank" rel="noopener" style="text-decoration:none;" data-demo-event="install_click" data-i18n="upsell.demo_install">${L("upsell.demo_install")}</a>` : ""}
        ${UPSELL_URL ? `<a class="btn" href="${UPSELL_URL}" target="_blank" rel="noopener" style="text-decoration:none;" data-demo-event="buy_click" data-i18n="${KEY("cta")}">${L(KEY("cta"))}</a>` : ""}
        ${PLAY ? `<button class="btn" type="button" data-pwa-install data-i18n="pwa.install_app">${L("pwa.install_app")}</button>` : ""}
        <button class="btn btn-ghost" data-upsell-close data-i18n="action.close">${L("action.close")}</button>
      </div>
    </div>`;
  wrap.addEventListener("click", (e) => {
    const ev = e.target.closest("[data-demo-event]");
    if (ev) demoEvent(ev.dataset.demoEvent);
    if (e.target.closest("[data-pwa-install]")) installApp();
    if (e.target === wrap || e.target.closest("[data-upsell-close]")) hide();
  });
  document.body.appendChild(wrap);
  _modal = wrap;
  syncInstall();
  return wrap;
}

function show() {
  ensureModal().style.display = "flex";
}

function hide() {
  if (_modal) _modal.style.display = "none";
}

// No prompt to show (already declined in this page load, or a browser without one):
// name the menu path instead of doing nothing.
async function installApp() {
  hide();
  if (await promptInstall() === "unavailable") showToast(L("pwa.hint"), "info", 8000);
}

// Offered wherever the player is not installed yet; gone once it is.
function syncInstall() {
  const show = PLAY && !isInstalled();
  for (const el of document.querySelectorAll("[data-pwa-install]")) el.style.display = show ? "" : "none";
}

function addDrawerInstall(level) {
  if (!PLAY || document.getElementById("drawerInstall")) return;
  const el = document.createElement("button");
  el.type = "button";
  el.id = "drawerInstall";
  el.className = "drawer-upsell";
  el.dataset.pwaInstall = "";
  el.style.marginBottom = "0";
  el.innerHTML = `<span data-i18n="pwa.note">${L("pwa.note")}</span>`
    + ` · <b data-i18n="help.install">${L("help.install")}</b> →`;
  el.addEventListener("click", installApp);
  level.appendChild(el);
  syncInstall();
}

// Last in the drawer and quiet: the way to upgrade is visible, it does not shout.
function addDrawerEntry() {
  const level = document.getElementById("drawerMain");
  if (!level || document.getElementById("drawerUpsell")) return;
  addDrawerInstall(level);
  const el = document.createElement("button");
  el.type = "button";
  el.id = "drawerUpsell";
  el.className = "drawer-upsell";
  const [note, cta] = RENEW_URL ? ["upsell.ended_note", "upsell.renew"] : [KEY("note"), KEY("cta")];
  el.innerHTML = `<span data-i18n="${note}">${L(note)}</span> · <b data-i18n="${cta}">${L(cta)}</b> →`;
  el.addEventListener("click", RENEW_URL ? () => window.open(RENEW_URL, "_blank", "noopener") : show);
  // A footer of the drawer level, under the scrolling list: always at the bottom edge.
  level.appendChild(el);
}

export function init() {
  window.addEventListener("sf:upsell", show);
  window.addEventListener("sf:burger_ready", addDrawerEntry);
  window.addEventListener(PWA_INSTALL_CHANGE, syncInstall);
  // Back from a finished Pro trial (demo-exit.js): say so once, then clean the address.
  if (PLAY && new URLSearchParams(location.search).get("pro") === "ended") {
    const modal = ensureModal();
    const title = modal.querySelector("h3");
    if (title) {
      title.dataset.i18n = "upsell.play_ended_title";
      title.textContent = L("upsell.play_ended_title");
    }
    const body = modal.querySelector("p");
    if (body) {
      body.dataset.i18n = "upsell.play_ended_body";
      body.textContent = L("upsell.play_ended_body");
    }
    show();
    history.replaceState(null, "", location.pathname + location.hash);
  }
}
