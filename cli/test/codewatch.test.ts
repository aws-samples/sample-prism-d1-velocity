/**
 * Tests for `prism-cli enable codewatch`: reviewer detection and resolution,
 * adapter output parsing (recorded fixtures, no live model calls), the result
 * writer, hook install/uninstall, and the pre-push gate always exiting 0.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { ADAPTERS, detectReviewers, resolveReviewer, extractReviewJson } from '../src/codewatch/reviewers/index.js';
import { gitleaksInstallHint, parseGitleaksReport, runPreCommit } from '../src/codewatch/gitleaks.js';
import { makeResult, readResults, resultFileName, writeResult, RESULTS_DIR, REASON_GITLEAKS_MISSING } from '../src/codewatch/results.js';
import { readRepoResults } from '../src/codewatch/result-store.js';
import { runPrePush, parsePushInput, reviewTarget } from '../src/codewatch/prepush.js';
import { NO_REMOTE_LABEL } from '../src/codewatch/pushbase.js';
import { installHooks, uninstallHooks, retireLegacyCommitMsgHook, ensureResultsIgnored, PRE_PUSH_SCRIPT, PRE_COMMIT_SCRIPT } from '../src/codewatch/hooks.js';
import { pathWithoutPrism } from './helpers.js';

/** System tools for hook scripts, without a real prism-cli. */
const SYS_PATH = pathWithoutPrism();
import { writeEvalConfig, readPrismConfig, resolveReviewModel, modelLabel, reviewModelGitKey } from '../src/codewatch/config.js';
import { chooseModel, CLAUDE_MODEL_ALIASES, listKiroModels, type ModelPromptDeps } from '../src/commands/enable/codewatch.js';
import { listKiroModelsAsync } from '../src/codewatch/reviewer-settings.js';

const FIX = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'review');
const fixture = (name: string) => readFileSync(join(FIX, name), 'utf8');

function tmp(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `prism-sec-${prefix}-`));
}

/** Writes an executable shell script. */
function exe(dir: string, name: string, body: string): string {
  mkdirSync(dir, { recursive: true });
  const p = join(dir, name);
  writeFileSync(p, `#!/bin/sh\n${body}\n`);
  chmodSync(p, 0o755);
  return p;
}

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

/**
 * Repo on branch `work` with an upstream `origin/work` one commit behind,
 * set up without any network push. Template dir is emptied so a global
 * init.templateDir cannot inject hooks into the fixture.
 */
function makeRepo(): { dir: string; head: string; base: string } {
  const dir = tmp('repo');
  const tpl = tmp('tpl');
  process.env.PRISM_RESULTS_DIR = join(tmp('results'), 'store');
  git(dir, 'init', '-q', '-b', 'work', `--template=${tpl}`);
  git(dir, 'config', 'user.email', 't@example.com');
  git(dir, 'config', 'user.name', 'tester');
  git(dir, 'config', 'commit.gpgsign', 'false');
  writeFileSync(join(dir, 'README.md'), '# x\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'init', '--no-verify');
  const base = git(dir, 'rev-parse', 'HEAD');
  git(dir, 'remote', 'add', 'origin', '/nonexistent');
  git(dir, 'update-ref', 'refs/remotes/origin/work', base);
  git(dir, 'branch', '-q', '--set-upstream-to=origin/work');
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'src', 'a.ts'), 'export const a = 1;\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'feat', '--no-verify');
  return { dir, head: git(dir, 'rev-parse', 'HEAD'), base };
}

/** runPrePush shells out to git relative to cwd, like a real hook. */
function inDir<T>(dir: string, fn: () => T): T {
  const prev = process.cwd();
  process.chdir(dir);
  try { return fn(); } finally { process.chdir(prev); }
}

function pushLine(r: { head: string; base: string }): string {
  return `refs/heads/work ${r.head} refs/heads/work ${r.base}\n`;
}

// ---------------------------------------------------------------- detection

test('detectReviewers finds only executables on PATH', () => {
  const a = tmp('patha');
  const b = tmp('pathb');
  exe(a, 'claude', 'exit 0');
  writeFileSync(join(b, 'kiro-cli'), 'not executable');
  assert.deepEqual(detectReviewers(`${a}:${b}`), ['claude']);
  exe(b, 'kiro-cli', 'exit 0');
  assert.deepEqual(detectReviewers(`${a}:${b}`), ['kiro', 'claude']);
  assert.deepEqual(detectReviewers(''), []);
});

test('resolveReviewer: git config overrides team config', () => {
  const c = resolveReviewer({ gitConfigValue: 'claude', prismConfigValue: 'kiro', available: ['kiro', 'claude'] });
  assert.deepEqual([c.id, c.source], ['claude', 'git-config']);
});

test('resolveReviewer: team config used when no override', () => {
  const c = resolveReviewer({ gitConfigValue: null, prismConfigValue: 'kiro', available: ['kiro', 'claude'] });
  assert.deepEqual([c.id, c.source], ['kiro', 'prism-config']);
});

test('resolveReviewer: a Claude Code user on a kiro team does not need kiro-cli', () => {
  const c = resolveReviewer({ gitConfigValue: null, prismConfigValue: 'kiro', available: ['claude'] });
  assert.equal(c.id, 'claude');
  assert.equal(c.source, 'fallback');
  assert.match(c.note || '', /kiro-cli is not on PATH/);
});

