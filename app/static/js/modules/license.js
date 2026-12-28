/**
 * License panel (Pro editions and the free build, which turns into Pro here): status, activation in two steps (key + email, then the mailed code), a trial key
 * by mail, deactivation.
 * Collapsible drawer section below the track cache; loaded only when SF_EDITION.license exists.
 */
import { L } from "./i18n.js";
import { getCookie, escapeHtml } from "../utils.js";
import { collapseDrawerSectionsExcept } from "../burger-menu.js";
import { Settings } from "./storage-sync.js";
import { showConfirm } from "./ui-utils.js";

let _lastStatus = null;
// A new seat is confirmed by a code mailed to the buyer: what was typed in step one, kept for step two.
let _pending = null;

function _headers() {
  const h = { "Content-Type": "application/json" };
  const csrf = getCookie("sf_csrf");
  if (csrf) h["X-CSRF-Token"] = csrf;
  return h;
}

async function _post(path, body) {
  const res = await fetch(path, { method: "POST", headers: _headers(), body: JSON.stringify(body || {}) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const d = data.detail;
    throw Object.assign(new Error((d && d.code) || d || res.statusText), { retryAt: (d && d.retry_at) || 0 });
  }
  return data;
}

// A call to the licence service can take seconds. Without this the button looks
// dead, so it gets clicked again — and a second activation races the first.
async function _busy(btn, body, run) {
  const label = btn.textContent;
  const others = [...body.querySelectorAll("button")];
  others.forEach((b) => { b.disabled = true; });
  btn.textContent = L("license.working");
  try {
    await run();
  } finally {
    others.forEach((b) => { b.disabled = false; });
    btn.textContent = label;
  }
}

// The server starts again with Pro or without it: wait for the new build, let the service worker
// take it, then load the page anew.
async function _awaitRestart(show, text = "license.pack_restarting") {
  const before = window.APP_BUILD;
  show(L(text));
  for (const until = Date.now() + 120000; Date.now() < until;) {
    await new Promise((r) => setTimeout(r, 1500));
    try {
      const res = await fetch("/api/version", { cache: "no-store", signal: AbortSignal.timeout(4000) });
      if (res.ok && (await res.json()).build !== before) {
        await _takeNewWorker();
        await _reloadFresh();
        return;
      }
    } catch {}
  }
  show(L("license.pack_manual"));
}

async function _takeNewWorker() {
  try {
    const reg = await navigator.serviceWorker?.getRegistration();
    if (!reg || !navigator.serviceWorker.controller) return;
    const taken = new Promise((r) => navigator.serviceWorker.addEventListener("controllerchange", r, { once: true }));
    await reg.update();
    const next = reg.installing;
    const loaded = next && new Promise((r) => next.addEventListener("statechange", r, { once: true }));
    await Promise.race([taken, loaded, new Promise((r) => setTimeout(r, 15000))]);
    // A playing track holds the old worker: it leaves with this page.
    await Promise.race([taken, new Promise((r) => setTimeout(r, 1000))]);
  } catch {}
}

// Answer of /activate and /pack: reload now, wait for the restart, or say what went wrong.
async function _finish(body, st) {
  _pending = null;
  const pack = st.pack;
  if (!pack) { await _reloadFresh(); return; }
  _lastStatus = { ...(_lastStatus || {}), ...st,
    pack_pending: pack.state === "failed" ? "download" : "restart" };
  _renderBody(body, _lastStatus);
  const show = (text) => { const el = body.querySelector("#licPackNote"); if (el) el.textContent = text; };
  if (pack.state === "failed") {
    const key = `license.pack_err.${pack.error}`;
    show(L(key) === key ? pack.error : L(key));
  } else if (pack.restart === "auto") {
    body.querySelectorAll("button").forEach((b) => { b.disabled = true; });
    await _awaitRestart(show);
  }
}

function _packBlock(st) {
  if (!st || !st.pack_pending) return "";
  const restart = st.pack_pending === "restart";
  return `
      <div id="licPackNote" style="font-size:12px;color:var(--accent,#19e3b1);margin-bottom:8px;line-height:1.4;">${L(restart ? "license.pack_manual" : "license.pack_missing")}</div>
      ${restart ? "" : `<button id="licPackBtn" class="btn" style="width:100%;margin-bottom:6px;">${L("license.pack_btn")}</button>`}`;
}

function _statusText(st) {
  if (!st) return "…";
  if (st.state === "active") {
    if (st.trial) return L("license.trial_active", { days: st.days_left });
    return st.days_left == null ? L("license.active_forever") : L("license.active", { days: st.days_left });
  }
  if (["expired", "offline", "clock"].includes(st.state)) return L(`license.${st.state}`);
  // unlinked or revoked by the service: say why Pro went off
  return st.reason ? _errText({ message: st.reason }) : L("license.unactivated");
}

// The license state is part of the boot payload in the app page, and the worker answers "/" from its
// cache: drop that copy first, or the reload shows the state from before the change.
async function _reloadFresh() {
  try {
    for (const name of await caches.keys()) {
      if (name.endsWith(":app")) await (await caches.open(name)).delete("/");
    }
  } catch {}
  window.location.reload();
}

// The service answers with a code ("seats_full", "email_mismatch", ...): a sentence when there is one.
function _errText({ message: code, retryAt }) {
  const key = `license.err.${code}`;
  const text = L(key, { date: retryAt ? new Date(retryAt * 1000).toLocaleString() : "—" });
  return text === key ? code : text;
}

function _renderBody(body, st) {
  const isFree = !st || st.state !== "active";
  const p = _pending;
  const typed = p || (st && st.form) || {};
  body.innerHTML = `
    <div style="padding:0 10px 10px;">
      <div id="licStatusLine" style="font-size:12px;margin-bottom:8px;color:${isFree ? "var(--fg-mute,#999)" : "var(--accent,#19e3b1)"};">${_statusText(st)}</div>
      ${st && st.renew_url ? `<a href="${escapeHtml(st.renew_url)}" target="_blank" rel="noopener noreferrer"
         style="display:block;margin-bottom:8px;font-size:12px;color:var(--accent,#19e3b1);">${L("license.renew")}</a>` : ""}
      ${isFree ? `
      <input id="licEmail" class="form-input" type="email" placeholder="${L("license.email_ph")}" ${p ? "readonly" : ""}
             value="${escapeHtml(typed.email || (st && st.email) || "")}" style="width:100%;margin-bottom:6px;">
      <input id="licKey" class="form-input" type="text" placeholder="${L("license.key_ph")}" ${p ? "readonly" : ""}
             value="${escapeHtml(typed.key || "")}" style="width:100%;margin-bottom:8px;">
      ${p ? `
      <div style="font-size:12px;color:var(--accent,#19e3b1);margin-bottom:6px;line-height:1.4;">${L("license.code_hint", { email: escapeHtml(p.email) })}</div>
      <input id="licCode" class="form-input" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="6"
             placeholder="${L("license.code_ph")}" style="width:100%;margin-bottom:8px;">
      <button id="licActivateBtn" class="btn" style="width:100%;">${L("license.confirm")}</button>
      <button id="licBackBtn" class="btn btn-ghost" style="width:100%;margin-top:6px;">${L("license.back")}</button>
      ` : `
      ${st && st.state === "expired" ? `<button id="licRenewedBtn" class="btn" style="width:100%;margin-bottom:6px;">${L("license.renewed_btn")}</button>` : ""}
      <button id="licActivateBtn" class="btn" style="width:100%;">${L("license.activate")}</button>
      <button id="licTrialBtn" class="btn btn-ghost" style="width:100%;margin-top:6px;">${L("license.trial_btn")}</button>
      <div id="licNote" style="font-size:12px;color:var(--accent,#19e3b1);margin-top:6px;line-height:1.4;"></div>
      `}
      <div id="licError" style="color:#ff7676;font-size:12px;margin-top:6px;min-height:14px;"></div>
      ` : `${_packBlock(st)}
      <button id="licReleaseBtn" class="btn btn-ghost" style="width:100%;">${L("license.deactivate")}</button>
      <div id="licDeError" style="color:#ff7676;font-size:12px;margin-top:6px;min-height:14px;"></div>
      `}
      ${st && st.portal_url ? `<a href="${escapeHtml(st.portal_url)}" target="_blank" rel="noopener noreferrer"
         style="display:block;margin-top:8px;font-size:12px;color:var(--accent,#19e3b1);">${L("license.manage")}</a>` : ""}
    </div>`;

  const err = (msg) => { const el = body.querySelector("#licError"); if (el) el.textContent = msg || ""; };

  body.querySelector("#licBackBtn")?.addEventListener("click", () => {
    _pending = null;
    _renderBody(body, st);
  });

  body.querySelector("#licActivateBtn")?.addEventListener("click", async (e) => {
    err("");
    const key = body.querySelector("#licKey")?.value.trim();
    const email = body.querySelector("#licEmail")?.value.trim();
    const code = body.querySelector("#licCode")?.value.trim() || "";
    if (!key || !email) { err(L("license.need_key_email")); return; }
    if (_pending && !code) { err(L("license.need_code")); return; }
    await _busy(e.currentTarget, body, async () => {
      try {
        const res = await _post("/api/license/activate", { key, email, code });
        if (res.need_code) {
          _pending = { key, email };
          _renderBody(body, st);
          body.querySelector("#licCode")?.focus();
          return;
        }
        await _finish(body, res);
      } catch (err_) { err(_errText(err_)); }
    });
  });

  body.querySelector("#licRenewedBtn")?.addEventListener("click", async (e) => {
    err("");
    await _busy(e.currentTarget, body, async () => {
      try {
        const res = await _post("/api/license/refresh", {});
        if (res.state === "active") await _finish(body, res);
        else err(L("license.not_renewed"));
      } catch (err_) { err(_errText(err_)); }
    });
  });

  body.querySelector("#licTrialBtn")?.addEventListener("click", async (e) => {
    err("");
    const note = body.querySelector("#licNote");
    note.textContent = "";
    const email = body.querySelector("#licEmail")?.value.trim();
    if (!email) { err(L("license.need_email")); return; }
    await _busy(e.currentTarget, body, async () => {
      try {
        await _post("/api/license/trial", { email });
        note.textContent = L("license.trial_sent", { email });
        body.querySelector("#licKey")?.focus();
      } catch (err_) { err(_errText(err_)); }
    });
  });

  body.querySelector("#licPackBtn")?.addEventListener("click", async (e) => {
    await _busy(e.currentTarget, body, async () => {
      try {
        await _finish(body, await _post("/api/license/pack", {}));
      } catch (err_) {
        const el = body.querySelector("#licDeError");
        if (el) el.textContent = _errText(err_);
      }
    });
  });

  body.querySelector("#licReleaseBtn")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget; // currentTarget is null after an await
    const deErr = (msg) => { const el = body.querySelector("#licDeError"); if (el) el.textContent = msg || ""; };
    deErr("");
    const ok = await showConfirm({
      title: L("license.release_title"),
      text: L("license.release_text"),
      okLabel: L("license.release_ok"),
    });
    if (!ok) return;
    await _busy(btn, body, async () => {
      try {
        const res = await _post("/api/license/release", {});
        if (res.pack?.restart === "auto") {
          await _awaitRestart(deErr, "license.pack_leaving");
          deErr("");
        }
        await _reloadFresh();
      } catch (err_) { deErr(_errText(err_)); }
    });
  });
}

