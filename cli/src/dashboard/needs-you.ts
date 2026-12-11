/**
 * The one list of what needs the person: the Dashboard's Settings warnings
 * card (its count and first item), the Settings tab badge, each Settings
 * section's badge, the Overview's Needs you list, and `dashboard --json`
 * summary.warnings all read this list from the payload, so they can never
 * disagree. Each item names the Settings tab it belongs to and its fix
 * commands. 1.21.12: a pentest whose cleanup failed, or that was kept with
 * --keep after its job finished, is an item too (its environment costs
 * money): tab `security`, linked to its run page, also counted by the
 * Security Agent nav badge and not by the Settings badge.
 */
import type { AgentHookStatus } from '../commands/enable/harness-hooks.js';
import type { CheckItem } from './setup.js';
import type { SetupRow, Suggestion } from './payload.js';
import type { VersionInfo } from './update-check.js';
import type { SecurityRunRow } from './security-runs.js';

export type NeedsTab = 'machine' | 'repos' | 'agents' | 'sync' | 'aws' | 'updates' | 'security';

export interface NeedsItem {
  tab: NeedsTab;
  text: string;
  /** Commands (or instructions) that fix it; may be empty. */
  fixes: string[];
  /** Where the item opens when it is not a Settings tab (a pentest run's page). */
  href?: string;
  /** How many warnings it stands for: the repos a grouped repo item covers. Absent: 1. */
  count?: number;
}

/** The warning count every badge and the Settings warnings card show: one per item, a grouped repo item one per repo. */
export const needsCount = (items: Pick<NeedsItem, 'count'>[]): number => items.reduce((n, x) => n + (x.count ?? 1), 0);

/** The Claude Code plugin update, as the Agent hooks and Updates panes show it. */
export const PLUGIN_UPDATE = ['claude plugin marketplace update prism-d1-velocity', 'claude plugin update prism@prism-d1-velocity'];
/** The prism-cli update; the Update button runs it as a fixed action id, never as text from the page. */
export const UPDATE_CMD = 'npm i -g @prism-d1/cli@latest';

export interface NeedsInput {
  machine: CheckItem[];
  setup: (Pick<SetupRow, 'status' | 'label' | 'detail' | 'fix'> & Pick<Partial<SetupRow>, 'cause'>)[];
  suggestions: Suggestion[];
  agentHooks: AgentHookStatus;
  version: Pick<VersionInfo, 'installed' | 'latest' | 'update'>;
  /** The Repos section shows the machine hooks banner (another tool's hooks dir, or our global hooks reset): its warning is a Repos one. */
  hooksBanner?: boolean;
  /** The Security runs rows (security-runs.ts): pentests whose environment is still up count. */
  runs?: Pick<SecurityRunRow, 'type' | 'status' | 'repo' | 'repo_id' | 'run_id' | 'job_id'>[];
}

const needs = (s: CheckItem['status']) => s === 'missing' || s === 'warn';

export function needsYou(d: NeedsInput): NeedsItem[] {
  const out: NeedsItem[] = [];
  const add = (tab: NeedsTab, text: string, fixes: (string | null | undefined)[] = [], count = 1) =>
    out.push({ tab, text, fixes: fixes.filter((f): f is string => !!f), ...(count > 1 ? { count } : {}) });
  for (const i of d.machine) {
    if (!needs(i.status)) continue;
    const tab = i.id === 'codeburn-sync' ? 'sync' : i.id === 'aws-credentials' ? 'aws' : i.id === 'codewatch-global' && d.hooksBanner ? 'repos' : 'machine';
    add(tab, i.help && i.status === 'missing' ? i.help.text : `${i.label}: ${i.detail}`, [i.fix]);
  }
  // A hooks dir another tool manages (or our reset global hooks) turns every repo into a warning: one item per cause, not per repo.
  const grouped = { managed: "don't have codewatch running: git hooks are managed elsewhere; install codewatch per repo (Settings › Repos › Install in all repos).",
    inactive: "don't have codewatch running: the global codewatch hooks are no longer active; install codewatch per repo (Settings › Repos › Install in all repos)." } as const;
  for (const r of d.setup.filter((x) => x.status === 'warn' && !(x.cause && x.cause in grouped))) add('repos', `${r.label}: ${r.detail}`, [r.fix]);
  for (const [cause, text] of Object.entries(grouped)) {
    const rows = d.setup.filter((x) => x.status === 'warn' && x.cause === cause);
    if (rows.length === 1) add('repos', `${rows[0].label}: ${rows[0].detail}`, [rows[0].fix]);
    else if (rows.length) add('repos', `${rows.length} repos ${text}`, [], rows.length);
  }
  const missing = d.setup.filter((x) => x.status === 'missing').length;
  const sg = d.suggestions.find((x) => x.id === 'codewatch-global');
  if (missing) add('repos', `${missing} repo${missing === 1 ? " doesn't" : "s don't"} have codewatch yet.`, [sg ? sg.command : 'prism-cli enable codewatch'], missing);
  for (const r of d.agentHooks.rows.filter((x) => x.state === 'outdated' || x.state === 'unreadable')) {
    const cmd = `prism-cli enable agent-hooks --client ${r.client}${r.scope === 'global' ? ' --global' : ''}`;
    add('agents', `${r.client} agent hooks (${r.scope}) are ${r.state === 'outdated' ? 'outdated' : `unreadable: ${r.error ?? ''}`}`, r.state === 'outdated' ? [cmd] : []);
  }
  const p = d.agentHooks.plugin;
  if (p.outdated) add('agents', `Claude Code plugin ${p.version ?? ''} is installed; the harness hooks need 0.3.0 or newer.`, PLUGIN_UPDATE);
  const kc = d.machine.find((i) => i.id === 'kirocrew-app');
  if (kc && /^outdated/.test(kc.detail)) add('agents', `Kiro Crew app: ${kc.detail}`, [kc.fix]);
  const st = d.machine.find((i) => i.id === 'kirocrew-steering');
  const kiroRow = d.agentHooks.rows.find((r) => r.client === 'kiro' && (r.state === 'installed' || r.state === 'outdated'));
  if (st && /^(outdated|missing)/.test(st.detail)) add('agents', `Kiro Crew steering note ${st.detail}`, [st.fix]);
  // Kiro hooks installed without the Kiro Crew app: the same note, fixed by re-running the Kiro hooks install.
  else if (!st && kiroRow && (d.agentHooks.steering === 'outdated' || d.agentHooks.steering === 'missing')) {
    add('agents', `Kiro steering note ~/.kiro/steering/prism-codewatch.md is ${d.agentHooks.steering}`, [`prism-cli enable agent-hooks --client kiro${kiroRow.scope === 'global' ? ' --global' : ''}`]);
  }
  for (const r of d.runs || []) {
    if (r.type !== 'pentest' || (r.status !== 'cleanup_failed' && r.status !== 'kept')) continue;
    const text = r.status === 'cleanup_failed'
      ? `The cleanup of a pentest of ${r.repo} failed: its environment may still be up and cost money. Clean it up on the run's page.`
      : `A pentest of ${r.repo} has finished, and its environment is kept (--keep): it costs money until you clean it up on the run's page.`;
    out.push({ tab: 'security', text, fixes: [], href: `#security/run/${r.repo_id}/${encodeURIComponent(r.run_id)}` });
  }
  if (d.version.update) add('updates', `prism-cli ${d.version.latest ?? ''} is available (you have ${d.version.installed}).`, [UPDATE_CMD]);
  return out;
}