test('resolveReviewer: invalid values are ignored with a note; none available gives null', () => {
  const c = resolveReviewer({ gitConfigValue: 'copilot', prismConfigValue: undefined, available: ['kiro'] });
  assert.equal(c.id, 'kiro');
  assert.match(c.note || '', /ignored git config/);
  const n = resolveReviewer({ gitConfigValue: null, prismConfigValue: 'claude', available: [] });
  assert.equal(n.id, null);
  assert.equal(n.source, 'none');
});

// ---------------------------------------------------------------- adapters

test('kiro adapter parses recorded kiro-cli output into the schema', () => {
  const r = ADAPTERS.kiro.parse(fixture('kiro-output.txt'));
  assert.equal(r.findings.length, 1);
  const f = r.findings[0];
  assert.equal(f.severity, 'high');
  assert.equal(f.category, 'security');
  assert.equal(f.file, 'src/lookup.ts');
  assert.equal(f.line, 4);
  assert.match(f.rule, /command injection/);
  assert.equal(r.score, 0.4);
  assert.equal(r.model, null);
});

test('kiro adapter extracts JSON from ANSI, status lines and code fences', () => {
  const r = ADAPTERS.kiro.parse(fixture('kiro-output-noisy.txt'));
  assert.equal(r.findings.length, 1);
  assert.equal(r.findings[0].line, 4);
});

test('kiro adapter rejects output with no review JSON', () => {
  assert.throws(() => ADAPTERS.kiro.parse('I could not read the file {oops}'), /findings/);
});

test('kiro invocation trusts only fs_read and points at the rules file', () => {
  const inv = ADAPTERS.kiro.invocation({ repoRoot: '/r', rulesPath: '.prism/review/rules.md', rulesText: 'R', diffPath: '/t/d.diff', diff: 'D' });
  assert.ok(inv.args.includes('--no-interactive'));
  assert.ok(inv.args.includes('--trust-tools=fs_read'));
  assert.ok(!inv.args.includes('--trust-all-tools'));
  assert.match(inv.args[inv.args.length - 1], /\.prism\/review\/rules\.md.*\/t\/d\.diff/s);
});

test('claude adapter parses the JSON envelope, normalises fields, picks the main model', () => {
  const r = ADAPTERS.claude.parse(fixture('claude-success.json'));
  assert.equal(r.model, 'claude-sonnet-4-5-20250929');
  assert.equal(r.findings.length, 2);
  assert.deepEqual(r.findings[0], {
    severity: 'high', category: 'security', rule: 'Command injection via string concatenation',
    file: 'src/lookup.ts', line: 4, message: 'user is concatenated into an execSync shell command.',
  });
  // category maintainability -> quality; missing rule falls back to the category
  assert.equal(r.findings[1].category, 'quality');
  assert.equal(r.findings[1].rule, 'maintainability');
  assert.equal(r.findings[1].severity, 'low');
});

test('claude adapter surfaces a recorded is_error envelope as an error', () => {
  assert.throws(() => ADAPTERS.claude.parse(fixture('claude-error.json')), /Could not load credentials/);
  assert.throws(() => ADAPTERS.claude.parse('not json'), /not JSON/);
});

test('claude invocation is headless JSON with read-only tools and inline rules', () => {
  const inv = ADAPTERS.claude.invocation({ repoRoot: '/r', rulesPath: 'x', rulesText: 'RULE-TEXT', diffPath: '/t/d', diff: 'DIFF-TEXT' });
  const a = inv.args;
  assert.equal(a[0], '-p');
  assert.equal(a[a.indexOf('--output-format') + 1], 'json');
  assert.equal(a[a.indexOf('--allowed-tools') + 1], 'Read,Grep,Glob');
  const denied = a[a.indexOf('--disallowed-tools') + 1].split(',');
  for (const t of ['Bash', 'Edit', 'Write']) assert.ok(denied.includes(t), t);
  assert.match(inv.input || '', /RULE-TEXT[\s\S]*DIFF-TEXT/);
});

test('extractReviewJson prefers the last valid review object', () => {
  const o = extractReviewJson('example {"findings":[1]} then {"x": "}"} final {"findings":[],"score":1}');
  assert.equal(o.score, 1);
});

// ---------------------------------------------------------------- gitleaks + results

test('parseGitleaksReport maps findings and never carries the secret', () => {
  const findings = parseGitleaksReport(fixture('gitleaks-report.json'));
  assert.equal(findings.length, 2);
  assert.deepEqual(findings.map((f) => [f.rule, f.file, f.line, f.severity, f.category]), [
    ['aws-access-token', 'src/aws.ts', 2, 'high', 'security'],
    ['generic-api-key', 'src/aws.ts', 3, 'high', 'security'],
  ]);
  assert.ok(!JSON.stringify(findings).includes('REDACTED'), 'Match/Secret fields must not be projected');
});

test('writeResult writes an atomic, private, schema-tagged file named by commit and time', () => {
  const dir = tmp('res');
  const r = makeResult({ kind: 'review', hook: 'pre-push', status: 'ok', tool: 'kiro', commit: 'abcdef1234567890', started_at: '2026-11-04T20:20:00.123Z', finished_at: '2026-11-04T20:21:00.000Z' });
  const p = writeResult(dir, r);
  assert.equal(p, join(dir, RESULTS_DIR, 'abcdef123456-20261104T202000123Z-pre-push-review.json'));
  assert.equal(statSync(p).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(join(dir, RESULTS_DIR)), ['abcdef123456-20261104T202000123Z-pre-push-review.json']);
  const back = readResults(dir);
  assert.equal(back.length, 1);
  assert.equal(back[0].schema_version, 1);
  assert.equal(back[0].tool, 'kiro');
});

