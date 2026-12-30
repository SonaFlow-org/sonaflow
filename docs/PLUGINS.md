# Writing a plugin

Anyone can extend SonaFlow without forking it. A plugin is a zip with a manifest, some
Python for the server and, if it needs a screen, a JavaScript module for the player. There
is no build step, and plugins work in the free version.

A plugin can add a tab to the Lab, routes to the server, settings, a storage that keeps
copies of tracks, a search or chart source, and its own way to play a source.

> A plugin runs with the server's privileges and can do anything the server can. Install
> only what you wrote yourself or trust completely.

## Try the example first

[`docs/example-plugin`](example-plugin) is a complete plugin in three files: a server route
that counts the library by format, and a Lab tab that shows the numbers.

```bash
python scripts/pack_plugin.py docs/example-plugin -o library_stats.zip
```

In the player, signed in as an administrator, open **Settings → Plugins → Import module**
and choose the file. The **Library stats** tab appears in the Lab. Copy the folder,
change the names and you have your own plugin.

## What is in the zip

`manifest.json` lies at the root of the zip, not inside a folder. Only these names are
accepted next to it, and the zip may be up to 20 MB:

| Path | What it holds |
|---|---|
| `manifest.json` | The description of the plugin, required |
| `server/*.py` | Server modules, imported as `providers.<file name>` |
| `static/` | Client files, served from `/api/extensions/<id>/static/` |
| `charts/*.py` | Chart sources |
| `lib/` | Python packages you bring along, importable by name |
| `shared/` | Packages several of your plugins carry; the newest copy is used |
| `i18n/`, `README.md` | Kept with the plugin |

A file name in `server/` or `charts/` must not repeat a module of the core or of another
plugin, so give it the name of your plugin.

## The manifest

```json
{
  "id": "library_stats",
  "name": "Library stats",
  "version": "1.0.0",
  "api": 1,
  "pip": [],
  "capabilities": ["lab"],
  "routers": ["providers.library_stats:router"],
  "client_entry": "main.js"
}
```

| Field | Meaning |
|---|---|
| `id` | 2 to 40 characters, `a-z`, `0-9` and `_`. Installing the same id again replaces the plugin |
| `name`, `version` | Shown in the settings |
| `api` | The version of the plugin format, `1` |
| `min_app` | Optional, the oldest SonaFlow version it works with |
| `pip` | Python packages to install, for example `["feedparser>=6"]`. They go to the data volume and survive an update of the image |
| `imports` | Optional, the import names of those packages when they differ from the package names |
| `capabilities` | Free words that describe the plugin |
| `routers` | FastAPI routers to add, as `module:attribute` |
| `client_entry` | A file in `static/` that the player loads |
| `cache_dirs` | Optional, `[{"key": "my_cache", "dir": "my_cache", "label": "My cache"}]`: folders in the cache that the administrator can see and clear |

## The server side

Routes are ordinary FastAPI. Protect every one of them: `require_user` for any signed-in
account, `require_admin` for an administrator.

```python
from fastapi import APIRouter, Depends
from auth import AuthUser, require_user

router = APIRouter(prefix="/api/my-plugin")


@router.get("/hello")
async def hello(user: AuthUser = Depends(require_user)) -> dict:
    return {"ok": True}
```

A module named in `routers` may also define:

- `async def migrate(db)`: runs at start and after an install. Create your tables here. It
  runs many times, so use `CREATE TABLE IF NOT EXISTS`.
- `def shutdown()`: stops what the plugin started. It may return a coroutine.

Do long or heavy work outside the event loop (`asyncio.to_thread`), or the music of every
listener stops while your code runs.

### Search sources and storages

A class in `server/` that inherits `BaseProvider` is found by itself, without `routers`.
Every field and method is described in [`app/providers/base.py`](../app/providers/base.py).

```python
from models import Track
from providers.base import BaseProvider


class MyArchive(BaseProvider):
    name = "my_archive"          # the same as the file name
    display_name = "My archive"
    can_download = False

    async def health(self):
        return True, None        # or False and the reason

    async def search(self, query, limit=10):
        return [Track(provider=self.name, source_id="1", title=query, artist="Me")]
```

Fields returned by `get_settings_schema()` become a form in the settings, and
`await self.get_pref("key")` reads the value.

For a place that keeps copies of tracks, set `is_storage = True` and add the methods listed
at the top of [`app/storage.py`](../app/storage.py).

## The client side

The module named in `client_entry` exports `init(api)`. It is called once after the player
has started, and right after an install.

| Call | What it adds | Described in `app/static/js/` |
|---|---|---|
| `api.registerLabView` | A tab in the Lab | `modules/lab/plugin-views.js` |
| `api.registerDrawerSetting` | A switch in the menu | `modules/drawer-settings.js` |
| `api.registerApiKeySection` | A section on the API tab of the settings | `modules/api-sections.js` |
| `api.registerSearchAction` | A button above the search results | `modules/search-actions.js` |
| `api.registerStorage` | The client half of a storage | `modules/storages.js` |
| `api.registerAudioSource` | An entry in the choice of audio source | `modules/audio-sources.js` |
| `api.registerPlaybackStrategy` | A way to play tracks of one provider | `player/playback-strategies.js` |

Helpers: `api.fetch` (use it for requests that change something, it carries the CSRF token),
`api.L` and `api.registerI18n` (texts, by language), `api.settings.get` and
`api.settings.set`, `api.showToast`, `api.version`.

Put text from outside into the page with `textContent`, never with `innerHTML`.

## While you work on it

- Pack and install again to see a change; the new copy replaces the old one. Reload the page
  for client code. Changed **routes** need a restart of the container, and the answer to the
  install says so with `restart_required`.
- A plugin that does not compile is refused, and the message names the file. Errors that come
  later are in the server log: `docker compose logs -f`.
- Installed plugins live in `data/plugins/<id>/`.

## Sharing it

Publish the zip or the source wherever you like and tell people about it in
[Discussions](https://github.com/SonaFlow-org/sonaflow/discussions).
