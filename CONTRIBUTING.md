# Contributing

Bug reports, ideas and pull requests are welcome.

- **Questions** go to Discussions, **bugs and ideas** to Issues, using the forms.
- **Pull requests:** keep one change per request and describe what it fixes and
  how you checked it. For anything larger than a fix, open an issue first so we
  can agree on the approach before you spend the time.
- **Code style:** English comments, kept short. The client is plain ES modules
  with no build step and no external resources (no CDN, no web fonts); keep it so.
- **Playback, storage sync and the service worker** are full of async races: read
  the comments around the code you change, and test a reload in the middle of it.
- **Plugins** are the place for anything the core does not ship; see
  [docs/PLUGINS.md](docs/PLUGINS.md).

By submitting a contribution you confirm that it is yours to give and agree that:

- it is licensed under the AGPL-3.0, the license of this repository;
- the SonaFlow authors may also use, change and distribute it under other terms,
  the commercial SonaFlow Pro included, worldwide, free of charge and for good.

You keep the copyright to your work.
