<p align="center">
  <img src="app/static/img/brand-disc.webp" alt="SonaFlow" width="96" height="96">
</p>

<h1 align="center">SonaFlow</h1>

<p align="center">
  <b>One container, and the player is already inside.</b><br>
  A self-hosted music server for the collection you already own. Open it in a browser, add it to
  your phone's home screen: there is no separate app to look for.
</p>

<p align="center">
  <a href="https://sonaflow.org">Website</a> ·
  <a href="https://sonaflow.org/help/">Help</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#free-and-pro">Free and Pro</a> ·
  <a href="#contact">Contact</a>
</p>

<p align="center">
  <img alt="License: AGPL-3.0" src="https://img.shields.io/badge/license-AGPL--3.0-blue">
  <img alt="Docker" src="https://img.shields.io/badge/deploy-docker-informational">
  <img alt="PWA" src="https://img.shields.io/badge/client-PWA-success">
  <img alt="No build step" src="https://img.shields.io/badge/frontend-no%20build%20step-lightgrey">
</p>

<p align="center">
  <img src="docs/screenshots/demo.gif" alt="SonaFlow in motion: a track dragged into the queue, the equalizer, the player and the artist globe" width="860">
</p>

SonaFlow indexes your music folders and serves them to a browser that installs as
an app and keeps working offline. The player is built around the sound: live
transcoding of anything ffmpeg reads, seekable while it transcodes, an equalizer
with presets, and audio visualisation.

- **Yours, end to end.** The whole install is one directory on your disk. The
  core makes no outbound requests of its own: no telemetry, no update pings, no
  artwork lookups. It goes online when you ask it to (a profile picture by email,
  a check for newer plugin libraries), and a Pro key, once entered, is confirmed with the
  licence server once a week.
- **Survives a reload and a lost signal.** Queue and position come back after a
  refresh; tracks cached in the browser play with the network unplugged.
- **Covers for albums that have none**, drawn locally from the album itself.

## See it in action

Forty-five seconds, one take: search with masks, turn the results into a playlist, drag
tracks into the queue, shape the sound, then fly through the collection in Lab.

https://github.com/user-attachments/assets/3a176830-6481-4cbe-a4bc-9060a9d81982

## Screenshots

| Library | Player |
|:---:|:---:|
| <img src="docs/screenshots/library.webp" alt="Library with folder tabs" width="420"> | <img src="docs/screenshots/hero-player.webp" alt="The player with a visualizer running" width="420"> |

<p align="center"><b>Parametric equalizer with AutoEQ import, free</b></p>
<p align="center">
  <img src="docs/screenshots/equalizer-parametric.webp" alt="The parametric equalizer with a filter type, frequency, width and gain per band" width="860">
</p>

<p align="center"><b>The play queue</b></p>
<p align="center">
  <img src="docs/screenshots/queue.webp" alt="Play queue" width="860">
</p>

<p align="center"><b>The queue beside the library: drag a track to its place</b></p>
<p align="center">
  <img src="docs/screenshots/library-queue.webp" alt="Library with the queue open beside it, a track being dragged" width="860">
</p>

<p align="center"><b>Lab: your collection as a galaxy of artists</b></p>
<p align="center">
  <img src="docs/screenshots/lab-galaxy.webp" alt="Lab galaxy view" width="860">
</p>

| Lab: Ring | Lab: Globe |
|:---:|:---:|
| <img src="docs/screenshots/lab-ring.webp" alt="Lab ring view" width="420"> | <img src="docs/screenshots/lab-globe.webp" alt="Lab globe view" width="420"> |

<p align="center"><b>Control panel: a household on one server</b></p>
<p align="center">
  <img src="docs/screenshots/admin-users.webp" alt="Accounts in the control panel" width="860">
</p>

<p align="center"><b>On a phone</b></p>
<p align="center">
  <img src="docs/screenshots/phone-library.webp" alt="Library on a phone" width="300">
  &nbsp;&nbsp;
  <img src="docs/screenshots/phone-queue.webp" alt="Queue on a phone" width="300">
</p>

## Features

**Sound**
- 10- or 15-band equalizer with seven presets, a live response curve, balance, mono,
  automatic preamp and a brick-wall limiter.
