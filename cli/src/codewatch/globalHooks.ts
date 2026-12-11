/**
 * Global codewatch hooks: `prism-cli enable codewatch --global`.
 *
 * The hooks live in ~/.prism/hooks/ and `git config --global core.hooksPath`
 * points there, so every existing and future repo is covered with no per-repo
 * step. A global core.hooksPath makes git ignore each repo's own .git/hooks,
 * so these hooks run that repo-local hook themselves, after codewatch, and pass
 * its exit code through.
 *
 * core.hooksPath can also be set by the system config, an included file or
 * the command line. Some tools manage git hooks that way (often at the system
 * level) and reset other values, so the install never overrides a value it did
 * not write: it refuses and points at the per-repo install instead.
 *
 * Every git call here honours HOME, GIT_CONFIG_GLOBAL and GIT_CONFIG_SYSTEM:
 * tests point all three at a scratch directory.
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { run } from '../utils/exec.js';
import { BACKUP_SUFFIX, HOOK_MARKER, MANAGED_HOOKS, OPT_OUT_KEY, type ManagedHook } from './hooks.js';

export const GLOBAL_MARKER = '# prism-codewatch-global';
/** Saved value of the global core.hooksPath that --global replaced. Absent when there was none. */
export const PREVIOUS_FILE = '.previous-hookspath';
/** With --force, the replaced hooks directory, whose hooks are chained after ours. */
export const CHAIN_FILE = '.chain-hookspath';
export { OPT_OUT_KEY, isOptedOut } from './hooks.js';

export function globalHooksDir(home: string = homedir()): string {
  return join(home, '.prism', 'hooks');
}

/** git expands a leading ~ in core.hooksPath; do the same so values compare. */
export function expandHome(p: string, home: string = homedir()): string {
  if (p === '~') return home;
  if (p.startsWith('~/')) return join(home, p.slice(2));
  return p;
}

function samePath(a: string, b: string): boolean {
  const norm = (p: string) => { try { return realpathSync(p); } catch { return resolve(p); } };
  return norm(a) === norm(b);
}

/** One core.hooksPath value as git reads it, with where it is set. */
export interface HooksPathEntry {
  /** system, global, local, worktree or command. */
  scope: string;
  /** The config file it is set in, or 'command line'. */
  origin: string;
  value: string;
  /** The absolute directory it names; null when that depends on a repo (a relative path) or on another user (~user). */
  dir: string | null;
  /** It is our global hooks directory, or a directory holding our global hooks. */
  ours: boolean;
}

export interface HooksPaths {
  /** Every value, in the order git reads them. */
  entries: HooksPathEntry[];
  /** The value git uses (the last one); null when unset or empty (git then uses the repo's own hooks). */
  effective: HooksPathEntry | null;
}

function hasGlobalHooks(dir: string): boolean {
  return MANAGED_HOOKS.some((h) => (readText(join(dir, h)) || '').includes(GLOBAL_MARKER));
}

/** Resolves and classifies one core.hooksPath value; `repo` resolves a relative one. */
export function hooksPathEntry(scope: string, origin: string, value: string, opts: { home?: string; repo?: string } = {}): HooksPathEntry {
  const home = opts.home || homedir();
  const v = expandHome(value, home);
  const dir = v === '' || v.startsWith('~') ? null : isAbsolute(v) ? v : opts.repo ? resolve(opts.repo, v) : null;
  const ours = !!dir && (samePath(dir, globalHooksDir(home)) || hasGlobalHooks(dir));
  return { scope, origin: origin.replace(/^file:/, '').replace(/^command line:$/, 'command line'), value, dir, ours };
}

/** `git config --show-origin --show-scope -z --get-all core.hooksPath` output: scope NUL origin NUL value NUL, repeated. */
export function parseHooksPaths(out: string, opts: { home?: string; repo?: string } = {}): HooksPaths {
  const parts = out.split('\0');
  const entries: HooksPathEntry[] = [];
  for (let i = 0; i + 2 < parts.length; i += 3) entries.push(hooksPathEntry(parts[i], parts[i + 1], parts[i + 2], opts));
  const last = entries[entries.length - 1];
  return { entries, effective: last && last.value !== '' ? last : null };
}

/**
 * Every core.hooksPath git sees, with its origin and scope. With `repo`, as
 * git reads it in that repo (system, global, local, includes); without, from
 * outside any repo (system, global, includes and the command line only).
 */
