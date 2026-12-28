/**
 * i18n Translation Module for SonaFlow
 * Dictionaries: modules/i18n/<code>.js, one per language
 */

import { Settings } from "./storage-sync.js";
import { syncCustomSelectButton } from "./ui-utils.js";
const LANGS = ["en", "ua", "fr", "de", "es", "pt", "ru"];
// Only English (the fallback) and the language in use are fetched; another one
// loads when the user switches to it. Extension strings may arrive first.
const TRANSLATIONS = {};
const _loading = {};
function loadLang(lang) {
    if (!LANGS.includes(lang)) return Promise.resolve(false);
    if (!_loading[lang]) {
        _loading[lang] = import(`./i18n/${lang}.js`).then((m) => {
            TRANSLATIONS[lang] = Object.assign(m.default, TRANSLATIONS[lang] || {});
            return true;
        });
    }
    return _loading[lang];
}

// Browser tags mapped onto the dictionaries we ship. Ukrainian is "uk" in
// BCP 47 and "ua" here, so both spellings have to land on the same dictionary.
const BROWSER_LANGS = { en: "en", uk: "ua", ua: "ua", fr: "fr", de: "de", es: "es", pt: "pt", ru: "ru" };

/// What the browser asks for, or English when it asks for something we do not
/// ship. A stored choice always wins over this.
function detectLang() {
    try {
        const tags = navigator.languages?.length ? navigator.languages : [navigator.language];
        for (const tag of tags) {
            const hit = BROWSER_LANGS[String(tag || "").toLowerCase().split("-")[0]];
            if (hit) return hit;
        }
    } catch {
        /* no navigator (worker, prerender): English is the safe default */
    }
    return "en";
}

let _currentLang = Settings.get("sf_lang") || detectLang();
if (!LANGS.includes(_currentLang)) _currentLang = "en";
// Top-level await: every importer sees both dictionaries ready, as before.
await Promise.all([loadLang("en"), loadLang(_currentLang)]);

/**
 * Get translation for key
 */
export function L(key, params = {}) {
    const lang = TRANSLATIONS[_currentLang] ? _currentLang : "en";
    let text = (TRANSLATIONS[lang] && TRANSLATIONS[lang][key]) || 
               (TRANSLATIONS["en"] && TRANSLATIONS["en"][key]) || 
               key;

    for (const p in params) {
        text = text.replace(`{${p}}`, params[p]);
    }
    return text;
}
window.L = L;

/**
 * Merge extension-provided translations. dicts = { en: {...}, ru: {...} }.
 * Keys should be namespaced (e.g. "ext.myid.label") to avoid clashes.
 */
export function registerI18n(dicts) {
    for (const lang in (dicts || {})) {
        if (!TRANSLATIONS[lang]) TRANSLATIONS[lang] = {};
        Object.assign(TRANSLATIONS[lang], dicts[lang] || {});
    }
}

/**
 * Change current language
 */
export function setLanguage(lang) {
    if (!LANGS.includes(lang)) return Promise.resolve();
    return loadLang(lang).then(() => {
        _currentLang = lang;
        Settings.set("sf_lang", lang);
        translatePage();
        window.dispatchEvent(new CustomEvent("sf:lang_change", { detail: lang }));
    });
}

/**
 * Apply translations to all DOM elements with data-i18n attribute
 */
export function translatePage() {
    document.querySelectorAll("[data-i18n]").forEach(el => {
        const key = el.dataset.i18n;
        const text = L(key);
        if (text === key) return; // no translation for this key — keep existing content/placeholder
        if ((el.tagName === "INPUT" || el.tagName === "TEXTAREA") &&
            (el.type === "text" || el.type === "search" || el.type === "password" || el.tagName === "TEXTAREA")) {
            el.placeholder = text;
        } else {
            el.textContent = text;
        }
    });

    document.querySelectorAll("[data-i18n-placeholder]").forEach(el => {
        const key = el.dataset.i18nPlaceholder;
        const text = L(key);
        if (text === key) return; // no translation — leave the schema-provided default placeholder
        el.placeholder = text;
    });

    document.querySelectorAll("[data-i18n-title]").forEach(el => {
        el.title = L(el.dataset.i18nTitle);
    });

    // Support for custom selects
    document.querySelectorAll(".custom-select-wrapper").forEach(wrapper => {
        const select = wrapper.querySelector("select");
        syncCustomSelectButton(select);
    });

    // The pre-paint guard hid the English defaults until this ran (index.html).
    document.documentElement.lang = { ua: "uk", pt: "pt-BR" }[_currentLang] || _currentLang;
    document.documentElement.removeAttribute("data-i18n-pending");
}

export function getCurrentLang() {
    return _currentLang;
}

// Listen for language changes from sync or other modules
window.addEventListener("sf:lang_change", (e) => {
    const newLang = e.detail;
    if (newLang && newLang !== _currentLang && LANGS.includes(newLang)) {
        loadLang(newLang).then(() => {
            if (_currentLang === newLang) return;
            _currentLang = newLang;
            document.documentElement.lang = newLang;
            translatePage();
        });
    }
});