test('resultFileName cannot escape the results directory', () => {
  const r = makeResult({ kind: 'secrets', hook: 'pre-commit', status: 'ok', tool: 'gitleaks', tree: '../../etc/passwd', started_at: '2026-01-01T00:00:00.000Z', finished_at: '' });
  const name = resultFileName(r);
  assert.ok(!name.includes('/') && !name.includes('..'), name);
  assert.match(name, /^tree-/);
});

test('readResults ignores unparseable and foreign files', () => {
  const dir = tmp('res2');
  mkdirSync(join(dir, RESULTS_DIR), { recursive: true });
  writeFileSync(join(dir, RESULTS_DIR, 'bad.json'), '{');
  writeFileSync(join(dir, RESULTS_DIR, 'other.json'), '{"schema_version":99}');
  assert.deepEqual(readResults(dir), []);
});

test('pre-commit allows the commit and records skipped/gitleaks-missing when gitleaks is absent', () => {
  const repo = makeRepo();
  writeFileSync(join(repo.dir, 'src', 'b.ts'), 'export const b = 2;\n');
  git(repo.dir, 'add', '.');
  const staged = git(repo.dir, 'write-tree');
  const out = inDir(repo.dir, () => runPreCommit(repo.dir, join(tmp('nogl'), 'gitleaks')));
  assert.equal(out.exitCode, 0, 'a missing gitleaks must not block the commit');
  assert.equal(out.result.status, 'skipped');
  assert.equal(out.result.reason, REASON_GITLEAKS_MISSING);
  assert.equal(out.result.tree, staged);
  assert.equal(out.result.branch, 'work');
  const saved = readRepoResults(repo.dir);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].reason, 'gitleaks-missing');
  assert.ok(out.resultPath && out.resultPath.includes('-pre-commit-secrets.json'));
});

test('pre-push does not re-report a commit already recorded as gitleaks-missing', () => {
  const repo = makeRepo();
  const tree = git(repo.dir, 'rev-parse', `${repo.head}^{tree}`);
  writeResult(repo.dir, makeResult({ kind: 'secrets', hook: 'pre-commit', status: 'skipped', reason: REASON_GITLEAKS_MISSING, tool: 'gitleaks', tree, started_at: new Date().toISOString(), finished_at: '' }));
  inDir(repo.dir, () => runPrePush({ repoRoot: repo.dir, stdin: pushLine(repo), remote: 'origin', pathEnv: tmp('empty'), log: () => {} }));
  const skipped = readRepoResults(repo.dir).filter((r) => r.status === 'skipped');
  assert.equal(skipped.length, 1);
  assert.equal(skipped[0].hook, 'pre-commit');
});

test('gitleaks install hint is per platform and never pipes curl into a shell', () => {
  assert.match(gitleaksInstallHint('darwin'), /^brew install gitleaks/);
  assert.match(gitleaksInstallHint('win32'), /^scoop install gitleaks/);
  assert.match(gitleaksInstallHint('linux'), /github\.com\/gitleaks\/gitleaks\/releases/);
  assert.match(gitleaksInstallHint('linux'), /go install github\.com\/zricethezav\/gitleaks\/v8@latest/);
  for (const p of ['darwin', 'win32', 'linux'] as const) assert.doesNotMatch(gitleaksInstallHint(p), /curl|\|\s*(ba|z)?sh/);
});

