// Type: tag cleaning and text drawing, after app/covers/typography.py and fonts.py.
// The faces are the server's own (static/fonts/covers), loaded on first use; if
// one fails to load the browser's sans-serif stands in rather than no cover at all.

const ROLES = {
  sans: ["SF Cover Sans", "PT_Sans-Web-Regular.ttf"],
  sans_bold: ["SF Cover Sans Bold", "PT_Sans-Web-Bold.ttf"],
  display: ["SF Cover Display", "Oswald-Bold.ttf"],
  display_alt: ["SF Cover Narrow", "PT_Sans-Narrow-Web-Bold.ttf"],
  mono: ["SF Cover Mono", "IBMPlexMono-Regular.ttf"],
};
const FONT_URL = "/static/fonts/covers/";
const _loading = new Map();

function fontSet() {
  return typeof document !== "undefined" ? document.fonts : self.fonts;
}

export function loadRoles(roles) {
  return Promise.all(roles.map((role) => {
    const [family, file] = ROLES[role] || ROLES.sans;
    if (!_loading.has(family)) {
      const face = new FontFace(family, "url(" + FONT_URL + file + ")");
      _loading.set(family, face.load().then((loaded) => { fontSet()?.add(loaded); return true; }).catch(() => false));
    }
    return _loading.get(family);
  }));
}

export function font(role, size) {
  const [family] = ROLES[role] || ROLES.sans;
  const px = Math.max(6, Math.round(size));
  return { css: px + 'px "' + family + '", sans-serif', size: px };
}

