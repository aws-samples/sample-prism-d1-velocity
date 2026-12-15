/**
 * Codewatch result schema and writer (local git-hook gate runs).
 *
 * Every local gate run (the pre-commit secret scan, the pre-push review, and a
 * detected skip of either) is written as one JSON file. Repo-scoped runs go to
 * the machine store under `~/.prism/results/repos/<key>/`; the schema lives
 * here, not in the hook code, so `prism-cli dashboard` and CI can read the
 * same files without re-deriving the shape.
 *
 * Legacy results under a repo's `.prism/results/` remain readable: the central
 * store is additive. The installer still adds the legacy directory to
 * .gitignore so old files are not committed.
 */
import { linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { appendFileSync, existsSync as fileExists } from 'node:fs';
import { run } from '../utils/exec.js';
import type { Finding as AuditFinding, Severity as AuditSeverity } from '../utils/audit.js';
import { RESULT_ID_RE } from './result-paths.js';

export const RESULT_SCHEMA_VERSION = 1;
export const RESULTS_DIR = '.prism/results';

/** Pre-commit ran with no gitleaks on PATH: the commit was allowed but not secret-scanned. */
export const REASON_GITLEAKS_MISSING = 'gitleaks-missing';

export type Severity = 'high' | 'medium' | 'low';
export type FindingCategory = 'quality' | 'security';

export interface Finding {
  severity: Severity;
  category: FindingCategory;
  /** Rule that fired: a gitleaks RuleID, or the review rule the reviewer named. */
  rule: string;
  file: string;
  line: number | null;
  message: string;
  /** security-review / security-pentest: the Security Agent risk level (CRITICAL ... UNKNOWN), finding title, CWE and id. */
  risk_level?: string;
  title?: string;
  cwe?: string | null;
  finding_id?: string;
  /**
   * security-review / security-pentest: the finding's full description; security-threat-model: the
   * threat's full statement. Redacted. `message` keeps the 200-character form; absent before 1.18.0.
   */
  description?: string;
  /** security-review only: the path exactly as the service reported it (file is repo-relative). */
  raw_file?: string;
  /** security-threat-model only: the threat's id, STRIDE categories, mitigation and every evidence path (repo-relative). */
  threat_id?: string;
  stride?: string[];
  recommendation?: string;
  evidence?: string[];
  /** security-threat-model only: the components and assets the threat affects (impactedAssets). Absent before 1.20.1. */
  assets?: string[];
  /** security-pentest only: the agent's confidence (HIGH | MEDIUM | LOW | FALSE_POSITIVE). */
  confidence?: string;
}

/**
 * `secrets` = gitleaks; `review` = the reviewer (kiro-cli / Claude Code);
 * `security-review` = an AWS Security Agent code review job;
 * `security-threat-model` = an AWS Security Agent threat model job;
 * `security-pentest` = an AWS Security Agent penetration test job;
 * `agent-harness` = one run of the agent harness loop (`codewatch review`, hook `agent`).
 * Readers that do not know a kind must skip it.
 */
export type ResultKind = 'secrets' | 'review' | 'security-review' | 'security-threat-model' | 'security-pentest' | 'aws-check' | 'agent-harness';

/** agent-harness only: the verdict behind the result (docs/DESIGN-harness-loop.md section 11). */
export interface HarnessResultInfo {
  client: string | null;
  event: string;
  session: string | null;
  verdict: 'pass' | 'fix' | 'stop';
  round: number;
  max_rounds: number;
  scope: string;
  secrets: number;
  dropped_out_of_scope: number;
  cached: boolean;
  human_needed: boolean;
  human_why: string | null;
  fail_open: boolean;
  secrets_scanned: boolean;
  block_on: string[];
  blocking_findings: number;
  nonblocking_findings: number;
  wall_s: number;
  cost_usd: number | null;
}

/**
 * aws-check only: one `prism-cli aws check` run. The audit findings live in
 * `checks` (their shape differs from a code finding); `findings` stays empty.
 */
export interface AwsCheckInfo {
  /** The run's id, also its file name (`aws-<run_id>-aws-check.json`). Absent on results written before 1.16.0. */
  run_id?: string;
  account: string;
  alias: string | null;
  region: string;
  profile: string | null;
  /** Where the profile came from, e.g. "--profile" or "aws connect, user". */
  profile_source: string | null;
  /** The sections that ran, in order. */
  sections: string[];
  /** PASS / FAIL / INDETERMINATE counts per section. */
  section_counts: Record<string, { pass: number; fail: number; indeterminate: number }>;
  counts: { pass: number; fail: number; indeterminate: number };
  /** FAIL findings per severity. */
  fail_by_severity: Record<AuditSeverity, number>;
  checks: AuditFinding[];
}

/** security-threat-model only: the job behind the result. */
export interface ThreatModelInfo {
  job_id: string;
  threat_model_id: string;
  agent_space_id: string;
  region: string;
  account?: string;
  job_status: string;
  /** Threats per severity (CRITICAL ... INFO). */
  counts: Record<string, number>;
  /** Threats per STRIDE category. */
  stride_counts: Record<string, number>;
  /** Repo paths of the scope docs, as read from the commit. */
  scope_docs: string[];
  /** The agent's system overview, in full; null until the job completes. */
  system_overview: string | null;
  service_created_at?: string | null;
  service_updated_at?: string | null;
  /** updatedAt - createdAt of the finished job, and our wall time waiting for it (threat-model only). Absent before 1.18.0. */
  service_duration_s?: number | null;
  wall_s?: number | null;
}

/** security-review only: the job behind the result. */
export interface SecurityReviewInfo {
  job_id: string;
  code_review_id: string;
  agent_space_id: string;
  region: string;
  /** The AWS account the job ran in, so `security findings` only completes its own account's pending records. */
  account?: string;
  /** diff: the branch diff base...tip. full: the whole repo at tip. unknown: fetched later by `security findings`. */
  scope: 'diff' | 'full' | 'unknown';
  /**
   * The commit the code review's source asset (repo/<slug>/latest.zip) held
   * when the job started: the code a diff job reads around the patch. null
   * when unknown (a job `security findings` fetched with no pending record).
   */
  context_commit?: string | null;
  job_status: string;
  /** Findings per Security Agent risk level. */
  counts: Record<string, number>;
  /** The service's job timestamps, and updatedAt - createdAt (queue plus run time), when it reported them. */
  service_created_at?: string | null;
  service_updated_at?: string | null;
  service_duration_s?: number | null;
  /** Our wall time from starting the job to seeing it finish (code-review only; includes polling). */
  wall_s?: number | null;
}

/**
 * security-pentest only: the penetration-test job behind the result, and the
 * temporary environment it ran against. Mirrors SecurityReviewInfo; a pentest
 * finding has no file/line, carries a `confidence`, and the environment handle
 * is what `security pentest --cleanup` tears down.
 */
export interface PentestInfo {
  job_id: string;
  pentest_id: string;
  agent_space_id: string;
  /** True when this run created a dedicated agent space (teardown deletes it); false when it reused a shared one. */
  agent_space_dedicated: boolean;
  region: string;
  /** The AWS account the job ran in, so findings only completes its own account's pending records. */
  account?: string;
  /** The verified target domain the pentest ran against (app.<zone>). */
  target_host: string;
  job_status: string;
  /** Findings per Security Agent risk level, after dropping FALSE_POSITIVE confidence (unless --include-false-positives). */
  counts: Record<string, number>;
  /** First paragraph of the job's `overview` text, when the service reported one. */
  overview?: string | null;
  /** The CloudFormation stack and run slug of the temporary environment, for --cleanup. */
  stack?: string | null;
  slug?: string | null;
  /** When the environment is set to auto-expire (the prism:expires-at tag), ISO. */
  expires_at?: string | null;
  /** The agent ENIs' security group id: teardown waits for its ENIs to drain before destroying the stack. */
  agent_security_group_id?: string | null;
  /** The app container's log group, for debugging hints. */
  app_log_group?: string | null;
  /** The PRIVATE_VPC target domain this run created; teardown deletes it. */
  target_domain_id?: string | null;
  /** Set when the last teardown left the stack up (destroy failed twice); --cleanup retries it. */
  teardown_failed?: { at: string; reason: string } | null;
  /** Started with --keep: --status leaves the environment up after the job (only --cleanup removes it). */
  keep?: boolean | null;
  service_created_at?: string | null;
  service_updated_at?: string | null;
  service_duration_s?: number | null;
  wall_s?: number | null;
  /** The deploy that stood the environment up (1.21.7): kept on the pending and finished record. Absent before 1.21.7. */
  deploy?: PentestDeploy | null;
  /** 1.21.12: the cleanup after the job finished. Absent on older records and while the job runs. */
  cleanup?: PentestCleanup | null;
}

/**
 * security-pentest only (1.21.12): where the teardown after the job stands. cleaning_up: findings saved, the
 * teardown is under way or queued; cleanup_failed: it stopped (reason says why), Clean up retries it; kept: started
 * with --keep, the environment is up on purpose; verified: the stack and the Security Agent resources the run
 * recorded were checked gone.
 */
export interface PentestCleanup {
  state: 'cleaning_up' | 'cleanup_failed' | 'kept' | 'verified';
  /** When the cleanup started (the job was seen finished), ISO. */
  since: string;
  /** The last cleanup step or check, ISO. */
  at: string;
  /** What is still there, one short line each; empty once verified. */
  left: string[];
  /** cleanup_failed: why, redacted. */
  reason?: string | null;
  /** Stack deletions the dashboard's cycle has requested (it gives up after the teardown's own retry). */
  attempts?: number;
  /** How many times the Security Agent deletes were sent (the second time only for what was still there). */
  sa_deletes?: number;
  /** Checks in a row that could not tell whether something is gone (a read failed); the cleanup fails after CLEANUP_UNCHECKED_MAX. */
  unchecked?: number;
  /** When the agent's network interfaces were first seen still attached. */
  eni_since?: string | null;
  verified_at?: string | null;
}

/** security-pentest only: the deploy before the job starts (status deploying), written before anything is deployed. */
export interface PentestDeploy {
  /** preparing, building, pushing, deploying, health, registering, starting (security/pentest.ts DEPLOY_PHASES). */
  phase: string;
  /** When it reached that phase, ISO. */
  phase_at: string;
  /** Every phase it reached, in order, with when. */
  history?: { phase: string; at: string }[];
  /** The process running the deploy; null until it has started (the dashboard writes the record, then starts it). */
  pid: number | null;
  /** Its output: a file name in .prism/results/ (started from the dashboard); null when it runs in a terminal. */
  log: string | null;
  /** The target as picked, repo-relative. */
  app_dir: string;
  dockerfile: string;
  port: number;
  health_path: string;
  /** Set when the deploy's process went away before the job started (the dashboard's check, or --status/--cleanup). */
  interrupted?: { at: string; reason: string } | null;
}
/** `agent`: an AI agent's own hook or tool call (the harness loop), never a person's git hook. */
export type ResultHook = 'pre-commit' | 'pre-push' | 'ci' | 'manual' | 'agent';
/**
 * ok        ran, nothing found
 * findings  ran, found something
 * error     could not produce a verdict (tool missing, crashed, unparseable output)
 * skipped   did not run: no changes to review, or the hook was bypassed (`--no-verify`)
 * pending   security-review / security-pentest: the job was started and has no
 *           verdict yet. finished_at equals started_at until the record is
 *           completed in place.
 * deploying security-pentest only (1.21.7): the environment is being deployed and
 *           no job has started yet; pentest.deploy says where. The same record
 *           becomes pending when the job starts, or error when the deploy fails.
 */
export type ResultStatus = 'ok' | 'findings' | 'error' | 'skipped' | 'pending' | 'deploying';

export interface PrismResult {
  schema_version: typeof RESULT_SCHEMA_VERSION;
  kind: ResultKind;
  hook: ResultHook;
  status: ResultStatus;
  /** Tool that produced the verdict: 'gitleaks', 'kiro', 'claude', or 'none'. */
  tool: string;
  tool_version: string | null;
  /** Model the reviewer reported, or the one requested if it reported none. null when unknown. */
  model: string | null;
  /** Commit reviewed. null for pre-commit, where the commit does not exist yet. */
  commit: string | null;
  /**
   * Tree object of the change. For pre-commit this is the staged tree, which
   * equals the tree of the commit that follows -- how a later pre-push links a
   * pushed commit back to its secret scan, and so detects `--no-verify`.
   */
  tree: string | null;
  branch: string | null;
  upstream: string | null;
  /** Base commit of the reviewed range (pre-push). */
  base: string | null;
  started_at: string;
  finished_at: string;
  findings: Finding[];
  summary: string | null;
  score: number | null;
  /**
   * Why the run errored or was skipped. Free text, except these codes, which
   * consumers (the dashboard, CI) match on exactly: see REASON_*.
   */
  reason: string | null;
  /** Present on kind security-review. */
  security?: SecurityReviewInfo;
  /** Present on kind security-threat-model. */
  threat_model?: ThreatModelInfo;
  /** Present on kind security-pentest. */
  pentest?: PentestInfo;
  /** Present on kind aws-check. */
  aws_check?: AwsCheckInfo;
  /** Present on kind agent-harness. */
  harness?: HarnessResultInfo;
}

export type ResultInit = Omit<PrismResult, 'schema_version' | 'tool_version' | 'model' | 'commit' | 'tree' | 'branch' | 'upstream' | 'base' | 'summary' | 'score' | 'reason' | 'findings'>
  & Partial<Pick<PrismResult, 'tool_version' | 'model' | 'commit' | 'tree' | 'branch' | 'upstream' | 'base' | 'summary' | 'score' | 'reason' | 'findings'>>;

export function makeResult(init: ResultInit): PrismResult {
  return {
    schema_version: RESULT_SCHEMA_VERSION,
    tool_version: null,
    model: null,
    commit: null,
    tree: null,
    branch: null,
    upstream: null,
    base: null,
    summary: null,
    score: null,
    reason: null,
    findings: [],
    ...init,
  };
}

/** Keeps only characters safe in a file name, so no value can escape the results dir. */
function safePart(s: string): string {
  return s.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40) || 'x';
}

