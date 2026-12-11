/**
 * Dashboard 1.5: the summary object, truthful Security Agent status, the
 * skipped-run trend, repo ordering and collapsing, same-name labels, per-repo
 * spend, and the page script run against a payload in a tiny DOM stand-in.
 * Local files and fakes only: no codeburn, AWS or network calls.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { makeResult, writeResult, type PrismResult } from '../src/codewatch/results.js';
import { collectCodewatch } from '../src/dashboard/codewatch.js';
import { buildPayload, ROW_TREND_RUNS, rowTrend, type DashboardPayload } from '../src/dashboard/payload.js';
import { renderPage } from '../src/dashboard/page.js';
import { FakeElement, runPage, SETUP_STUB } from './page-dom.js';
import { repoLabels } from '../src/dashboard/repos.js';
import { machineChecks, securitySetup, type CheckItem, type CodewatchSetup } from '../src/dashboard/setup.js';
import { needsYou } from '../src/dashboard/needs-you.js';
import { LOCAL_MODE_HELP, PLATFORM_TEAM_HELP, SETUP_DOCS, TEAM_NO_URL_HELP } from '../src/utils/sync-mode.js';
import { buildSummary } from '../src/dashboard/summary.js';
import { emptyUsage, localDate, spendByRepo, type CodeburnExport, type UsagePanel } from '../src/dashboard/usage.js';

process.env.GIT_CONFIG_GLOBAL = join(mkdtempSync(join(tmpdir(), 'prism-sum-gcfg-')), 'gitconfig');
const tmp = (p: string) => realpathSync(mkdtempSync(join(tmpdir(), `prism-sum-${p}-`)));

function gitRepo(dir: string) {
  mkdirSync(dir, { recursive: true });
  const r = spawnSync('git', ['init', '-q', `--template=${tmp('tpl')}`], { cwd: dir, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr);
  return dir;
}

const review = (at: string, status: PrismResult['status'], extra: Partial<PrismResult> = {}) => makeResult({
  kind: 'review', hook: 'pre-push', status, tool: 'kiro', started_at: at, finished_at: at, branch: 'main', commit: 'a'.repeat(40), ...extra,
});

/** codeburn exports with one month project per given path. */
/** The month export; today comes from its per-day rows. */
function exporter(projects: Record<string, number>): CodeburnExport {
  return async () => ({
    schema: 'codeburn.export.v2', currency: { code: 'USD' }, summary: [{ 'Cost (USD)': 9, 'API Calls': 3, Sessions: 2 }],
    periods: [{ models: [], daily: [{ Date: localDate(new Date()), 'Cost (USD)': 1.5, 'API Calls': 2, Sessions: 1 }] }],
    projects: Object.entries(projects).map(([Project, cost]) => ({ Project, 'Cost (USD)': cost, Sessions: 1 })),
  });
}

/** A home whose codeburn sync endpoint is configured (codeburn's ~/.config/codeburn/sync.json). */
function syncedHome(p: string): string {
  const home = tmp(p);
  mkdirSync(join(home, '.config', 'codeburn'), { recursive: true });
  writeFileSync(join(home, '.config', 'codeburn', 'sync.json'), JSON.stringify({ baseUrl: 'https://otel.example.com' }));
  return home;
}

/** The Needs you list for these machine checks and setup rows, with no agent hooks, suggestion or update. */
const needsOf = (machine: CheckItem[], setup: { status: CodewatchSetup['status']; label: string; detail: string; fix: string }[] = []) =>
  needsYou({ machine, setup, suggestions: [], agentHooks: { rows: [], plugin: { active: false, version: null, outdated: false } }, version: { installed: '1.0.0', latest: null, update: false } });

const machineDeps = (home = syncedHome('mh')) => ({ home, env: {}, scheduleExists: () => false, schedulerName: () => 'crontab', systemdAvailable: () => false });

// ---------------------------------------------------------------- summary