- Parametric equalizer: up to 16 filters, import and export of AutoEQ and Equalizer APO presets.
- Speed from 0.25x to 3.0x with the pitch preserved, or a tape-style slowed mode.
- Live transcoding through ffmpeg (mp3, flac, opus, aac, m4a, ogg, wav, ape), and
  you can seek inside a transcode that is still running.
- Video files in an album folder (the bonus material that comes with a release)
  are indexed and played as audio.
- Six playback modes, fade on manual switches, sleep timer and start timer with fades.
- Twelve visualizer scenes, from spectrum bars to a grand piano and a campfire, plus the
  waveform of the track in the seek bar.
- Five player layouts: Classic, Studio, Compact, Blocks and Console.

**Library**
- Point it at your folders: incremental rescans, tags and covers read once. Large
  collections keep indexing while you already browse them.
- Virtual folders: group tracks any way you like without moving a file. The music folder
  can stay read-only.
- Filters for tracks with no cover, bad tags, duplicates and recent additions, with bulk
  move, label and delete.
- Upload from the browser: big files go in small pieces and carry on after a dropped
  connection, duplicates are recognised on arrival.
- Three layers of cache: transcodes on the server, tracks in the browser for
  offline listening, and an app shell that loads with no network at all.
- The queue stays open beside the library: drag a track or a whole selection to the
  exact place in it, drag rows to reorder them.
- Lab: your collection as a galaxy, a ring or a globe of artists, and collections by
  artist and album.

**Devices and people**
- Installs as a PWA on desktop and phone, with per-device settings for power
  saving, interface scale and audio path. Browsers offer the install only over HTTPS
  (or on localhost); without it SonaFlow still works as a normal page.
- Lock screen, media keys, headphone buttons and car controls over Bluetooth, with
  playback in the background.
- Sign in on a TV or another screen by scanning a QR code with your phone.
- Plays folders straight off the device, in the browser, with no server involved.
- Up to five accounts, which is a household. Everyone gets their own library view,
  queue and settings; a children profile filters 18+ content. The administrator sets what
  each person may see, upload and mark, and can close any session.

**Around it**
- Interface in English, German, Spanish, French, Brazilian Portuguese, Ukrainian
  and Russian.
- Search by pattern: `*` and `?` wildcards, exact phrases, `-word`, `artist:`, `album:`,
  `year:2004-2007`, length, format and ranges of tracks. The `?` in the field lists it all.
- Search that forgives a wrong keyboard layout and transliteration both ways
  (`Ptvabhf` and `Zemfira` both find `Земфира`).
- Manual database backup and export: your data is never held hostage.
- Plugins: anyone can write one, in the free version too. The [guide](docs/PLUGINS.md) comes
  with a working example.

## Quick start

You need Docker with the compose plugin. Two files in an empty directory.

`docker-compose.yml`:

```yaml
services:
  sonaflow:
    # Prebuilt image from GitHub Container Registry; replace the two lines with
    # `build: ./app` to build from this checkout instead.
    image: ghcr.io/sonaflow-org/sonaflow:latest
    # Pin a release once you are happy with it, and upgrade on purpose
    # (tags: https://github.com/SonaFlow-org/sonaflow/pkgs/container/sonaflow):
    # image: ghcr.io/sonaflow-org/sonaflow:1.0.82
    container_name: sonaflow
    restart: unless-stopped

    # Direct access. Behind a reverse proxy, drop this and see the README.
    ports:
      - "8000:8000"

    environment:
      # Folders scanned and added as library roots on the first start, as paths
      # INSIDE the container, separated by ":". Mount them under volumes below.
      # Leave it empty to add folders by hand in Admin -> Library instead.
      MUSIC_DIRS: /music
    env_file:
      - .env

    volumes:
      # --- your music: change the left side, keep the right side ---
      - /srv/music:/music:ro
      # A second collection is another line here plus /music2 in MUSIC_DIRS:
      # - /mnt/nas/flac:/music2:ro

      # --- what the server keeps; back this up and the install is backed up ---
      - ./data:/data   # database, uploads, artwork, plugins, logs
```

`.env` next to it:

```ini
ADMIN_LOGIN=admin
ADMIN_PASSWORD=pick-something-else
```

Start it:

```bash
docker compose up -d
```

