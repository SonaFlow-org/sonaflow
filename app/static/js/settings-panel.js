/**
 * Settings panel: bindings for selects, toggles, inputs.
 * Initialized on boot, independent of burger menu.
 */

import { showToast, initCustomSelects, syncCustomSelectButton } from "./modules/ui-utils.js";
import { applyPluginAudioSources } from "./modules/audio-sources.js";
import { Settings } from "./modules/storage-sync.js";
import { L } from "./modules/i18n.js";
import { usesNativeAudioOutput, nativeChainDisabled, isIosAudioPlatform } from "./player/visualizer-bridge.js";
import { initUiScale } from "./features/ui-scale.js";
import { playbackStrategies } from "./player/playback-strategies.js";
import { defaultPlayerLayout } from "./player/player-layout.js";
import { selectedEngine, secureContextOk, ENGINE_NATIVE, ENGINE_WASM, ENGINE_NATIVE_DRY, WASM_FAILED_KEY } from "./player/dsp/engine.js";

let _panelInitialized = false;

const shellNativePlayer = () => typeof window.SonaFlowPlayer !== "undefined";

export function initSettingsPanel() {
  if (_panelInitialized) return;

  // Search Limit (tracks per provider) - moved from drawer since it is now in search
  const searchLimitSelect = document.getElementById("searchLimitSelect");
  if (searchLimitSelect) {
    searchLimitSelect.value = Settings.get("sf_search_limit", "10");
    // Synchronize text of custom select if already initialized
    searchLimitSelect.dispatchEvent(new Event("change"));

    searchLimitSelect.addEventListener("change", () => {
      Settings.set("sf_search_limit", searchLimitSelect.value);
    });
  }

  const drawer = document.getElementById("settingsDrawer");
  if (!drawer) {
    console.warn("[settings-panel] DOM not ready — burger-menu must be injected first");
    return;
  }
  // Set the guard BEFORE binding: if init throws below, a retried init must
  // not add duplicate listeners (every toggle would then flip twice per tap).
  _panelInitialized = true;

  // Visualizer Select
  const visualizerSelect = document.getElementById("visualizerSelect");

  const syncVisualizerPowerSaveFlag = (style, options = { sync: true, emit: true }) => {
    const allowVisualizers = style !== "off";
    if (Settings.get("sf_ps_visualizers", false) !== allowVisualizers) {
      Settings.set("sf_ps_visualizers", allowVisualizers, options);
    }
  };

  const syncVisualizerAvailability = () => {
    if (!visualizerSelect) return;
    const storedValue = Settings.get("sf_visualizer_style", "off");
    visualizerSelect.value = Array.from(visualizerSelect.options).some((option) => option.value === storedValue)
      ? storedValue
      : "off";
    // native-dry has no spectrum source by design; the select says so instead
    // of accepting a choice that would never draw. Changes only with a reload.
    const dry = nativeChainDisabled();
    visualizerSelect.disabled = dry;
    visualizerSelect.title = dry ? L('admin.visualizer_native_dry_hint') : "";
    visualizerSelect.closest(".drawer-menu-item")?.classList.toggle("drawer-menu-item--disabled", dry);
    visualizerSelect.closest(".custom-select-wrapper")?.classList.toggle("is-disabled", dry);
    syncCustomSelectButton(visualizerSelect);
  };

  const updateVisList = (payload) => {
    if (!visualizerSelect || !payload) return;
    
    let visMap = payload;
    let order = null;
    
    if (payload.visualizers && typeof payload.visualizers === 'object' && !Array.isArray(payload.visualizers)) {
      visMap = payload.visualizers;
      order = payload.order;
    }
    
    if (!order || !Array.isArray(order)) {
      order = Object.keys(visMap);
    }

    visualizerSelect.innerHTML = `<option value="off">${L('admin.visualizer_off')}</option>`;
    for (const key of order) {
      if (!visMap[key]) continue;
      const option = document.createElement('option');
      option.value = key;
      option.textContent = visMap[key]._sf_label || key;
      visualizerSelect.appendChild(option);
    }
    const storedValue = Settings.get("sf_visualizer_style", "off");
    visualizerSelect.value = Array.from(visualizerSelect.options).some((option) => option.value === storedValue)
      ? storedValue
      : "off";
    if (typeof initCustomSelects === 'function') initCustomSelects(drawer);
    syncVisualizerAvailability();
  };

  // Player layout (player-layout.js listens for sf:player_layout_change)
  const playerLayoutSelect = document.getElementById("playerLayoutSelect");
  if (playerLayoutSelect) {
    playerLayoutSelect.value = Settings.get("sf_player_layout") || defaultPlayerLayout();
    syncCustomSelectButton(playerLayoutSelect);
    playerLayoutSelect.addEventListener("change", () => {
      Settings.set("sf_player_layout", playerLayoutSelect.value || defaultPlayerLayout());
    });
  }
  // "Controls on top" swaps the rows of the classic layout only.
  const controlsTopItem = document.getElementById("mobileControlsTopItem");
  const syncControlsTopRow = (layout) => {
    if (controlsTopItem) controlsTopItem.hidden = (layout || defaultPlayerLayout()) !== "classic";
  };
  syncControlsTopRow(Settings.get("sf_player_layout"));
  window.addEventListener("sf:player_layout_change", (e) => syncControlsTopRow(e.detail));
  // On by default: no stored value means on.
  document.getElementById("playerSwipeExpandToggle")?.classList.toggle("on", Settings.get("sf_player_swipe_expand", true) !== false);

  window.addEventListener('sf:visualizers_loaded', (e) => updateVisList(e.detail));
  if (window.sf_all_visualizers && Array.isArray(window.sf_visualizer_order)) {
    updateVisList({ visualizers: window.sf_all_visualizers, order: window.sf_visualizer_order });
  } else {
    window.sf_load_visualizers?.();
  }

  visualizerSelect?.addEventListener("change", () => {
    const nextStyle = visualizerSelect.value || "off";
    if (Settings.get("sf_power_save") === true) {
      syncVisualizerPowerSaveFlag(nextStyle, { sync: true, emit: true });
    }
    Settings.set("sf_visualizer_style", nextStyle);
  });

  window.addEventListener("sf:power_save_change", (e) => {
    if (e.detail === true) {
      const currentStyle = Settings.get("sf_visualizer_style", "off");
      syncVisualizerPowerSaveFlag(currentStyle, { sync: true, emit: true });
    }
    syncVisualizerAvailability();
  });
  window.addEventListener("sf:ps_visualizers_change", () => {
    syncVisualizerAvailability();
  });

  // Audio Source
  const playbackSourceSelect = document.getElementById("playbackSourceSelect");
  if (playbackSourceSelect) {
    const stored = Settings.get("sf_playback_source", "local");
    if (playbackSourceSelect.querySelector(`option[value="${CSS.escape(stored)}"]`)) {
      playbackSourceSelect.value = stored;
    } else {
      // A source whose plugin has not loaded yet (or is gone): remember the
      // stored value so audio-sources.js can re-apply it when it registers.
      playbackSourceSelect.dataset.pendingValue = stored;
    }
    playbackSourceSelect.addEventListener("change", () => {
      Settings.set("sf_playback_source", playbackSourceSelect.value);
      const label = playbackSourceSelect.selectedOptions[0]?.textContent?.trim() || playbackSourceSelect.value;
      showToast(`${L('system.audio_source')}: ${label}`);
    });
    applyPluginAudioSources();
  }

  // Transcoding (admin-only mirror)
  const burgerTranscodingToggle = document.getElementById("burgerTranscodingToggle");
  if (burgerTranscodingToggle) {
    burgerTranscodingToggle.classList.toggle("on", !!Settings.get("sf_transcoding", false));
    burgerTranscodingToggle.addEventListener("click", async () => {
      const next = !burgerTranscodingToggle.classList.contains("on");
      burgerTranscodingToggle.classList.toggle("on", next);
      Settings.set("sf_transcoding", next);
      try {
        await fetch("/api/admin/settings", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ transcoding: next }),
        });
      } catch {}
      showToast(`${L('system.transcoding_enabled')}: ${next ? 'ON' : 'OFF'}`);
    });
  }

  // Media3 owns the output on the APK; nothing native reads sf_direct_audio.
  // Heal the value an older direct-output toggle left latched (it survives per device).
  if (typeof window.SonaFlowPlayer !== "undefined" && Settings.get("sf_direct_audio", false) === true) {
    Settings.set("sf_direct_audio", false);
  }

  // Which engine produces the sound. Exactly one runs, so this is a select and not
  // three toggles that can contradict each other. Same reload rule as direct output
  // and for the same reason: the chain is built once, when the context is created.
  // "DSP" is the Rust chain in the best host each platform has — the native Media3
  // player on the APK, the wasm worklet in a browser. "Native" is that same player
  // with the chain switched off, which is the cheapest way to listen on a phone;
  // it does not exist in a browser, where there is no player to speak of.
  // "Direct" takes the element out of the Web Audio graph altogether:
  // no EQ/FX, but no render deadline to miss. iOS starts there, because a live
  // AudioContext stops with the lock screen; so on iOS it is the engine flag off.
  // One note for the whole page: over plain http the browser withholds the audio
  // worklet and the Cache Storage API, and both failures look like our bugs.
  const insecureHint = document.getElementById("insecureContextHint");
  if (insecureHint && !shellNativePlayer() && !secureContextOk()) insecureHint.hidden = false;

  const audioPathSelect = document.getElementById("audioPathSelect");
  if (audioPathSelect) {
    const shellNative = typeof window.SonaFlowPlayer !== "undefined";
    const dspValue = shellNative ? "native" : "wasm";
    const dspOption = audioPathSelect.querySelector('option[value="native"]');
    if (dspOption) dspOption.value = dspValue;
    const carOption = audioPathSelect.querySelector('option[value="native-car"]');
    if (carOption) carOption.value = `${dspValue}-car`;
    if (!shellNative) audioPathSelect.querySelector('option[value="native-dry"]')?.remove();
    if (shellNative) audioPathSelect.querySelector('option[value="direct"]')?.remove();
    const ios = isIosAudioPlatform();
    const direct = !shellNative && (Settings.get("sf_direct_audio", false) === true ||
      (ios && Settings.get("sf_ios_audio_engine", false) !== true));

    const allowed = [...audioPathSelect.options].map((o) => o.value);
    // Set here rather than through the UI map: this setting holds an engine name,
    // not a boolean, and the map only understands booleans, selects and inputs.
    // "DSP-car" is the same engine with the voicing from before 0.4.220; the
    // voicing switches live, only a change of engine needs the reload.
    // The engine that actually runs, not the one stored: nothing chosen means DSP
    // where the browser can host it, and a fallback must not keep claiming DSP.
    const stored = Settings.get("sf_dsp_engine", null);
    const active = selectedEngine();
    const activeValue = stored === ENGINE_NATIVE_DRY && shellNative ? ENGINE_NATIVE_DRY
      : active === ENGINE_NATIVE ? "native"
      : active === ENGINE_WASM ? dspValue
      : "webaudio";
    const storedVoicing = Settings.get("sf_dsp_voicing") === "car" ? "car" : "new";
    const current = direct ? "direct"
      : activeValue === dspValue && storedVoicing === "car" ? `${dspValue}-car` : activeValue;
    audioPathSelect.value = allowed.includes(current) ? current : dspValue;
    // A chain that fell back mid-playback changes what is actually running; the
    // menu must not keep claiming DSP until the next reload.
    window.addEventListener("sf:dsp_wasm_failed_change", (e) => {
      if (e.detail !== true || shellNative || direct) return;
      audioPathSelect.value = "webaudio";
      syncCustomSelectButton(audioPathSelect);
    });
    audioPathSelect.addEventListener("change", () => {
      if (audioPathSelect.value === "direct") {
        if (direct) return;
        if (ios) Settings.set("sf_ios_audio_engine", false);
        else Settings.set("sf_direct_audio", true);
        showToast(L('admin.direct_audio_reload'));
        setTimeout(() => window.location.reload(), 900);
        return;
      }
      const car = audioPathSelect.value.endsWith("-car");
      let engine = car ? audioPathSelect.value.slice(0, -4) : audioPathSelect.value;
      Settings.set("sf_dsp_voicing", car ? "car" : "new");
      // Plain http can never load the worklet, so say why instead of reloading
      // into the same WebView the page is already using.
      if (engine !== "webaudio" && !shellNative && !secureContextOk()) {
        showToast(L('admin.audio_path_insecure'), "warning", 6000);
        audioPathSelect.value = "webaudio";
        syncCustomSelectButton(audioPathSelect);
        if (!direct) return;
        engine = "webaudio";
      }
      // Asking for DSP by hand re-arms the attempt a previous failure disabled.
      if (engine !== "webaudio") Settings.set(WASM_FAILED_KEY, false);
      if (engine === activeValue && !direct) return;
      if (direct) {
        Settings.set("sf_direct_audio", false);
        if (ios) Settings.set("sf_ios_audio_engine", true);
      }
      Settings.set("sf_dsp_engine", engine);
      showToast(L('admin.direct_audio_reload'));
      setTimeout(() => window.location.reload(), 900);
    });
  }

  // Audio buffer: the AudioContext latency, fixed when the context is created
  const audioBufferInput = document.getElementById("audioBufferInput");
  if (audioBufferInput && (shellNativePlayer() || usesNativeAudioOutput())) {
    audioBufferInput.closest(".drawer-menu-item")?.remove();
  } else if (audioBufferInput) {
    const storedSec = parseFloat(Settings.get("sf_exp_latency", ""));
    audioBufferInput.value = Number.isFinite(storedSec) ? String(Math.round(storedSec * 1000)) : "";
    audioBufferInput.addEventListener("change", () => {
      const ms = parseFloat(audioBufferInput.value);
      const next = Number.isFinite(ms) ? String(Math.max(10, Math.min(1000, Math.round(ms))) / 1000) : "";
      audioBufferInput.value = next ? String(Math.round(next * 1000)) : "";
      if (next === String(Settings.get("sf_exp_latency", ""))) return;
      Settings.set("sf_exp_latency", next);
      showToast(L('admin.audio_buffer_reload'));
      // pagehide/beforeunload persist position and queue on the way out
      setTimeout(() => window.location.reload(), 900);
    });
  }

  // Refresh Rate
  const refreshRateInput = document.getElementById("refreshRateInput");
  if (refreshRateInput) {
    refreshRateInput.value = Settings.get("sf_player_refresh_rate", "60");
    refreshRateInput.addEventListener("change", () => {
      let val = parseFloat(refreshRateInput.value) || 60;
      val = Math.max(0.1, Math.min(240, val));
      Settings.set("sf_player_refresh_rate", String(val));
    });
  }

  // Toggles
  const setupToggle = (id, key, toastPrefix = null) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.addEventListener("click", () => {
      const next = !el.classList.contains("on");
      el.classList.toggle("on", next);
      Settings.set(key, next);
      if (toastPrefix) showToast(`${toastPrefix}: ${next ? 'ON' : 'OFF'}`);
    });
  };

  const disableToggle = (id, reasonKey) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.classList.remove("on");
    el.removeAttribute("id"); // storage-sync finds toggles by id and would switch it on again
    el.setAttribute("aria-disabled", "true");
    el.dataset.i18nTitle = reasonKey;
    el.title = L(reasonKey);
    const row = el.closest(".drawer-menu-item");
    row?.classList.add("drawer-menu-item--disabled");
    if (row) { row.dataset.i18nTitle = reasonKey; row.title = L(reasonKey); }
  };

  setupToggle("powerSaveToggle", "sf_power_save", L('admin.power_save'));
  // Waves are read by the server, which the browser player and the demo do not have.
  if (window.SF_EDITION?.play || window.SF_EDITION?.demo) {
    for (const id of ["waveformToggle", "waveformSyncToggle"]) disableToggle(id, "admin.waveform_needs_server");
  } else {
    setupToggle("waveformToggle", "sf_waveform", L('admin.waveform'));
    setupToggle("waveformSyncToggle", "sf_waveform_sync", L('admin.waveform_sync'));
  }
  setupToggle("playerSwipeExpandToggle", "sf_player_swipe_expand");
  setupToggle("titleTapPlaysToggle", "sf_title_tap_plays");

  // iOS-only visualizer toggle (precomputed spectrum for cached tracks)
  const iosVisualizerItem = document.getElementById("iosVisualizerItem");
  if (iosVisualizerItem && usesNativeAudioOutput()) {
    iosVisualizerItem.hidden = false;
    setupToggle("iosVisualizerToggle", "sf_ios_visualizer", L('admin.ios_visualizer'));
  }

  const nativeServerItem = document.getElementById("drawerNativeServer");
  if (nativeServerItem && window.__sfNative) nativeServerItem.hidden = false;

  setupToggle("lockOrientationToggle", "sf_lock_orientation", L('admin.lock_orientation'));
  setupToggle("storageSyncToggle", "sf_storage_mode", L('admin.storage_sync'));
  setupToggle("autoplayToggle", "sf_autoplay", L('admin.autoplay'));
  setupToggle("offlineOnlyToggle", "sf_offline_only", L('admin.offline_only'));
  setupToggle("forceDesktopToggle", "sf_force_desktop", L('admin.force_desktop'));

  initUiScale();
  setupToggle("mobileControlsTopToggle", "sf_mobile_controls_top", L('admin.mobile_controls_top'));
  setupToggle("mobileKeepNavigationToggle", "sf_mobile_keep_navigation", L('admin.mobile_keep_navigation'));
  setupToggle("mobileKeepStatusbarToggle", "sf_mobile_keep_statusbar", L('admin.mobile_keep_statusbar'));

  // Video options mean something only while a plugin's playback strategy says
  // it plays video; the on/off switch for that is the plugin's own drawer toggle.
  const syncVideoGate = () => {
    const opts = document.getElementById("videoOptions");
    if (opts) opts.hidden = !playbackStrategies().some((s) => s.videoEnabled?.() === true);
  };
  syncVideoGate();
  window.addEventListener("sf:playback_strategies_changed", syncVideoGate);
  window.addEventListener("sf:drawer_setting_change", syncVideoGate);

  setupToggle("videoAutoHideToggle", "sf_video_auto_hide");

  const videoAutoHideDelayItem = document.getElementById("videoAutoHideDelayItem");
  const syncVideoAutoHideDelayVisibility = () => {
    if (!videoAutoHideDelayItem) return;
    videoAutoHideDelayItem.hidden = Settings.get("sf_video_auto_hide", true) !== true;
  };

  const videoAutoHideDelayInput = document.getElementById("videoAutoHideDelayInput");
  if (videoAutoHideDelayInput) {
    videoAutoHideDelayInput.value = Settings.get("sf_video_auto_hide_delay", "3");
    videoAutoHideDelayInput.addEventListener("change", () => {
      let val = parseInt(videoAutoHideDelayInput.value) || 3;
      val = Math.max(1, Math.min(60, val));
      Settings.set("sf_video_auto_hide_delay", String(val));
    });
  }

  window.addEventListener("sf:video_auto_hide_change", syncVideoAutoHideDelayVisibility);
  syncVideoAutoHideDelayVisibility();

  Settings.initUI();
  initCustomSelects(drawer);
  syncVisualizerAvailability();
  syncVideoGate();


  const debugLogItem = document.getElementById("drawerDebugLogItem");
  if (debugLogItem) {
    const openLog = async () => {
      try {
        const mod = await import("./modules/debug-console.js");
        mod.openDebugConsole();
        window.closeSettingsDrawer?.();
      } catch (err) {
        console.warn("[debug-console] failed to open:", err);
      }
    };
    debugLogItem.addEventListener("click", openLog);
    debugLogItem.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        openLog();
      }
    });
  }

  _panelInitialized = true;
}

