'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');

const { buildSourceArchive } = require('../src/source-archive');
const { localAgentCall } = require('../src/policy');

function tmpRepo(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-'));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  return root;
}

/** Parse a gzip ustar tar into { relPath: utf8-content }, verifying magic + checksum. */
function readArchive(gzip) {
  const tar = zlib.gunzipSync(gzip);
  const out = {};
  for (let offset = 0; offset + 512 <= tar.length; ) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) break; // end-of-archive
    assert.equal(header.subarray(257, 262).toString('ascii'), 'ustar', 'ustar magic');
    let stored = 0;
    for (let i = 0; i < 512; i += 1) stored += i >= 148 && i < 156 ? 32 : header[i]; // checksum field counts as spaces
    const recorded = parseInt(header.subarray(148, 154).toString('ascii').trim(), 8);
    assert.equal(recorded, stored, 'checksum matches');
    const name = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    const prefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');
    const relPath = prefix ? `${prefix}/${name}` : name;
    const size = parseInt(header.subarray(124, 136).toString('ascii').trim(), 8);
    const start = offset + 512;
    out[relPath] = tar.subarray(start, start + size).toString('utf8');
    offset = start + Math.ceil(size / 512) * 512;
  }
  return out;
}

test('packs only allowlisted source and skips the rest, visibly', () => {
  const root = tmpRepo({
    'app.py': "import flask\nx = eval(flask.request.args['q'])\n",
    'web/index.ts': 'export const a = 1;\n',
    'logo.png': Buffer.from([0x89, 0x50, 0x4e, 0x47]),              // unsupported type
    'node_modules/dep/index.js': 'module.exports = 1;\n',          // ignored directory
    'bin.py': Buffer.from([0x41, 0x00, 0x42]),                     // binary (NUL)
    'bad.py': Buffer.from([0xff, 0xfe, 0xfa]),                     // undecodable utf-8
  });
  const archive = buildSourceArchive(root);
  const files = readArchive(archive.buffer);
  assert.deepEqual(Object.keys(files).sort(), ['app.py', 'web/index.ts']);
  assert.equal(files['app.py'], "import flask\nx = eval(flask.request.args['q'])\n");
  assert.equal(archive.storedFiles, 2);
  assert.equal(archive.skipped.unsupported_type, 1);
  assert.equal(archive.skipped.ignored_directory, 1);
  assert.equal(archive.skipped.binary, 1);
  assert.equal(archive.skipped.undecodable, 1);
  fs.rmSync(root, { recursive: true, force: true });
});

test('symlinks are skipped, never followed', () => {
  const root = tmpRepo({ 'app.py': 'x = 1\n' });
  try {
    fs.symlinkSync('/etc/passwd', path.join(root, 'link.py'));
  } catch {
    fs.rmSync(root, { recursive: true, force: true });
    return; // platform without symlink permission: nothing to assert
  }
  const archive = buildSourceArchive(root);
  const files = readArchive(archive.buffer);
  assert.deepEqual(Object.keys(files), ['app.py']);
  assert.equal(archive.skipped.symlink, 1);
  fs.rmSync(root, { recursive: true, force: true });
});

test('per-file and total caps bound the archive', () => {
  const root = tmpRepo({ 'small.py': 'x = 1\n', 'big.py': 'a'.repeat(4096) });
  const capped = buildSourceArchive(root, { maxFileBytes: 1024 });
  assert.deepEqual(Object.keys(readArchive(capped.buffer)), ['small.py']);
  assert.equal(capped.skipped.oversize, 1);

  const total = buildSourceArchive(tmpRepo({ 'a.py': 'a'.repeat(900), 'b.py': 'b'.repeat(900) }),
    { maxFileBytes: 4096, maxTotalBytes: 1200 });
  assert.equal(total.storedFiles, 1);
  assert.equal(total.skipped.total_cap, 1);
});

test('a folder with no scannable source throws a typed error', () => {
  const root = tmpRepo({ 'readme.md': '# hi\n', 'logo.png': Buffer.from([1, 2, 3]) });
  assert.throws(() => buildSourceArchive(root), (error) => error.code === 'empty_archive');
  fs.rmSync(root, { recursive: true, force: true });
});

test('deeply nested paths still round-trip through the ustar prefix split', () => {
  const deep = `${'nested/'.repeat(14)}file.py`; // > 100 bytes total, needs name/prefix split
  const root = tmpRepo({ [deep]: 'x = 1\n' });
  const files = readArchive(buildSourceArchive(root).buffer);
  assert.deepEqual(Object.keys(files), [deep]);
  fs.rmSync(root, { recursive: true, force: true });
});

test('archiveCall admits only paths inside an opened folder', () => {
  const picked = ['/Users/me/repo'];
  const ok = localAgentCall({ action: 'files.archive', input: { workspacePath: '/Users/me/repo/sub' } }, picked, null, null);
  assert.deepEqual(ok, { action: 'files.archive', input: { root: '/Users/me/repo' } });
  assert.throws(() => localAgentCall({ action: 'files.archive', input: { workspacePath: '/etc' } }, picked, null, null),
    /not inside a folder opened in TheOne/);
  assert.throws(() => localAgentCall({ action: 'files.archive', input: { workspacePath: 'relative/path' } }, picked, null, null),
    /absolute path of an opened folder/);
});
