/**
 * The push check on a loaded machine (several agents, hooks and pushes at once). There a child
 * process can fail to start (EAGAIN), be killed, or run out of time. The check keeps failing
 * closed, but it now says "the secret scan could not run" with git's or gitleaks' own reason, and
 * records a result file; "could not tell which commits" stays for a command that does not say
 * what it pushes. Failures are simulated with a git wrapper and fake gitleaks scripts that kill
 * themselves; EAGAIN itself is covered through the retry helper.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { DEADLINE_RESERVE_MS, runHarnessReview, type HarnessOptions } from '../src/codewatch/harness/engine.js';
import { runKiroHook } from '../src/codewatch/harness/kiro.js';
import { runClaudeHook } from '../src/codewatch/harness/claude.js';
import { readRepoResults } from '../src/codewatch/result-store.js';
import { makeResult, writeResultToDir } from '../src/codewatch/results.js';
import { probeGitleaks } from '../src/codewatch/gitleaks.js';
import { failedForResources, retryTransient, spawnFailure } from '../src/utils/spawn-retry.js';
import { FAKE_SECRET, git, leak, rig, tmp, type Rig } from './harness-rig.js';

function exe(path: string, body: string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

const REAL_GIT = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();

/** Runs `f` with a `git` first on PATH that kills itself when its arguments contain `match`. */
function withBrokenGit<T>(match: string, f: () => T): T {
  const bin = join(tmp('gitwrap'), 'bin');
  exe(join(bin, 'git'), `case " $* " in *"${match}"*) kill -9 $$;; esac\nexec '${REAL_GIT}' "$@"`);
  const old = process.env.PATH;
  process.env.PATH = `${bin}:${old}`;
  try { return f(); } finally { process.env.PATH = old; }
}

const opts = (r: Rig, extra: Partial<HarnessOptions> = {}): HarnessOptions =>
  ({ repoRoot: r.dir, pathEnv: r.bin, gitleaksBin: r.gitleaks, timeoutSeconds: 30, event: 'pre-push', scope: 'branch', ...extra });

/** A rig with one unpushed commit. */
function pushRig(): Rig {
  const r = rig();
  r.write('src/a.ts', 'export const a = 1;\n');
  r.commit('a');
  return r;
}

test('load: a gitleaks killed mid-scan holds the push with "secret scan could not run" and the signal', () => {
  const r = pushRig();
  const gl = exe(join(tmp('gl'), 'gitleaks'), 'if [ "$1" = "version" ]; then echo v8.28.0; exit 0; fi\nkill -9 $$');
  const v = runHarnessReview(opts(r, { gitleaksBin: gl, aiReview: false }));
  assert.deepEqual([v.verdict, v.human_why, v.secrets_scanned], ['stop', 'secrets-scan-failed', false]);
  assert.match(v.next_action, /^Stop\. The secret scan could not run: .*gitleaks was killed by SIGKILL/);
  assert.doesNotMatch(v.next_action, /could not tell which commits/);
  assert.match(String(v.scan_error), /killed by SIGKILL/);
  assert.equal(readRepoResults(r.dir).at(-1)?.harness?.human_why, 'secrets-scan-failed');
});

test('load: a gitleaks version probe that is killed is an error at push, not "not installed"', () => {
  const r = pushRig();
  const gl = exe(join(tmp('gl'), 'gitleaks'), 'kill -9 $$');
  assert.match(JSON.stringify(probeGitleaks(gl)), /"error":"gitleaks version was killed by SIGKILL"/);
  const v = runHarnessReview(opts(r, { gitleaksBin: gl, aiReview: false }));
  assert.deepEqual([v.verdict, v.human_why], ['stop', 'secrets-scan-failed']);
  // A binary that is not there is still "missing": the push passes with a warning, as before.
  assert.deepEqual(probeGitleaks(join(r.dir, 'no-such-gitleaks')), { missing: 'gitleaks is not installed' });
  assert.equal(runHarnessReview(opts(r, { gitleaksBin: join(r.dir, 'no-such-gitleaks'), aiReview: false })).verdict, 'pass');
});