export function readHooksPaths(opts: { repo?: string; home?: string } = {}): HooksPaths {
  const args = ['config', '--show-origin', '--show-scope', '-z', '--get-all', 'core.hooksPath'];
  // Outside a repo: run in the temp dir and stop git looking above it, so no repo's local config is read.
  const r = opts.repo ? runRaw(['-C', opts.repo, ...args]) : runRaw(['-C', tmpdir(), ...args], { GIT_CEILING_DIRECTORIES: tmpdir(), GIT_DIR: undefined, GIT_WORK_TREE: undefined });
  return r === null ? { entries: [], effective: null } : parseHooksPaths(r, opts);
}

/** git's raw stdout (run() trims it, which would eat a value's trailing space); null when git fails (exit 1: unset). */
function runRaw(args: string[], extraEnv?: Record<string, string | undefined>): string | null {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const [k, v] of Object.entries(extraEnv || {})) { if (v === undefined) delete env[k]; else env[k] = v; }
  const r = spawnSync('git', args, { encoding: 'utf8', env });
  return r.status === 0 ? r.stdout : null;
}

/** A value in the user's own global git config file, the only kind --force may replace (never system, included or command line). */
export function isPlainGlobal(e: HooksPathEntry, home: string = homedir()): boolean {
  if (e.scope !== 'global') return false;
  const xdg = join(process.env.XDG_CONFIG_HOME || join(home, '.config'), 'git', 'config');
  const files = process.env.GIT_CONFIG_GLOBAL ? [process.env.GIT_CONFIG_GLOBAL] : [join(home, '.gitconfig'), xdg];
  return files.some((f) => samePath(expandHome(e.origin, home), expandHome(f, home)));
}

/** "<path> (set in <origin>)": what the warnings name. */
export function describeHooksPath(e: Pick<HooksPathEntry, 'value' | 'origin' | 'scope'>): string {
  return `${e.value} (set in ${e.origin === 'command line' ? 'the command line' : e.origin}, ${e.scope} config)`;
}

export function readGlobalHooksPath(): string | null {
  const r = run('git', ['config', '--global', '--get', 'core.hooksPath']);
  return r.ok && r.stdout ? r.stdout : null;
}

/** True when a core.hooksPath value points at our global hooks directory. */
export function isOurHooksPath(value: string | null, home: string = homedir()): boolean {
  if (!value) return false;
  const v = expandHome(value, home);
  return isAbsolute(v) && samePath(v, globalHooksDir(home));
}

/**
 * Shared shell for both global hooks. Prints, one per line, the hooks to run
 * after ours: the repo-local hook (unless it is a per-repo codewatch hook, in
 * which case the team hook it had backed up), then the hook in the directory
 * --force replaced. Never a file carrying our marker, so nothing runs twice.
 */
function chainPrelude(hook: ManagedHook): string {
  return `HOOK_NAME=${hook}
HOOK_DIR=$(cd "$(dirname "$0")" && pwd)
PRISM_MARKER='${HOOK_MARKER}'
prism_enabled() { [ "$(git config --bool --get ${OPT_OUT_KEY} 2>/dev/null)" != "false" ]; }
prism_chain_targets() {
  GD=$(git rev-parse --git-dir 2>/dev/null) || return 0
  L="$GD/hooks/$HOOK_NAME"
  if [ -f "$L" ] && [ -x "$L" ]; then
    if grep -qF "$PRISM_MARKER" "$L" 2>/dev/null; then
      if [ -x "$L${BACKUP_SUFFIX}" ]; then printf '%s\\n' "$L${BACKUP_SUFFIX}"; fi
    else
      printf '%s\\n' "$L"
    fi
  fi
  if [ -f "$HOOK_DIR/${CHAIN_FILE}" ]; then
    F="$(cat "$HOOK_DIR/${CHAIN_FILE}")/$HOOK_NAME"
    if [ -f "$F" ] && [ -x "$F" ] && ! grep -qF "$PRISM_MARKER" "$F" 2>/dev/null; then printf '%s\\n' "$F"; fi
  fi
}
`;
}

/** Runs each chained hook in turn; the first non-zero exit code is the hook's result. */
function chainRunner(feedStdin: boolean): string {
  const call = feedStdin ? 'prism_feed | "$t" "$@"' : '"$t" "$@"';
  return `TARGETS=$(prism_chain_targets)
set -f
OLDIFS=$IFS
IFS='
'
for t in $TARGETS; do
  IFS=$OLDIFS
  ${call}
  rc=$?
  if [ "$rc" -ne 0 ]; then exit "$rc"; fi
done
exit 0
`;
}