test('enable codewatch prints the shared install hint when gitleaks is missing', () => {
  const repo = makeRepo();
  const cli = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'prism-cli.ts');
  const bin = tmp('nogl-bin');
  exe(bin, 'claude', 'exit 0');
  // tsx resolved from the CLI package, not from the throwaway repo the command runs in.
  const tsx = import.meta.resolve('tsx');
  const r = spawnSync(process.execPath, ['--import', tsx, cli, 'enable', 'codewatch', '--reviewer', 'claude'],
    { cwd: repo.dir, encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin` } });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes(`Install it: ${gitleaksInstallHint()}`), r.stdout);
  assert.ok(!r.stdout.includes('#installing'), 'generic docs link is gone');
});

// ---------------------------------------------------------------- pre-push always exits 0

test('parsePushInput skips deletions and malformed lines', () => {
  const z = '0'.repeat(40);
  const refs = parsePushInput(`refs/heads/a ${'1'.repeat(40)} refs/heads/a ${z}\n(delete) ${z} refs/heads/b ${'2'.repeat(40)}\ngarbage\n\n`);
  assert.equal(refs.length, 1);
  assert.equal(refs[0].localRef, 'refs/heads/a');
});

test('pre-push exits 0 and records an error when no reviewer is installed', () => {
  const repo = makeRepo();
  const logs: string[] = [];
  const code = inDir(repo.dir, () => runPrePush({ repoRoot: repo.dir, stdin: pushLine(repo), remote: 'origin', pathEnv: tmp('empty'), log: (l) => logs.push(l) }));
  assert.equal(code, 0);
  const review = readRepoResults(repo.dir).find((r) => r.kind === 'review');
  assert.ok(review);
  assert.equal(review.status, 'error');
  assert.equal(review.tool, 'none');
  assert.match(logs.join('\n'), /Push continues/);
});

test('pre-push exits 0 when the reviewer crashes or prints garbage', () => {
  const repo = makeRepo();
  const bin = tmp('bin');
  // Reads its stdin first: a child that exits before the prompt is written fails with EPIPE instead, depending on timing.
  exe(bin, 'claude', 'cat >/dev/null; echo "segfault-ish nonsense"; exit 3');
  writeEvalConfig(repo.dir, { reviewer: 'claude' });
  const code = inDir(repo.dir, () => runPrePush({ repoRoot: repo.dir, stdin: pushLine(repo), remote: 'origin', pathEnv: bin, log: () => {} }));
  assert.equal(code, 0);
  const review = readRepoResults(repo.dir).find((r) => r.kind === 'review');
  assert.equal(review?.status, 'error');
  assert.equal(review?.tool, 'claude');
  assert.match(review?.reason || '', /exit 3/);
});

test('pre-push exits 0 with findings, records commit/branch/upstream, and flags unscanned commits', () => {
  const repo = makeRepo();
  const bin = tmp('bin');
  const fx = join(FIX, 'kiro-output.txt');
  exe(bin, 'kiro-cli', `if [ "$1" = "--version" ]; then echo "kiro-cli 9.9.9"; exit 0; fi\ncat '${fx}'`);
  writeEvalConfig(repo.dir, { reviewer: 'kiro' });
  const code = inDir(repo.dir, () => runPrePush({ repoRoot: repo.dir, stdin: pushLine(repo), remote: 'origin', pathEnv: bin, log: () => {} }));
  assert.equal(code, 0);
  const all = readRepoResults(repo.dir);
  const review = all.find((r) => r.kind === 'review');
  assert.equal(review?.status, 'findings');
  assert.equal(review?.tool, 'kiro');
  assert.equal(review?.tool_version, 'kiro-cli 9.9.9');
  assert.equal(review?.commit, repo.head);
  assert.equal(review?.branch, 'work');
  assert.equal(review?.upstream, 'origin/work');
  assert.equal(review?.base, repo.base);
  assert.equal(review?.findings[0].line, 4);
  // the 'feat' commit was made with --no-verify, so it has no pre-commit scan
  const skipped = all.filter((r) => r.kind === 'secrets' && r.status === 'skipped');
  assert.deepEqual(skipped.map((r) => r.commit), [repo.head]);
});

test('pre-push does not flag a commit whose staged tree was scanned at pre-commit', () => {
  const repo = makeRepo();
  const tree = git(repo.dir, 'rev-parse', `${repo.head}^{tree}`);
  writeResult(repo.dir, makeResult({ kind: 'secrets', hook: 'pre-commit', status: 'ok', tool: 'gitleaks', tree, started_at: new Date().toISOString(), finished_at: '' }));
  inDir(repo.dir, () => runPrePush({ repoRoot: repo.dir, stdin: pushLine(repo), remote: 'origin', pathEnv: tmp('empty'), log: () => {} }));
  assert.equal(readRepoResults(repo.dir).filter((r) => r.status === 'skipped').length, 0);
});

test('pre-push exits 0 on empty or malformed input and outside a repo', () => {
  assert.equal(runPrePush({ repoRoot: tmp('x'), stdin: '', remote: null, log: () => {} }), 0);
  assert.equal(runPrePush({ repoRoot: tmp('x'), stdin: 'a b c d\n', remote: null, log: () => {} }), 0);
});

test('pre-push hook script exits 0 when prism-cli fails or is missing', () => {
  const dir = tmp('hook');
  const hook = exe(dir, 'pre-push', PRE_PUSH_SCRIPT.replace(/^#!\/bin\/sh\n/, ''));
  const failing = tmp('failbin');
  const calls = join(tmp('calls'), 'calls');
  exe(failing, 'prism-cli', `echo "$*" >> '${calls}'; cat >/dev/null; exit 1`);
  // Not '/usr/bin:/bin': a prism-cli installed there would run for real and write review
  // results for the repo the test runs in. Run outside any repo, with a scratch HOME too.
  const sysPath = pathWithoutPrism();
  const cwd = tmp('norepo');
  const home = tmp('hookhome');
  const env = { HOME: home, PRISM_RESULTS_DIR: join(home, 'results'), GIT_CONFIG_GLOBAL: join(home, '.gitconfig'), GIT_CONFIG_NOSYSTEM: '1' };
  assert.notEqual(spawnSync('sh', ['-c', 'command -v prism-cli'], { env: { PATH: sysPath } }).status, 0, 'prism-cli is not reachable on the "missing" PATH');

  const failed = spawnSync(hook, ['origin', 'url'], { cwd, input: 'refs/heads/a 1 refs/heads/a 2\n', encoding: 'utf8', env: { ...env, PATH: `${failing}:${sysPath}` } });
  assert.equal(failed.status, 0, failed.stderr);
  assert.ok(readFileSync(calls, 'utf8').includes('codewatch pre-push'), 'the failing prism-cli ran');

  const missing = spawnSync(hook, ['origin', 'url'], { cwd, input: 'refs/heads/a 1 refs/heads/a 2\n', encoding: 'utf8', env: { ...env, PATH: sysPath } });
  assert.equal(missing.status, 0, missing.stderr);
  assert.match(missing.stderr, /prism-cli .* is not on PATH; local review skipped/);
  assert.ok(!existsSync(join(home, 'results')) && !existsSync(join(home, '.prism')), 'no results written');
});

test('pre-commit hook script blocks when gitleaks (no prism-cli) reports a leak', () => {
  const dir = tmp('hook2');
  const hook = exe(dir, 'pre-commit', PRE_COMMIT_SCRIPT.replace(/^#!\/bin\/sh\n/, ''));
  const bin = tmp('glbin');
  // An older prism-cli without "codewatch pre-commit" must not block the commit.
  exe(bin, 'prism-cli', 'echo "error: unknown command" >&2; exit 1');
  exe(bin, 'gitleaks', 'exit 1');
  const blocked = spawnSync(hook, [], { encoding: 'utf8', cwd: dir, env: { PATH: `${bin}:${SYS_PATH}` } });
  assert.equal(blocked.status, 1);
  exe(bin, 'gitleaks', 'exit 0');
  const clean = spawnSync(hook, [], { encoding: 'utf8', cwd: dir, env: { PATH: `${bin}:${SYS_PATH}` } });
  assert.equal(clean.status, 0);
});

test('per-repo hooks honour git config prism.codewatch false, set in the repo or --global', () => {
  const repo = makeRepo();
  const hooks = join(repo.dir, '.git', 'hooks');
  installHooks(hooks);
  const calls = join(tmp('calls'), 'calls');
  const bin = tmp('optbin');
  exe(bin, 'prism-cli', `echo "$*" >> '${calls}'; cat >/dev/null; exit 1`);
  exe(bin, 'gitleaks', `echo gitleaks >> '${calls}'; exit 1`);
  const globalCfg = join(tmp('gcfg'), 'gitconfig');
  writeFileSync(globalCfg, '');
  const env = { PATH: `${bin}:${SYS_PATH}`, GIT_CONFIG_GLOBAL: globalCfg, GIT_CONFIG_NOSYSTEM: '1' };
  const runHook = (hook: string) => spawnSync(join(hooks, hook), ['origin'], { cwd: repo.dir, encoding: 'utf8', input: pushLine(repo), env });

  assert.equal(runHook('pre-commit').status, 1, 'not opted out: the leak blocks');

  git(repo.dir, 'config', 'prism.codewatch', 'false');
  rmSync(calls, { force: true });
  assert.equal(runHook('pre-commit').status, 0);
  assert.equal(runHook('pre-push').status, 0);
  assert.ok(!existsSync(calls), 'repo opt-out: neither prism-cli nor gitleaks ran');

  git(repo.dir, 'config', '--unset', 'prism.codewatch');
  spawnSync('git', ['config', '--global', 'prism.codewatch', 'false'], { env });
  assert.equal(runHook('pre-commit').status, 0);
  assert.ok(!existsSync(calls), 'global opt-out applies to per-repo hooks too');

  git(repo.dir, 'config', 'prism.codewatch', 'true');
  assert.equal(runHook('pre-commit').status, 1, 'the repo value wins over --global');
});

// ---------------------------------------------------------------- install / uninstall

test('installHooks backs up and chains a foreign hook; uninstall restores it', () => {
  const hooks = tmp('hooks');
  exe(hooks, 'pre-commit', 'echo team-hook');
  installHooks(hooks);
  assert.match(readFileSync(join(hooks, 'pre-commit'), 'utf8'), /prism-cli enable codewatch/);
  assert.equal(readFileSync(join(hooks, 'pre-commit.pre-prism'), 'utf8'), '#!/bin/sh\necho team-hook\n');
  // reinstall must not back up our own hook over the original
  installHooks(hooks);
  assert.equal(readFileSync(join(hooks, 'pre-commit.pre-prism'), 'utf8'), '#!/bin/sh\necho team-hook\n');
  uninstallHooks(hooks);
  assert.equal(readFileSync(join(hooks, 'pre-commit'), 'utf8'), '#!/bin/sh\necho team-hook\n');
  assert.ok(!existsSync(join(hooks, 'pre-commit.pre-prism')));
  assert.ok(!existsSync(join(hooks, 'pre-push')));
});

test('hooks written before the rename are replaced in place, not backed up and chained', () => {
  const hooks = tmp('hooks-old');
  const old = '# prism-cli enable security -- pre-commit secret scan\nexec prism-cli git pre-commit';
  exe(hooks, 'pre-commit', old);
  exe(hooks, 'pre-push', '# prism-cli enable security -- pre-push\nprism-cli git pre-push || true');
  installHooks(hooks);
  assert.ok(!existsSync(join(hooks, 'pre-commit.pre-prism')), 'old-name hook must not become a chained backup');
  assert.ok(!existsSync(join(hooks, 'pre-push.pre-prism')));
  const now = readFileSync(join(hooks, 'pre-commit'), 'utf8');
  assert.match(now, /prism-cli codewatch pre-commit/);
  assert.doesNotMatch(now, /prism-cli git pre-commit/);
  // and uninstall removes an old-name hook outright
  exe(hooks, 'pre-push', '# prism-cli enable security -- pre-push\nprism-cli git pre-push || true');
  uninstallHooks(hooks);
  assert.ok(!existsSync(join(hooks, 'pre-push')));
  assert.ok(!existsSync(join(hooks, 'pre-commit')));
});

test('uninstallHooks leaves a hook it did not install', () => {
  const hooks = tmp('hooks2');
  exe(hooks, 'pre-push', 'echo theirs');
  const changes = uninstallHooks(hooks);
  assert.ok(existsSync(join(hooks, 'pre-push')));
  assert.match(changes.find((c) => c.hook === 'pre-push')!.action, /left alone/);
});

test('retireLegacyCommitMsgHook removes only the PRISM trailer hook and restores its backup', () => {
  const hooks = tmp('hooks3');
  exe(hooks, 'prepare-commit-msg', '# adds AI-Origin trailers');
  exe(hooks, 'prepare-commit-msg.pre-prism', 'echo original');
  assert.ok(retireLegacyCommitMsgHook(hooks));
  assert.match(readFileSync(join(hooks, 'prepare-commit-msg'), 'utf8'), /echo original/);
  assert.equal(retireLegacyCommitMsgHook(hooks), null, 'a non-PRISM hook is not touched');
});

test('ensureResultsIgnored is idempotent and config merge keeps other keys', () => {
  const dir = tmp('gi');
  writeFileSync(join(dir, '.gitignore'), 'node_modules');
  assert.equal(ensureResultsIgnored(dir), true);
  assert.equal(ensureResultsIgnored(dir), false);
  assert.equal(readFileSync(join(dir, '.gitignore'), 'utf8'), 'node_modules\n# prism-cli local gate results (per developer, not shared)\n.prism/results/\n');
  mkdirSync(join(dir, '.prism'));
  writeFileSync(join(dir, '.prism', 'config.json'), '{"team_id":"t1"}');
  writeEvalConfig(dir, { reviewer: 'kiro' });
  assert.deepEqual(readPrismConfig(dir), { team_id: 't1', eval: { reviewer: 'kiro' } });
  rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------- review model

/** Runs `prism-cli enable codewatch ...` in cwd with a scratch global git config. */
function enableCli(cwd: string, args: string[], home: string, bin: string) {
  const cli = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'prism-cli.ts');
  return spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), cli, 'enable', 'codewatch', ...args], {
    cwd, encoding: 'utf8',
    env: { ...process.env, HOME: home, GIT_CONFIG_GLOBAL: join(home, '.gitconfig'), PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin` },
  });
}