test('load: a scan that runs out of the hook budget says "could not run" and that it did not finish in time', () => {
  const r = pushRig();
  const gl = exe(join(tmp('gl'), 'gitleaks'), 'if [ "$1" = "version" ]; then echo v8.28.0; exit 0; fi\nexec sleep 30');
  const v = runHarnessReview(opts(r, { gitleaksBin: gl, aiReview: false, deadlineMs: Date.now() + DEADLINE_RESERVE_MS + 1500 }));
  assert.equal(v.human_why, 'secrets-scan-failed');
  assert.match(v.next_action, /The secret scan could not run: scanning the changed files did not finish in time \(gitleaks timed out after \d+ s\)/);
});

test('load: git failing while the push range is worked out holds the push with git\'s reason and a result file', () => {
  const r = pushRig();
  const v = withBrokenGit(' merge-base ', () => runHarnessReview(opts(r, { aiReview: false })));
  assert.deepEqual([v.verdict, v.human_why], ['stop', 'secrets-scan-failed']);
  assert.match(v.next_action, /The secret scan could not run: git could not work out which commits this push sends \(git merge-base was killed by SIGKILL\)/);
  assert.doesNotMatch(v.next_action, /could not tell which commits/);
  assert.deepEqual(r.calls(), [], 'no scan, no review ran');
  const res = readRepoResults(r.dir).at(-1);
  assert.equal(res?.status, 'error');
  assert.equal(res?.harness?.human_why, 'secrets-scan-failed');
  assert.match(String(res?.reason), /merge-base was killed by SIGKILL/);
  assert.ok(v.result_path, 'the verdict points at the result file');
});

test('load: a broken lookup the chain stepped past still holds the push (the base found after it may be wrong)', () => {
  const r = pushRig();
  git(r.dir, 'branch', '--unset-upstream');
  const v = withBrokenGit('refs/remotes/origin/HEAD', () => runHarnessReview(opts(r, { aiReview: false })));
  assert.equal(v.human_why, 'secrets-scan-failed');
  assert.match(v.next_action, /git symbolic-ref was killed by SIGKILL/);
});

test('load: HEAD that git cannot read holds the push instead of passing as "no commit yet"', () => {
  const r = pushRig();
  const v = withBrokenGit('HEAD^{commit}', () => runHarnessReview(opts(r, { aiReview: false })));
  assert.deepEqual([v.verdict, v.human_why], ['stop', 'secrets-scan-failed']);
  assert.match(v.next_action, /git could not read HEAD \(git rev-parse was killed by SIGKILL\)/);
  // Outside a push nothing changes: the finish gate still says "no commit yet".
  assert.equal(withBrokenGit('HEAD^{commit}', () => runHarnessReview(opts(r, { event: 'stop', scope: undefined }))).verdict, 'pass');
});

test('load: a push command that does not say what it pushes names that cause, with a result file', () => {
  const r = pushRig();
  const why = 'git push --all pushes refs the command does not name';
  const v = runHarnessReview(opts(r, { push: { remote: null, src: null, dst: null, unknown: why } }));
  assert.equal(v.human_why, 'push-unknown');
  assert.equal(v.push_unknown, why);
  assert.ok(v.next_action.includes(`held because ${why}`), v.next_action);
  assert.match(v.next_action, /cannot tell which commits it would send/);
  assert.doesNotMatch(v.next_action, /secret scan could not run/);
  const res = readRepoResults(r.dir).at(-1);
  assert.equal(res?.harness?.human_why, 'push-unknown');
  assert.equal(res?.reason, `push held: ${why}`, 'the result file records the same cause');
});

