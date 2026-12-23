/**
 * The npm the dashboard's Update button runs: the one beside the Node that runs this prism-cli
 * (dirname(process.execPath)/npm), never the first npm on PATH. A Kiro Crew gateway or a service unit
 * can have another Node's npm first on PATH (/usr/bin/npm of a system Node), and `npm i -g` with it
 * installs into that Node's prefix, not the one this prism-cli runs from.
 *
 * The update is offered only when it can run as this user: that npm exists, its global prefix is
 * known, and the folders `npm i -g` writes (<prefix>/lib/node_modules and <prefix>/bin) are writable.
 * Otherwise the reason says why, in words the Updates tab shows next to the command.
 */
import { spawnSync } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join } from 'node:path';

export type UpdateNpm = { npm: string; prefix: string } | { reason: string };

export interface UpdateNpmDeps {
  /** process.execPath: the Node running this prism-cli. */
  execPath: string;
  platform: NodeJS.Platform;
  /** `npm prefix -g` of that npm, or null when it does not answer (default: runs it, 10 s timeout). */
  globalPrefix?: (npm: string) => string | null;
  /** True when the current user can write `dir` (default: access W_OK). */
  writable?: (dir: string) => boolean;
  /** The uid owning `dir`, or null when it does not exist (default: stat). */
  owner?: (dir: string) => number | null;
  /** True when `file` is an executable file (default: stat + access X_OK). */
  executable?: (file: string) => boolean;
}

/** PATH for running that npm: its own folder first, so npm's `#!/usr/bin/env node` finds this Node. */
export function npmEnvPath(npm: string, path: string | undefined = process.env.PATH): string {
  return path ? dirname(npm) + delimiter + path : dirname(npm);
}

const isExecutable = (f: string) => {
  try { if (!statSync(f).isFile()) return false; accessSync(f, constants.X_OK); return true; } catch { return false; }
};
const isWritable = (d: string) => { try { accessSync(d, constants.W_OK); return true; } catch { return false; } };
const ownerOf = (d: string) => { try { return statSync(d).uid; } catch { return null; } };

/** `npm prefix -g` answers per npm, kept for the life of the process (it does not change with an update). */
const prefixes = new Map<string, string>();

function npmGlobalPrefix(npm: string): string | null {
  const known = prefixes.get(npm);
  if (known) return known;
  const r = spawnSync(npm, ['prefix', '-g'], {
    encoding: 'utf8', timeout: 10_000, shell: false, stdio: ['ignore', 'pipe', 'ignore'],
    env: { ...process.env, PATH: npmEnvPath(npm), NO_COLOR: '1' },
  });
  const out = r.status === 0 ? (r.stdout || '').trim().split('\n').pop()?.trim() ?? '' : '';
  if (!out || !isAbsolute(out)) return null;
  prefixes.set(npm, out);
  return out;
}

/** The npm and prefix the update installs with, or why the dashboard cannot run the update here. */
export function updateNpm(d: UpdateNpmDeps): UpdateNpm {
  if (d.platform === 'win32') return { reason: 'on Windows, run it in a terminal (a running prism-cli cannot replace itself there)' };
  const npm = join(dirname(d.execPath), 'npm');
  if (!(d.executable ?? isExecutable)(npm)) return { reason: 'npm not found next to the Node that runs prism-cli' };
  const prefix = (d.globalPrefix ?? npmGlobalPrefix)(npm);
  if (!prefix) return { reason: 'npm did not report its global folder (npm prefix -g)' };
  const writable = d.writable ?? isWritable, owner = d.owner ?? ownerOf;
  // npm i -g writes the package under lib/node_modules and its link under bin; a missing folder is made in its parent.
  for (const dir of [join(prefix, 'lib', 'node_modules'), join(prefix, 'bin')]) {
    const at = owner(dir) === null ? dirname(dir) : dir;
    if (!writable(at)) {
      return { reason: owner(at) === 0 ? `needs sudo: the global npm folder ${at} is owned by root` : `needs sudo: you cannot write the global npm folder ${at}` };
    }
  }
  return { npm, prefix };
}
