/**
 * codewatch and an existing core.hooksPath at any scope (system, global, an
 * included file, the command line): detection, the refused global install,
 * the per-repo install that chains an existing hook, and the status cases.
 *
 * Every test runs under isolated(): HOME, GIT_CONFIG_GLOBAL, GIT_CONFIG_SYSTEM
 * and XDG_CONFIG_HOME point at a fresh temp directory, so no real git config
 * is read or written. Scratch repos use the default branch `trunk`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  GLOBAL_MARKER, globalHooksDir, globalStatus, installGlobal, isPlainGlobal, parseHooksPaths, readGlobalHooksPath, readHooksPaths, uninstallGlobal,
} from '../src/codewatch/globalHooks.js';
import { BACKUP_SUFFIX, HOOK_MARKER, installHooks, repoHooksDir, uninstallHooks } from '../src/codewatch/hooks.js';
import { pathWithoutPrism } from './helpers.js';
import { codewatchSetup, codewatchSetupFrom, globalHooksCheck } from '../src/dashboard/setup.js';
import { buildPayload, tildeHome, type DashboardPayload } from '../src/dashboard/payload.js';
import { buildDashboardApi } from '../src/dashboard/api-core.js';
import { needsCount } from '../src/dashboard/needs-you.js';
import { samePath } from '../src/codewatch/result-paths.js';

const tmp = (p: string) => realpathSync(mkdtempSync(join(tmpdir(), `prism-hp-${p}-`)));
const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'prism-cli.ts');
const TSX = import.meta.resolve('tsx');

function exe(dir: string, name: string, body: string): string {
  mkdirSync(dir, { recursive: true });
  const p = join(dir, name);
  writeFileSync(p, `#!/bin/sh\n${body}\n`);
  chmodSync(p, 0o755);
  return p;
}

interface Box { home: string; system: string; global: string; env: NodeJS.ProcessEnv }

const ISOLATED = ['HOME', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'XDG_CONFIG_HOME', 'GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_PARAMETERS', 'GIT_DIR', 'GIT_WORK_TREE'];

/** Runs fn with HOME and the global and system git config in a scratch dir, restoring the environment after. */
async function isolated<T>(fn: (b: Box) => T | Promise<T>): Promise<T> {
  const home = tmp('home');
  const saved = Object.fromEntries(ISOLATED.map((k) => [k, process.env[k]]));
  for (const k of ISOLATED) delete process.env[k];
  const b: Box = { home, system: join(home, 'system-gitconfig'), global: join(home, '.gitconfig'), env: {} };
  writeFileSync(b.system, '');
  writeFileSync(b.global, '[init]\n\tdefaultBranch = trunk\n[user]\n\tname = t\n\temail = t@example.com\n');
  Object.assign(process.env, { HOME: home, GIT_CONFIG_GLOBAL: b.global, GIT_CONFIG_SYSTEM: b.system, XDG_CONFIG_HOME: join(home, '.config') });
  for (const f of [b.system, b.global]) assert.ok(f.startsWith(realpathSync(tmpdir())), 'refusing to run against a real git config');
  b.env = { ...process.env };
  try {
    return await fn(b);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

function git(cwd: string, env: NodeJS.ProcessEnv, ...args: string[]): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

/** A repo under HOME (so the CLI's repo scan finds it) with one commit. */
function repo(b: Box, name = 'r'): string {
  const dir = join(b.home, 'work', name);
  mkdirSync(dir, { recursive: true });
  git(dir, b.env, 'init', '-q', `--template=${tmp('tpl')}`);
  git(dir, b.env, 'commit', '-q', '--allow-empty', '-m', 'init');
  return dir;
}

const setSystem = (b: Box, value: string) => git(b.home, b.env, 'config', '--file', b.system, 'core.hooksPath', value);
const cli = (b: Box, cwd: string, args: string[], extra: NodeJS.ProcessEnv = {}) =>
  spawnSync(process.execPath, ['--import', TSX, CLI, ...args], { cwd, encoding: 'utf8', input: '', env: { ...b.env, ...extra } });

// ------------------------------------------------------------------ detection

test('detection: every core.hooksPath with its scope and origin, across system, global, include and command line', () => isolated((b) => {
  const inc = join(b.home, 'included.gitconfig');
  writeFileSync(inc, '[core]\n\thooksPath = /from/include\n');
  setSystem(b, '/from/system');
  git(b.home, b.env, 'config', '--global', 'include.path', inc);
  const seen = readHooksPaths({ home: b.home });
  assert.deepEqual(seen.entries.map((e) => [e.scope, e.origin, e.value]), [['system', b.system, '/from/system'], ['global', inc, '/from/include']]);
  assert.equal(seen.effective?.value, '/from/include', 'the last value wins');
  assert.ok(seen.entries.every((e) => !e.ours));
  assert.ok(!isPlainGlobal(seen.entries[1], b.home), 'an included value is not the plain global one');

  git(b.home, b.env, 'config', '--global', 'core.hooksPath', '~/.prism/hooks');
  const withOurs = readHooksPaths({ home: b.home });
  assert.equal(withOurs.effective?.dir, globalHooksDir(b.home), '~ is expanded');
  assert.ok(withOurs.effective?.ours);
  assert.ok(isPlainGlobal(withOurs.effective!, b.home));

  // The command line (git -c / GIT_CONFIG_COUNT) is its own scope.
  const cmd = parseHooksPaths('command\0command line:\0/from/cli\0', { home: b.home });
  assert.deepEqual([cmd.effective?.scope, cmd.effective?.origin], ['command', 'command line']);
  // A directory holding our global hooks is ours, wherever it is.
  const copy = join(b.home, 'copy');
  exe(copy, 'pre-commit', GLOBAL_MARKER);
  assert.ok(parseHooksPaths(`system\0file:/etc/gitconfig\0${copy}\0`, { home: b.home }).effective?.ours);
  // An empty value is no value: git uses the repo's hooks.
  assert.equal(parseHooksPaths('global\0file:/x\0\0', { home: b.home }).effective, null);

  const dir = repo(b);
  git(dir, b.env, 'config', 'core.hooksPath', '.husky');
  const inRepo = readHooksPaths({ repo: dir, home: b.home });
  assert.deepEqual([inRepo.effective?.scope, inRepo.effective?.dir], ['local', join(dir, '.husky')], 'a relative value resolves in the repo');
}));

// ------------------------------------------------------------------ global install refusal

test('a system core.hooksPath: the global install refuses, even with --force, and changes nothing', () => isolated((b) => {
  setSystem(b, '/opt/managed-hooks');
  for (const force of [false, true]) {
    const r = installGlobal({ force, home: b.home });
    assert.ok(!r.ok);
    assert.equal(r.forcible, false);
    assert.equal(r.refused, `git hooks on this machine are managed by /opt/managed-hooks (set in ${b.system}, system config); codewatch will not override it`);
  }
  assert.equal(readGlobalHooksPath(), null, 'global core.hooksPath not set');
  assert.ok(!existsSync(globalHooksDir(b.home)), 'no hooks written');
  const s = globalStatus(b.home);
  assert.deepEqual([s.state, s.hooksPath, s.origin, s.scope, s.forcible], ['elsewhere', '/opt/managed-hooks', b.system, 'system', false]);
  assert.doesNotMatch(globalHooksCheck(s).fix, /--force/);
}));

test('an included global value is refused even with --force; a plain global one only with --force', () => isolated((b) => {
  const inc = join(b.home, 'inc.gitconfig');
  writeFileSync(inc, '[core]\n\thooksPath = /opt/included\n');
  git(b.home, b.env, 'config', '--global', 'include.path', inc);
  const r = installGlobal({ force: true, home: b.home });
  assert.ok(!r.ok && !r.forcible && r.managedBy.origin === inc);
  writeFileSync(inc, '');
  git(b.home, b.env, 'config', '--global', 'core.hooksPath', '/opt/team');
  const plain = installGlobal({ home: b.home });
  assert.ok(!plain.ok && plain.forcible, 'refused without --force, but forcible');
  const forced = installGlobal({ force: true, home: b.home });
  assert.ok(forced.ok && forced.chained === '/opt/team', 'the existing --force chaining, global scope only');
  assert.equal(uninstallGlobal({ home: b.home }).config, 'restored');
}));

test('a system value under an existing global install: install refuses; status stays installed', () => isolated((b) => {
  assert.ok(installGlobal({ home: b.home }).ok);
  setSystem(b, '/opt/managed-hooks');
  const r = installGlobal({ home: b.home });
  assert.ok(!r.ok && r.managedBy.scope === 'system', 'never re-asserted over a system value');
  assert.equal(globalStatus(b.home).state, 'installed', 'ours still wins in git today');
}));

test('status (d): our global hooks present, but core.hooksPath reset or replaced', () => isolated((b) => {
  assert.ok(installGlobal({ home: b.home }).ok);
  git(b.home, b.env, 'config', '--global', '--unset', 'core.hooksPath');
  const unset = globalStatus(b.home);
  assert.deepEqual([unset.state, unset.hooksPath], ['inactive', null]);
  assert.equal(globalHooksCheck(unset).detail, 'the global codewatch hooks are no longer active: core.hooksPath is now unset');
  setSystem(b, '/opt/managed-hooks');
  const replaced = globalStatus(b.home);
  assert.deepEqual([replaced.state, replaced.hooksPath], ['inactive', '/opt/managed-hooks']);
  assert.match(globalHooksCheck(replaced).detail, /core\.hooksPath is now \/opt\/managed-hooks \(set in .*system-gitconfig\)/);
}));

test('enable codewatch --global with a system value: refuses, names it, prints the per-repo commands (no TTY)', () => isolated((b) => {
  const dir = repo(b, 'one');
  const spaced = repo(b, "it's here");
  setSystem(b, '/opt/managed-hooks');
  const r = cli(b, b.home, ['enable', 'codewatch', '--global', '--force']);
  assert.ok(r.stderr.includes(`cd '${spaced.replace(/'/g, `'\\''`)}' && prism-cli enable codewatch`), 'a path with a space or quote is shell-quoted');
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /git hooks on this machine are managed by \/opt\/managed-hooks \(set in .*system-gitconfig, system config\); codewatch will not override it/);
  assert.match(r.stderr, /--force does not apply/);
  assert.ok(r.stderr.includes(`cd ${dir} && prism-cli enable codewatch`), r.stderr);
  assert.equal(readGlobalHooksPath(), null);
}));

// ------------------------------------------------------------------ per-repo install

test('per-repo target: the common git dir (shared by worktrees), never a foreign hooksPath; a local one is kept', () => isolated((b) => {
  const dir = repo(b);
  setSystem(b, '/opt/managed-hooks');
  const common = join(dir, '.git', 'hooks');
  assert.equal(repoHooksDir(dir, b.home), common);
  const wt = join(b.home, 'work', 'wt');
  git(dir, b.env, 'worktree', 'add', '-q', '-b', 'feature/wt', wt);
  assert.equal(repoHooksDir(wt, b.home), common, 'a linked worktree shares the main hooks');
  git(dir, b.env, 'config', 'core.hooksPath', '.husky');
  assert.equal(repoHooksDir(dir, b.home), join(dir, '.husky'), "the repo's own local value (husky) is where its hooks run");
}));

test('per-repo install chains an existing pre-push (stdin and exit code), is idempotent, and uninstall restores it', () => isolated((b) => {
  const dir = repo(b);
  const hooks = repoHooksDir(dir, b.home);
  const seen = join(dir, 'seen');
  const team = `printf '%s|%s\\n' "$1" "$2" > '${seen}'; cat >> '${seen}'; exit 4`;
  exe(hooks, 'pre-push', team);
  const original = readFileSync(join(hooks, 'pre-push'), 'utf8');
  installHooks(hooks);
  const first = readFileSync(join(hooks, 'pre-push'), 'utf8');
  assert.ok(first.includes(HOOK_MARKER));
  assert.equal(readFileSync(join(hooks, `pre-push${BACKUP_SUFFIX}`), 'utf8'), original);
  installHooks(hooks);
  assert.equal(readFileSync(join(hooks, 'pre-push'), 'utf8'), first, 'rerun: same hook');
  assert.equal(readFileSync(join(hooks, `pre-push${BACKUP_SUFFIX}`), 'utf8'), original, 'rerun: backup untouched');
  assert.deepEqual(readdirSync(hooks).sort(), ['pre-commit', 'pre-push', `pre-push${BACKUP_SUFFIX}`], 'no stamped second backup');

  const input = 'refs/heads/a 1111 refs/heads/a 0000\nrefs/heads/b 2222 refs/heads/b 0000';
  const r = spawnSync(join(hooks, 'pre-push'), ['origin', 'u'], { cwd: dir, input: input + '\n', encoding: 'utf8', env: { ...b.env, PATH: pathWithoutPrism() } });
  assert.equal(r.status, 4, 'the existing hook runs first and its exit code stops the push');
  assert.equal(readFileSync(seen, 'utf8'), `origin|u\n${input}\n`, 'same args and stdin');
  const none = spawnSync(join(hooks, 'pre-push'), ['origin', 'u'], { cwd: dir, input: '', encoding: 'utf8', env: { ...b.env, PATH: pathWithoutPrism() } });
  assert.equal(none.status, 4);
  assert.equal(readFileSync(seen, 'utf8'), 'origin|u\n', 'empty stdin stays empty');

  uninstallHooks(hooks);
  assert.equal(readFileSync(join(hooks, 'pre-push'), 'utf8'), original, 'uninstall restores the original');
  assert.ok(!existsSync(join(hooks, 'pre-commit')) && !existsSync(join(hooks, `pre-push${BACKUP_SUFFIX}`)));
}));

// ------------------------------------------------------------------ status cases

test('status cases a-e from the effective hooks dir and its origin', () => isolated(async (b) => {
  const dir = repo(b);
  const st = () => codewatchSetup(dir, { global: globalStatus(b.home), home: b.home, pathEnv: '/nonexistent' });
  // (e) nothing anywhere
  const e = await st();
  assert.deepEqual([e.status, e.detail, e.cause], ['missing', 'not installed', undefined]);
  // (a) our global hooks
  assert.ok(installGlobal({ home: b.home }).ok);
  const a = await st();
  assert.deepEqual([a.status, a.global], ['ok', true]);
  // (d) our global hooks reset: core.hooksPath unset
  git(b.home, b.env, 'config', '--global', '--unset', 'core.hooksPath');
  const d = await st();
  assert.deepEqual([d.status, d.cause], ['warn', 'inactive']);
  assert.match(d.detail, /^the global codewatch hooks are no longer active \(core\.hooksPath is now unset\)/);
  assert.match(d.fix, /prism-cli enable codewatch$/);
  uninstallGlobal({ home: b.home });
  // (c) another tool's hooks dir, no repo hooks
  setSystem(b, '/opt/managed-hooks');
  const c = await st();
  assert.deepEqual([c.status, c.cause, c.detail], ['warn', 'managed', 'git hooks are managed by /opt/managed-hooks; install codewatch per repo']);
  assert.match(c.fix, /prism-cli enable codewatch$/);
  assert.equal(c.managed, undefined);
  // (b) and our hooks in the repo's own hooks dir: installed (ok), with the managing dir named, never a warning
  installHooks(repoHooksDir(dir, b.home));
  const bb = await st();
  assert.deepEqual([bb.status, bb.cause, bb.fix, bb.global], ['ok', undefined, '', false]);
  assert.deepEqual(bb.managed, { path: '/opt/managed-hooks', origin: b.system });
  assert.equal(bb.detail, "installed in this repo; runs if the hooks at /opt/managed-hooks call the repo's hooks");
  // no hooksPath: the same repo hooks are ok
  writeFileSync(b.system, '');
  assert.equal((await st()).status, 'ok');
}));

// ------------------------------------------------------------------ end to end

test('end to end: a managed system hooks dir that calls the repo hooks runs codewatch through the chain', () => isolated(async (b) => {
  const work = repo(b, 'e2e');
  const remote = tmp('remote');
  git(remote, b.env, 'init', '-q', '--bare');
  git(work, b.env, 'remote', 'add', 'origin', remote);
  // The managed dir: each hook calls the repo's own hook, then exits 0 (as such tools often do).
  const managed = join(b.home, 'managed-hooks');
  const log = join(b.home, 'log');
  for (const h of ['pre-commit', 'pre-push']) {
    exe(managed, h, `echo "managed ${h}" >> '${log}'\nL="$(git rev-parse --git-common-dir)/hooks/${h}"\nif [ -x "$L" ]; then "$L" "$@" || exit $?; fi\nexit 0`);
  }
  setSystem(b, managed);
  // A fake prism-cli: answers the hooks' probe and records each run with the pushed refs.
  const bin = join(b.home, 'bin');
  exe(bin, 'prism-cli', `case "$*" in *--help*) echo "Usage: prism-cli codewatch $2";; *) echo "prism-cli $*" >> '${log}'; [ "$2" = pre-push ] && sed 's/^/  stdin: /' >> '${log}';; esac; exit 0`);
  const PATH = `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`;
  const env = { ...b.env, PATH };

  // The global install refuses and offers the per-repo install.
  const g = cli(b, b.home, ['enable', 'codewatch', '--global'], { PATH });
  assert.equal(g.status, 1, g.stderr);
  assert.match(g.stderr, /managed by .*managed-hooks \(set in .*system-gitconfig, system config\); codewatch will not override it/);
  assert.ok(g.stderr.includes(`cd ${work} && prism-cli enable codewatch`), g.stderr);

  // The per-repo install (the dashboard's Install in all repos runs the same with --repos).
  const p = cli(b, b.home, ['enable', 'codewatch', '--repos', work], { PATH });
  assert.equal(p.status, 0, p.stdout + p.stderr);
  assert.match(p.stdout, /Installed in 1 repo; 0 skipped; 0 failed/);
  assert.match(p.stdout, /These hooks run only if the hooks there call the repo's own hooks/);
  assert.equal(spawnSync('git', ['-C', work, 'config', '--local', '--get-all', 'core.hooksPath'], { env: b.env }).status, 1, 'no local core.hooksPath');
  const again = cli(b, b.home, ['enable', 'codewatch', '--repos', work], { PATH });
  assert.match(again.stdout, /codewatch hooks already installed/);

  writeFileSync(join(work, 'f.txt'), 'x\n');
  git(work, env, 'add', 'f.txt');
  git(work, env, 'commit', '-q', '-m', 'f');
  git(work, env, 'push', '-q', 'origin', 'HEAD:refs/heads/feature/x');
  const text = readFileSync(log, 'utf8');
  assert.match(text, /managed pre-commit\nprism-cli codewatch pre-commit\n/, text);
  assert.match(text, /managed pre-push\nprism-cli codewatch pre-push --remote origin\n  stdin: HEAD [0-9a-f]{40} refs\/heads\/feature\/x [0-9a-f]{40}\n/, text);
  assert.equal(git(remote, b.env, 'rev-parse', 'refs/heads/feature/x'), git(work, b.env, 'rev-parse', 'HEAD'));

  const status = await codewatchSetup(work, { global: globalStatus(b.home), home: b.home, pathEnv: '/nonexistent' });
  assert.equal(status.status, 'ok');
  assert.match(status.detail, /^installed in this repo; runs if the hooks at .*managed-hooks call the repo's hooks$/);
  // The managed hooks stop calling the repo hooks: codewatch no longer runs, and the status still does not claim it does.
  for (const h of ['pre-commit', 'pre-push']) exe(managed, h, `echo "managed ${h} (no chain)" >> '${log}'\nexit 0`);
  writeFileSync(log, '');
  writeFileSync(join(work, 'g.txt'), 'y\n');
  git(work, env, 'add', 'g.txt');
  git(work, env, 'commit', '-q', '-m', 'g');
  assert.equal(readFileSync(log, 'utf8'), 'managed pre-commit (no chain)\n', 'codewatch did not run');
  const after = await codewatchSetup(work, { global: globalStatus(b.home), home: b.home, pathEnv: '/nonexistent' });
  assert.deepEqual([after.status, after.cause], ['ok', undefined], 'still installed: whether the managed hooks chain is not ours to tell');
  assert.match(after.detail, /runs if the hooks at .*managed-hooks call the repo's hooks/);
}));

// ------------------------------------------------------------------ the dashboard: counts and lists (1.21.22)

test('dashboard: a per-repo install behind a managed dir counts as having codewatch (count, front list, note); a repo with nothing installed is a warning', () => isolated(async (b) => {
  const inst = repo(b, 'installed');
  repo(b, 'bare');
  setSystem(b, '/opt/managed-hooks');
  installHooks(repoHooksDir(inst, b.home));
  const p = await buildPayload({
    cwd: tmp('nowhere'), root: join(b.home, 'work'), home: b.home, pathEnv: '/nonexistent',
    exporter: async () => ({ schema: 'codeburn.export.v2', currency: { code: 'USD' }, summary: [], periods: [], projects: [] }),
    machineDeps: { home: b.home, env: {}, scheduleExists: () => false, schedulerName: () => 'crontab', systemdAvailable: () => false, kirocrewApp: () => null },
    agentHooks: () => ({ rows: [], plugin: { active: false, version: null, outdated: false } }),
  });
  assert.deepEqual(p.overview.counts, { repos: 2, codewatch: 1 }, 'the footer: 2 repos, 1 with codewatch hooks installed');
  assert.deepEqual(p.overview.codewatch.map((r) => [r.name, r.managedNote]), [['installed', "runs if the hooks at /opt/managed-hooks call the repo's hooks"]]);
  const row = (n: string) => p.overview.setup.find((r) => r.name === n)!;
  assert.deepEqual([row('installed').status, row('installed').managed?.path], ['ok', '/opt/managed-hooks']);
  assert.deepEqual([row('bare').status, row('bare').cause], ['warn', 'managed']);
  const repos = p.needsYou.filter((x) => x.tab === 'repos');
  assert.equal(needsCount(repos), 2, 'the bare repo + 1 for the machine banner');
  assert.ok(!repos.some((x) => /installed/.test(x.text) && !/managed by/.test(x.text)), 'the per-repo install is not a warning');
}));

// ------------------------------------------------------------------ Windows-style paths

test('Windows paths: samePath ignores slash direction and case; tildeHome shortens either spelling', () => {
  assert.ok(samePath('C:\\Program Files\\Tool\\hooks', 'c:/program files/tool/hooks/', 'win32'));
  assert.ok(samePath('C:/Users/dev/.prism/hooks', 'c:\\users\\DEV\\.prism\\hooks', 'win32'));
  assert.ok(!samePath('C:\\Program Files\\Tool\\hooks', 'D:\\Program Files\\Tool\\hooks', 'win32'));
  assert.ok(!samePath('/a/B', '/a/b', 'linux'), 'case matters off Windows');
  assert.equal(tildeHome('C:\\Users\\dev\\src\\bplog', 'C:\\Users\\dev', 'win32'), '~\\src\\bplog');
  assert.equal(tildeHome('c:/users/dev/src/bplog', 'C:\\Users\\dev\\', 'win32'), '~/src/bplog');
  assert.equal(tildeHome('C:\\Users\\dev', 'c:/Users/dev', 'win32'), '~');
  assert.equal(tildeHome('C:\\Users\\devx\\a', 'C:\\Users\\dev', 'win32'), 'C:\\Users\\devx\\a', 'a longer name is not under home');
});

test('Windows paths: a system hooksPath like C:\\Program Files\\...\\hooks: installed per repo is ok with the path shown as set; nothing installed is the managed warning', () => {
  const winHooks = 'C:\\Program Files\\Tool\\hooks';
  const g = { state: 'elsewhere' as const, hooksPath: winHooks, dir: null, origin: 'C:/Program Files/Git/etc/gitconfig', scope: 'system', forcible: false };
  const repoDir = tmp('winrepo');
  const own = join(repoDir, '.git', 'hooks');
  mkdirSync(own, { recursive: true });
  const facts = {
    hooksDir: winHooks, reviewer: null, reviewModels: { kiro: null, claude: null }, optedOut: false, localHooksPath: null,
    hooksPath: { value: winHooks, scope: 'system', origin: g.origin }, repoHooksDir: own,
  };
  const c = codewatchSetupFrom(repoDir, facts, g as never, '/nonexistent', tmp('winhome'));
  assert.deepEqual([c.status, c.cause, c.managedBy], ['warn', 'managed', winHooks]);
  installHooks(own);
  const ok = codewatchSetupFrom(repoDir, facts, g as never, '/nonexistent', tmp('winhome'));
  assert.deepEqual([ok.status, ok.managed], ['ok', { path: winHooks, origin: 'C:/Program Files/Git/etc/gitconfig' }]);
  assert.equal(ok.detail, `installed in this repo; runs if the hooks at ${winHooks} call the repo's hooks`);
});

test('dashboard cache: an install shows after Re-check status (/api/recheck), not 30 s later', () => isolated(async (b) => {
  const dir = repo(b, 'cached');
  const usageCache = { current: () => null, get: async () => ({ usage: null, cacheHit: true }), historyRun: () => null };
  const updates = { due: () => false, current: () => ({ installed: '0.0.0', latest: null, publishedAt: null, update: false, checkedAt: null }), get: async () => updates.current() };
  const api = buildDashboardApi({ cwd: dir, root: join(b.home, 'work'), usageCache: usageCache as never, updates: updates as never });
  try {
    const status = (p: unknown) => (p as DashboardPayload).repos.find((r) => r.path === dir)!.setup.status;
    assert.equal(status(await api.getApi['/api/data'](new URL('http://x/api/data'))), 'missing');
    installHooks(repoHooksDir(dir, b.home));
    assert.equal(status(await api.getApi['/api/data'](new URL('http://x/api/data'))), 'missing', 'the cached payload (30 s)');
    assert.equal(status(await api.getApi['/api/recheck'](new URL('http://x/api/recheck'))), 'ok', 'Re-check status rebuilds now');
    assert.equal(status(await api.getApi['/api/data'](new URL('http://x/api/data'))), 'ok', 'and the next load reads the new build');
  } finally { api.shutdown(); }
}));