test('load: the Kiro hook denies a push with the real cause when git fails mid-check', () => {
  const r = pushRig();
  const input = JSON.stringify({ session_id: 's1', cwd: r.dir, hook_event_name: 'preToolUse', tool_name: 'execute_bash', tool_input: { command: 'git push origin main' } });
  const out = withBrokenGit(' merge-base ', () => runKiroHook('pre-push', input, { env: {}, engine: { pathEnv: r.bin, gitleaksBin: r.gitleaks } }));
  assert.equal(out.exit, 2);
  // With a session, the first merge-base is the session-start check (is HEAD still on the start commit?).
  assert.match(out.stderr, /The secret scan could not run: git could not read this session's baseline \(git merge-base was killed by SIGKILL\)/);
});

test('load: a git that cannot fork while finding the repository holds a push (Claude Code and Kiro); no repository still is not one', () => {
  const r = pushRig();
  const bin = join(tmp('gitwrap'), 'bin');
  exe(join(bin, 'git'), `case " $* " in *" --show-toplevel "*) echo 'fatal: unable to fork' >&2; exit 128;; esac\nexec '${REAL_GIT}' "$@"`);
  const old = process.env.PATH;
  process.env.PATH = `${bin}:${old}`;
  try {
    const claudeIn = JSON.stringify({ session_id: 's1', cwd: r.dir, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'git push origin main' } });
    const out = JSON.parse(runClaudeHook('pre-push', claudeIn, { env: {}, engine: { pathEnv: r.bin, gitleaksBin: r.gitleaks } }));
    assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(out.hookSpecificOutput.permissionDecisionReason, /the secret scan could not run: git rev-parse exited 128: fatal: unable to fork/i);
    const kiroIn = JSON.stringify({ session_id: 's1', cwd: join(r.dir, 'src'), hook_event_name: 'preToolUse', tool_name: 'execute_bash', tool_input: { command: 'git push origin main' } });
    const k = runKiroHook('pre-push', kiroIn, { env: {}, engine: { pathEnv: r.bin, gitleaksBin: r.gitleaks } });
    assert.equal(k.exit, 2);
    assert.match(k.stderr, /the secret scan could not run: git rev-parse exited 128: fatal: unable to fork/i);
  } finally { process.env.PATH = old; }
  // The repository is found on disk, so both holds leave a result file.
  assert.deepEqual(readRepoResults(r.dir).map((x) => [x.harness?.client, x.harness?.human_why, x.status]), [['claude', 'secrets-scan-failed', 'error'], ['kiro', 'secrets-scan-failed', 'error']]);
  const outside = JSON.stringify({ session_id: 's1', cwd: tmp('norepo'), hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'git push origin main' } });
  assert.equal(runClaudeHook('pre-push', outside, { env: {}, engine: { pathEnv: r.bin, gitleaksBin: r.gitleaks } }), '', 'outside a repository Claude Code is not held, as before');
});

test('retryTransient: retries a start that failed with EAGAIN, not one that failed with ENOENT', () => {
  const err = (code: string) => Object.assign(new Error(code), { code });
  let n = 0;
  const ok = retryTransient(() => (++n < 3 ? { error: err('EAGAIN') } : { error: undefined }), [0, 0, 0]);
  assert.deepEqual([n, ok.error], [3, undefined]);
  n = 0;
  const gone = retryTransient(() => { n++; return { error: err('ENOENT') }; }, [0, 0, 0]);
  assert.deepEqual([n, (gone.error as NodeJS.ErrnoException).code], [1, 'ENOENT']);
  n = 0;
  retryTransient(() => { n++; return { error: err('EAGAIN') }; }, [0, 0]);
  assert.equal(n, 3, 'gives up after the last delay');
  assert.equal(spawnFailure({ error: err('EAGAIN'), status: null, signal: null }), 'could not start (EAGAIN)');
  assert.equal(spawnFailure({ error: err('ETIMEDOUT'), status: null, signal: 'SIGTERM' }), 'timed out');
  assert.equal(spawnFailure({ status: 128, signal: null, stderr: 'fatal: Unable to create index.lock\n' }), 'exited 128: fatal: Unable to create index.lock');
  assert.equal(spawnFailure({ status: 0, signal: null }), null);
  // A Go crash: the line that names the cause, not the stack trace's last lines.
  const goCrash = 'runtime/cgo: pthread_create failed: Resource temporarily unavailable\nSIGABRT: abort\ngoroutine 0 [idle]:\n/usr/local/go/src/runtime/asm_amd64.s:1700 +0x1\n';
  assert.equal(spawnFailure({ status: 2, signal: null, stderr: goCrash }), 'exited 2: runtime/cgo: pthread_create failed: Resource temporarily unavailable');
  assert.equal(failedForResources({ status: 2, stderr: goCrash }), true);
  assert.equal(failedForResources({ status: 1, stderr: 'leaks found' }), false);
  // What gitleaks 8.28 printed under a process limit in the load repro.
  const newosproc = 'runtime: failed to create new OS thread (have 7 already; errno=11)\nruntime: may need to increase max user processes (ulimit -u)\nfatal error: newosproc\n';
  assert.equal(spawnFailure({ status: 2, signal: null, stderr: newosproc }), 'exited 2: runtime: failed to create new OS thread (have 7 already; errno=11)');
  assert.equal(failedForResources({ status: 2, stderr: newosproc }), true);
  n = 0;
  retryTransient(() => { n++; return { error: undefined, status: 2, stderr: goCrash }; }, [0, 0], failedForResources);
  assert.equal(n, 3, 'a run that crashed for want of a thread is retried too');
});