test('resolveReviewModel: repo eval.model, then git config prism.<tool>Model, then the reviewer default', () => {
  const r = (o: Partial<Parameters<typeof resolveReviewModel>[0]>) => resolveReviewModel({ reviewer: 'kiro', prismConfigValue: undefined, gitConfigValue: null, ...o });
  assert.deepEqual(r({ prismConfigValue: 'model-a', gitConfigValue: 'model-b' }), { model: 'model-a', source: 'prism-config', note: null });
  assert.deepEqual(r({ gitConfigValue: 'model-b' }), { model: 'model-b', source: 'git-config', note: null });
  assert.deepEqual(r({}), { model: null, source: 'default', note: null });
  // auto/default in the repo is the team's explicit choice: it beats the global default
  assert.deepEqual(r({ prismConfigValue: 'auto', gitConfigValue: 'model-b' }), { model: null, source: 'prism-config', note: null });
  const bad = r({ prismConfigValue: 'bad id;', gitConfigValue: 'model-b' });
  assert.equal(bad.model, 'model-b');
  assert.match(bad.note || '', /ignored eval.model/);
  const dash = r({ prismConfigValue: '--dangerous-flag', gitConfigValue: '-x' });
  assert.equal(dash.model, null, 'a leading - is never passed on');
  assert.match(dash.note || '', /ignored eval.model.*ignored git config prism.kiroModel/);
  assert.equal(r({ prismConfigValue: 'a-' + 'b'.repeat(98) }).model?.length, 100);
  assert.equal(r({ prismConfigValue: 'a'.repeat(101) }).model, null);
  // eval.model belongs to eval.reviewer: never passed to the other tool
  assert.deepEqual(r({ prismConfigValue: 'sonnet', prismConfigReviewer: 'claude' }),
    { model: null, source: 'default', note: 'model sonnet was set for claude; using kiro default' });
  assert.deepEqual(r({ prismConfigValue: 'sonnet', prismConfigReviewer: 'claude', gitConfigValue: 'model-k' }),
    { model: 'model-k', source: 'git-config', note: 'model sonnet was set for claude; using kiro model model-k from git config prism.kiroModel' });
  assert.deepEqual(r({ prismConfigValue: 'model-a', prismConfigReviewer: 'kiro' }).model, 'model-a');
  assert.equal(r({ prismConfigValue: 'model-a' }).model, 'model-a', 'no eval.reviewer: nothing to compare');
  assert.equal(r({ reviewer: null, gitConfigValue: 'model-b' }).model, null);
  assert.equal(reviewModelGitKey('claude'), 'prism.claudeModel');
  assert.equal(modelLabel('kiro', null), 'auto');
  assert.equal(modelLabel('claude', null), 'default');
  assert.equal(modelLabel('claude', 'opus'), 'opus');
});

