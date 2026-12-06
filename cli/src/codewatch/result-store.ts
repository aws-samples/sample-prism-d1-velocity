/**
 * Machine-level result storage for repo-scoped evidence.
 *
 * Legacy results live in each repo's `.prism/results`. New writes go to
 * `~/.prism/results/repos/<key>/`, so a clone or bot worktree can disappear
 * without taking its review history with it. The home-level
 * `~/.prism/results/*.json` files (aws check outside a repo) are a different
 * store and are never mixed into a repo's directory.
 *
 * Reads merge both stores. Writes for a repo go to the central store only.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  readResultEntries,
  readResultEntriesFromDir,
  RESULTS_DIR,
  writeResultToDir,
  type PrismResult,
  type ResultEntry,
} from './results.js';
import {
  centralResultsRoot,
  repoIdentity,
  repoResultDir,
  repoResultPath,
  REPO_KEY_RE,
  REPO_KEY_MAX,
  REPO_META_RE,
  REPO_RESULTS_SUBDIR,
  samePath,
  type RepoIdentity,
  type ResultStoreOptions as BaseResultStoreOptions,
} from './result-paths.js';

export {
  centralResultsRoot,
  normalizeRemote,
  repoIdentity,
  repoResultDir,
  repoResultPath,
  REPO_KEY_MAX,
  REPO_KEY_RE,
  REPO_META_RE,
  REPO_RESULTS_SUBDIR,
  RESULT_ID_RE,
  RESULTS_ROOT_DIR,
  samePath,
} from './result-paths.js';
export type { RepoIdentity } from './result-paths.js';

const MAX_REPO_PATHS = 20;

export interface ResultStoreOptions extends BaseResultStoreOptions {
  /** Clock for index timestamps; tests inject it. */
  now?: () => Date;
}

export interface RepoIndexEntry {
  name: string;
  remote: string | null;
  paths: string[];
  last_seen: string;
}

function reposRoot(opts: ResultStoreOptions): string {
  return join(centralResultsRoot(opts), REPO_RESULTS_SUBDIR);
}

/** Per-repo metadata file; the dot keeps it out of the repo-key directory listing. */
function repoMetaPath(key: string, opts: ResultStoreOptions): string {
  return join(reposRoot(opts), `${key}.meta.json`);
}

/** Debug output for result-store problems; one place instead of console calls per catch. */
function debug(opts: ResultStoreOptions, message: string): void {
  if (!(opts.env ?? process.env).PRISM_DEBUG) return;
  try { console.error(`prism: ${message}`); } catch { /* never fail a read/write over diagnostics */ }
}

