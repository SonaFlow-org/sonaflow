/**
 * Search Query Normalizer Module
 * Handles keyboard layout swapping (e.g. QWERTY <-> JCUKEN RU/UK) and transliteration (e.g. Lat <-> Cyr).
 * Extensible for adding support for additional languages and layouts.
 */

// Registered layout mappings (key = layoutPair, value = { map, inverse })
const layoutMaps = new Map();

// Registered transliteration rules (key = langPair, value = { toTarget, toSource })
const translitMaps = new Map();

// Default RU-EN Keyboard Layout (QWERTY <-> RU JCUKEN)
const QWERTY_RU_EN = {
  "q": "й", "w": "ц", "e": "у", "r": "к", "t": "е", "y": "н", "u": "г", "i": "ш", "o": "щ", "p": "з",
  "[": "х", "]": "ъ", "a": "ф", "s": "ы", "d": "в", "f": "а", "g": "п", "h": "р", "j": "о", "k": "л",
  "l": "д", ";": "ж", "'": "э", "z": "я", "x": "ч", "c": "с", "v": "м", "b": "и", "n": "т", "m": "ь",
  ",": "б", ".": "ю", "`": "ё", "~": "Ё", "@": '"', "#": "№", "$": ";", "^": ":", "&": "?",
  "Q": "Й", "W": "Ц", "E": "У", "R": "К", "T": "Е", "Y": "Н", "U": "Г", "I": "Ш", "O": "Щ", "P": "З",
  "{": "Х", "}": "Ъ", "A": "Ф", "S": "Ы", "D": "В", "F": "А", "G": "П", "H": "Р", "J": "О", "K": "Л",
  "L": "Д", ":": "Ж", '"': "Э", "Z": "Я", "X": "Ч", "C": "С", "V": "М", "B": "И", "N": "Т", "M": "Ь",
  "<": "Б", ">": "Ю", "?": ","
};

// Default UK-EN Keyboard Layout (QWERTY <-> Ukrainian JCUKEN)
const QWERTY_UK_EN = {
  "q": "й", "w": "ц", "e": "у", "r": "к", "t": "е", "y": "н", "u": "г", "i": "ш", "o": "щ", "p": "з",
  "[": "х", "]": "ї", "a": "ф", "s": "і", "d": "в", "f": "а", "g": "п", "h": "р", "j": "о", "k": "л",
  "l": "д", ";": "ж", "'": "є", "z": "я", "x": "ч", "c": "с", "v": "м", "b": "и", "n": "т", "m": "ь",
  ",": "б", ".": "ю", "\\": "ґ", "`": "'",
  "Q": "Й", "W": "Ц", "E": "У", "R": "К", "T": "Е", "Y": "Н", "U": "Г", "I": "Ш", "O": "Щ", "P": "З",
  "{": "Х", "}": "Ї", "A": "Ф", "S": "І", "D": "В", "F": "А", "G": "П", "H": "Р", "J": "О", "K": "Л",
  "L": "Д", ":": "Ж", '"': "Є", "Z": "Я", "X": "Ч", "C": "С", "V": "М", "B": "И", "N": "Т", "M": "Ь",
  "<": "Б", ">": "Ю", "|": "Ґ"
};

// Default FR-EN Keyboard Layout (QWERTY <-> AZERTY FR)
const AZERTY_FR_EN = {
  "a": "q", "z": "w", "q": "a", "w": "z", "m": ";", ";": "m",
  "A": "Q", "Z": "W", "Q": "A", "W": "Z", "M": ":", ":": "M"
};

// Letters that a German, Spanish or Portuguese layout has where QWERTY has others
const QWERTZ_DE_EN = {
  "y": "z", "z": "y", ";": "ö", "'": "ä", "[": "ü", "-": "ß",
  "Y": "Z", "Z": "Y", ":": "Ö", '"': "Ä", "{": "Ü",
};
const QWERTY_ES_EN = { ";": "ñ", ":": "Ñ" };
const QWERTY_PT_EN = { ";": "ç", ":": "Ç" };
const LATIN_LAYOUTS = ["en-fr", "en-de", "en-es", "en-pt"];