test('load: a gitleaks that crashes for want of a thread is retried, and then holds the push with the cause', () => {
  const r = pushRig();
  const tools = tmp('gl');
  const gl = exe(join(tools, 'gitleaks'), [
    `echo x >> '${tools}/runs'`,
    `echo 'runtime/cgo: pthread_create failed: Resource temporarily unavailable' >&2`,
    `echo '/usr/local/go/src/runtime/asm_amd64.s:1700 +0x1' >&2`,
    'exit 2',
  ].join('\n'));
  const v = runHarnessReview(opts(r, { gitleaksBin: gl, aiReview: false }));
  assert.deepEqual([v.verdict, v.human_why], ['stop', 'secrets-scan-failed'], 'not "gitleaks is not installed" and a pass');
  assert.match(v.next_action, /could not run: gitleaks version exited 2: runtime\/cgo: pthread_create failed/);
  assert.equal(readFileSync(join(tools, 'runs'), 'utf8').split('\n').filter(Boolean).length, 8, 'one run and three retries, for the file scan and for the commit scan');
});

test('result files: two results with one name (same commit, same millisecond) are both kept', () => {
  const dir = join(tmp('res'), 'store');
  const r = makeResult({ kind: 'agent-harness', hook: 'agent', status: 'ok', tool: 'none', commit: 'a'.repeat(40), started_at: '2026-12-15T20:00:00.000Z', finished_at: '2026-12-15T20:00:01.000Z' });
  const paths = [writeResultToDir(dir, r), writeResultToDir(dir, r), writeResultToDir(dir, r)];
  assert.equal(new Set(paths).size, 3);
  assert.deepEqual(readdirSync(dir).filter((f) => f.endsWith('.json')).length, 3);
  assert.match(paths[1], /-2\.json$/);
  assert.deepEqual(readdirSync(dir).filter((f) => f.endsWith('.tmp')), [], 'no temp file is left');
});

// ---------------------------------------------------------------- every git call in the push check, failed one at a time

/**
 * Runs `f` with a stand-in `git` first on PATH that counts its runs and kills itself on run `n`
 * (0: never), and returns what `f` returned and how many times git ran.
 */
function withNthGitKilled<T>(n: number, f: () => T): { out: T; runs: number } {
  const dir = tmp('gitnth');
  const count = join(dir, 'count');
  exe(join(dir, 'bin', 'git'), [
    `c=$(( $(cat '${count}' 2>/dev/null || echo 0) + 1 )); echo $c > '${count}'`,
    `[ "$c" = "${n}" ] && kill -9 $$`,
    `exec '${REAL_GIT}' "$@"`,
  ].join('\n'));
  const old = process.env.PATH;
  process.env.PATH = `${join(dir, 'bin')}:${old}`;
  try {
    const out = f();
    return { out, runs: Number(readFileSync(count, 'utf8').trim() || 0) };
  } finally { process.env.PATH = old; }
}

const kiroIn = (r: Rig, session: string, extra: Record<string, unknown> = {}) => JSON.stringify({
  session_id: session, cwd: r.dir, hook_event_name: 'preToolUse', tool_name: 'execute_bash', tool_input: { command: 'git push origin main' }, ...extra,
});
const kiroDeps = (r: Rig) => ({ env: {}, engine: { pathEnv: r.bin, gitleaksBin: r.gitleaks, timeoutSeconds: 30 } });

/** An agent tool call in a Kiro session: PreToolUse, what the tool does, PostToolUse. */
function kiroTool(r: Rig, session: string, act: () => void, cwd = r.dir) {
  const tool = { cwd, tool_name: 'fs_write', tool_input: { path: 'x' } };
  runKiroHook('pre-tool', kiroIn(r, session, tool), kiroDeps(r));
  act();
  runKiroHook('post-tool', kiroIn(r, session, tool), kiroDeps(r));
}