/** `20261104T202000123Z` -- sortable, colon-free. */
export function compactTimestamp(iso: string): string {
  return iso.replace(/[-:]/g, '').replace('.', '');
}

/** An aws check run id: `<compact time>-<6 random hex>`. Sortable by time, and free of any account id. */
export function newRunId(startedIso: string): string {
  return `${compactTimestamp(startedIso)}-${randomBytes(3).toString('hex')}`;
}

/**
 * `<commit12>-<time>-<hook>-<kind>.json`, or `tree-<tree12>-...` when there is
 * no commit yet (pre-commit).
 */
export function resultFileName(r: PrismResult): string {
  // An account check is not tied to a commit, and its name carries no account id: `aws-<run_id>-aws-check.json`.
  // Results written before 1.16.0 are named `aws-<account>-<region>-<time>-aws-check.json`; they still load (by content).
  if (r.kind === 'aws-check' && r.aws_check) {
    return `aws-${safePart(r.aws_check.run_id ?? compactTimestamp(r.started_at))}-${safePart(r.kind)}.json`;
  }
  const id = r.commit ? safePart(r.commit.slice(0, 12)) : r.tree ? `tree-${safePart(r.tree.slice(0, 12))}` : 'nocommit';
  return `${id}-${compactTimestamp(r.started_at)}-${safePart(r.hook)}-${safePart(r.kind)}.json`;
}

