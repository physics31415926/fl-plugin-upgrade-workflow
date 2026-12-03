#!/usr/bin/env python3
"""Release the Harness and Codex plugins together.

Steps, in order:

1. set both existing plugin manifests and installation examples to one
   version (older checkouts containing only Harness remain supported);
2. build the reproducible Harness tarball and portable Codex marketplace ZIP;
3. with ``--publish``: commit, tag ``dsh-plugin-v<version>``, push, and
   create the GitHub Release with both assets attached (needs ``gh``);
4. with ``--sync``: install the tarball into every local place a Harness
   profile loads the plugin from:
   - ``pnpm add <tarball>`` in ``~/.dsh/fl-plugin-upgrade-workflow`` when it
     depends on the package;
   - copy the plugin files into each ``link:`` directory that a profile's
     ``package.json`` points at for this plugin (the step that was easy to
     forget by hand).

Without ``--publish`` nothing leaves the machine. Run tests first; this
script does not run them. ``--dry-run`` still prepares local files and assets,
but only prints git/gh/pnpm commands. Use ``--output-dir`` to choose artifact
storage; the legacy default remains ``dist/`` in the checkout.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "integrations" / "dsh-plugin"
READMES = [ROOT / "README.md", SOURCE / "README.md"]
VERSION = re.compile(r"^\d+\.\d+\.\d+$")
PACKAGE_FILES = ["index.js", "client.js", "cordis.patch.yml", "icon.svg", "README.md", "package.json"]

sys.path.insert(0, str(ROOT / "scripts"))
from pack_dsh_plugin import build  # noqa: E402
from pack_codex_plugin import FILES as CODEX_FILES, build as build_codex, build_archive  # noqa: E402


def run(argv: list[str], cwd: Path | None = None, dry: bool = False) -> str:
    print("$", " ".join(argv))
    if dry:
        return ""
    done = subprocess.run(argv, cwd=cwd or ROOT, text=True, capture_output=True, encoding="utf-8", errors="replace")
    if done.returncode:
        raise SystemExit(f"command failed ({done.returncode}): {' '.join(argv)}\n{done.stderr or done.stdout}")
    return done.stdout


def write_text(path: Path, text: str) -> None:
    # UTF-8 without a BOM.
    path.write_bytes(text.encode("utf-8"))


def codex_source() -> Path | None:
    """Derive the sibling from SOURCE so fixtures never touch the real checkout."""
    source = SOURCE.parent / "codex-plugin"
    return source if (source / ".codex-plugin" / "plugin.json").is_file() else None


def release_readmes() -> list[Path]:
    readmes = list(READMES)
    codex = codex_source()
    if codex is not None and (codex / "README.md").is_file():
        readmes.append(codex / "README.md")
    return list(dict.fromkeys(readmes))


def set_version(version: str, name: str) -> None:
    packages = [SOURCE / "package.json"]
    codex = codex_source()
    if codex is not None:
        packages.append(codex / ".codex-plugin" / "plugin.json")
    changes = {}
    for package in packages:
        text = package.read_text(encoding="utf-8")
        text, count = re.subn(r'("version":\s*")[^"]+(")', rf"\g<1>{version}\g<2>", text, count=1)
        if count != 1:
            raise SystemExit(f"{package.name} has no version field")
        changes[package] = text
    slug = name.lstrip("@").replace("/", "-")
    pattern = re.compile(re.escape(slug) + r"-\d+\.\d+\.\d+\.tgz")
    zip_pattern = re.compile(r"fl-upgrade-workflow-codex-\d+\.\d+\.\d+\.zip")
    for readme in release_readmes():
        content = readme.read_text(encoding="utf-8")
        updated = pattern.sub(f"{slug}-{version}.tgz", content)
        updated = zip_pattern.sub(f"fl-upgrade-workflow-codex-{version}.zip", updated)
        if updated != content:
            changes[readme] = updated
    # Check every input before modifying either host's manifest.
    for path, text in changes.items():
        write_text(path, text)


def build_assets(destination: Path) -> list[Path]:
    destination.mkdir(parents=True, exist_ok=True)
    assets = [build(SOURCE, destination)]
    codex = codex_source()
    if codex is not None:
        with tempfile.TemporaryDirectory(prefix=".codex-release-", dir=destination) as temporary:
            plugin = build_codex(codex, Path(temporary) / "marketplace", dashboard_source=SOURCE / "index.js")
            assets.append(build_archive(plugin.parent, destination))
    return assets


def release_paths() -> list[str]:
    """Exact source/document paths the release is allowed to stage."""
    paths = [SOURCE / name for name in PACKAGE_FILES]
    paths.extend((SOURCE / "locale").glob("*.json"))
    codex = codex_source()
    if codex is not None:
        paths.extend(codex / name for name in CODEX_FILES)
    paths.extend(release_readmes())
    paths.extend(ROOT / name for name in (
        "scripts/pack_dsh_plugin.py", "scripts/pack_codex_plugin.py", "scripts/release_dsh_plugin.py",
        "tests/test_dsh_plugin_packaging.py", "tests/test_codex_plugin_packaging.py",
        "tests/test_codex_plugin_bridge.cjs", "tests/test_release_dsh_plugin.py",
        "docs/STANDALONE.md", "docs/ARCHITECTURE.md", "docs/DEPLOYMENT.md", "docs/REFERENCE.md",
    ))
    return sorted({path.relative_to(ROOT).as_posix() for path in paths if path.is_file()})


def profile_link_dirs(name: str) -> list[Path]:
    """Directories that a Harness profile links this plugin from."""
    profiles = Path.home() / ".dsh" / "profiles"
    found = []
    for manifest in profiles.glob("*/package.json"):
        try:
            deps = json.loads(manifest.read_text(encoding="utf-8")).get("dependencies") or {}
        except (OSError, ValueError):
            continue
        for spec in deps.values():
            if not isinstance(spec, str) or not spec.startswith("link:"):
                continue
            target = Path(spec[len("link:"):])
            try:
                linked = json.loads((target / "package.json").read_text(encoding="utf-8")).get("name")
            except (OSError, ValueError):
                continue
            # The dependency key may be an old alias; the linked package's own
            # name is what identifies it.
            if linked == name and target.resolve() != SOURCE.resolve():
                found.append(target)
    return found


def sync(tarball: Path, name: str, dry: bool) -> None:
    store = Path.home() / ".dsh" / "fl-plugin-upgrade-workflow"
    manifest = store / "package.json"
    if manifest.exists() and name in (json.loads(manifest.read_text(encoding="utf-8")).get("dependencies") or {}):
        pnpm = shutil.which("pnpm")
        runtime = Path.home() / ".dsh" / "dsh-runtimes" / "dsh-primary-runtime" / "dependencies"
        if pnpm:
            run([pnpm, "add", str(tarball)], cwd=store, dry=dry)
        elif (runtime / "node" / "bin" / "node.exe").exists():
            run([str(runtime / "node" / "bin" / "node.exe"), str(runtime / "pnpm" / "bin" / "pnpm.mjs"), "add", str(tarball)],
                cwd=store, dry=dry)
        else:
            print(f"skip {store}: no pnpm found")
    for target in profile_link_dirs(name):
        print(f"copy plugin files -> {target}")
        if dry:
            continue
        for item in PACKAGE_FILES:
            if (SOURCE / item).exists():
                shutil.copy2(SOURCE / item, target / item)
        if (SOURCE / "locale").is_dir():
            shutil.copytree(SOURCE / "locale", target / "locale", dirs_exist_ok=True)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("version", help="new version, e.g. 0.7.1")
    parser.add_argument("--publish", action="store_true", help="commit, tag, push and create the GitHub Release")
    parser.add_argument("--sync", action="store_true", help="install into the local Harness profile locations")
    parser.add_argument("--dry-run", action="store_true", help="print git/gh/pnpm commands instead of running them")
    parser.add_argument("--output-dir", type=Path, help="artifact directory (default: dist/ in the checkout)")
    args = parser.parse_args(argv)
    if not VERSION.match(args.version):
        raise SystemExit("version must look like 1.2.3")
    name = json.loads((SOURCE / "package.json").read_text(encoding="utf-8"))["name"]
    tag = f"dsh-plugin-v{args.version}"
    allowed = release_paths() if args.publish else []
    if args.publish:
        staged = run(["git", "diff", "--cached", "--name-only", "-z"], dry=args.dry_run)
        unexpected = sorted(set(filter(None, staged.split("\0"))) - set(allowed))
        if unexpected:
            raise SystemExit("release refuses unrelated staged files: " + ", ".join(unexpected))
        if run(["git", "tag", "--list", tag], dry=args.dry_run).strip():
            raise SystemExit(f"tag {tag} already exists")
    set_version(args.version, name)
    try:
        assets = build_assets(args.output_dir.resolve() if args.output_dir is not None else ROOT / "dist")
    except (OSError, ValueError) as exc:
        parser.exit(1, f"cannot build release: {exc}\n")
    if args.publish:
        run(["git", "add", "--", *allowed], dry=args.dry_run)
        status = run(["git", "status", "--porcelain", "--", *allowed], dry=args.dry_run)
        if status.strip() or args.dry_run:
            run(["git", "commit", "-m", f"chore: release FL workbench v{args.version}"], dry=args.dry_run)
        run(["git", "tag", tag], dry=args.dry_run)
        run(["git", "push", "origin", "HEAD", tag], dry=args.dry_run)
        run(["gh", "release", "create", tag, *[str(asset) for asset in assets], "--title", f"FL workbench v{args.version}",
             "--generate-notes"], dry=args.dry_run)
    if args.sync:
        sync(assets[0], name, args.dry_run)
    print("done: " + ", ".join(asset.name for asset in assets))
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
