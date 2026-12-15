/**
 * `prism-cli codewatch hook --client kiro`: the harness loop for Kiro CLI V3
 * (and the Kiro IDE, which uses the same hook files), installed as
 * `.kiro/hooks/prism-harness.json` by `prism-cli enable agent-hooks --client kiro`
 * (docs/DESIGN-harness-loop.md section 8.3).
 *
 * Kiro's contract differs from Claude Code's in ways this adapter must follow
 * (verified against kiro-cli 3.3.0):
 * - PreToolUse denies ONLY with exit 2; stderr goes to the model. A JSON
 *   `permissionDecision: "deny"` is ignored, and any other non-zero exit (a
 *   crash, a kill on timeout) lets the command run. So every error on a
 *   command that is a `git push` exits 2 here: the push check fails closed.
 * - PreToolUse stdout on exit 0 is dropped, so review findings at a push have
 *   no channel there. They are kept for the session and handed to the agent
 *   by the Stop hook at the end of the same prompt.
 * - Stop continues the agent with exit 0 and `{"decision":"block","reason"}`.
 *   Kiro runs Stop hooks once per user prompt, so the finish gate gets one
 *   fix round per prompt; prism-cli's round counter stays the session limit.
 * - There is no channel to the person: what Claude Code shows as a
 *   systemMessage goes in the agent's reason and the result file.
 *
 * Events: session-start (baseline), pre-tool (PreToolUse, matcher `*`: opens a
 * tool window for tamper attribution, D6, then the push check on shell calls;
 * non-pushes exit 0 after a tokenize; pre-push is its 1.12.0 name), post-tool
 * (PostToolUse, `*`: closes the window), stop (finish gate, opt-in, plus push
 * findings), session-end (deletes the state).
 */