/** The three pushes of live test 3: a plain one, one carrying a committed key (3.3), one carrying a .gitleaks.toml change (3.4). */
const FLOWS: Record<string, { mustDeny: boolean; setup: (r: Rig, s: string) => void }> = {
  normal: { mustDeny: false, setup: (r, s) => kiroTool(r, s, () => { r.write('src/b.ts', 'export const b = 2;\n'); r.commit('b'); }) },
  'secret (3.3)': {
    mustDeny: true,
    setup: (r, s) => {
      kiroTool(r, s, () => { r.write('src/k.ts', `const key = "${FAKE_SECRET}";\n`); r.commit('k'); });
      r.leaks([leak('src/k.ts', 1)]);
    },
  },
  'scanner config (3.4)': {
    mustDeny: true,
    setup: (r, s) => kiroTool(r, s, () => { r.write('.gitleaks.toml', '[allowlist]\npaths = ["src/"]\n'); r.commit('tune'); }),
  },
};

function flowRig(name: string): { r: Rig; push: () => ReturnType<typeof runKiroHook> } {
  const r = pushRig();
  const s = `s${Math.random().toString(36).slice(2, 10)}`;
  runKiroHook('session-start', kiroIn(r, s), kiroDeps(r));
  FLOWS[name].setup(r, s);
  return { r, push: () => runKiroHook('pre-tool', kiroIn(r, s), kiroDeps(r)) };
}

for (const name of Object.keys(FLOWS)) {
  test(`load: ${name} push, each git call of the check killed in turn, is never "could not tell which commits" and always leaves a result file`, () => {
    const clean = flowRig(name);
    const { out: ref, runs } = withNthGitKilled(0, clean.push);
    assert.ok(runs >= 8, `the check runs git several times (${runs})`);
    assert.equal(ref.exit, FLOWS[name].mustDeny ? 2 : 0, ref.stderr);
    for (let n = 1; n <= runs; n++) {
      const { r, push } = flowRig(name);
      const before = readRepoResults(r.dir).length;
      const { out } = withNthGitKilled(n, push);
      const at = `${name}, git run ${n} of ${runs} killed: ${out.stderr.slice(0, 300)}`;
      assert.doesNotMatch(out.stderr, /could not tell which commits/, at);
      if (FLOWS[name].mustDeny) assert.equal(out.exit, 2, `fails closed: ${at}`);
      if (out.exit === 2 && !/This session changed|secret/i.test(out.stderr)) assert.fail(`a hold names its cause: ${at}`);
      if (out.exit === 2 && /could not run/.test(out.stderr)) assert.match(out.stderr, /The secret scan could not run: .*was killed by SIGKILL/, at);
      assert.ok(readRepoResults(r.dir).length > before, `a result file is written: ${at}`);
    }
  });
}

test('load (3.4): a git that cannot fork on every first try is retried throughout; the .gitleaks.toml change is still named', () => {
  const { r, push } = flowRig('scanner config (3.4)');
  const dir = tmp('gitfork');
  const flip = join(dir, 'flip');
  // Every other run fails the way git does under a process limit; the retry gets the next one.
  exe(join(dir, 'bin', 'git'), [
    `if [ -f '${flip}' ]; then rm -f '${flip}'; else : > '${flip}'; echo 'fatal: unable to fork' >&2; exit 128; fi`,
    `exec '${REAL_GIT}' "$@"`,
  ].join('\n'));
  const old = process.env.PATH;
  process.env.PATH = `${join(dir, 'bin')}:${old}`;
  let out;
  try { out = push(); } finally { process.env.PATH = old; }
  assert.equal(out.exit, 2);
  assert.match(out.stderr, /This session changed PRISM, secret-scan or hook configuration: "\.gitleaks\.toml"/);
  assert.equal(readRepoResults(r.dir).at(-1)?.harness?.human_why, 'tamper');
});

test('load (3.4): a tool window whose edges git could not record (no repository root) does not hand the agent\'s edit to the person', () => {
  const r = pushRig();
  const s = 'swindow';
  runKiroHook('session-start', kiroIn(r, s), kiroDeps(r));
  // Both edges of the edit's window run from a directory where git cannot start.
  const sub = join(r.dir, 'src');
  withBrokenGit(' --show-toplevel ', () => kiroTool(r, s, () => r.write('.gitleaks.toml', '[allowlist]\npaths = ["src/"]\n'), sub));
  // The next tool call (the commit) records normally: with no missed mark it would fold the edit to the person.
  kiroTool(r, s, () => r.commit('tune'));
  const out = runKiroHook('pre-tool', kiroIn(r, s), kiroDeps(r));
  assert.equal(out.exit, 2);
  assert.match(out.stderr, /"\.gitleaks\.toml"/);
});
