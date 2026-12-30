"""Edition manifest: which features this build ships with.

No edition.json (dev trunk) = full edition, everything enabled.
The build script writes edition.json per edition; license state may narrow
the effective set at runtime later.
"""
import copy
import json
import logging
import sys
from pathlib import Path

log = logging.getLogger(__name__)

_DEFAULT = {
    "edition": "full",
    "runtime": "source",
    "build_id": "dev",
    "features": {
        "charts_ui": True,
        "downloads_ui": True,
        "fx": True,
        "speed": True,
        "pwa": True,
        "plugins": True,
        "remote": True,
        "sharing": True,
        "lab_advanced": True,
        "subsonic": True,
        "multi_user": True,
        "user_roles": True,
        "providers": True,
        "sync": True,
        "auto_backups": True,
        "auto_scan": True,
        "headphones": True,
        "upsell": False,
    },
    "limits": {"eq_bands": 0, "cache_gb": 0, "users": 0},
    "upsell_url": None,
}


def _merge(data: dict, override: dict) -> None:
    for k, v in override.items():
        if isinstance(v, dict) and isinstance(data.get(k), dict):
            data[k].update(v)
        else:
            data[k] = v


def _with_pack(base: dict) -> dict:
    """An intact Pro pack installed for this build turns it into the edition the pack names."""
    import pro_pack
    manifest = pro_pack.load(base)
    if not manifest:
        return base
    data = copy.deepcopy(_DEFAULT)
    _merge(data, manifest["edition"])
    for key in ("build_id", "core_hash", "pack_pubkey", "pack_source", "activation"):
        if key in base:
            data[key] = base[key]
    return data


def _load() -> dict:
    data = copy.deepcopy(_DEFAULT)
    path = Path(__file__).parent / "edition.json"
    if path.exists():
        try:
            _merge(data, json.loads(path.read_text(encoding="utf-8")))
        except Exception as e:
            log.error("Bad edition.json, falling back to full edition: %s", e)
        else:
            data = _with_pack(data)
    # A PyInstaller bundle has no pip — report it regardless of the manifest.
    if getattr(sys, "frozen", False):
        data["runtime"] = "frozen"
    return data


EDITION = _load()


def reload() -> None:
    """After a pack was installed at boot: the same dict object, read again."""
    global _license_cache
    fresh = _load()
    EDITION.clear()
    EDITION.update(fresh)
    _license_cache = (0.0, None)


def licensing_on() -> bool:
    """A key can be entered here: a Pro build, or the free build that turns into Pro with a pack."""
    return bool(EDITION.get("requires_license") or EDITION.get("activation"))

# The genesis hash of the product's signing keys, baked in by the edition build.
# Empty in a source checkout: the configured value is used then.
_LICENSE_GENESIS = "f9190f8b4cb3dce7524dcf705b95a1157a33f1e7027197d73cceceb17b3affe9"

# Free tier of a Pro image without a key. Plugins stay ON: the free tier gets
# its sources by importing plugins, same as the open-core edition. So do several
# accounts, with roles and a children profile: a household needs both, and
# keeping children away from 18+ content is not an upsell. What stays paid is the
# scale — the devices talking to each other, sharing.
_UNLICENSED_FEATURES = {
    "fx": False, "speed": False, "lab_advanced": False,
    "remote": False, "sharing": False,
    "subsonic": False, "providers": False, "sync": False,
    "auto_backups": False, "auto_scan": False, "headphones": False,
    "upsell": True,
}
# Free-tier limits (unlicensed Pro): 15-band EQ. The browser track cache is the
# viewer's own disk, so it is not capped — a limit on what already belongs to
# the user reads as meanness, not as an upsell.
# users: a household, not a public service. Existing accounts are never locked
# out by it — the cap only refuses to create one more.
_UNLICENSED_LIMITS = {"eq_bands": 15, "cache_gb": 0, "users": 5}


_license_cache: tuple[float, dict | None] = (0.0, None)


def _license_payload() -> dict | None:
    """Verified token payload, or None."""
    if not EDITION.get("requires_license"):
        return None
    global _license_cache
    import time as _t
    if _t.monotonic() - _license_cache[0] < 60.0:
        return _license_cache[1]
    payload = _license_payload_uncached()
    _license_cache = (_t.monotonic(), payload)
    return payload


def _license_ok() -> bool:
    return True if not EDITION.get("requires_license") else _license_payload() is not None


def _license_payload_uncached() -> dict | None:
    try:
        import time
        import licensing
        from paidtowallet_license import LicenseError, core_call

        licensing._restore()
        folder = licensing.state_dir()
        read = lambda name: (folder / name).read_text(encoding="utf-8")
        app = licensing.license_app()
        genesis = _LICENSE_GENESIS or app["genesis"] or read("genesis").strip()
        dev = core_call("device_info", device=json.loads(read("device.json")))["dev"]
        try:
            seen = int(read("seen"))
        except (OSError, ValueError):
            seen = None
        check = lambda grace: core_call(
            "verify_token", token=read("token"), genesis=genesis, chain=json.loads(read("keyset.json")),
            dev=dev, now=int(time.time()), grace=grace, seen_iat=seen,
        )
        try:
            payload = check(None)
        except LicenseError:
            # a token from before the service wrote the grace of the plan into it
            payload = check(licensing.OFFLINE_GRACE)
            if "grace" in (payload.get("claims") or {}):
                return None
        ok = (
            payload.get("tid") == app["tenant"]
            and payload.get("pid") == app["product"]
            and not licensing.refused()
        )
        return payload if ok else None
    except Exception:
        return None


def feature(name: str) -> bool:
    return bool(effective_features().get(name, True))


