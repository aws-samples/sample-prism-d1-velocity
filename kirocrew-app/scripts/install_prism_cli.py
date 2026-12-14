"""setup.onInstall: make sure prism-cli MIN_CLI_VERSION or later is installed (app.json runs this).

Kiro Crew runs it from the app's checkout with `set -euo pipefail`, a 300 s limit and a minimal
environment, on a registry install and on every registry update (a local-folder install, such as
`prism-cli enable kirocrew`, does not run it).

  1. Finds prism-cli the way the app does (prism_cli_path.resolve_cli: PATH, nvm, Volta, ...).
     When it reports MIN_CLI_VERSION or later: prints that and does nothing else.
  2. Otherwise checks that `node` on PATH is NODE_MIN or later (prism-cli's engines field).
  3. Runs `npm install -g @prism-d1/cli@^MIN_CLI_VERSION`: the newest release of the same major,
     so a later 1.x fix comes along but a 2.x, which may change what the app talks to, does not.
Never sudo, and it never removes prism-cli. When prism-cli cannot be installed (node missing, not runnable
or older than NODE_MIN, npm failing, EACCES/EPERM or a timeout included) it prints the reason and the
command to run by hand and still exits 0: the app works without prism-cli (the PRISM page shows that
command), so a missing prism-cli must not fail the App Store install. An unexpected error (a bug in this
script) still fails it with a traceback.

Before that it installs the steering note steering/prism-codewatch.md as ~/.kiro/steering/prism-codewatch.md
(install_steering), with the rules of `prism-cli enable kirocrew`: written when missing, replaced only when
the file there carries STEERING_MARKER and differs, never touched when it lacks the marker. A failure there
is reported and never fails the install.
"""
from __future__ import annotations

import os
import shutil
import subprocess
import sys
from pathlib import Path
from typing import List, Mapping, Optional, Tuple

sys.path.insert(0, str(Path(__file__).resolve().parent))
from prism_cli_path import cli_env, launch_spec, resolve_cli  # noqa: E402
from ui_bridge import CLI_SPEC as SPEC, MIN_CLI_TEXT as MIN_TEXT, MIN_CLI_VERSION, UPDATE_CMD as HAND_CMD, version_tuple  # noqa: E402

NODE_MIN = (22, 0, 0)
#: The same marker as cli/src/utils/kirocrew.ts STEERING_MARKER: only a file with it is ours to replace.
STEERING_MARKER = "<!-- prism-codewatch steering: installed by prism-cli enable kirocrew -->"
STEERING_SRC = Path(__file__).resolve().parent.parent / "steering" / "prism-codewatch.md"
VERSION_TIMEOUT_S = 20
#: Well under the 300 s onInstall limit, so a stalled npm ends with our message, not Crew's kill.
NPM_TIMEOUT_S = 240


def say(msg: str) -> None:
    print(f"prism app: {msg}", flush=True)


def run(argv: List[str], env: Mapping[str, str], timeout: int) -> Tuple[int, str]:
    """(exit code, stdout+stderr); 127 when the program is missing, 126 when it cannot run, 124 on a timeout."""
    # Windows needs the .cmd shim (npm, prism-cli) and a cmd.exe launch; a bare
    # name is not resolved to .cmd by CreateProcess.
    exe = shutil.which(argv[0], path=env.get("PATH")) or argv[0]
    args, shell = launch_spec(exe, argv[1:])
    try:
        p = subprocess.run(args, env=dict(env), stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                           stderr=subprocess.STDOUT, text=True, timeout=timeout, shell=shell)
    except FileNotFoundError:
        return 127, f"{argv[0]}: not found"
    except OSError as e:  # PermissionError (no exec bit), ENOEXEC, ...
        return 126, f"{argv[0]}: cannot run it ({e.strerror or e})"
    except subprocess.TimeoutExpired:
        return 124, f"{' '.join(argv)} did not finish in {timeout} s"
    return p.returncode, p.stdout or ""


def cli_version(cli: str, env: Mapping[str, str]) -> Optional[Tuple[int, int, int]]:
    code, out = run([cli, "--version"], cli_env(cli, env), VERSION_TIMEOUT_S)
    return version_tuple(out.strip().splitlines()[-1].strip()) if code == 0 and out.strip() else None


