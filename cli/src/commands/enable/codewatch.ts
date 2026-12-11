import { createInterface } from 'node:readline';
import { getAssetPath } from '../../utils/root.js';
import { run } from '../../utils/exec.js';
import {
  GITLEAKS_BASELINE_PATH, isDefaultModel, MODEL_ID_RE, modelLabel, readEvalConfig, resolveReviewModel, reviewModelGitKey,
  REVIEWER_GIT_CONFIG_KEY, RULES_PATH, writeEvalConfig,
} from '../../codewatch/config.js';
import { gitleaksInstallHint, installGitleaksConfig } from '../../codewatch/gitleaks.js';
import { ensureResultsIgnored, HOOK_MARKER, installHooks, isOptedOut, MANAGED_HOOKS, repoHooksDir, retireLegacyCommitMsgHook, uninstallHooks } from '../../codewatch/hooks.js';
import { ADAPTERS, detectReviewers, findOnPath, isReviewerId, REVIEWER_IDS, type ReviewerId } from '../../codewatch/reviewers/index.js';
import { ensureRulesFile } from '../../codewatch/rules.js';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { describeHooksPath, globalHooksDir, installGlobal, OPT_OUT_KEY, readGlobalHooksPath, readHooksPaths, uninstallGlobal } from '../../codewatch/globalHooks.js';
import { resolve } from 'node:path';
import { discoverRepos } from '../../dashboard/repos.js';
import { enableCodewatchFix } from '../../dashboard/setup.js';
import { listKiroModels } from '../../codewatch/reviewer-settings.js';

function ask(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((r) => rl.question(question, (a) => { rl.close(); r(a.trim()); }));
}

/**
 * Chooses the team's default reviewer. An explicit --reviewer wins; with one
 * tool on PATH it is used; with both, the developer is asked (non-TTY: claude,
 * the repo's primary tool); with neither, the existing setting is kept.
 */
async function chooseReviewer(flag: string | undefined, existing: string | undefined, tty: boolean): Promise<{ id: ReviewerId | null; how: string }> {
  if (flag) {
    if (!isReviewerId(flag)) throw new Error(`--reviewer must be one of: ${REVIEWER_IDS.join(', ')}`);
    return { id: flag, how: '--reviewer flag' };
  }
  const found = detectReviewers();
  if (found.length === 1) return { id: found[0], how: `only ${ADAPTERS[found[0]].binary} is on PATH` };
  if (found.length === 0) {
    return { id: isReviewerId(existing) ? existing : null, how: 'neither kiro-cli nor claude is on PATH' };
  }
  if (!tty) {
    const id = isReviewerId(existing) ? existing : 'claude';
    return { id, how: `both found, no TTY to ask; using ${isReviewerId(existing) ? 'the existing setting' : 'claude'}` };
  }
  const def = isReviewerId(existing) ? existing : 'claude';
  const a = (await ask(`Both kiro-cli and claude are installed. Which should review pushes? [kiro/claude] (${def}) `)).toLowerCase();
  const id = a === '' ? def : a;
  if (!isReviewerId(id)) throw new Error(`unknown reviewer "${a}"; expected ${REVIEWER_IDS.join(' or ')}`);
  return { id, how: 'chosen at the prompt' };
}

/** Claude Code's documented model aliases (`claude --help`: an alias for the latest model); it has no list command. */
export const CLAUDE_MODEL_ALIASES = ['sonnet', 'opus', 'haiku'];
/** Models from `kiro-cli chat --list-models` offered at the prompt; any other id can be typed. */
export const KIRO_MODELS_LISTED = 8;

export function modelFlagError(m: string): string | null {
  return MODEL_ID_RE.test(m.trim()) ? null : `--model must match ${MODEL_ID_RE.source} (the rule the CI eval gate uses)`;
}

/** Re-exported for the enable command and its tests. */
export { listKiroModels };