test('chooseModel: flag, interactive list per reviewer, and no prompt without a terminal', async () => {
  const deps = (answers: string[], over: Partial<ModelPromptDeps> = {}) => {
    const printed: string[] = [];
    const d: ModelPromptDeps = { tty: true, ask: async () => answers.shift() ?? '', print: (l) => printed.push(l), listKiroModels: () => ['model-a', 'model-b'], ...over };
    return { d, printed };
  };
  assert.deepEqual(await chooseModel('model-x', 'kiro', deps([]).d), { write: true, model: 'model-x', how: '--model flag' });
  assert.deepEqual(await chooseModel('default', 'claude', deps([]).d), { write: true, model: null, how: '--model flag' });
  await assert.rejects(chooseModel('no spaces allowed', 'kiro', deps([]).d), /must match/);
  assert.deepEqual(await chooseModel(undefined, 'kiro', deps([], { tty: false }).d), { write: false, how: 'not asked' });

  const k = deps(['3']);
  assert.deepEqual(await chooseModel(undefined, 'kiro', k.d), { write: true, model: 'model-b', how: 'chosen at the prompt' });
  assert.deepEqual(k.printed.slice(1), ['  1) default (recommended): auto', '  2) model-a', '  3) model-b', '  4) other (type an id)']);
  // kiro-cli could not list its models: default and other only
  const none = deps(['2', 'model-z'], { listKiroModels: () => null });
  assert.deepEqual(await chooseModel(undefined, 'kiro', none.d), { write: true, model: 'model-z', how: 'chosen at the prompt' });
  assert.equal(none.printed.length, 3);

  const c = deps(['1']);
  assert.deepEqual(await chooseModel(undefined, 'claude', c.d), { write: true, model: null, how: 'chosen at the prompt' });
  assert.deepEqual(c.printed.slice(2, 5), CLAUDE_MODEL_ALIASES.map((m, i) => `  ${i + 2}) ${m}`));
  assert.deepEqual(await chooseModel(undefined, 'claude', deps([''], { existing: 'opus' }).d), { write: false, how: 'kept at the prompt' });
  await assert.rejects(chooseModel(undefined, 'claude', deps(['9']).d), /no choice 9/);
});

