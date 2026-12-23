/**
 * The dashboard's Update button (1.21.31): the npm beside the Node running prism-cli, its global prefix, and why
 * the dashboard cannot run the update; and the Copy buttons' fallback order (Clipboard API, execCommand, select).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { npmEnvPath, updateNpm, type UpdateNpmDeps } from '../src/dashboard/update-npm.js';
import { ActionRunner } from '../src/dashboard/actions.js';
import { setupApi } from '../src/dashboard/setup-api.js';
import { COPY_SCRIPT } from '../src/dashboard/setup-page.js';

const NODE = '/opt/node22/bin/node';
const deps = (over: Partial<UpdateNpmDeps> = {}): UpdateNpmDeps => ({
  execPath: NODE, platform: 'linux', executable: (f) => f === '/opt/node22/bin/npm', globalPrefix: () => '/opt/node22',
  writable: () => true, owner: () => 1000, ...over,
});

test('updateNpm: the npm next to this Node and its prefix, never another npm on PATH', () => {
  const asked: string[] = [];
  assert.deepEqual(updateNpm(deps({ globalPrefix: (n) => { asked.push(n); return '/opt/node22'; } })), { npm: '/opt/node22/bin/npm', prefix: '/opt/node22' });
  assert.deepEqual(asked, ['/opt/node22/bin/npm'], 'the prefix is asked of that npm');
});

test('updateNpm: each reason it cannot run the update', () => {
  assert.match((updateNpm(deps({ platform: 'win32' })) as { reason: string }).reason, /^on Windows, run it in a terminal/);
  assert.deepEqual(updateNpm(deps({ executable: () => false })), { reason: 'npm not found next to the Node that runs prism-cli' });
  assert.deepEqual(updateNpm(deps({ globalPrefix: () => null })), { reason: 'npm did not report its global folder (npm prefix -g)' });
  // A system Node: /usr/lib/node_modules owned by root and not writable.
  assert.deepEqual(updateNpm(deps({ globalPrefix: () => '/usr', writable: (d) => d !== '/usr/lib/node_modules', owner: () => 0 })),
    { reason: 'needs sudo: the global npm folder /usr/lib/node_modules is owned by root' });
  assert.deepEqual(updateNpm(deps({ writable: (d) => d !== '/opt/node22/bin', owner: () => 1001 })),
    { reason: 'needs sudo: you cannot write the global npm folder /opt/node22/bin' });
  // lib/node_modules does not exist yet: npm makes it in lib, so lib is the folder that must be writable.
  const checked: string[] = [];
  const r = updateNpm(deps({ owner: (d) => (d.endsWith('node_modules') ? null : 1000), writable: (d) => { checked.push(d); return true; } }));
  assert.ok('npm' in r);
  assert.deepEqual(checked, ['/opt/node22/lib', '/opt/node22/bin']);
});

test('npmEnvPath: the npm folder first, the rest of PATH kept', () => {
  assert.equal(npmEnvPath('/opt/node22/bin/npm', '/usr/bin:/bin'), '/opt/node22/bin:/usr/bin:/bin');
  assert.equal(npmEnvPath('/opt/node22/bin/npm', ''), '/opt/node22/bin');
});

test('/api/setup: update-cli carries its reason or the prefix it installs into', async () => {
  const api = (fn: () => ReturnType<typeof updateNpm>) => setupApi({
    runner: new ActionRunner({ execPath: NODE, entry: 'x', cwd: '/w', home: '/h', platform: 'linux', repos: async () => [], systemdAvailable: () => false, updateNpm: fn }),
    cwd: '/w', repoPaths: async () => [], identity: { env: {}, home: '/h', repoRoot: null }, refresh: async () => ({}),
  });
  const find = async (fn: () => ReturnType<typeof updateNpm>, id: string) =>
    (await api(fn).getApi['/api/setup']()).actions.find((a) => a.id === id)! as { available: boolean; reason: string | null; prefix?: string | null };
  const ok = await find(() => ({ npm: '/opt/node22/bin/npm', prefix: '/opt/node22' }), 'update-cli');
  assert.equal(ok.available, true); assert.equal(ok.reason, null); assert.equal(ok.prefix, '/opt/node22');
  const no = await find(() => ({ reason: 'npm not found next to the Node that runs prism-cli' }), 'update-cli');
  assert.equal(no.available, false); assert.equal(no.reason, 'npm not found next to the Node that runs prism-cli'); assert.equal(no.prefix, null);
  assert.equal((await find(() => ({ reason: 'x' }), 'codeburn-systemd')).reason, 'needs systemd --user (Linux)');
});

/** COPY_SCRIPT's copyText over fakes: which ways it tried, and what it resolved. */
function copyHarness(o: { clipboard?: boolean; exec?: boolean | 'throw' }) {
  const log: string[] = [];
  const ta = { value: '', style: {}, setAttribute: () => {}, select: () => log.push('ta.select'), remove: () => log.push('ta.remove') };
  const document = {
    activeElement: { focus: () => log.push('refocus') }, body: { append: () => log.push('append') }, createElement: () => ta,
    execCommand: (c: string) => { log.push('exec:' + c); if (o.exec === 'throw') throw new Error('no'); return o.exec === true; },
  };
  const navigator = {
    platform: 'Linux x86_64',
    clipboard: o.clipboard === undefined ? undefined : { writeText: async (t: string) => { log.push('api:' + t); if (!o.clipboard) throw new Error('NotAllowedError'); } },
  };
  const fns = new Function('navigator', 'document', 'window', COPY_SCRIPT + '\nreturn { copyText, copyKeyHint };')(navigator, document, {}) as
    { copyText: (t: string, sel: unknown) => Promise<string>; copyKeyHint: () => string };
  const sel = { focus: () => log.push('sel.focus'), select: () => log.push('sel.select') };
  return { log, sel, ta, ...fns };
}

