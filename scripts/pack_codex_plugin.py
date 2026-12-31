"""Build a clean local marketplace for the Codex adaptation workbench.

Only declared integration sources and the shared dashboard bridge are copied.
The output directory must be new or empty, so packaging never replaces user
files. Pass --repo-path only for a private local install; distributable packages
omit settings.json and resolve their checkout through environment variables.

    python -B scripts/pack_codex_plugin.py --output-dir /absolute/output
    python -B scripts/pack_codex_plugin.py --output-dir /absolute/output --repo-path /absolute/checkout
    python -B scripts/pack_codex_plugin.py --output-dir /absolute/output --archive
"""

from __future__ import annotations

import argparse
import hashlib
import io
import json
import os
import re
import tempfile
import zipfile
from pathlib import Path, PurePosixPath


REPO = Path(__file__).resolve().parents[1]
SOURCE_DIR = REPO / "integrations" / "codex-plugin"
PLUGIN_NAME = "fl-upgrade-workflow"
MARKETPLACE_NAME = "fl-workflow-local"
ARCHIVE_DATE = (2020, 1, 1, 0, 0, 0)
FILES = (
    ".codex-plugin/plugin.json",
    ".mcp.json",
    "server.mjs",
    "update.py",
    "skills/fl-upgrade-workbench/SKILL.md",
    "README.md",
    "assets/icon.svg",
    "ui/workbench.html",
)


def _is_link(path: Path) -> bool:
    return path.is_symlink() or bool(getattr(path, "is_junction", lambda: False)())


def _source_bytes(root: Path, relative: str) -> bytes:
    """Read one allowlisted regular file without following links inside root."""
    path = root / relative
    for part in (path, *path.parents):
        if part == root:
            break
        if _is_link(part):
            raise ValueError(f"package source must not be a symlink or junction: {relative}")
    if not path.is_file() or not path.resolve().is_relative_to(root):
        raise ValueError(f"missing regular package source: {relative}")
    return path.read_bytes().replace(b"\r\n", b"\n")


def _json(data: bytes, label: str) -> dict:
    try:
        value = json.loads(data.decode("utf-8-sig"))
    except (UnicodeError, ValueError) as exc:
        raise ValueError(f"invalid {label}") from exc
    if not isinstance(value, dict):
        raise ValueError(f"{label} must be an object")
    return value


def _reference(value: object, files: set[str], label: str, *, directory: bool = False) -> None:
    if not isinstance(value, str) or not value.startswith("./") or "\\" in value:
        raise ValueError(f"{label} must be a ./-prefixed package-relative path")
    relative = value[2:].rstrip("/")
    if directory and not relative:
        return
    if not relative or any(part in ("", ".", "..") for part in relative.split("/")):
        raise ValueError(f"{label} must stay inside the plugin")
    if PurePosixPath(relative).is_absolute():
        raise ValueError(f"{label} must stay inside the plugin")
    exists = any(name.startswith(relative + "/") for name in files) if directory else relative in files
    if not exists:
        raise ValueError(f"{label} refers to a file or directory absent from the package")


def _validate_manifest(payloads: dict[str, bytes]) -> None:
    manifest = _json(payloads[".codex-plugin/plugin.json"], "plugin manifest")
    if manifest.get("name") != PLUGIN_NAME or not isinstance(manifest.get("version"), str) or not manifest["version"]:
        raise ValueError("plugin manifest must declare the workbench name and version")
    files = set(payloads)
    _reference(manifest.get("skills"), files, "skills", directory=True)
    _reference(manifest.get("mcpServers"), files, "mcpServers")
    for key in ("onboardingSkill", "apps", "hooks"):
        if key in manifest:
            _reference(manifest[key], files, key)
    interface = manifest.get("interface", {})
    if not isinstance(interface, dict):
        raise ValueError("plugin interface must be an object")
    for key in ("logo", "composerIcon"):
        if key in interface:
            _reference(interface[key], files, key)
    mcp = _json(payloads[".mcp.json"], "MCP configuration")
    if not isinstance(mcp.get("mcpServers"), dict) or not mcp["mcpServers"]:
        raise ValueError("MCP configuration must declare a server")
    for server in mcp["mcpServers"].values():
        if not isinstance(server, dict):
            raise ValueError("MCP server configuration must be an object")
        if server.get("command") != "node":
            raise ValueError("MCP server must launch node directly")
        cwd = server.get("cwd")
        _reference(cwd, files, "MCP cwd", directory=True)
        arguments = server.get("args")
        if (not isinstance(arguments, list) or not arguments
                or any(not isinstance(item, str) or any(c in item for c in "\0\r\n") for item in arguments)):
            raise ValueError("MCP server must declare its packaged entrypoint")
        # Codex resolves cwd relative to the installed package. The process
        # arguments are literal, so ${PLUGIN_ROOT} would reach Node unchanged.
        entry = arguments[0]
        _reference(entry, files, "MCP entrypoint")
        prefix = cwd[2:].rstrip("/")
        if prefix:
            _reference(f"./{prefix}/{entry[2:]}", files, "MCP entrypoint relative to cwd")
        for argument in arguments[1:]:
            if "${" in argument or argument.startswith(("../", "..\\", "/", "\\")):
                raise ValueError("MCP argument must not refer outside the plugin")
            if argument.startswith("./"):
                _reference("./" + (prefix + "/" if prefix else "") + argument[2:], files, "MCP argument")


