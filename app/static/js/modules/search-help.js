/** The "?" in the search fields: what can be typed there, each line can be tried. */
import { toggleDropdown, removeCustomDropdown } from "./ui-utils.js";
import { L } from "./i18n.js";

// The language itself is track-query.js.
const EXAMPLES = [
  ["love night", "search.help_words"],
  ['"love you"', "search.help_phrase"],
  ["lov* n?ght", "search.help_wildcards"],
  ["love -remix", "search.help_minus"],
  ["artist:abba", "search.help_artist"],
  ["title:love", "search.help_title"],
  ["album:gold", "search.help_album"],
  ["folder:rock", "search.help_folder"],
  ["year:2020-2024", "search.help_year"],
  ["10-15", "search.help_places"],
  ["1-5, 8, 20-30", "search.help_places_many"],
  ["love #1-20", "search.help_places_words"],
  ["3:45", "search.help_length"],
  [".flac", "search.help_format"],
];

function row(input, [query, key]) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "search-help-row";
  const code = document.createElement("code");
  code.textContent = query;
  const text = document.createElement("span");
  text.textContent = L(key);
  btn.append(code, text);
  btn.addEventListener("click", () => {
    removeCustomDropdown();
    input.value = query;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.focus();
  });
  return btn;
}

export function attachSearchHelp(button, input) {
  if (!button || !input) return;
  button.addEventListener("click", (e) => {
    e.stopPropagation();
    toggleDropdown(button, () => {
      const box = document.createElement("div");
      box.className = "lib-ctx-menu search-help";
      box.dataset.align = "end";
      const head = document.createElement("div");
      head.className = "lib-ctx-menu-heading";
      head.textContent = L("search.help_heading");
      const note = document.createElement("p");
      note.className = "search-help-note";
      note.textContent = L("search.help_layout");
      box.append(head, ...EXAMPLES.map((ex) => row(input, ex)), note);
      return box;
    });
  });
}