export const GLOBAL_PRE_COMMIT_SCRIPT = `#!/bin/sh
${HOOK_MARKER} -- global pre-commit: secret scan (blocks on a finding), then this repo's own pre-commit.
${GLOBAL_MARKER}
# Managed file. Remove with: prism-cli enable codewatch --global --uninstall
${chainPrelude('pre-commit')}
if prism_enabled; then
  if command -v prism-cli >/dev/null 2>&1 && prism-cli codewatch pre-commit --help 2>/dev/null | grep -q 'codewatch pre-commit'; then
    prism-cli codewatch pre-commit || exit $?
  elif command -v gitleaks >/dev/null 2>&1; then
    set -- protect --staged --redact --no-banner --exit-code=1
    [ -f .gitleaks.toml ] && set -- "$@" --config=.gitleaks.toml
    [ -f .prism/gitleaks-baseline.json ] && set -- "$@" --baseline-path=.prism/gitleaks-baseline.json
    if ! gitleaks "$@"; then
      echo "prism: gitleaks flagged the staged changes; commit blocked." >&2
      exit 1
    fi
    set --
  else
    echo "prism: neither prism-cli nor gitleaks is on PATH; secret scan skipped." >&2
  fi
fi
${chainRunner(false)}`;

export const GLOBAL_PRE_PUSH_SCRIPT = `#!/bin/sh
${HOOK_MARKER} -- global pre-push: report-only review, then this repo's own pre-push (its exit code counts).
${GLOBAL_MARKER}
# Managed file. Remove with: prism-cli enable codewatch --global --uninstall
${chainPrelude('pre-push')}
PRISM_PUSH_INPUT=$(cat)
prism_feed() { if [ -n "$PRISM_PUSH_INPUT" ]; then printf '%s\\n' "$PRISM_PUSH_INPUT"; fi; }
if prism_enabled; then
  if command -v prism-cli >/dev/null 2>&1 && prism-cli codewatch pre-push --help 2>/dev/null | grep -q 'codewatch pre-push'; then
    prism_feed | prism-cli codewatch pre-push --remote "\${1:-}" || true
  else
    echo "prism: prism-cli (with 'codewatch pre-push') is not on PATH; local review skipped (report only)." >&2
  fi
fi
${chainRunner(true)}`;

export const GLOBAL_HOOK_SCRIPTS: Record<ManagedHook, string> = {
  'pre-commit': GLOBAL_PRE_COMMIT_SCRIPT,
  'pre-push': GLOBAL_PRE_PUSH_SCRIPT,
};

export type GlobalInstallResult =
  | { ok: true; dir: string; previous: string | null; chained: string | null; reinstalled: boolean }
  | {
    ok: false; refused: string; current: string;
    /** The value in the way. */
    managedBy: HooksPathEntry;
    /** It is in the user's own global config file, so --force may replace it. */
    forcible: boolean;
  };

/**
 * Points core.hooksPath at ~/.prism/hooks, unless git already sees a value
 * that is not ours at any scope. --force replaces only a value in the user's
 * own global config file (saved, its hooks chained); a system, included or
 * command-line value is never overridden.
 */
export function installGlobal(opts: { force?: boolean; home?: string } = {}): GlobalInstallResult {
  const home = opts.home || homedir();
  const dir = globalHooksDir(home);
  const seen = readHooksPaths({ home });
  const foreign = seen.entries.filter((e) => !e.ours && e.value !== '');
  if (foreign.length) {
    const forcible = foreign.every((e) => isPlainGlobal(e, home));
    if (!opts.force || !forcible) {
      // Name the value git uses when it is not ours; else the one ours overrides.
      const m = seen.effective && !seen.effective.ours ? seen.effective : foreign[foreign.length - 1];
      return {
        ok: false, current: m.value, managedBy: m, forcible,
        refused: `git hooks on this machine are managed by ${describeHooksPath(m)}; codewatch will not override it`,
      };
    }
  }
  const current = readGlobalHooksPath();
  const ours = isOurHooksPath(current, home);
  mkdirSync(dir, { recursive: true });
  let chained: string | null = null;
  if (current && !ours) {
    // --force: remember the old value for uninstall, and chain its hooks.
    writeFileSync(join(dir, PREVIOUS_FILE), current + '\n');
    chained = expandHome(current, home);
    writeFileSync(join(dir, CHAIN_FILE), chained + '\n');
  }
  for (const hook of MANAGED_HOOKS) {
    const p = join(dir, hook);
    writeFileSync(p, GLOBAL_HOOK_SCRIPTS[hook]);
    chmodSync(p, 0o755);
  }
  if (!ours) {
    const set = run('git', ['config', '--global', 'core.hooksPath', dir]);
    if (!set.ok) throw new Error(`git config --global core.hooksPath failed: ${set.stderr}`);
  }
  const prev = readText(join(dir, PREVIOUS_FILE));
  return { ok: true, dir, previous: prev, chained: chained ?? readText(join(dir, CHAIN_FILE)), reinstalled: ours };
}

