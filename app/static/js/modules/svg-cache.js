// Parses each SVG markup once; callers get a fresh clone instead of re-parsing per row.
const _parsed = new Map();

export function svgNode(markup) {
  let tpl = _parsed.get(markup);
  if (!tpl) {
    tpl = document.createElement("template");
    tpl.innerHTML = markup.trim();
    _parsed.set(markup, tpl);
  }
  return tpl.content.firstElementChild.cloneNode(true);
}
