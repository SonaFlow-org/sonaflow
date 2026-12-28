// Seeded randomness for cover art: the album key hashes to a 64-bit seed (FNV-1a,
// as app/covers/seed.py), and a small PRNG offers the numpy calls the server uses.
// The archetype comes straight from the seed, so it matches the server; the rest
// draws from this generator and is "the same kind of picture", not the same pixels.

const FNV64_OFFSET = 0xcbf29ce484222325n;
const FNV64_PRIME = 0x100000001b3n;
const MASK64 = 0xffffffffffffffffn;

export function fnv1a64(text) {
  let h = FNV64_OFFSET;
  for (const byte of new TextEncoder().encode(text)) {
    h = ((h ^ BigInt(byte)) * FNV64_PRIME) & MASK64;
  }
  return h;
}

export function seedOf(key, salt = "") {
  return salt ? fnv1a64(`${key}\x1e${salt}`) : fnv1a64(key);
}

function splitmix32(state) {
  let s = state >>> 0;
  return () => {
    s = (s + 0x9e3779b9) >>> 0;
    let z = s;
    z = Math.imul(z ^ (z >>> 16), 0x85ebca6b);
    z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35);
    return (z ^ (z >>> 16)) >>> 0;
  };
}

// xoshiro128**: fast, good enough statistically for artwork.
export function makeRng(seed) {
  const big = BigInt.asUintN(64, BigInt(seed));
  const sm = splitmix32(Number(big & 0xffffffffn) ^ Number(big >> 32n));
  let a = sm(), b = sm(), c = sm(), d = sm();
  const next = () => {
    const result = Math.imul(((Math.imul(b, 5) << 7) | (Math.imul(b, 5) >>> 25)), 9) >>> 0;
    const t = b << 9;
    c ^= a; d ^= b; b ^= c; a ^= d; c ^= t;
    d = (d << 11) | (d >>> 21);
    return result;
  };
  const random = () => next() / 4294967296;
  return {
    random,
    uniform: (lo, hi) => lo + random() * (hi - lo),
    // [lo, hi), like numpy's integers()
    integers: (lo, hi) => lo + Math.floor(random() * Math.max(0, hi - lo)),
    weighted(weights) {
      const total = weights.reduce((s, w) => s + w, 0);
      let pick = random() * total;
      for (let i = 0; i < weights.length; i += 1) {
        pick -= weights[i];
        if (pick < 0) return i;
      }
      return weights.length - 1;
    },
  };
}
