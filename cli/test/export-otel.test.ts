import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exportOtel, runExportOtel, type ExportOtelDeps } from '../src/commands/export/otel.js';
import { run, runStreaming } from '../src/utils/exec.js';
import { toolVersion } from '../src/utils/tool-check.js';

function home(configured: boolean): string {
  const h = mkdtempSync(join(tmpdir(), 'prism-otel-home-'));
  if (configured) {
    mkdirSync(join(h, '.config', 'codeburn'), { recursive: true });
    writeFileSync(join(h, '.config', 'codeburn', 'sync.json'), '{"baseUrl":"https://otel.example.com"}');
  }
  return h;
}

function fake(o: { installed?: boolean; configured?: boolean; exitCode?: number } = {}) {
  const calls: string[] = [];
  const err: string[] = [];
  const deps: ExportOtelDeps = {
    findCodeburn: () => (o.installed ?? true ? '/fake/codeburn' : null),
    home: home(o.configured ?? true),
    stream: (file, args) => { calls.push(`${file} ${args.join(' ')}`); return o.exitCode ?? 0; },
    log: () => {},
    error: (l) => err.push(l),
  };
  return { deps, calls, err };
}

test('export otel runs the scheduled push argv, default window 7d', async () => {
  const f = fake();
  assert.equal(await exportOtel({}, f.deps), 0);
  assert.deepEqual(f.calls, ['/fake/codeburn sync push --since 7d --attribution']);
});

test('export otel passes --since through and returns codeburn\'s exit code', async () => {
  const f = fake({ exitCode: 3 });
  assert.equal(await exportOtel({ since: '30d' }, f.deps), 3);
  assert.deepEqual(f.calls, ['/fake/codeburn sync push --since 30d --attribution']);
  assert.match(f.err.join('\n'), /exited with 3/);
});

test('export otel: clear errors when codeburn is missing or sync is not set up', async () => {
  const missing = fake({ installed: false });
  assert.equal(await exportOtel({}, missing.deps), 1);
  assert.deepEqual(missing.calls, []);
  assert.match(missing.err.join('\n'), /not installed[\s\S]*prism-cli enable codeburn/);

  const unconfigured = fake({ configured: false });
  assert.equal(await exportOtel({}, unconfigured.deps), 1);
  assert.deepEqual(unconfigured.calls, []);
  assert.match(unconfigured.err.join('\n'), /not set up[\s\S]*prism-cli enable codeburn --url/);
});

test('export otel exits with codeburn\'s code through runGuarded', async () => {
  const f = fake({ exitCode: 2 });
  let code = 0;
  await runExportOtel({}, { deps: () => f.deps, exit: (c) => { code = c; }, error: () => {} });
  assert.equal(code, 2);
});

test('runStreaming returns the child exit code, and 127 for a missing binary', () => {
  const dir = mkdtempSync(join(tmpdir(), 'prism-fake-cb-'));
  const argsFile = join(dir, 'args');
  const script = join(dir, 'exit4.cjs');
  const bin = join(dir, process.platform === 'win32' ? 'codeburn.cmd' : 'codeburn');
  writeFileSync(script, "require('node:fs').writeFileSync(process.argv[2], process.argv.slice(3).join(' ') + '\\n'); process.exit(4);\n");
  writeFileSync(bin, process.platform === 'win32'
    ? `@echo off\r\n"${process.execPath}" "${script}" "${argsFile}" %*\r\n`
    : `#!/bin/sh\n"${process.execPath}" "${script}" "${argsFile}" "$@"\n`);
  chmodSync(bin, 0o755);
  assert.equal(runStreaming(bin, ['sync', 'push', '--since', '7d', '--attribution']), 4);
  assert.equal(readFileSync(argsFile, 'utf8').trim(), 'sync push --since 7d --attribution');
  assert.equal(runStreaming(join(dir, 'nope'), []), 127);
});

test('platform shim: a .cmd/shell launcher runs with each argv value intact', () => {
  const dir = mkdtempSync(join(tmpdir(), 'prism-cmd-shim-'));
  const out = join(dir, 'args.json');
  const script = join(dir, 'echo-args.cjs');
  const win = process.platform === 'win32';
  const shim = join(dir, win ? 'echo args.cmd' : 'echo-args');
  writeFileSync(script, "require('node:fs').writeFileSync(process.argv[2], JSON.stringify(process.argv.slice(3)));\n");
  writeFileSync(shim, win
    ? `@echo off\r\n"${process.execPath}" "${script}" "${out}" %*\r\n`
    : `#!/bin/sh\nexec "${process.execPath}" "${script}" "${out}" "$@"\n`);
  chmodSync(shim, 0o755);
  const args = ['hello world', 'a&b', '100%', '%PATH%', '!PATH!', 'say "hi"', 'x^y', '(z)'];
  const r = run(shim, args);
  assert.equal(r.ok, true, r.stderr);
  assert.deepEqual(JSON.parse(readFileSync(out, 'utf8')), args);

  const ver = join(dir, win ? 'version.cmd' : 'version');
  writeFileSync(ver, win ? '@echo off\r\necho 1.2.3\r\n' : '#!/bin/sh\necho 1.2.3\n');
  chmodSync(ver, 0o755);
  assert.equal(toolVersion(ver), '1.2.3');
});
