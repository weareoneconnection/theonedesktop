'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { clearOneAIAccess, oneAIAccessFile, validateOneAIAccess, writeOneAIAccess } = require('../src/oneai-access');
const { bridgeContract } = require('../src/bridge-contract');

const token = `toai1.${'a'.repeat(40)}.${'b'.repeat(43)}`;
const later = new Date(Date.now() + 3_600_000).toISOString();

test('OneAI access goes only back to the page that issued it', () => {
  const page = 'https://www.the1os.io/os?x=1';
  assert.deepEqual(validateOneAIAccess({ baseUrl: 'https://www.the1os.io/api/theone/oneai/', token, expiresAt: later }, page),
    { baseUrl: 'https://www.the1os.io/api/theone/oneai', token, expiresAt: later });
  for (const baseUrl of ['https://evil.example/api/theone/oneai', 'https://www.the1os.io/api/other', 'http://www.the1os.io/api/theone/oneai', 'https://www.the1os.io/api/theone/oneai?x=1']) {
    assert.ok(validateOneAIAccess({ baseUrl, token, expiresAt: later }, page) instanceof Error, baseUrl);
  }
  assert.ok(validateOneAIAccess({ baseUrl: 'http://localhost:3000/api/theone/oneai', token, expiresAt: later }, 'http://localhost:3000/os') .token);
});

test('only a TheOne token that has not expired is kept', () => {
  const page = 'https://www.the1os.io/os';
  const base = 'https://www.the1os.io/api/theone/oneai';
  assert.ok(validateOneAIAccess({ baseUrl: base, token: 'sk-live-123', expiresAt: later }, page) instanceof Error);
  assert.ok(validateOneAIAccess({ baseUrl: base, token, expiresAt: new Date(Date.now() - 1).toISOString() }, page) instanceof Error);
  assert.ok(validateOneAIAccess(null, page) instanceof Error);
});

test('the token file is owner-only and removed on sign-out', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oneai-access-'));
  const file = writeOneAIAccess(dir, { baseUrl: 'https://www.the1os.io/api/theone/oneai', token, expiresAt: later });
  assert.equal(file, oneAIAccessFile(dir));
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).token, token);
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  clearOneAIAccess(dir);
  assert.equal(fs.existsSync(file), false);
  clearOneAIAccess(dir);
});

test('the bridge advertises OneAI on the account', () => {
  assert.ok(bridgeContract(null).capabilities.includes('oneaiLocalV1'));
});
