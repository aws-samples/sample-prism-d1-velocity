/**
 * Child processes on a loaded machine. When many hooks, agents or builds run at once, starting a
 * process can fail for a moment (EAGAIN: the process or thread limit; ENOMEM; EMFILE/ENFILE: file
 * handles), and the same call succeeds a little later. Those starts are retried a few times; any
 * other failure is returned as it is. `spawnFailure` says in one clause why a run gave no answer,
 * so a check that fails closed can name the cause instead of a guess.
 */

/** Spawn error codes that mean "out of processes, memory or file handles right now". */
export const TRANSIENT_SPAWN_ERRORS = new Set(['EAGAIN', 'ENOMEM', 'EMFILE', 'ENFILE']);
/** Waits before each retry: about 0.75 s in all, small next to a hook's budget. */
export const SPAWN_RETRY_DELAYS_MS = [50, 200, 500];

const errCode = (e: unknown): string => String((e as NodeJS.ErrnoException | undefined)?.code ?? '');

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * What a program that started prints when it could not get a thread, a fork or memory: git
 * ("unable to fork", "cannot fork()"), a Go binary such as gitleaks ("pthread_create failed:
 * Resource temporarily unavailable"), or a message that quotes the errno.
 */
const RESOURCE_SHORT = /resource temporarily unavailable|pthread_create failed|failed to create new OS thread|errno=11\b|unable to fork|cannot fork|cannot allocate memory|out of memory/i;

/** A run that started but failed because the machine was short of resources (non-zero exit, a message above). */
export const failedForResources = (r: { status: number | null; stderr?: string | Buffer | null }): boolean =>
  r.status !== 0 && RESOURCE_SHORT.test(String(r.stderr ?? ''));

/**
 * Runs `run`, and again after each delay while it fails to start for a transient reason, or, with
 * `alsoRetry`, while that says a run that started failed for a transient reason.
 */
export function retryTransient<T extends { error?: Error }>(run: () => T, delays: number[] = SPAWN_RETRY_DELAYS_MS, alsoRetry?: (r: T) => boolean): T {
  let r = run();
  for (const ms of delays) {
    if (!TRANSIENT_SPAWN_ERRORS.has(errCode(r.error)) && !(alsoRetry && !r.error && alsoRetry(r))) return r;
    sleepSync(ms);
    r = run();
  }
  return r;
}

/** A spawnSync result, as far as spawnFailure reads it. */
export interface SpawnOutcome { error?: Error; status: number | null; signal: NodeJS.Signals | null; stderr?: string | Buffer | null }

/**
 * Why a run gave no answer, in one clause ("could not start (EAGAIN)", "timed out", "was killed
 * by SIGKILL", "exited 128: fatal: ..."), or null when it exited 0.
 */
export function spawnFailure(r: SpawnOutcome): string | null {
  const code = errCode(r.error);
  if (code === 'ETIMEDOUT') return 'timed out';
  if (r.error) return `could not start (${code || r.error.message.slice(0, 200)})`;
  if (r.signal) return `was killed by ${r.signal}`;
  if (r.status === 0) return null;
  const tail = stderrGist(r.stderr);
  return `exited ${r.status}${tail ? `: ${tail}` : ''}`;
}

/** Terminal colour codes (ESC [ ... m), built from its code point so the source holds no control character. */
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');

/**
 * The part of a failed run's stderr worth showing, on one line: the line that names a resource
 * shortage or a fatal error when there is one (a Go crash ends in a stack trace whose last lines
 * say nothing), else the last two lines. Colour codes are removed.
 */
export function stderrGist(stderr: string | Buffer | null | undefined, max = 300): string {
  const lines = String(stderr ?? '').replace(ANSI, '').split('\n').map((l) => l.trim()).filter(Boolean);
  const key = lines.find((l) => RESOURCE_SHORT.test(l)) ?? lines.find((l) => /^(fatal|error|panic)\b|\bFTL\b/i.test(l));
  return (key ?? lines.slice(-2).join(' ')).replace(/\s+/g, ' ').slice(0, max);
}