function _mount() {
  const cacheSection = document.getElementById("cacheSection");
  if (!cacheSection || document.getElementById("licenseSection")) return;

  const section = document.createElement("div");
  section.id = "licenseSection";
  section.className = "drawer-devices";
  section.innerHTML = `
    <button type="button" class="drawer-devices-header" id="drawerLicenseHeader" aria-expanded="false">
      <svg class="dh-icon" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M21 2l-2 2m-7.61 7.61a5.5 5.5 0 1 1-7.778 7.778 5.5 5.5 0 0 1 7.777-7.777zm0 0L15.5 7.5m0 0l3 3L22 7l-3-3"/>
      </svg>
      <span class="dh-label" data-i18n="license.title">License</span>
      <svg class="dh-chevron" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 6 15 12 9 18"/></svg>
    </button>
    <div class="drawer-devices-body" id="drawerLicenseBody" hidden></div>`;
  cacheSection.after(section);

  const header = section.querySelector("#drawerLicenseHeader");
  const body = section.querySelector("#drawerLicenseBody");
  const collapsed = localStorage.getItem("sf_license_collapsed") !== "0";
  body.hidden = collapsed;
  header.setAttribute("aria-expanded", String(!collapsed));
  header.addEventListener("click", () => {
    const expand = body.hidden;
    if (expand) collapseDrawerSectionsExcept("drawerLicenseHeader");
    body.hidden = !expand;
    header.setAttribute("aria-expanded", String(expand));
    try { Settings.set("sf_license_collapsed", expand ? "0" : "1", { sync: true, emit: false }); } catch {}
  });

  _lastStatus = (window.SF_EDITION || {}).license;
  _renderBody(body, _lastStatus);
  fetch("/api/license/status")
    .then((r) => (r.ok ? r.json() : null))
    .then((st) => { if (st) { _lastStatus = st; _renderBody(body, st); } })
    .catch(() => {});

  window.addEventListener("sf:lang_change", () => _renderBody(body, _lastStatus));
}

export function init() {
  window.addEventListener("sf:burger_ready", _mount);
}