const URL_RE = /(https?:\/\/|www\.|\b[\w-]+\.(ru|com|net|org|tk|me|ua)\b)\S*/giu;
const JUNK_RUN = /[^\p{L}\p{N}_\s'&!?().,\-–—+]{2,}/gu;
const EDGES = /^[\s\-_.,;:!?#*/\\|~^\x60'"]+|[\s\-_.,;:#*/\\|~^\x60'"]+$/gu;
const SPACES = /\s+/gu;
const LEADING_INDEX = /^\d{1,3}[\s.\-_]+(?=\D)/u;
const RIP_BRACKET = /[[(][^\])]*(?:\b(?:19|20)\d{2}\b|flac|mp3|ape|wav|web|vinyl|lossless|kbps|bitrate|remaster|reissue|records|rec\.|label|scans|cd\d?\b|vbr|cbr)[^\])]*[\])]?/giu;
const DANGLING = /[[(][^\])]*$/u;
const FRAGMENT_SPLIT = /[^\p{L}\p{N}_\s&'!()., \-–—+]+/u;
const REPLACEMENT = /\u{FFFD}/gu;
const isAlnum = (c) => /[\p{L}\p{N}]/u.test(c);
const isAlpha = (c) => /\p{L}/u.test(c);

function printable(text) {
  if (!text) return false;
  const chars = [...text];
  if (chars.filter((c) => c === "?").length > chars.length * 0.3) return false;
  const alnum = chars.filter(isAlnum).length;
  return alnum >= 3 && alnum >= chars.length * 0.35;
}

function shorten(text, maxLen) {
  const chars = [...text];
  if (chars.length <= maxLen) return text;
  const head = chars.slice(0, maxLen).join("");
  const sp = head.lastIndexOf(" ");
  const cut = sp > 0 ? head.slice(0, sp) : head;
  const pick = [...cut].length > maxLen * 0.6 ? cut : head;
  return pick.replace(DANGLING, "").replace(/[ ,.\-([]+$/u, "") + "…";
}

function bestFragment(text) {
  const chars = [...text];
  const suspicious = chars.filter((c) => c === "?").length >= 2
    || chars.filter((c) => !isAlnum(c) && !/\s/u.test(c)).length > chars.length * 0.35;
  if (!suspicious) return text;
  const parts = text.split(FRAGMENT_SPLIT).map((p) => p.replace(/^[ .,\-_]+|[ .,\-_]+$/gu, ""));
  const letters = (s) => [...s].filter(isAlpha).length;
  let best = parts.reduce((a, b) => (letters(b) > letters(a) ? b : a), "");
  const trimmed = best.replace(/^(?:[\p{L}\p{N}_]{1,2}\.\s*)+/u, "");
  if (letters(trimmed) >= 4) best = trimmed;
  return letters(best) >= 3 && best.length < text.length * 0.85 ? best : text;
}

export function cleanText(raw, maxLen = 46) {
  if (!raw) return "";
  const plain = String(raw).normalize("NFKC").replace(REPLACEMENT, "").replace(SPACES, " ").trim();
  let text = plain.replace(URL_RE, " ").replace(RIP_BRACKET, " ").replace(JUNK_RUN, " ").replace(LEADING_INDEX, "");
  text = text.replace(SPACES, " ").trim().replace(DANGLING, "").replace(EDGES, "").trim();
  if (printable(text)) return shorten(bestFragment(text), maxLen);
  const soft = plain.replace(JUNK_RUN, " ").replace(SPACES, " ").replace(EDGES, "").trim();
  return printable(soft) ? shorten(soft, maxLen) : "";
}

export function textWidth(ctx, text, f, tracking = 0) {
  if (!text) return 0;
  ctx.font = f.css;
  return ctx.measureText(text).width + tracking * Math.max(0, [...text].length - 1);
}

export function fitFont(ctx, text, role, maxWidth, start, minimum, tracking = 0) {
  let size = Math.floor(start);
  while (size > minimum) {
    const f = font(role, size);
    if (textWidth(ctx, text, f, tracking * size) <= maxWidth) return f;
    size = Math.floor(size * 0.94) - 1;
  }
  return font(role, Math.max(minimum, 8));
}

function setAnchor(ctx, anchor) {
  ctx.textAlign = anchor[0] === "m" ? "center" : anchor[0] === "r" ? "right" : "left";
  const v = anchor[1] || "s";
  ctx.textBaseline = v === "m" ? "middle" : v === "t" ? "top" : "alphabetic";
}

export function drawText(ctx, x, y, text, f, fill, anchor = "ls", stroke = null) {
  if (!text) return;
  ctx.font = f.css;
  setAnchor(ctx, anchor);
  if (stroke) {
    ctx.lineJoin = "round";
    ctx.lineWidth = stroke.width * 2;
    ctx.strokeStyle = stroke.color;
    ctx.strokeText(text, x, y);
  }
  ctx.fillStyle = fill;
  ctx.fillText(text, x, y);
}

// Canvas letter-spacing is not everywhere yet: wide labels go glyph by glyph.
export function trackedText(ctx, x, y, text, f, fill, tracking = 0, anchor = "ls") {
  if (!text) return;
  if (tracking <= 0.01) {
    drawText(ctx, x, y, text, f, fill, anchor);
    return;
  }
  const total = textWidth(ctx, text, f, tracking);
  let cx = x;
  if (anchor[0] === "m") cx -= total / 2;
  else if (anchor[0] === "r") cx -= total;
  ctx.font = f.css;
  setAnchor(ctx, "l" + (anchor[1] || "s"));
  ctx.fillStyle = fill;
  for (const ch of text) {
    ctx.fillText(ch, cx, y);
    cx += ctx.measureText(ch).width + tracking;
  }
}

// Text bent around a circle, spaced by the real glyph widths.
export function arcText(ctx, text, cx, cy, radius, f, fill, { bottom = false, tracking = 0 } = {}) {
  if (!text || radius <= 1) return;
  ctx.font = f.css;
  const glyphs = [...text];
  const widths = glyphs.map((c) => ctx.measureText(c).width + tracking);
  const span = widths.reduce((s, w) => s + w, 0) / radius;
  if (span > Math.PI * 1.7) return;
  const dir = bottom ? -1 : 1;
  let angle = (bottom ? Math.PI : 0) - dir * span / 2;
  ctx.fillStyle = fill;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  glyphs.forEach((ch, i) => {
    const step = widths[i] / radius;
    const mid = angle + dir * step / 2;
    ctx.save();
    ctx.translate(cx + Math.sin(mid) * radius, cy - Math.cos(mid) * radius);
    ctx.rotate(mid + (bottom ? Math.PI : 0));
    ctx.fillText(ch, 0, 0);
    ctx.restore();
    angle += dir * step;
  });
}

export function regionLuma(ctx, size, [left, top, right, bottom]) {
  const l = Math.max(0, Math.floor(left));
  const t = Math.max(0, Math.floor(top));
  const r = Math.min(size, Math.floor(right));
  const b = Math.min(size, Math.floor(bottom));
  if (r <= l || b <= t) return 0.5;
  const data = ctx.getImageData(l, t, r - l, b - t).data;
  let total = 0;
  let count = 0;
  const stride = 4 * Math.max(1, Math.floor((data.length / 4) / 4096));
  for (let i = 0; i < data.length; i += stride) {
    total += 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
    count += 1;
  }
  return total / (count * 255);
}

export function wrapToLines(ctx, text, role, size, maxWidth, maxLines = 2) {
  const f = font(role, size);
  if (textWidth(ctx, text, f) <= maxWidth || maxLines <= 1) return [text];
  const words = text.split(" ");
  const lines = [];
  let current = "";
  for (const word of words) {
    const candidate = (current + " " + word).trim();
    if (textWidth(ctx, candidate, f) <= maxWidth || !current) {
      current = candidate;
    } else {
      lines.push(current);
      current = word;
      if (lines.length === maxLines - 1) break;
    }
  }
  const used = lines.reduce((s, l) => s + l.split(" ").length, 0);
  const tail = words.slice(used).join(" ").trim();
  lines.push(tail || current);
  return lines.slice(0, maxLines);
}