export interface ModelPromptDeps {
  tty: boolean;
  ask: (q: string) => Promise<string>;
  print: (line: string) => void;
  listKiroModels: () => string[] | null;
  /** eval.model already in .prism/config.json. */
  existing?: string;
}

/** write:false leaves eval.model as it is; model:null removes it (the reviewer's default). */
export type ModelDecision = { write: false; how: string } | { write: true; model: string | null; how: string };

/**
 * The review model. --model wins (auto/default clears it). Otherwise, in a
 * terminal, the developer picks from a short list for the chosen reviewer;
 * Enter keeps the current setting. Without a terminal (or with --yes) nothing
 * is written.
 */
export async function chooseModel(flag: string | undefined, reviewer: ReviewerId | null, deps: ModelPromptDeps): Promise<ModelDecision> {
  if (flag !== undefined) {
    const err = modelFlagError(flag);
    if (err) throw new Error(err);
    return { write: true, model: isDefaultModel(flag) ? null : flag.trim(), how: '--model flag' };
  }
  if (!reviewer || !deps.tty) return { write: false, how: 'not asked' };
  const listed = reviewer === 'kiro' ? (deps.listKiroModels() ?? []).slice(0, KIRO_MODELS_LISTED) : CLAUDE_MODEL_ALIASES;
  const dflt = reviewer === 'kiro' ? 'auto' : "Claude Code's default";
  const other = listed.length + 2;
  deps.print(`Review model for ${ADAPTERS[reviewer].displayName}${deps.existing ? ` (now ${deps.existing})` : ''}:`);
  deps.print(`  1) default (recommended): ${dflt}`);
  listed.forEach((m, i) => deps.print(`  ${i + 2}) ${m}`));
  deps.print(`  ${other}) other (type an id)`);
  const a = (await deps.ask(`Choose [1-${other}] (Enter: ${deps.existing ? 'keep' : 'default'}) `)).trim();
  if (a === '') return { write: false, how: 'kept at the prompt' };
  const n = /^\d+$/.test(a) ? Number(a) : NaN;
  let id: string;
  if (n === 1) return { write: true, model: null, how: 'chosen at the prompt' };
  if (n >= 2 && n < other) id = listed[n - 2];
  else if (n === other) id = (await deps.ask('Model id: ')).trim();
  else if (Number.isNaN(n)) id = a;
  else throw new Error(`no choice ${a}; expected 1-${other}`);
  if (modelFlagError(id)) throw new Error(`model "${id.slice(0, 100)}" must match ${MODEL_ID_RE.source}`);
  return { write: true, model: isDefaultModel(id) ? null : id, how: 'chosen at the prompt' };
}

