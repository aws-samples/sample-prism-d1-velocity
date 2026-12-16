"""setup.onUninstall: remove the steering note the install wrote, and nothing else (app.json runs this).

Kiro Crew runs it from the app's folder through /bin/bash with `set -euo pipefail`, a 120 s limit and a
minimal environment (HOME among it), before it removes the app's files, on `kirocrew app uninstall` and the
App Store's Uninstall; disabling the app does not run it. It runs only for a trusted app.

It removes ~/.kiro/steering/prism-codewatch.md only when the file carries STEERING_MARKER, the line
install_prism_cli.py and prism-cli write. It keeps the file when:
  - it has no marker (the user's own note), or cannot be read;
  - ~/.kiro/hooks/prism-harness.json exists: `prism-cli enable agent-hooks --client kiro --global` installed
    the Kiro hooks, which use the same note (`... --uninstall --global` removes it).
It never fails the uninstall: it prints what it did and always exits 0.
"""
from __future__ import annotations

import os
import sys
from pathlib import Path
from typing import Mapping

sys.path.insert(0, str(Path(__file__).resolve().parent))
from install_prism_cli import STEERING_MARKER, say  # noqa: E402

SHOWN = "~/.kiro/steering/prism-codewatch.md"


def remove_steering(env: Mapping[str, str]) -> str:
    """Removes the note when it is ours; returns removed, missing, user-owned, kept-for-hooks, unreadable or failed."""
    home = Path(env.get("HOME") or os.path.expanduser("~"))
    dest = home / ".kiro" / "steering" / "prism-codewatch.md"
    try:
        have = dest.read_text(encoding="utf-8")
    except FileNotFoundError:
        return "missing"
    except (OSError, ValueError) as e:  # EACCES, EISDIR, ENOTDIR, or not UTF-8 text
        say(f"{SHOWN} cannot be read ({getattr(e, 'strerror', None) or e}); left as it is")
        return "unreadable"
    if STEERING_MARKER not in have:
        say(f"{SHOWN} has no prism-cli marker; left as it is")
        return "user-owned"
    if (home / ".kiro" / "hooks" / "prism-harness.json").exists():
        say(f"{SHOWN} is kept: the global Kiro hooks use it too "
            "(prism-cli enable agent-hooks --client kiro --uninstall --global removes both)")
        return "kept-for-hooks"
    try:
        dest.unlink()
    except FileNotFoundError:
        return "missing"
    except OSError as e:
        say(f"could not remove {SHOWN} ({e.strerror or e}); delete it by hand")
        return "failed"
    say(f"removed the steering note {SHOWN}")
    return "removed"


def main(env: Mapping[str, str] = os.environ) -> int:
    try:
        if remove_steering(env) == "missing":
            say(f"no steering note at {SHOWN}; nothing to remove")
    except Exception as e:  # noqa: BLE001 - an uninstall must never fail on this step
        say(f"could not check {SHOWN} ({e}); left as it is")
    return 0


if __name__ == "__main__":
    sys.exit(main())
