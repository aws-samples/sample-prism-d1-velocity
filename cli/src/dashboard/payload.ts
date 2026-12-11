/**
 * The one data document behind both `prism-cli dashboard --json` and the
 * web UI's /api/data, so the two can never disagree. The overview rows are
 * sorted here, not in the page, so `--json` carries the same order.
 */
import { collectCodewatch, combineSecretScanning, type CodewatchPanel, type SecretScanning } from './codewatch.js';
import { discoverRepos, repoLabels, type DiscoverOptions } from './repos.js';
import { codewatchSetup, GLOBAL_FORCE_CMD, type GitRunner, GLOBAL_INSTALL_CMD, machineChecks, managedNote, SECURITY_RESULT_KINDS, securitySetup, type CheckItem, type CodewatchSetup, type MachineDeps, type SecuritySetup } from './setup.js';
import { buildSummary, type DashboardSummary } from './summary.js';
import { needsYou, type NeedsItem } from './needs-you.js';
import { effectiveMode, type CheckHelp, type SyncMode, type SyncModeSource } from '../utils/sync-mode.js';
import { readRepoResultEntries, readResultsForRoot } from '../codewatch/result-store.js';
import { globalStatus, type GlobalStatus } from '../codewatch/globalHooks.js';
import { findOnPath } from '../utils/tool-check.js';
import { homedir } from 'node:os';
import { ownVersion } from '../commands/_top/version.js';
import { sep } from 'node:path';
import { realpathSync } from 'node:fs';