// Default RU Transliteration rules (Latin -> Cyrillic multi-char mapping and single char)
const TRANSLIT_RU_LAT = [
  // Multi-character combinations first
  ["shch", "щ"], ["sch", "щ"], ["yo", "ё"], ["zh", "ж"], ["cz", "ц"], ["ts", "ц"],
  ["ch", "ч"], ["sh", "ш"], ["yu", "ю"], ["ya", "я"], ["ja", "я"],
  ["ju", "ю"], ["jo", "ё"], ["ye", "е"], ["kh", "х"], ["ph", "ф"], ["th", "т"],
  ["ee", "и"], ["oo", "у"],
  // Single characters
  ["a", "а"], ["b", "б"], ["v", "в"], ["w", "в"], ["g", "г"], ["d", "д"],
  ["e", "е"], ["z", "з"], ["i", "и"], ["j", "й"], ["k", "к"], ["l", "л"],
  ["m", "м"], ["n", "н"], ["o", "о"], ["p", "п"], ["r", "р"], ["s", "с"],
  ["t", "т"], ["u", "у"], ["f", "ф"], ["h", "х"], ["y", "ы"], ["x", "кс"]
];

// Default UK Transliteration rules (Latin -> Ukrainian Cyrillic)
const TRANSLIT_UK_LAT = [
  // Multi-character combinations first
  ["shch", "щ"], ["sch", "щ"], ["zh", "ж"], ["cz", "ц"], ["ts", "ц"],
  ["ch", "ч"], ["sh", "ш"], ["kh", "х"], ["ph", "ф"], ["th", "т"],
  ["yi", "ї"], ["yia", "я"], ["yie", "є"], ["yiu", "ю"],
  ["ia", "я"], ["ie", "є"], ["iu", "ю"], ["ye", "є"],
  ["yu", "ю"], ["ya", "я"], ["ja", "я"], ["ju", "ю"], ["jo", "йо"],
  ["gh", "ґ"], ["g'", "ґ"],
  // Single characters
  ["a", "а"], ["b", "б"], ["v", "в"], ["w", "в"], ["g", "г"], ["h", "г"], ["d", "д"],
  ["e", "е"], ["z", "з"], ["i", "і"], ["j", "й"], ["k", "к"], ["l", "л"],
  ["m", "м"], ["n", "н"], ["o", "о"], ["p", "п"], ["r", "р"], ["s", "с"],
  ["t", "т"], ["u", "у"], ["f", "ф"], ["y", "и"], ["x", "кс"]
];

/**
 * Register a layout mapping between two languages.
 * @param {string} id Unique identifier for layout pair (e.g. "en-ru")
 * @param {Object} map Char-to-char mapping from source to target layout
 */
export function registerLayout(id, map) {
  const inverse = {};
  for (const [k, v] of Object.entries(map)) {
    inverse[v] = k;
  }
  layoutMaps.set(id, { map, inverse });
}

/**
 * Register transliteration rules for a language.
 * @param {string} id Unique identifier for translit pair (e.g. "ru-lat")
 * @param {Array<[string, string]>} rules Array of [latinPattern, cyrillicRepl]
 */
export function registerTranslit(id, rules) {
  translitMaps.set(id, rules);
}

registerLayout("en-ru", QWERTY_RU_EN);
registerLayout("en-uk", QWERTY_UK_EN);
registerLayout("en-ua", QWERTY_UK_EN);
registerLayout("en-fr", AZERTY_FR_EN);
registerLayout("en-de", QWERTZ_DE_EN);
registerLayout("en-es", QWERTY_ES_EN);
registerLayout("en-pt", QWERTY_PT_EN);
registerTranslit("ru-lat", TRANSLIT_RU_LAT);
registerTranslit("uk-lat", TRANSLIT_UK_LAT);
registerTranslit("ua-lat", TRANSLIT_UK_LAT);

/**
 * Swap layout characters of a string using a specific registered layout map.
 * @param {string} text 
 * @param {string} layoutId Registered layout pair ID (e.g. "en-ru", "en-uk")
 * @returns {string} Converted string
 */
export function fixLayout(text, layoutId = "en-ru") {
  if (!text) return text;
  const layout = layoutMaps.get(layoutId);
  if (!layout) return text;
  const { map, inverse } = layout;
  let converted = "";
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (map[char]) converted += map[char];
    else if (inverse[char]) converted += inverse[char];
    else converted += char;
  }
  return converted;
}

/**
 * Returns all possible layout conversion variations for all registered layout maps.
 * @param {string} text 
 * @returns {Array<string>} List of layout converted variations
 */
export function fixLayoutAll(text) {
  if (!text) return [];
  const results = new Set();
  for (const [id] of layoutMaps) {
    const converted = fixLayout(text, id);
    if (converted && converted !== text) {
      results.add(converted);
    }
  }
  return Array.from(results);
}

/**
 * Transliterate Latin text to Cyrillic using a specific registered translit rule set.
 * @param {string} text 
 * @param {string} translitId Registered translit ID (e.g. "ru-lat", "uk-lat")
 * @returns {string} Transliterated text
 */
