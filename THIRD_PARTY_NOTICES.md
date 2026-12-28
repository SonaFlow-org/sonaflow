# Third-party notices

SonaFlow is built on the work of the projects below. Each component keeps its
own license; the texts are available from the linked projects. Thank you to
every maintainer.

## Server (Python)

| Component | License | Project |
|---|---|---|
| FastAPI | MIT | https://github.com/fastapi/fastapi |
| Starlette | BSD-3-Clause | https://github.com/encode/starlette |
| Uvicorn | BSD-3-Clause | https://github.com/encode/uvicorn |
| uvloop | MIT OR Apache-2.0 | https://github.com/MagicStack/uvloop |
| httptools | MIT | https://github.com/MagicStack/httptools |
| websockets | BSD-3-Clause | https://github.com/python-websockets/websockets |
| watchfiles | MIT | https://github.com/samuelcolvin/watchfiles |
| PyYAML | MIT | https://github.com/yaml/pyyaml |
| Pydantic, pydantic-settings | MIT | https://github.com/pydantic/pydantic |
| aiosqlite | MIT | https://github.com/omnilib/aiosqlite |
| httpx | BSD-3-Clause | https://github.com/encode/httpx |
| python-dotenv | BSD-3-Clause | https://github.com/theskumar/python-dotenv |
| python-multipart | Apache-2.0 | https://github.com/Kludex/python-multipart |
| bcrypt | Apache-2.0 | https://github.com/pyca/bcrypt |
| cryptography | Apache-2.0 OR BSD-3-Clause | https://github.com/pyca/cryptography |
| NumPy | BSD-3-Clause (with 0BSD, MIT, Zlib, CC0-1.0 parts) | https://github.com/numpy/numpy |
| Pillow | MIT-CMU | https://github.com/python-pillow/Pillow |
| huggingface_hub | Apache-2.0 | https://github.com/huggingface/huggingface_hub |
| Segno | BSD-3-Clause | https://github.com/heuer/segno |
| SQLite (via the Python standard library) | Public domain | https://sqlite.org |

## Bundled binary (tagtool)

Audio tags are read and written by `tagtool`, a small Rust program in
`app/tagtool-src` built from source during the image build. It is a separate
process, not linked into the application.

| Component | License | Source |
|---|---|---|
| lofty | MIT OR Apache-2.0 | https://github.com/Serial-ATA/lofty-rs |
| serde_json | MIT OR Apache-2.0 | https://github.com/serde-rs/json |
| sha2 (RustCrypto) | MIT OR Apache-2.0 | https://github.com/RustCrypto/hashes |

Optional components installed on demand for AI features (not part of the base
image): PyTorch (BSD-3-Clause), Transformers (Apache-2.0), librosa (ISC),
SoundFile (BSD-3-Clause), ONNX Runtime (MIT), llama-cpp-python (MIT).

## Client (JavaScript, bundled under `app/static/js/vendor` and `app/static/js`)

| Component | License | Project |
|---|---|---|
| hls.js | Apache-2.0 | https://github.com/video-dev/hls.js |
| jsmediatags | BSD-3-Clause | https://github.com/aadsm/jsmediatags |
| lamejs | LGPL-3.0 | https://github.com/zhuker/lamejs |
| js-md5 | MIT | https://github.com/emn178/js-md5 |
| SoundTouchJS | LGPL-2.1-or-later | https://github.com/cutterbl/SoundTouchJS |

The LGPL components are shipped as separate, unmodified files and can be
replaced by the user with their own builds.

## Fonts (`app/covers/fonts`, used for generated cover art)

| Font | License |
|---|---|
| IBM Plex Mono | SIL Open Font License 1.1 |
| Oswald | SIL Open Font License 1.1 |
| PT Sans, PT Sans Narrow | SIL Open Font License 1.1 |

## External programs

| Program | License | Notes |
|---|---|---|
| FFmpeg (ffmpeg, ffprobe) | LGPL-2.1-or-later (LGPL build) / GPL-2.0-or-later (GPL-enabled builds) | Invoked as a separate process, never linked. The Docker image installs the distribution package. Source: https://ffmpeg.org |

## Runtime images (not redistributed)

The Docker image is based on the official `python` image (Python Software
Foundation License) and uses `node` (MIT) only at build time to minify assets. It also installs Debian packages, including ffmpeg (see above), and builds `tagtool` in a Rust build stage; neither Node nor Rust is in the final image.
