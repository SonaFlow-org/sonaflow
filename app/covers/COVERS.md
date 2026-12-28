# covers/ — procedural cover art

Draws artwork for albums that have none. Pure Python: `numpy` + `Pillow`, no
models, no downloads. One cover per **album**, not per track.

## Module map

| module | role | imports |
|---|---|---|
| `seed.py` | identity: `album_key`, hash → PRNG, `Traits`, `split_filename` | numpy (lazy — the listing imports this module) |
| `palettes.py` | 21 curated palettes, pick by traits, inherit from an image | colorsys, numpy |
| `noise.py` | scalar fields: fbm, domain warping, reaction-diffusion, flow field | numpy, PIL |
| `fonts.py` | packaged faces (all carry Cyrillic), no system fallback | PIL |
| `typography.py` | tag cleaning, tracking, arc text, contrast | PIL, `text_utils` |
| `archetypes.py` | the 11 pictures | `noise`, `palettes`, `typography` |
| `styles.py` | three label presets: modern / jazz / riso | — |
| `render.py` | composition, WebP encode — **the public entry point** | all of the above |
| `meta.py` | library row → printable `CoverMeta` (file-name fallbacks) | `render`, `seed`, `typography` |
| `worker.py` | what runs inside a render process | `render`, `seed` |

`__init__.py` deliberately imports nothing heavy: `covers_store` and the library
listing only need `covers.seed`, and pulling the renderer in through the package
would tax every request that merely resolves an album key.

## Layer order (render.py)

```
5. typography      artist / title / catalogue number
4. vignette        holds the square together at thumbnail size
3. grain           the difference between "printed" and "rendered"
2. archetype       the picture itself
1. background      mesh gradient (skipped when the archetype is opaque)
```

## Identity rules (seed.py)

```
artist + album            → one cover for the release
artist + folder           → untagged album: the folder is the release
neither artist nor album  → one cover per track
```

The artist falls back to the file name (`03. Artist - Title.mp3`) before the
folder rule applies. Without that, a folder of unrelated singles gets a
single picture for fifty tracks.

## Traits

`mood` and `energy` come from the CLAP projection already stored per track
(`track_embeddings.x/y`), scaled against the library's 3rd/97th percentiles.
`density` and `warmth` come from the hash — projecting a normalised 512-d vector
onto an arbitrary axis barely moves off 0.5, so deriving them "from the sound"
produced a constant and made every warm palette unreachable.

No embedding → everything from the hash. Generation never depends on the model
being installed.

## Outside this package

- `covers_store.py` — files + `generated_covers` table (one row per album)
- `covers_job.py` — batch runs in a process pool, single renders in a thread
- `routes/covers.py` — stats / generate / status / stop / preview

## Costs

512 px ≈ 0.2 s, 1024 px ≈ 0.3 s, ~50 KB WebP. Fields (`culture`, `silk`,
`marble`) run at reduced resolution and are upscaled — reaction-diffusion at full
size would cost twenty seconds instead of two.
