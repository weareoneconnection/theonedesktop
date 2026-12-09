'use strict';

/**
 * Pack an opened workspace folder into a gzip-tar for a OneHack security audit.
 *
 * OneHack never clones or fetches code; a delegated audit scans only what TheOne
 * ships it over the signed channel. This builds that shipment, on the one machine
 * that actually has the folder — the person's own computer — reading only inside a
 * folder they opened in TheOne (the caller gates that with `isInside`).
 *
 * The allowlist, ignore list and caps mirror OneHack's own `sources.py` so what we
 * send is exactly what it will read: allowlisted text source, no symlinks, no
 * binaries, bounded per file and in total. Anything else is skipped and counted,
 * so the resulting coverage gap stays visible rather than silent. The archive is a
 * minimal POSIX ustar (readable by Python's tarfile) gzipped in memory.
 */

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

// Kept in lockstep with onehack/sources.py.
const INCLUDED_SUFFIXES = new Set([
  '.py', '.js', '.jsx', '.ts', '.tsx', '.json', '.yaml', '.yml', '.toml',
  '.env', '.txt', '.sh', '.mjs', '.cjs', '.mts', '.cts',
]);
const INCLUDED_NAMES = new Set([
  'Dockerfile', 'docker-compose.yml', 'docker-compose.yaml', 'requirements.txt', '.env.example',
]);
const IGNORED_PARTS = new Set([
  '.git', 'node_modules', '.next', 'dist', 'build', '.venv', 'venv', '__pycache__', '.cache', 'coverage', 'data',
]);

const DEFAULTS = {
  maxFiles: 3000,
  maxFileBytes: 512 * 1024,
  maxTotalBytes: 24 * 1024 * 1024, // uncompressed; gzip + OneHack's own 16 MiB compressed cap bound the wire
};

function supported(name) {
  const dot = name.lastIndexOf('.');
  const suffix = dot > 0 ? name.slice(dot).toLowerCase() : '';
  return INCLUDED_SUFFIXES.has(suffix) || INCLUDED_NAMES.has(name);
}

/** Collect allowlisted, in-cap, text files under `root` as {relPath, data}. Returns the set plus skip counts. */
function collect(root, caps) {
  const resolvedRoot = fs.realpathSync(root);
  const files = [];
  const skipped = {};
  let total = 0;
  const skip = (reason) => { skipped[reason] = (skipped[reason] || 0) + 1; };

  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      skip('unreadable_dir');
      return;
    }
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const abs = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) { skip('symlink'); continue; }
      if (entry.isDirectory()) {
        if (IGNORED_PARTS.has(entry.name)) { skip('ignored_directory'); continue; }
        walk(abs);
        continue;
      }
      if (!entry.isFile()) { skip('special'); continue; }
      if (!supported(entry.name)) { skip('unsupported_type'); continue; }
      let stat;
      try {
        stat = fs.lstatSync(abs);
      } catch {
        skip('unreadable'); continue;
      }
      if (stat.isSymbolicLink()) { skip('symlink'); continue; }
      if (stat.size > caps.maxFileBytes) { skip('oversize'); continue; }
      if (files.length >= caps.maxFiles) { skip('file_count_cap'); continue; }
      if (total + stat.size > caps.maxTotalBytes) { skip('total_cap'); continue; }
      let data;
      try {
        data = fs.readFileSync(abs);
      } catch {
        skip('unreadable'); continue;
      }
      if (data.includes(0)) { skip('binary'); continue; }
      try {
        // Reject anything that is not valid UTF-8, matching OneHack's read.
        if (Buffer.from(data.toString('utf8'), 'utf8').length !== data.length) { skip('undecodable'); continue; }
      } catch {
        skip('undecodable'); continue;
      }
      const relPath = path.relative(resolvedRoot, abs).split(path.sep).join('/');
      files.push({ relPath, data });
      total += data.length;
    }
  };

  walk(resolvedRoot);
  return { files, skipped, total };
}

function octal(value, width) {
  // ustar numeric field: zero-padded octal, width-1 digits then a NUL.
  return value.toString(8).padStart(width - 1, '0').slice(-(width - 1)) + '\0';
}

/** One 512-byte POSIX ustar header. Splits long names into name/prefix; returns null if even that will not fit. */
function ustarHeader(relPath, size) {
  let name = relPath;
  let prefix = '';
  if (Buffer.byteLength(name) > 100) {
    const cut = relPath.lastIndexOf('/', relPath.length - 1);
    // Find a split where the tail fits name[100] and the head fits prefix[155].
    let idx = cut;
    while (idx > 0 && Buffer.byteLength(relPath.slice(idx + 1)) > 100) {
      idx = relPath.lastIndexOf('/', idx - 1);
    }
    if (idx <= 0) return null;
    prefix = relPath.slice(0, idx);
    name = relPath.slice(idx + 1);
    if (Buffer.byteLength(name) > 100 || Buffer.byteLength(prefix) > 155) return null;
  }
  const header = Buffer.alloc(512);
  header.write(name, 0, 'utf8');
  header.write('0000644\0', 100, 'ascii');       // mode 0644
  header.write('0000000\0', 108, 'ascii');       // uid 0
  header.write('0000000\0', 116, 'ascii');       // gid 0
  header.write(octal(size, 12), 124, 'ascii');   // size
  header.write(octal(0, 12), 136, 'ascii');      // mtime 0 (deterministic)
  header.write('        ', 148, 'ascii');        // checksum placeholder (spaces)
  header.write('0', 156, 'ascii');               // typeflag: regular file
  header.write('ustar\0', 257, 'ascii');         // magic
  header.write('00', 263, 'ascii');              // version
  if (prefix) header.write(prefix, 345, 'utf8');
  let sum = 0;
  for (let i = 0; i < 512; i += 1) sum += header[i];
  header.write(sum.toString(8).padStart(6, '0').slice(-6) + '\0 ', 148, 'ascii'); // 6 octal digits, NUL, space
  return header;
}

/** Build the gzipped ustar tar for an opened workspace. Throws if nothing scannable is found. */
function buildSourceArchive(root, options = {}) {
  const caps = { ...DEFAULTS, ...options };
  const { files, skipped, total } = collect(root, caps);
  if (!files.length) {
    const error = new Error('No scannable source files were found in this folder.');
    error.code = 'empty_archive';
    throw error;
  }
  const blocks = [];
  let storedFiles = 0;
  let totalBytes = 0;
  const skippedCounts = { ...skipped };
  for (const file of files) {
    const header = ustarHeader(file.relPath, file.data.length);
    if (!header) { skippedCounts.path_too_long = (skippedCounts.path_too_long || 0) + 1; continue; }
    blocks.push(header, file.data);
    const pad = (512 - (file.data.length % 512)) % 512;
    if (pad) blocks.push(Buffer.alloc(pad));
    storedFiles += 1;
    totalBytes += file.data.length;
  }
  if (!storedFiles) {
    const error = new Error('No scannable source files were found in this folder.');
    error.code = 'empty_archive';
    throw error;
  }
  blocks.push(Buffer.alloc(1024)); // two zero blocks end the archive
  const tar = Buffer.concat(blocks);
  const gzip = zlib.gzipSync(tar, { level: 9 });
  return {
    buffer: gzip,
    storedFiles,
    skippedFiles: Object.values(skippedCounts).reduce((a, b) => a + b, 0),
    skipped: skippedCounts,
    totalBytes,
  };
}

module.exports = { buildSourceArchive, INCLUDED_SUFFIXES, INCLUDED_NAMES, IGNORED_PARTS, DEFAULTS };
