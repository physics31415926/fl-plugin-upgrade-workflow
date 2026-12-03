"""Release both hosts from isolated fixtures; no test invokes git or gh."""

import contextlib
import io
import json
import sys
import tarfile
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))

import release_dsh_plugin as release  # noqa: E402

NAME = "@physics31415926/fl-upgrade-workflow"


class ReleaseScriptTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="fl-release-test-")
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.source = self.root / "integrations/dsh-plugin"
        self.codex = self.root / "integrations/codex-plugin"
        self.output = self.root / "outputs"
        self.write(self.source / "package.json", json.dumps({
            "name": NAME, "version": "0.1.0",
            "files": ["index.js", "client.js", "cordis.patch.yml", "icon.svg", "README.md", "locale/*.json"],
            "dsh": {"bundle": {"patch": "./cordis.patch.yml"}},
        }))
        for name, content in {
            "index.js": "export const dashboardBridge = {}\n",
            "client.js": "// Harness client\n", "cordis.patch.yml": "[]\n", "icon.svg": "<svg/>\n",
            "locale/en.json": "{}\n", "locale/zh.json": "{}\n",
        }.items():
            self.write(self.source / name, content)
        self.codex_manifest = self.codex / ".codex-plugin/plugin.json"
        self.write(self.codex_manifest, json.dumps({
            "name": "fl-upgrade-workflow", "version": "0.1.0", "skills": "./skills/", "mcpServers": "./.mcp.json",
        }))
        self.write(self.codex / ".mcp.json", json.dumps({"mcpServers": {
            "fl_upgrade_workflow": {"command": "node", "args": ["./server.mjs"], "cwd": "./"},
        }}))
        for name in release.CODEX_FILES:
            path = self.codex / name
            if not path.exists():
                self.write(path, "# Codex fixture\n" if path.suffix == ".md" else "fixture\n")
        self.readmes = [self.root / "README.md", self.source / "README.md"]
        for readme in (*self.readmes, self.codex / "README.md"):
            self.write(readme, "physics31415926-fl-upgrade-workflow-0.1.0.tgz\nfl-upgrade-workflow-codex-0.1.0.zip\n")
        for name in ("scripts/pack_codex_plugin.py", "scripts/pack_dsh_plugin.py", "scripts/release_dsh_plugin.py",
                     "tests/test_release_dsh_plugin.py", "docs/STANDALONE.md"):
            self.write(self.root / name, "# fixture source\n")
        self.context = contextlib.ExitStack()
        self.addCleanup(self.context.close)
        self.context.enter_context(patch.object(release, "ROOT", self.root))
        self.context.enter_context(patch.object(release, "SOURCE", self.source))
        self.context.enter_context(patch.object(release, "READMES", self.readmes))
        self.context.enter_context(contextlib.redirect_stdout(io.StringIO()))

    def write(self, path, text):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")

    def version(self, path):
        return json.loads(path.read_text(encoding="utf-8"))["version"]

    @staticmethod
    def fake_run(argv, **_kwargs):
        return " M integrations/dsh-plugin/package.json\n" if argv[:3] == ["git", "status", "--porcelain"] else ""

    def test_finds_linked_copies_by_package_name_not_alias(self):
        home = self.root / "home"
        linked, other = home / "plugin-copy", home / "other"
        for path, name in ((linked, NAME), (other, "something-else")):
            self.write(path / "package.json", json.dumps({"name": name}))
        profile = home / ".dsh/profiles/desktop/package.json"
        self.write(profile, json.dumps({"dependencies": {
            "@local/fl-upgrade-workflow": "link:" + linked.as_posix(),
            "other": "link:" + other.as_posix(), "pinned": "1.0.0",
            "self": "link:" + self.source.as_posix(),
        }}))
        with patch.object(release.Path, "home", return_value=home):
            self.assertEqual(release.profile_link_dirs(NAME), [linked])

    def test_set_version_updates_both_manifests_and_all_install_examples(self):
        release.set_version("0.11.0", NAME)
        self.assertEqual(self.version(self.source / "package.json"), "0.11.0")
        self.assertEqual(self.version(self.codex_manifest), "0.11.0")
        for readme in (*self.readmes, self.codex / "README.md"):
            self.assertEqual(readme.read_text(encoding="utf-8"),
                             "physics31415926-fl-upgrade-workflow-0.11.0.tgz\nfl-upgrade-workflow-codex-0.11.0.zip\n")

    def test_harness_only_checkout_keeps_the_original_command_compatible(self):
        self.codex_manifest.unlink()
        self.assertEqual(release.main(["0.11.0", "--output-dir", str(self.output)]), 0)
        self.assertEqual(self.version(self.source / "package.json"), "0.11.0")
        self.assertEqual(len(list(self.output.glob("*.tgz"))), 1)
        self.assertEqual(list(self.output.glob("*.zip")), [])

    def test_invalid_codex_manifest_does_not_partially_bump_harness(self):
        self.write(self.codex_manifest, '{"name": "fl-upgrade-workflow"}')
        with self.assertRaises(SystemExit):
            release.set_version("0.11.0", NAME)
        self.assertEqual(self.version(self.source / "package.json"), "0.1.0")

    def test_publish_attaches_both_actual_packages_to_the_compatible_tag(self):
        with patch.object(release, "run", side_effect=self.fake_run) as commands:
            self.assertEqual(release.main(["0.11.0", "--publish", "--output-dir", str(self.output)]), 0)
        calls = [call.args[0] for call in commands.call_args_list]
        publish, = [argv for argv in calls if argv[:3] == ["gh", "release", "create"]]
        self.assertEqual(publish[3], "dsh-plugin-v0.11.0")
        assets = [Path(value) for value in publish[4:publish.index("--title")]]
        self.assertEqual({asset.suffix for asset in assets}, {".tgz", ".zip"})
        self.assertTrue(all(asset.parent == self.output for asset in assets))
        with tarfile.open(next(asset for asset in assets if asset.suffix == ".tgz")) as packed:
            self.assertEqual(json.load(packed.extractfile("package/package.json"))["version"], "0.11.0")
        with zipfile.ZipFile(next(asset for asset in assets if asset.suffix == ".zip")) as packed:
            self.assertEqual(json.loads(packed.read("fl-upgrade-workflow/.codex-plugin/plugin.json"))["version"], "0.11.0")
            self.assertFalse(any("settings.json" in name for name in packed.namelist()))
            self.assertIn("fl-upgrade-workflow/ui/workbench.html", packed.namelist())
        self.assertIn(["git", "push", "origin", "HEAD", "dsh-plugin-v0.11.0"], calls)
        self.assertFalse((self.root / "dist").exists())

    def test_publish_stages_only_the_explicit_source_and_document_paths(self):
        self.write(self.codex / "settings.json", '{"repoPath": "private-checkout"}')
        self.write(self.codex / "unrelated-notes.txt", "keep this local")
        self.write(self.root / "runs/configured/projects.json", "private runtime state")
        with patch.object(release, "run", side_effect=self.fake_run) as commands:
            release.main(["0.11.0", "--publish", "--output-dir", str(self.output)])
        stage, = [call.args[0] for call in commands.call_args_list if call.args[0][:2] == ["git", "add"]]
        self.assertEqual(stage[2], "--")
        self.assertNotIn("-A", stage)
        for expected in ("integrations/dsh-plugin/index.js", "integrations/codex-plugin/.codex-plugin/plugin.json",
                         "integrations/codex-plugin/ui/workbench.html", "scripts/pack_codex_plugin.py",
                         "scripts/release_dsh_plugin.py", "docs/STANDALONE.md"):
            self.assertIn(expected, stage)
        for unexpected in ("integrations/codex-plugin/settings.json", "integrations/codex-plugin/unrelated-notes.txt",
                           "runs/configured/projects.json", "integrations/dsh-plugin", "integrations/codex-plugin"):
            self.assertNotIn(unexpected, stage)

    def test_publish_refuses_unrelated_preexisting_staged_files_before_local_changes(self):
        with patch.object(release, "run", return_value="unrelated.txt\0") as commands:
            with self.assertRaisesRegex(SystemExit, "unrelated staged"):
                release.main(["0.11.0", "--publish", "--output-dir", str(self.output)])
        self.assertEqual(self.version(self.source / "package.json"), "0.1.0")
        self.assertFalse(self.output.exists())
        self.assertFalse(any(call.args[0][:2] == ["git", "add"] for call in commands.call_args_list))

    def test_publish_refuses_an_existing_tag_before_local_changes(self):
        def commands(argv, **_kwargs):
            return "dsh-plugin-v0.11.0\n" if argv[:3] == ["git", "tag", "--list"] else ""
        with patch.object(release, "run", side_effect=commands):
            with self.assertRaisesRegex(SystemExit, "already exists"):
                release.main(["0.11.0", "--publish", "--output-dir", str(self.output)])
        self.assertEqual(self.version(self.source / "package.json"), "0.1.0")
        self.assertFalse(self.output.exists())

    def test_dry_run_prepares_both_assets_but_executes_no_git_gh_or_pnpm(self):
        with patch.object(release.subprocess, "run") as subprocess_run, contextlib.redirect_stdout(io.StringIO()) as output:
            self.assertEqual(release.main(["0.11.0", "--publish", "--dry-run", "--output-dir", str(self.output)]), 0)
        subprocess_run.assert_not_called()
        self.assertIn("git push origin HEAD dsh-plugin-v0.11.0", output.getvalue())
        self.assertIn("gh release create dsh-plugin-v0.11.0", output.getvalue())
        self.assertEqual(len(list(self.output.glob("*.tgz"))), 1)
        self.assertEqual(len(list(self.output.glob("*.zip"))), 1)

    def test_sync_keeps_using_the_harness_tarball(self):
        with patch.object(release, "sync") as sync:
            release.main(["0.11.0", "--sync", "--output-dir", str(self.output)])
        sync.assert_called_once_with(self.output / "physics31415926-fl-upgrade-workflow-0.11.0.tgz", NAME, False)

    def test_rejects_malformed_version(self):
        with self.assertRaises(SystemExit):
            release.main(["v1"])


if __name__ == "__main__":
    unittest.main()
