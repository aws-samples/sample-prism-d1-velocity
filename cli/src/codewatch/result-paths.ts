/**
 * Pure path and identity helpers for the central result store.
 *
 * Kept free of subprocesses and heavy imports: the status line loads this
 * module on every update, and the dashboard calls it once per repo.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve, win32 } from 'node:path';

export const RESULTS_ROOT_DIR = '.prism/results';
export const REPO_RESULTS_SUBDIR = 'repos';
export const REPO_ID_MAX = 100;
export const REPO_KEY_MAX = 120;
export const RESULT_ID_MAX = 200;
export const KEY_HASH_CHARS = 24;

/** Result file ids: the file name without `.json`, or a pending/terminal run id. */
export const RESULT_ID_RE = new RegExp(`^[A-Za-z0-9_-]{1,${RESULT_ID_MAX}}$`);
export const REPO_KEY_RE = new RegExp(`^[A-Za-z0-9_-]{1,${REPO_KEY_MAX}}$`);
/** Per-repo metadata file name; the key has already been validated. */
export const REPO_META_RE = new RegExp(`^([A-Za-z0-9_-]{1,${REPO_KEY_MAX}})\\.meta\\.json$`);

export interface ResultStoreOptions {
  /** Home directory holding `.prism`; default os.homedir(). */
  home?: string;
  /** Environment for PRISM_RESULTS_DIR and PRISM_REPO_ID; default process.env. */
  env?: NodeJS.ProcessEnv;
}

export interface RepoIdentity {
  key: string;
  name: string;
  remote: string | null;
  commonDir: string | null;
}

const envOf = (opts: ResultStoreOptions) => opts.env ?? process.env;
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

/** `~/.prism/results`, or PRISM_RESULTS_DIR when set. */
export function centralResultsRoot(opts: ResultStoreOptions = {}): string {
  const home = opts.home ?? homedir();
  const raw = (envOf(opts).PRISM_RESULTS_DIR || '').trim();
  if (!raw) return resolve(home, RESULTS_ROOT_DIR);
  if (raw === '~') return home;
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return resolve(home, raw.slice(2));
  return resolve(raw);
}

function canonical(p: string): string {
  try { return realpathSync(p); } catch { return resolve(p); }
}

/**
 * Path equality across symlinks and, on Windows, case and either slash
 * (C:/x and c:\x are one path). `platform` is for tests of Windows values.
 */
export function samePath(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform !== 'win32') return canonical(a) === canonical(b);
  const w = (p: string) => win32.resolve(process.platform === 'win32' ? canonical(p) : p).toLowerCase();
  return w(a) === w(b);
}

/** A remote without credentials, scheme or `.git`, for a stable cross-clone key. */
export function normalizeRemote(raw: string): string {
  let s = raw.trim();
  if (!s) return '';
  const scp = /^[^/@\s]+@([^:/\s]+):(.+)$/.exec(s);
  if (scp) {
    s = `${scp[1]}/${scp[2]}`;
  } else {
    try {
      const u = new URL(s);
      if (u.hostname) s = `${u.hostname}${u.port ? `:${u.port}` : ''}${u.pathname}`;
      else s = u.pathname;
    } catch {
      s = s.replace(/^ssh:\/\//, '').replace(/^git:\/\//, '').replace(/^https?:\/\//, '').replace(/^[^@/]+@/, '');
    }
  }
  return s.replace(/\.git$/i, '').replace(/\/+$/, '').replace(/^\/+/, '');
}

function remoteName(remote: string): string | null {
  const last = remote.split('/').filter(Boolean).pop();
  return last || null;
}

function gitLayout(repoRoot: string): { gitDir: string; commonDir: string; config: string } | null {
  const dot = join(repoRoot, '.git');
  let gitDir: string;
  try {
    if (!existsSync(dot)) return null;
    const st = statSync(dot);
    if (st.isDirectory()) gitDir = dot;
    else if (st.isFile()) {
      const text = readFileSync(dot, 'utf8').trim();
      const m = /^gitdir:\s*(.+)$/i.exec(text);
      if (!m) return null;
      gitDir = resolve(repoRoot, m[1].trim());
    } else return null;
  } catch { return null; }
  let commonDir = gitDir;
  try {
    const pointer = join(gitDir, 'commondir');
    if (existsSync(pointer)) {
      const rel = readFileSync(pointer, 'utf8').trim();
      if (rel) commonDir = resolve(gitDir, rel);
    }
  } catch { /* a plain repo has no commondir */ }
  let config = '';
  try { config = readFileSync(join(commonDir, 'config'), 'utf8'); } catch { /* config absent */ }
  return { gitDir, commonDir, config };
}

/** `remote.origin.url` from a git config file, or null. Includes are not followed. */
function originFromConfig(config: string): string | null {
  let section = '';
  for (const raw of config.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const header = /^\[([^\]]+)\]/.exec(line);
    if (header) { section = header[1].toLowerCase(); continue; }
    if (section !== 'remote "origin"') continue;
    const m = /^url\s*=\s*(.+?)\s*$/i.exec(line);
    if (m) return m[1];
  }
  return null;
}

/**
 * Stable identity for a repo or worktree. A remote gives clones and bot
 * worktrees one history. Without one, the git common dir keeps a clone's
 * worktrees together. A non-git directory falls back to its own path.
 */
export function repoIdentity(repoRoot: string, opts: ResultStoreOptions = {}): RepoIdentity {
  const root = resolve(repoRoot);
  const env = envOf(opts);
  const explicit = (env.PRISM_REPO_ID || '').trim();
  if (explicit && (explicit.length > REPO_ID_MAX || !/^[A-Za-z0-9_-]+$/.test(explicit))) {
    throw new Error(`PRISM_REPO_ID must be 1-${REPO_ID_MAX} letters, digits, _ or -`);
  }
  const layout = gitLayout(root);
  const remoteRaw = layout ? originFromConfig(layout.config) : null;
  const remote = remoteRaw ? normalizeRemote(remoteRaw) : null;
  const commonDir = layout ? canonical(layout.commonDir) : null;
  let key: string;
  if (explicit) key = `id-${explicit}`;
  else if (remote) key = `r-${sha(remote).slice(0, KEY_HASH_CHARS)}`;
  else key = `p-${sha(commonDir ?? canonical(root)).slice(0, KEY_HASH_CHARS)}`;
  const commonName = commonDir ? basename(commonDir) === '.git' ? basename(dirname(commonDir)) : basename(commonDir) : null;
  const name = (remote && remoteName(remote)) || commonName || basename(root) || key;
  return { key, name, remote, commonDir };
}

/** The repo's central directory: `<central>/repos/<key>`. */
export function repoResultDir(repoRoot: string, opts: ResultStoreOptions = {}): string {
  return join(centralResultsRoot(opts), REPO_RESULTS_SUBDIR, repoIdentity(repoRoot, opts).key);
}

export function repoResultPath(repoRoot: string, id: string, opts: ResultStoreOptions = {}): string {
  if (!RESULT_ID_RE.test(id)) throw new Error(`invalid result id: ${id}`);
  return join(repoResultDir(repoRoot, opts), `${id}.json`);
}