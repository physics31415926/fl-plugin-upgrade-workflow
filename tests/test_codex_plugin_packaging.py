"""A Codex install must be self-contained and must never copy runtime state."""

import json
import shutil
import subprocess
import tempfile
import unittest
import zipfile
from pathlib import Path

from scripts.pack_codex_plugin import ARCHIVE_DATE, FILES, MARKETPLACE_NAME, PLUGIN_NAME, build, build_archive


class CodexPackagingTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="codex-pack-test-")
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.source = self.root / "source"
        self.manifest = {
            "name": PLUGIN_NAME,
            "version": "0.11.0",
            "skills": "./skills/",
            "mcpServers": "./.mcp.json",
            "interface": {"composerIcon": "./assets/icon.svg"},
        }
        self.write(".codex-plugin/plugin.json", json.dumps(self.manifest))
        self.write(".mcp.json", json.dumps({"mcpServers": {
            "fl_upgrade_workflow": {"command": "node", "args": ["./server.mjs"], "cwd": "./"},
        }}))
        self.write("server.mjs", "import { dashboardBridge } from './dashboard.mjs'\r\n")
        self.write("update.py", "# local installer\n")
        self.write("skills/fl-upgrade-workbench/SKILL.md", "---\nname: fl-upgrade-workbench\n---\n")
        self.write("README.md", "# Codex workbench\r\n")
        self.write("assets/icon.svg", "<svg xmlns=\"http://www.w3.org/2000/svg\"/>\r\n")
        self.write("ui/workbench.html", "<!doctype html><title>FL workbench</title>\r\n")
        self.shared = self.root / "shared" / "index.js"
        self.shared.parent.mkdir()
        self.shared.write_bytes(b"export const dashboardBridge = {}\r\n")
        (self.shared.parent / "package.json").write_text(json.dumps({"version": self.manifest["version"]}), encoding="utf-8")
        self.checkout = self.root / "checkout"
        (self.checkout / "scripts").mkdir(parents=True)
        (self.checkout / "scripts" / "flflow.py").write_text("# dashboard entry\n", encoding="utf-8")
        (self.checkout / "fl_dashboard").mkdir()

    def write(self, relative, content):
        path = self.source / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content.encode("utf-8"))
        return path

    def pack(self, name="output", **kwargs):
        return build(self.source, self.root / name, dashboard_source=self.shared, report=False, **kwargs)

    def test_portable_package_has_exact_allowlist_and_bundled_dashboard(self):
        for name in ("runs/machine-profiles.json", "projects.json", ".credentials.yaml", "settings.json", "node_modules/extra.js"):
            self.write(name, "private runtime value")
        plugin = self.pack()
        names = {path.relative_to(plugin).as_posix() for path in plugin.rglob("*") if path.is_file()}
        self.assertEqual(names, set(FILES) | {"dashboard.mjs"})
        self.assertEqual((plugin / "dashboard.mjs").read_bytes(), b"export const dashboardBridge = {}\n")
        self.assertNotIn(b"\r\n", (plugin / "server.mjs").read_bytes())
        self.assertFalse((plugin / "settings.json").exists())

    def test_marketplace_resolves_to_the_packaged_plugin(self):
        plugin = self.pack()
        marketplace = json.loads((plugin.parent / ".agents/plugins/marketplace.json").read_text(encoding="utf-8"))
        self.assertEqual(marketplace["name"], MARKETPLACE_NAME)
        entry, = marketplace["plugins"]
        self.assertEqual(entry["name"], PLUGIN_NAME)
        self.assertEqual(entry["source"], {"source": "local", "path": "./" + PLUGIN_NAME})
        self.assertEqual((plugin.parent / entry["source"]["path"]).resolve(), plugin)
        self.assertEqual(entry["policy"], {"installation": "AVAILABLE", "authentication": "ON_INSTALL"})
        self.assertEqual(entry["category"], "Productivity")

    def test_local_install_contains_only_explicit_checkout_settings(self):
        plugin = self.pack(repo_path=self.checkout, port=9991, python_path="python3")
        settings = json.loads((plugin / "settings.json").read_text(encoding="utf-8"))
        self.assertEqual(settings, {"repoPath": str(self.checkout.resolve()), "port": 9991, "pythonPath": "python3"})
        second = self.pack("other-output", repo_path=self.checkout)
        self.assertEqual(json.loads((second / "settings.json").read_text(encoding="utf-8")),
                         {"repoPath": str(self.checkout.resolve()), "port": 8766})

    def test_local_install_requires_a_dashboard_checkout(self):
        with self.assertRaisesRegex(ValueError, "dashboard checkout"):
            self.pack(repo_path=self.root / "absent")
        self.assertFalse((self.root / "output").exists())

    def test_existing_user_files_are_preserved(self):
        output = self.root / "output"
        output.mkdir()
        sentinel = output / "notes.txt"
        sentinel.write_text("keep this", encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "new or empty"):
            self.pack()
        self.assertEqual(sentinel.read_text(encoding="utf-8"), "keep this")
        self.assertEqual(list(output.iterdir()), [sentinel])

    def test_empty_output_is_supported_and_existing_generated_output_is_not_replaced(self):
        (self.root / "output").mkdir()
        plugin = self.pack()
        original = (plugin / "server.mjs").read_bytes()
        self.write("server.mjs", "changed\n")
        with self.assertRaisesRegex(ValueError, "new or empty"):
            self.pack()
        self.assertEqual((plugin / "server.mjs").read_bytes(), original)

    def test_output_inside_source_is_rejected_without_creating_it(self):
        output = self.source / "generated"
        with self.assertRaisesRegex(ValueError, "outside"):
            build(self.source, output, dashboard_source=self.shared, report=False)
        self.assertFalse(output.exists())

    def test_invalid_package_reference_is_rejected_before_any_output(self):
        self.manifest["mcpServers"] = "./../private.json"
        self.write(".codex-plugin/plugin.json", json.dumps(self.manifest))
        with self.assertRaisesRegex(ValueError, "inside"):
            self.pack()
        self.assertFalse((self.root / "output").exists())

    def test_missing_mcp_entry_script_is_rejected_before_any_output(self):
        self.write(".mcp.json", json.dumps({"mcpServers": {
            "fl_upgrade_workflow": {"command": "node", "args": ["./missing.mjs"], "cwd": "./"},
        }}))
        with self.assertRaisesRegex(ValueError, "absent"):
            self.pack()
        self.assertFalse((self.root / "output").exists())

    def test_packaged_mcp_config_starts_the_packaged_entrypoint(self):
        if shutil.which("node") is None:
            self.skipTest("Node.js is unavailable")
        self.write("server.mjs", "import './dashboard.mjs'; process.stdout.write(JSON.stringify({started:true})+'\\n')\n")
        plugin = self.pack()
        mcp = json.loads((plugin / ".mcp.json").read_text(encoding="utf-8"))["mcpServers"]["fl_upgrade_workflow"]
        started = subprocess.run([mcp["command"], *mcp["args"]], cwd=plugin / mcp["cwd"],
                                 text=True, capture_output=True, timeout=10)
        self.assertEqual(started.returncode, 0, started.stderr)
        self.assertEqual(json.loads(started.stdout), {"started": True})

    def test_mcp_configuration_rejects_literal_placeholders_and_escaping_paths(self):
        for args, cwd in ((["${PLUGIN_ROOT}/server.mjs"], "./"), (["../server.mjs"], "./"),
                          (["./server.mjs"], "./../"), (["./server.mjs"], "/tmp")):
            with self.subTest(args=args, cwd=cwd):
                self.write(".mcp.json", json.dumps({"mcpServers": {
                    "fl_upgrade_workflow": {"command": "node", "args": args, "cwd": cwd},
                }}))
                with self.assertRaises(ValueError):
                    self.pack()
                self.assertFalse((self.root / "output").exists())

    def test_packaging_refuses_host_version_drift(self):
        (self.shared.parent / "package.json").write_text(json.dumps({"version": "0.10.0"}), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "versions must match"):
            self.pack()
        self.assertFalse((self.root / "output").exists())

    def test_missing_sources_do_not_leave_a_partial_output(self):
        (self.source / "assets/icon.svg").unlink()
        with self.assertRaisesRegex(ValueError, "missing regular"):
            self.pack()
        self.assertFalse((self.root / "output").exists())

    def test_invalid_local_options_are_not_silently_ignored(self):
        for options in ({"port": 0}, {"port": 65536}, {"port": True}, {"port": 9991}, {"python_path": "python3"}):
            with self.subTest(options=options), self.assertRaises(ValueError):
                self.pack(**options)

    def test_source_symlinks_are_not_copied(self):
        target = self.root / "outside.txt"
        target.write_text("private runtime value", encoding="utf-8")
        linked = self.source / "README.md"
        linked.unlink()
        try:
            linked.symlink_to(target)
        except OSError as exc:
            self.skipTest(f"symlink creation unavailable: {exc}")
        with self.assertRaisesRegex(ValueError, "symlink"):
            self.pack()

    def test_archive_has_a_self_contained_portable_marketplace_layout(self):
        plugin = self.pack()
        archive = build_archive(plugin.parent, self.root / "archives", report=False)
        self.assertEqual(archive.name, f"{PLUGIN_NAME}-codex-{self.manifest['version']}.zip")
        with zipfile.ZipFile(archive) as zipped:
            expected = {f"{PLUGIN_NAME}/{name}" for name in (*FILES, "dashboard.mjs")}
            expected.add(".agents/plugins/marketplace.json")
            self.assertEqual(set(zipped.namelist()), expected)
            self.assertEqual(zipped.namelist(), sorted(expected))
            for name in zipped.namelist():
                self.assertEqual(zipped.read(name), (plugin.parent / name).read_bytes())
            self.assertFalse(any("settings.json" in name for name in zipped.namelist()))
            self.assertNotIn(str(self.root), b"".join(zipped.read(name) for name in zipped.namelist()).decode("utf-8"))
            extracted = self.root / "extracted"
            zipped.extractall(extracted)
        catalog = json.loads((extracted / ".agents/plugins/marketplace.json").read_text(encoding="utf-8"))
        entry, = catalog["plugins"]
        self.assertTrue((extracted / entry["source"]["path"] / ".codex-plugin/plugin.json").is_file())

    def test_archive_bytes_and_metadata_do_not_depend_on_build_paths_or_file_times(self):
        first_plugin = self.pack()
        first = build_archive(first_plugin.parent, self.root / "first-archive", report=False)
        second_plugin = self.pack("second-output")
        (second_plugin / "server.mjs").touch()
        second = build_archive(second_plugin.parent, self.root / "second-archive", report=False)
        self.assertEqual(first.read_bytes(), second.read_bytes())
        with zipfile.ZipFile(first) as zipped:
            self.assertEqual(zipped.comment, b"")
            for info in zipped.infolist():
                self.assertEqual(info.date_time, ARCHIVE_DATE)
                self.assertEqual(info.create_system, 3)
                self.assertEqual(info.external_attr >> 16, 0o100644)
                self.assertEqual(info.extra, b"")
                self.assertEqual(info.comment, b"")

    def test_archive_refuses_private_local_settings(self):
        plugin = self.pack(repo_path=self.checkout)
        destination = self.root / "archives"
        with self.assertRaisesRegex(ValueError, "local checkout settings"):
            build_archive(plugin.parent, destination, report=False)
        self.assertFalse(destination.exists())

    def test_archive_refuses_unexpected_files_and_does_not_create_an_archive(self):
        plugin = self.pack()
        (plugin / "runtime-notes.txt").write_text("private runtime state", encoding="utf-8")
        destination = self.root / "archives"
        with self.assertRaisesRegex(ValueError, "unexpected portable package file"):
            build_archive(plugin.parent, destination, report=False)
        self.assertFalse(destination.exists())

    def test_archive_refuses_a_catalog_that_does_not_install_its_bundled_plugin(self):
        plugin = self.pack()
        catalog = plugin.parent / ".agents/plugins/marketplace.json"
        value = json.loads(catalog.read_text(encoding="utf-8"))
        value["plugins"][0]["source"]["path"] = "./missing-plugin"
        catalog.write_text(json.dumps(value), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "reference the packaged plugin"):
            build_archive(plugin.parent, self.root / "archives", report=False)

    def test_archive_does_not_replace_an_existing_archive(self):
        plugin = self.pack()
        destination = self.root / "archives"
        archive = build_archive(plugin.parent, destination, report=False)
        original = archive.read_bytes()
        with self.assertRaises(FileExistsError):
            build_archive(plugin.parent, destination, report=False)
        self.assertEqual(archive.read_bytes(), original)

    def test_archive_output_cannot_pollute_its_marketplace_input(self):
        plugin = self.pack()
        with self.assertRaisesRegex(ValueError, "outside the marketplace"):
            build_archive(plugin.parent, plugin, report=False)


if __name__ == "__main__":
    unittest.main()