function readText(p: string): string | null {
  try { return readFileSync(p, 'utf8').trim() || null; } catch { return null; }
}

export interface GlobalUninstallResult {
  /** What happened to core.hooksPath. */
  config: 'restored' | 'unset' | 'left-alone' | 'not-set';
  restoredTo: string | null;
  removed: string[];
}

/** Restores the previous core.hooksPath (or unsets it) and removes our files. Never touches repo-local hooks. */
export function uninstallGlobal(opts: { home?: string } = {}): GlobalUninstallResult {
  const home = opts.home || homedir();
  const dir = globalHooksDir(home);
  const current = readGlobalHooksPath();
  const previous = readText(join(dir, PREVIOUS_FILE));
  let config: GlobalUninstallResult['config'] = 'not-set';
  if (isOurHooksPath(current, home)) {
    if (previous) {
      run('git', ['config', '--global', 'core.hooksPath', previous]);
      config = 'restored';
    } else {
      run('git', ['config', '--global', '--unset', 'core.hooksPath']);
      config = 'unset';
    }
  } else if (current) {
    config = 'left-alone'; // someone pointed it elsewhere since; not ours to change
  }
  const removed: string[] = [];
  if (existsSync(dir)) {
    for (const f of readdirSync(dir)) {
      const p = join(dir, f);
      const text = readText(p) || '';
      if (f === PREVIOUS_FILE || f === CHAIN_FILE || text.includes(GLOBAL_MARKER)) {
        rmSync(p, { force: true });
        removed.push(f);
      }
    }
    try { rmdirSync(dir); } catch { /* not empty: leave other files */ }
  }
  return { config, restoredTo: config === 'restored' ? previous : null, removed };
}

export interface GlobalStatus {
  /**
   * installed: core.hooksPath -> ~/.prism/hooks with both hooks.
   * incomplete: it points there but a hook is missing.
   * elsewhere: git uses another hooks directory (any scope), so the global install would refuse.
   * inactive: ~/.prism/hooks holds our hooks, but core.hooksPath no longer points there (reset or replaced).
   * not-installed: neither.
   */
  state: 'installed' | 'not-installed' | 'elsewhere' | 'incomplete' | 'inactive';
  /** The core.hooksPath git uses outside any repo; null when unset. */
  hooksPath: string | null;
  dir: string;
  /** Where hooksPath is set (a config file or 'command line'), and its scope; null when unset. */
  origin?: string | null;
  scope?: string | null;
  /** elsewhere: the value is in the user's own global config, so --global --force may replace it. */
  forcible?: boolean;
}

/** Computed from git on every call (nothing cached), from outside any repo. */
export function globalStatus(home: string = homedir()): GlobalStatus {
  const dir = globalHooksDir(home);
  const { entries, effective: e } = readHooksPaths({ home });
  const completeIn = (d: string) => MANAGED_HOOKS.every((h) => (readText(join(d, h)) || '').includes(GLOBAL_MARKER));
  const complete = completeIn(dir);
  const base = { hooksPath: e?.value ?? null, dir, origin: e?.origin ?? null, scope: e?.scope ?? null, forcible: false };
  if (e?.ours) return { ...base, state: completeIn(e.dir!) ? 'installed' : 'incomplete' };
  if (complete) return { ...base, state: 'inactive' };
  if (!e) return { ...base, state: 'not-installed' };
  const foreign = entries.filter((x) => !x.ours && x.value !== '');
  return { ...base, state: 'elsewhere', forcible: foreign.every((x) => isPlainGlobal(x, home)) };
}

/** A repo's own core.hooksPath (husky and similar), set in its local config. */
export function repoLocalHooksPath(repo: string): string | null {
  const r = run('git', ['-C', repo, 'config', '--local', '--get', 'core.hooksPath']);
  return r.ok && r.stdout ? r.stdout : null;
}