def build(
    source: Path,
    destination: Path,
    *,
    dashboard_source: Path | None = None,
    repo_path: Path | None = None,
    python_path: str = "",
    port: int = 8766,
    report: bool = True,
) -> Path:
    """Build and return the plugin directory; never overwrite a nonempty output."""
    source = Path(source).resolve()
    destination_input = Path(destination).absolute()
    if _is_link(destination_input):
        raise ValueError("output directory must not be a symlink or junction")
    destination = destination_input.resolve()
    if destination == source or destination.is_relative_to(source):
        raise ValueError("output directory must be outside the integration source")
    if destination.exists() and (not destination.is_dir() or any(destination.iterdir())):
        raise ValueError("output directory must be new or empty")
    if isinstance(port, bool) or not isinstance(port, int) or not 1 <= port <= 65535:
        raise ValueError("port must be an integer from 1 to 65535")
    if any(character in python_path for character in "\0\r\n"):
        raise ValueError("python path contains a control character")
    if repo_path is None and (python_path or port != 8766):
        raise ValueError("--python-path and a custom --port require --repo-path")

    payloads = {name: _source_bytes(source, name) for name in FILES}
    shared = Path(dashboard_source) if dashboard_source is not None else source.parent / "dsh-plugin" / "index.js"
    # Resolve only the parent: resolving the file first would hide a symlink.
    shared_root = shared.parent.resolve()
    payloads["dashboard.mjs"] = _source_bytes(shared_root, shared.name)
    shared_manifest = _json(_source_bytes(shared_root, "package.json"), "Harness plugin manifest")
    codex_manifest = _json(payloads[".codex-plugin/plugin.json"], "Codex plugin manifest")
    if not shared_manifest.get("version") or shared_manifest["version"] != codex_manifest.get("version"):
        raise ValueError("Codex and Harness plugin versions must match before packaging")
    if destination == shared_root or destination.is_relative_to(shared_root):
        raise ValueError("output directory must be outside the shared integration source")
    _validate_manifest(payloads)

    if repo_path is not None:
        checkout = Path(repo_path).resolve()
        if not (checkout / "scripts" / "flflow.py").is_file() or not (checkout / "fl_dashboard").is_dir():
            raise ValueError("--repo-path must identify a dashboard checkout")
        settings: dict[str, object] = {"repoPath": str(checkout), "port": port}
        if python_path:
            settings["pythonPath"] = python_path
        payloads["settings.json"] = _encode(settings)

    marketplace = {
        "name": MARKETPLACE_NAME,
        "interface": {"displayName": "FL Workbench Plugins"},
        "plugins": [{
            "name": PLUGIN_NAME,
            "source": {"source": "local", "path": f"./{PLUGIN_NAME}"},
            "policy": {"installation": "AVAILABLE", "authentication": "ON_INSTALL"},
            "category": "Productivity",
        }],
    }

    destination.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".fl-codex-package-", dir=destination.parent) as temporary:
        stage = Path(temporary) / "marketplace"
        plugin = stage / PLUGIN_NAME
        for name, content in payloads.items():
            target = plugin / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(content)
        catalog = stage / ".agents" / "plugins" / "marketplace.json"
        catalog.parent.mkdir(parents=True)
        catalog.write_bytes(_encode(marketplace))
        # rmdir removes only the verified empty output directory. It cannot
        # delete a file that appeared during packaging.
        if destination.exists():
            destination.rmdir()
        os.rename(stage, destination)

    plugin = destination / PLUGIN_NAME
    if report:
        print(f"packed {plugin}")
        print(f"  files {len(payloads)}")
        print("  local checkout settings included" if repo_path is not None else "  portable package (no checkout settings)")
        print(f"  marketplace {MARKETPLACE_NAME}")
    return plugin


def _encode(value: object) -> bytes:
    return (json.dumps(value, ensure_ascii=False, indent=2) + "\n").encode("utf-8")