/**
 * Writes a result atomically (temp file + rename), so a dashboard reading the
 * directory never sees a half-written file. Returns the absolute path.
 */
/**
 * Makes sure `.prism/results/` is ignored in this clone. Under the global
 * hooks a repo may never have had codewatch installed, so it has no .gitignore
 * entry; `.git/info/exclude` is local to the clone and keeps the working tree
 * clean without touching any tracked file. Outside a git repo it does nothing.
 */
export function ensureResultsExcluded(repoRoot: string): boolean {
  return ensureDirExcluded(repoRoot, RESULTS_DIR, 'prism-cli codewatch results (local)');
}

/** Adds `/<dir>/` to `.git/info/exclude` unless git already ignores it. */
export function ensureDirExcluded(repoRoot: string, dir: string, comment: string): boolean {
  const probe = run('git', ['-C', repoRoot, 'check-ignore', '-q', `${dir}/probe.json`]);
  if (probe.ok) return false;
  const p = run('git', ['-C', repoRoot, 'rev-parse', '--path-format=absolute', '--git-path', 'info/exclude']);
  if (!p.ok || !p.stdout) return false;
  mkdirSync(dirname(p.stdout), { recursive: true });
  const prefix = fileExists(p.stdout) && !readFileSync(p.stdout, 'utf8').endsWith('\n') ? '\n' : '';
  appendFileSync(p.stdout, `${prefix}# ${comment}\n/${dir}/\n`);
  return true;
}