function writeRepoMeta(repoRoot: string, identity: RepoIdentity, opts: ResultStoreOptions): void {
  try {
    let prev: RepoIndexEntry | null = null;
    try { prev = JSON.parse(readFileSync(repoMetaPath(identity.key, opts), 'utf8')); } catch { /* first write */ }
    const paths = [...new Set([...(prev?.paths ?? []), resolve(repoRoot)])].slice(-MAX_REPO_PATHS);
    const entry: RepoIndexEntry = {
      name: identity.name,
      remote: identity.remote,
      paths,
      last_seen: (opts.now ?? (() => new Date()))().toISOString(),
    };
    const dest = repoMetaPath(identity.key, opts);
    mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
    const tmp = `${dest}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    writeFileSync(tmp, JSON.stringify(entry, null, 2) + '\n', { mode: 0o600 });
    renameSync(tmp, dest);
  } catch (e) {
    // Metadata is not evidence: a failed write must not lose the result. Say so
    // on stderr so a broken central store is visible.
    try {
      process.stderr.write(`prism: could not write repo metadata: ${e instanceof Error ? e.message : String(e)}\n`);
    } catch { /* ignore diagnostics failure */ }
  }
}

/** All central repos from their metadata files and the directories actually present. */
export function listCentralRepos(opts: ResultStoreOptions = {}): (RepoIndexEntry & { key: string })[] {
  const dir = reposRoot(opts);
  let keys: string[] = [];
  try {
    keys = readdirSync(dir).filter((k) => REPO_KEY_RE.test(k));
  } catch { /* no central store yet */ }
  const meta = new Map<string, RepoIndexEntry>();
  try {
    for (const f of readdirSync(dir)) {
      const m = REPO_META_RE.exec(f);
      if (!m) continue;
      try { meta.set(m[1], JSON.parse(readFileSync(join(dir, f), 'utf8'))); } catch { /* skip a bad sidecar */ }
    }
  } catch { /* no central store yet */ }
  for (const k of meta.keys()) if (!keys.includes(k)) keys.push(k);
  return keys.map((key) => {
    const e = meta.get(key);
    return { key, name: e?.name ?? key, remote: e?.remote ?? null, paths: e?.paths ?? [], last_seen: e?.last_seen ?? '' };
  });
}

/** Reads the central results for one repo key (used by archived-repo views). */
export function readCentralResultEntries(key: string, opts: ResultStoreOptions = {}): ResultEntry[] {
  if (!REPO_KEY_RE.test(key)) return [];
  return readResultEntriesFromDir(join(reposRoot(opts), key));
}

/**
 * Legacy repo-local results plus this repo's central results. The same id in
 * both stores is one run; central wins because it is the current store.
 */
export function readRepoResultEntries(repoRoot: string, opts: ResultStoreOptions = {}): ResultEntry[] {
  const local = readResultEntries(repoRoot);
  let centralDir: string | null = null;
  try { centralDir = repoResultDir(repoRoot, opts); } catch (e) {
    debug(opts, `${e instanceof Error ? e.message : String(e)}; reading legacy results only`);
  }
  if (!centralDir) return local;
  const merged = new Map<string, ResultEntry>();
  for (const e of local) merged.set(e.id, e);
  for (const e of readResultEntriesFromDir(centralDir)) merged.set(e.id, e);
  return [...merged.values()];
}

export function readRepoResults(repoRoot: string, opts: ResultStoreOptions = {}): PrismResult[] {
  return readRepoResultEntries(repoRoot, opts).map((e) => e.result);
}

/** Writes a repo-scoped result centrally and returns its path. */
export function writeRepoResult(repoRoot: string, r: PrismResult, id?: string, opts: ResultStoreOptions = {}): string {
  const identity = repoIdentity(repoRoot, opts);
  const dir = join(reposRoot(opts), identity.key);
  const path = writeResultToDir(dir, r, id);
  writeRepoMeta(repoRoot, identity, opts);
  return path;
}

/** True when `root` is the top of a repo or worktree. */
export function isRepoRoot(root: string): boolean {
  return existsSync(join(root, '.git'));
}

type RootKind = 'repo' | 'home' | 'other';

/** One place that decides which store a root belongs to, for reads and writes alike. */
function classifyRoot(root: string, opts: ResultStoreOptions): RootKind {
  if (isRepoRoot(root)) return 'repo';
  return samePath(root, opts.home ?? homedir()) ? 'home' : 'other';
}

/** Reads a root that may be a repo or the home-level store. */
export function readResultsForRoot(root: string, opts: ResultStoreOptions = {}): ResultEntry[] {
  const kind = classifyRoot(root, opts);
  return kind === 'repo' || kind === 'other' ? readRepoResultEntries(root, opts) : readResultEntries(root);
}

/** Writes a root that may be a repo or the home-level store. */
export function writeResultForRoot(root: string, r: PrismResult, id?: string, opts: ResultStoreOptions = {}): string {
  const kind = classifyRoot(root, opts);
  return kind === 'home' ? writeResultLocal(root, r, id) : writeRepoResult(root, r, id, opts);
}

function writeResultLocal(root: string, r: PrismResult, id?: string): string {
  return writeResultToDir(resolve(root, RESULTS_DIR), r, id);
}

/** The path an entry was read from, for logs, reports and baseline marks. */
export function resultEntryPath(entry: ResultEntry, fallbackRoot: string): string {
  return entry.path ?? resolve(fallbackRoot, RESULTS_DIR, `${entry.id}.json`);
}