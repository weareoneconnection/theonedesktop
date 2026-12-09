'use strict';

/**
 * OneAI models for local coding, paid by the signed-in TheOne account.
 *
 * The page asks TheOne for a short-lived token and hands it here; this writes
 * it to a file only this user can read, and the runtime reads that file on
 * every model call (ONEAI_ACCESS_FILE). No OneAI key is ever on this computer.
 *
 * The token goes back only to the TheOne deployment that issued it: the base
 * URL must be the calling page's own origin, so a page cannot point the
 * runtime's model calls (and the conversation in them) anywhere else.
 */
const fs = require('node:fs');
const path = require('node:path');

const ACCESS_PATH = '/api/theone/oneai';
const TOKEN = /^toai1\.[A-Za-z0-9_-]{10,2000}\.[A-Za-z0-9_-]{20,200}$/;

function oneAIAccessFile(dataDir) {
  return path.join(dataDir, 'oneai-access.json');
}

/** The access to save, or an Error saying why it is refused. */
function validateOneAIAccess(access, senderUrl, now = Date.now()) {
  if (!access || typeof access !== 'object') return new Error('OneAI access must be an object.');
  let sender;
  let base;
  try {
    sender = new URL(String(senderUrl || ''));
    base = new URL(String(access.baseUrl || ''));
  } catch {
    return new Error('OneAI access needs a valid base URL.');
  }
  if (base.origin !== sender.origin || base.pathname.replace(/\/+$/, '') !== ACCESS_PATH || base.search || base.hash) {
    return new Error('OneAI access must point at the TheOne page that issued it.');
  }
  if (base.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(base.hostname)) {
    return new Error('OneAI access must use HTTPS.');
  }
  const token = String(access.token || '');
  if (!TOKEN.test(token)) return new Error('That is not a TheOne OneAI access token.');
  const expires = Date.parse(String(access.expiresAt || ''));
  if (!Number.isFinite(expires) || expires <= now) return new Error('That OneAI access has already expired.');
  return { baseUrl: `${base.origin}${ACCESS_PATH}`, token, expiresAt: new Date(expires).toISOString() };
}

function writeOneAIAccess(dataDir, access) {
  const file = oneAIAccessFile(dataDir);
  fs.mkdirSync(dataDir, { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(access), { mode: 0o600 });
  fs.renameSync(temporary, file);
  return file;
}

function clearOneAIAccess(dataDir) {
  try { fs.unlinkSync(oneAIAccessFile(dataDir)); } catch { /* already gone */ }
}

module.exports = { ACCESS_PATH, clearOneAIAccess, oneAIAccessFile, validateOneAIAccess, writeOneAIAccess };