def effective_features() -> dict:
    # Single gating point: build manifest intersected with license state.
    feats = dict(EDITION["features"])
    if EDITION.get("requires_license") and not _license_ok():
        feats.update(_UNLICENSED_FEATURES)
    # Demo: shipped and shown, but switched off for everyone.
    for name in EDITION.get("demo_locked", []):
        feats[name] = False
    return feats


def is_demo() -> bool:
    return bool(EDITION.get("demo"))


_RATE_HITS: dict[str, list[float]] = {}


def demo_rate_limited(path: str, client: str) -> bool:
    """Per-client cap on the few routes that cost the demo server CPU
    (manifest demo_rate_per_min: path prefix -> requests per minute)."""
    if not is_demo():
        return False
    import time as _t
    for prefix, per_min in (EDITION.get("demo_rate_per_min") or {}).items():
        if not path.startswith(prefix):
            continue
        now = _t.monotonic()
        key = f"{prefix}|{client}"
        hits = [t for t in _RATE_HITS.get(key, ()) if now - t < 60.0]
        if len(hits) >= int(per_min):
            _RATE_HITS[key] = hits
            return True
        hits.append(now)
        _RATE_HITS[key] = hits
        if len(_RATE_HITS) > 20000:  # bound memory: forget the quietest clients
            for k in [k for k, v in _RATE_HITS.items() if not v or now - v[-1] >= 60.0]:
                _RATE_HITS.pop(k, None)
        return False
    return False


def _segments_match(mask: str, path: str) -> bool:
    want, got = mask.split("/"), path.split("/")
    return len(want) == len(got) and all(w == "*" or w == g for w, g in zip(want, got))


def demo_refused(method: str, path: str) -> bool:
    """True when the demo edition refuses this request. A rule is a path prefix,
    optionally led by an HTTP method ("POST /api/upload"); a prefix without a
    trailing slash covers the path itself, its subpaths and "-" siblings
    ("/files" covers "/files-dl")."""
    if not is_demo():
        return False
    # demo_allow: exact exceptions to the rules below, "*" = one path segment.
    for rule in EDITION.get("demo_allow", []):
        verb, _, mask = rule.rpartition(" ")
        if (not verb or verb == method) and _segments_match(mask, path):
            return False
    for rule in EDITION.get("demo_refuse", []):
        verb, _, prefix = rule.rpartition(" ")
        if verb and verb != method:
            continue
        if prefix.endswith("/"):
            if path.startswith(prefix):
                return True
        elif path == prefix or path.startswith(prefix + "/") or path.startswith(prefix + "-"):
            return True
    return False


def effective_limits() -> dict:
    lims = dict(EDITION["limits"])
    if not EDITION.get("requires_license"):
        return lims
    payload = _license_payload()
    if payload is None:
        lims.update(_UNLICENSED_LIMITS)
        return lims
    # A paid licence names its edition; the build carries what each one allows,
    # so Pro and Business differ by their key rather than by their binary.
    per_plan = EDITION.get("license_limits") or {}
    import licensing
    lims.update(per_plan.get(licensing.plan_of(payload), {}))
    return lims


def licensed(feature_label: str):
    """FastAPI dependency for routes that need an active license: in free mode
    (unlicensed Pro) they answer 402 like the core's own locked paths."""
    def _check() -> None:
        if EDITION.get("requires_license") and not _license_ok():
            from fastapi import HTTPException
            raise HTTPException(402, f"'{feature_label}' requires an active license")
    return _check


def provider_capabilities() -> dict:
    """What the installed providers enable, regardless of edition flags.

    search  — at least one real text-search source is installed (Search tab).
    acquire — at least one provider can turn a foreign/chart track into audio
              (play/download buttons on charts, download actions elsewhere).
    storage — a storage provider is installed, so a track can be copied there
              (storage badges, "Send to …" actions).
    charts  — at least one chart source is installed. The engine is core, every
              source is a plugin, so with none the Top tab has nothing to show.
    """
    try:
        from providers import registry
        provs = registry.get_all_raw()
    except Exception:
        return {"search": False, "acquire": False, "storage": False}
    visible = [p for p in provs if not getattr(p, "hidden", False)]
    search = any(getattr(p, "provides_search", True) for p in visible)
    acquire = any(getattr(p, "can_download", False) for p in visible) or any(
        getattr(p, "can_resolve", False) for p in provs
    )
    storage = any(getattr(p, "is_storage", False) for p in provs)
    charts_p = registry.get("top_charts")
    charts = bool(getattr(charts_p, "_sources", []))
    return {"search": search, "acquire": acquire, "storage": storage, "charts": charts}


def client_payload() -> dict:
    build_feats = dict(EDITION["features"])
    eff = effective_features()
    if EDITION.get("requires_license") and not _license_ok():
        # Without a license this is the free build to everyone: no greyed Pro controls.
        build_feats = dict(eff)
    payload = {
        "edition": EDITION["edition"],
        "runtime": EDITION["runtime"],
        "features": eff,
        # Build manifest (what this edition ships) vs effective (∩ license). The
        # client hides features absent from the build, but only greys (Pro badge)
        # the ones present-but-license-locked.
        "features_build": build_feats,
        "locked": [k for k, v in build_feats.items() if v and not eff.get(k, False)],
        "limits": effective_limits(),
        "upsell_url": EDITION["upsell_url"],
        "capabilities": provider_capabilities(),
        "demo": is_demo(),
    }
    if is_demo():
        payload["demo_refuse"] = list(EDITION.get("demo_refuse", []))
        try:
            import demo_access
            payload["demo_limits"] = dict(demo_access.LIMITS)
        except Exception:  # noqa: BLE001
            payload["demo_limits"] = {}
    if licensing_on():
        try:
            import licensing
            payload["license"] = licensing.status()
        except Exception:
            payload["license"] = {"state": "error"}
    return payload
