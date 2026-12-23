/**
 * The Settings page's Run buttons: a fixed allowlist of action ids, each mapped
 * here (server side) to a fixed argv for this CLI's own binary, or for npm in
 * the one update action (`npm install -g @prism-d1/cli@latest`).
 *
 * Safety properties, enforced in start():
 *   - spawn(process.execPath, [cli entry, ...fixed args]) (or npm's path from
 *     PATH with fixed args) with shell:false and
 *     stdin closed, so prompts take their no-terminal path and nothing is parsed
 *     by a shell;
 *   - the request names an action id and nothing else free-form: a repo is an
 *     id resolved against the dashboard's own scan list (never a client path),
 *     the only text input is a collector URL for team mode, validated as
 *     https with a hostname, no userinfo, at most 2048 characters, and
 *     aws-connect's profile and region must each be one of the names the
 *     server lists itself (awsChoices: section names of ~/.aws/config and
 *     ~/.aws/credentials, read fresh; the fixed region list);
 *   - one action at a time, each with a timeout;
 *   - output is redacted before it leaves the server, and every run is
 *     appended to ~/.prism/logs/dashboard-actions.log (time, id, repo name,
 *     exit code; never output or URLs);
 *   - only three kinds of action write to AWS, all from the Security Agent
 *     page: security code-review --no-wait (and its --force ids, the dialog's
 *     "Start another anyway" while a review is pending) and security
 *     threat-model --no-wait (an S3 upload of the repo at HEAD and one started
 *     job), and security pentest --yes / --cleanup (a temporary environment
 *     deployed and a pentest started, or one run's environment torn down).
 *     They need confirm: true and a passing writeGate (the page's setup
 *     gate passes in the repo, and the agent-space lookup's account is still
 *     the one the credentials resolve to), and the page's dialog names the
 *     account and region. The pentest actions' extra arguments (the picker's
 *     choice, or the run to clean up) are built by RunnerDeps.pentestArgs from
 *     checked input, never passed through. enable security stays copy-only;
 *   - AWS actions get --profile and --region from the server's own
 *     resolution for that repo (awsArgs), or from the connected account
 *     (connectionArgs, AccountGuard), never from the request; aws-connect is
 *     the one exception above.
 */
import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { createHash } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { appendFileSync, closeSync, mkdirSync, openSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PROFILE_RE, REGION_RE } from '../aws/connection.js';
import { EXIT_PENDING } from '../security/errors.js';
import { settingError, type Scope } from '../codewatch/reviewer-settings.js';
import { maskHome, redact } from '../utils/redact.js';
import { tildeHome } from './payload.js';
import { runWrittenSince, type RunStatus } from './security-runs.js';
import { PENTEST_RUN_ENV } from '../security/pentest-deploy.js';
import { npmEnvPath, type UpdateNpm } from './update-npm.js';

export type ActionId = 'codewatch-repo' | 'codewatch-repo-all' | 'codewatch-global'
  | 'codewatch-reviewer-clone' | 'codewatch-reviewer-team' | 'codewatch-reviewer-global'
  | 'codewatch-reviewer-clone-reset' | 'codewatch-reviewer-team-reset' | 'codewatch-reviewer-global-reset' | 'codewatch-reviewer-apply-all'
  | 'codeburn-local' | 'codeburn-systemd' | 'codeburn-team' | 'codeburn-team-yes' | 'codeburn-team-rerun'
  | 'codeburn-remove' | 'codeburn-status' | 'codeburn-setup' | 'team-info'
  | 'aws-connect' | 'aws-connect-status' | 'aws-disconnect' | 'accountguard-check' | 'accountguard-recommend'
  | 'agent-hooks-kiro' | 'agent-hooks-kiro-global' | 'agent-hooks-claude' | 'agent-hooks-claude-global'
  | 'agent-hooks-kiro-remove' | 'agent-hooks-kiro-global-remove' | 'agent-hooks-claude-remove' | 'agent-hooks-claude-global-remove'
  | 'kirocrew-app' | 'update-cli'
  | 'security-status' | 'security-dry-run' | 'security-findings' | 'security-threats' | 'security-pentest-findings'
  | 'security-code-review' | 'security-code-review-full' | 'security-threat-model'
  | 'security-code-review-force' | 'security-code-review-full-force'
  | 'security-pentest-start' | 'security-pentest-cleanup';

export interface ActionDef {
  label: string;
  /** Fixed arguments: after this CLI's entry script, or after `npm` when program is npm. codeburn-team appends the validated URL. */
  args: readonly string[];
  /** Runs npm (found on PATH) instead of this CLI. Not offered on Windows, where npm is a .cmd that needs a shell. */
  program?: 'npm';
  /** Runs inside a repo picked from the scan list. */
  repo?: true;
  /** Takes the collector URL. */
  url?: true;
  /** Appends the sync URL codeburn stores on this machine (RunnerDeps.storedSyncUrl), never one from the request. */
  storedUrl?: true;
  /** Refused when codeburn is not on PATH (RunnerDeps.codeburnInstalled), so its --yes cannot install it. */
  needsCodeburn?: true;
  /** Needs `confirm: true` in the request (a second confirmation on the page). */
  confirm?: true;
  /** Makes read-only AWS calls (describe/get/list) only. */
  readOnlyAws?: true;
  /** Linux with a working `systemctl --user` only. */
  systemd?: true;
  /** Installs software from the npm registry (shown in the confirm dialog). */
  installs?: true;
  /** Runs in the repo with --profile and --region appended from the server's resolution for that repo (RunnerDeps.awsArgs). */
  awsTarget?: true;
  /** Writes to AWS (an S3 upload and a started job). Needs confirm and a passing RunnerDeps.writeGate. */
  writesAws?: true;
  /** One line the confirm dialog adds (what else the run does on this machine). */
  note?: string;
  /** Takes `profile` and `region` from the request, each checked against the server's own lists (RunnerDeps.awsChoices). */
  choose?: true;
  /**
   * Takes `reviewer` and/or `model` from the request for `prism-cli codewatch reviewer` at this scope, checked
   * server side (settingError: REVIEWER_IDS, MODEL_ID_RE, no leading '-') and appended as --reviewer / --model.
   */
  pick?: Scope;
  /**
   * A pentest action: `choice` takes the picker's dockerfile, app_dir, port and health_path; `run` takes a run id.
   * RunnerDeps.pentestArgs checks them and returns the flags to append; absent, the action is refused.
   */
  pentest?: 'choice' | 'run';
  /**
   * Runs in its own detached process (1.21.7, Start pentest): RunnerDeps.detach writes its run record first, the
   * runner starts the command with its output in the run's log file and answers at once. It does not hold the lock,
   * timeoutMs does not apply, and it survives the dashboard (and its stdio host) going away.
   */
  detached?: true;
  /** Appends every repo of the server's scan list (absolute paths it found itself), one argument each. */
  allRepos?: true;
  /** Appends --profile/--region of the connected account (RunnerDeps.connectionArgs); refused when none is connected. */
  connected?: true;
  /** Runs in the home directory, so account-level results land in ~/.prism/results/. */
  inHome?: true;
  /** With confirm: the checkbox text in the page's dialog. */
  confirmLabel?: string;
  /** The exit code that means "the job has no verdict yet" (EXIT_PENDING): shown as still running, not as a failure. */
  pendingExit?: number;
  timeoutMs: number;
}