Open `http://localhost:8000` and sign in. Everything in `MUSIC_DIRS` is added as
a library root and scanned in the background. More folders later: mount them and
add them under Admin → Library, no restart needed.

The published image runs on x86-64 and arm64 (a Raspberry Pi 4 or 5 with a 64-bit
system, an arm server); Docker takes the right one by itself. ffmpeg ships inside
the image, there is nothing else to install.

### Pick your setup

The same configs with a copy button, in seven languages, on
**[sonaflow.org/start](https://sonaflow.org/start/)**:
[Docker Compose](https://sonaflow.org/start/#compose) ·
[Portainer](https://sonaflow.org/start/#portainer) ·
[Traefik](https://sonaflow.org/start/#traefik) ·
[Nginx](https://sonaflow.org/start/#nginx) ·
[Caddy](https://sonaflow.org/start/#caddy) ·
[Nginx Proxy Manager](https://sonaflow.org/start/#npm)

Or open one here. Every block replaces the two files above; change the music path, the
password and the domain.

<details>
<summary><b>Portainer: paste a stack</b></summary>

Stacks → Add stack → Web editor. Paste the stack, add the two variables under Environment variables, deploy. Data lives in `/docker/sonaflow` on the host.

`stack · sonaflow`:

```yaml
services:
  sonaflow:
    image: ghcr.io/sonaflow-org/sonaflow:latest
    container_name: sonaflow
    restart: unless-stopped
    ports:
      - "8000:8000"
    environment:
      MUSIC_DIRS: /music
      ADMIN_LOGIN: ${ADMIN_LOGIN}
      ADMIN_PASSWORD: ${ADMIN_PASSWORD}
    volumes:
      - /srv/music:/music:ro
      - /docker/sonaflow/data:/data
```

`Environment variables`:

```ini
ADMIN_LOGIN=admin
ADMIN_PASSWORD=pick-something-else
```

</details>

<details>
<summary><b>Caddy: HTTPS from scratch, the certificate comes by itself</b></summary>

Nothing in front yet? Caddy comes in the same stack and gets and renews the certificate by itself. Point the domain at the server, open ports 80 and 443, start it.

`docker-compose.yml`:

```yaml
services:
  sonaflow:
    image: ghcr.io/sonaflow-org/sonaflow:latest
    container_name: sonaflow
    restart: unless-stopped
    environment:
      MUSIC_DIRS: /music
    env_file: .env
    volumes:
      - /srv/music:/music:ro
      - ./data:/data

  caddy:
    image: caddy:2
    container_name: sonaflow-caddy
    restart: unless-stopped
    ports:
      - "80:80"
      - "443:443"
      - "443:443/udp"
    environment:
      DOMAIN: ${DOMAIN}
    volumes:
      - ./Caddyfile:/etc/caddy/Caddyfile:ro
      - ./caddy/data:/data
      - ./caddy/config:/config
```

`Caddyfile`:

```caddy
{$DOMAIN} {
	reverse_proxy sonaflow:8000
}
```

`.env`:

```ini
ADMIN_LOGIN=admin
ADMIN_PASSWORD=pick-something-else
COOKIE_SECURE=true
DOMAIN=music.example.com
```

</details>

<details>
<summary><b>Traefik: labels on the container</b></summary>

No published port: Traefik reaches the container over the shared network. Replace proxy with the network your Traefik is on, letsencrypt with the name of your certificate resolver, and put DOMAIN in .env.

Traefik 3.6.4–3.6.6 rejects encoded `#`, `%` and `?` in request paths with a 400: use
3.6.7 or newer.

`docker-compose.yml`:

```yaml
services:
  sonaflow:
    image: ghcr.io/sonaflow-org/sonaflow:latest
    container_name: sonaflow
    restart: unless-stopped
    environment:
      MUSIC_DIRS: /music
    env_file: .env
    volumes:
      - /srv/music:/music:ro
      - ./data:/data
    networks:
      - proxy
    labels:
      - "traefik.enable=true"
      - "traefik.docker.network=proxy"
      - "traefik.http.routers.sonaflow.rule=Host(`${DOMAIN}`)"
      - "traefik.http.routers.sonaflow.entrypoints=websecure"
      - "traefik.http.routers.sonaflow.tls.certresolver=letsencrypt"
      - "traefik.http.services.sonaflow.loadbalancer.server.port=8000"

networks:
  proxy:
    external: true
```

`.env`:

```ini
ADMIN_LOGIN=admin
ADMIN_PASSWORD=pick-something-else
COOKIE_SECURE=true
DOMAIN=music.example.com
```

</details>

<details>
<summary><b>Nginx on the host</b></summary>

nginx on the host itself, the container listens on 127.0.0.1 only. Get a certificate first (`certbot certonly --nginx -d music.example.com`), save the config, then reload nginx.

`docker-compose.yml`:

```yaml
services:
  sonaflow:
    image: ghcr.io/sonaflow-org/sonaflow:latest
    container_name: sonaflow
    restart: unless-stopped
    ports:
      - "127.0.0.1:8000:8000"
    environment:
      MUSIC_DIRS: /music
    env_file: .env
    volumes:
      - /srv/music:/music:ro
      - ./data:/data
```

`.env`:

```ini
ADMIN_LOGIN=admin
ADMIN_PASSWORD=pick-something-else
COOKIE_SECURE=true
```

`/etc/nginx/conf.d/sonaflow.conf`:

```nginx
map $http_upgrade $sonaflow_connection {
    default upgrade;
    ''      close;
}

server {
    listen 80;
    server_name music.example.com;
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl;
    server_name music.example.com;

    ssl_certificate     /etc/letsencrypt/live/music.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/music.example.com/privkey.pem;

    client_max_body_size 0;

    location / {
        proxy_pass http://127.0.0.1:8000;
        proxy_http_version 1.1;
        proxy_set_header Host $http_host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $sonaflow_connection;
        proxy_buffering off;
        proxy_read_timeout 1h;
    }
}
```

</details>

<details>
<summary><b>Nginx Proxy Manager</b></summary>

SonaFlow joins the network your Nginx Proxy Manager is on; replace proxy with its name. Then add a proxy host with these values. Leave Block Common Exploits off: it rejects some track names.

`docker-compose.yml`:

```yaml
services:
  sonaflow:
    image: ghcr.io/sonaflow-org/sonaflow:latest
    container_name: sonaflow
    restart: unless-stopped
    environment:
      MUSIC_DIRS: /music
    env_file: .env
    volumes:
      - /srv/music:/music:ro
      - ./data:/data
    networks:
      - proxy

networks:
  proxy:
    external: true
```

`.env`:

```ini
ADMIN_LOGIN=admin
ADMIN_PASSWORD=pick-something-else
COOKIE_SECURE=true
```

In Nginx Proxy Manager → Add Proxy Host:

```text
Domain Names            music.example.com
Scheme                  http
Forward Hostname / IP   sonaflow
Forward Port            8000
Websockets Support      on
Block Common Exploits   off
SSL                     Request a new certificate, Force SSL
```

</details>

### Updating

```bash
docker compose pull && docker compose up -d
```

The database migrates itself on start. Pin a release tag instead of `latest` if
you prefer to upgrade on purpose.

### Backup

Everything the server keeps lives in the one directory mounted at `/data`
(database, uploads, generated artwork, plugins, logs). Stop the container, copy
that directory, start it again. Your music folders are mounted read-only and are
never written to.

## Running it safely

SonaFlow does not belong on the open internet as it is. Put it behind a reverse
proxy that terminates TLS, or keep it on your LAN or VPN. Change `ADMIN_PASSWORD`
before the first start, and remember that anyone who reaches the admin panel can
install a plugin, which is arbitrary code on your server.

### Behind a reverse proxy

Ready configs for Caddy, Traefik, Nginx and Nginx Proxy Manager are in
[Pick your setup](#pick-your-setup). Any other proxy works the same way:

- Forward to port 8000 of the container and do not publish that port to the network.
- Allow WebSocket upgrades: the app keeps one open for live updates.
- Pass `Host` (or `X-Forwarded-Host`) unchanged. The WebSocket compares the browser's
  `Origin` with it and refuses anything else, so a proxy that rewrites the host leaves
  you with a working page and no live updates.
- Set `X-Forwarded-For` to the address of the visitor: the pause after wrong passwords
  is counted by it.
- With HTTPS in front, `COOKIE_SECURE=true` in `.env` keeps the session cookie off plain
  HTTP. Sign-in then works over HTTPS only.

## Plugins

The core plays the music you already have. Anything else — integrations,
external storage, extra tools — arrives as a plugin, and the core ships the API
rather than the plugins.

A plugin is a zip: `manifest.json` with `id`, `name`, `version`, `api`, `pip` and
`capabilities`, the server-side Python under `server/`, and optionally a client
entry point. Install it under Settings → Plugins; the server installs the declared
pip packages onto the plugins volume and the plugin comes up without a restart.
Tabs that depend on a plugin appear when its first source is installed.

**Write your own:** [docs/PLUGINS.md](docs/PLUGINS.md) describes the format, the server and
the client side, and [docs/example-plugin](docs/example-plugin) is a complete plugin in
three files to start from.

**A plugin runs with the server's privileges and can do anything the server
can.** Install only what you wrote yourself or trust completely.

## Configuration

Core settings live in `.env` (see `.env.example`). Everything else is set in the
app and stored in the database: library roots, per-user and per-device
preferences, plugin settings. Plugin keys are never environment variables; they
are entered in the app and kept per install.

## Free and Pro

Everything in this repository is free to run, forever, with no key. Pro runs in
the same container, on the same library, and adds what follows.

### Sound you can shape

- **My headphones.** Type your model and its sound is evened out by measurements in one
  tap. More than 4,000 models are built in; compare with and without at the same loudness.
- **31-band equalizer** from 20 Hz to 20 kHz.
- **Eight effects in a Rust DSP engine**: Bass+, MoreBass, Warm, Wide, Crystal, Compressor,
  Loudness and Reverb, in any combination.
- **Bass on small speakers.** Bass+ adds harmonics that laptop, kitchen and car speakers can
  really play.
- **Measured.** With every effect off the output is bit-exact;
  [22 measured scenarios](https://sonaflow.org/measured/) are published.

<p align="center">
  <img src="docs/screenshots/equalizer-fx.webp" alt="The 31-band equalizer with the Rust DSP effects chain open below it" width="860">
</p>

<p align="center">
  <img src="docs/screenshots/my-headphones.webp" alt="My headphones: searching for a Sennheiser model under the 31-band equalizer" width="860">
</p>

### One home, every device

- **Session sync**: start on the desktop, continue on the phone from the same place.
- **Remote control**: one device drives the player on another: tracks, queue, volume,
  equalizer and effects, shown live.
- **Multi-room**: several devices play the same track in sync, with calibration by
  microphone.
- **No cloud**: the devices talk through your own server.

### AI that listens to your music

A neural network on your own server listens to the tracks themselves, not to what other
people played. It takes several 20-second fragments of every track and turns them into a
fingerprint of its sound: timbre, energy, character. Everything below is built from these
fingerprints.

- **Similar 100**: one tap turns the playing track into a queue of a hundred that sound like
  it. Works from any track in the library, too.
- **Three ways to pick**: by overall sound, with a pull towards the same genre, or towards the
  same mood.
- **Finds what tags cannot**: files with no genre and no year are matched by how they sound.
- **Map of your collection**: the Lab galaxy arranged by similarity, genre or mood instead
  of the alphabet.
- **Covers that match the music**: tracks with no artwork get a drawn cover, and its colours
  follow the sound.
- **New music joins by itself**: automatic processing of new tracks, from every minute to once
  a week.
- **Private**: after a one-time model download the analysis runs on your hardware. No tracks,
  titles or listening history leave the server.
- **No graphics card needed**: the audio model runs on an ordinary processor.

| Model | What it does | Size |
|---|---|---|
| CLAP music | Listens to the audio, trained on music and speech | 281 MB |
| CLAP fused | Listens to the audio, the lighter one | 117 MB |
| Qwen3-Embedding 0.6B, 4B or 8B | Reads artist, title and album: links by meaning, genre and mood | 1 to 9 GB of memory |

You choose the models in the Lab and download them with a button; until then nothing is
installed. A text model on your own server with a compatible API works as well. The audio
models are LAION CLAP, converted by us to ONNX so that they run without PyTorch;
Qwen3-Embedding is by the Qwen team. All are under Apache-2.0.

### Cut and splice

- **Operating Table**: cut and splice tracks in the browser and save the result with the
  equalizer, effects and speed applied, as MP3 or WAV.

<p align="center">
  <img src="docs/screenshots/operating-table.webp" alt="The Operating Table: three tracks cut into parts and spliced into one" width="860">
</p>

### Share it, automate it

- **Links for friends** to a track or a selection of up to 500: no account needed, for an
  hour or forever, with or without download, with your sound settings and counters of views
  and plays. Revoke at any moment.
- **Watched folders**: new files appear without a manual rescan.
- **Scheduled backups** with rotation.

| Creating a link | What a friend opens |
|:---:|:---:|
| <img src="docs/screenshots/share-dialog.webp" alt="The Share window with the lifetime of the link" width="420"> | <img src="docs/screenshots/share-guest.webp" alt="The shared playlist opened by a guest" width="420"> |

### Side by side

| | Free | Pro |
|---|:---:|:---:|
| Library, search, offline app, visualizers, plugins | ✓ | ✓ |
| Parametric equalizer, AutoEQ import | ✓ | ✓ |
| Library visibility and rights per user | ✓ | ✓ |
| Equalizer | 15 bands | 31 bands |
| My headphones | | ✓ |
| Speed from 0.25x to 3.0x, tape mode | ✓ | ✓ |
| Rust DSP effects | | ✓ |
| Session sync, remote control, multi-room | | ✓ |
| AI: similar tracks, queues by genre and mood, map by sound | | ✓ |
| Operating Table | | ✓ |
| Subsonic API for third-party apps | ✓ | ✓ |
| Sharing links | | ✓ |
| Watched folders, scheduled backups | | ✓ |
| Accounts | 5 | 20 (Business: unlimited) |

**Try everything for 14 days, no card.** Then $99 once, or $49 for a year; one key covers
two servers. [Get Pro or start the trial](https://sonaflow.org/pro/)

When a key ends, the server goes back to the free version by itself; your library,
playlists and accounts stay. Details: https://sonaflow.org/pro

To turn a running server into Pro, open the menu, then **License**, and enter your
email and key (a free trial key comes by mail from the same place). The server
downloads the Pro parts, checks their signature and restarts by itself; your
library, accounts and settings stay as they are. When a license ends the server
goes back to the free features and keeps playing. A server without a key never
contacts the license service.
With a key, the server asks the license service once a week, and once a day after the
license has ended, so that a renewal is noticed. It sends the key, a device id made
for this purpose, the SonaFlow version and the host name of the server or container; you see the host name in
the list of your servers. The email goes along when you activate and when the Pro
parts for a new version are downloaded. Nothing about your music, your listening or
your users is sent. Without a connection Pro keeps working for at least 30 days.

## For developers

- Run from source instead of the image: replace `image:` with `build: ./app` in
  `docker-compose.yml`.
- `app/` is a FastAPI application under uvicorn. `app/static/` is the client:
  plain ES modules, no build step, no bundler, no CDN, no external fonts.
- A visualizer is one ES module with a `render()` method. Drop it into
  `app/static/js/visualizers/` and it shows up in the menu.

Bug reports and pull requests are welcome; see `CONTRIBUTING.md`. Security
issues: please report them privately through **Security → Report a
vulnerability** rather than in a public issue (`SECURITY.md`).

## Contact

- Questions and setup help: [Discussions](https://github.com/SonaFlow-org/sonaflow/discussions)
- Bugs and ideas: [Issues](https://github.com/SonaFlow-org/sonaflow/issues)
- Everything else, including business: hello@sonaflow.org

## License

SonaFlow core is released under the GNU Affero General Public License v3.0 (see
`LICENSE`). If you run a modified version as a service for others, the AGPL asks
you to offer them your source. The license does not cover the SonaFlow name and
logo: a modified version that you publish goes under a name of its own and keeps the
line "Based on SonaFlow" with a link to https://sonaflow.org (see `NOTICE.md`).
Third-party components and their licenses are
listed in `THIRD_PARTY_NOTICES.md`. The Pro parts are proprietary and not in this repository;
the license client in `app/pkgs/` is a prebuilt module (MIT or Apache-2.0).
The sound engine, `app/static/js/player/dsp/sonaflow_dsp.wasm`, is a prebuilt module too: you may use it and pass it
on together with SonaFlow, but its source is not published and the AGPL does not
cover it. Without it the player falls back to the browser's own Web Audio.