export function tildeHome(p: string, home: string, platform: NodeJS.Platform = process.platform): string {
  // Windows: either slash, and any case (C:\Users\x and c:/users/x are one home).
  const win = platform === 'win32';
  const key = (s: string) => (win ? s.replace(/\//g, '\\').toLowerCase() : s);
  const k = key(p);
  // Both spellings of a symlinked home (/home/x -> /local/home/x): discovered repo paths come back resolved.
  for (const h of new Set([home, realHomeOf(home)])) {
    const kh = win ? key(h).replace(/\\+$/, '') : h;
    if (k === kh) return '~';
    if (k.startsWith(kh + (win ? '\\' : sep))) return '~' + p.slice(kh.length);
  }
  return p;
}
const REAL_HOMES = new Map<string, string>();
function realHomeOf(home: string): string {
  let r = REAL_HOMES.get(home);
  if (r === undefined) { try { r = realpathSync(home); } catch { r = home; } REAL_HOMES.set(home, r); }
  return r;
}
import { collectUsage, spendByRepo, type CodeburnExport, type RepoSpend, type UsagePanel } from './usage.js';
import { versionCachePath } from './usage-cache.js';
import { collectSecurity, type SecurityPanel } from './security.js';
import { collectSecurityRuns, type CheckLookup, type SecurityRunRow } from './security-runs.js';
import { collectAws, type AwsPanel } from './aws.js';
import { repoId } from './actions.js';
import type { VersionInfo } from './update-check.js';
import { agentHookStatus, type AgentHookStatus } from '../commands/enable/harness-hooks.js';
import { ownCliLocation, prismCliCommand } from '../commands/enable/claude-code.js';

export const PAYLOAD_SCHEMA = 'prism.dashboard.v2';

/** The version block without asking npm: tests, prism-cli mcp, and anything that must stay offline. */
export function noUpdateCheck(): VersionInfo {
  return { installed: ownVersion(), latest: null, publishedAt: null, update: false, checkedAt: null };
}

export interface RepoPayload {
  /** Stable id for the page's #repo/<id> route (same as the Setup actions' repo id). */
  id: string;
  name: string;
  /** The name, or a short parent path when another repo has the same name. */
  label: string;
  path: string;
  /** codeburn spend this month in projects at or under this repo; null when codeburn has no data. */
  spend: RepoSpend | null;
  /** Codewatch results, Security Agent results, or codeburn spend this month. */
  active: boolean;
  current: boolean;
  hasPrism: boolean;
  codewatch: CodewatchPanel;
  setup: CodewatchSetup;
  /** Security Agent, from the enable security marker. */
  security: SecuritySetup;
}

/** One row of the setup table. */
export interface SetupRow {
  name: string;
  label: string;
  path: string;
  /** See RepoPayload.active; active repos are listed first. */
  active: boolean;
  current: boolean;
  status: CodewatchSetup['status'];
  reviewer: string | null;
  /** Review model the pre-push review would use (an id, `auto` or `default`). */
  model?: string;
  detail: string;
  fix: string;
  /** Global hooks cover this repo. */
  global: boolean;
  /** Why a warn row is a warning (setup.ts CodewatchSetup.cause). */
  cause?: CodewatchSetup['cause'];
  /** An ok row installed behind another tool's hooks dir (setup.ts CodewatchSetup.managed). */
  managed?: CodewatchSetup['managed'];
  /** Security Agent row for this repo. */
  security: SecuritySetup;
  /**
   * Shown inside the one collapsed "other repos: not set up" line: not the
   * current repo, no activity, codewatch missing or opted out, and no
   * Security Agent marker.
   */
  collapsed: boolean;
}

/** Runs shown in a row's Trend column. */
export const ROW_TREND_RUNS = 12;

/** One pre-push review in a Trend column, oldest first; a skipped run has no counts. */
export interface TrendPoint { started_at: string; status: string; high: number; medium: number; low: number }

/** One row of the codewatch summary table. */
export interface CodewatchRow {
  id: string;
  name: string;
  label: string;
  path: string;
  active: boolean;
  /** codeburn spend this month for this repo, or null when there is none to match. */
  spendMonth: number | null;
  current: boolean;
  high: number;
  medium: number;
  low: number;
  lastRunAt: string | null;
  /** Report id of the newest review, linked from the Last run cell. */
  lastReviewId: string | null;
  /** Reviewer of the last review, else the one that would run now. */
  reviewer: string | null;
  unscannedCommits: number;
  /** Commits here were made while gitleaks was missing. */
  gitleaksWarning: boolean;
  /** The last ROW_TREND_RUNS pre-push reviews, oldest first, skipped ones included. */
  trend: TrendPoint[];
  /** Installed behind another tool's hooks dir: the note to show (setup.ts managedNote). */
  managedNote?: string;
}

/** A row's Trend: the newest pre-push reviews (scans are newest first), oldest first. */
export function rowTrend(scans: CodewatchPanel['scans'], n = ROW_TREND_RUNS): TrendPoint[] {
  return scans.slice(0, n).reverse().map((s) => ({ started_at: s.started_at, status: s.status, high: s.high, medium: s.medium, low: s.low }));
}

/** A next step the page suggests. Read-only: the page shows the command, it never runs it. */
export interface Suggestion {
  id: 'codewatch-global';
  /** info: a suggestion. warn: a foreign global core.hooksPath is in the way. */
  style: 'info' | 'warn';
  command: string;
  reason: string;
  /** Repos without codewatch (status missing; opted-out repos are not counted). */
  missing: number;
  /** The foreign global core.hooksPath, for the warn variant. */
  currentHooksPath: string | null;
  /** The global install cannot help (another tool's hooks dir, or ours was reset): install per repo. */
  perRepo?: boolean;
}

/** The per-repo install, in a repo. */
export const PER_REPO_CMD = 'prism-cli enable codewatch';

/** Minimum missing repos before the global install is suggested; one repo is served by its own fix line. */
export const SUGGEST_GLOBAL_MIN_MISSING = 2;

export function globalSuggestion(g: GlobalStatus, missing: number): Suggestion | null {
  if (g.state === 'installed' || missing < SUGGEST_GLOBAL_MIN_MISSING) return null;
  // Another tool's hooks dir (not in the user's own global config), or our global hooks reset: per repo only.
  if ((g.state === 'elsewhere' && !g.forcible) || g.state === 'inactive') {
    const why = g.state === 'inactive'
      ? `the global codewatch hooks are no longer active (core.hooksPath is now ${g.hooksPath ?? 'unset'})`
      : `git hooks on this machine are managed by ${g.hooksPath} (set in ${g.origin})`;
    return {
      id: 'codewatch-global', style: 'warn', command: PER_REPO_CMD, missing, currentHooksPath: g.hooksPath, perRepo: true,
      reason: `${missing} repos don't have codewatch running: ${why}. Install codewatch per repo.`,
    };
  }
  if (g.state === 'elsewhere') {
    return {
      id: 'codewatch-global', style: 'warn', command: GLOBAL_FORCE_CMD, missing, currentHooksPath: g.hooksPath,
      reason: `${missing} repos don't have codewatch. Your global core.hooksPath is set to ${g.hooksPath}, so --global alone would refuse; --force saves that value and still runs its hooks after codewatch.`,
    };
  }
  return {
    id: 'codewatch-global', style: 'info', command: GLOBAL_INSTALL_CMD, missing, currentHooksPath: null,
    reason: `${missing} repos don't have codewatch. Cover all of them at once.`,
  };
}

export interface DashboardPayload {
  /** repos: every repo found. codewatch: repos with both codewatch hooks installed. */
  schema: typeof PAYLOAD_SCHEMA;
  generated_at: string;
  scope: { root: string; /** root with the home directory shown as ~ */ root_display: string; current_repo: string | null; scan_ms: number; truncated: boolean; error: string | null };
  repos: RepoPayload[];
  overview: { counts: { repos: number; codewatch: number }; setup: SetupRow[]; codewatch: CodewatchRow[] };
  machine: {
    setup: CheckItem[]; secretScanning: SecretScanning; globalHooks: GlobalStatus;
    /** Where codeburn usage goes (utils/sync-mode.ts), and the help shown on the codeburn-sync row. */
    codeburnSync: { mode: SyncMode; source: SyncModeSource; help: CheckHelp | null };
  };
  suggestions: Suggestion[];
  usage: UsagePanel;
  /** Cached Security Agent code review results (security-review), per repo. */
  security: SecurityPanel;
  /** Every code review, threat model and pentest in every repo, newest first (security-runs.ts). */
  security_runs: SecurityRunRow[];
  /** Bumped by the auto-check whenever a pending run's state changed; the page redraws when GET /api/security-check reports another value. 0 without auto-check. */
  security_check_gen: number;
  /** The latest cached aws check result per AWS account (repos and ~). */
  aws: AwsPanel;
  /** The one-glance summary shown at the top of the page (buildSummary). */
  summary: DashboardSummary;
  /** Everything that needs the person (needs-you.ts): the Settings warnings card, the Settings badges and Needs you all read it. */
  needsYou: NeedsItem[];
  /** This prism-cli and the latest on npm (update-check.ts); the page's version pill. */
  version: VersionInfo;
  /**
   * The agent harness hooks, as `enable agent-hooks --status` reports them: kiro and claude, for
   * the repo the dashboard started in (project) and for this user (global), plus the Claude plugin.
   */
  agentHooks: AgentHookStatus;
  /**
   * Milliseconds per stage, for diagnosis (`dashboard --json --timing`). scan:
   * repo discovery. setup: checks and codewatch results for every repo and
   * this machine. usage: codeburn (runs alongside setup). cacheHit: usage came
   * from the cache.
   */
  timing: PayloadTiming;
}

export interface PayloadTiming { scan: number; setup: number; usage: number; total: number; cacheHit: boolean }

/** The usage panel and whether it came from the cache (usage-cache.ts). */
export type UsageSource = () => Promise<{ usage: UsagePanel; cacheHit: boolean }>;

/** At most this many repos are checked at once (each check is one git process). */
export const GIT_CONCURRENCY = 8;

/** fn over items, at most `limit` running at a time; results keep the input order. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => { while (next < items.length) { const i = next++; out[i] = await fn(items[i]); } };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

export interface PayloadOptions extends DiscoverOptions {
  trendRuns?: number;
  exporter?: CodeburnExport;
  /** Default: collectUsage with `exporter`, uncached. */
  usage?: UsageSource;
  /** Runs the per-repo git calls; injected in tests. */
  git?: GitRunner;
  /** The version block; default: this CLI's version with no update check (no network). */
  version?: () => Promise<VersionInfo>;
  /** Default: agentHookStatus for the current repo and this user. File reads only. */
  agentHooks?: (repoRoot: string | null) => AgentHookStatus;
  machineDeps?: MachineDeps;
  pathEnv?: string;
  /** The live dashboard's auto-check of pending Security Agent jobs (security-autocheck.ts); absent: none (snapshot, --json). */
  securityCheck?: { lookup: CheckLookup; generation: () => number };
}

const byName = (a: { name: string; path: string }, b: { name: string; path: string }) =>
  a.name.localeCompare(b.name) || a.path.localeCompare(b.path);

const STATUS_ORDER: Record<SetupRow['status'], number> = { ok: 0, warn: 1, missing: 2, 'opted-out': 3 };

/** The current repo first, then repos with activity, then installed, bypassed (warn), missing and opted-out repos, each by name. */
export function sortSetupRows(rows: SetupRow[]): SetupRow[] {
  return [...rows].sort((a, b) =>
    Number(b.current) - Number(a.current) || Number(b.active) - Number(a.active) || STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || byName(a, b));
}

/** Repos with activity first, then most high findings, then medium, then low, then by name. */
export function sortCodewatchRows(rows: CodewatchRow[]): CodewatchRow[] {
  return [...rows].sort((a, b) => Number(b.active) - Number(a.active) || b.high - a.high || b.medium - a.medium || b.low - a.low || byName(a, b));
}

export async function buildPayload(opts: PayloadOptions): Promise<DashboardPayload> {
  const t0 = Date.now();
  // Read before the result files: a check that lands during the build leaves an older value, so the page asks again.
  const checkGen = opts.securityCheck?.generation() ?? 0;
  const d = discoverRepos(opts);
  const home = opts.home || homedir();
  const store = { home, env: opts.machineDeps?.env || process.env };
  const tScan = Date.now();
  // Usage (codeburn) and the git checks are child processes: start both, then do the in-process work while they run.
  let usageMs = 0;
  const versionP = (opts.version || (async () => noUpdateCheck()))();
  const usageP = (opts.usage || (async () => ({ usage: await collectUsage({ exporter: opts.exporter, pathEnv: opts.pathEnv }), cacheHit: false })))()
    .finally(() => { usageMs = Date.now() - tScan; });
  const g = globalStatus(opts.home || homedir());
  const setupsP = mapLimit(d.repos, GIT_CONCURRENCY, (r) => codewatchSetup(r.path, { pathEnv: opts.pathEnv, global: g, git: opts.git, home: opts.home }));
  // One turn of the event loop: a cache hit settles here, so its timing is not the sync work below.
  await new Promise((r) => setImmediate(r));
  const gitleaksAvailable = findOnPath('gitleaks', opts.pathEnv) !== null;
  const machineSetup = machineChecks({ pathEnv: opts.pathEnv, global: g, versionCache: versionCachePath(opts.machineDeps?.home || opts.home || homedir()), ...opts.machineDeps });
  const labels = repoLabels(d.repos.map((r) => r.path));
  // Read each repo's results once; the Security panel below reuses them.
  // One read per repo: the entries keep their ids, which the security runs use as run ids.
  const entries = new Map(d.repos.map((r) => [r.path, readRepoResultEntries(r.path, store)]));
  const results = new Map([...entries].map(([p, es]) => [p, es.map((e) => e.result)]));
  const codewatchByRepo = new Map(d.repos.map((r) => [r.path, collectCodewatch(r.path, opts.trendRuns, gitleaksAvailable, Date.now(), store)]));
  const setups = await setupsP;
  const setupMs = Date.now() - tScan;
  const { usage, cacheHit } = await usageP;
  const spend = spendByRepo(usage.projects, d.repos.map((r) => r.path));
  const repos: RepoPayload[] = d.repos.map((r, i) => {
    const codewatch = codewatchByRepo.get(r.path)!;
    const repoResults = results.get(r.path) || [];
    const s = spend.get(r.path) || null;
    const securityResults = repoResults.some((x) => SECURITY_RESULT_KINDS.some(([k]) => k === x.kind));
    return {
      id: repoId(r.path),
      name: r.name,
      label: labels.get(r.path) || r.name,
      path: r.path,
      spend: s,
      active: codewatch.hasResults || securityResults || (s !== null && s.cost > 0),
      current: r.current,
      hasPrism: r.hasPrism,
      codewatch,
      setup: setups[i],
      security: securitySetup(r.path, repoResults, home),
    };
  });
  const setupRows = sortSetupRows(repos.map((r) => ({
    name: r.name, label: r.label, path: r.path, active: r.active, current: r.current, status: r.setup.status, reviewer: r.setup.reviewer, model: r.setup.model, detail: r.setup.detail, fix: r.setup.fix,
    global: r.setup.global,
    ...(r.setup.cause ? { cause: r.setup.cause } : {}),
    ...(r.setup.managed ? { managed: r.setup.managed } : {}),
    security: r.security,
    // Bypassed repos (warn), set-up repos and repos with activity stay visible.
    // The machine setup applies to every repo, so it does not keep a quiet repo expanded.
    collapsed: !r.current && !r.active && (r.setup.status === 'missing' || r.setup.status === 'opted-out') && (r.security.status === 'missing' || r.security.source === 'machine'),
  })));
  // The summary lists only repos where codewatch is installed or has left
  // results; the rest have nothing to summarize and appear in the setup list.
  const withCodewatch = repos.filter((r) => r.setup.status === 'ok' || r.codewatch.hasResults);
  const cwRows = sortCodewatchRows(withCodewatch.map((r) => ({
    id: r.id, name: r.name, label: r.label, path: r.path, current: r.current, active: r.active, spendMonth: r.spend ? r.spend.cost : null,
    high: r.codewatch.bySeverity.high, medium: r.codewatch.bySeverity.medium, low: r.codewatch.bySeverity.low,
    lastRunAt: r.codewatch.lastRunAt,
    lastReviewId: r.codewatch.lastReviewId,
    reviewer: r.codewatch.lastReviewer ?? r.setup.reviewer,
    unscannedCommits: r.codewatch.secretScanning.unscannedCommits,
    gitleaksWarning: r.codewatch.secretScanning.unscannedCommits > 0,
    trend: rowTrend(r.codewatch.scans),
    ...(r.setup.managed ? { managedNote: managedNote(r.setup.managed.path) } : {}),
  })));
  const suggestions = [globalSuggestion(g, setupRows.filter((r) => r.status === 'missing' || r.cause === 'managed' || r.cause === 'inactive').length)].filter((x): x is Suggestion => x !== null);
  const version = await versionP;
  const agentHooks = (opts.agentHooks || ((repoRoot) => agentHookStatus({
    home: opts.machineDeps?.home || opts.home || homedir(), env: opts.machineDeps?.env || process.env, repoRoot, cli: prismCliCommand(ownCliLocation()),
  })))(d.currentRepo);
  const securityRuns = collectSecurityRuns(repos.map((r) => ({ id: r.id, name: r.label, path: r.path })), (p) => entries.get(p) ?? readRepoResultEntries(p, store), new Date(), opts.securityCheck?.lookup);
  const needs = needsYou({ machine: machineSetup, setup: setupRows, suggestions, agentHooks, version, runs: securityRuns, hooksBanner: g.state === 'elsewhere' || g.state === 'inactive' });
  return {
    schema: PAYLOAD_SCHEMA,
    generated_at: new Date().toISOString(),
    scope: { root: d.scannedRoot, root_display: tildeHome(d.scannedRoot, opts.home || homedir()), current_repo: d.currentRepo, scan_ms: d.scanMs, truncated: d.truncated, error: d.error },
    repos,
    overview: { counts: { repos: repos.length, codewatch: setupRows.filter((r) => r.status === 'ok').length }, setup: setupRows, codewatch: cwRows },
    machine: {
      setup: machineSetup,
      globalHooks: g,
      codeburnSync: { ...effectiveMode(opts.machineDeps?.home || homedir()), help: machineSetup.find((i) => i.id === 'codeburn-sync')?.help ?? null },
      secretScanning: combineSecretScanning(repos.map((r) => r.codewatch.secretScanning), gitleaksAvailable),
    },
    suggestions,
    usage,
    security: collectSecurity(repos, (p) => results.get(p) ?? readRepoResultEntries(p, store).map((e) => e.result), new Date(), opts.securityCheck?.lookup),
    security_runs: securityRuns,
    security_check_gen: checkGen,
    aws: collectAws([...repos.map((r) => r.path), home], undefined, home),
    summary: buildSummary(repos, usage, needs),
    needsYou: needs,
    version,
    agentHooks,
    timing: { scan: tScan - t0, setup: setupMs, usage: usageMs, total: Date.now() - t0, cacheHit },
  };
}