def _portable_files(root: Path) -> dict[str, bytes]:
    """Verify a complete portable output, rejecting settings and stray files."""
    if (root / PLUGIN_NAME / "settings.json").exists():
        raise ValueError("local checkout settings must not be archived; build a portable package without --repo-path")
    expected = {f"{PLUGIN_NAME}/{name}" for name in (*FILES, "dashboard.mjs")}
    expected.add(".agents/plugins/marketplace.json")
    directories = {str(parent) for name in expected for parent in PurePosixPath(name).parents if str(parent) != "."}

    def check_directory(directory: Path) -> None:
        for path in directory.iterdir():
            relative = path.relative_to(root).as_posix()
            if _is_link(path):
                raise ValueError("portable package must not contain symlinks or junctions")
            if path.is_dir():
                if relative not in directories:
                    raise ValueError(f"unexpected portable package directory: {relative}")
                check_directory(path)
            elif relative not in expected:
                raise ValueError(f"unexpected portable package file: {relative}")

    check_directory(root)
    return {name: _source_bytes(root, name) for name in sorted(expected)}


def build_archive(marketplace_root: Path, destination: Path, *, report: bool = True) -> Path:
    """Write a reproducible portable marketplace ZIP into destination.

    Local settings, unexpected files, links, and an existing archive are refused.
    The ZIP contains the marketplace's .agents/ and plugin directory directly,
    so its extracted root can be passed to ``codex plugin marketplace add``.
    """
    root_input = Path(marketplace_root).absolute()
    if _is_link(root_input):
        raise ValueError("marketplace root must not be a symlink or junction")
    root = root_input.resolve()
    destination = Path(destination).resolve()
    if destination == root or destination.is_relative_to(root):
        raise ValueError("archive destination must be outside the marketplace output")
    payloads = _portable_files(root)
    plugin_payloads = {name[len(PLUGIN_NAME) + 1:]: data for name, data in payloads.items() if name.startswith(PLUGIN_NAME + "/")}
    _validate_manifest(plugin_payloads)
    manifest = _json(plugin_payloads[".codex-plugin/plugin.json"], "plugin manifest")
    version = manifest["version"]
    if not re.fullmatch(r"[0-9A-Za-z][0-9A-Za-z.+_-]*", version):
        raise ValueError("plugin version is not suitable for an archive filename")
    marketplace = _json(payloads[".agents/plugins/marketplace.json"], "marketplace catalog")
    entries = marketplace.get("plugins")
    if (marketplace.get("name") != MARKETPLACE_NAME or not isinstance(entries, list) or len(entries) != 1
            or not isinstance(entries[0], dict) or entries[0].get("name") != PLUGIN_NAME
            or entries[0].get("source") != {"source": "local", "path": f"./{PLUGIN_NAME}"}):
        raise ValueError("marketplace catalog must reference the packaged plugin")

    archive = destination / f"{PLUGIN_NAME}-codex-{version}.zip"
    data = io.BytesIO()
    with zipfile.ZipFile(data, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as zipped:
        for name, payload in payloads.items():
            info = zipfile.ZipInfo(name, date_time=ARCHIVE_DATE)
            info.create_system = 3
            info.external_attr = 0o100644 << 16
            info.compress_type = zipfile.ZIP_DEFLATED
            zipped.writestr(info, payload, compress_type=zipfile.ZIP_DEFLATED, compresslevel=9)
    destination.mkdir(parents=True, exist_ok=True)
    # Exclusive creation protects an existing user file or previous release.
    with archive.open("xb") as handle:
        handle.write(data.getvalue())
    if report:
        print(f"archived {archive}")
        print(f"  files {len(payloads)}")
        print(f"  bytes {archive.stat().st_size}")
        print(f"  sha256 {hashlib.sha256(data.getvalue()).hexdigest()}")
    return archive


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--output-dir", type=Path, required=True, help="new or empty local marketplace directory")
    parser.add_argument("--repo-path", type=Path, help="dashboard checkout for this private local installation")
    parser.add_argument("--python-path", default="", help="optional Python executable for the local installation")
    parser.add_argument("--port", type=int, default=8766, help="loopback dashboard port (default: 8766)")
    parser.add_argument("--archive", action="store_true", help="also build a portable ZIP beside the output directory (requires no --repo-path)")
    args = parser.parse_args(argv)
    if args.archive and args.repo_path is not None:
        parser.error("--archive cannot include local checkout settings; omit --repo-path")
    try:
        build(SOURCE_DIR, args.output_dir, repo_path=args.repo_path, python_path=args.python_path, port=args.port)
        if args.archive:
            build_archive(args.output_dir, args.output_dir.resolve().parent)
    except (OSError, ValueError) as exc:
        parser.exit(1, f"error: {exc}\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
