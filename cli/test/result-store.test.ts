/**
 * Central repo result store: stable repo identity, central writes, dual-store
 * reads, the home-level store, and archived repos.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeResult, readResultEntries, writeResult, type PrismResult } from '../src/codewatch/results.js';
import {
  centralResultsRoot, listCentralRepos, normalizeRemote, readCentralResultEntries, readRepoResultEntries,
  readResultsForRoot, repoIdentity, repoResultDir, writeRepoResult, writeResultForRoot,
} from '../src/codewatch/result-store.js';
import { collectCodewatch } from '../src/dashboard/codewatch.js';

const tmp = (p: string) => mkdtempSync(join(tmpdir(), `prism-store-${p}-`));
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-C', cwd, ...args], { encoding: 'utf8' }).trim();
const repo = (parent: string, name: string, remote?: string) => {
  const dir = join(parent, name);
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  if (remote) git(dir, 'remote', 'add', 'origin', remote);
  return dir;
};
const review = (commit = 'abcdef1234567890'): PrismResult => makeResult({
  kind: 'review', hook: 'pre-push', tool: 'kiro', status: 'ok', commit,
  started_at: '2026-12-06T00:00:00.000Z', finished_at: '2026-12-06T00:00:01.000Z',
});

test('repo identity: normalized origin is shared by clones; no remote uses the git common dir', () => {
  const root = tmp('identity');
  try {
    const a = repo(root, 'a', 'git@github.com:Acme/Widgets.git');
    const b = repo(root, 'b', 'https://github.com/Acme/Widgets.git');
    assert.equal(normalizeRemote('git@github.com:Acme/Widgets.git'), 'github.com/Acme/Widgets');
    assert.equal(normalizeRemote('https://user:secret@github.com/Acme/Widgets.git'), 'github.com/Acme/Widgets');
    const ia = repoIdentity(a, { env: {} });
    assert.deepEqual([ia.name, ia.remote], ['Widgets', 'github.com/Acme/Widgets']);
    assert.match(ia.key, /^r-[a-f0-9]{24}$/);
    assert.equal(repoIdentity(b, { env: {} }).key, ia.key, 'same origin: one history');
    assert.notEqual(repoIdentity(repo(root, 'other', 'https://github.com/Acme/Other.git'), { env: {} }).key, ia.key);

    const local = repo(root, 'local');
    git(local, 'commit', '-q', '--allow-empty', '-m', 'init');
    const wt = join(root, 'wt');
    git(local, 'worktree', 'add', '-q', '-b', 'wt', wt);
    assert.equal(repoIdentity(local, { env: {} }).key, repoIdentity(wt, { env: {} }).key, 'linked worktrees share the common dir key');
    assert.match(repoIdentity(local, { env: {} }).key, /^p-[a-f0-9]{24}$/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('central writes and dual reads: legacy files stay, central wins a duplicate id', () => {
  const root = tmp('dual');
  const home = tmp('home');
  try {
    const r = repo(root, 'shop', 'https://github.com/acme/shop.git');
    const legacy = review('legacy123456789');
    writeResult(r, legacy);
    assert.ok(existsSync(join(r, '.prism', 'results')));
    const path = writeRepoResult(r, review(), undefined, { home, env: {} });
    assert.equal(path, join(repoResultDir(r, { home, env: {} }), 'abcdef123456-20261206T000000000Z-pre-push-review.json'));
    assert.ok(path.startsWith(join(centralResultsRoot({ home, env: {} }), 'repos', 'r-')));
    const entries = readRepoResultEntries(r, { home, env: {} });
    assert.deepEqual(entries.map((e) => e.result.commit).sort(), ['abcdef1234567890', 'legacy123456789']);

    const id = 'abcdef123456-20261206T000000000Z-pre-push-review';
    writeResult(r, { ...review(), status: 'error', reason: 'legacy copy' }, id);
    const merged = readRepoResultEntries(r, { home, env: {} }).find((e) => e.id === id)!;
    assert.equal(merged.result.status, 'ok', 'central wins the same id');
    assert.equal(merged.path, path);
    const panel = collectCodewatch(r, 20, true, Date.now(), { home, env: {} });
    assert.ok(panel.hasResults);
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }); }
});

test('PRISM_RESULTS_DIR and PRISM_REPO_ID override the store and key', () => {
  const root = tmp('env');
  const home = tmp('home');
  try {
    const r = repo(root, 'x', 'https://github.com/acme/x.git');
    const custom = join(home, 'elsewhere');
    const opts = { home, env: { PRISM_RESULTS_DIR: custom, PRISM_REPO_ID: 'bots_x-1' } };
    const path = writeRepoResult(r, review(), undefined, opts);
    assert.equal(path, join(custom, 'repos', 'id-bots_x-1', 'abcdef123456-20261206T000000000Z-pre-push-review.json'));
    assert.equal(readRepoResultEntries(r, opts).length, 1);
    assert.equal(centralResultsRoot(opts), custom);
    assert.throws(() => repoIdentity(r, { env: { PRISM_REPO_ID: 'bad id' } }), /PRISM_REPO_ID/);
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }); }
});

test('home-level AWS checks stay flat; archived repo results survive deletion', () => {
  const root = tmp('home-store');
  const home = tmp('home');
  try {
    const r = repo(root, 'gone', 'https://github.com/acme/gone.git');
    const aws = makeResult({ kind: 'aws-check', hook: 'manual', tool: 'prism-cli', status: 'ok', started_at: '2026-12-06T00:00:00.000Z', finished_at: '2026-12-06T00:00:01.000Z' });
    const homePath = writeResultForRoot(home, aws, undefined, { home, env: {} });
    assert.equal(homePath, join(home, '.prism', 'results', 'nocommit-20261206T000000000Z-manual-aws-check.json'));
    assert.deepEqual(readResultsForRoot(home, { home, env: {} }).map((e) => e.id), ['nocommit-20261206T000000000Z-manual-aws-check']);
    assert.deepEqual(readRepoResultEntries(home, { home, env: {} }).map((e) => e.id), ['nocommit-20261206T000000000Z-manual-aws-check'], 'the flat home store is read as legacy local data');

    writeRepoResult(r, review(), undefined, { home, env: {} });
    const key = repoIdentity(r, { env: {} }).key;
    rmSync(r, { recursive: true, force: true });
    const archived = listCentralRepos({ home, env: {} }).find((x) => x.key === key)!;
    assert.equal(archived.name, 'gone');
    assert.equal(readCentralResultEntries(key, { home, env: {} }).length, 1);
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }); }
});