/** The package the update action installs. A fixed string: the page sends only the action id. */
export const UPDATE_PACKAGE = '@prism-d1/cli@latest';

const MIN = 60_000;
/** enable agent-hooks for one client and scope; project scope runs in the repo the dashboard started in. */
const hooks = (client: 'kiro' | 'claude', global: boolean, remove: boolean): ActionDef => ({
  label: `${remove ? 'Remove' : 'Install'} the ${client} agent hooks (${global ? 'global' : 'this project'})`,
  args: ['enable', 'agent-hooks', '--client', client, ...(global ? ['--global'] : []), ...(remove ? ['--uninstall'] : [])],
  timeoutMs: MIN,
});
export const ACTIONS: Record<ActionId, ActionDef> = {
  'codewatch-repo': { label: 'Enable codewatch in this repo', args: ['enable', 'codewatch'], repo: true, timeoutMs: 2 * MIN },
  'codewatch-global': { label: 'Enable codewatch for every repo', args: ['enable', 'codewatch', '--global'], timeoutMs: 2 * MIN },
  // The per-repo install in every repo of the server's own scan list; the CLI skips opted-out repos and repos that have the hooks.
  'codewatch-repo-all': { label: 'Install codewatch in all repos', args: ['enable', 'codewatch', '--repos'], allRepos: true, confirm: true, timeoutMs: 15 * MIN,
    confirmLabel: 'Yes, install codewatch in each repo that does not have it',
    note: "Runs prism-cli enable codewatch --yes in each repo found that does not have the hooks (opted-out repos are skipped): hooks in the repo's own .git/hooks (a hook already there is kept and runs first; core.hooksPath is not changed), plus .prism/ rules and config, .gitleaks.toml and a .gitignore entry." },
  // The repo page's reviewer and model: git config or .prism/config.json only, in the picked repo. No AWS, no network.
  'codewatch-reviewer-clone': { label: 'Override the reviewer and model for this repo', args: ['codewatch', 'reviewer', '--scope', 'clone'], repo: true, pick: 'clone', timeoutMs: MIN,
    note: 'Writes git config --local prism.reviewer and prism.<tool>Model in this repo only (just you; nothing to commit). It wins over your default and the team file\'s reviewer.' },
  'codewatch-reviewer-team': { label: 'Set the team default reviewer and model', args: ['codewatch', 'reviewer', '--scope', 'team'], repo: true, pick: 'team', confirm: true, timeoutMs: MIN,
    confirmLabel: 'Yes, change .prism/config.json (a repo file I will commit; the CI eval gate reads it too)',
    note: 'Writes eval.reviewer / eval.model in .prism/config.json and keeps every other key. Commit it to share the change.' },
  'codewatch-reviewer-global': { label: 'Set my default reviewer and model for all repos', args: ['codewatch', 'reviewer', '--scope', 'global'], pick: 'global', timeoutMs: MIN,
    note: 'Writes git config --global prism.reviewer and prism.<tool>Model. A repo\'s own override wins over it, and a team eval.model set for that reviewer wins over the model.' },
  // "Apply to all repos": the server appends every repo of its own scan list (never a path from the request).
  'codewatch-reviewer-apply-all': { label: 'Apply my default to all repos', args: ['codewatch', 'reviewer', '--clear-overrides'], allRepos: true, confirm: true, timeoutMs: 2 * MIN,
    confirmLabel: 'Yes, remove these repos\' own reviewer and model settings',
    note: 'Removes git config --local prism.reviewer and prism.<tool>Model in every repo listed, so all of them follow your default. Team files (.prism/config.json) are not touched.' },
  'codewatch-reviewer-clone-reset': { label: 'Reset this repo to my default', args: ['codewatch', 'reviewer', '--scope', 'clone', '--reset'], repo: true, timeoutMs: MIN,
    note: 'Unsets prism.reviewer and prism.<tool>Model in this clone\'s git config.' },
  'codewatch-reviewer-team-reset': { label: 'Reset the team default reviewer and model', args: ['codewatch', 'reviewer', '--scope', 'team', '--reset'], repo: true, confirm: true, timeoutMs: MIN,
    confirmLabel: 'Yes, remove eval.reviewer and eval.model from .prism/config.json (a repo file I will commit)',
    note: 'Removes eval.reviewer and eval.model from .prism/config.json and keeps every other key.' },
  'codewatch-reviewer-global-reset': { label: 'Remove my default reviewer and model', args: ['codewatch', 'reviewer', '--scope', 'global', '--reset'], timeoutMs: MIN,
    note: 'Unsets git config --global prism.reviewer, prism.kiroModel and prism.claudeModel.' },
  'codeburn-local': { label: 'Keep usage local', args: ['enable', 'codeburn', '--local'], timeoutMs: 2 * MIN },
  'codeburn-systemd': { label: 'Schedule with a systemd user timer', args: ['enable', 'codeburn', '--schedule', 'systemd'], systemd: true, timeoutMs: 5 * MIN },
  // codeburn sync setup opens a browser to sign in, so this one gets longer.
  'codeburn-team': { label: "Sync to my team's PRISM", args: ['enable', 'codeburn', '--url'], url: true, timeoutMs: 10 * MIN },
  // Over an existing sync config (1.21.13). --yes: there is no terminal to answer enable codeburn's question; the page's
  // dialog, which names both URLs, is the confirmation. needsCodeburn: refused when codeburn is missing, so --yes never
  // installs it from here (Set up codeburn does that, with its own dialog).
  'codeburn-team-yes': { label: 'Switch the codeburn sync URL', args: ['enable', 'codeburn', '--yes', '--url'], url: true, confirm: true, needsCodeburn: true, timeoutMs: 10 * MIN,
    confirmLabel: 'Yes, replace this machine\'s codeburn sync setup and sign in again',
    note: 'Runs codeburn sync setup for the new URL: you sign in again in a browser, and codeburn then pushes your usage there.' },
  // The same URL again (sign in again): the URL codeburn stores on this machine, read server side (RunnerDeps.storedSyncUrl).
  'codeburn-team-rerun': { label: 'Re-run the codeburn sync setup', args: ['enable', 'codeburn', '--yes', '--url'], storedUrl: true, confirm: true, needsCodeburn: true, timeoutMs: 10 * MIN,
    confirmLabel: 'Yes, run the codeburn sync setup again and sign in again',
    note: 'Runs codeburn sync setup again for the URL codeburn already syncs to: you sign in again in a browser.' },
  'codeburn-remove': { label: 'Remove the sync schedule', args: ['enable', 'codeburn', '--remove'], confirm: true, confirmLabel: 'Yes, remove the scheduled codeburn sync push from this machine', timeoutMs: 2 * MIN },
  'codeburn-status': { label: 'codeburn status', args: ['enable', 'codeburn', '--status'], timeoutMs: MIN },
  // The Dashboard's Spend card when codeburn is missing (1.21.8). --yes: no terminal to answer the install prompt; the
  // page's confirm dialog is the confirmation. No mode flag: the mode already saved here, else local only.
  'codeburn-setup': { label: 'Set up codeburn', args: ['enable', 'codeburn', '--yes'], installs: true, confirm: true, timeoutMs: 5 * MIN,
    confirmLabel: 'Yes, install codeburn from the npm registry on this machine',
    note: 'Installs codeburn with npm (npm install -g codeburn) when it is missing, then sets up its usage sync in the mode saved on this machine: local only by default (no endpoint, no schedule), or the scheduled push to your team\'s PRISM when this machine already syncs there.' },
  'team-info': { label: 'Team stack info (read-only)', args: ['team', 'info'], readOnlyAws: true, timeoutMs: 2 * MIN },
  // Settings › AWS: prism-cli aws connect. Read-only in AWS; writes only ~/.prism/aws.json (no credentials).
  'aws-connect': { label: 'Connect the AWS account', args: ['aws', 'connect'], choose: true, readOnlyAws: true, timeoutMs: 2 * MIN,
    note: 'It checks the profile with sts get-caller-identity and reads the account alias, Organizations and the attached IAM policies, then saves the profile name, region, account id and alias in ~/.prism/aws.json. No credentials are stored.' },
  'aws-connect-status': { label: 'Show the saved AWS connection', args: ['aws', 'connect', '--status'], readOnlyAws: true, timeoutMs: MIN },
  'aws-disconnect': { label: 'Disconnect the AWS account', args: ['aws', 'connect', '--clear'], confirm: true, confirmLabel: 'Yes, remove the saved AWS connection from this machine', timeoutMs: MIN,
    note: 'Removes ~/.prism/aws.json. Nothing in AWS is changed; AWS commands then use the default credential chain.' },
  // AccountGuard: the connected account, from ~, so the results land in ~/.prism/results/.
  'accountguard-check': { label: 'Run aws check', args: ['aws', 'check'], connected: true, inHome: true, readOnlyAws: true, timeoutMs: 10 * MIN,
    note: 'Every call is a describe, get or list across IAM, Budgets, Cost Explorer, CloudWatch, GuardDuty, Security Hub, CloudTrail, S3, EC2, CloudFormation, SSM and Bedrock. The result is saved to ~/.prism/results/.' },
  'accountguard-recommend': { label: 'Run aws recommend', args: ['aws', 'recommend'], connected: true, inHome: true, timeoutMs: MIN,
    note: 'No AWS call: it reads the latest aws check result and prints the ranked fixes (the list on this page).' },
  'agent-hooks-kiro': hooks('kiro', false, false),
  'agent-hooks-kiro-global': hooks('kiro', true, false),
  'agent-hooks-claude': hooks('claude', false, false),
  'agent-hooks-claude-global': hooks('claude', true, false),
  'agent-hooks-kiro-remove': hooks('kiro', false, true),
  'agent-hooks-kiro-global-remove': hooks('kiro', true, true),
  'agent-hooks-claude-remove': hooks('claude', false, true),
  'agent-hooks-claude-global-remove': hooks('claude', true, true),
  // --yes: there is no terminal to answer its prompt; the page's confirm dialog is the confirmation.
  'kirocrew-app': { label: 'Install or update the PRISM Kiro Crew app', args: ['enable', 'kirocrew', '--yes'], timeoutMs: 5 * MIN },
  'update-cli': { label: 'Update prism-cli from npm', args: ['i', '-g', UPDATE_PACKAGE], program: 'npm', installs: true, timeoutMs: 10 * MIN },
  // The Security Agent page. Each runs in the picked repo, as a user would run it there.
  'security-status': { label: 'Security Agent status (read-only)', args: ['enable', 'security', '--status'], repo: true, awsTarget: true, readOnlyAws: true, timeoutMs: 3 * MIN },
  'security-dry-run': { label: 'Security Agent setup plan (dry run)', args: ['enable', 'security', '--dry-run'], repo: true, awsTarget: true, readOnlyAws: true, timeoutMs: 10 * MIN,
    note: 'Runs cdk synth and cdk diff on this machine. The first run installs the CDK app\'s npm packages into prism-cli\'s own infra folder.' },
  'security-findings': { label: 'Fetch code review findings', args: ['security', 'findings'], repo: true, awsTarget: true, readOnlyAws: true, pendingExit: EXIT_PENDING, timeoutMs: 3 * MIN, note: 'Saves the findings to the central result store (~/.prism/results/repos/) and reads legacy .prism/results/.' },
  'security-threats': { label: 'Fetch threat model threats', args: ['security', 'threats'], repo: true, awsTarget: true, readOnlyAws: true, pendingExit: EXIT_PENDING, timeoutMs: 3 * MIN, note: 'Saves the threats to the central result store (~/.prism/results/repos/) and reads legacy .prism/results/.' },
  'security-pentest-findings': { label: 'Fetch pentest findings', args: ['security', 'findings', '--pentest'], repo: true, awsTarget: true, readOnlyAws: true, pendingExit: EXIT_PENDING, timeoutMs: 3 * MIN, note: 'Saves the findings to the central result store (~/.prism/results/repos/) and reads legacy .prism/results/.' },
  'security-code-review': { label: 'Start a code review of this branch', args: ['security', 'code-review', '--no-wait'], repo: true, awsTarget: true, writesAws: true, confirm: true, timeoutMs: 5 * MIN },
  'security-code-review-full': { label: 'Start a code review of the whole repo', args: ['security', 'code-review', '--full', '--no-wait'], repo: true, awsTarget: true, writesAws: true, confirm: true, timeoutMs: 5 * MIN },
  'security-threat-model': { label: 'Start a threat model', args: ['security', 'threat-model', '--no-wait'], repo: true, awsTarget: true, writesAws: true, confirm: true, timeoutMs: 5 * MIN },
  // "Start another anyway": the same, while a review of this code review is pending (code-review refuses that without --force).
  'security-code-review-force': { label: 'Start another code review of this branch', args: ['security', 'code-review', '--no-wait', '--force'], repo: true, awsTarget: true, writesAws: true, confirm: true, timeoutMs: 5 * MIN },
  'security-code-review-full-force': { label: 'Start another code review of the whole repo', args: ['security', 'code-review', '--full', '--no-wait', '--force'], repo: true, awsTarget: true, writesAws: true, confirm: true, timeoutMs: 5 * MIN },
  // The pentest buttons (1.21.6), with the picker's --app-dir/--dockerfile/--port/--health-path appended by pentestArgs.
  // --yes: no terminal to answer the prompt; the page's dialog is the confirmation. No --wait: the job runs for hours, and
  // the dashboard's background --status check tears the environment down when it finishes. Detached (1.21.7): the deploy
  // (10-20+ min) runs in the background with its run record written first (status deploying), so timeoutMs does not apply
  // to it (it stays because every action has one); the drawer links to the run.
  'security-pentest-start': { label: 'Start a pentest', args: ['security', 'pentest', '--yes'], repo: true, awsTarget: true, writesAws: true, confirm: true, pentest: 'choice', detached: true, timeoutMs: 45 * MIN },
  // 90 min: teardown waits up to 10 min for the agent's network interfaces, up to 30 min for the stack deletion, then once more of each.
  'security-pentest-cleanup': { label: 'Clean up the pentest environment', args: ['security', 'pentest', '--cleanup'], repo: true, awsTarget: true, writesAws: true, confirm: true, pentest: 'run', timeoutMs: 90 * MIN },
};