def skip(why: str) -> int:
    """prism-cli could not be installed: says why and how, and lets the app install go on (exit 0)."""
    say(f"{why}\nprism app: prism-cli was not installed; the app installs anyway and its PRISM page shows this command. "
        f"Install prism-cli {MIN_TEXT} or later by hand (no sudo):\n  {HAND_CMD}")
    return 0


def install_steering(env: Mapping[str, str], src: Path = STEERING_SRC) -> str:
    """Installs or updates the steering note; returns what it did: wrote, updated, current, user-owned,
    unreadable (a read error other than a missing file: never written over) or failed."""
    home = env.get("HOME") or os.path.expanduser("~")
    dest = Path(home) / ".kiro" / "steering" / "prism-codewatch.md"
    shown = "~/.kiro/steering/prism-codewatch.md"
    why = lambda e: getattr(e, "strerror", None) or e  # noqa: E731
    try:
        have = dest.read_text(encoding="utf-8")
    except FileNotFoundError:
        have = None
    except (OSError, ValueError) as e:  # EACCES, EISDIR, ENOTDIR, or not UTF-8 text
        say(f"{shown} cannot be read ({why(e)}); left as it is")
        return "unreadable"
    if have is not None and STEERING_MARKER not in have:
        say(f"{shown} exists without the prism-cli marker; left as it is")
        return "user-owned"
    tmp = dest.with_name(f".{dest.name}.tmp-{os.getpid()}")
    try:
        text = src.read_text(encoding="utf-8")
        if have == text:
            return "current"
        dest.parent.mkdir(parents=True, exist_ok=True)
        tmp.write_text(text, encoding="utf-8")
        os.replace(tmp, dest)
    except (OSError, ValueError) as e:
        try:
            tmp.unlink()
        except OSError:
            pass
        say(f"could not write the steering note {shown} ({why(e)}); run: prism-cli enable kirocrew")
        return "failed"
    did = "wrote" if have is None else "updated"
    say(f"{did} the steering note {shown} (agents check codewatch findings before finishing)")
    return did


def main(env: Mapping[str, str] = os.environ) -> int:
    install_steering(env)
    cli, _ = resolve_cli(None, env)
    if cli:
        have = cli_version(cli, env)
        if have and have >= MIN_CLI_VERSION:
            say(f"prism-cli {'.'.join(map(str, have))} at {cli} is {MIN_TEXT} or later; nothing to install")
            return 0
        say(f"prism-cli at {cli} is {'.'.join(map(str, have)) if have else 'of an unknown version'}; the app needs {MIN_TEXT} or later")
    else:
        say(f"prism-cli was not found; the app needs {MIN_TEXT} or later")

    code, out = run(["node", "--version"], env, VERSION_TIMEOUT_S)
    node = version_tuple(out.strip().lstrip("v")) if code == 0 else None
    if not node:
        if code == 126:
            return skip(f"{out.strip()} (prism-cli needs Node.js 22 or later)")
        return skip("node was not found on PATH (prism-cli needs Node.js 22 or later)")
    if node < NODE_MIN:
        return skip(f"node {'.'.join(map(str, node))} is too old: prism-cli needs Node.js 22 or later; update Node.js first")

    say(f"running: {HAND_CMD}")
    code, out = run(["npm", "install", "-g", "--no-fund", "--no-audit", SPEC], env, NPM_TIMEOUT_S)
    if code != 0:
        tail = "\n".join(out.strip().splitlines()[-5:])
        why = "npm could not write to its global folder (permissions)" if "EACCES" in out or "EPERM" in out else f"npm install failed (exit {code})"
        return skip(f"{why}:\n{tail}" if tail else why)

    cli, _ = resolve_cli(None, env)
    have = cli_version(cli, env) if cli else None
    if have and have >= MIN_CLI_VERSION:
        say(f"installed prism-cli {'.'.join(map(str, have))} at {cli}")
    else:
        # npm succeeded, but the copy the app finds first is still old (another install earlier in
        # the search order). The install goes on; the PRISM page says which version it found.
        say(f"npm installed {SPEC}, but the prism-cli the app finds first ({cli or 'none'}) is still older than {MIN_TEXT}; "
            "remove that copy or set cliPath in the app's data/config.json")
    return 0


if __name__ == "__main__":
    sys.exit(main())