export function transliterate(text, translitId = "ru-lat") {
  if (!text) return text;
  const rules = translitMaps.get(translitId);
  if (!rules) return text;
  let replaced = text.toLowerCase();
  for (const [from, to] of rules) {
    if (replaced.includes(from)) {
      replaced = replaced.replaceAll(from, to);
    }
  }
  return replaced;
}

/**
 * Returns all possible transliteration variations for all registered translit rules.
 * @param {string} text 
 * @returns {Array<string>} List of transliterated variations
 */
export function transliterateAll(text) {
  if (!text) return [];
  const results = new Set();
  for (const [id] of translitMaps) {
    const converted = transliterate(text, id);
    if (converted && converted !== text.toLowerCase()) {
      results.add(converted);
    }
  }
  return Array.from(results);
}

const CYR_TO_LAT = {
  а: "a", б: "b", в: "v", г: "g", ґ: "g", д: "d", е: "e", ё: "e", є: "ie", ж: "zh", з: "z", и: "i", і: "i", ї: "i",
  й: "y", к: "k", л: "l", м: "m", н: "n", о: "o", п: "p", р: "r", с: "s", т: "t", у: "u", ф: "f", х: "h", ц: "ts",
  ч: "ch", ш: "sh", щ: "sch", ъ: "", ы: "y", ь: "", э: "e", ю: "yu", я: "ya",
};

/** Latin spellings of a Cyrillic word: к may stand for c, кс for x. */
export function romanize(text) {
  const lower = String(text || "").toLowerCase();
  if (!/[а-яёіїєґ]/.test(lower)) return [];
  const plain = lower.replace(/[а-яёіїєґ]/g, (c) => CYR_TO_LAT[c] ?? c);
  return [...new Set([plain, plain.replaceAll("k", "c"), plain.replaceAll("ks", "x")])];
}

/** Accents do not matter in a search: "beyonce" is "Beyoncé", "елка" is "ёлка". */
export function foldAccents(text) {
  if (!/[^ -~]/.test(text)) return text;
  return text.normalize("NFD").replace(/\p{M}/gu, "").replace(/ß/g, "ss").normalize("NFC");
}

// Titles rendered as "Artist — Album" get pasted straight into the
// search box, so every dash variant has to read as the plain ASCII one.
const DASHES = /[\u2010-\u2015\u2212\u2043\uFE58\uFE63\uFF0D]/g;

/**
 * Folds every unicode dash/hyphen variant to ASCII "-".
 * @param {string} text
 * @returns {string}
 */
export function normalizeDashes(text) {
  return typeof text === "string" ? text.replace(DASHES, "-") : text;
}

/**
 * Normalizes search text and returns a list of unique normalized variants across all registered languages.
 * Includes original query, layout-fixed queries (RU, UK), and transliterated queries.
 * @param {string} query 
 * @returns {Array<string>} List of unique search terms (lowercase trimmed)
 */
export function normalizeSearchQuery(query) {
  if (!query || typeof query !== "string") return [];
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return [];

  const variants = new Set();
  variants.add(trimmed);

  // 1. Layout conversions for all registered layouts (e.g., RU and UK)
  const layoutFixedList = fixLayoutAll(trimmed);
  for (const layoutFixed of layoutFixedList) {
    const lFixedLower = layoutFixed.toLowerCase();
    variants.add(lFixedLower);
    // Typed in Cyrillic for a language whose keys differ from the English ones.
    if (/[а-яёіїєґ]/.test(trimmed) && !/[а-яёіїєґ]/.test(lFixedLower)) {
      for (const id of LATIN_LAYOUTS) variants.add(fixLayout(lFixedLower, id).toLowerCase());
    }
    // Transliteration on layout-fixed queries
    const translitedLayouts = transliterateAll(lFixedLower);
    for (const tl of translitedLayouts) {
      variants.add(tl.toLowerCase());
    }
  }

  for (const latin of romanize(trimmed)) variants.add(latin);

  // 2. Direct transliterations on raw query
  const translitedDirect = transliterateAll(trimmed);
  for (const tl of translitedDirect) {
    variants.add(tl.toLowerCase());
  }

  return Array.from(variants);
}

/**
 * Matches candidate string against normalized query variants.
 * Returns true if target text contains any variant of search query.
 * @param {string} targetText Text to check (e.g., track artist or title)
 * @param {string|Array<string>} query Raw query string or pre-normalized variants array
 * @returns {boolean}
 */
export function matchesQuery(targetText, query) {
  if (!targetText) return false;
  const targetLower = String(targetText).toLowerCase();

  const variants = Array.isArray(query) ? query : normalizeSearchQuery(query);
  if (!variants.length) return true;

  return variants.some((v) => targetLower.includes(v));
}