export default {
  description: `Install codewatch git hooks: gitleaks pre-commit (blocks) and a report-only pre-push code review (kiro-cli or Claude Code). Turn them off in a repo with "git config ${OPT_OUT_KEY} false"`,
  options: [
    { flags: '--reviewer <tool>', description: `Team default reviewer: ${REVIEWER_IDS.join(' | ')} (skips detection)` },
    { flags: '--model <id>', description: `Review model: eval.model in .prism/config.json (with --global: git config --global prism.<tool>Model, for --reviewer's tool). auto or default clears it` },
    { flags: '--yes', description: 'Do not ask for the reviewer or model' },
    { flags: '--uninstall', description: 'Remove the hooks and restore any hooks they replaced' },
    { flags: '--global', description: 'Install for every repo: hooks in ~/.prism/hooks and git config --global core.hooksPath. Refused when git already uses another core.hooksPath at any scope (system, global, included file, command line); it then offers the per-repo install' },
    { flags: '--force', description: 'With --global: replace a core.hooksPath set in your own global git config (~/.gitconfig) by another tool; it is saved and its hooks are chained after codewatch. Never replaces a system, included or command-line value' },
    { flags: '--repos <dir...>', description: 'Run the per-repo install (enable codewatch --yes) in each repo listed; skips opted-out repos and repos that already have the hooks' },
  ],
  async action(opts: { reviewer?: string; model?: string; yes?: boolean; uninstall?: boolean; global?: boolean; force?: boolean; repos?: string[] }) {
    const modelErr = opts.model !== undefined ? modelFlagError(opts.model) : null;
    if (modelErr) {
      console.error(`Error: ${modelErr}`);
      process.exit(1);
    }
    if (opts.repos) {
      if (opts.global || opts.uninstall) {
        console.error('Error: --repos takes no --global or --uninstall.');
        process.exit(1);
      }
      if (installInRepos(opts.repos).failed.length) process.exitCode = 1;
      return;
    }
    if (opts.global) return globalAction(opts);

    const top = run('git', ['rev-parse', '--show-toplevel']);
    if (!top.ok) {
      console.error('Error: not inside a git repository.');
      process.exit(1);
    }
    const gitRoot = top.stdout;
    // The repo's own hooks dir (shared by its worktrees), never a hooks dir another
    // tool or the global install set through core.hooksPath.
    const hooksDir = repoHooksDir(gitRoot);
    const effective = readHooksPaths({ repo: gitRoot }).effective;
    const coveredGlobally = !!effective?.ours;
    const managedBy = effective && !effective.ours && effective.dir && resolve(effective.dir) !== resolve(hooksDir) ? effective : null;

    if (opts.uninstall) {
      for (const c of uninstallHooks(hooksDir)) console.log(`✓ ${c.hook}: ${c.action}`);
      console.log(`  Kept ${RULES_PATH}, .prism/config.json and .prism/results/ (delete manually if unwanted).`);
      return;
    }

    const legacy = retireLegacyCommitMsgHook(hooksDir);
    if (legacy) console.log(`✓ ${legacy}`);

    const rules = ensureRulesFile(gitRoot, getAssetPath(import.meta.url, 'bootstrapper/eval-harness/steering/code-review.md'));
    console.log(`✓ Review rules: ${RULES_PATH} (${rules === 'kept' ? 'kept existing' : rules === 'from-steering' ? 'copied from .kiro/steering/code-review.md' : 'installed default'})`);

    if (installGitleaksConfig(gitRoot)) console.log('✓ Installed .gitleaks.toml (allowlist starter)');
    else console.log('✓ Using existing .gitleaks.toml');
    if (existsSync(resolve(gitRoot, GITLEAKS_BASELINE_PATH))) console.log(`✓ Using baseline ${GITLEAKS_BASELINE_PATH}`);

    const tty = !!process.stdin.isTTY && !opts.yes;
    let choice;
    try {
      choice = await chooseReviewer(opts.reviewer, readEvalConfig(gitRoot).reviewer, tty);
    } catch (e: any) {
      console.error(`Error: ${e.message}`);
      process.exit(1);
    }
    const before = readEvalConfig(gitRoot);
    if (choice.id) {
      writeEvalConfig(gitRoot, { reviewer: choice.id });
      console.log(`✓ Reviewer: ${choice.id} (${choice.how}) -> .prism/config.json eval.reviewer`);
      if (!findOnPath(ADAPTERS[choice.id].binary)) console.log(`  Note: ${ADAPTERS[choice.id].binary} is not on PATH here; pushes will use another installed reviewer or skip.`);
    } else {
      console.log(`! No reviewer configured (${choice.how}). Pre-push will report "no reviewer" until kiro-cli or claude is installed.`);
    }
    // eval.model belongs to eval.reviewer: a model chosen for the old tool must not carry over to the new one.
    const stale = choice.id && before.model && isReviewerId(before.reviewer) && before.reviewer !== choice.id ? before.model : undefined;

    let decision: ModelDecision;
    try {
      decision = await chooseModel(opts.model, choice.id, {
        tty, ask, print: (l) => console.log(l), existing: stale ? undefined : before.model,
        listKiroModels: () => listKiroModels(findOnPath('kiro-cli') || 'kiro-cli'),
      });
    } catch (e: any) {
      console.error(`Error: ${e.message}`);
      process.exit(1);
    }
    if (decision.write) writeEvalConfig(gitRoot, { model: decision.model ?? undefined });
    else if (stale) {
      writeEvalConfig(gitRoot, { model: undefined });
      console.log(`✓ Removed eval.model ${stale} (it was set for ${before.reviewer})`);
    }
    const cfg = readEvalConfig(gitRoot);
    const gitKey = choice.id ? reviewModelGitKey(choice.id) : null;
    const gitModel = gitKey ? run('git', ['config', '--get', gitKey]) : null;
    const eff = resolveReviewModel({ reviewer: choice.id, prismConfigValue: cfg.model, prismConfigReviewer: cfg.reviewer, gitConfigValue: gitModel?.ok ? gitModel.stdout : null });
    const from = { 'prism-config': '.prism/config.json eval.model', 'git-config': `git config ${gitKey}`, default: 'reviewer default' }[eff.source];
    console.log(`✓ Review model: ${modelLabel(choice.id, eff.model)} (${from}${decision.write ? `; ${decision.how}` : ''})`);
    if (eff.note) console.log(`  Note: ${eff.note}`);

    if (ensureResultsIgnored(gitRoot)) console.log('✓ Added .prism/results/ to .gitignore');

    for (const c of installHooks(hooksDir)) console.log(`✓ ${c.hook}: ${c.action}`);
    if (coveredGlobally) {
      console.log('\n  Note: the global codewatch hooks (~/.prism/hooks) already cover this repo. While the global');
      console.log('  core.hooksPath is set, git does not run these per-repo hooks, so nothing runs twice.');
    } else if (managedBy) {
      console.log(`\n! git hooks here are managed by ${describeHooksPath(managedBy)}.`);
      console.log(`  These hooks run only if the hooks there call the repo's own hooks ($(git rev-parse --git-common-dir)/hooks/<name>).`);
    }

    if (!findOnPath('gitleaks')) {
      console.log('\n! gitleaks is not on PATH, so the pre-commit scan cannot run yet (commits are allowed with a warning).');
      console.log(`  Install it: ${gitleaksInstallHint()}`);
    }
    if (!findOnPath('prism-cli')) {
      console.log('\n! prism-cli is not on PATH. The hooks call it to record results; install with: npm i -g @prism-d1/cli');
    }

    console.log('\n  pre-commit  gitleaks protect --staged. BLOCKS the commit on a finding.');
    console.log('  pre-push    reviews the branch diff against its upstream. Report only; never blocks.');
    console.log(`  Results     ~/.prism/results/repos/<repo-key>/*.json (legacy .prism/results/ is still read)`);
    console.log(`  Override    git config ${REVIEWER_GIT_CONFIG_KEY} <kiro|claude>   (this clone only)`);
    console.log('  Model       prism-cli enable codewatch --model <id|auto>   (eval.model; the CI gate reads it from the base branch)');
    console.log(`  Opt out     git config ${OPT_OUT_KEY} false   (this repo; add --global for every repo)`);
    console.log('  Remove      prism-cli enable codewatch --uninstall');
  },
};

