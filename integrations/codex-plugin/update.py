"""Install a verified release into this plugin's local Codex marketplace.

The MCP server provides the checked ZIP on stdin. No URL, destination,
executable, or plugin selector is accepted from the UI.
"""
import hashlib
import io
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import zipfile


NAME = "fl-upgrade-workflow"
MARKET = "fl-workflow-local"
PLUGIN = f"{NAME}@{MARKET}"
CATALOG = ".agents/plugins/marketplace.json"
MANIFEST = ".codex-plugin/plugin.json"
FILES = {MANIFEST, ".mcp.json", "server.mjs", "dashboard.mjs", "update.py", "README.md",
         "assets/icon.svg", "ui/workbench.html", "skills/fl-upgrade-workbench/SKILL.md"}
MAX_BYTES = 8 * 1024 * 1024


class UpdateError(Exception):
    pass


def codex(*args):
    try:
        proc = subprocess.run(["codex", "plugin", *args, "--json"], stdin=subprocess.DEVNULL,
                              capture_output=True, check=True, timeout=18,
                              creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        return json.loads(proc.stdout)
    except (OSError, subprocess.SubprocessError, ValueError):
        raise UpdateError("cli") from None


def check_catalog(data):
    catalog = json.loads(data)
    entries = catalog.get("plugins")
    if (catalog.get("name") != MARKET or not isinstance(entries, list) or len(entries) != 1
            or entries[0].get("name") != NAME
            or entries[0].get("source") != {"source": "local", "path": f"./{NAME}"}):
        raise UpdateError("marketplace")


def unpack(data, version, target):
    expected = {CATALOG, *(f"{NAME}/{file}" for file in FILES)}
    if len(data) > MAX_BYTES:
        raise UpdateError("archive")
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        entries = archive.infolist()
        if (len(entries) != len(expected) or set(archive.namelist()) != expected
                or sum(entry.file_size for entry in entries) > MAX_BYTES
                or any(not stat.S_ISREG(entry.external_attr >> 16) or entry.flag_bits & 1
                       or entry.orig_filename != entry.filename for entry in entries)):
            raise UpdateError("archive")
        check_catalog(archive.read(CATALOG))
        manifest = json.loads(archive.read(f"{NAME}/{MANIFEST}"))
        if manifest.get("name") != NAME or manifest.get("version") != version:
            raise UpdateError("archive")
        servers = json.loads(archive.read(f"{NAME}/.mcp.json")).get("mcpServers", {})
        server = servers.get("fl_upgrade_workflow", {})
        if (set(servers) != {"fl_upgrade_workflow"} or server.get("command") != "node"
                or server.get("args") != ["./server.mjs"] or server.get("cwd") != "./"):
            raise UpdateError("archive")
        # Materialize only names from the local allowlist, never extractall.
        hashes = {}
        for name in FILES:
            path = target / name
            path.parent.mkdir(exist_ok=True, parents=True)
            with path.open("xb") as out:
                content = archive.read(f"{NAME}/{name}")
                hashes[name] = hashlib.sha256(content).hexdigest()
                out.write(content)
        return hashes


def linked(path):
    return path.is_symlink() or bool(getattr(path.lstat(), "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT)


def marketplace(current):
    rows = codex("list", "--marketplace", MARKET).get("installed", [])
    row = next((item for item in rows if item.get("pluginId") == PLUGIN), {})
    if row.get("version") != current:
        raise UpdateError("stale")
    source = row.get("source") or {}
    path = Path(source.get("path") or "")
    if (not row.get("enabled") or (row.get("marketplaceSource") or {}).get("sourceType") != "local"
            or source.get("source") != "local" or not path.is_absolute() or path.name != NAME
            or linked(path) or not path.is_dir() or (path / ".git").exists()):
        raise UpdateError("marketplace")
    check_catalog((path.parent / CATALOG).read_bytes())
    return path.resolve()


def verify_source(source, installed):
    # Refuse a development tree, locally modified files, or additional user files.
    if source == installed or source in installed.parents or installed in source.parents:
        raise UpdateError("marketplace")
    for path in source.rglob("*"):
        relative = path.relative_to(source).as_posix()
        if (linked(path) or (path.is_dir() and not any(name.startswith(relative + "/") for name in FILES))
                or (not path.is_dir() and (not path.is_file() or relative not in FILES | {"settings.json"}))):
            raise UpdateError("modified")
    for name in FILES:
        if not (source / name).is_file() or (source / name).read_bytes() != (installed / name).read_bytes():
            raise UpdateError("modified")
    settings = [root / "settings.json" for root in (installed, source) if (root / "settings.json").exists()]
    if any(linked(file) or file.read_bytes() != settings[0].read_bytes() for file in settings):
        raise UpdateError("modified")
    return settings[0] if settings else None


def activate(version, source):
    result = codex("add", PLUGIN)
    if result.get("pluginId") != PLUGIN or result.get("version") != version:
        raise UpdateError("install")
    cache = Path(result["installedPath"])
    for name in FILES | {"settings.json"}:
        expected = source / name
        if expected.exists() and (cache / name).read_bytes() != expected.read_bytes():
            raise UpdateError("install")
    return cache.resolve()


def install(data, current, version, installed):
    def parts(value):
        if not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", value):
            raise UpdateError("version")
        return tuple(map(int, value.split(".")))

    if parts(version) <= parts(current):
        raise UpdateError("version")
    source = marketplace(current)
    parent = source.parent
    # A sibling lock protects the marketplace across concurrent MCP processes.
    lock = parent / f".{NAME}.updating"
    try:
        lock.mkdir()
    except FileExistsError:
        raise UpdateError("busy") from None
    backup = lock / "previous"
    staged = lock / "next"
    try:
        settings = verify_source(source, installed)
        try:
            hashes = unpack(data, version, staged)
        except (zipfile.BadZipFile, ValueError, RuntimeError, AttributeError, TypeError):
            raise UpdateError("archive") from None
        if settings:
            shutil.copy2(settings, staged / "settings.json")
        source.rename(backup)
        try:
            staged.rename(source)
            cache = activate(version, source)
        except Exception:
            try:
                if source.exists():
                    source.rename(staged)
                backup.rename(source)
                if settings and not (source / "settings.json").exists():
                    shutil.copy2(staged / "settings.json", source / "settings.json")
                activate(current, source)
            except Exception:
                raise UpdateError("rollback") from None
            raise UpdateError("restored") from None
        shutil.rmtree(backup)
        return cache, hashes
    finally:
        if staged.exists():
            shutil.rmtree(staged)
        # A failed restore must leave the previous package recoverable.
        if not backup.exists():
            lock.rmdir()


if __name__ == "__main__":
    try:
        cache, hashes = install(sys.stdin.buffer.read(MAX_BYTES + 1), sys.argv[1], sys.argv[2], Path(__file__).resolve().parent)
        print(json.dumps({"ok": True, "hashes": hashes, "cache": str(cache)}))
    except UpdateError as error:
        print(json.dumps({"ok": False, "error": str(error)}))
    except Exception:
        print(json.dumps({"ok": False, "error": "filesystem"}))