test('summary: newest review across repos, spend, and setup warnings with the first one', () => {
  const scan = (id: string, at: string, status: string, high = 0) => ({ id, started_at: at, branch: 'main', tool: 'kiro', model: null, status: status as any, high, medium: 1, low: 2, reason: status === 'skipped' ? 'no changes against upstream' : null });
  const repos = [
    { path: '/r/a', label: 'a', codewatch: { scans: [scan('a1', '2026-11-01T00:00:00Z', 'findings', 3)] }, setup: { status: 'ok' as const, detail: '' } },
    { path: '/r/b', label: 'work/b', codewatch: { scans: [scan('b2', '2026-11-09T00:00:00Z', 'skipped'), scan('b1', '2026-10-01T00:00:00Z', 'ok')] }, setup: { status: 'warn' as const, detail: 'hooksPath bypasses the global hooks' } },
    { path: '/r/c', label: 'c', codewatch: { scans: [] }, setup: { status: 'missing' as const, detail: 'not installed' } },
  ];
  const usage: UsagePanel = { ...emptyUsage('ok', ''), message: null, today: { cost: 1.25, calls: 1, sessions: 1 }, month: { cost: 40, calls: 9, sessions: 3, from: '2026-11-01', to: '2026-11-10' } };
  const machine: CheckItem[] = [
    { id: 'codeburn', label: 'codeburn installed', status: 'ok', detail: '0.9.24', fix: '' },
    { id: 'codeburn-sync', label: 'Scheduled codeburn sync push', status: 'warn', detail: 'cannot read your crontab', fix: 'x' },
    { id: 'codewatch-global', label: 'Codewatch global hooks', status: 'missing', detail: 'optional', fix: 'y' },
  ];
  const s = buildSummary(repos, usage, needsOf(machine, repos.map((r) => ({ status: r.setup.status, label: r.label, detail: r.setup.detail, fix: '' }))));
  assert.deepEqual(s.review, { repo: 'work/b', path: '/r/b', at: '2026-11-09T00:00:00Z', status: 'skipped', reason: 'no changes against upstream', high: 0, medium: 1, low: 2, reviewer: 'kiro', id: 'b2' });
  assert.deepEqual(s.spend, { status: 'ok', currency: 'USD', today: 1.25, month: 40, message: null, updatedAt: null });
  assert.deepEqual(s.warnings, { count: 4, first: 'Scheduled codeburn sync push: cannot read your crontab' }, 'warn, missing, the repo warn and the repo without codewatch');

  const none = buildSummary([], emptyUsage('not-installed', 'codeburn is not installed.'), []);
  assert.equal(none.review, null);
  assert.deepEqual(none.spend, { status: 'not-installed', currency: 'USD', today: null, month: null, message: 'codeburn is not installed.', updatedAt: null });
  assert.deepEqual(none.warnings, { count: 0, first: null });
});

// ---------------------------------------------------------------- security status

test('security status: saved results without a marker are "in use", neither is "not set up"', () => {
  const repo = gitRepo(join(tmp('sec'), 'r'));
  assert.equal(securitySetup(repo).status, 'missing');
  assert.equal(securitySetup(repo, []).detail, 'not set up on this machine');
  const tm = makeResult({ kind: 'security-threat-model', hook: 'manual', status: 'findings', tool: 'security-agent', started_at: '2026-11-09T00:00:00Z', finished_at: '2026-11-09T01:00:00Z' });
  const pt = makeResult({ kind: 'security-pentest', hook: 'manual', status: 'ok', tool: 'security-agent', started_at: '2026-11-09T00:00:00Z', finished_at: '2026-11-09T01:00:00Z' });
  const s = securitySetup(repo, [tm, pt, review('2026-11-09T00:00:00Z', 'ok')]);
  assert.deepEqual(s, { status: 'in-use', source: null, detail: 'in use (threat model, pentest results found; not set up on this machine)', fix: 'prism-cli enable security' });
  assert.equal(securitySetup(repo, [review('2026-11-09T00:00:00Z', 'ok')]).status, 'missing', 'codewatch results are not Security Agent evidence');
});