/** The per-repo hooks are already in this repo's own hooks dir. */
export function hasRepoHooks(repo: string): boolean {
  const dir = repoHooksDir(repo);
  return MANAGED_HOOKS.every((h) => { try { return readFileSync(resolve(dir, h), 'utf8').includes(HOOK_MARKER); } catch { return false; } });
}

/** Repos the per-repo install would change: found under the home directory, not opted out, hooks not there yet. */
export function perRepoCandidates(cwd = process.cwd(), home = homedir()): string[] {
  return discoverRepos({ cwd, home }).repos.map((r) => r.path).filter((p) => !isOptedOut(p) && !hasRepoHooks(p));
}

/** Shown when the global install is refused: the per-repo commands, or (in a terminal) an offer to run them. */
const PER_REPO_LISTED = 20;
async function offerPerRepo(tty: boolean): Promise<boolean> {
  const repos = perRepoCandidates();
  if (!repos.length) {
    console.error('  Install codewatch per repo instead: cd <repo> && prism-cli enable codewatch');
    return false;
  }
  console.error(`\n  Install codewatch per repo instead (${repos.length} repo${repos.length === 1 ? '' : 's'} under ~ without it). It writes`);
  console.error("  each repo's own .git/hooks, keeps any hook already there (it runs first) and never sets core.hooksPath:");
  for (const p of repos.slice(0, PER_REPO_LISTED)) console.error(`    ${enableCodewatchFix(p)}`);
  if (repos.length > PER_REPO_LISTED) console.error(`    ... and ${repos.length - PER_REPO_LISTED} more (Settings › Repos › Install in all repos in prism-cli dashboard)`);
  if (!tty) return false;
  const a = (await ask(`Install codewatch into each of these ${repos.length} repos now? [y/N] `)).toLowerCase();
  if (a !== 'y' && a !== 'yes') return false;
  return installInRepos(repos).failed.length === 0;
}