const isActionId = (x: unknown): x is ActionId => typeof x === 'string' && Object.prototype.hasOwnProperty.call(ACTIONS, x);

export const MAX_URL_LENGTH = 2048;

/** null when `s` is an acceptable collector URL, else why not. */
export function collectorUrlError(s: unknown): string | null {
  if (typeof s !== 'string' || !s) return 'a collector URL is required';
  if (s.length > MAX_URL_LENGTH) return `the URL is longer than ${MAX_URL_LENGTH} characters`;
  if (/[\s\u0000-\u001f\u007f]/.test(s)) return 'the URL contains spaces or control characters';
  let u: URL;
  try { u = new URL(s); } catch { return 'not a valid URL'; }
  if (u.protocol !== 'https:') return 'the URL must start with https://';
  if (!u.hostname) return 'the URL has no hostname';
  if (u.username || u.password || /^https:\/\/[^/?#]*@/i.test(s)) return 'the URL must not contain a user name or password';
  return null;
}

/** Stable id for a scanned repo: never a path the client could choose. */
export function repoId(path: string): string {
  return createHash('sha256').update(path).digest('hex').slice(0, 16);
}

export { redact };

const realHome = (h: string) => { try { return h ? realpathSync(h) : h; } catch { return h; } };

/** This CLI's own entry script: dist/bin/prism-cli.js beside dist/src/dashboard/. */
export function cliEntry(): string {
  return fileURLToPath(new URL('../../bin/prism-cli.js', import.meta.url));
}

export interface ScanRepo { id: string; name: string; path: string }

export type SpawnFn = (file: string, args: string[], opts: SpawnOptions) => ChildProcess;

export interface RunnerDeps {
  execPath: string;
  entry: string;
  /** Where repo-less actions run (the dashboard's working directory). */
  cwd: string;
  home: string;
  repos(): Promise<ScanRepo[]>;
  systemdAvailable(): boolean;
  /** The npm beside this Node and its global prefix, for the update action, or why not (update-npm.ts). Absent: refused. */
  updateNpm?: () => UpdateNpm;
  platform: NodeJS.Platform;
  spawn?: SpawnFn;
  now?: () => Date;
  /** Called after each action finishes (the dashboard drops its cached payload). */
  onDone?: () => void;
  /** --profile/--region for an awsTarget action in `repo`, resolved by the server. Absent: none appended. */
  awsArgs?: (repo: ScanRepo) => string[];
  /** For a pentest action: the flags to append, from the request's checked choice or run id, else why not. Absent: refused. */
  pentestArgs?: (id: ActionId, repo: ScanRepo, body: Record<string, unknown>) => { args: string[] } | { error: string; status: number } | Promise<{ args: string[] } | { error: string; status: number }>;
  /** For a writesAws action: null to allow it, else why not (no current lookup, no space, no bucket, another account). Absent: refused. */
  writeGate?: (id: ActionId, repo: ScanRepo) => string | null | Promise<string | null>;
  /** For aws-connect: the profile names and regions the server lists itself, read fresh on each call. Absent: aws-connect is refused. */
  awsChoices?: () => { profiles: string[]; regions: string[] };
  /** For AccountGuard: --profile/--region of the connected account, or null when none is connected. */
  connectionArgs?: () => string[] | null;
  /**
   * For a detached action: writes its run record and names it, its log file (absolute) and how to mark it failed
   * if the process cannot start; else why not. Absent: detached actions are refused.
   */
  detach?: (id: ActionId, repo: ScanRepo, body: Record<string, unknown>) => { run: string; log: string; failed: (reason: string) => void } | { error: string; status: number };
  /** Finds the run a Security Agent action wrote (default: security-runs.ts runWrittenSince); a test seam. */
  runWritten?: typeof runWrittenSince;
  /** For a storedUrl action: the URL codeburn syncs to on this machine (configuredSyncUrl), or null. Absent: refused. */
  storedSyncUrl?: () => string | null;
  /** For a needsCodeburn action: whether codeburn is on PATH. Absent: refused. */
  codeburnInstalled?: () => boolean;
  /** The GET that hands a pasted sign-in return address to codeburn's listener (default loopbackGet); a test seam. */
  loopbackGet?: LoopbackGet;
  /** Kill grace after SIGTERM. */
  killGraceMs?: number;
  /** After the child exits, how long to keep reading output a process it started may still write (default EXIT_GRACE_MS). */
  exitGraceMs?: number;
}

/**
 * 'close' waits for every stdio pipe to close, so a process the command left behind holding its
 * stdout/stderr would keep the action "running" (and the lock taken) forever. The run ends this
 * long after the child's own 'exit' instead, and the pipes are dropped.
 */
export const EXIT_GRACE_MS = 2000;

export interface ApiResult { status: number; json: unknown }

export interface ActionStatus {
  state: 'idle' | 'running' | 'done';
  runId?: number;
  action?: ActionId;
  repo?: string | null;
  command?: string;
  cwd?: string;
  output?: string;
  exitCode?: number | null;
  /**
   * When done: ok (exit 0), pending (the action's pendingExit: the job is still running), nothing (a branch
   * code review that exited 0 and saved no run: its diff was empty, so it started nothing), else failed.
   */
  outcome?: 'ok' | 'pending' | 'nothing' | 'failed' | 'detached';
  /** The repo's id (from the scan list) for a repo action, so the drawer can offer the next action there. */
  repoId?: string | null;
  timedOut?: boolean;
  startedAt?: string;
  finishedAt?: string | null;
  /**
   * A Security Agent action that saved a run: the repo id, the run id (its
   * result file) and the run's status, for the drawer's "View findings" link.
   * Read from the file the command wrote, never from its output.
   */
  result?: { repo: string; run: string; status: RunStatus } | null;
  /** codeburn-team(-yes): the sign-in link codeburn sync setup printed, for a machine where no browser opened. */
  signIn?: SignIn | null;
}

/** The sign-in page codeburn sync setup asks for, and the loopback port its login returns to on this machine. */
export interface SignIn { url: string; callbackPort: number | null }

const CODEBURN_SETUP_ACTIONS = new Set<ActionId>(['codeburn-team', 'codeburn-team-yes', 'codeburn-team-rerun']);

/**
 * The sign-in link in `codeburn sync setup` output. codeburn (0.9.24 to 0.9.28) prints, on stderr,
 * "If the browser doesn't open, visit:" and the authorization URL on the next line, whose redirect_uri
 * is http://127.0.0.1:<port>/callback on the machine running it. It has no no-browser or device-code
 * flag. Only an https URL is returned (codeburn refuses any other), so the page can link it.
 */
export function signInLink(output: string): SignIn | null {
  const m = /If the browser doesn't open, visit:\s*\n\s*(\S+)/.exec(output);
  if (!m) return null;
  let u: URL;
  try { u = new URL(m[1]); } catch { return null; }
  if (u.protocol !== 'https:' || u.username || u.password) return null;
  let port: number | null = null;
  try {
    const r = new URL(u.searchParams.get('redirect_uri') ?? '');
    if (r.hostname === '127.0.0.1' && /^\d+$/.test(r.port)) port = Number(r.port);
  } catch { /* no loopback redirect: no port to forward */ }
  return { url: u.href, callbackPort: port };
}

/** The longest return address accepted: codeburn's own code and state are short; an IdP may add a few parameters. */
export const MAX_RETURN_URL_LENGTH = 4096;

/**
 * The address the browser ended on after the codeburn sign-in (1.21.14), checked against the sign-in of the
 * setup that is running now: http, host exactly 127.0.0.1 (codeburn listens there only, not on ::1, so
 * localhost is refused), the port and path of that sign-in's redirect_uri, its state, and a code or an error.
 * Answers the path and query to send to codeburn's listener, or why not. The message never quotes the URL.
 */
export function signInReturnTarget(s: unknown, si: SignIn | null): { port: number; path: string } | { error: string } {
  const no = (error: string) => ({ error });
  if (!si || !si.callbackPort) return no('this sign-in has no return address on this machine to complete');
  if (typeof s !== 'string' || !s) return no('paste the address your browser ended on');
  if (s.length > MAX_RETURN_URL_LENGTH) return no(`the address is longer than ${MAX_RETURN_URL_LENGTH} characters`);
  if (/[\s\u0000-\u001f\u007f]/.test(s)) return no('the address contains spaces or control characters');
  let u: URL, sign: URL, redirect: URL;
  try { u = new URL(s); } catch { return no('not a valid address'); }
  try { sign = new URL(si.url); redirect = new URL(sign.searchParams.get('redirect_uri') ?? ''); } catch { return no('this sign-in has no return address on this machine to complete'); }
  if (u.protocol !== 'http:') return no('the address must start with http://127.0.0.1');
  if (u.username || u.password || /^http:\/\/[^/?#]*@/i.test(s)) return no('the address must not contain a user name or password');
  // As typed, not only as parsed: the URL parser reads 0x7f000001 or 2130706433 as 127.0.0.1 too.
  if (u.hostname !== '127.0.0.1' || !/^http:\/\/127\.0\.0\.1[:/]/i.test(s)) return no('the address must be on 127.0.0.1 (where codeburn waits for the sign-in)');
  if (u.port !== String(si.callbackPort)) return no(`the address must be on port ${si.callbackPort}, the port this sign-in returns to`);
  if (u.pathname !== redirect.pathname) return no(`the address must be ${redirect.pathname} on that port`);
  if (u.hash) return no('the address must not have a # part');
  const state = u.searchParams.get('state');
  if (!state || state !== sign.searchParams.get('state')) return no('the address is from another sign-in (its state does not match the one running now)');
  if (!u.searchParams.get('code') && !u.searchParams.get('error')) return no('the address has no code: sign in first, then paste the address your browser ended on');
  return { port: si.callbackPort, path: u.pathname + u.search };
}

/** How long codeburn's listener gets to answer the forwarded return address. */
export const SIGN_IN_RETURN_TIMEOUT_MS = 10_000;
const SIGN_IN_RETURN_MAX_BODY = 4096;

export interface LoopbackAnswer { status: number; type: string; body: string }
/** One GET to 127.0.0.1:<port><path>: no redirect is followed (node:http never does), a short timeout, a small body. */
export type LoopbackGet = (port: number, path: string, timeoutMs: number) => Promise<LoopbackAnswer>;

export const loopbackGet: LoopbackGet = (port, path, timeoutMs) => new Promise((resolve, reject) => {
  const req = httpRequest({ host: '127.0.0.1', port, path, method: 'GET', agent: false, headers: { Accept: 'text/html, text/plain' } }, (res) => {
    let body = '';
    res.setEncoding('utf8');
    res.on('data', (c: string) => { if (body.length < SIGN_IN_RETURN_MAX_BODY) body += c.slice(0, SIGN_IN_RETURN_MAX_BODY - body.length); });
    res.on('end', () => resolve({ status: res.statusCode ?? 0, type: String(res.headers['content-type'] || ''), body }));
    res.on('error', reject);
  });
  // A deadline for the whole exchange, not only an idle socket (a listener trickling bytes cannot hold it open).
  const deadline = setTimeout(() => req.destroy(Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' })), timeoutMs);
  deadline.unref();
  req.on('close', () => clearTimeout(deadline));
  req.on('error', reject);
  req.end();
});

/** codeburn's answer as one plain sentence. Its own text is quoted only when it is a short plain-text line. */
export function signInReturnMessage(a: LoopbackAnswer): { ok: boolean; message: string } {
  if (a.status === 200) return { ok: true, message: 'codeburn accepted the sign-in. It finishes the setup now; its output follows below.' };
  const line = /^text\/plain/i.test(a.type) && /^[A-Za-z0-9 .,'()-]{1,120}$/.test(a.body.trim()) ? `: ${a.body.trim()}` : '';
  if (a.status === 400 && /Login failed/.test(a.body)) return { ok: false, message: 'codeburn says the sign-in failed (the identity provider returned an error). Run the setup again.' };
  return { ok: false, message: `codeburn refused the address (HTTP ${a.status}${line}).` };
}

/** Actions that write a Security Agent result file in their repo. */
const RESULT_ACTIONS = new Set<ActionId>(['security-findings', 'security-threats', 'security-pentest-findings', 'security-code-review', 'security-code-review-full', 'security-threat-model', 'security-code-review-force', 'security-code-review-full-force',
  'security-pentest-start', 'security-pentest-cleanup']);

/** Branch code reviews: the only actions that can exit 0 having started nothing (no changes against the base). */
const BRANCH_REVIEW = new Set<ActionId>(['security-code-review', 'security-code-review-force']);

const MAX_OUTPUT = 256 * 1024;
const ALLOWED_KEYS = new Set(['action', 'repo', 'url', 'confirm', 'profile', 'region', 'reviewer', 'model', 'dockerfile', 'app_dir', 'port', 'health_path', 'run']);
const PENTEST_KEYS = ['dockerfile', 'app_dir', 'port', 'health_path', 'run'];
/** A value the CLI accepts as a profile or region name (aws/connection.ts) that cannot be read as a flag. */
const argValue = (v: string, re: RegExp) => re.test(v) && !v.startsWith('-');

/** The command as shown on the page: `prism-cli <args>`, or `npm <args>`. Arguments are fixed words or the validated https URL. */
export function displayCommand(args: readonly string[], program: ActionDef['program'] = undefined): string {
  return [program ?? 'prism-cli', ...args.map((a) => (/^[A-Za-z0-9_./:=@%+,-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`))].join(' ');
}

export function actionLogPath(home: string): string {
  return join(home, '.prism', 'logs', 'dashboard-actions.log');
}

/** Repo names go into a one-line log: anything but name characters becomes _. */
const logSafe = (s: string) => s.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120);

export class ActionRunner {
  private cur: (ActionStatus & { buf: string }) | null = null;
  private busy = false;
  private seq = 0;
  /** The running action's process, while there is one. */
  private child: ChildProcess | null = null;
  /** True while a pasted sign-in return address is being sent to codeburn (signInReturn). */
  private returning = false;
  constructor(private d: RunnerDeps) {}

  /** Stops the running action, if any (SIGTERM): `dashboard --serve-stdio` calls it when its parent goes away, so no action outlives it. */
  stop(): void {
    this.child?.kill('SIGTERM');
  }

  /** True while an action (or Check now) holds the lock. */
  get running(): boolean { return this.busy; }

  /** Runs `fn` under the same one-at-a-time lock as the actions. */
  async exclusive<T>(fn: () => T | Promise<T>): Promise<ApiResult> {
    if (this.busy) return { status: 409, json: { error: 'another action is running; wait for it to finish' } };
    this.busy = true;
    try { return { status: 200, json: await fn() }; } finally { this.busy = false; }
  }

  available(id: ActionId): boolean {
    return this.unavailable(id) === null;
  }

  /** Why the action cannot run on this machine, or null when it can. */
  unavailable(id: ActionId): string | null {
    const a = ACTIONS[id];
    if (a.program === 'npm') {
      const n = this.d.updateNpm?.() ?? { reason: 'not available here' };
      return 'reason' in n ? n.reason : null;
    }
    if (a.systemd && !(this.d.platform === 'linux' && this.d.systemdAvailable())) return 'needs systemd --user (Linux)';
    return null;
  }

  /** The global npm prefix the update action installs into, or null when it cannot run. */
  updatePrefix(): string | null {
    const n = this.d.updateNpm?.();
    return n && 'prefix' in n ? n.prefix : null;
  }

  /**
   * POST /api/action/sign-in-return {url} (1.21.14): the address the browser ended on after the codeburn sign-in,
   * when that browser is on another machine than codeburn's listener. Only while a codeburn sync setup runs and has
   * printed its sign-in; signInReturnTarget checks the address against that sign-in, then this server (on codeburn's
   * machine) makes the one GET to 127.0.0.1:<port>. The address, its code and state are never logged or echoed.
   */
  async signInReturn(body: unknown): Promise<ApiResult> {
    const bad = (error: string, status = 400): ApiResult => ({ status, json: { error } });
    if (!body || typeof body !== 'object' || Array.isArray(body)) return bad('expected a JSON object');
    const b = body as Record<string, unknown>;
    const extra = Object.keys(b).filter((k) => k !== 'url');
    if (extra.length) return bad(`unexpected field ${extra[0]}`);
    const c = this.cur;
    if (!c || c.state !== 'running' || !c.action || !CODEBURN_SETUP_ACTIONS.has(c.action)) return bad('no codeburn sign-in is waiting: run Sync to team (or Re-run sync setup) first', 409);
    const t = signInReturnTarget(b.url, signInLink(c.buf));
    if ('error' in t) return bad(t.error);
    if (this.returning) return bad('the last address is still being sent to codeburn; wait for it', 409);
    this.returning = true;
    const runId = c.runId;
    try {
      const a = await (this.d.loopbackGet ?? loopbackGet)(t.port, t.path, SIGN_IN_RETURN_TIMEOUT_MS);
      const m = signInReturnMessage(a);
      // Another run started while the GET was out: codeburn's answer is about the earlier sign-in.
      if (this.cur?.runId !== runId) return bad('that sign-in ended while the address was being sent; check the action output', 409);
      return { status: m.ok ? 200 : 502, json: { ok: m.ok, message: m.message, runId } };
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      return bad(code === 'ECONNREFUSED' ? `Nothing is listening on 127.0.0.1:${t.port}: codeburn's sign-in has ended (it waits 5 min). Run the setup again.`
        : code === 'ETIMEDOUT' ? `codeburn did not answer within ${SIGN_IN_RETURN_TIMEOUT_MS / 1000} s.` : 'could not reach codeburn\'s sign-in listener on this machine.', 502);
    } finally { this.returning = false; }
  }

  /** Validates the request, then starts the action. 202 with the command, else 4xx with the reason. */
  async start(body: unknown): Promise<ApiResult> {
    const bad = (error: string, status = 400): ApiResult => ({ status, json: { error } });
    if (!body || typeof body !== 'object' || Array.isArray(body)) return bad('expected a JSON object');
    const b = body as Record<string, unknown>;
    const extra = Object.keys(b).filter((k) => !ALLOWED_KEYS.has(k));
    if (extra.length) return bad(`unexpected field ${extra[0]}`);
    if (!isActionId(b.action)) return bad('unknown action');
    const id = b.action, def = ACTIONS[id];
    const why = this.unavailable(id);
    if (why) return bad(`this action is not available on this machine: ${why}`);
    let repo: ScanRepo | null = null;
    if (def.repo) {
      if (typeof b.repo !== 'string' || !/^[a-f0-9]{16}$/.test(b.repo)) return bad('repo must be an id from the scan list');
      repo = (await this.d.repos()).find((r) => r.id === b.repo) ?? null;
      if (!repo) return bad('repo is not in the scan list');
    } else if (b.repo !== undefined) return bad('this action does not take a repo');
    if (def.url) {
      const e = collectorUrlError(b.url);
      if (e) return bad(`collector URL: ${e}`);
    } else if (b.url !== undefined) return bad('this action does not take a URL');
    // aws-connect: a profile and a region, each one of the names the server lists itself right now. Nothing else is accepted.
    let chosen: string[] = [];
    if (def.choose) {
      const lists = this.d.awsChoices?.();
      if (!lists) return bad('choosing a profile is not available here');
      if (typeof b.profile !== 'string' || !lists.profiles.includes(b.profile) || !argValue(b.profile, PROFILE_RE)) return bad('profile must be one of the profiles listed on the page');
      if (typeof b.region !== 'string' || !lists.regions.includes(b.region) || !argValue(b.region, REGION_RE)) return bad('region must be one of the regions listed on the page');
      chosen = ['--profile', b.profile, '--region', b.region];
    } else if (b.profile !== undefined || b.region !== undefined) return bad('this action does not take a profile or region');
    // codewatch reviewer: a reviewer id and a model id, checked here; nothing else from the request reaches the argv.
    let picked: string[] = [];
    if (def.pick) {
      const err = settingError({ scope: def.pick, reviewer: b.reviewer, model: b.model });
      if (err) return bad(err);
      picked = [...(b.reviewer !== undefined ? ['--reviewer', b.reviewer as string] : []), ...(b.model !== undefined ? ['--model', (b.model as string).trim()] : [])];
    } else if (b.reviewer !== undefined || b.model !== undefined) return bad('this action does not take a reviewer or model');
    if (!def.pentest && PENTEST_KEYS.some((k) => b[k] !== undefined)) return bad('this action does not take a pentest target or run');
    if (def.confirm && b.confirm !== true) return bad('this action needs confirm: true');
    if (b.confirm !== undefined && typeof b.confirm !== 'boolean') return bad('confirm must be true or false');
    if (this.busy) return bad('another action is running; wait for it to finish', 409);
    if (def.needsCodeburn && !this.d.codeburnInstalled?.()) {
      return bad('codeburn is not installed on this machine. Install it first with Set up codeburn (the Dashboard\'s Spend card) or npm install -g codeburn; this action does not install software.', 409);
    }
    let stored: string[] = [];
    if (def.storedUrl) {
      const u = this.d.storedSyncUrl?.() ?? null;
      if (!u || collectorUrlError(u)) return bad('no usable codeburn sync URL is saved on this machine: use Sync to team with the collector URL', 409);
      stored = [u];
    }
    // The pentest flags: built server side from the checked choice or the resolved run (local files only).
    let pentest: string[] = [];
    if (def.pentest) {
      if (!repo || !this.d.pentestArgs) return bad('pentest actions are not available here');
      let r: Awaited<ReturnType<NonNullable<RunnerDeps['pentestArgs']>>>;
      try { r = await this.d.pentestArgs(id, repo, b); } catch (e) { r = { error: `the pentest check failed: ${redact((e as Error).message)}`, status: 400 }; }
      if ('error' in r) return bad(r.error, r.status);
      if (!r.args.every((a) => typeof a === 'string')) return bad('the pentest arguments are not valid');
      pentest = r.args;
    }
    // Checked again on purpose (the first check is above): pentestArgs awaits, and another start can take the lock
    // in the meantime. The first one refuses early, before the pentest checks read any file.
    if (this.busy) return bad('another action is running; wait for it to finish', 409);
    if (def.writesAws) {
      if (!repo) return bad('an AWS-writing action needs a repo');
      // Hold the lock while the gate makes its one read-only call, so nothing else starts in between.
      this.busy = true;
      let why: string | null;
      try { why = this.d.writeGate ? await this.d.writeGate(id, repo) : 'AWS-writing actions are not enabled here'; }
      catch (e) { why = `the write check failed: ${redact((e as Error).message)}`; }
      finally { this.busy = false; }
      if (why) return bad(why, 409);
    }
    const connection = def.connected ? this.d.connectionArgs?.() ?? null : [];
    if (!connection) return bad('no AWS account is connected: connect one in Settings › AWS', 409);
    const target = [...(def.awsTarget && repo && this.d.awsArgs ? this.d.awsArgs(repo) : []), ...connection];
    // Only the two flag names, and values that cannot be read as a flag (no leading '-').
    if (![...target, ...chosen].every((a) => a === '--profile' || a === '--region' || argValue(a, PROFILE_RE))) return bad('the resolved AWS profile or region is not valid');

    // Repo paths the server discovered itself; each is absolute, so none can read as a flag.
    const every = def.allRepos ? (await this.d.repos()).map((r) => r.path) : [];
    if (!every.every((p) => isAbsolute(p) && !p.startsWith('-'))) return bad('a discovered repo path is not absolute');
    if (def.allRepos && !every.length) return bad('no repos in the scan list');
    const args = [...def.args, ...pentest, ...chosen, ...picked, ...target, ...every, ...(def.url ? [b.url as string] : []), ...stored];
    const cwd = repo ? repo.path : def.inHome ? this.d.home : this.d.cwd;
    const now = this.d.now ?? (() => new Date());
    if (def.detached) return repo ? this.startDetached(id, repo, args, b) : bad('a detached action needs a repo');
    this.busy = true;
    const runId = ++this.seq;
    const st = this.cur = {
      state: 'running' as const, runId, action: id, repo: repo?.name ?? null, repoId: repo?.id ?? null, command: displayCommand(args, def.program), cwd,
      buf: '', exitCode: null, timedOut: false, startedAt: now().toISOString(), finishedAt: null,
    } as ActionStatus & { buf: string };
    const add = (chunk: Buffer | string) => {
      st.buf += chunk.toString();
      if (st.buf.length > MAX_OUTPUT) st.buf = '[earlier output trimmed]\n' + st.buf.slice(-MAX_OUTPUT);
    };
    let child: ChildProcess;
    try {
      // npm: its own path from PATH, argv only (no shell). Everything else: this CLI's binary.
      // The npm beside this Node (update-npm.ts), with its folder first on PATH so its `#!/usr/bin/env node` is this Node too.
      const n = def.program === 'npm' ? this.d.updateNpm?.() : undefined;
      if (def.program === 'npm' && !(n && 'npm' in n)) throw new Error(n && 'reason' in n ? n.reason : 'npm is not available');
      const npm = n && 'npm' in n ? n.npm : null;
      const [file, argv] = npm ? [npm, args] : [this.d.execPath, [this.d.entry, ...args]];
      child = (this.d.spawn ?? nodeSpawn)(file, argv, {
        cwd, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0', ...(npm ? { PATH: npmEnvPath(npm) } : {}) },
      });
    } catch (e) {
      add(`could not start: ${(e as Error).message}\n`);
      this.finish(st, 1);
      return { status: 202, json: this.status() };
    }
    this.child = child;
    child.stdout?.on('data', add);
    child.stderr?.on('data', add);
    let killer: NodeJS.Timeout | undefined;
    const timer = setTimeout(() => {
      st.timedOut = true;
      add(`\n[timed out after ${Math.round(def.timeoutMs / 1000)} s; stopping it]\n`);
      child.kill('SIGTERM');
      killer = setTimeout(() => child.kill('SIGKILL'), this.d.killGraceMs ?? 5000);
      killer.unref();
    }, def.timeoutMs);
    timer.unref();
    let settled = false;
    let lingering: NodeJS.Timeout | undefined;
    const done = (code: number | null) => {
      if (settled) return;
      settled = true;
      this.child = null;
      clearTimeout(timer);
      if (killer) clearTimeout(killer);
      if (lingering) clearTimeout(lingering);
      this.finish(st, st.timedOut ? 124 : code ?? 1, repo && RESULT_ACTIONS.has(id) ? repo : null);
    };
    child.on('error', (e) => { add(`could not start: ${e.message}\n`); done(1); });
    child.on('close', (code) => done(code));
    child.on('exit', (code) => {
      lingering = setTimeout(() => {
        if (settled) return;
        add('\n[the command exited, but a process it started still holds its output; stopped reading]\n');
        child.stdout?.destroy();
        child.stderr?.destroy();
        done(code);
      }, this.d.exitGraceMs ?? EXIT_GRACE_MS);
      lingering.unref();
    });
    return { status: 202, json: this.status() };
  }

  /**
   * A detached action: its record first (RunnerDeps.detach), then the command in its own process group with its
   * output in the run's log, unref'd. Answers done at once with the run to link to; the lock is never taken.
   */
  private startDetached(id: ActionId, repo: ScanRepo, args: string[], body: Record<string, unknown>): ApiResult {
    const bad = (error: string, status = 400): ApiResult => ({ status, json: { error } });
    const prep = this.d.detach ? this.d.detach(id, repo, body) : { error: 'this action is not available here', status: 400 };
    if ('error' in prep) return bad(prep.error, prep.status);
    const at = (this.d.now ?? (() => new Date()))().toISOString();
    let fd: number;
    try { fd = openSync(prep.log, 'a', 0o600); } catch (e) {
      prep.failed(`could not open its log file: ${(e as Error).message}`);
      return bad(`could not open the run's log file: ${redact((e as Error).message)}`, 500);
    }
    let child: ChildProcess;
    try {
      // The same environment as every other action: the command resolves the same profile and credentials as the page.
      child = (this.d.spawn ?? nodeSpawn)(this.d.execPath, [this.d.entry, ...args], {
        cwd: repo.path, shell: false, windowsHide: true, detached: true, stdio: ['ignore', fd, fd],
        env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0', [PENTEST_RUN_ENV]: prep.run },
      });
    } catch (e) {
      prep.failed(`could not start: ${(e as Error).message}`);
      return bad(`could not start: ${redact((e as Error).message)}`, 500);
    } finally { closeSync(fd); }
    child.on('error', (e) => prep.failed(`could not start: ${e.message}`));
    child.unref();
    const st = this.cur = {
      state: 'done' as const, runId: ++this.seq, action: id, repo: repo.name, repoId: repo.id, command: displayCommand(args), cwd: repo.path,
      buf: `Bootstrapping started in the background. Closing the dashboard does not stop it.\nIts output: .prism/results/${prep.run}.log (the run's page shows it).\n`,
      exitCode: 0, outcome: 'detached' as const, timedOut: false, startedAt: at, finishedAt: at,
      result: { repo: repo.id, run: prep.run, status: 'bootstrapping' as RunStatus },
    } as ActionStatus & { buf: string };
    this.log(st);
    try { this.d.onDone?.(); } catch { /* a refresh hook must not break the runner */ }
    return { status: 202, json: this.status() };
  }

  private finish(st: ActionStatus & { buf: string }, code: number, wrote: ScanRepo | null = null) {
    st.exitCode = code;
    if (wrote) {
      try {
        const r = (this.d.runWritten ?? runWrittenSince)(wrote.path, Date.parse(st.startedAt!), (this.d.now ?? (() => new Date()))());
        st.result = r ? { repo: wrote.id, ...r } : null;
      } catch (e) {
        // The drawer then has no View findings link: say why, here and in the gateway log.
        st.result = null;
        st.buf += '\n[Could not find the result file; open the Security Agent page to see the run]\n';
        process.stderr.write(`prism dashboard: could not read the run ${logSafe(st.action ?? '')} wrote in ${logSafe(wrote.name)}: ${redact((e as Error).message)}\n`);
      }
    }
    // A started job always saves its pending record first, so exit 0 with no run saved is the empty-diff case.
    // shortcut: a pending record that could not be written (a warning, exit 0) also reads as "nothing"; give the CLI its own exit code if that ever matters.
    const nothing = code === 0 && !!wrote && BRANCH_REVIEW.has(st.action!) && !st.result;
    st.outcome = nothing ? 'nothing' : code === 0 ? 'ok' : !st.timedOut && code === ACTIONS[st.action!].pendingExit ? 'pending' : 'failed';
    st.state = 'done';
    st.finishedAt = (this.d.now ?? (() => new Date()))().toISOString();
    this.busy = false;
    this.log(st);
    try { this.d.onDone?.(); } catch { /* a refresh hook must not break the runner */ }
  }

  private log(st: ActionStatus) {
    const line = JSON.stringify({ time: st.finishedAt, action: st.action, repo: st.repo ? logSafe(st.repo) : null, exit: st.exitCode }) + '\n';
    const p = actionLogPath(this.d.home);
    try {
      mkdirSync(dirname(p), { recursive: true, mode: 0o700 });
      appendFileSync(p, line, { mode: 0o600 });
    } catch (e) {
      process.stderr.write(`prism dashboard: could not write ${p}: ${(e as Error).message}\n`);
    }
  }

  /** The current or last action, output redacted. */
  status(): ActionStatus {
    const c = this.cur;
    if (!c) return { state: 'idle' };
    const { buf, ...rest } = c;
    // The home directory leaves as ~ (repo paths, result paths), as on the rest of the page.
    // Both spellings of a symlinked home (/home/x -> /local/home/x): repo paths come back resolved.
    const homes = [...new Set([this.d.home, realHome(this.d.home)])];
    const mask = (t: string) => homes.reduce((x, h) => maskHome(x, h), t);
    // The command carries a collector URL for the codeburn-team actions: redacted like the output.
    return { ...rest, ...(rest.command ? { command: mask(redact(rest.command)) } : {}), ...(rest.cwd ? { cwd: homes.reduce((x, h) => tildeHome(x, h), rest.cwd) } : {}), output: mask(redact(buf)),
      // From the unredacted output: redact masks the PKCE code_challenge, which the sign-in link needs as printed.
      ...(rest.action && CODEBURN_SETUP_ACTIONS.has(rest.action) ? { signIn: signInLink(mask(buf)) } : {}) };
  }
}