/**
 * Writes a result atomically (temp file + rename), so a dashboard reading the
 * directory never sees a half-written file. Returns the absolute path.
 */
export function writeResultToDir(dir: string, r: PrismResult, id?: string): string {
  if (id !== undefined && !RESULT_ID_RE.test(id)) throw new Error(`invalid result id: ${id}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const dest = join(dir, id !== undefined ? `${id}.json` : resultFileName(r));
  const tmp = `${dest}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(r, null, 2) + '\n', { mode: 0o600 });
  if (id !== undefined) {
    renameSync(tmp, dest);
    return dest;
  }
  // A new result never replaces another one: two runs on one commit in the same millisecond (several
  // hooks at once) get `-2`, `-3`, ... The hard link fails if the name is taken, so no race loses one.
  try {
    for (let n = 1; n <= MAX_NAME_TRIES; n++) {
      const name = n === 1 ? dest : dest.replace(/\.json$/, `-${n}.json`);
      try {
        linkSync(tmp, name);
        return name;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'EEXIST') continue;
        // A file system without hard links: the plain rename, as before 1.21.27.
        renameSync(tmp, name);
        return name;
      }
    }
    throw new Error(`no free result file name for ${dest}`);
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** Results with one name that `writeResultToDir` tries before it gives up. */
const MAX_NAME_TRIES = 100;

/**
 * `id` (a ResultEntry id) rewrites that existing file in place instead of
 * naming a new one: how a pending security-review record is completed.
 *
 * This is the legacy per-repo writer. Repo-scoped callers should use
 * `writeRepoResult` from result-store.ts; home-level AWS checks still use this.
 */
export function writeResult(repoRoot: string, r: PrismResult, id?: string): string {
  const dir = resolve(repoRoot, RESULTS_DIR);
  if (!fileExists(dir)) {
    try { ensureResultsExcluded(repoRoot); } catch { /* never fail a write over this */ }
  }
  return writeResultToDir(dir, r, id);
}

export interface ResultEntry {
  /** File name without `.json`: the result's stable id (used by report links). */
  id: string;
  result: PrismResult;
  /** Absolute file this entry was read from, when known. */
  path?: string;
}

/** Every parseable result in `dir` with its id and path. Ids come from the directory listing, never from input. */
export function readResultEntriesFromDir(dir: string): ResultEntry[] {
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith('.json'));
  } catch {
    return [];
  }
  const out: ResultEntry[] = [];
  for (const f of files) {
    try {
      const r = JSON.parse(readFileSync(join(dir, f), 'utf8'));
      if (r && r.schema_version === RESULT_SCHEMA_VERSION) out.push({ id: f.slice(0, -'.json'.length), result: r, path: join(dir, f) });
    } catch { /* skip */ }
  }
  return out;
}

/** Every parseable result with its id. Ids come from the directory listing, never from input. */
export function readResultEntries(repoRoot: string): ResultEntry[] {
  return readResultEntriesFromDir(resolve(repoRoot, RESULTS_DIR));
}

/** Reads every parseable result file. Unparseable files are ignored, not fatal. */
export function readResults(repoRoot: string): PrismResult[] {
  return readResultEntries(repoRoot).map((e) => e.result);
}

export function countBySeverity(findings: Finding[]): Record<Severity, number> {
  const c: Record<Severity, number> = { high: 0, medium: 0, low: 0 };
  for (const f of findings) c[f.severity]++;
  return c;
}
