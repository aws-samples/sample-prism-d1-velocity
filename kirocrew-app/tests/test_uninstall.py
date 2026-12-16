"""uninstall.py (setup.onUninstall): removes only our steering note, and always exits 0."""
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

APP = Path(__file__).resolve().parent.parent
SCRIPT = APP / "scripts" / "uninstall.py"
MARKER = "<!-- prism-codewatch steering: installed by prism-cli enable kirocrew -->"


class UninstallTest(unittest.TestCase):
    def setUp(self):
        self.home = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.home, True)
        self.note = self.home / ".kiro" / "steering" / "prism-codewatch.md"

    def put(self, text: str) -> None:
        self.note.parent.mkdir(parents=True, exist_ok=True)
        self.note.write_text(text, encoding="utf-8")

    def run_script(self) -> subprocess.CompletedProcess:
        # The way Kiro Crew runs it: bash with set -euo pipefail, from the app folder, a minimal env.
        env = {"HOME": str(self.home), "PATH": os.environ.get("PATH", "")}
        p = subprocess.run(["/bin/bash", "-c", f"set -euo pipefail\n{sys.executable} scripts/uninstall.py"],
                           cwd=APP, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, timeout=30)
        self.assertEqual(p.returncode, 0, p.stdout)
        self.assertNotIn(str(self.home), p.stdout, "no home path in the output")
        return p

    def test_marker_is_the_installers(self):
        sys.path.insert(0, str(APP / "scripts"))
        import install_prism_cli
        self.assertEqual(install_prism_cli.STEERING_MARKER, MARKER)
        self.assertIn(MARKER, (APP / "steering" / "prism-codewatch.md").read_text(encoding="utf-8"))

    def test_our_note_is_removed_and_nothing_else(self):
        self.put((APP / "steering" / "prism-codewatch.md").read_text(encoding="utf-8"))
        other = self.note.parent / "other.md"
        other.write_text("keep\n", encoding="utf-8")
        p = self.run_script()
        self.assertFalse(self.note.exists())
        self.assertEqual(other.read_text(encoding="utf-8"), "keep\n")
        self.assertIn("removed the steering note ~/.kiro/steering/prism-codewatch.md", p.stdout)

    def test_note_without_marker_is_kept(self):
        self.put("my own note\n")
        p = self.run_script()
        self.assertEqual(self.note.read_text(encoding="utf-8"), "my own note\n")
        self.assertIn("has no prism-cli marker; left as it is", p.stdout)

    def test_missing_note_is_a_no_op(self):
        p = self.run_script()
        self.assertFalse((self.home / ".kiro").exists())
        self.assertIn("nothing to remove", p.stdout)

    def test_kept_while_global_kiro_hooks_use_it(self):
        self.put(f"{MARKER}\nany version\n")
        hooks = self.home / ".kiro" / "hooks"
        hooks.mkdir(parents=True)
        (hooks / "prism-harness.json").write_text("{}", encoding="utf-8")
        p = self.run_script()
        self.assertTrue(self.note.exists())
        self.assertIn("is kept: the global Kiro hooks use it too", p.stdout)

    def test_unreadable_or_unremovable_still_exits_0(self):
        self.note.mkdir(parents=True)  # a folder at the path: never removed
        p = self.run_script()
        self.assertTrue(self.note.is_dir())
        self.assertIn("cannot be read", p.stdout)
        self.note.rmdir()
        self.put(f"{MARKER}\n")
        self.note.parent.chmod(0o555)
        self.addCleanup(self.note.parent.chmod, 0o755)
        p = self.run_script()
        if os.geteuid() != 0:
            self.assertTrue(self.note.exists())
            self.assertIn("could not remove", p.stdout)


if __name__ == "__main__":
    unittest.main()