/** Runs `enable codewatch --yes` in each repo (this same CLI), skipping opted-out repos and repos that already have the hooks. */
export function installInRepos(repos: string[]): { installed: string[]; skipped: string[]; failed: string[] } {
  const out = { installed: [] as string[], skipped: [] as string[], failed: [] as string[] };
  for (const p of repos) {
    const top = run('git', ['-C', p, 'rev-parse', '--show-toplevel']);
    if (!top.ok) { console.log(`! ${p}: not a git repository; skipped`); out.failed.push(p); continue; }
    if (isOptedOut(p)) { console.log(`- ${p}: opted out (git config ${OPT_OUT_KEY} false); skipped`); out.skipped.push(p); continue; }
    if (hasRepoHooks(p)) { console.log(`- ${p}: codewatch hooks already installed`); out.skipped.push(p); continue; }
    console.log(`\n== ${p}`);
    const r = spawnSync(process.execPath, [...process.execArgv, process.argv[1], 'enable', 'codewatch', '--yes'], { cwd: top.stdout, stdio: 'inherit' });
    (r.status === 0 ? out.installed : out.failed).push(p);
  }
  console.log(`\n✓ Installed in ${out.installed.length} repo${out.installed.length === 1 ? '' : 's'}; ${out.skipped.length} skipped; ${out.failed.length} failed.`);
  return out;
}

