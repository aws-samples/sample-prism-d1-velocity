/**
 * The dashboard Setup page: the action endpoint's gates, the fixed argv per
 * action, the AWS identity section and Check now, and the theme toggle.
 * Fakes only: spawn is faked (nothing is installed or run), AWS calls are a
 * stub function, and HOME is a temp dir.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { startServer, cookieName, BIND_HOST } from '../src/dashboard/server.js';
import { ActionRunner, ACTIONS, actionLogPath, collectorUrlError, loopbackGet, redact, repoId, signInLink, signInReturnMessage, signInReturnTarget, type ActionId, type LoopbackGet, type SpawnFn } from '../src/dashboard/actions.js';
import { setupApi } from '../src/dashboard/setup-api.js';
import { classifyProfile, iniKeys, resolveAwsIdentity, STATIC_DEFAULT_WARNING, NO_CREDENTIALS_WARNING } from '../src/dashboard/aws-identity.js';
import { readConnectionFile, writeConnectionFile, loadConnection } from '../src/aws/connection.js';
import { renderPage } from '../src/dashboard/page.js';
import { THEME_BOOT, THEME_SCRIPT } from '../src/dashboard/setup-page.js';
import type { AwsResult } from '../src/utils/aws.js';

const tmp = (p: string) => mkdtempSync(join(tmpdir(), `prism-setup-${p}-`));

// ---------------------------------------------------------------- fakes

interface Spawned { file: string; args: string[]; opts: any; child: FakeChild }
class FakeChild extends EventEmitter {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  killed: string[] = [];
  kill(sig: string) { this.killed.push(sig); if (sig === 'SIGTERM') setImmediate(() => this.emit('close', null)); return true; }
  unref() {}
}
function fakeSpawn(calls: Spawned[], auto = true): SpawnFn {
  return ((file: string, args: string[], opts: any) => {
    const child = new FakeChild();
    calls.push({ file, args, opts, child });
    if (auto) setImmediate(() => { child.stdout.emit('data', Buffer.from('done AKIAABCDEFGHIJKLMNOP\n')); child.emit('close', 0); });
    return child as any;
  }) as SpawnFn;
}

const REPO_A = '/work/repo-a';
const REPOS = [{ id: repoId(REPO_A), name: 'repo-a', path: REPO_A }];

function runner(calls: Spawned[], over: Partial<ConstructorParameters<typeof ActionRunner>[0]> = {}) {
  return new ActionRunner({
    execPath: '/usr/bin/node', entry: '/opt/prism/dist/bin/prism-cli.js', cwd: '/work', home: tmp('home'),
    repos: async () => REPOS, systemdAvailable: () => true, updateNpm: () => ({ npm: '/usr/bin/npm', prefix: '/usr' }), platform: 'linux', spawn: fakeSpawn(calls), ...over,
  });
}

const until = async (f: () => boolean) => { for (let i = 0; i < 200 && !f(); i++) await new Promise((r) => setTimeout(r, 5)); };

// ---------------------------------------------------------------- server gates

interface Resp { status: number; body: string; headers: Record<string, any> }
function call(port: number, method: string, path: string, headers: Record<string, string>, body?: string): Promise<Resp> {
  return new Promise((resolve, reject) => {
    const req = request({ host: BIND_HOST, port, path, method, headers: { Host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      let b = '';
      res.on('data', (c) => (b += c));
      res.on('end', () => resolve({ status: res.statusCode || 0, body: b, headers: res.headers }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

async function withSetupServer(fn: (h: {
  port: number; post: (body: unknown, extra?: Record<string, string | null>) => Promise<Resp>; calls: Spawned[]; cookie: string; csrf: string;
}) => Promise<void>, auto = true) {
  const calls: Spawned[] = [];
  const r = runner(calls, { spawn: fakeSpawn(calls, auto) });
  const home = tmp('srvhome');
  const api = setupApi({
    runner: r, cwd: '/work', repoPaths: async () => [REPO_A], refresh: async () => ({}),
    identity: { env: {}, home, repoRoot: null, readText: () => null },
  });
  const srv = await startServer({ getPayload: async () => ({}), ...api });
  const cookie = `${cookieName(srv.port)}=${srv.token}`;
  const post = (body: unknown, extra: Record<string, string | null> = {}) => {
    const h: Record<string, string> = { Cookie: cookie, Origin: `http://127.0.0.1:${srv.port}`, 'X-Prism-CSRF': srv.csrf, 'Content-Type': 'application/json' };
    for (const [k, v] of Object.entries(extra)) { if (v === null) delete h[k]; else h[k] = v; }
    return call(srv.port, 'POST', '/api/action', h, typeof body === 'string' ? body : JSON.stringify(body));
  };
  try { await fn({ port: srv.port, post, calls, cookie, csrf: srv.csrf }); } finally { await srv.close(); }
}

test('action endpoint: rejects no cookie, no or wrong CSRF, foreign or missing Origin, GET and non-JSON', async () => {
  await withSetupServer(async ({ port, post, calls, cookie }) => {
    const ok = { action: 'codeburn-status' };
    assert.equal((await post(ok, { Cookie: null })).status, 401, 'no cookie');
    assert.equal((await post(ok, { Cookie: `${cookieName(port)}=nope` })).status, 401, 'wrong cookie');
    assert.equal((await post(ok, { 'X-Prism-CSRF': null })).status, 403, 'no CSRF header');
    assert.equal((await post(ok, { 'X-Prism-CSRF': 'x'.repeat(43) })).status, 403, 'wrong CSRF');
    assert.equal((await post(ok, { Origin: 'http://evil.example.com' })).status, 403, 'foreign Origin');
    assert.equal((await post(ok, { Origin: 'null' })).status, 403, 'opaque Origin');
    assert.equal((await post(ok, { Origin: `http://127.0.0.1:${port + 1}` })).status, 403, 'other port');
    assert.equal((await post(ok, { Origin: null })).status, 403, 'no Origin and no Referer');
    assert.equal((await post(ok, { Origin: null, Referer: 'http://evil.example.com/' })).status, 403, 'foreign Referer');
    assert.equal((await post(ok, { 'Content-Type': 'text/plain' })).status, 415, 'text/plain');
    assert.equal((await post(ok, { 'Content-Type': 'application/x-www-form-urlencoded' })).status, 415, 'form');
    assert.equal((await post('{nope', {})).status, 400, 'bad JSON');
    assert.equal((await post('x'.repeat(20_000), {})).status, 413, 'body too large');
    const get = await call(port, 'GET', '/api/action', { Cookie: cookie });
    assert.equal(get.status, 405);
    assert.equal(get.headers.allow, 'POST');
    assert.equal(calls.length, 0, 'nothing ran');
    // A same-origin Referer stands in for a missing Origin.
    assert.equal((await post(ok, { Origin: null, Referer: `http://localhost:${port}/` })).status, 202);
    await until(() => calls.length === 1);
    assert.equal(calls.length, 1);
  });
});

test('action endpoint: rejects unknown actions, extra fields, repos outside the scan list and bad URLs', async () => {
  await withSetupServer(async ({ post, calls }) => {
    const bad = async (body: unknown, re: RegExp) => {
      const r = await post(body);
      assert.equal(r.status, 400, JSON.stringify(body));
      assert.match(JSON.parse(r.body).error, re);
    };
    await bad({ action: 'rm-rf' }, /unknown action/);
    await bad({ action: '__proto__' }, /unknown action/);
    await bad({ action: 'constructor' }, /unknown action/);
    await bad([], /JSON object/);
    await bad({ action: 'codeburn-status', args: ['--yes'] }, /unexpected field args/);
    await bad({ action: 'codewatch-repo' }, /repo must be an id/);
    await bad({ action: 'codewatch-repo', repo: REPO_A }, /repo must be an id/);
    await bad({ action: 'codewatch-repo', repo: '../../etc' }, /repo must be an id/);
    await bad({ action: 'codewatch-repo', repo: repoId('/somewhere/else') }, /not in the scan list/);
    await bad({ action: 'codewatch-global', repo: repoId(REPO_A) }, /does not take a repo/);
    for (const url of ['http://collector.example.com/', 'https://user:pw@collector.example.com/', 'https://user@collector.example.com/', 'javascript:alert(1)',
      'file:///etc/passwd', 'https://', 'https:// space.example.com', 'https://collector.example.com/\n--yes', `https://a.example.com/${'x'.repeat(2048)}`, '']) {
      await bad({ action: 'codeburn-team', url }, /collector URL/);
    }
    await bad({ action: 'codeburn-team', url: 42 }, /collector URL/);
    await bad({ action: 'codeburn-local', url: 'https://collector.example.com/' }, /does not take a URL/);
    await bad({ action: 'codeburn-remove' }, /confirm: true/);
    await bad({ action: 'codeburn-remove', confirm: 'yes' }, /confirm: true/);
    assert.equal(calls.length, 0, 'nothing ran');
  });
});

test('action endpoint: one action at a time', async () => {
  await withSetupServer(async ({ post, calls, port, cookie }) => {
    assert.equal((await post({ action: 'codeburn-status' })).status, 202);
    const second = await post({ action: 'codewatch-global' });
    assert.equal(second.status, 409);
    assert.match(JSON.parse(second.body).error, /another action is running/);
    assert.equal(calls.length, 1);
    const st = JSON.parse((await call(port, 'GET', '/api/action/status', { Cookie: cookie })).body);
    assert.equal(st.state, 'running');
    assert.equal(st.command, 'prism-cli enable codeburn --status');
    calls[0].child.stdout.emit('data', Buffer.from('aws_secret_access_key = abc123SECRET\n'));
    calls[0].child.emit('close', 0);
    const done = JSON.parse((await call(port, 'GET', '/api/action/status', { Cookie: cookie })).body);
    assert.equal(done.state, 'done');
    assert.equal(done.exitCode, 0);
    assert.ok(!done.output.includes('abc123SECRET'), 'output is redacted');
    assert.equal((await post({ action: 'codewatch-global' })).status, 202, 'free again');
  }, false);
});

test('the page embeds the CSRF token; GET routes stay GET-only', async () => {
  await withSetupServer(async ({ port, cookie, csrf }) => {
    const page = await call(port, 'GET', '/', { Cookie: cookie });
    assert.equal(page.status, 200);
    assert.ok(page.body.includes(`<meta name="prism-csrf" content="${csrf}">`));
    const setup = await call(port, 'GET', '/api/setup', { Cookie: cookie });
    assert.equal(setup.status, 200);
    const j = JSON.parse(setup.body);
    assert.deepEqual(j.repoIds, { [REPO_A]: repoId(REPO_A) });
    assert.equal(j.repoCd[REPO_A], `cd ${REPO_A}`);
    assert.deepEqual(j.actions.map((a: any) => a.id).sort(), Object.keys(ACTIONS).sort());
    assert.equal((await call(port, 'POST', '/api/setup', { Cookie: cookie })).status, 405);
    assert.equal((await call(port, 'GET', '/api/setup', {})).status, 401);
  });
  assert.throws(() => renderPage('N', '"><script>'), /bad CSRF token/);
});

// ---------------------------------------------------------------- argv

test('each allowed action spawns the CLI binary (npm for the update) with a fixed argv and shell:false', async () => {
  const hooks = (c: string, g: boolean, rm: boolean) => ({ args: ['enable', 'agent-hooks', '--client', c, ...(g ? ['--global'] : []), ...(rm ? ['--uninstall'] : [])], cwd: '/work' });
  const sa = (args: string[], write = false) => ({ args: [...args, '--profile', 'dev', '--region', 'us-west-2'], cwd: REPO_A, body: { repo: repoId(REPO_A), ...(write ? { confirm: true } : {}) } });
  const expected: Record<ActionId, { args: string[]; cwd: string; body?: Record<string, unknown>; npm?: true }> = {
    'codewatch-repo': { args: ['enable', 'codewatch'], cwd: REPO_A, body: { repo: repoId(REPO_A) } },
    'codewatch-global': { args: ['enable', 'codewatch', '--global'], cwd: '/work' },
    'codewatch-repo-all': { args: ['enable', 'codewatch', '--repos', ...REPOS.map((r) => r.path)], cwd: '/work', body: { confirm: true } },
    'codewatch-reviewer-clone': { args: ['codewatch', 'reviewer', '--scope', 'clone', '--reviewer', 'claude', '--model', 'sonnet'], cwd: REPO_A, body: { repo: repoId(REPO_A), reviewer: 'claude', model: 'sonnet' } },
    'codewatch-reviewer-team': { args: ['codewatch', 'reviewer', '--scope', 'team', '--model', 'auto'], cwd: REPO_A, body: { repo: repoId(REPO_A), model: 'auto', confirm: true } },
    'codewatch-reviewer-global': { args: ['codewatch', 'reviewer', '--scope', 'global', '--reviewer', 'kiro', '--model', 'claude-sonnet-4.5'], cwd: '/work', body: { reviewer: 'kiro', model: 'claude-sonnet-4.5' } },
    'codewatch-reviewer-apply-all': { args: ['codewatch', 'reviewer', '--clear-overrides', ...REPOS.map((r) => r.path)], cwd: '/work', body: { confirm: true } },
    'codewatch-reviewer-clone-reset': { args: ['codewatch', 'reviewer', '--scope', 'clone', '--reset'], cwd: REPO_A, body: { repo: repoId(REPO_A) } },
    'codewatch-reviewer-team-reset': { args: ['codewatch', 'reviewer', '--scope', 'team', '--reset'], cwd: REPO_A, body: { repo: repoId(REPO_A), confirm: true } },
    'codewatch-reviewer-global-reset': { args: ['codewatch', 'reviewer', '--scope', 'global', '--reset'], cwd: '/work' },
    'codeburn-local': { args: ['enable', 'codeburn', '--local'], cwd: '/work' },
    'codeburn-systemd': { args: ['enable', 'codeburn', '--schedule', 'systemd'], cwd: '/work' },
    'codeburn-team': { args: ['enable', 'codeburn', '--url', 'https://collector.example.com/otel?x=1'], cwd: '/work', body: { url: 'https://collector.example.com/otel?x=1' } },
    'codeburn-team-yes': { args: ['enable', 'codeburn', '--yes', '--url', 'https://collector.example.com'], cwd: '/work', body: { url: 'https://collector.example.com', confirm: true } },
    'codeburn-team-rerun': { args: ['enable', 'codeburn', '--yes', '--url', 'https://stored.example.com/otel'], cwd: '/work', body: { confirm: true } },
    'codeburn-remove': { args: ['enable', 'codeburn', '--remove'], cwd: '/work', body: { confirm: true } },
    'codeburn-status': { args: ['enable', 'codeburn', '--status'], cwd: '/work' },
    'codeburn-setup': { args: ['enable', 'codeburn', '--yes'], cwd: '/work', body: { confirm: true } },
    'team-info': { args: ['team', 'info'], cwd: '/work' },
    'aws-connect': { args: ['aws', 'connect', '--profile', 'demo', '--region', 'us-west-2'], cwd: '/work', body: { profile: 'demo', region: 'us-west-2' } },
    'aws-connect-status': { args: ['aws', 'connect', '--status'], cwd: '/work' },
    'aws-disconnect': { args: ['aws', 'connect', '--clear'], cwd: '/work', body: { confirm: true } },
    'accountguard-check': { args: ['aws', 'check', '--profile', 'demo', '--region', 'us-west-2'], cwd: 'HOME' },
    'accountguard-recommend': { args: ['aws', 'recommend', '--profile', 'demo', '--region', 'us-west-2'], cwd: 'HOME' },
    'agent-hooks-kiro': hooks('kiro', false, false), 'agent-hooks-kiro-global': hooks('kiro', true, false),
    'agent-hooks-claude': hooks('claude', false, false), 'agent-hooks-claude-global': hooks('claude', true, false),
    'agent-hooks-kiro-remove': hooks('kiro', false, true), 'agent-hooks-kiro-global-remove': hooks('kiro', true, true),
    'agent-hooks-claude-remove': hooks('claude', false, true), 'agent-hooks-claude-global-remove': hooks('claude', true, true),
    'kirocrew-app': { args: ['enable', 'kirocrew', '--yes'], cwd: '/work' },
    'update-cli': { args: ['i', '-g', '@prism-d1/cli@latest'], cwd: '/work', npm: true },
    // The Security Agent page: in the picked repo, with the server's --profile/--region.
    'security-status': sa(['enable', 'security', '--status']),
    'security-dry-run': sa(['enable', 'security', '--dry-run']),
    'security-findings': sa(['security', 'findings']),
    'security-threats': sa(['security', 'threats']),
    'security-pentest-findings': sa(['security', 'findings', '--pentest']),
    'security-code-review': sa(['security', 'code-review', '--no-wait'], true),
    'security-code-review-full': sa(['security', 'code-review', '--full', '--no-wait'], true),
    'security-threat-model': sa(['security', 'threat-model', '--no-wait'], true),
    'security-code-review-force': sa(['security', 'code-review', '--no-wait', '--force'], true),
    'security-code-review-full-force': sa(['security', 'code-review', '--full', '--no-wait', '--force'], true),
    // The pentest buttons: the flags pentestArgs returns go right after the fixed args, before --profile/--region.
    'security-pentest-start': { ...sa(['security', 'pentest', '--yes', '--app-dir', '.', '--dockerfile', 'Dockerfile', '--port', '8080', '--health-path', '/health']), body: { repo: repoId(REPO_A), dockerfile: 'Dockerfile', port: '8080', health_path: '/health', confirm: true } },
    'security-pentest-cleanup': { ...sa(['security', 'pentest', '--cleanup', '--job', 'ptj-1']), body: { repo: repoId(REPO_A), run: 'r1', confirm: true } },
  };
  for (const [id, e] of Object.entries(expected) as [ActionId, typeof expected[ActionId]][]) {
    const calls: Spawned[] = [];
    const home = tmp('ah');
    const r = runner(calls, { home, awsArgs: () => ['--profile', 'dev', '--region', 'us-west-2'], writeGate: () => null,
      pentestArgs: (pid) => ({ args: pid === 'security-pentest-cleanup' ? ['--job', 'ptj-1'] : ['--app-dir', '.', '--dockerfile', 'Dockerfile', '--port', '8080', '--health-path', '/health'] }),
      awsChoices: () => ({ profiles: ['demo'], regions: ['us-west-2'] }), connectionArgs: () => ['--profile', 'demo', '--region', 'us-west-2'],
      codeburnInstalled: () => true, storedSyncUrl: () => 'https://stored.example.com/otel',
      // Start pentest (1.21.7) is detached: its record and log first.
      detach: () => ({ run: 'run-1', log: join(home, 'run-1.log'), failed: () => {} }) });
    const res = await r.start({ action: id, ...e.body });
    assert.equal(res.status, 202, id);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].file, e.npm ? '/usr/bin/npm' : '/usr/bin/node', id);
    assert.deepEqual(calls[0].args, e.npm ? e.args : ['/opt/prism/dist/bin/prism-cli.js', ...e.args], id);
    assert.equal(calls[0].opts.shell, false, id);
    assert.equal(calls[0].opts.cwd, e.cwd === 'HOME' ? home : e.cwd, id);
    if (ACTIONS[id].detached) {
      // Its own process group, output to the run's log (stdin closed), the run named in the env; the lock is free at once.
      assert.equal(calls[0].opts.detached, true, id);
      const io = calls[0].opts.stdio as unknown[];
      assert.equal(io[0], 'ignore'); assert.equal(typeof io[1], 'number'); assert.equal(io[1], io[2]);
      assert.equal((calls[0].opts.env as Record<string, string>).PRISM_PENTEST_RUN, 'run-1');
      assert.equal(r.running, false, `${id}: no lock held`);
      continue;
    }
    assert.deepEqual(calls[0].opts.stdio, ['ignore', 'pipe', 'pipe'], `${id}: stdin closed`);
    await until(() => !r.running);
  }
  // The only AWS-writing commands in the allowlist are the --no-wait uploads (code review also with --force) and the pentest
  // start (--yes, no --wait, no --keep) and clean up, each behind confirm and the write gate.
  for (const [id, a] of Object.entries(ACTIONS)) {
    const line = a.args.join(' ');
    if (a.writesAws) { assert.match(line, /^security (code-review( --full)? --no-wait( --force)?|threat-model --no-wait|pentest --yes|pentest --cleanup)$/, id); assert.equal(a.confirm, true, id); continue; }
    assert.ok(!/^(security (code-review|threat-model|pentest)|team add-developer)/.test(line), line);
    assert.ok(!/^enable security( |$)/.test(line) || /--(status|dry-run)$/.test(line), line);
  }
});

test('the update action runs the npm updateNpm names, with its folder first on PATH; refused with the reason otherwise', async () => {
  const calls: Spawned[] = [];
  const no = await runner(calls, { updateNpm: () => ({ reason: 'needs sudo: the global npm folder /usr/lib/node_modules is owned by root' }) }).start({ action: 'update-cli' });
  assert.equal(no.status, 400);
  assert.match((no.json as any).error, /not available on this machine: needs sudo: the global npm folder \/usr\/lib\/node_modules is owned by root$/);
  assert.equal((await runner(calls, { updateNpm: undefined }).start({ action: 'update-cli' })).status, 400, 'no updateNpm: refused');
  assert.equal(calls.length, 0);
  const nvm = runner(calls, { updateNpm: () => ({ npm: '/opt/node22/bin/npm', prefix: '/opt/node22' }) });
  assert.equal(nvm.unavailable('update-cli'), null);
  assert.equal(nvm.updatePrefix(), '/opt/node22');
  assert.equal((await nvm.start({ action: 'update-cli' })).status, 202);
  assert.equal(calls[0].file, '/opt/node22/bin/npm', 'the npm beside this Node, not the first on PATH');
  assert.match(calls[0].opts.env.PATH, /^\/opt\/node22\/bin[:;]/, "npm's #!/usr/bin/env node finds the same Node");
  await until(() => !nvm.running);
  calls.length = 0;
  const r = runner(calls);
  assert.equal((await r.start({ action: 'update-cli', url: 'https://x.example.com' })).status, 400, 'takes no input');
  const ok = await r.start({ action: 'update-cli' });
  assert.equal((ok.json as any).command, 'npm i -g @prism-d1/cli@latest');
});

test('systemd action is refused where systemctl --user is not available', async () => {
  const calls: Spawned[] = [];
  assert.equal((await runner(calls, { systemdAvailable: () => false }).start({ action: 'codeburn-systemd' })).status, 400);
  assert.equal((await runner(calls, { platform: 'darwin' }).start({ action: 'codeburn-systemd' })).status, 400);
  assert.equal(calls.length, 0);
});

test('each run is logged with time, action, repo name and exit code only', async () => {
  const calls: Spawned[] = [];
  const home = tmp('loghome');
  const r = runner(calls, { home });
  await r.start({ action: 'codeburn-team', url: 'https://collector.example.com/?token=SECRETTOKEN' });
  await until(() => !r.running);
  await r.start({ action: 'codewatch-repo', repo: repoId(REPO_A) });
  await until(() => !r.running);
  const lines = readFileSync(actionLogPath(home), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.length, 2);
  assert.deepEqual(Object.keys(lines[0]).sort(), ['action', 'exit', 'repo', 'time']);
  assert.deepEqual([lines[0].action, lines[0].repo, lines[0].exit], ['codeburn-team', null, 0]);
  assert.deepEqual([lines[1].action, lines[1].repo, lines[1].exit], ['codewatch-repo', 'repo-a', 0]);
  const raw = readFileSync(actionLogPath(home), 'utf8');
  assert.ok(!raw.includes('SECRETTOKEN') && !raw.includes('collector') && !raw.includes('done'), 'no URL and no output');
  assert.ok(!r.status().output!.includes('AKIAABCDEFGHIJKLMNOP'), 'key id redacted in output');
});

test('an action that runs past its timeout is stopped and reported', async () => {
  const calls: Spawned[] = [];
  const saved = ACTIONS['codeburn-status'].timeoutMs;
  (ACTIONS['codeburn-status'] as any).timeoutMs = 20;
  try {
    const r = runner(calls, { spawn: fakeSpawn(calls, false) });
    await r.start({ action: 'codeburn-status' });
    await until(() => !r.running);
    assert.deepEqual(calls[0].child.killed, ['SIGTERM']);
    const s = r.status();
    assert.equal(s.timedOut, true);
    assert.equal(s.exitCode, 124);
    assert.match(s.output!, /timed out/);
  } finally { (ACTIONS['codeburn-status'] as any).timeoutMs = saved; }
});

test('collector URL rule and redaction', () => {
  assert.equal(collectorUrlError('https://collector.example.com/v1'), null);
  assert.match(collectorUrlError('HTTP://collector.example.com')!, /https/);
  assert.match(collectorUrlError('https://a:b@x.example.com')!, /user name/);
  const out = redact('key AKIAABCDEFGHIJKLMNOP\naws_secret_access_key=wJalrXUtnFEMIabc\nAuthorization: Bearer abcdefghijkl\n'
    + 'https://user:pw@host.example.com/x?token=abc&ok=1 eyJhbGciOiJI.eyJzdWIiOiIx.c2lnbmF0dXJl \u001b[31mred\u001b[0m');
  for (const s of ['AKIAABCDEFGHIJKLMNOP', 'wJalrXUtnFEMIabc', 'abcdefghijkl', 'user:pw', 'token=abc', 'eyJhbGciOiJI', '\u001b']) assert.ok(!out.includes(s), s);
  assert.ok(out.includes('ok=1') && out.includes('red'));
});

// ---------------------------------------------------------------- AWS identity

const SECRET = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYSECRETVALUE';
function awsHome(config: string, creds: string | null) {
  const home = tmp('aws');
  mkdirSync(join(home, '.aws'), { recursive: true });
  writeFileSync(join(home, '.aws', 'config'), config);
  if (creds !== null) writeFileSync(join(home, '.aws', 'credentials'), creds);
  return home;
}

test('iniKeys keeps key names and the region only', () => {
  const k = iniKeys(`[default]\nregion = us-west-2\naws_secret_access_key = ${SECRET}\n[profile dev]\ncredential_process = /bin/get-creds --secret ${SECRET}\ns3 =\n  max_concurrent_requests = 5\n[sso-session corp]\nsso_start_url = https://example.com\n`, 'config');
  assert.deepEqual([...k.keys()], ['default', 'dev']);
  assert.equal(k.get('default')!.region, 'us-west-2');
  assert.deepEqual([...k.get('dev')!.keys], ['credential_process', 's3']);
  assert.ok(!JSON.stringify([...k.entries()].map(([n, v]) => [n, [...v.keys], v.region])).includes('SECRET'));
});

test('credential types are classified from key names, in the AWS CLI order', () => {
  const config = iniKeys('[profile cp]\ncredential_process = x\n[profile sso]\nsso_session = corp\nsso_account_id = 1\n[profile both]\ncredential_process = x\n[profile role]\nrole_arn = arn\nsource_profile = cp\n', 'config');
  const creds = iniKeys('[both]\naws_access_key_id = A\naws_secret_access_key = B\n[keys]\naws_access_key_id = A\n', 'credentials');
  assert.deepEqual(classifyProfile('cp', config, creds), { type: 'credential_process', shadowed: [] });
  assert.equal(classifyProfile('sso', config, creds).type, 'sso');
  assert.deepEqual(classifyProfile('both', config, creds), { type: 'static-credentials-file', shadowed: ['credential_process'] });
  assert.equal(classifyProfile('keys', config, creds).type, 'static-credentials-file');
  assert.equal(classifyProfile('role', config, creds).type, 'assume-role');
  assert.equal(classifyProfile('missing', config, creds).type, 'none');
});

test('AWS section: static keys in [default] win over credential_process, with a warning; no secret is returned', () => {
  const home = awsHome('[default]\nregion = us-west-2\ncredential_process = /bin/get-creds\n', `[default]\naws_access_key_id = AKIAABCDEFGHIJKLMNOP\naws_secret_access_key = ${SECRET}\n`);
  const v = resolveAwsIdentity({ env: {}, home, repoRoot: null });
  assert.equal(v.profile, 'default');
  assert.equal(v.source, 'default chain');
  assert.equal(v.credentialType, 'static-credentials-file');
  assert.deepEqual(v.region, { value: 'us-west-2', source: 'region configured for the default profile' });
  assert.ok(v.warnings.includes(STATIC_DEFAULT_WARNING));
  assert.deepEqual(v.steps.map((s) => [s.id, s.state]), [['flags', 'n/a'], ['env', 'not-set'], ['repo', 'not-set'], ['user', 'not-set'], ['default', 'used']]);
  const json = JSON.stringify(v);
  assert.ok(!json.includes(SECRET) && !json.includes('AKIAABCDEFGHIJKLMNOP') && !json.includes('/bin/get-creds'), 'only key names are used');
  assert.ok(!json.includes(home), 'paths shown with ~');
});

test('AWS section: env, saved aws connect profile (repo over user) and no credentials', () => {
  const home = awsHome('[profile work]\nsso_session = corp\nregion = eu-west-1\n[profile cp]\ncredential_process = x\n', null);
  const env1 = resolveAwsIdentity({ env: { AWS_ACCESS_KEY_ID: 'AKIAABCDEFGHIJKLMNOP', AWS_PROFILE: 'work' }, home, repoRoot: null });
  assert.equal(env1.credentialType, 'env');
  assert.equal(env1.profile, null);
  const env2 = resolveAwsIdentity({ env: { AWS_PROFILE: 'work' }, home, repoRoot: null });
  assert.deepEqual([env2.profile, env2.source, env2.credentialType, env2.region?.value], ['work', 'AWS_PROFILE', 'sso', 'eu-west-1']);

  writeConnectionFile(join(home, '.prism', 'aws.json'), { profile: 'cp', region: 'us-east-2', account: '111122223333', alias: 'sandbox', verifiedAt: '2026-11-01T00:00:00.000Z' });
  const user = resolveAwsIdentity({ env: {}, home, repoRoot: null });
  assert.deepEqual([user.profile, user.source, user.credentialType, user.region?.value], ['cp', 'aws connect, user', 'credential_process', 'us-east-2']);
  assert.deepEqual({ ...user.saved, path: '' }, { scope: 'user', path: '', profile: 'cp', region: 'us-east-2', account: '••••3333', alias: 'sandbox', verifiedAt: '2026-11-01T00:00:00.000Z', inUse: true });
  assert.equal(user.saved!.path, '~/.prism/aws.json');

  const repo = tmp('repo');
  writeConnectionFile(join(repo, '.prism', 'aws.local.json'), { profile: 'work', region: 'eu-west-1', account: '444455556666', alias: null, verifiedAt: '' });
  const r = resolveAwsIdentity({ env: {}, home, repoRoot: repo });
  assert.deepEqual([r.profile, r.source], ['work', 'aws connect, repo']);
  assert.deepEqual(r.steps.map((s) => s.state), ['n/a', 'not-set', 'used', 'not-set', 'not-set']);

  const shadowed = resolveAwsIdentity({ env: { AWS_PROFILE: 'work' }, home, repoRoot: null });
  assert.ok(shadowed.warnings.some((w) => /saved aws connect profile cp is not used/.test(w)));

  const none = resolveAwsIdentity({ env: {}, home: tmp('empty'), repoRoot: null });
  assert.equal(none.credentialType, 'none');
  assert.ok(none.warnings.includes(NO_CREDENTIALS_WARNING));
});

// ---------------------------------------------------------------- theme

function fakeDom(stored: Record<string, string>) {
  const attrs = new Map<string, string>();
  const buttons = ['light', 'dark', 'system'].map((t) => {
    const a = new Map<string, string>([['data-theme-set', t]]);
    const handlers: (() => void)[] = [];
    return { getAttribute: (k: string) => a.get(k) ?? null, setAttribute: (k: string, v: string) => a.set(k, v), addEventListener: (_: string, f: () => void) => handlers.push(f), click: () => handlers.forEach((f) => f()), a };
  });
  const document = {
    documentElement: { setAttribute: (k: string, v: string) => attrs.set(k, v), removeAttribute: (k: string) => attrs.delete(k), getAttribute: (k: string) => attrs.get(k) ?? null },
    querySelectorAll: () => buttons,
  };
  const localStorage = { getItem: (k: string) => stored[k] ?? null, setItem: (k: string, v: string) => { stored[k] = v; }, removeItem: (k: string) => { delete stored[k]; } };
  return { ctx: vm.createContext({ document, localStorage }), attrs, buttons };
}

test('theme toggle: Dark by default, saved in localStorage, applied before first paint, System follows the OS', () => {
  const stored: Record<string, string> = {};
  const page = fakeDom(stored);
  vm.runInContext(THEME_BOOT, page.ctx);
  assert.equal(page.attrs.get('data-theme'), undefined, 'nothing saved: the boot script keeps the page default (data-theme="dark" in the markup)');
  vm.runInContext(THEME_SCRIPT, page.ctx);
  assert.equal(page.buttons[1].a.get('aria-pressed'), 'true', 'Dark pressed by default');
  assert.equal(page.attrs.get('data-theme'), 'dark');
  page.buttons[2].click();
  assert.equal(stored['prism-theme'], 'system');
  assert.equal(page.attrs.get('data-theme'), 'system');
  assert.equal(page.buttons[2].a.get('aria-pressed'), 'true');
  page.buttons[1].click();
  assert.equal(stored['prism-theme'], 'dark');

  // Next load: the head script applies the saved choice before the body renders.
  const next = fakeDom(stored);
  vm.runInContext(THEME_BOOT, next.ctx);
  assert.equal(next.attrs.get('data-theme'), 'dark');
  vm.runInContext(THEME_SCRIPT, next.ctx);
  next.buttons[0].click();
  assert.equal(stored['prism-theme'], 'light');
  assert.equal(next.attrs.get('data-theme'), 'light');
  next.buttons[2].click();
  assert.equal(stored['prism-theme'], 'system', 'System is saved too, so it wins over the Dark default');
  const sys = fakeDom(stored);
  vm.runInContext(THEME_BOOT, sys.ctx);
  assert.equal(sys.attrs.get('data-theme'), 'system');

  stored['prism-theme'] = '"><x';
  const junk = fakeDom(stored);
  vm.runInContext(THEME_BOOT, junk.ctx);
  assert.equal(junk.attrs.get('data-theme'), undefined, 'unknown values are ignored');
});

test('page: theme boot script runs in <head>; dark is the default, light applies for Light and for System on a light OS', () => {
  const html = renderPage('N', 'tok');
  assert.ok(html.indexOf(THEME_BOOT) < html.indexOf('<style'), 'boot script before the stylesheet');
  assert.match(html, /<html lang="en" data-theme="dark">/, 'dark before any script runs: no flash');
  assert.match(html, /:root \{ color-scheme: dark; --bg:#0d1117;/);
  assert.match(html, /:root\[data-theme="light"\] \{ color-scheme: light; --bg:#f7f7f8;/);
  assert.match(html, /@media \(prefers-color-scheme: light\) \{ :root\[data-theme="system"\] \{ color-scheme: light; --bg:#f7f7f8;/);
  assert.match(html, /data-theme-set="light">Light<\/button><button type="button" data-theme-set="dark">Dark<\/button><button type="button" data-theme-set="system">System/);
  for (const s of [...html.matchAll(/<script nonce="N">([\s\S]*?)<\/script>/g)].map((m) => m[1])) new vm.Script(s);
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML/.test(html));
});

test('codeburn-team: the drawer status carries the sign-in link codeburn sync setup printed, https only, with its callback port', async () => {
  const AUTH = 'https://auth.example.com/oauth2/authorize?response_type=code&client_id=abc&redirect_uri=http%3A%2F%2F127.0.0.1%3A53682%2Fcallback&state=s1&code_challenge=c1&code_challenge_method=S256';
  assert.deepEqual(signInLink(`Opening browser for login...\nIf the browser doesn't open, visit:\n  ${AUTH}\n\nWaiting for login (5 min timeout)...\n`), { url: AUTH, callbackPort: 53682 });
  assert.equal(signInLink("If the browser doesn't open, visit:\n  http://auth.example.com/x\n"), null, 'http is not linked');
  assert.equal(signInLink("If the browser doesn't open, visit:\n  javascript:alert(1)\n"), null);
  assert.equal(signInLink('no link here'), null);
  const calls: Spawned[] = [];
  const r = runner(calls);
  await r.start({ action: 'codeburn-team-yes', url: 'https://collector.example.com', confirm: true });
  assert.equal(calls.length, 0, 'refused: no codeburnInstalled dep');
  const r2 = runner(calls, { codeburnInstalled: () => true });
  await r2.start({ action: 'codeburn-team-yes', url: 'https://collector.example.com', confirm: true });
  calls[0].child.stderr.emit('data', `If the browser doesn't open, visit:\n  ${AUTH}\n`);
  assert.deepEqual(r2.status().signIn, { url: AUTH, callbackPort: 53682 }, 'the link as printed, though the output masks its code_challenge');
  assert.match(r2.status().output!, /code_challenge=\[REDACTED\]/);
  assert.equal((await runner([]).start({ action: 'codeburn-team-yes', url: 'https://collector.example.com' })).status, 400, 'needs confirm: true');
});

test('codeburn-team-yes and -rerun: refused while codeburn is missing (their --yes would install it); rerun takes the stored URL only', async () => {
  const calls: Spawned[] = [];
  const missing = runner(calls, { codeburnInstalled: () => false, storedSyncUrl: () => 'https://collector.example.com' });
  for (const body of [{ action: 'codeburn-team-yes', url: 'https://collector.example.com', confirm: true }, { action: 'codeburn-team-rerun', confirm: true }]) {
    const res = await missing.start(body);
    assert.equal(res.status, 409, body.action);
    assert.match((res.json as { error: string }).error, /codeburn is not installed.*Set up codeburn.*does not install software/);
  }
  const ok = runner(calls, { codeburnInstalled: () => true, storedSyncUrl: () => null });
  assert.equal((await ok.start({ action: 'codeburn-team-rerun', confirm: true, url: 'https://evil.example.com' })).status, 400, 'no URL from the request');
  assert.equal((await ok.start({ action: 'codeburn-team-rerun', confirm: true })).status, 409, 'nothing stored');
  assert.equal(calls.length, 0);
  const secret = 'https://ops:hunter2@collector.example.com/otel?token=SECRETTOKEN&team=a';
  const stored = runner(calls, { codeburnInstalled: () => true, storedSyncUrl: () => 'https://collector.example.com/otel?api_key=SECRETKEY&team=a' });
  assert.equal((await stored.start({ action: 'codeburn-team-rerun', confirm: true })).status, 202);
  assert.deepEqual(calls[0].args.slice(1), ['enable', 'codeburn', '--yes', '--url', 'https://collector.example.com/otel?api_key=SECRETKEY&team=a'], 'the real URL, server side');
  await until(() => !stored.running);
  assert.doesNotMatch(JSON.stringify(stored.status()), /SECRETKEY/, 'the command the page sees is redacted');
  assert.equal(collectorUrlError(secret), 'the URL must not contain a user name or password');
});

test('/api/setup: codeburnSyncUrl is the stored URL redacted (no user name or password, secret query values masked)', async () => {
  const home = tmp('synchome');
  mkdirSync(join(home, '.config', 'codeburn'), { recursive: true });
  writeFileSync(join(home, '.config', 'codeburn', 'sync.json'), JSON.stringify({ baseUrl: 'https://ops:hunter2@Collector.example.com/otel?token=SECRETTOKEN&auth=SECRETAUTH&team=a' }));
  const api = setupApi({ runner: runner([]), cwd: '/work', repoPaths: async () => [], refresh: async () => ({}), identity: { env: {}, home, repoRoot: null, readText: () => null } });
  const setup = await api.getApi['/api/setup']() as { codeburnSyncUrl: string };
  assert.equal(setup.codeburnSyncUrl, 'https://collector.example.com/otel?token=REDACTED&auth=REDACTED&team=a');
  const none = setupApi({ runner: runner([]), cwd: '/work', repoPaths: async () => [], refresh: async () => ({}), identity: { env: {}, home: tmp('nosync'), repoRoot: null, readText: () => null } });
  assert.equal((await none.getApi['/api/setup']() as { codeburnSyncUrl: unknown }).codeburnSyncUrl, null);
});

// ---------------------------------------------------------------- sign-in return (1.21.14)

const SIGN_AUTH = 'https://auth.example.com/oauth2/authorize?response_type=code&client_id=abc&redirect_uri=http%3A%2F%2F127.0.0.1%3A53682%2Fcallback&state=s1&code_challenge=c1&code_challenge_method=S256';
const SIGN_IN = { url: SIGN_AUTH, callbackPort: 53682 };

test('sign-in return: only http://127.0.0.1 on the waiting sign-in\'s port and path, with its state and a code or error', () => {
  assert.deepEqual(signInReturnTarget('http://127.0.0.1:53682/callback?code=CODE1&state=s1', SIGN_IN), { port: 53682, path: '/callback?code=CODE1&state=s1' });
  assert.deepEqual(signInReturnTarget('http://127.0.0.1:53682/callback?error=access_denied&state=s1', SIGN_IN), { port: 53682, path: '/callback?error=access_denied&state=s1' }, 'an IdP error is handed on too');
  const refused: [unknown, RegExp][] = [
    ['', /paste the address/],
    [42, /paste the address/],
    ['https://127.0.0.1:53682/callback?code=c&state=s1', /must start with http:\/\/127\.0\.0\.1/],
    ['http://localhost:53682/callback?code=c&state=s1', /must be on 127\.0\.0\.1/],
    ['http://[::1]:53682/callback?code=c&state=s1', /must be on 127\.0\.0\.1/],
    ['http://127.0.0.2:53682/callback?code=c&state=s1', /must be on 127\.0\.0\.1/],
    ['http://evil.example.com:53682/callback?code=c&state=s1', /must be on 127\.0\.0\.1/],
    ['http://0x7f000001:53682/callback?code=c&state=s1', /must be on 127\.0\.0\.1/],
    ['http://2130706433:53682/callback?code=c&state=s1', /must be on 127\.0\.0\.1/],
    ['http://user:pw@127.0.0.1:53682/callback?code=c&state=s1', /user name or password/],
    ['http://x@127.0.0.1:53682/callback?code=c&state=s1', /user name or password/],
    ['http://127.0.0.1:22/callback?code=c&state=s1', /must be on port 53682/],
    ['http://127.0.0.1/callback?code=c&state=s1', /must be on port 53682/],
    ['http://127.0.0.1:53682/other?code=c&state=s1', /must be \/callback/],
    ['http://127.0.0.1:53682/callback/../admin?code=c&state=s1', /must be \/callback/],
    ['http://127.0.0.1:53682/callback?code=c&state=s1#x', /# part/],
    ['http://127.0.0.1:53682/callback?code=c&state=other', /another sign-in/],
    ['http://127.0.0.1:53682/callback?code=c', /another sign-in/],
    ['http://127.0.0.1:53682/callback?state=s1', /has no code/],
    ['http://127.0.0.1:53682/callback?code=c&state=s1 ', /spaces or control/],
    ['http://127.0.0.1:53682/callback?code=c\n&state=s1', /spaces or control/],
    ['http://127.0.0.1:53682/callback?state=s1&code=' + 'a'.repeat(5000), /longer than 4096/],
    ['::nope', /not a valid address/],
  ];
  for (const [url, re] of refused) {
    const r = signInReturnTarget(url, SIGN_IN);
    assert.ok('error' in r && re.test(r.error), `${String(url).slice(0, 80)} -> ${JSON.stringify(r)}`);
    if ('error' in r) assert.doesNotMatch(r.error, /CODE1|code=c/, 'the message never quotes the address');
  }
  assert.ok('error' in signInReturnTarget('http://127.0.0.1:53682/callback?code=c&state=s1', null), 'no sign-in waiting');
  assert.ok('error' in signInReturnTarget('http://127.0.0.1:53682/callback?code=c&state=s1', { url: SIGN_AUTH, callbackPort: null }), 'no loopback port');
  assert.deepEqual(signInReturnMessage({ status: 200, type: 'text/html', body: '<h1>Login successful</h1>' }).ok, true);
  assert.equal(signInReturnMessage({ status: 400, type: 'text/plain', body: 'Invalid state parameter' }).message, 'codeburn refused the address (HTTP 400: Invalid state parameter).');
  assert.match(signInReturnMessage({ status: 400, type: 'text/html', body: '<h1>Login failed</h1>' }).message, /sign-in failed/);
  assert.equal(signInReturnMessage({ status: 500, type: 'text/plain', body: '<script>x</script>' }).message, 'codeburn refused the address (HTTP 500).', 'other text is not quoted');
});

test('sign-in return: only while a codeburn setup waits; the GET goes to 127.0.0.1:<port><path> and the answer never carries the code', async () => {
  const calls: Spawned[] = [];
  const gets: [number, string][] = [];
  const fake: LoopbackGet = async (port, path) => { gets.push([port, path]); return { status: 200, type: 'text/html', body: 'Login successful' }; };
  const r = runner(calls, { loopbackGet: fake, codeburnInstalled: () => true, spawn: fakeSpawn(calls, false) });
  const ret = 'http://127.0.0.1:53682/callback?code=SECRETCODE&state=s1';
  assert.equal((await r.signInReturn({ url: ret })).status, 409, 'nothing running');
  await r.start({ action: 'codeburn-status' });
  assert.equal((await r.signInReturn({ url: ret })).status, 409, 'another action is running');
  calls[0].child.emit('exit', 0); calls[0].child.emit('close', 0);
  await until(() => !r.running);
  await r.start({ action: 'codeburn-team', url: 'https://collector.example.com' });
  assert.equal((await r.signInReturn({ url: ret })).status, 400, 'no sign-in printed yet');
  calls[1].child.stderr.emit('data', `If the browser doesn't open, visit:\n  ${SIGN_AUTH}\n`);
  assert.equal((await r.signInReturn({ url: ret, extra: 1 })).status, 400, 'unexpected field');
  assert.equal((await r.signInReturn({ url: 'http://127.0.0.1:9999/callback?code=x&state=s1' })).status, 400, 'another port');
  assert.equal(gets.length, 0, 'nothing sent for a refused address');
  const ok = await r.signInReturn({ url: ret });
  assert.equal(ok.status, 200);
  assert.deepEqual(gets, [[53682, '/callback?code=SECRETCODE&state=s1']]);
  assert.doesNotMatch(JSON.stringify(ok.json), /SECRETCODE/);
  const down = runner(calls, { loopbackGet: async () => { throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:53682'), { code: 'ECONNREFUSED' }); }, codeburnInstalled: () => true, spawn: fakeSpawn(calls, false) });
  await down.start({ action: 'codeburn-team-yes', url: 'https://collector.example.com', confirm: true });
  calls[calls.length - 1].child.stderr.emit('data', `If the browser doesn't open, visit:\n  ${SIGN_AUTH}\n`);
  const d = await down.signInReturn({ url: ret });
  assert.equal(d.status, 502);
  assert.match((d.json as { error: string }).error, /Nothing is listening on 127\.0\.0\.1:53682.*Run the setup again/);
});

test('sign-in return: loopbackGet makes one GET with no redirect followed, and the route sits behind the POST gates', async () => {
  const seen: string[] = [];
  const srv = createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    if (req.url === '/redirect') { res.writeHead(302, { Location: 'http://127.0.0.1:1/elsewhere' }); res.end(); return; }
    if (req.url === '/trickle') { res.writeHead(200); const t = setInterval(() => res.write('x'), 50); res.on('close', () => clearInterval(t)); return; }
    res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('x'.repeat(10_000));
  });
  await new Promise<void>((ok) => srv.listen(0, '127.0.0.1', () => ok()));
  const port = (srv.address() as { port: number }).port;
  try {
    const a = await loopbackGet(port, '/callback?code=c&state=s1', 2000);
    assert.equal(a.status, 200);
    assert.equal(a.body.length, 4096, 'the body is capped');
    const b = await loopbackGet(port, '/redirect', 2000);
    assert.equal(b.status, 302, 'the redirect is answered, not followed');
    const t0 = Date.now();
    await assert.rejects(loopbackGet(port, '/trickle', 300), 'a listener that trickles bytes is cut off at the deadline');
    assert.ok(Date.now() - t0 < 2000);
    assert.deepEqual(seen, ['GET /callback?code=c&state=s1', 'GET /redirect', 'GET /trickle']);
  } finally { srv.close(); }
  await withSetupServer(async ({ port: p, cookie, csrf }) => {
    const h = { Cookie: cookie, Origin: `http://127.0.0.1:${p}`, 'X-Prism-CSRF': csrf, 'Content-Type': 'application/json' };
    const body = JSON.stringify({ url: 'http://127.0.0.1:53682/callback?code=c&state=s1' });
    assert.equal((await call(p, 'POST', '/api/action/sign-in-return', { ...h, 'X-Prism-CSRF': 'x'.repeat(43) }, body)).status, 403, 'wrong CSRF');
    assert.equal((await call(p, 'POST', '/api/action/sign-in-return', { ...h, Origin: 'http://evil.example.com' }, body)).status, 403, 'foreign Origin');
    assert.equal((await call(p, 'POST', '/api/action/sign-in-return', { ...h, Cookie: '' }, body)).status, 401, 'no cookie');
    assert.equal((await call(p, 'GET', '/api/action/sign-in-return', { Cookie: cookie })).status, 405, 'POST only');
    assert.equal((await call(p, 'POST', '/api/action/sign-in-return', h, body)).status, 409, 'gated, then refused: nothing waiting');
  });
});