test('copy: the Clipboard API first; nothing else when it works', async () => {
  const h = copyHarness({ clipboard: true });
  assert.equal(await h.copyText('npm i -g x', h.sel), 'copied');
  assert.deepEqual(h.log, ['api:npm i -g x']);
});

test('copy: a blocked Clipboard API (sandboxed frame) falls back to a hidden textarea and execCommand, then refocuses', async () => {
  for (const clipboard of [false, undefined]) {
    const h = copyHarness({ clipboard, exec: true });
    assert.equal(await h.copyText('npm i -g x', h.sel), 'copied');
    assert.deepEqual(h.log.filter((l) => !l.startsWith('api:')), ['append', 'ta.select', 'exec:copy', 'ta.remove', 'refocus']);
    assert.equal(h.ta.value, 'npm i -g x');
  }
});

test('copy: when nothing can copy, the text is selected for the copy key, and the hint names the key', async () => {
  for (const exec of [false, 'throw'] as const) {
    const h = copyHarness({ clipboard: false, exec });
    assert.equal(await h.copyText('npm i -g x', h.sel), 'selected');
    assert.deepEqual(h.log.slice(-2), ['sel.focus', 'sel.select']);
    assert.ok(h.log.includes('ta.remove'), 'the hidden field is removed');
  }
  const broken = copyHarness({ clipboard: false, exec: false });
  assert.equal(await broken.copyText('x', { focus: () => {}, select: () => { throw new Error('gone'); } }), 'failed', 'no selection: not a key hint');
  assert.equal(await broken.copyText('x', null), 'failed');
  assert.equal(copyHarness({}).copyKeyHint(), 'Press Ctrl+C');
  const mac = new Function('navigator', 'document', 'window', COPY_SCRIPT + '\nreturn copyKeyHint;')({ platform: 'MacIntel' }, {}, {}) as () => string;
  assert.equal(mac(), 'Press Cmd+C');
});
