/**
 * Loaded before every test file (`node --import ./test/aws-guard.ts --test`): no test can
 * reach real AWS. It puts a blocking `aws` first on PATH (withFakeAws() prepends the fake
 * ahead of it), turns off the EC2 instance-metadata credential source, and empties the
 * AWS credential and profile variables. It then refuses to run unless `aws` on PATH
 * really is the blocking stub.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const BLOCK_DIR = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'no-real-aws');

// Repo-scoped results now live in a central store. Keep every test run in its
// own temp store so tests never read or write the developer's real history.
if (!process.env.PRISM_RESULTS_DIR) process.env.PRISM_RESULTS_DIR = join(mkdtempSync(join(tmpdir(), 'prism-test-results-')), 'results');

// HOME, and the git config read from it, point at a scratch home for the whole run, so
// a child process (a hook script, the CLI, a real prism-cli on PATH) cannot write under
// the developer's ~/.prism or pick up their global core.hooksPath. The runner process
// sets this up once; the test-file processes it starts inherit it.
const topLevel = !process.env.PRISM_TEST_REAL_HOME;
if (topLevel) {
  process.env.PRISM_TEST_REAL_HOME = homedir();
  const home = mkdtempSync(join(tmpdir(), 'prism-test-home-'));
  const gitconfig = join(home, '.gitconfig');
  writeFileSync(gitconfig, '[user]\n\tname = prism-test\n\temail = prism-test@example.com\n');
  Object.assign(process.env, { HOME: home, USERPROFILE: home, GIT_CONFIG_GLOBAL: gitconfig, XDG_CONFIG_HOME: join(home, '.config') });
}

/** Every file under dir. A missing dir is empty; any other read error throws, so the check below cannot pass silently. */
function listFiles(dir: string): Set<string> {
  try {
    return new Set(readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name)));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return new Set();
    throw e;
  }
}

// After the run, fail if a new file appeared in the real result store: that is a test
// writing results for a real repo. shortcut: a real commit or push on this machine during
// the run (another terminal, another agent) also lands here and trips it; rerun then.
if (topLevel) {
  const realResults = join(process.env.PRISM_TEST_REAL_HOME!, '.prism', 'results');
  const before = listFiles(realResults);
  process.on('exit', () => {
    let after: Set<string>;
    try {
      after = listFiles(realResults);
    } catch (e) {
      process.stderr.write(`test/aws-guard.ts: could not check ${realResults} for files the run wrote: ${(e as Error).message}\n`);
      process.exitCode = 1;
      return;
    }
    const added = [...after].filter((f) => !before.has(f));
    if (!added.length) return;
    process.stderr.write(`test/aws-guard.ts: the run wrote ${added.length} file(s) under the real ${realResults}:\n${added.map((f) => `  ${f}`).join('\n')}\n`);
    process.exitCode = 1;
  });
}

/** Set to '' (not removed), so a child process cannot pick one up from anywhere else either. */
export const EMPTIED_AWS_VARS = [
  'AWS_PROFILE', 'AWS_DEFAULT_PROFILE', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_SECURITY_TOKEN',
  'AWS_WEB_IDENTITY_TOKEN_FILE', 'AWS_ROLE_ARN', 'AWS_CONTAINER_CREDENTIALS_FULL_URI', 'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI',
  'AWS_CONTAINER_AUTHORIZATION_TOKEN', 'AWS_REGION', 'AWS_DEFAULT_REGION',
];

if (!(process.env.PATH ?? '').startsWith(BLOCK_DIR + ':')) process.env.PATH = `${BLOCK_DIR}:${process.env.PATH ?? ''}`;
process.env.AWS_EC2_METADATA_DISABLED = 'true';
for (const k of EMPTIED_AWS_VARS) process.env[k] = '';

const found = spawnSync('sh', ['-c', 'command -v aws'], { encoding: 'utf8' }).stdout.trim();
let ok = false;
try { ok = !!found && realpathSync(found) === realpathSync(join(BLOCK_DIR, 'aws')); } catch { ok = false; }
if (!ok) {
  process.stderr.write(`test/aws-guard.ts: refusing to run: \`aws\` on PATH is ${found || 'missing'}, not the blocking stub in ${BLOCK_DIR}.\n`);
  process.exit(2);
}