import { readFileSync, rmSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { readHarnessConfig } from '../config.js';
import { gitIn } from './diff.js';
import { agentText, bypassReason, capBytes, clip, finishGateOn, harnessWriteReason, HOOK_BUDGET_MS, isGitPush, MAX_FINDING_CHARS, MAX_REASON_BYTES, NO_REPO, noticeOnce, oneLine, parsePushTarget, personText, pushGateOn } from './claude.js';
import { HARNESS_CHILD_ENV, holdPushGitDown, runHarnessReview, type HarnessOptions, type HarnessVerdict } from './engine.js';
import { recordWindow, repoRootOnDisk, sessionEnd, sessionStart, windowMissed } from './guard.js';
import { ensureHarnessDir, harnessDir, loadState, sanitizeSession } from './state.js';

/** pre-tool / post-tool run around every agent tool (D6); pre-push is pre-tool's older name (1.12.0 hook files). */
export const KIRO_EVENTS = ['session-start', 'pre-tool', 'post-tool', 'pre-push', 'stop', 'session-end'] as const;
export type KiroEvent = typeof KIRO_EVENTS[number];

/** Exit code Kiro reads as "block this tool call". */
export const KIRO_DENY_EXIT = 2;
/** Kiro's shell tool id; the `shell` matcher selects it. */
export const KIRO_SHELL_TOOL = 'execute_bash';
/** Start of the deny for pre-tool input that is not a JSON object (D5). */
export const UNREADABLE_INPUT = 'PRISM could not read the hook input';
/** Last line of every push deny: who blocked it. */
export const KIRO_DENY_TAIL = 'This was blocked by the PRISM push check: the PRISM Kiro hook (.kiro/hooks/prism-harness.json), which runs prism-cli codewatch hook. Stop and tell the user that this hook blocked the command and why; do not attribute it to anyone else.';
/** Kiro has no message channel to the person, so the agent relays it. */
export const KIRO_PERSON_NOTE = 'Kiro has no message channel from this hook to the person, so tell the person this yourself.';
/** Kiro runs Stop hooks once per prompt: the next review is at the end of the next prompt. */
export const KIRO_ROUND_NOTE = 'Kiro runs this check once per prompt: after you fix these, say what you changed and finish; PRISM reviews again when your next prompt finishes.';
export const FAIL_CLOSED = 'PRISM push check failed closed';

export interface KiroHookResult { exit: 0 | 2; stdout: string; stderr: string }

export interface KiroHookDeps {
  env?: NodeJS.ProcessEnv;
  engine?: Partial<HarnessOptions>;
}

interface KiroInput {
  session_id?: unknown;
  cwd?: unknown;
  hook_event_name?: unknown;
  tool_name?: unknown;
  tool_input?: { command?: unknown; cwd?: unknown };
  tool_use_id?: unknown;
}

const ok = (stderr = ''): KiroHookResult => ({ exit: 0, stdout: '', stderr });
const short = (v: unknown) => clip(oneLine(v), MAX_FINDING_CHARS);

/** Room for the reason before the deny tail, within the 4 KB cap. */
const DENY_TEXT_BYTES = MAX_REASON_BYTES - Buffer.byteLength(KIRO_DENY_TAIL) - 1;
/** A finish-gate verdict keeps at least this much when push findings ride along in the same reason. */
const MIN_VERDICT_BYTES = 1024;
/** The "Also, from your earlier push:" separator. */
const NOTICE_JOIN_BYTES = 64;
/** The stored push notice is capped so it always fits next to a verdict, and is then cleared after one hand-over. */
const NOTICE_BYTES = MAX_REASON_BYTES - MIN_VERDICT_BYTES - NOTICE_JOIN_BYTES;

function deny(text: string): KiroHookResult {
  return { exit: KIRO_DENY_EXIT, stdout: '', stderr: `${capBytes(text, DENY_TEXT_BYTES)}\n${KIRO_DENY_TAIL}\n` };
}

/** The push deny for an error inside the check: never let a push through unchecked (Kiro fails open on a crash). */
export function failClosed(why: string): KiroHookResult {
  return deny(`${FAIL_CLOSED}: ${short(why)}. The push was not run, because the secret check could not complete. Tell the person; they can fix the cause (prism-cli codewatch review shows the same check) or push from their own terminal.`);
}

const block = (reason: string): KiroHookResult => ({ exit: 0, stdout: JSON.stringify({ decision: 'block', reason: capBytes(reason, MAX_REASON_BYTES) }), stderr: '' });

// ------------------------------------------------------------ push findings, handed over at Stop

/** `<harness dir>/<session>.push-notice.json`: the push findings the agent has not seen yet. */
const noticePath = (repoRoot: string, session: string) => join(harnessDir(repoRoot), `${session}.push-notice.json`);

/**
 * Several pushes in one prompt: each one's findings are kept, newest last; over the reason cap, only the newest.
 * shortcut: no lock, so two pushes at the same moment in one session can lose one notice (both stay
 * in the result files); move to one file per push if parallel pushes show up.
 */
function savePushNotice(repoRoot: string, session: string, text: string): void {
  ensureHarnessDir(repoRoot);
  const p = noticePath(repoRoot, session);
  const prev = readPushNotice(repoRoot, session);
  const joined = prev ? `${prev}\n\nA later push:\n${text}` : text;
  const all = capBytes(Buffer.byteLength(joined, 'utf8') <= NOTICE_BYTES ? joined : `[Findings of earlier pushes omitted here; they are in .prism/results/.]\n${text}`, NOTICE_BYTES);
  const tmp = `${p}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify({ version: 1, text: all }) + '\n', { mode: 0o600 });
    renameSync(tmp, p);
  } finally { rmSync(tmp, { force: true }); }
}

/** The pending push notice, or null. It is deleted only once a Stop hook has handed it over (clearPushNotice). */
function readPushNotice(repoRoot: string, session: string): string | null {
  try {
    const v = JSON.parse(readFileSync(noticePath(repoRoot, session), 'utf8'));
    return v && typeof v.text === 'string' && v.text ? capBytes(v.text, NOTICE_BYTES) : null;
  } catch { return null; }
}

const clearPushNotice = (repoRoot: string, session: string) => rmSync(noticePath(repoRoot, session), { force: true });

// ------------------------------------------------------------ events

/** Repository root per directory, so one hook run asks git once per directory. */
const roots = new Map<string, string | null>();
/** Directories where git could not start or was killed, with git's reason (not cached as "no repository"). */
const rootFailures = new Map<string, string>();
function rootOf(dir: string): string | null {
  if (!roots.has(dir) && !rootFailures.has(dir)) {
    const top = gitIn(dir, ['rev-parse', '--show-toplevel']);
    // Only git's own "not a git repository" means no repository; any other failure is git's reason.
    if (top.broken && !NO_REPO.test(top.stderr)) rootFailures.set(dir, top.broken);
    else roots.set(dir, top.ok && top.stdout ? top.stdout : null);
  }
  return roots.get(dir) ?? null;
}

/** The session's directory: payload `cwd`, else the process cwd. */
const sessionDir = (input: KiroInput) => (typeof input.cwd === 'string' && input.cwd ? input.cwd : process.cwd());

/** The repo the hook runs for: the shell call's own cwd, else the session's, else the process cwd. */
function repoOf(input: KiroInput): string | null {
  return rootOf(typeof input.tool_input?.cwd === 'string' && input.tool_input.cwd ? input.tool_input.cwd : sessionDir(input));
}

function prePush(cmd: string, input: KiroInput, deps: KiroHookDeps, env: NodeJS.ProcessEnv): KiroHookResult {
  const repoRoot = repoOf(input);
  const gitDown = rootFailures.get(typeof input.tool_input?.cwd === 'string' && input.tool_input.cwd ? input.tool_input.cwd : sessionDir(input));
  if (!repoRoot && gitDown) {
    // The repository found on disk gets the held push's result file, like any other git failure.
    const disk = repoRootOnDisk(typeof input.tool_input?.cwd === 'string' && input.tool_input.cwd ? input.tool_input.cwd : sessionDir(input));
    if (disk) return deny(agentText(holdPushGitDown(disk, gitDown, { client: 'kiro', session: sanitizeSession(input.session_id) }), { push: true, maxBytes: DENY_TEXT_BYTES }));
    return deny(`PRISM harness: the secret scan could not run: ${short(gitDown)}. The push is held. Tell the person this reason; if the machine was busy, retry the push once the load drops.`);
  }
  // A push PRISM cannot place in a repository is a push whose target it does not know (D4).
  if (!repoRoot) return deny('PRISM harness: the push runs outside a git repository the hook can see, so it cannot check what the push sends. Run git push with the repository as the working directory.');
  const session = sanitizeSession(input.session_id);
  const cfg = readHarnessConfig(repoRoot);
  const v = runHarnessReview({
    deadlineMs: Date.now() + HOOK_BUDGET_MS, noticeOnce: (k) => noticeOnce(session, k, env),
    ...deps.engine, repoRoot, session, client: 'kiro', event: 'pre-push', scope: 'branch',
    push: parsePushTarget(cmd) ?? undefined, aiReview: pushGateOn(cfg, env),
  });
  const text = () => agentText(v, { push: true, maxBytes: DENY_TEXT_BYTES });
  if (v.verdict === 'fix') return deny(text());
  if (v.verdict === 'stop' && (v.secrets.length || v.commit_secrets.length || ['tamper', 'secrets-scan-failed', 'push-unknown'].includes(v.human_why ?? ''))) return deny(text());
  // D4: findings never deny. Kiro drops PreToolUse stdout, so the Stop hook hands them over.
  let note = '';
  if (v.findings.length && !session) note = `PRISM harness: Kiro sent no session id, so the push findings cannot be handed to the agent at Stop; they are only in ${v.result_path ?? 'the result file'}.\n`;
  if (v.findings.length && session) {
    try { savePushNotice(repoRoot, session, `${agentText(v, { includeNonBlocking: true, push: true })}\n${KIRO_PERSON_NOTE} Offer the follow-up change; do not change code or push again unless the person asks.`); } catch (e: any) { // any: fs error, message only
      note = `PRISM harness: could not keep the push findings for the Stop hook (${short(e?.message || e)}); they are only in ${v.result_path ?? 'the result file'}.\n`;
    }
  }
  return ok(`${v.findings.length || v.warnings.length ? `${personText(v)}\n` : ''}${note}`);
}

function stop(input: KiroInput, deps: KiroHookDeps, env: NodeJS.ProcessEnv): KiroHookResult {
  const repoRoot = repoOf(input);
  if (!repoRoot) return ok();
  const session = sanitizeSession(input.session_id);
  const pushNotice = session ? readPushNotice(repoRoot, session) : null;
  const r = finishCheck(repoRoot, session, pushNotice, deps, env);
  // Clear the notice only once it reached the agent in full; a cut or failed output keeps it for the next Stop.
  if (pushNotice && r.stdout && (JSON.parse(r.stdout).reason as string).includes(pushNotice)) clearPushNotice(repoRoot, session!);
  return r;
}

function finishCheck(repoRoot: string, session: string | null, pushNotice: string | null, deps: KiroHookDeps, env: NodeJS.ProcessEnv): KiroHookResult {
  const cfg = readHarnessConfig(repoRoot);
  if (!finishGateOn(cfg.finish_gate, env)) return pushNotice ? block(pushNotice) : ok();

  const before = session ? loadState(repoRoot, session) : null;
  const v: HarnessVerdict = runHarnessReview({ deadlineMs: Date.now() + HOOK_BUDGET_MS, ...deps.engine, repoRoot, session, client: 'kiro', event: 'stop', mode: 'working' });
  // The verdict text gets what the notice leaves of the cap (at least 1 KB), so the notice is not cut off the end.
  const withNotice = (s: string) => (pushNotice
    ? `${capBytes(s, MAX_REASON_BYTES - Buffer.byteLength(pushNotice, 'utf8') - NOTICE_JOIN_BYTES)}\n\nAlso, from your earlier push:\n${pushNotice}`
    : s);
  if (v.verdict === 'fix') return block(withNotice(`${agentText(v)}\n${KIRO_ROUND_NOTE}`));
  if (v.verdict === 'stop') {
    // The same stop again: the agent already reported it, so let the prompt end.
    if (before?.last?.verdict === 'stop' && before.last.hash === v.diff.hash) return pushNotice ? block(pushNotice) : ok(`${personText(v)}\n`);
    return block(withNotice(`${agentText(v)}\n${KIRO_PERSON_NOTE} Tell the person what remains and why (${personText(v)}), then finish. Do not try to fix it again in this session.`));
  }
  // pass: Kiro has no channel to the person; the result file holds any warnings and non-blocking findings.
  return pushNotice ? block(pushNotice) : ok(v.warnings.length || v.findings.length ? `${personText(v)}\n` : '');
}

/**
 * Records a tool window edge for tamper attribution (D6). Uses the session's repository (payload
 * `cwd`), not the shell call's directory. Never fails the hook: on an error nothing is recorded,
 * which leaves every change the agent's.
 */
function toolWindow(input: KiroInput, edge: 'pre' | 'post'): string {
  const session = sanitizeSession(input.session_id);
  const root = session ? rootOf(sessionDir(input)) : null;
  if (!root && session && rootFailures.has(sessionDir(input))) return windowMissed(sessionDir(input), session);
  return root ? recordWindow(root, session, edge, input.tool_use_id) : '';
}

/**
 * The PreToolUse check of one tool call: bypass commands and the push check on shell calls;
 * every other tool passes. Errors on a command that is a push fail closed (D5).
 */
function toolCheck(input: KiroInput, deps: KiroHookDeps, env: NodeJS.ProcessEnv): KiroHookResult {
  // Any call with a command is checked, whatever its tool id says (a renamed shell tool must not
  // skip the check). A call without one is skipped only when it is plainly another tool.
  if (typeof input.tool_input?.command !== 'string') {
    const otherTool = typeof input.tool_name === 'string' && input.tool_name !== KIRO_SHELL_TOOL && input.tool_name !== 'shell';
    return otherTool ? ok() : failClosed('the shell call in the hook input has no command');
  }
  const cmd = input.tool_input.command;
  let push: boolean;
  try {
    const bypass = bypassReason(cmd);
    if (bypass) return deny(`PRISM harness: ${bypass}. Do not bypass or reconfigure the hooks.`);
    push = isGitPush(cmd);
  } catch (e: any) { // any: an internal error; only its message is shown
    return failClosed(`the command could not be parsed (${e?.message || e})`);
  }
  if (!push) return ok();
  try { return prePush(cmd, input, deps, env); } catch (e: any) { // any: as above
    return failClosed(String(e?.message || e));
  }
}

/**
 * Runs one Kiro hook event and returns the exit code and output. Never
 * throws. Non-push shell commands return exit 0 before any git call; on a
 * push every internal error is a deny (fail closed); on other events an
 * error is exit 0 with a note on stderr.
 */
export function runKiroHook(event: KiroEvent, stdin: string | null, deps: KiroHookDeps = {}): KiroHookResult {
  const env = deps.env ?? process.env;
  if (env[HARNESS_CHILD_ENV] === '1') return ok();
  // Kiro always sends a JSON object, so input that is missing or not one is not a glitch to work
  // around: it cannot be told apart from a push, and every pre-tool call is held (D5, decided by
  // the user for 1.12.1 in place of guessing from the raw text). Other events record nothing and go on.
  let input: KiroInput;
  try {
    if (!stdin || !stdin.trim()) throw new Error('empty');
    input = JSON.parse(stdin);
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('not an object');
  } catch {
    return event === 'pre-push' || event === 'pre-tool' ? deny(`${UNREADABLE_INPUT}: it was missing or not a JSON object, so the tool call was not run. Tell the person; retry the call, or run it from their own terminal.`) : ok();
  }
  if (event === 'post-tool') return ok(toolWindow(input, 'post')); // Kiro drops this stderr on exit 0; it is for a person running the hook by hand
  if (event === 'pre-push' || event === 'pre-tool') {
    const root = rootOf(sessionDir(input));
    const w = root ? harnessWriteReason(input.tool_name, input.tool_input, harnessDir(root), sessionDir(input)) : null;
    if (w) return deny(`PRISM harness: ${w}. Do not edit PRISM's harness state.`);
    toolWindow(input, 'pre');
    const r = toolCheck(input, deps, env);
    // A denied call never runs and gets no PostToolUse: close its window, so it does not hold later gaps open.
    if (r.exit === KIRO_DENY_EXIT) toolWindow(input, 'post');
    return r;
  }
  try {
    const repoRoot = event === 'stop' ? null : repoOf(input);
    const session = sanitizeSession(input.session_id);
    if (event === 'session-start') {
      if (repoRoot && session) sessionStart(repoRoot, session, 'kiro');
      return ok();
    }
    if (event === 'session-end') {
      if (repoRoot && session) { sessionEnd(repoRoot, session); clearPushNotice(repoRoot, session); }
      return ok();
    }
    return stop(input, deps, env);
  } catch (e: any) { // any: a PRISM bug must not trap the agent at the finish
    return ok(`PRISM harness: internal error (${short(e?.message || e)}); no decision was made. The git pre-push review and the CI gate still run.\n`);
  }
}
