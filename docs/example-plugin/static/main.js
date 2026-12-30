// Example plugin, client side: a tab in the Lab that shows what the route returns.
const ICON = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 20V10M12 20V4M20 20v-7"/></svg>';

export function init(api) {
  api.registerI18n({
    en: { "library_stats.title": "Library stats", "library_stats.failed": "Could not load the numbers" },
    de: { "library_stats.title": "Bibliotheksstatistik", "library_stats.failed": "Zahlen konnten nicht geladen werden" },
  });

  api.registerLabView({
    id: "library-stats",
    label: () => api.L("library_stats.title"),
    icon: ICON,
    render: (el, ctx) => show(el, ctx, api),
  });
}

async function show(el, ctx, api) {
  el.innerHTML = ctx.renderHeader({ title: api.L("library_stats.title") });
  const list = document.createElement("ul");
  list.style.padding = "16px 32px";
  el.append(list);
  const line = (text) => {
    const li = document.createElement("li");
    li.textContent = text;
    list.append(li);
  };
  try {
    const res = await api.fetch("/api/library-stats");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const { formats } = await res.json();
    for (const f of formats) {
      line(`${f.ext}: ${f.tracks} · ${(f.bytes / 1e9).toFixed(2)} GB · ${(f.seconds / 3600).toFixed(1)} h`);
    }
  } catch (e) {
    console.warn("[library_stats]", e);
    line(api.L("library_stats.failed"));
  }
}
