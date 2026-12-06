/**
 * `prism-cli enable codeburn`: install codeburn if missing, connect its sync to
 * the PRISM OTEL collector, and schedule `codeburn sync push`.
 *
 * This is the former `bootstrapper setup-otel-sync` (now a deprecated alias),
 * with three additions: it installs codeburn after a confirmation, `--dry-run`
 * prints the plan, and a re-run reports what is already in place instead of
 * prompting again.
 */
import { createInterface } from 'node:readline';
import { platform, homedir } from 'node:os';
import { existsSync, mkdirSync, writeFileSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { run, runInteractive, type RunResult } from '../../utils/exec.js';
import { findOnPath } from '../../utils/tool-check.js';
import { withPrivateTemp } from '../../utils/tempfile.js';
import {
  CRON_MARKER, PLIST_LABEL, SCHTASK_NAME, otelLogDir, otelLogFile, codeburnSyncConfigPath,
  linuxCrontabAvailable, crontabLines, darwinPlistPath, scheduleExists, schedulerName,
  CODEBURN_INSTALL_ARGS, ENABLE_CODEBURN_CMD, SYNC_SINCE, syncArgs,
  linuxCronScheduleExists, SYSTEMD_SCHEDULER_NAME, SYSTEMD_UNIT, systemdServicePath, systemdTimerExists,
  systemdTimerPath, systemdUserAvailable, systemdUserDir, configuredSyncUrl, sameSyncUrl,
} from '../../utils/otel-sync-schedule.js';
import { runGuarded } from './security.js';
import {
  effectiveMode, LOCAL_MODE_HELP, MODE_SOURCE_TEXT, PLATFORM_TEAM_HELP, SETUP_DOCS, SYNC_MODE_PATH, TEAM_URL_CMD, writeSyncMode, type SyncMode,
} from '../../utils/sync-mode.js';

// ---- Constants ----

// Marker, label and task name are shared with the dashboard's setup check.
const LOG_DIR = otelLogDir();

/** Exact install command, printed before it runs and in every hint. */
export const INSTALL_CMD = `npm ${CODEBURN_INSTALL_ARGS.join(' ')}`;

/** Oldest codeburn with `sync push --attribution`. */
const MIN_CODEBURN = [0, 9, 16];

/** Window of the one-time backfill on first setup (the server keeps >14d in DDB/S3). */
const BACKFILL_SINCE = '30d';

// ---- Scheduler helpers per OS ----

export function getCodeburnPath(pathEnv: string | undefined = process.env.PATH): string | null {
  // The executable on PATH. On Windows this is the .cmd shim, never the
  // extensionless npm shell script `where codeburn` prints first.
  return findOnPath('codeburn', pathEnv);
}

// ---- Linux: user crontab ----

/**
 * Single-quotes a value for the crontab line.
 *
 * A crontab entry is interpreted by /bin/sh, so unlike our argv call sites
 * this one genuinely does need quoting -- the shell is the scheduler's, not
 * ours, and we cannot pass it argv. Wrapping in single quotes and encoding any
 * embedded single quote as '\'' is the only form with no escape sequences to
 * get wrong. Paths under a home directory containing a space would otherwise
 * split into two arguments.
 */
function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function linuxInstallSchedule(codeburnPath: string, intervalHours: number): boolean {
  if (!linuxCrontabAvailable()) {
    console.warn('\n⚠️  crontab not found — skipping automatic schedule installation.');
    console.warn('   Run "codeburn sync push --since 7d" manually, or install cronie:');
    console.warn('   sudo yum install cronie -y  # then re-run this command\n');
    return false;
  }
  const lines = crontabLines(run('crontab', ['-l'])).filter(l => !l.includes(CRON_MARKER));
  const logFile = join(LOG_DIR, 'otel-sync.log');
  const cronExpr = `0 */${intervalHours} * * *`;
  const command = [shQuote(codeburnPath), ...syncArgs(SYNC_SINCE)].join(' ');
  lines.push(`${CRON_MARKER}`);
  lines.push(`${cronExpr} ${command} >> ${shQuote(logFile)} 2>&1`);
  const result = withPrivateTemp('crontab', lines.join('\n') + '\n', f => run('crontab', [f]));
  if (!result.ok) throw new Error(`Failed to install crontab: ${result.stderr}`);
  return true;
}

function linuxRemoveSchedule(): void {
  if (!linuxCrontabAvailable()) return;
  const existing = run('crontab', ['-l']);
  if (!existing.ok) return;
  const lines = existing.stdout.split('\n').filter(l => !l.includes(CRON_MARKER) && !l.includes('codeburn sync push'));
  withPrivateTemp('crontab', lines.join('\n') + '\n', f => run('crontab', [f]));
}

// ---- Linux: systemd user timer (when the crontab cannot be read) ----

/**
 * One ExecStart argument: double-quoted, with backslash and quote escaped,
 * and `%` (specifiers) and `$` (variable expansion) doubled so systemd passes
 * the path through literally.
 */
function systemdQuote(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%').replace(/\$/g, '$$$$')}"`;
}

/** The service and timer unit files. The timer fires at the same hours as the cron entry (`0 *\/N * * *`). */
export function systemdUnits(codeburnPath: string, intervalHours: number, logFile: string): { service: string; timer: string } {
  const exec = [codeburnPath, ...syncArgs(SYNC_SINCE)].map(systemdQuote).join(' ');
  const log = logFile.replace(/%/g, '%%');
  const service = [
    '# Generated by prism-cli enable codeburn. Do not edit.',
    '[Unit]',
    'Description=PRISM codeburn sync push',
    '',
    '[Service]',
    'Type=oneshot',
    `ExecStart=${exec}`,
    `StandardOutput=append:${log}`,
    `StandardError=append:${log}`,
    '',
  ].join('\n');
  const timer = [
    '# Generated by prism-cli enable codeburn. Do not edit.',
    '[Unit]',
    `Description=PRISM codeburn sync push every ${intervalHours}h`,
    '',
    '[Timer]',
    `OnCalendar=*-*-* 00/${intervalHours}:00:00`,
    'Persistent=true',
    '',
    '[Install]',
    'WantedBy=timers.target',
    '',
  ].join('\n');
  return { service, timer };
}

/** Writes both units, then reloads and enables the timer. The crontab is never read or written here. */
export function systemdInstallSchedule(codeburnPath: string, intervalHours: number, home = homedir(), runFn: typeof run = run): void {
  const units = systemdUnits(codeburnPath, intervalHours, otelLogFile(home));
  mkdirSync(systemdUserDir(home), { recursive: true });
  writeFileSync(systemdServicePath(home), units.service);
  writeFileSync(systemdTimerPath(home), units.timer);
  for (const args of [['--user', 'daemon-reload'], ['--user', 'enable', '--now', `${SYSTEMD_UNIT}.timer`]]) {
    const r = runFn('systemctl', args);
    if (!r.ok) throw new Error(`Failed to install the systemd user timer (systemctl ${args.join(' ')}): ${r.stderr}`);
  }
}

export function systemdRemoveSchedule(home = homedir(), runFn: typeof run = run): void {
  // A timer that is already stopped makes disable fail; the unit files are removed either way.
  runFn('systemctl', ['--user', 'disable', '--now', `${SYSTEMD_UNIT}.timer`]);
  for (const f of [systemdTimerPath(home), systemdServicePath(home)]) if (existsSync(f)) unlinkSync(f);
  runFn('systemctl', ['--user', 'daemon-reload']);
}

// ---- macOS: LaunchAgent ----

/**
 * Escapes a value for use inside a plist <string> element.
 *
 * The plist is generated XML, so a path containing `&` or `<` -- both legal in
 * macOS filenames -- would otherwise produce a malformed document that
 * launchctl refuses to load, reported only as a generic load failure.
 */
function xmlEscape(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function darwinInstallSchedule(codeburnPath: string, intervalHours: number): void {
  const logFile = join(LOG_DIR, 'otel-sync.log');
  const argElements = [codeburnPath, ...syncArgs(SYNC_SINCE)]
    .map(a => `    <string>${xmlEscape(a)}</string>`)
    .join('\n');
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${PLIST_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${argElements}
  </array>
  <key>StartInterval</key>
  <integer>${intervalHours * 3600}</integer>
  <key>StandardOutPath</key>
  <string>${xmlEscape(logFile)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(logFile)}</string>
  <key>RunAtLoad</key>
  <true/>
</dict>
</plist>`;
  const plistPath = darwinPlistPath();
  mkdirSync(join(homedir(), 'Library', 'LaunchAgents'), { recursive: true });
  writeFileSync(plistPath, plist);
  // Unload first so a reinstall replaces rather than conflicts. A missing
  // agent makes this fail, which is expected and ignored -- run() captures
  // stderr rather than leaking it, so no shell redirect is needed.
  run('launchctl', ['unload', plistPath]);
  const result = run('launchctl', ['load', plistPath]);
  if (!result.ok) throw new Error(`Failed to load LaunchAgent: ${result.stderr}`);
}

function darwinRemoveSchedule(): void {
  const plistPath = darwinPlistPath();
  if (existsSync(plistPath)) {
    run('launchctl', ['unload', plistPath]);
    unlinkSync(plistPath);
  }
}

// ---- Windows: schtasks ----

/** Path of the generated batch wrapper the scheduled task invokes. */
function windowsWrapperPath(): string {
  return join(homedir(), '.prism', 'otel-sync.cmd');
}

/**
 * Installs the Windows scheduled task via a generated .cmd wrapper.
 *
 * The previous version nested the whole command inside schtasks' /tr argument:
 *
 *   /tr "cmd /c <codeburnPath> sync push ... >> "<logFile>" 2>&1"
 *
 * and tried to make that legal with cmd.replace(/"/g, '\\"'). That is three
 * quoting layers deep -- our shell, schtasks' own /tr parser, then cmd.exe --
 * and the replacement handled exactly one metacharacter of one of them. It did
 * not escape backslashes, which is not a corner case on Windows: every path
 * here is backslash-separated, so a trailing separator turns the closing \"
 * into an escaped quote and unbalances the argument. cmd.exe also does not
 * treat \" the way that replacement assumes, so the escaping was aimed at the
 * wrong grammar to begin with.
 *
 * Writing the command to a file removes every one of those layers. The task
 * runs one fixed argument -- the wrapper path -- and the redirection lives in
 * a batch file where it needs no escaping at all. This also sidesteps the
 * documented 261-character limit on /tr, which the inlined form could exceed
 * with a long install path.
 */
function windowsInstallSchedule(codeburnPath: string, intervalHours: number): void {
  const logFile = join(LOG_DIR, 'otel-sync.log');
  const args = syncArgs(SYNC_SINCE).join(' ');
  const wrapper = [
    '@echo off',
    'REM Generated by prism-cli enable codeburn. Do not edit.',
    `"${codeburnPath}" ${args} >> "${logFile}" 2>&1`,
    '',
  ].join('\r\n');

  mkdirSync(join(homedir(), '.prism'), { recursive: true });
  writeFileSync(windowsWrapperPath(), wrapper);

  const result = run('schtasks', [
    '/create',
    '/tn', SCHTASK_NAME,
    '/sc', 'hourly',
    '/mo', String(intervalHours),
    '/tr', windowsWrapperPath(),
    '/f',
  ]);
  if (!result.ok) throw new Error(`Failed to create scheduled task: ${result.stderr}`);
}

function windowsRemoveSchedule(): void {
  run('schtasks', ['/delete', '/tn', SCHTASK_NAME, '/f']);
  const wrapper = windowsWrapperPath();
  if (existsSync(wrapper)) unlinkSync(wrapper);
}

// ---- Unified scheduler interface ----

function installSchedule(codeburnPath: string, intervalHours: number): boolean {
  mkdirSync(LOG_DIR, { recursive: true });
  switch (platform()) {
    case 'darwin': darwinInstallSchedule(codeburnPath, intervalHours); return true;
    case 'win32': windowsInstallSchedule(codeburnPath, intervalHours); return true;
    default: return linuxInstallSchedule(codeburnPath, intervalHours);
  }
}

function removeSchedule(): void {
  switch (platform()) {
    case 'darwin': return darwinRemoveSchedule();
    case 'win32': return windowsRemoveSchedule();
    default: return linuxRemoveSchedule();
  }
}

// ---- Dependencies (faked in tests) ----

export interface CodeburnDeps {
  run: (file: string, args: string[]) => RunResult;
  runInteractive: (file: string, args: string[]) => boolean;
  findCodeburn: () => string | null;
  home: string;
  isTTY: boolean;
  ask: (question: string) => Promise<string>;
  log: (line?: string) => void;
  error: (line: string) => void;
  scheduleExists: () => boolean;
  schedulerName: () => string;
  installSchedule: (codeburnPath: string, intervalHours: number) => boolean;
  removeSchedule: () => void;
  /** Linux: the systemd user timer can be offered when the crontab cannot be read. */
  linux: boolean;
  systemd: {
    available: () => boolean;
    exists: () => boolean;
    install: (codeburnPath: string, intervalHours: number) => void;
    remove: () => void;
  };
}

export function defaultDeps(): CodeburnDeps {
  const linux = platform() === 'linux';
  return {
    linux,
    systemd: {
      available: systemdUserAvailable,
      exists: () => systemdTimerExists(),
      install: (p, h) => { mkdirSync(LOG_DIR, { recursive: true }); systemdInstallSchedule(p, h); },
      remove: () => systemdRemoveSchedule(),
    },
    run,
    runInteractive,
    findCodeburn: getCodeburnPath,
    home: homedir(),
    isTTY: !!(process.stdin.isTTY && process.stdout.isTTY),
    ask: (q) => new Promise((done) => {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      rl.question(q, (a) => { rl.close(); done(a.trim()); });
    }),
    log: (line = '') => console.log(line),
    error: (line) => console.error(line),
    // On Linux these four are the crontab only; the systemd timer is `systemd` above.
    scheduleExists: linux ? linuxCronScheduleExists : scheduleExists,
    schedulerName: linux ? () => 'crontab' : schedulerName,
    installSchedule,
    removeSchedule,
  };
}

/** One way to schedule the sync push: the platform's own (crontab on Linux), or the systemd user timer. */
interface Schedule {
  name: string;
  exists: () => boolean;
  install: (codeburnPath: string, intervalHours: number) => boolean;
  remove: () => void;
}

const nativeSchedule = (d: CodeburnDeps): Schedule => ({
  name: d.schedulerName(), exists: d.scheduleExists, install: d.installSchedule, remove: d.removeSchedule,
});

const systemdSchedule = (d: CodeburnDeps): Schedule => ({
  name: SYSTEMD_SCHEDULER_NAME, exists: d.systemd.exists,
  install: (p, h) => { d.systemd.install(p, h); return true; }, remove: d.systemd.remove,
});

export const SCHEDULE_KINDS = ['systemd', 'cron'] as const;
export const SYSTEMD_CMD = `${ENABLE_CODEBURN_CMD} --schedule systemd`;

/** --schedule is a Linux choice; returns an error line, or null when the value is usable. */
function scheduleOptionError(opts: CodeburnOptions, d: CodeburnDeps): string | null {
  if (opts.schedule === undefined) return null;
  if (!(SCHEDULE_KINDS as readonly string[]).includes(opts.schedule)) return `Error: --schedule must be systemd or cron, got "${opts.schedule}".`;
  if (!d.linux) return `Error: --schedule applies to Linux only; this machine uses a ${d.schedulerName()}.`;
  if (opts.schedule === 'systemd' && !d.systemd.available()) return 'Error: --schedule systemd needs a systemd user manager, and "systemctl --user" is not available here.';
  return null;
}

/**
 * Which schedule to install. --schedule decides when given; an installed
 * systemd timer is kept; else the crontab. When the crontab cannot be read and
 * `systemctl --user` works, the timer is offered instead, after a yes (or
 * --yes), and the crontab is never touched. Returns an exit code on refusal.
 */
async function pickSchedule(opts: CodeburnOptions, d: CodeburnDeps, dry: boolean): Promise<Schedule | number> {
  const native = nativeSchedule(d);
  if (!d.linux || opts.schedule === 'cron') return native;
  if (opts.schedule === 'systemd' || d.systemd.exists()) return systemdSchedule(d);
  const cron = probeSchedule(native);
  if (!(cron instanceof Error) || !d.systemd.available()) return native;
  d.log(`  ⚠ ${cron.message}`);
  d.log(`  A ${SYSTEMD_SCHEDULER_NAME} can run the sync push instead. Your crontab is not touched.`);
  if (dry) {
    d.log(`  → would ask to install a ${SYSTEMD_SCHEDULER_NAME} instead (${SYSTEMD_CMD} skips the question)`);
    return systemdSchedule(d);
  }
  if (opts.yes) return systemdSchedule(d);
  if (!d.isTTY) {
    d.error(`Error: your crontab cannot be read and there is no terminal to confirm a ${SYSTEMD_SCHEDULER_NAME}. Re-run with: ${SYSTEMD_CMD}`);
    return 1;
  }
  if (yes(await d.ask(`  Install a ${SYSTEMD_SCHEDULER_NAME} (${SYSTEMD_UNIT}.timer) instead? [y/N] `))) return systemdSchedule(d);
  d.error(`Not scheduled. Re-run with ${SYSTEMD_CMD}, or fix crontab access and re-run ${ENABLE_CODEBURN_CMD}.`);
  return 1;
}

/** --remove: every installed schedule (or the --schedule one). An unreadable crontab is reported and left alone. */
function removeSchedules(opts: CodeburnOptions, d: CodeburnDeps): number {
  const targets: Schedule[] = [];
  if (d.linux && opts.schedule !== 'cron') targets.push(systemdSchedule(d));
  if (opts.schedule !== 'systemd') targets.push(nativeSchedule(d));
  let removed = 0;
  const errors: Error[] = [];
  d.log('');
  for (const s of targets) {
    const has = probeSchedule(s);
    if (has instanceof Error) { errors.push(has); continue; }
    if (!has) continue;
    removed++;
    if (opts.dryRun) d.log(`  → would remove the ${s.name} schedule.`);
    else { s.remove(); d.log(`  ✓ ${s.name} schedule removed.`); }
  }
  if (!removed && errors.length) {
    d.error(`Error: ${errors[0].message}`);
    return 1;
  }
  for (const e of errors) d.log(`  ⚠ ${e.message}`);
  if (!removed && !errors.length) d.log(`  No ${targets.map((s) => s.name).join(' or ')} schedule found — nothing to remove.`);
  d.log('');
  return 0;
}

// Lives in utils/otel-sync-schedule.ts (shared with the dashboard and aws check); re-exported for existing importers.
export { configuredSyncUrl };

/** True when `version` (e.g. "0.9.24") is at least MIN_CODEBURN. */
export function codeburnVersionOk(version: string): boolean {
  const parts = version.split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < MIN_CODEBURN.length; i++) {
    if ((parts[i] ?? 0) !== MIN_CODEBURN[i]) return (parts[i] ?? 0) > MIN_CODEBURN[i];
  }
  return true;
}

function isHttpUrl(value: string): boolean {
  try {
    const p = new URL(value).protocol;
    return p === 'https:' || p === 'http:';
  } catch {
    return false;
  }
}

const yes = (answer: string) => ['y', 'yes'].includes(answer.trim().toLowerCase());
const cmdLine = (args: string[]) => `codeburn ${args.join(' ')}`;
/** `s` as one POSIX shell word, for a command the user copies. */
const shellArg = (s: string) => (/^[A-Za-z0-9_./:=@%+,-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

/**
 * Whether to run codeburn sync setup over the existing sync config: --yes does; a terminal asks;
 * with no terminal (the dashboard runs this with stdin closed) nothing is asked: it keeps the
 * config and prints the command that re-runs it. `kept` completes "No terminal to ask, so ...".
 */
async function confirmSetup(opts: CodeburnOptions, d: CodeburnDeps, dry: boolean, question: string, kept: string, rerun: string): Promise<boolean> {
  if (opts.yes) return true;
  if (dry) {
    d.log(`  → would ask: ${question.trim()} (--yes runs it)`);
    return false;
  }
  if (!d.isTTY) {
    d.log(`  No terminal to ask, so ${kept}. To run the sync setup: ${rerun}`);
    return false;
  }
  if (yes(await d.ask(question))) return true;
  d.log(`  Not changed: ${kept}. To run the sync setup later: ${rerun}`);
  return false;
}

/** Prints `codeburn sync status`, indented. Non-fatal: a failure is one warning line. */
function reportSyncStatus(cb: string, d: CodeburnDeps): void {
  const r = d.run(cb, ['sync', 'status']);
  const text = (r.ok ? r.stdout : r.stderr).split('\n').filter(Boolean);
  d.log(r.ok ? '  codeburn sync status:' : '  ⚠ codeburn sync status failed:');
  for (const line of text.slice(0, 20)) d.log(`    ${line}`);
}

/** Whether the schedule exists, or the error when that cannot be told (an unreadable crontab). */
function probeSchedule(s: Pick<Schedule, 'exists'>): boolean | Error {
  try {
    return s.exists();
  } catch (e) {
    return e instanceof Error ? e : new Error(String(e));
  }
}

// ---- Status ----

function showStatus(d: CodeburnDeps): void {
  const codeburnPath = d.findCodeburn();
  d.log('\n📊 OTEL Sync Status\n');

  if (codeburnPath) {
    d.log(`  ✓ codeburn found: ${codeburnPath}`);
    const ver = d.run(codeburnPath, ['--version']);
    if (ver.ok) d.log(`    version: ${ver.stdout}`);
  } else {
    d.log(`  ✗ codeburn not found in PATH (run ${ENABLE_CODEBURN_CMD})`);
  }

  const url = configuredSyncUrl(d.home);
  const m = effectiveMode(d.home, url);
  d.log(`  Sync mode: ${m.mode} (${MODE_SOURCE_TEXT[m.source]})`);
  if (url === null) d.log(m.mode === 'team' ? `  ✗ sync not configured (run ${TEAM_URL_CMD})` : '  - no sync endpoint (usage stays on this machine)');
  else if (url) d.log(`  ✓ sync configured: ${url}`);
  else d.log(`  ✓ sync config exists: ${codeburnSyncConfigPath(d.home)}`);

  const timer = d.linux && d.systemd.exists();
  const schedule = probeSchedule(nativeSchedule(d));
  if (schedule instanceof Error) d.log(timer ? `  - crontab not used: ${schedule.message}` : `  ⚠ ${schedule.message}`);
  else if (schedule) d.log(`  ✓ ${d.schedulerName()} schedule active`);
  else if (!timer) d.log(`  ✗ no ${d.schedulerName()} schedule found`);
  if (timer) {
    const active = d.run('systemctl', ['--user', 'is-active', `${SYSTEMD_UNIT}.timer`]);
    d.log(active.ok
      ? `  ✓ ${SYSTEMD_SCHEDULER_NAME} schedule active (${SYSTEMD_UNIT}.timer)`
      : `  ⚠ ${SYSTEMD_SCHEDULER_NAME} installed but not active (${SYSTEMD_UNIT}.timer: ${(active.stdout || active.stderr || 'unknown').split('\n')[0]})`);
  } else if (d.linux && schedule instanceof Error && d.systemd.available()) {
    d.log(`  → schedule it with a ${SYSTEMD_SCHEDULER_NAME} instead: ${SYSTEMD_CMD}`);
  }

  const logFile = otelLogFile(d.home);
  if (existsSync(logFile)) {
    // Read in process rather than shelling out to tail, which does not exist
    // on Windows -- the platform this command explicitly supports.
    const tail = readFileSync(logFile, 'utf8').split('\n').filter(Boolean).slice(-5);
    if (tail.length) {
      d.log(`  Last sync output (${logFile}):`);
      for (const line of tail) d.log(`    ${line}`);
    }
  }
  if (codeburnPath) reportSyncStatus(codeburnPath, d);
  d.log('');
}

// ---- Main ----

export interface CodeburnOptions {
  url?: string;
  interval?: string;
  status?: boolean;
  remove?: boolean;
  yes?: boolean;
  dryRun?: boolean;
  /** Linux: systemd or cron. */
  schedule?: string;
  /** Sync mode local: usage stays on this machine. */
  local?: boolean;
  /** Sync mode admin: print the platform-team steps; no AWS calls. */
  admin?: boolean;
}

const MODE_CHOICES: [string, SyncMode, string][] = [
  ['1', 'local', 'just me, keep it on this machine'],
  ['2', 'team', "my team's PRISM (I have the collector URL from my platform team)"],
  ['3', 'admin', "I'm the platform team setting up PRISM"],
];

/**
 * The sync mode for this run: a flag, else the mode already in effect (saved,
 * or team for a machine with a sync endpoint), else the question on a TTY,
 * else local. Returns an exit code on a bad answer.
 */
async function chooseMode(opts: CodeburnOptions, d: CodeburnDeps, dry: boolean): Promise<SyncMode | number> {
  if (opts.local) return 'local';
  if (opts.admin) return 'admin';
  if (opts.url) return 'team';
  const cur = effectiveMode(d.home);
  if (cur.source !== 'default') {
    d.log(`  Sync mode: ${cur.mode} (${MODE_SOURCE_TEXT[cur.source]}; --local, --url or --admin changes it)`);
    return cur.mode;
  }
  if (!d.isTTY) {
    d.log('  No terminal and no --local, --url or --admin: local only.');
    return 'local';
  }
  if (dry) {
    d.log('  → would ask where your usage should go; this plan is for local only (--url or --admin plans the others)');
    return 'local';
  }
  d.log('  Where should your usage go?');
  for (const [n, , text] of MODE_CHOICES) d.log(`    ${n}) ${text}`);
  const answer = (await d.ask('  Choose 1, 2 or 3 [1]: ')).trim() || '1';
  const picked = MODE_CHOICES.find(([n]) => n === answer);
  if (!picked) {
    d.error(`Error: "${answer}" is not 1, 2 or 3. Or pass --local, --url <collector URL> or --admin.`);
    return 1;
  }
  return picked[1];
}

function saveMode(mode: SyncMode, d: CodeburnDeps, dry: boolean): void {
  if (dry) { d.log(`  → would save sync mode ${mode} in ${SYNC_MODE_PATH}`); return; }
  writeSyncMode(d.home, mode);
  d.log(`  ✓ Sync mode ${mode} saved in ${SYNC_MODE_PATH}`);
}

/** Every installed sync schedule's name; an unreadable crontab is skipped (it cannot be told). */
function installedSchedules(d: CodeburnDeps): string[] {
  const all = d.linux ? [nativeSchedule(d), systemdSchedule(d)] : [nativeSchedule(d)];
  return all.filter((s) => probeSchedule(s) === true).map((s) => s.name);
}

/** Local only: codeburn keeps working here; no endpoint is set up and no schedule installed. */
async function localOnly(opts: CodeburnOptions, d: CodeburnDeps, dry: boolean): Promise<number> {
  // Removal first: taking the schedule off never needs codeburn installed.
  if (opts.remove) {
    const code = removeSchedules(opts, d);
    if (code) return code;
  }
  const ensured = await ensureCodeburn(opts, d);
  if (typeof ensured === 'number') return ensured;
  saveMode('local', d, dry);
  const url = configuredSyncUrl(d.home);
  const left = dry && opts.remove ? [] : installedSchedules(d);
  d.log('');
  if (left.length) {
    d.log(`  ⚠ Sync mode is local, but the ${left.join(' and ')} schedule is still installed and still pushes usage.`);
    d.log(`    Remove it: ${ENABLE_CODEBURN_CMD} --local --remove`);
  } else {
    d.log('  ✅ Local only: codeburn usage stays on this machine. No sync endpoint is set up and no schedule is installed.');
  }
  if (url !== null) d.log(`  Left in place: codeburn's sync config${url ? ` for ${url}` : ''} (${codeburnSyncConfigPath(d.home)}). Nothing pushes to it without a schedule.`);
  d.log(`\n  ${LOCAL_MODE_HELP.text}`);
  d.log(`  Setup instructions: ${SETUP_DOCS.telemetryAccount}\n`);
  return 0;
}

/** Admin: the platform-team steps and helper commands. No AWS call is made. */
function platformTeam(d: CodeburnDeps, dry: boolean): number {
  d.log('  Platform team setup (this prints steps only; no AWS calls are made):\n');
  PLATFORM_TEAM_HELP.steps!.forEach((step, i) => d.log(`    ${i + 1}. ${step}`));
  d.log('\n  Helper commands:');
  d.log('    prism-cli team info                      read-only: prints OtelCollectorUrl and OtelUserPoolId');
  d.log('    prism-cli team add-developer <email>     creates the developer\'s telemetry account (asks first; --dry-run shows the plan)');
  d.log(`\n  Platform team guide: ${SETUP_DOCS.platformTeamGuide}\n`);
  saveMode('admin', d, dry);
  d.log(`  To sync your own usage as well, run ${TEAM_URL_CMD}.\n`);
  return 0;
}

/**
 * Step 1: codeburn on PATH, installing it after a confirmation when missing.
 * Returns its path, `null` on a dry run without it, or an exit code on refusal.
 */
async function ensureCodeburn(opts: CodeburnOptions, d: CodeburnDeps): Promise<string | null | number> {
  const found = d.findCodeburn();
  if (found) {
    d.log(`  ✓ codeburn installed: ${found}`);
    return found;
  }
  d.log('  ✗ codeburn is not installed.');
  if (opts.dryRun) {
    d.log(`  → would run: ${INSTALL_CMD}`);
    return null;
  }
  if (!opts.yes) {
    if (!d.isTTY) {
      d.error(`Error: codeburn is not installed and there is no terminal to confirm the install.`);
      d.error(`  Run "${INSTALL_CMD}" yourself, or re-run with --yes.`);
      return 1;
    }
    if (!yes(await d.ask(`  Install it now with "${INSTALL_CMD}"? [y/N] `))) {
      d.error(`Not installed. Run "${INSTALL_CMD}" yourself, then re-run ${ENABLE_CODEBURN_CMD}.`);
      return 1;
    }
  }
  d.log(`  Running: ${INSTALL_CMD}`);
  // cross-spawn resolves npm.cmd on Windows and keeps the argv free of a shell.
  if (!d.runInteractive('npm', CODEBURN_INSTALL_ARGS)) {
    d.error(`Error: "${INSTALL_CMD}" failed. Run it yourself, then re-run ${ENABLE_CODEBURN_CMD}.`);
    return 1;
  }
  const installed = d.findCodeburn();
  if (!installed) {
    d.error('Error: codeburn was installed but is not on PATH. Add the directory from "npm prefix -g" (its bin/) to PATH, then re-run.');
    return 1;
  }
  d.log(`  ✓ codeburn installed: ${installed}`);
  return installed;
}

/**
 * The setup flow. Returns the exit code; every change is skipped on --dry-run,
 * which prints each step it would take with the exact command.
 */
export async function enableCodeburn(opts: CodeburnOptions, d: CodeburnDeps): Promise<number> {
  const scheduleError = scheduleOptionError(opts, d);
  if (scheduleError) {
    d.error(scheduleError);
    return 1;
  }

  if (opts.status) {
    showStatus(d);
    return 0;
  }

  const modes = [opts.local && '--local', opts.url && '--url', opts.admin && '--admin'].filter(Boolean);
  if (modes.length > 1) {
    d.error(`Error: ${modes.join(' and ')} choose different sync modes; pass one of them.`);
    return 1;
  }
  if (opts.remove && !opts.local) return removeSchedules(opts, d);

  const dry = !!opts.dryRun;
  const intervalHours = opts.interval ? parseInt(opts.interval, 10) : 12;
  if (isNaN(intervalHours) || intervalHours < 1) {
    d.error('Error: --interval must be a positive integer (hours).');
    return 1;
  }

  d.log(dry ? '\n🔄 enable codeburn — dry run, nothing is changed\n' : '\n🔄 enable codeburn\n');

  const mode = await chooseMode(opts, d, dry);
  if (typeof mode === 'number') return mode;
  if (mode === 'admin') return platformTeam(d, dry);
  if (mode === 'local') return localOnly(opts, d, dry);

  // 1. codeburn installed, and new enough for --attribution
  const ensured = await ensureCodeburn(opts, d);
  if (typeof ensured === 'number') return ensured;
  const cb = ensured;
  if (cb) {
    const ver = d.run(cb, ['--version']);
    if (ver.ok) {
      const v = ver.stdout.replace(/[^0-9.]/g, '');
      if (!codeburnVersionOk(v)) {
        d.error(`Error: codeburn >= ${MIN_CODEBURN.join('.')} required (found ${v}). Run: npm update -g codeburn`);
        return 1;
      }
      d.log(`  ✓ codeburn ${v}`);
    }
  }
  const bin = cb || 'codeburn';

  // 2. The OTEL collector URL: --url, else the one codeburn already syncs to, else ask.
  const existingUrl = configuredSyncUrl(d.home);
  let otelUrl = opts.url || existingUrl || '';
  if (!otelUrl) {
    if (dry) {
      d.log('  → would ask for the OTEL collector URL (pass --url <OtelCollectorUrl> to skip)');
    } else {
      if (!d.isTTY) {
        d.error(`Error: the collector URL is required. Ask your platform team for it, then run ${TEAM_URL_CMD}.`);
        return 1;
      }
      otelUrl = await d.ask('  Collector URL (from your platform team; the OtelCollectorUrl stack output): ');
      if (!otelUrl) {
        d.error(`Error: the collector URL is required. Ask your platform team for it, then run ${TEAM_URL_CMD}.`);
        return 1;
      }
    }
  }
  // Reject anything that is not a real http(s) URL before it is persisted
  // into codeburn's sync config, where a malformed value surfaces later as an
  // opaque push failure from the scheduled job rather than here.
  if (otelUrl && !isHttpUrl(otelUrl)) {
    d.error(`Error: "${otelUrl}" is not a valid http(s) URL.`);
    d.error('  Expected the OtelCollectorUrl value from the CDK stack outputs.');
    return 1;
  }
  const shownUrl = otelUrl || '<OtelCollectorUrl>';

  // 3. codeburn sync setup: always for a new endpoint; over an existing one only after a yes (or --yes).
  let needsSetup = true;
  if (existingUrl && otelUrl) {
    const rerun = `${ENABLE_CODEBURN_CMD} --url ${shellArg(otelUrl)} --yes`;
    if (sameSyncUrl(existingUrl, otelUrl)) {
      if (opts.url) {
        needsSetup = await confirmSetup(opts, d, dry, `  codeburn already syncs to ${existingUrl}. Re-run the sync setup (sign in again)? [y/N] `,
          `kept the sync setup for ${existingUrl}`, rerun);
      } else {
        // The URL came from codeburn's own config: a plain re-run refreshes the schedule and asks nothing.
        d.log(`  ✓ codeburn already syncs to ${existingUrl} (to sign in again: ${rerun})`);
        needsSetup = false;
      }
    } else {
      d.log(`  ⚠ codeburn syncs to a different collector: ${existingUrl} -> ${otelUrl}`);
      needsSetup = await confirmSetup(opts, d, dry, '  Reconfigure for the new URL? [y/N] ', `kept ${existingUrl}`, rerun);
      if (!needsSetup) otelUrl = existingUrl;
    }
  }
  const setupArgs = ['sync', 'setup', shownUrl];
  if (needsSetup) {
    if (dry) {
      d.log(`  → would run: ${cmdLine(setupArgs)} (opens a browser to sign in)`);
    } else {
      d.log(`\n  Running: ${cmdLine(setupArgs)}`);
      d.log('  (This opens a browser to sign in. No browser here, e.g. a remote machine: open the sign-in link codeburn prints below.)\n');
      // argv, not a command string: otelUrl comes from the prompt or a flag.
      if (!d.runInteractive(bin, setupArgs)) {
        d.error('\n  ✗ codeburn sync setup failed. Ensure your Cognito user exists and try again.');
        return 1;
      }
      d.log('\n  ✓ codeburn sync configured.');
    }
  }

  // 4. One-time backfill, only when sync or the schedule is new: the push is
  // incremental, so a re-run of an installed setup has nothing to backfill.
  // An unreadable crontab stops the install here, before the backfill uploads anything.
  // Linux with an unreadable crontab: the systemd timer is offered here, before anything is uploaded.
  const picked = await pickSchedule(opts, d, dry);
  if (typeof picked === 'number') return picked;
  const schedule = probeSchedule(picked);
  if (schedule instanceof Error && !dry) {
    d.error(`Error: ${schedule.message}`);
    return 1;
  }
  const hadSchedule = schedule === true;
  const sched = picked.name;
  if (needsSetup || !hadSchedule) {
    const backfillArgs = syncArgs(BACKFILL_SINCE);
    if (dry) {
      d.log(`  → would run: ${cmdLine(backfillArgs)} (initial backfill)`);
    } else {
      d.log(`\n  Pushing initial backfill (last ${BACKFILL_SINCE} of telemetry)...`);
      const backfill = d.run(bin, backfillArgs);
      if (backfill.ok) {
        d.log('  ✓ Backfill push complete.');
        if (backfill.stdout) d.log(`    ${backfill.stdout.split('\n').slice(-1)[0]}`);
      } else {
        d.log(`  ⚠ Backfill push failed (non-fatal): ${backfill.stderr.split('\n')[0]}`);
        d.log(`    The schedule will retry. Check ${otelLogFile(d.home)}`);
      }
    }
  } else {
    d.log('  ✓ sync and schedule already in place; no backfill needed.');
  }

  // 5. OS schedule. An existing one is reinstalled so its command and interval
  // are current (an older Windows entry lacked --attribution).
  const pushCmd = cmdLine(syncArgs(SYNC_SINCE));
  let scheduled = true;
  if (dry && schedule instanceof Error) {
    d.log(`  ⚠ would not install the ${sched} schedule: ${schedule.message}`);
  } else if (dry) {
    d.log(`  → would ${hadSchedule ? 'refresh the existing' : 'install a'} ${sched} schedule: ${pushCmd}, every ${intervalHours}h`);
  } else {
    if (hadSchedule) {
      d.log(`  ✓ ${sched} schedule already installed — refreshing it.`);
      picked.remove();
    }
    scheduled = picked.install(bin, intervalHours);
    if (scheduled) d.log(`  ✓ ${sched} schedule installed (every ${intervalHours}h): ${pushCmd}`);
    if (scheduled && sched === SYSTEMD_SCHEDULER_NAME) {
      d.log(`    Unit files: ${systemdUserDir(d.home)}/${SYSTEMD_UNIT}.{service,timer}`);
      d.log('    A user timer runs while your user manager does; "loginctl enable-linger" keeps it running when you are logged out.');
    }
  }

  // 6. What codeburn itself reports.
  saveMode('team', d, dry);
  if (dry) {
    d.log('  → would run: codeburn sync status');
    d.log('\n  Dry run complete. Re-run without --dry-run to apply.\n');
    return 0;
  }
  d.log('');
  reportSyncStatus(bin, d);

  d.log('\n════════════════════════════════════════════════');
  d.log(needsSetup || !hadSchedule ? '  ✅ codeburn sync is set up.' : '  ✅ codeburn sync was already set up; nothing new to do.');
  d.log('════════════════════════════════════════════════');
  d.log(`\n  Endpoint:  ${otelUrl}`);
  d.log(scheduled
    ? `  Schedule:  every ${intervalHours}h via ${sched}`
    : `  Schedule:  ⚠  not installed (run manually: prism-cli export otel)`);
  d.log(`  Logs:      ${otelLogFile(d.home)}`);
  d.log(`\n  Run \`${ENABLE_CODEBURN_CMD} --status\` to check health.`);
  d.log(`  Run \`${ENABLE_CODEBURN_CMD} --remove\` to uninstall the schedule.`);
  d.log('  Run `prism-cli export otel` to push now.\n');
  return 0;
}

export const CODEBURN_OPTIONS = [
  { flags: '--local', description: 'Sync mode local (the default): codeburn usage stays on this machine; no endpoint, no schedule. Leaves an existing endpoint and schedule in place unless --remove' },
  { flags: '--url <url>', description: "Sync mode team: your team's collector URL (the OtelCollectorUrl stack output, from your platform team; default: the URL codeburn already syncs to)" },
  { flags: '--admin', description: 'Sync mode admin: print the platform-team setup steps and the prism-cli team helper commands (no AWS calls)' },
  { flags: '--interval <hours>', description: 'Sync interval in hours (default: 12)' },
  { flags: '--yes', description: `Install codeburn (${INSTALL_CMD}), run the sync setup again over an existing endpoint (a new URL, or the same one to sign in again), and accept an offered systemd user timer without a prompt` },
  { flags: '--dry-run', description: 'Print the plan with the exact commands; change nothing' },
  { flags: '--status', description: 'Show codeburn, sync and schedule status' },
  { flags: '--remove', description: 'Remove the sync schedule (both kinds on Linux, unless --schedule picks one); with --local, switch to local and remove it' },
  { flags: '--schedule <kind>', description: 'Linux: systemd (a systemd user timer) or cron (your crontab). Default: cron; when the crontab cannot be read, a systemd user timer is offered' },
];

/** Test seams: everything else uses the real runners, console and process. */
export interface CodeburnHooks {
  deps?: () => CodeburnDeps;
  error?: (line: string) => void;
  exit?: (code: number) => void;
  env?: NodeJS.ProcessEnv;
}

/** The one entry point for `enable codeburn` and its `bootstrapper setup-otel-sync` alias. */
export async function runEnableCodeburn(opts: CodeburnOptions, hooks: CodeburnHooks = {}): Promise<void> {
  await runGuarded(() => enableCodeburn(opts, (hooks.deps ?? defaultDeps)()), hooks);
}

export default {
  description: "Set up codeburn: local only (default), sync to your team's PRISM every 12h (--url), or the platform-team steps (--admin)",
  options: CODEBURN_OPTIONS,
  action: runEnableCodeburn,
};