// ---------------------------------------------------------------- trend

test('trend: the codewatch row charts the last 12 pre-push reviews, skipped ones included as their own tick', () => {
  const repo = gitRepo(join(tmp('tr'), 'r'));
  for (const [i, at] of ['2026-11-07T22:28:33Z', '2026-11-09T03:05:39Z', '2026-11-09T15:01:41Z'].entries()) {
    writeResult(repo, review(at, 'skipped', { reason: 'no changes against upstream', branch: `refs/tags/v1.${i}` }));
  }
  const cw = collectCodewatch(repo);
  assert.equal(cw.totalRuns, 3);
  assert.deepEqual(cw.trend, [], 'the older trend field still leaves skipped runs out');
  assert.equal(cw.skippedRuns, 3);
  writeResult(repo, review('2026-11-10T00:00:00Z', 'findings', { findings: [{ severity: 'high', category: 'security', file: 'a.ts', line: 1, rule: 'r', message: 'm' }] }));
  const t = rowTrend(collectCodewatch(repo).scans);
  assert.deepEqual(t.map((x) => [x.status, x.high]), [['skipped', 0], ['skipped', 0], ['skipped', 0], ['findings', 1]], 'oldest first');
  for (let d = 11; d < 25; d++) writeResult(repo, review(`2026-11-${d}T00:00:00Z`, 'ok'));
  const last = rowTrend(collectCodewatch(repo).scans);
  assert.equal(last.length, ROW_TREND_RUNS);
  assert.equal(last[last.length - 1].started_at, '2026-11-24T00:00:00Z');
  const html = renderPage('N');
  assert.match(html, /svg\.bars rect\.skip \{ fill:var\(--muted\)/, 'skipped: a muted tick');
  assert.match(html, /svg\.bars rect\.clean \{ fill:var\(--ok\)/, 'clean: an ok tick');
  assert.match(html, /svg\.bars rect\.high \{ fill:var\(--high\); \}/, 'fills are CSS variables');
});

// ---------------------------------------------------------------- labels

test('labels: same-named repos get the shortest parent path that tells them apart', () => {
  const l = repoLabels(['/h/workplace/prism-d1-velocity', '/h/workplace/old/prism-d1-velocity', '/h/x/app', '/h/y/x/app', '/h/z/x/app', '/h/solo']);
  assert.equal(l.get('/h/workplace/prism-d1-velocity'), 'workplace/prism-d1-velocity');
  assert.equal(l.get('/h/workplace/old/prism-d1-velocity'), 'old/prism-d1-velocity');
  assert.equal(l.get('/h/x/app'), 'h/x/app');
  assert.equal(l.get('/h/y/x/app'), 'y/x/app');
  assert.equal(l.get('/h/z/x/app'), 'z/x/app');
  assert.equal(l.get('/h/solo'), 'solo');
});

// ---------------------------------------------------------------- spend

test('spend: each codeburn project counts once, for the deepest repo containing it', () => {
  const m = spendByRepo([
    { path: '/h/ws/A', cost: 5, sessions: 1 },
    { path: '/h/ws/A/src/B', cost: 18, sessions: 2 },
    { path: '/h/ws/A/src/B/lib', cost: 1, sessions: 1 },
    { path: '/h/ws/A-other', cost: 7, sessions: 1 },
    { path: '/h/elsewhere', cost: 3, sessions: 1 },
  ], ['/h/ws/A', '/h/ws/A/src/B']);
  assert.deepEqual(m.get('/h/ws/A'), { cost: 5, sessions: 1 }, 'A-other is a sibling, not inside A');
  assert.deepEqual(m.get('/h/ws/A/src/B'), { cost: 19, sessions: 3 });
  assert.equal(m.size, 2);
});

// ---------------------------------------------------------------- payload ordering and collapsing

async function payloadFixture(deps = machineDeps()): Promise<{ home: string; p: DashboardPayload }> {
  const home = tmp('home');
  const names = ['quiet1', 'quiet2', 'quiet3', 'spender', 'sec', 'cw', 'workplace/dup', 'old/dup'];
  for (const n of names) gitRepo(join(home, n));
  writeResult(join(home, 'cw'), review('2026-11-09T00:00:00Z', 'skipped', { reason: 'no changes against upstream' }));
  writeResult(join(home, 'sec'), makeResult({ kind: 'security-threat-model', hook: 'manual', status: 'findings', tool: 'security-agent', started_at: '2026-11-09T00:00:00Z', finished_at: '2026-11-09T01:00:00Z' }));
  const p = await buildPayload({ cwd: tmp('nowhere'), home, exporter: exporter({ [join(home, 'spender')]: 12.5, [join(home, 'cw', 'pkg')]: 2 }), pathEnv: tmp('path'), machineDeps: deps });
  return { home, p };
}

test('payload: active repos first, the rest collapse; labels, spend and the summary are in --json', async () => {
  const { home, p } = await payloadFixture();
  assert.equal(p.repos.length, 8, 'every repo is still scanned and listed in --json');
  const setup = p.overview.setup.map((r) => [r.label, r.active, r.collapsed]);
  assert.deepEqual(setup.slice(0, 3).map((r) => r[0]).sort(), ['cw', 'sec', 'spender'], 'repos with activity first');
  assert.ok(setup.slice(0, 3).every((r) => r[1] === true && r[2] === false));
  assert.deepEqual(setup.slice(3).map((r) => r[2]), [true, true, true, true, true], 'the rest collapse into one line');
  const byLabel = Object.fromEntries(p.repos.map((r) => [r.label, r]));
  assert.ok(byLabel['workplace/dup'] && byLabel['old/dup'], 'same-named repos are told apart');
  assert.deepEqual(byLabel.spender.spend, { cost: 12.5, sessions: 1 });
  assert.equal(byLabel.cw.spend?.cost, 2, 'a project under the repo counts for it');
  assert.equal(byLabel.sec.security.status, 'in-use');
  assert.deepEqual(p.overview.codewatch.map((r) => [r.label, r.spendMonth]), [['cw', 2]]);
  assert.equal(p.summary.review?.repo, 'cw');
  assert.equal(p.summary.review?.status, 'skipped');
  assert.equal(p.summary.spend.month, 9);
  assert.ok(!JSON.stringify(p.summary).includes(home + '/quiet'), 'summary carries only the reviewed repo');
});

// ---------------------------------------------------------------- page script in a tiny DOM (test/page-dom.ts)

test('page: four cards on top, codewatch rows open their repo view, empty sections in the Get more strip', async () => {
  const { p } = await payloadFixture();
  const page = await runPage([p]);
  const t = page.text();
  assert.ok(t.startsWith('Latest codewatch review'), t.slice(0, 80));
  assert.match(t, /Latest codewatch reviewskippedcw · .* · kiro · no changes against upstream/);
  assert.match(t, /Spend today\$1\.50codeburn, all projects/);
  assert.match(t, /Spend this month\$9\.00codeburn, this calendar month/);
  // 4 machine items + one warning per repo without codewatch (8 repos, one Needs you item).
  assert.match(t, /Settings warnings12codeburn installed: not on PATH.*Open Settings →/, 'every missing or warn machine item and each repo without codewatch; the optional global hooks (info) do not');
  assert.deepEqual([p.needsYou.length, p.summary.warnings.count, p.summary.warnings.first], [5, 12, p.needsYou[0].text], '--json summary.warnings counts the same list');
  const link = page.dom.byId.main.byClass('scard')[3].querySelectorAll('a')[0];
  assert.equal(link.getAttribute('href'), '#settings/machine', "the first item's section");
  assert.doesNotMatch(t, /other repos: not set up|Setup checklist/, 'the checklist moved to the Settings view');
  assert.match(t, /Codewatch1 repo with codewatch results or hooks · 0 with hooks installed · click a repo for its own page/);
  const cw = p.repos.find((r) => r.label === 'cw')!;
  assert.ok(page.dom.byId.main.querySelectorAll('a').some((a) => a.getAttribute('href') === '#repo/' + cw.id), 'the repo name links to #repo/<id>');
  assert.match(t, /Get more from PRISMSecurity Agent: prism-cli enable security, then prism-cli security code-reviewAWS account checks: prism-cli aws check \(read-only\)/);
  assert.doesNotMatch(t, /AWS account latest aws check/, 'no empty AWS panel');
  assert.match(t, /\$2\.00/, 'per-repo spend in the codewatch row');
});

test('page: before /api/usage answers, spend cards and the Spend section say loading, not 0', async () => {
  const { p } = await payloadFixture();
  const loading = JSON.parse(JSON.stringify(p)) as DashboardPayload;
  loading.usage = emptyUsage('loading', 'Loading usage from codeburn...');
  loading.summary.spend = { status: 'loading', currency: 'USD', today: null, month: null, message: 'Loading usage from codeburn...', updatedAt: null };
  const t = (await runPage([loading])).text();
  assert.match(t, /Spend todayloadingLoading usage from codeburn/);
  assert.match(t, /Spend this monthloading/);
  assert.match(t, /SpendcodeburnLoading usage from codeburn\.\.\./);
  assert.doesNotMatch(t, /Spend today\$0\.00/);
});

test('page: a refresh outlines values that changed since the previous load', async () => {
  const { p } = await payloadFixture();
  const next = JSON.parse(JSON.stringify(p)) as DashboardPayload;
  next.summary.spend.today = 99;
  const page = await runPage([p, next]);
  await page.reload();
  const changed = page.dom.byId.main.byClass('changed');
  assert.deepEqual(changed.map((e) => e.getAttribute('data-track')), ['sum:today']);
  assert.match(changed[0].getAttribute('title') || '', /was 1\.5/);
  assert.match(page.meta(), /1 value changed \(outlined\)/);
  const html = renderPage('N');
  assert.match(html, /document\.visibilityState === 'visible'/, 'auto-refresh pauses while hidden');
  assert.match(html, /AUTO_REFRESH_MS = 60000/);
  assert.match(html, /@media \(prefers-reduced-motion: no-preference\) \{ \.changed \{ animation/, 'motion only when not reduced');
  assert.match(html, /const openState = new Map\(\[\.\.\.document\.querySelectorAll\('details\[data-key\]'\)\]/, 'open sections stay open across a redraw');
});

test('page: four summary cards, two per row below 860px and one below 520px; long details are clamped with a title', async () => {
  const html = renderPage('N');
  assert.match(html, /\.cards \{ display:grid; grid-template-columns:repeat\(4, minmax\(0,1fr\)\);/);
  assert.match(html, /@media \(max-width: 860px\) \{ \.cards \{ grid-template-columns:repeat\(2, minmax\(0,1fr\)\); \}/);
  assert.match(html, /@media \(max-width: 520px\) \{ \.cards \{ grid-template-columns:1fr; \} \}/);
  assert.match(html, /body \{[^}]*font-variant-numeric:tabular-nums/, 'tabular numbers everywhere');
  assert.match(html, /\.scard \.d \{[^}]*overflow-wrap:anywhere[^}]*-webkit-line-clamp:3/);

  const { p } = await payloadFixture();
  const long = 'Scheduled codeburn sync push: ' + 'cannot read your crontab '.repeat(10);
  p.needsYou = [{ tab: 'sync', text: long, fixes: [] }, { tab: 'machine', text: 'codeburn installed: not on PATH', fixes: [] }];
  p.summary.review = { ...p.summary.review!, status: 'findings', reason: null, high: 3, medium: 1, low: 0 };
  const page = await runPage([p]);
  const cards = page.dom.byId.main.byClass('scard');
  assert.deepEqual(cards.map((c) => c.childNodes[0].textContent), ['Latest codewatch review', 'Spend today', 'Spend this month', 'Settings warnings']);
  for (const c of cards) assert.equal(c.childNodes.length, 3, 'label, value, one detail line');
  assert.equal(cards[0].childNodes[1].textContent, '3 high1 medium', 'pills for the counts that are not zero');
  const warnDetail = cards[3].childNodes[2] as FakeElement;
  assert.equal(warnDetail.getAttribute('class'), 'd');
  assert.ok((warnDetail.getAttribute('title') || '').startsWith(long), 'full text in the title');
  assert.equal(cards[3].childNodes[1].textContent, '2');
  assert.equal((cards[1].childNodes[2] as FakeElement).getAttribute('title'), null, 'short details get no title');
  assert.match(page.dom.byId['settings-badge'].textContent, /^[1-9][0-9]*$/, 'the Settings tab shows its Needs you count');
  assert.equal(page.dom.byId['settings-badge'].hidden, false);
});

test('page: low differs from muted in both themes; dark cards are raised; medium is yellow, the accent is the logo orange', () => {
  const html = renderPage('N');
  const dark = /:root \{ color-scheme: dark;[^}]*\}/.exec(html)![0];
  const light = /:root\[data-theme="light"\] \{[^}]*\}/.exec(html)![0];
  const system = /:root\[data-theme="system"\] \{[^}]*\}/.exec(html)![0];
  assert.equal(system.replace(/^[^{]*/, ''), light.replace(/^[^{]*/, ''), 'System on a light OS uses the light set');
  const v = (block: string, name: string) => new RegExp(`--${name}:([^;]+);`).exec(block)![1];
  for (const b of [light, dark]) assert.notEqual(v(b, 'low'), v(b, 'muted'), 'low differs from muted');
  assert.notEqual(v(dark, 'raised'), v(dark, 'card'));
  assert.deepEqual([v(dark, 'medium'), v(light, 'medium')], ['#e3c341', '#7d6600']);
  assert.deepEqual([v(dark, 'accent'), v(light, 'accent')], ['#f59a2a', '#a35200']);
  for (const b of [light, dark]) for (const k of ['accent-soft', 'heat0', 'heat1', 'heat2', 'heat3', 'heat4']) assert.ok(v(b, k));
});

// ---------------------------------------------------------------- codeburn sync rows by mode

/** A home with an optional saved sync mode and an optional configured sync endpoint. */
function modeHome(p: string, o: { mode?: string; url?: boolean } = {}): string {
  const home = o.url ? syncedHome(p) : tmp(p);
  if (o.mode) { mkdirSync(join(home, '.prism'), { recursive: true }); writeFileSync(join(home, '.prism', 'codeburn.json'), JSON.stringify({ mode: o.mode })); }
  return home;
}
const syncRow = (home: string, scheduleExists: () => boolean = () => false) =>
  machineChecks({ pathEnv: tmp('none'), home, env: {}, scheduleExists, schedulerName: () => 'crontab', systemdAvailable: () => false, global: { state: 'not-installed', hooksPath: null, dir: '' } })
    .find((i) => i.id === 'codeburn-sync')!;
/** The sync row's help links, in the Setup view. */
const pageLinks = (page: Awaited<ReturnType<typeof runPage>>) => page.dom.byId.settings.querySelectorAll('a')
  .filter((a) => (a.getAttribute('href') || '').startsWith('https://github.com/aws-samples/'))
  .map((a) => [a.textContent, a.getAttribute('href'), a.getAttribute('target'), a.getAttribute('rel')]);

test('sync mode local (no mode, no endpoint): info row, one setup link, not a warning; mode and help in --json', async () => {
  const row = syncRow(modeHome('loc'));
  assert.equal(row.status, 'info');
  assert.equal(row.fix, '');
  assert.match(row.detail, /^local only: codeburn usage stays on this machine$/);
  assert.deepEqual(row.help, LOCAL_MODE_HELP);
  assert.match(row.help!.text, /^If your team uses PRISM, ask your platform team for the collector URL and a telemetry account, then run prism-cli enable codeburn --url <collector URL>\.$/);
  assert.deepEqual(buildSummary([], emptyUsage('ok', ''), needsOf([row])).warnings, { count: 0, first: null });

  const { p } = await payloadFixture(machineDeps(modeHome('loc2')));
  const json = JSON.parse(JSON.stringify(p));
  assert.deepEqual(json.machine.codeburnSync, { mode: 'local', source: 'default', help: LOCAL_MODE_HELP });
  assert.ok(!json.summary.warnings.first?.includes('collector URL'), 'local is not a warning');
  const page = await runPage([p], '#setup', SETUP_STUB);
  assert.match(page.settingsText(), /Scheduled codeburn sync pushlocal only: codeburn usage stays on this machineIf your team uses PRISM/);
  assert.deepEqual(pageLinks(page), [['Setup instructions', SETUP_DOCS.telemetryAccount, '_blank', 'noopener noreferrer']]);
});

test('sync mode local with a schedule left in place says it still pushes', () => {
  const row = syncRow(modeHome('locs', { mode: 'local', url: true }), () => true);
  assert.equal(row.status, 'info');
  assert.match(row.detail, /crontab sync schedule is still installed and still pushes usage \(remove it: prism-cli enable codeburn --local --remove\)/);
});

test('sync mode team without a URL: the platform-team hint with both links, counted as the first warning', async () => {
  const row = syncRow(modeHome('tnu', { mode: 'team' }), () => true);
  assert.equal(row.status, 'missing');
  assert.deepEqual(row.help, TEAM_NO_URL_HELP);
  assert.match(row.help!.text, /^codeburn sync is not set up on this machine\. Ask your platform team for the collector URL and a telemetry account for your email, then run prism-cli enable codeburn --url <collector URL>\.$/);
  assert.doesNotMatch([row.detail, row.help!.text, ...row.help!.links.map((l) => l.label)].join(' '), /administrator/i, 'platform team, not administrator (the URL anchor keeps its heading slug)');
  assert.deepEqual(row.help!.links.map((l) => [l.label, l.url]), [
    ['Setup instructions', 'https://github.com/aws-samples/sample-prism-d1-velocity/blob/main/README.md#2-give-each-developer-a-telemetry-account'],
    ['Platform team guide', 'https://github.com/aws-samples/sample-prism-d1-velocity/blob/main/USER_GUIDE.md#administrator-setup'],
  ]);
  const { p } = await payloadFixture(machineDeps(modeHome('tnu2', { mode: 'team' })));
  assert.equal(p.summary.warnings.first, 'codeburn installed: not on PATH', 'codeburn missing is listed first');
  const sum = buildSummary([], emptyUsage('ok', ''), needsOf([row]));
  assert.deepEqual(sum.warnings, { count: 1, first: TEAM_NO_URL_HELP.text }, 'the hint is the first warning when it is the first one');
  assert.deepEqual(JSON.parse(JSON.stringify(p)).machine.codeburnSync, { mode: 'team', source: 'saved', help: TEAM_NO_URL_HELP });
  const page = await runPage([p], '#setup', SETUP_STUB);
  assert.deepEqual(pageLinks(page), [
    ['Setup instructions', SETUP_DOCS.telemetryAccount, '_blank', 'noopener noreferrer'],
    ['Platform team guide', SETUP_DOCS.platformTeamGuide, '_blank', 'noopener noreferrer'],
  ]);
});

test('sync mode team with a URL keeps the existing states: schedule ok, no schedule self-fix; no hint', () => {
  const ok = syncRow(modeHome('tu', { mode: 'team', url: true }), () => true);
  assert.equal(ok.help, undefined);
  assert.match(ok.detail, /^crontab entry installed/);
  const none = syncRow(modeHome('tu2', { mode: 'team', url: true }), () => false);
  assert.equal(none.status, 'missing');
  assert.equal(none.fix, 'prism-cli enable codeburn');
  assert.equal(none.help, undefined);
  const unreadable = syncRow(modeHome('tu3', { mode: 'team', url: true }), () => { throw new Error('cannot read your crontab'); });
  assert.equal(unreadable.status, 'warn');
  assert.equal(unreadable.help, undefined);
});

test('migration: no mode saved but a sync endpoint configured is team, not local only', () => {
  const home = modeHome('mig', { url: true });
  const row = syncRow(home, () => true);
  assert.notEqual(row.status, 'info');
  assert.doesNotMatch(row.detail, /local only/);
  assert.match(row.detail, /^crontab entry installed/);
});

test('sync mode admin: info row with the platform-team steps, the team commands and the guide link', async () => {
  const row = syncRow(modeHome('adm', { mode: 'admin' }));
  assert.equal(row.status, 'info');
  assert.deepEqual(row.help, PLATFORM_TEAM_HELP);
  assert.equal(row.help!.steps!.length, 4);
  assert.match(row.help!.steps!.join(' '), /Deploy the PRISM stack.*OtelCollectorUrl and OtelUserPoolId.*Add each developer.*Share the collector URL/);
  assert.deepEqual(row.help!.commands, ['prism-cli team info', 'prism-cli team add-developer <email>']);
  const { p } = await payloadFixture(machineDeps(modeHome('adm2', { mode: 'admin' })));
  const page = await runPage([p], '#setup', SETUP_STUB);
  assert.match(page.settingsText(), /platform team: set up PRISM for your developersYou are the platform team: set up PRISM so developers can sync\.Deploy the PRISM stack/);
  assert.match(page.settingsText(), /Commands: prism-cli team info, prism-cli team add-developer <email>/);
  assert.deepEqual(pageLinks(page), [['Platform team guide', SETUP_DOCS.platformTeamGuide, '_blank', 'noopener noreferrer']]);
});

test('setup warnings count every missing or warn item in the checklist, never ok or info', () => {
  const it = (id: string, status: CheckItem['status']): CheckItem => ({ id, label: id, status, detail: 'd', fix: status === 'ok' || status === 'info' ? '' : 'f' });
  const machine = [it('a', 'missing'), it('b', 'info'), it('c', 'warn'), it('d', 'missing'), it('e', 'missing'), it('f', 'ok'), it('g', 'missing')];
  assert.deepEqual(buildSummary([], emptyUsage('ok', ''), needsOf(machine)).warnings, { count: 5, first: 'a: d' });
});

test('page: light theme text colours keep 4.5:1 on every light surface (WCAG AA)', () => {
  const html = renderPage('N');
  const light = /:root\[data-theme="light"\] \{[^}]*\}/.exec(html)![0];
  const v = (name: string) => new RegExp(`--${name}:(#[0-9a-f]{3,6});`).exec(light)![1];
  const lum = (hex: string) => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const ratio = (a: string, b: string) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
  const card = v('card') === '#fff' ? '#ffffff' : v('card');
  for (const fg of ['text', 'muted', 'accent', 'warn', 'medium', 'high', 'ok', 'bad']) {
    for (const bg of [card, v('bg'), v('raised')]) assert.ok(ratio(v(fg), bg) >= 4.5, `--${fg} on ${bg}: ${ratio(v(fg), bg).toFixed(2)}`);
  }
  // The active nav tab and the update pill draw the accent on --accent-soft.
  assert.ok(ratio(v('accent'), v('accent-soft')) >= 4.5, `accent on accent-soft: ${ratio(v('accent'), v('accent-soft')).toFixed(2)}`);
});
