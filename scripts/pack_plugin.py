"""Pack a plugin source folder into an installable .zip.

Usage: python scripts/pack_plugin.py plugins-src/example-provider [-o out.zip]
The folder must contain manifest.json at its root. The zip is laid out with
manifest.json / server/ / charts/ / shared/ / lib/ / static/ / i18n/ at the root (no wrapping
folder), matching what plugin_manager expects.
"""
import argparse
import json
import zipfile
from pathlib import Path

_ALLOWED_TOP = {"manifest.json", "README.md", "server", "charts", "shared", "lib", "static", "i18n"}


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("folder")
    ap.add_argument("-o", "--out", default="")
    args = ap.parse_args()

    src = Path(args.folder).resolve()
    manifest_path = src / "manifest.json"
    if not manifest_path.exists():
        raise SystemExit(f"manifest.json not found in {src}")
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    pid = manifest.get("id", src.name)

    out = Path(args.out) if args.out else src.parent / f"{pid}-{manifest.get('version', '0')}.zip"
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as zf:
        for f in sorted(src.rglob("*")):
            if not f.is_file():
                continue
            rel = f.relative_to(src)
            if rel.parts[0] not in _ALLOWED_TOP:
                continue
            zf.write(f, rel.as_posix())
    print("packed:", out)


if __name__ == "__main__":
    main()