/** `enable codewatch --global [--force] [--uninstall]`: needs no repo. */
async function globalAction(opts: { reviewer?: string; model?: string; uninstall?: boolean; force?: boolean; yes?: boolean }) {
  if (opts.uninstall) {
    const r = uninstallGlobal();
    const cfg = {
      restored: `restored global core.hooksPath to ${r.restoredTo}`,
      unset: 'unset global core.hooksPath (none was set before)',
      'left-alone': `left global core.hooksPath alone: it now points to ${readGlobalHooksPath()}, not ~/.prism/hooks`,
      'not-set': 'global core.hooksPath was not set',
    }[r.config];
    console.log(`✓ ${cfg}`);
    console.log(r.removed.length ? `✓ Removed ${r.removed.join(', ')} from ${globalHooksDir()}` : '  No global codewatch hooks to remove.');
    console.log('  Repo-local hooks were not touched.');
    return;
  }
  if (opts.reviewer) {
    if (!isReviewerId(opts.reviewer)) {
      console.error(`Error: --reviewer must be one of: ${REVIEWER_IDS.join(', ')}`);
      process.exit(1);
    }
  }
  // A global model is stored per tool (prism.<tool>Model): --reviewer, else the
  // global prism.reviewer, else the only tool on PATH says which.
  let modelTool: ReviewerId | null = null;
  if (opts.model !== undefined) {
    const g = run('git', ['config', '--global', '--get', REVIEWER_GIT_CONFIG_KEY]);
    const found = detectReviewers();
    modelTool = isReviewerId(opts.reviewer) ? opts.reviewer : g.ok && isReviewerId(g.stdout) ? g.stdout : found.length === 1 ? found[0] : null;
    if (!modelTool) {
      console.error(`Error: --global --model needs --reviewer ${REVIEWER_IDS.join('|')}: the model is stored for one tool (git config --global prism.<tool>Model).`);
      process.exit(1);
    }
  }
  let r;
  try {
    r = installGlobal({ force: opts.force });
  } catch (e: any) {
    console.error(`Error: ${e.message}`);
    process.exit(1);
  }
  if (!r.ok) {
    console.error(`! ${r.refused}.`);
    if (r.forcible) {
      console.error('  It is in your own global git config. To replace it anyway, saving it and running its hooks after');
      console.error('  codewatch: prism-cli enable codewatch --global --force (--global --uninstall restores it).');
    } else if (opts.force) {
      console.error('  --force does not apply: it replaces only a value in your own global git config, never a system,');
      console.error('  included or command-line one.');
    }
    if (readHooksPaths().effective?.ours) {
      console.error('  The global codewatch hooks still override it; prism-cli enable codewatch --global --uninstall stops that.');
    }
    const installed = await offerPerRepo(!!process.stdin.isTTY && !opts.yes);
    if (!installed) process.exit(1);
    return;
  }
  console.log(`✓ Installed pre-commit and pre-push in ${r.dir}`);
  console.log(r.reinstalled ? '✓ Global core.hooksPath already points there (scripts refreshed)'
    : `✓ git config --global core.hooksPath ${r.dir}${r.previous ? `  (previous value saved: ${r.previous})` : ''}`);
  if (r.chained) console.log(`✓ Chaining the hooks in ${r.chained} after codewatch`);
  if (opts.reviewer) {
    run('git', ['config', '--global', REVIEWER_GIT_CONFIG_KEY, opts.reviewer]);
    console.log(`✓ Reviewer: git config --global ${REVIEWER_GIT_CONFIG_KEY} ${opts.reviewer}`);
  } else {
    const found = detectReviewers();
    console.log(found.length ? `✓ Reviewer: detected per push (${found.join(', ')} on PATH); a repo's .prism/config.json or git config ${REVIEWER_GIT_CONFIG_KEY} overrides`
      : '! No reviewer on PATH: pre-push will report "no reviewer" until kiro-cli or claude is installed.');
  }
  if (opts.model !== undefined) {
    const key = reviewModelGitKey(modelTool!);
    if (isDefaultModel(opts.model)) {
      // --unset also fails when the key was not set; only a key still present is a failure.
      if (!run('git', ['config', '--global', '--unset', key]).ok && run('git', ['config', '--global', '--get', key]).ok) {
        console.error(`Error: could not unset git config --global ${key}`);
        process.exit(1);
      }
      console.log(`✓ Review model: ${modelTool} default (unset git config --global ${key})`);
    } else {
      const w = run('git', ['config', '--global', key, opts.model.trim()]);
      if (!w.ok) {
        console.error(`Error: could not write git config --global ${key}: ${w.stderr.trim() || 'git failed'}`);
        process.exit(1);
      }
      console.log(`✓ Review model: git config --global ${key} ${opts.model.trim()} (used only when ${modelTool} reviews; a repo's eval.model for ${modelTool} overrides)`);
    }
  }
  if (!findOnPath('gitleaks')) console.log(`\n! gitleaks is not on PATH; commits are allowed but not scanned. Install it: ${gitleaksInstallHint()}`);
  if (!findOnPath('prism-cli')) console.log('\n! prism-cli is not on PATH. The hooks call it; install with: npm i -g @prism-d1/cli');
  console.log('\n  Every repo now runs codewatch, then its own .git/hooks (exit codes pass through).');
  console.log('  Results go to ~/.prism/results/repos/<repo-key>/ (legacy .prism/results/ is still read).');
  console.log(`  Opt a repo out:  git config ${OPT_OUT_KEY} false`);
  console.log('  Not covered:     repos that set their own core.hooksPath (husky and similar)');
  console.log('  Remove:          prism-cli enable codewatch --global --uninstall');
}