test('listKiroModels reads kiro-cli --list-models JSON and drops auto', () => {
  const bin = tmp('lm-bin');
  const k = exe(bin, 'kiro-cli', `echo '{"models":[{"model_id":"auto"},{"model_id":"model-a"},{"model_id":"bad id"}]}'`);
  assert.deepEqual(listKiroModels(k), ['model-a']);
  assert.equal(listKiroModels(exe(bin, 'broken', 'exit 1')), null);
});

test('listKiroModelsAsync reads the same JSON without blocking', async () => {
  const bin = tmp('lm-async-bin');
  const k = exe(bin, 'kiro-cli', `echo '{"models":[{"model_id":"auto"},{"model_id":"model-a"}]}'`);
  assert.deepEqual(await listKiroModelsAsync(k), ['model-a']);
  assert.equal(await listKiroModelsAsync(exe(bin, 'broken', 'exit 1')), null);
});

test('enable codewatch --model writes eval.model and keeps other keys; invalid writes nothing; auto clears', () => {
  const repo = makeRepo();
  const home = tmp('model-home');
  const bin = tmp('model-bin');
  exe(bin, 'claude', 'exit 0');
  mkdirSync(join(repo.dir, '.prism'));
  writeFileSync(join(repo.dir, '.prism', 'config.json'), '{"team_id":"t1","eval":{"timeout_seconds":60}}');

  const bad = enableCli(repo.dir, ['--reviewer', 'claude', '--model', 'opus;rm'], home, bin);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /--model must match/);
  assert.deepEqual(readPrismConfig(repo.dir), { team_id: 't1', eval: { timeout_seconds: 60 } });
  assert.ok(!existsSync(join(repo.dir, '.prism', 'review')), 'nothing installed');
  // a leading '-' would reach the reviewer CLI as a flag
  const dash = enableCli(repo.dir, ['--reviewer', 'claude', '--model=-x'], home, bin);
  assert.equal(dash.status, 1, dash.stdout);
  assert.match(dash.stderr, /--model must match/);
  assert.deepEqual(readPrismConfig(repo.dir), { team_id: 't1', eval: { timeout_seconds: 60 } });

  const ok = enableCli(repo.dir, ['--reviewer', 'claude', '--model', 'opus'], home, bin);
  assert.equal(ok.status, 0, ok.stderr);
  assert.deepEqual(readPrismConfig(repo.dir), { team_id: 't1', eval: { timeout_seconds: 60, reviewer: 'claude', model: 'opus' } });
  assert.match(ok.stdout, /Review model: opus \(\.prism\/config\.json eval\.model; --model flag\)/);

  const clear = enableCli(repo.dir, ['--reviewer', 'claude', '--model', 'auto'], home, bin);
  assert.equal(clear.status, 0, clear.stderr);
  assert.deepEqual(readPrismConfig(repo.dir), { team_id: 't1', eval: { timeout_seconds: 60, reviewer: 'claude' } });
  assert.match(clear.stdout, /Review model: default \(reviewer default; --model flag\)/);

  // without --model and without a terminal, eval.model is left alone
  writeEvalConfig(repo.dir, { model: 'haiku' });
  const keep = enableCli(repo.dir, ['--reviewer', 'claude'], home, bin);
  assert.equal(keep.status, 0, keep.stderr);
  assert.equal(readPrismConfig(repo.dir).eval.model, 'haiku');

  // switching the reviewer drops a model that was set for the old one
  exe(bin, 'kiro-cli', 'exit 1');
  const sw = enableCli(repo.dir, ['--reviewer', 'kiro'], home, bin);
  assert.equal(sw.status, 0, sw.stderr);
  assert.equal(readPrismConfig(repo.dir).eval.model, undefined);
  assert.match(sw.stdout, /Removed eval.model haiku \(it was set for claude\)/);
});

test('enable codewatch --global --model sets and clears git config --global prism.<tool>Model', () => {
  const home = tmp('gmodel-home');
  const bin = tmp('gmodel-bin');
  const gcfg = join(home, '.gitconfig');
  const get = (key: string) => spawnSync('git', ['config', '--file', gcfg, '--get', key], { encoding: 'utf8' }).stdout.trim();
  // nothing says which tool the model is for
  const none = enableCli(home, ['--global', '--model', 'model-g'], home, bin);
  assert.equal(none.status, 1);
  assert.match(none.stderr, /needs --reviewer/);
  const set = enableCli(home, ['--global', '--reviewer', 'claude', '--model', 'sonnet'], home, bin);
  assert.equal(set.status, 0, set.stderr);
  assert.equal(get('prism.claudeModel'), 'sonnet');
  // the global prism.reviewer (set above) names the tool when --reviewer is left out
  assert.equal(enableCli(home, ['--global', '--model', 'opus'], home, bin).status, 0);
  assert.equal(get('prism.claudeModel'), 'opus');
  assert.equal(get('prism.kiroModel'), '');
  const clear = enableCli(home, ['--global', '--model', 'default'], home, bin);
  assert.equal(clear.status, 0, clear.stderr);
  assert.equal(get('prism.claudeModel'), '');
  // clearing a key that is not set is not an error; a write git refuses is
  assert.equal(enableCli(home, ['--global', '--model', 'default'], home, bin).status, 0);
  if (process.getuid?.() !== 0) {
    chmodSync(home, 0o555); // git cannot create ~/.gitconfig.lock
    try {
      const fail = enableCli(home, ['--global', '--reviewer', 'claude', '--model', 'opus'], home, bin);
      assert.equal(fail.status, 1, fail.stdout);
      assert.match(fail.stderr, /could not write git config --global prism.claudeModel/);
    } finally {
      chmodSync(home, 0o755);
    }
  }
});

