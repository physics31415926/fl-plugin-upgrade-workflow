"""Exercise the local marketplace transaction without changing the user's Codex installation."""
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import shutil
import tempfile
import unittest
from unittest.mock import patch
import zipfile

from scripts.pack_codex_plugin import FILES, SOURCE_DIR, build, build_archive


spec = importlib.util.spec_from_file_location("codex_update", SOURCE_DIR / "update.py")
update = importlib.util.module_from_spec(spec)
spec.loader.exec_module(update)


class CodexUpdateTests(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.root = Path(work.name)
        self.source = build(SOURCE_DIR, self.root / "market", report=False)
        self.current = json.loads((self.source / update.MANIFEST).read_bytes())["version"]
        self.settings = b'{"port": 9182}'
        (self.source / "settings.json").write_bytes(self.settings)
        self.cache = self.root / "cache" / self.current
        shutil.copytree(self.source, self.cache)
        self.next = "9.18.1"
        package = build(SOURCE_DIR, self.root / "release", report=False)
        manifest = package / update.MANIFEST
        value = json.loads(manifest.read_bytes())
        value["version"] = self.next
        manifest.write_text(json.dumps(value), encoding="utf8")
        self.zip = build_archive(package.parent, self.root, report=False).read_bytes()
        self.calls = []
        self.failure = False
        mock = patch.object(update, "codex", self.command)
        mock.start()
        self.addCleanup(mock.stop)

    def command(self, *args):
        if args == ("list", "--marketplace", update.MARKET):
            return {"installed": [{"pluginId": update.PLUGIN, "enabled": True, "version": self.current,
                                   "source": {"source": "local", "path": str(self.source)},
                                   "marketplaceSource": {"sourceType": "local"}}]}
        self.assertEqual(args, ("add", update.PLUGIN))
        version = json.loads((self.source / update.MANIFEST).read_bytes())["version"]
        self.calls.append(version)
        if self.failure and version == self.next:
            raise update.UpdateError("cli")
        target = self.cache.parent / version
        shutil.copytree(self.source, target, dirs_exist_ok=True)
        return {"pluginId": update.PLUGIN, "version": version, "installedPath": str(target)}

    def test_archive_and_active_settings(self):
        self.assertEqual(update.FILES, set(FILES) | {"dashboard.mjs"})
        cache, hashes = update.install(self.zip, self.current, self.next, self.cache)
        self.assertEqual(cache, (self.cache.parent / self.next).resolve())
        self.assertEqual(hashes, {name: hashlib.sha256((cache / name).read_bytes()).hexdigest()
                                  for name in update.FILES})
        self.assertEqual(self.calls, [self.next])
        self.assertEqual((self.source / "settings.json").read_bytes(), self.settings)
        self.assertEqual((self.cache.parent / self.next / "settings.json").read_bytes(), self.settings)

    def test_cli_failure_rolls_back_source_and_reactivates_previous_install(self):
        self.failure = True
        with self.assertRaisesRegex(update.UpdateError, "restored"):
            update.install(self.zip, self.current, self.next, self.cache)
        self.assertEqual(self.calls, [self.next, self.current])
        self.assertEqual((self.source / "settings.json").read_bytes(), self.settings)
        self.assertEqual(json.loads((self.source / update.MANIFEST).read_bytes())["version"], self.current)
        self.assertFalse((self.source.parent / f".{update.NAME}.updating").exists())

    def test_rejects_modified_source_and_invalid_archives_before_activation(self):
        unsafe = io.BytesIO(self.zip)
        with zipfile.ZipFile(unsafe, "a") as z:
            z.writestr("../outside", b"unexpected")
        for blob, version in [(self.zip, self.current), (self.zip, "9.18.2"),
                              (unsafe.getvalue(), self.next), (b"invalid", self.next)]:
            with self.assertRaises(update.UpdateError):
                update.install(blob, self.current, version, self.cache)
        (self.source / "README.md").write_text("custom", encoding="utf8")
        with self.assertRaisesRegex(update.UpdateError, "modified"):
            update.install(self.zip, self.current, self.next, self.cache)
        self.assertEqual(self.calls, [])
        self.assertEqual((self.source / "README.md").read_bytes(), b"custom")
