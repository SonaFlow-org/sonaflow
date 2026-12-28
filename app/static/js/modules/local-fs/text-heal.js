// Port of app/text_utils.py heal_text / usable_tag: tags written in CP1251 (or
// UTF-8) and read as Latin-1 come out as mojibake; the server repairs them on
// scan, device folders repair them here. Works in the page and in the worker.

const CYRILLIC = /\p{Script=Cyrillic}/u;
const _decoders = [new TextDecoder("windows-1251"), new TextDecoder("utf-8", { fatal: true })];

// Letters CP1251 text turns into when read as Latin-1.
const HIGH = "\\xa8\\xaa\\xaf\\xb2-\\xb4\\xb8\\xba\\xbf\\xc0-\\xff";
const HIGH_WORD = new RegExp(`(?<![A-Za-z${HIGH}])[${HIGH}]{2,}(?![A-Za-z${HIGH}])|[${HIGH}]{3}`);

// A broken Cyrillic word is accented letters in a row; "Beyoncé" has a few among plain ones.
function looksGarbled(run) {
  return HIGH_WORD.test(run) || !/[A-Za-z]/.test(run);
}

// One maximal run of Latin-1 characters, re-read as CP1251 or UTF-8.
function healRun(run) {
  if (!run || !looksGarbled(run)) return run;
  const bytes = new Uint8Array(run.length);
  for (let i = 0; i < run.length; i++) bytes[i] = run.charCodeAt(i);
  for (const decoder of _decoders) {
    let healed;
    try {
      healed = decoder.decode(bytes);
    } catch {
      continue;
    }
    if (CYRILLIC.test(healed)) return healed;
  }
  return run;
}

export function healText(text) {
  if (!text || typeof text !== "string" || CYRILLIC.test(text)) return text;
  let out = "";
  let run = "";
  for (const ch of text) {
    if (ch.codePointAt(0) <= 255) {
      run += ch;
    } else {
      out += healRun(run) + ch;
      run = "";
    }
  }
  return out + healRun(run);
}

// False for tags destroyed on write ("???????"): the file name reads better.
export function printableTag(text) {
  if (!text) return false;
  const s = String(text);
  if ((s.match(/\?/g) || []).length > s.length * 0.3) return false;
  const alnum = [...s].filter((c) => /[\p{L}\p{N}]/u.test(c)).length;
  return alnum >= 2 && alnum >= s.length * 0.35;
}

export function usableTag(raw) {
  if (!raw) return "";
  const healed = String(healText(String(raw))).trim();
  return printableTag(healed) ? healed : "";
}