test('pre-push passes the resolved model to the reviewer and logs it', () => {
  const repo = makeRepo();
  const bin = tmp('pm-bin');
  const argsLog = join(tmp('pm-log'), 'args');
  const fx = join(FIX, 'kiro-output.txt');
  exe(bin, 'kiro-cli', `if [ "$1" = "--version" ]; then echo "kiro-cli 9.9.9"; exit 0; fi\necho "$@" >> '${argsLog}'\ncat '${fx}'`);
  writeEvalConfig(repo.dir, { reviewer: 'kiro' });
  const home = tmp('pm-home');
  const saved = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = join(home, '.gitconfig');
  try {
    const push = () => {
      const logs: string[] = [];
      inDir(repo.dir, () => runPrePush({ repoRoot: repo.dir, stdin: pushLine(repo), remote: 'origin', pathEnv: bin, log: (l) => logs.push(l) }));
      return logs.join('\n');
    };
    assert.match(push(), /with kiro-cli, model auto \(report only/);
    git(home, 'config', '--file', join(home, '.gitconfig'), 'prism.claudeModel', 'model-c');
    assert.match(push(), /with kiro-cli, model auto \(report only/, "claude's global model is not kiro's");
    git(home, 'config', '--file', join(home, '.gitconfig'), reviewModelGitKey('kiro'), 'model-g');
    assert.match(push(), /with kiro-cli, model model-g \(report only/);
    writeEvalConfig(repo.dir, { model: 'model-r' });
    assert.match(push(), /with kiro-cli, model model-r \(report only/);
    const calls = readFileSync(argsLog, 'utf8').trim().split('\n');
    assert.deepEqual(calls.map((l) => l.split(' ')[4]), ['auto', 'auto', 'model-g', 'model-r']);
    assert.equal(readRepoResults(repo.dir).filter((r) => r.kind === 'review').map((r) => r.model).includes('model-r'), true);
  } finally {
    if (saved === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = saved;
  }
});

/** Runs pre-push with a scratch global git config; returns the log. */
function pushWithGlobal(repo: { dir: string; head: string; base: string }, bin: string): string {
  const saved = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = join(tmp('xm-home'), '.gitconfig');
  try {
    const logs: string[] = [];
    inDir(repo.dir, () => runPrePush({ repoRoot: repo.dir, stdin: pushLine(repo), remote: 'origin', pathEnv: bin, log: (l) => logs.push(l) }));
    return logs.join('\n');
  } finally {
    if (saved === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = saved;
  }
}

test('pre-push: a model set for claude is not passed to kiro-cli when the push falls back to kiro', () => {
  const repo = makeRepo();
  const bin = tmp('xk-bin');
  const argsLog = join(tmp('xk-log'), 'args');
  exe(bin, 'kiro-cli', `if [ "$1" = "--version" ]; then echo "kiro-cli 9.9.9"; exit 0; fi\necho "$@" >> '${argsLog}'\ncat '${join(FIX, 'kiro-output.txt')}'`);
  writeEvalConfig(repo.dir, { reviewer: 'claude', model: 'sonnet' });
  const log = pushWithGlobal(repo, bin);
  assert.match(log, /prism: model sonnet was set for claude; using kiro default/);
  assert.match(log, /with kiro-cli, model auto \(report only/);
  assert.equal(readFileSync(argsLog, 'utf8').split(' ')[4], 'auto');
  assert.equal(readRepoResults(repo.dir).find((r) => r.kind === 'review')?.model, null);
});

test('pre-push: a model set for kiro is not passed to Claude Code when the push falls back to claude', () => {
  const repo = makeRepo();
  const bin = tmp('xc-bin');
  const argsLog = join(tmp('xc-log'), 'args');
  exe(bin, 'claude', `cat >/dev/null; echo "$@" >> '${argsLog}'; cat '${join(FIX, 'claude-success.json')}'`);
  writeEvalConfig(repo.dir, { reviewer: 'kiro', model: 'model-k' });
  const log = pushWithGlobal(repo, bin);
  assert.match(log, /prism: model model-k was set for kiro; using claude default/);
  assert.match(log, /with Claude Code, model default \(report only/);
  const args = readFileSync(argsLog, 'utf8');
  assert.ok(!args.includes('--model'), args);
});

test('pre-push log: what the review compares with, on a first push too', () => {
  assert.equal(reviewTarget('origin/main'), 'against origin/main');
  assert.equal(reviewTarget(NO_REMOTE_LABEL), '(no upstream yet, reviewing commits not on any remote)');
  assert.equal(reviewTarget(null, true), '(first push, nothing on a remote yet: reviewing the whole tree)');
});
