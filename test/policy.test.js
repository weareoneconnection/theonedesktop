'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const policy = require('../src/policy');

test('only TheOne origins get the bridge', () => {
  const env = {};
  assert.equal(policy.isAllowedOrigin('https://www.the1os.io/os?task=1', env), true);
  assert.equal(policy.isAllowedOrigin('https://theone-eta.vercel.app/os?task=1', env), true);
  assert.equal(policy.isAllowedOrigin('https://evil.example/os', env), false);
  assert.equal(policy.isAllowedOrigin('https://theone-eta.vercel.app.evil.example/', env), false);
  assert.equal(policy.isAllowedOrigin('file:///etc/passwd', env), false);
  assert.equal(policy.isAllowedOrigin('http://localhost:3017/os', env), false);
  assert.equal(policy.isAllowedOrigin('http://localhost:3017/os', { THEONE_DESKTOP_URL: 'http://localhost:3017/os' }), true);
});

test('deep links map to TheOne views and nothing else', () => {
  assert.equal(policy.deepLinkPath('theone://task/abc_123'), '/os?task=abc_123');
  assert.equal(policy.deepLinkPath('theone://code/new'), '/os?code=new');
  assert.equal(policy.deepLinkPath('theone://task/..%2F..%2Fetc'), '/os');
  assert.equal(policy.deepLinkPath('https://www.the1os.io'), null);
});

test('local task ids round-trip and reject anything else', () => {
  assert.equal(policy.fromLocalId(policy.toLocalId('Ab12_cd')), 'Ab12_cd');
  assert.throws(() => policy.fromLocalId('local:../../x'), /invalid/);
});

test('a local task must target a folder the person opened', () => {
  const picked = ['/Users/me/code/app'];
  const input = policy.buildLocalTaskInput({ objective: 'fix the failing login test', workspacePath: '/Users/me/code/app', isolate: true, attempts: 2, verify: 'npm test' }, picked);
  assert.deepEqual(input, { objective: 'fix the failing login test', workspacePath: '/Users/me/code/app', isolate: true, attempts: 2, verify: 'npm test' });
  assert.throws(() => policy.buildLocalTaskInput({ objective: 'read my keys please', workspacePath: '/Users/me/.ssh' }, picked), /not opened/);
  assert.throws(() => policy.buildLocalTaskInput({ objective: 'escape the folder', workspacePath: '/Users/me/code/app/../../.ssh' }, picked), /not opened/);
  assert.throws(() => policy.buildLocalTaskInput({ objective: 'two tries in place', workspacePath: '/Users/me/code/app', attempts: 2 }, picked), /copy/);
  assert.equal(policy.buildLocalTaskInput({ objective: 'fix it in my folder', workspacePath: '/Users/me/code/app', inPlace: true }, picked).inPlace, true);
  assert.equal(policy.buildLocalTaskInput({ objective: 'fix it on a copy', workspacePath: '/Users/me/code/app', inPlace: true, isolate: true }, picked).inPlace, undefined);
});

test('a local task keeps its worktree when the app asks, for a thread to continue in', () => {
  // The app always sends keepWorkspace: true. Dropped here, every follow-up
  // in a local thread got a fresh checkout instead of continuing in the same
  // copy — this input is what carries that intent to the runtime.
  const picked = ['/Users/me/code/app'];
  const base = { objective: 'fix the failing login test', workspacePath: '/Users/me/code/app', keepWorkspace: true };
  assert.equal(policy.buildLocalTaskInput(base, picked).keepWorkspace, true);
  assert.equal(policy.buildLocalTaskInput({ ...base, analyze: true }, picked).keepWorkspace, true);
  assert.equal('keepWorkspace' in policy.buildLocalTaskInput({ objective: base.objective, workspacePath: base.workspacePath }, picked), false);
});

test('compact task keeps what the task view shows and marks the id local', () => {
  const task = policy.compactTask({ id: 'T1abc', status: 'success', logs: ['a'], steps: [{ stepId: 's', action: 'code.patch.apply', status: 'success', output: { verifyPassed: true, keptAttempt: 2, attempts: [{ attempt: 1 }], diff: '+x' } }] });
  assert.equal(task.id, 'local:T1abc');
  assert.equal(task.steps[0].output.verifyPassed, true);
  assert.equal(task.steps[0].output.keptAttempt, 2);
});

test('compact task preserves bounded structured lifecycle and verification evidence', () => {
  const task = policy.compactTask({
    id: 'T2abc', status: 'failed', logs: [],
    createdAt: '2026-11-13T10:00:00.000Z',
    startedAt: '2026-11-13T10:00:01.000Z',
    completedAt: '2026-11-13T10:05:00.000Z',
    steps: [{
      stepId: 's', action: 'code.patch.apply', status: 'failed',
      startedAt: '2026-11-13T10:00:01.000Z', finishedAt: '2026-11-13T10:05:00.000Z',
      output: {
        schemaVersion: 'theone.code_execution_result.v2', taskId: 'T2abc', taskMode: 'change',
        lifecycleStatus: 'completed_unverified', verified: false,
        verification: {
          status: 'insufficient', agentVerified: true, explicitVerifyPassed: true,
          automaticVerifyPassed: null, acceptancePassed: null, gap: 'no_git_no_check', noGit: true,
          acceptanceReason: 'capability_gap', acceptanceSummary: 'acceptance_contract_has_no_runtime_command',
          acceptanceAssurance: 'runtime_checks',
          secret: 'drop me',
        },
        failureClass: null, retryable: true, nextAction: 'run_verification_and_resume',
        changedFiles: [{ path: 'src/a.ts', changed: true, secret: 'drop me' }], diffStat: '1 file changed',
        acceptancePassed: null, acceptanceReason: 'capability_gap',
        acceptanceSummary: 'acceptance_contract_has_no_runtime_command', acceptanceAssurance: 'runtime_checks',
      },
    }],
  });

  assert.equal(task.status, 'failed');
  assert.equal(task.createdAt, '2026-11-13T10:00:00.000Z');
  assert.equal(task.startedAt, '2026-11-13T10:00:01.000Z');
  assert.equal(task.completedAt, '2026-11-13T10:05:00.000Z');
  assert.equal('updatedAt' in task, false);
  assert.equal(task.steps[0].startedAt, '2026-11-13T10:00:01.000Z');
  assert.equal(task.steps[0].finishedAt, '2026-11-13T10:05:00.000Z');
  assert.deepEqual(task.steps[0].output.verification, {
    status: 'insufficient', agentVerified: true, explicitVerifyPassed: true,
    automaticVerifyPassed: null, acceptancePassed: null, gap: 'no_git_no_check', noGit: true,
    acceptanceReason: 'capability_gap', acceptanceSummary: 'acceptance_contract_has_no_runtime_command',
    acceptanceAssurance: 'runtime_checks',
  });
  assert.equal(task.steps[0].output.verification.secret, undefined);
  assert.equal(task.steps[0].output.lifecycleStatus, 'completed_unverified');
  assert.equal(task.steps[0].output.retryable, true);
  assert.deepEqual(task.steps[0].output.changedFiles, [{ path: 'src/a.ts', changed: true }]);
  assert.equal(task.steps[0].output.acceptanceAssurance, 'runtime_checks');
});

test('compact task fails closed on an unknown verification status', () => {
  const task = policy.compactTask({
    id: 'T3abc', status: 'completed', logs: [],
    steps: [{ stepId: 's', action: 'code.patch.apply', status: 'completed', output: {
      verification: { status: 'trust_me', secret: 'drop me' },
    } }],
  });
  assert.equal(task.steps[0].output.verification.status, 'not_run');
  assert.equal(task.steps[0].output.verification.secret, undefined);
});

test('compact task preserves bounded v2 identity, cost, preview and Provider failure evidence', () => {
  const digest = `sha256:${'a'.repeat(64)}`;
  const task = policy.compactTask({
    id: 'T4abc', status: 'failed', logs: [],
    steps: [{ stepId: 's', action: 'code.patch.apply', status: 'failed', output: {
      schemaVersion: 'theone.code_execution_result.v2', taskId: 'T4abc', taskMode: 'change',
      lifecycleStatus: 'failed', verified: false, changedFiles: [],
      diffDigest: null, resultDigest: digest, autoVerifyPassed: false,
      workUnitId: 'code:T4abc', parentTaskId: 'local:parent', continuedFromTaskId: 'local:prior',
      requestedEngine: 'theone', actualEngine: 'theone', requestedModel: 'oneai:gpt', actualModel: null,
      routeStatus: 'MATCH', routeMismatch: false,
      totalCostUsd: 0.25, costKnown: true, budgetUsd: 2, budgetRemainingUsd: 1.75,
      finalFailureReason: 'timeout',
      attempts: [{ attempt: 1, engine: 'theone', model: 'oneai:gpt', status: 'error', timedOut: true }],
      preview: { url: 'http://127.0.0.1:3000', command: 'npm run dev', before: { ok: false, error: 'not ready', at: 'now' }, after: null },
      providerReceipt: {
        provider: 'oneai', requestedChannel: 'oneai', resolvedChannel: 'oneai', actualChannel: 'oneai',
        gatewayRequestId: 'gw_1', requestedModel: 'oneai:gpt', retryCount: 0, timeoutMs: 600000,
        providerEndpoint: 'https://user:secret@api.example/v1?api_key=secret#fragment',
        timedOut: true, cancelled: false, billingStatus: 'unknown',
        rawUsage: {
          input_tokens: 12,
          output_tokens: 3,
          input_tokens_details: { cached_tokens: 7, output_text: 'must not pass' },
          output_text: 'secret completion'.repeat(1000),
          input_prompt: 'secret prompt'.repeat(1000),
          arbitrary_token_secret: 'must not pass',
          output_items: Array(100).fill('must not pass'),
        },
        mappedUsage: { inputTokens: 5, outputTokens: 3, cacheReadInputTokens: 7, output_text: 'drop me' },
        failure: {
          kind: 'timeout', source: 'gateway', provider: 'oneai', retryable: true,
          statusCode: 408, code: 'deadline', message: 'request timed out', requestId: 'req_1', retryAfterMs: null,
          secret: 'drop me',
        },
        secret: 'drop me too',
      },
    } }],
  });
  const output = task.steps[0].output;
  assert.equal(output.resultDigest, digest);
  assert.equal(output.workUnitId, 'code:T4abc');
  assert.equal(output.parentTaskId, 'local:parent');
  assert.equal(output.autoVerifyPassed, false);
  assert.equal(output.totalCostUsd, 0.25);
  assert.equal(output.budgetRemainingUsd, 1.75);
  assert.equal(output.finalFailureReason, 'timeout');
  assert.equal(output.attempts[0].timedOut, true);
  assert.equal(output.preview.url, 'http://127.0.0.1:3000');
  assert.deepEqual(output.providerReceipt.failure, {
    kind: 'timeout', source: 'gateway', provider: 'oneai', retryable: true,
    statusCode: 408, code: 'deadline', message: 'request timed out', requestId: 'req_1', retryAfterMs: null,
  });
  assert.equal(output.providerReceipt.requestedChannel, 'oneai');
  assert.equal(output.providerReceipt.providerEndpoint, 'https://api.example/v1');
  assert.deepEqual(output.providerReceipt.rawUsage, {
    input_tokens: 12,
    output_tokens: 3,
    input_tokens_details: { cached_tokens: 7 },
  });
  assert.deepEqual(output.providerReceipt.mappedUsage, { inputTokens: 5, outputTokens: 3, cacheReadInputTokens: 7 });
  assert.equal(output.providerReceipt.secret, undefined);
  assert.equal(output.providerReceipt.failure.secret, undefined);
});

test('PATH merges the login shell first, without duplicates', () => {
  assert.equal(policy.mergePath('/opt/homebrew/bin:/usr/bin', '/usr/bin:/bin', policy.FALLBACK_PATH).split(':')[0], '/opt/homebrew/bin');
  assert.equal(new Set(policy.mergePath('/a:/a', '/a').split(':')).size, 1);
});

test('API key shape', () => {
  assert.equal(policy.looksLikeAnthropicKey('sk-ant-api03-abcdefghijklmnopqrstuvwxyz'), true);
  assert.equal(policy.looksLikeAnthropicKey('hello'), false);
});

test('sends a sign-in start to the browser and keeps where to come back to', () => {
  const env = {};
  assert.equal(policy.signInStart('https://www.the1os.io/api/auth/github?returnTo=%2Fos%3Ftask%3Dabc', env), '/os?task=abc');
  assert.equal(policy.signInStart('https://www.the1os.io/api/auth/github', env), '/os');
  assert.equal(policy.signInStart('https://www.the1os.io/api/auth/github?returnTo=https://evil.example', env), '/os');
  assert.equal(policy.signInStart('https://www.the1os.io/api/auth/github/callback?code=x', env), null);
  assert.equal(policy.signInStart('https://theone-eta.vercel.app/api/auth/github', env), '/os');
  assert.equal(policy.signInStart('https://evil.example/api/auth/github', env), null);
  assert.equal(policy.signInStart('https://github.com/login', env), null);
});

test('reads only a well-formed theone://auth code', () => {
  const code = 'a'.repeat(43);
  assert.equal(policy.authLinkCode(`theone://auth?code=${code}&returnTo=%2Fos`), code);
  assert.equal(policy.authLinkCode('theone://auth?code=short'), null);
  assert.equal(policy.authLinkCode(`theone://task?code=${code}`), null);
  assert.equal(policy.authLinkCode(`https://auth?code=${code}`), null);
  assert.equal(policy.deepLinkPath(`theone://auth?code=${code}`), null);
});

test('the challenge is the SHA-256 of a verifier that stays in the app', () => {
  const crypto = require('node:crypto');
  const { verifier, challenge } = policy.signInPair();
  assert.match(verifier, /^[A-Za-z0-9_-]{43}$/);
  assert.match(challenge, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(challenge, crypto.createHash('sha256').update(verifier).digest('base64url'));
  assert.notEqual(policy.signInPair().verifier, verifier);
});

test('updates run only in the packaged app and can be switched off', () => {
  const { updatesEnabled } = require('../src/policy');
  assert.equal(updatesEnabled({ isPackaged: false, env: {} }), false);
  assert.equal(updatesEnabled({ isPackaged: true, env: {} }), true);
  assert.equal(updatesEnabled({ isPackaged: true, env: { THEONE_DESKTOP_DISABLE_UPDATES: '1' } }), false);
});

test('the update menu item follows the updater', () => {
  const { updateMenuItem } = require('../src/policy');
  assert.deepEqual(updateMenuItem({ status: 'ready', version: '0.3.0' }), { label: '重启以更新到 0.3.0', action: 'install', enabled: true });
  assert.equal(updateMenuItem({ status: 'downloading', version: '0.3.0', progress: 42 }).label, '正在下载 0.3.0（42%）');
  assert.equal(updateMenuItem({ status: 'idle' }).action, 'check');
  assert.equal(updateMenuItem({ status: 'error' }).action, 'check');
  assert.equal(updateMenuItem({ status: 'disabled' }).enabled, false);
});

test('an analysis task asks the runtime for a report, not a change', () => {
  const { buildLocalTaskInput } = require('../src/policy');
  const picked = ['/Users/me/app'];
  assert.deepEqual(
    buildLocalTaskInput({ objective: '分析如何升级此代码', workspacePath: '/Users/me/app', analyze: true, attempts: 3, isolate: true, verify: 'npm test' }, picked),
    { objective: '分析如何升级此代码', workspacePath: '/Users/me/app', analyze: true },
  );
  // A folder the person never opened is still refused.
  assert.throws(() => buildLocalTaskInput({ objective: '分析这个目录的结构', workspacePath: '/etc', analyze: true }, picked));
});

test('a local task preserves TheOne\'s explicit automatic verification choice', () => {
  const { buildLocalTaskInput } = require('../src/policy');
  const picked = ['/Users/me/app'];
  assert.equal(buildLocalTaskInput({
    objective: '修复登录回归并运行仓库检查', workspacePath: '/Users/me/app', autoVerify: true,
  }, picked).autoVerify, true);
  assert.equal(buildLocalTaskInput({
    objective: '只分析登录流程和测试覆盖', workspacePath: '/Users/me/app', analyze: true, autoVerify: false,
  }, picked).autoVerify, false);
});

test('checks a note sent to a running task', () => {
  const { steeringMessage } = require('../src/policy');
  assert.equal(steeringMessage('  别装依赖了  '), '别装依赖了');
  assert.throws(() => steeringMessage('   '));
  assert.throws(() => steeringMessage('x'.repeat(2001)));
});

test('an engine choice reaches the runtime, and the default does not', () => {
  const picked = policy.buildLocalTaskInput({ objective: '修复分页测试的边界问题', workspacePath: '/tmp/repo', engine: 'codex' }, ['/tmp/repo']);
  assert.equal(picked.engine, 'codex');
  const builtIn = policy.buildLocalTaskInput({ objective: '修复分页测试的边界问题', workspacePath: '/tmp/repo', engine: 'theone' }, ['/tmp/repo']);
  assert.ok(!('engine' in builtIn));
  // An analysis task keeps its engine too.
  const analysis = policy.buildLocalTaskInput({ objective: '分析构建流程', workspacePath: '/tmp/repo', analyze: true, engine: 'claude' }, ['/tmp/repo']);
  assert.deepEqual(analysis, { objective: '分析构建流程', workspacePath: '/tmp/repo', engine: 'claude', analyze: true });
});

test('a short Chinese objective is a whole instruction', () => {
  // Eight characters is two English words; "修复分页测试" is already clear.
  assert.equal(policy.objectiveTooShort('修复分页测试'), false);
  assert.equal(policy.objectiveTooShort('fix it'), true);
  assert.equal(policy.objectiveTooShort('   '), true);
  assert.doesNotThrow(() => policy.buildLocalTaskInput({ objective: '修复分页测试', workspacePath: '/tmp/repo' }, ['/tmp/repo']));
});

test('an engine that is not ready gets the one action that would fix it', () => {
  assert.deepEqual(policy.engineAction({ engine: 'codex', ready: true }), { engine: 'codex', action: 'none' });
  assert.deepEqual(
    policy.engineAction({ engine: 'codex', ready: false, detail: '已安装，但还没登录：在终端运行 codex login' }),
    { engine: 'codex', action: 'login' },
  );
  assert.deepEqual(
    policy.engineAction({ engine: 'codex', ready: false, detail: '未找到 Codex CLI（安装 ChatGPT 桌面版或 npm i -g @openai/codex）' }),
    { engine: 'codex', action: 'install' },
  );
  assert.deepEqual(
    policy.engineAction({ engine: 'claude', ready: false, detail: '已安装，但需要你的 Anthropic API 密钥' }),
    { engine: 'claude', action: 'key' },
  );
});

test('codex login runs the binary this Mac actually has, in a file you can read first', () => {
  const engines = require('../src/engines');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'theone-engines-'));
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'theone-bin-'));
  const binary = path.join(binDir, 'codex');
  fs.writeFileSync(binary, '#!/bin/sh\n', { mode: 0o755 });

  const calls = [];
  const spawnFn = (command, args) => { calls.push([command, args]); return { unref() {} }; };
  const result = engines.startCodexLogin({ dataDir, env: { PATH: binDir }, spawnFn });

  assert.equal(result.binary, binary);
  assert.equal(calls[0][0], '/usr/bin/open');
  assert.deepEqual(calls[0][1], ['-a', 'Terminal', result.script]);
  const script = fs.readFileSync(result.script, 'utf8');
  assert.ok(script.includes(`"${binary}" login`));
  // Nothing is typed on the person's behalf; the script only runs the login.
  assert.ok(!script.includes('--with-api-key'));

  // An explicit override wins over both the PATH and the known locations.
  const override = path.join(binDir, 'codex-beta');
  fs.writeFileSync(override, '#!/bin/sh\n', { mode: 0o755 });
  assert.equal(engines.findCodexBinary({ ONECLAW_CODEX_BIN: override, PATH: binDir }), override);
  // On a Mac that has Codex only inside ChatGPT.app, that copy is found.
  assert.equal(engines.findCodexBinary({ PATH: '/nonexistent' }, [binary]), binary);
  // ChatGPT.app moved its bundled CLI to Resources/codex-cli/bin; the old place is still looked for too.
  assert.ok(engines.CODEX_CANDIDATES.includes('/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex'));
  assert.ok(engines.CODEX_CANDIDATES.includes('/Applications/ChatGPT.app/Contents/Resources/codex'));

  assert.throws(
    () => engines.startCodexLogin({ dataDir, env: { PATH: '/nonexistent' }, spawnFn, candidates: [] }),
    /还没有 Codex/,
  );
});

test('the engines this Mac has are reported by the runtime that would run them', async () => {
  const engines = require('../src/engines');
  const stopped = await engines.listEngines({ state: { status: 'stopped' } });
  assert.deepEqual(stopped.map((item) => item.ready), [false, false, false]);
  assert.ok(stopped[0].detail.includes('运行时'));

  const ready = await engines.listEngines({
    state: { status: 'ready' },
    request: async (method, path) => {
      assert.equal(method, 'GET');
      assert.equal(path, '/v1/code/engines');
      return { engines: [{ engine: 'codex', ready: true, detail: '已就绪' }] };
    },
  });
  assert.deepEqual(ready, [{ engine: 'codex', ready: true, detail: '已就绪' }]);
});

test('files handed to a local run travel with it, within the runtime limits', () => {
  const png = Buffer.from('89504e470d0a1a0a', 'hex').toString('base64');
  const input = policy.buildLocalTaskInput({
    objective: '按这张截图修一下按钮位置',
    workspacePath: '/tmp/repo',
    attachments: [{ name: '错误截图.png', content: `data:image/png;base64,${png}` }],
  }, ['/tmp/repo']);
  assert.equal(input.attachments.length, 1);
  assert.equal(input.attachments[0].name, '错误截图.png');

  // The caps are the runtime's, so the app refuses the same things it would.
  assert.throws(() => policy.localAttachments(Array(7).fill({ name: 'a.png', content: png })), /最多带 6 个/);
  assert.throws(() => policy.localAttachments([{ name: 'a.png' }]), /缺少文件名或内容/);
  assert.throws(() => policy.localAttachments([{ name: 'big.bin', content: 'A'.repeat(12 * 1024 * 1024) }]), /太大/);
  assert.deepEqual(policy.localAttachments(undefined), []);
});

test('a big local task can ask for more turns, within range', () => {
  const input = policy.buildLocalTaskInput({ objective: '升级全部依赖并修好构建', workspacePath: '/tmp/repo', maxTurns: 600 }, ['/tmp/repo']);
  assert.equal(input.maxTurns, 600);
  for (const bad of [5, 1001, 1.5]) {
    assert.throws(() => policy.buildLocalTaskInput({ objective: '升级全部依赖并修好构建', workspacePath: '/tmp/repo', maxTurns: bad }, ['/tmp/repo']), /between 10 and 1,000/);
  }
});

test('a continued local task can carry a large checkpoint', () => {
  const objective = `继续完成升级\n\n${'上一轮进度。'.repeat(2000)}`;
  assert.ok(objective.length > 8000 && objective.length < 32000);
  assert.equal(policy.buildLocalTaskInput({ objective, workspacePath: '/tmp/repo' }, ['/tmp/repo']).objective, objective);
  assert.throws(() => policy.buildLocalTaskInput({ objective: 'x'.repeat(32001), workspacePath: '/tmp/repo' }, ['/tmp/repo']), /32,000/);
});

test('a local task can name the Claude model it runs on', () => {
  const picked = ['/Users/me/code/app'];
  const base = { objective: 'fix the failing login test', workspacePath: '/Users/me/code/app' };
  assert.equal(policy.buildLocalTaskInput({ ...base, model: 'claude-opus-5' }, picked).model, 'claude-opus-5');
  assert.equal(policy.buildLocalTaskInput({ ...base, engine: 'claude', model: 'claude-fable-5-1' }, picked).model, 'claude-fable-5-1');
  assert.equal(policy.buildLocalTaskInput({ ...base, analyze: true, model: 'claude-opus-5' }, picked).model, 'claude-opus-5');
  // Empty means the engine default: nothing is sent.
  assert.equal('model' in policy.buildLocalTaskInput({ ...base, model: '' }, picked), false);
  // Codex runs OpenAI models; a Claude model is dropped rather than passed on.
  assert.equal('model' in policy.buildLocalTaskInput({ ...base, engine: 'codex', model: 'claude-opus-5' }, picked), false);
  // It becomes a CLI flag, so nothing outside the list gets through.
  assert.throws(() => policy.buildLocalTaskInput({ ...base, engine: 'claude', model: '--settings /tmp/x' }, picked), /Unknown model/);
});

test('only TheOne\'s own engine runs an OpenAI model', () => {
  const picked = ['/Users/me/code/app'];
  const base = { objective: 'fix the failing login test', workspacePath: '/Users/me/code/app' };
  assert.equal(policy.buildLocalTaskInput({ ...base, model: 'gpt-6-astra' }, picked).model, 'gpt-6-astra');
  assert.equal(policy.buildLocalTaskInput({ ...base, engine: 'theone', model: 'gpt-5.6-luna' }, picked).model, 'gpt-5.6-luna');
  // The Claude CLI cannot run one.
  assert.throws(() => policy.buildLocalTaskInput({ ...base, engine: 'claude', model: 'gpt-6-astra' }, picked), /Unknown model/);
  assert.throws(() => policy.buildLocalTaskInput({ ...base, model: 'gpt-4o-evil' }, picked), /Unknown model/);
  assert.equal(policy.isOpenAIModel('gpt-5.6-sol'), true);
  assert.equal(policy.isOpenAIModel('claude-opus-5'), false);
});

test("Codex uses the OpenAI key only when asked, in a home of its own", () => {
  const dataDir = '/Users/me/Library/Application Support/TheOne';
  const key = 'sk-proj-' + 'a'.repeat(40);
  // Off, or no key: Codex keeps the person's own login and gets nothing.
  assert.deepEqual(policy.codexEnv({ openaiKey: key, codexUsesKey: false, dataDir }), {});
  assert.deepEqual(policy.codexEnv({ openaiKey: '', codexUsesKey: true, dataDir }), {});
  // On: the key, and a CODEX_HOME that is not ~/.codex.
  assert.deepEqual(policy.codexEnv({ openaiKey: key, codexUsesKey: true, dataDir }), { OPENAI_API_KEY: key, CODEX_HOME: path.join(dataDir, 'codex-api') });
});

test('a local task\'s cost is read off its output, with the reported figure kept apart', () => {
  const rows = policy.usageRows([
    { id: 'abc', createdAt: '2026-09-19T12:19:24.002Z', status: 'success', steps: [{ action: 'code.patch.apply', output: { engine: 'claude', engineModel: 'claude-opus-4-8', engineCostUsd: 0.81, usage: { inputTokens: 9707, outputTokens: 186 } } }] },
    { id: 'def', createdAt: '2026-09-19T12:30:53.281Z', status: 'success', steps: [{ action: 'code.patch.apply', output: { engine: 'theone', engineModel: 'claude-sonnet-5', agentReceipt: { usage: { inputTokens: 20, outputTokens: 15452, cacheReadInputTokens: 172152, cacheCreationInputTokens: 36689 } } } }] },
    { id: 'ghi', steps: [{ action: 'chat.reply', output: {} }] },
    null,
  ]);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], { taskId: 'local:abc', createdAt: '2026-09-19T12:19:24.002Z', status: 'success', engine: 'claude', model: 'claude-opus-4-8', reportedUsd: 0.81, usage: { inputTokens: 9707, outputTokens: 186, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 } });
  assert.equal(rows[1].reportedUsd, null);
  assert.equal(rows[1].usage.cacheReadInputTokens, 172152);
  assert.deepEqual(policy.usageRows(undefined), []);
});

test('the chat agent may use bounded governed tools, and only inside an opened folder', () => {
  const picked = ['/Users/me/code/app'];
  assert.deepEqual(policy.localAgentCall({ action: 'file.read', input: { path: '/Users/me/code/app/src/a.ts', limit: 50 } }, picked),
    { action: 'file.read', input: { path: '/Users/me/code/app/src/a.ts', limit: 50 } });
  assert.deepEqual(policy.localAgentCall({ action: 'file.list', input: { path: '/Users/me/code/app' } }, picked),
    { action: 'file.list', input: { path: '/Users/me/code/app' } });
  assert.deepEqual(
    policy.localAgentCall({ action: 'code.patch.apply', input: {
      workspacePath: '/Users/me/code/app',
      files: [{ path: 'src/a.ts', content: 'export const value = 1;\n' }],
      shell: 'rm -rf /',
      trustedStaging: false,
    } }, picked),
    { action: 'code.patch.apply', input: {
      workspacePath: '/Users/me/code/app',
      files: [{ path: 'src/a.ts', content: 'export const value = 1;\n' }],
      trustedStaging: true,
    } },
  );
  assert.deepEqual(
    policy.localAgentCall({ action: 'code.test.run', input: { workspacePath: '/Users/me/code/app', scripts: ['test', 'nope', 'test'] } }, picked),
    { action: 'code.test.run', input: { workspacePath: '/Users/me/code/app', scripts: ['test'] } },
  );
  assert.deepEqual(
    policy.localAgentCall({ action: 'code.verify', input: { workspacePath: '/Users/me/code/app', command: 'rm -rf /' } }, picked),
    { action: 'code.verify', input: { workspacePath: '/Users/me/code/app' } },
  );
  assert.deepEqual(
    policy.localAgentCall({ action: 'code.impact.analyze', input: { workspacePath: '/Users/me/code/app', seeds: ['add', '', 'src/math.js'], shell: 'rm -rf /' } }, picked),
    { action: 'code.impact.analyze', input: { workspacePath: '/Users/me/code/app', seeds: ['add', 'src/math.js'] } },
  );
  // Arbitrary writes, shells and unknown actions are not on the list.
  for (const action of ['file.write', 'shell.run', '']) {
    assert.throws(() => policy.localAgentCall({ action, input: { path: '/Users/me/code/app/a' } }, picked), /does not run/);
  }
  // Outside the opened folders, and relative paths, are refused.
  assert.throws(() => policy.localAgentCall({ action: 'file.read', input: { path: '/Users/me/.ssh/id_rsa' } }, picked), /not inside a folder/);
  assert.throws(() => policy.localAgentCall({ action: 'file.read', input: { path: 'src/a.ts' } }, picked), /absolute path/);
  assert.throws(() => policy.localAgentCall({ action: 'code.patch.apply', input: { workspacePath: '/Users/me/code/app', files: [{ path: '../.ssh/id_rsa', content: 'x' }] } }, picked), /stay inside/);
});

test('a search carries what a search needs, and nothing the page added', () => {
  const picked = ['/Users/me/code/app'];
  assert.deepEqual(
    policy.localAgentCall({ action: 'file.search', input: { path: '/Users/me/code/app', query: 'round2', extensions: 'ts' } }, picked),
    { action: 'file.search', input: { path: '/Users/me/code/app', query: 'round2', extensions: 'ts' } },
  );
  // The input is rebuilt field by field, so anything else is dropped rather
  // than forwarded to the runtime.
  const cleaned = policy.localAgentCall(
    { action: 'file.search', input: { path: '/Users/me/code/app', query: 'x', cwd: '/etc', command: 'rm -rf /' } },
    picked,
  );
  assert.deepEqual(cleaned.input, { path: '/Users/me/code/app', query: 'x' });
  // A search with nothing to look for, and one outside the opened folders.
  assert.throws(() => policy.localAgentCall({ action: 'file.search', input: { path: '/Users/me/code/app' } }, picked), /look for/);
  assert.throws(() => policy.localAgentCall({ action: 'file.search', input: { path: '/etc', query: 'x' } }, picked), /not inside a folder/);
});

test('an OpenAI key is told apart from an Anthropic one', () => {
  assert.equal(policy.looksLikeOpenAIKey('sk-proj-' + 'a'.repeat(40)), true);
  assert.equal(policy.looksLikeOpenAIKey('sk-ant-api03-' + 'a'.repeat(40)), false);
  assert.equal(policy.looksLikeOpenAIKey('hello'), false);
});

test("a thread's next turn may continue in a copy the runtime kept, and only there", () => {
  const picked = ['/Users/me/code/app'];
  const copies = '/Users/me/Library/Application Support/TheOne/tasks';
  const turn = { objective: 'now also fix the other call site', workspacePath: `${copies}/Ab12cd34`, keepWorkspace: true };
  assert.equal(policy.buildLocalTaskInput(turn, picked, copies).workspacePath, `${copies}/Ab12cd34`);
  // Without the copies root it is refused, as before.
  assert.throws(() => policy.buildLocalTaskInput(turn, picked), /not opened/);
  // The copies directory itself would expose every other task's copy.
  assert.throws(() => policy.buildLocalTaskInput({ ...turn, workspacePath: copies }, picked, copies), /not opened/);
  assert.throws(() => policy.buildLocalTaskInput({ ...turn, workspacePath: `${copies}/../secrets` }, picked, copies), /not opened/);
});

test('a local task carries the thread it belongs to, and nothing malformed', () => {
  const picked = ['/Users/me/code/app'];
  const base = { objective: 'fix the failing login test', workspacePath: '/Users/me/code/app' };
  const input = policy.buildLocalTaskInput({ ...base, threadId: 'thread_20260919_abc123', parentTaskId: 'local:Ab12cd34' }, picked);
  assert.equal(input.threadId, 'thread_20260919_abc123');
  assert.equal(input.parentTaskId, 'local:Ab12cd34');
  const bad = policy.buildLocalTaskInput({ ...base, threadId: '../../etc', parentTaskId: 'x' }, picked);
  assert.equal('threadId' in bad, false);
  assert.equal('parentTaskId' in bad, false);
});

test('a local task reports whether its copy was kept, and who did the work', () => {
  const task = policy.compactTask({ id: 'T1abc', status: 'success', logs: [], steps: [{ stepId: 's', action: 'code.patch.apply', status: 'success', output: {
    workspaceMode: 'worktree', workspacePath: '/data/tasks/T1abc', workspaceKept: true,
    engine: 'claude', engineRequested: 'claude', engineModel: 'claude-opus-4-8', engineCostUsd: 3.68,
    changedFiles: [{ path: 'a.ts', changed: true }], repo: '', prUrl: '', branch: '', ci: null,
  } }] });
  const output = task.steps[0].output;
  assert.equal(output.workspaceKept, true);
  assert.equal(output.engine, 'claude');
  assert.equal(output.engineModel, 'claude-opus-4-8');
  assert.equal(output.engineCostUsd, 3.68);
  assert.deepEqual(output.changedFiles, [{ path: 'a.ts', changed: true }]);
  const bare = policy.compactTask({ id: 'T2abc', status: 'success', logs: [], steps: [{ stepId: 's', action: 'code.patch.apply', status: 'success', output: {} }] });
  assert.equal(bare.steps[0].output.workspaceKept, false);
  assert.equal(bare.steps[0].output.engineCostUsd, null);
});

test('a local task keeps what the result card and the cost receipt read', () => {
  // Leaving these out made every written-back local run read "still in the
  // copy" and every local receipt "cost UNKNOWN" (2026-10-29).
  const task = policy.compactTask({
    id: 'T9abc', status: 'success', logs: [],
    metadata: { normalizedTask: { steps: [{ action: 'code.workspace.analyze', input: { objective: 'fix it', workspacePath: '/w', writeGate: true } }] } },
    steps: [{ stepId: 's', action: 'code.workspace.analyze', status: 'success', output: {
      status: 'agent_run_awaiting_write_approval', lifecycleStatus: 'awaiting_approval', nextAction: 'approve_first_change',
      workspaceMode: 'trusted-staging',
      trustedStagingWriteback: { applied: true, changedFiles: ['a.ts'] },
      trustedStagingConflicts: [{ path: 'b.ts', inFolder: 'changed' }],
      verificationBinding: { status: 'covered', verifiedTree: 't', deliveredCommit: 'c', finalCommit: 'c', ci: null },
      pendingWrite: { tool: 'edit_file', target: 'src/a.ts' },
      repository: { remote: 'https://github.com/o/r.git', branch: 'main', head: 'abc', upstream: 'origin/main', behind: 1, ahead: 0 },
      agentReceipt: { startedAt: '2026-10-29T12:00:00Z', finishedAt: '2026-10-29T12:10:00Z', toolCalls: 37, diff: 'x'.repeat(10), modelUsageRecords: [{ provider: 'openai', providerResponseModel: 'gpt-5.6-luna', providerResponseId: 'resp_1', rawUsage: { input_tokens: 10 }, mappedUsage: { inputTokens: 3, cacheReadInputTokens: 7 }, secret: 'dropped' }] },
    } }],
  });
  assert.equal(task.writeGate, true);
  const output = task.steps[0].output;
  assert.deepEqual(output.trustedStagingWriteback, { applied: true, changedFiles: ['a.ts'] });
  assert.deepEqual(output.trustedStagingConflicts, [{ path: 'b.ts', inFolder: 'changed' }]);
  assert.equal(output.verificationBinding.status, 'covered');
  assert.deepEqual(output.pendingWrite, { tool: 'edit_file', target: 'src/a.ts' });
  assert.equal(output.repository.behind, 1);
  assert.equal(output.nextAction, 'approve_first_change');
  assert.equal(output.agentReceipt.modelUsageRecords[0].mappedUsage.cacheReadInputTokens, 7);
  assert.equal(output.agentReceipt.modelUsageRecords[0].secret, undefined);
  assert.equal(output.agentReceipt.diff, undefined);
  assert.equal(output.agentReceipt.toolCalls, 37);
});

test('a local change can ask at its first change, only as one attempt', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-'));
  const gated = policy.buildLocalTaskInput({ objective: 'Fix the login bug please.', workspacePath: dir, writeGate: true }, [dir]);
  assert.equal(gated.writeGate, true);
  const several = policy.buildLocalTaskInput({ objective: 'Fix the login bug please.', workspacePath: dir, writeGate: true, isolate: true, attempts: 2 }, [dir]);
  assert.equal(several.writeGate, undefined);
  const analysis = policy.buildLocalTaskInput({ objective: 'Explain the login flow please.', workspacePath: dir, writeGate: true, analyze: true }, [dir]);
  assert.equal(analysis.writeGate, undefined);
});

test('a delivery runs only on a folder the person opened, never on a runtime copy', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deliver-'));
  const input = policy.buildLocalDeliverInput({ workspacePath: dir, objective: '提交推送', branch: 'feature/v5', parentTaskId: 'local:abcd', openPr: false, analyze: true }, [dir]);
  assert.deepEqual(input, { workspacePath: dir, objective: '提交推送', branch: 'feature/v5', openPr: false, parentTaskId: 'local:abcd' });
  assert.throws(() => policy.buildLocalDeliverInput({ workspacePath: dir }, []), /not opened/);
  assert.throws(() => policy.buildLocalDeliverInput({ workspacePath: dir, branch: 'x; rm -rf /' }, [dir]), /branch/);
});

test('a delivery result keeps what was pushed where', () => {
  const task = policy.compactTask({ id: 't1', status: 'success', metadata: { normalizedTask: { steps: [{ action: 'code.workspace.deliver', input: { workspacePath: '/w', objective: '推送' } }] } }, steps: [{ stepId: 's', action: 'code.workspace.deliver', status: 'success', output: { status: 'local_delivery_delivered', branch: 'feature/v5', commit: 'abc', pushed: true, prUrl: 'https://github.com/a/b/pull/2', base: 'main', files: ['a.ts'], adoptedCopyCommits: ['55bc4c5 docs'] } }] });
  const output = task.steps[0].output;
  assert.equal(task.target, '/w');
  assert.equal(output.pushed, true);
  assert.equal(output.commit, 'abc');
  assert.deepEqual(output.files, ['a.ts']);
  assert.deepEqual(output.adoptedCopyCommits, ['55bc4c5 docs']);
});

test('a delivery pushes to the current branch only when asked to', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deliver-direct-'));
  assert.equal(policy.buildLocalDeliverInput({ workspacePath: dir, pushCurrentBranch: true }, [dir]).pushCurrentBranch, true);
  assert.equal(policy.buildLocalDeliverInput({ workspacePath: dir }, [dir]).pushCurrentBranch, undefined);
  assert.equal(policy.buildLocalDeliverInput({ workspacePath: dir, pushCurrentBranch: 'yes' }, [dir]).pushCurrentBranch, undefined);
});

test('a merge request names a PR safely, in an opened folder', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'merge-'));
  assert.deepEqual(policy.buildLocalMergeInput({ workspacePath: dir, pr: '#2', method: 'squash' }, [dir]), { workspacePath: dir, pr: '#2', method: 'squash' });
  assert.equal(policy.buildLocalMergeInput({ workspacePath: dir, pr: 'https://github.com/a/b/pull/12' }, [dir]).pr, 'https://github.com/a/b/pull/12');
  assert.equal(policy.buildLocalMergeInput({ workspacePath: dir, method: 'force' }, [dir]).method, undefined);
  assert.throws(() => policy.buildLocalMergeInput({ workspacePath: dir, pr: '--admin' }, [dir]));
  assert.throws(() => policy.buildLocalMergeInput({ workspacePath: dir, pr: '2; rm -rf /' }, [dir]));
  assert.throws(() => policy.buildLocalMergeInput({ workspacePath: dir }, []));
});

test('a merge result keeps the PR, the merge commit and why it was blocked', () => {
  const task = policy.compactTask({ id: 't2', status: 'success', steps: [{ stepId: 's', action: 'code.pr.merge', status: 'success', output: { status: 'pr_merge_blocked', reason: 'checks_failed', number: 2, prUrl: 'https://github.com/a/b/pull/2', checks: [{ name: 'ui', state: 'failed' }], message: 'Checks failed: ui.' } }] });
  const output = task.steps[0].output;
  assert.equal(output.number, 2);
  assert.equal(output.reason, 'checks_failed');
  assert.deepEqual(output.checks, [{ name: 'ui', state: 'failed' }]);
});

test('compactTask keeps the layered run result and the summary card facts', () => {
  const task = policy.compactTask({ id: 'T9', status: 'success', logs: [], steps: [{ stepId: 's', action: 'code.patch.apply', status: 'success', output: {
    summary: 'brief\n\n# Report\nbody', brief: 'brief', runtimeNotice: 'notice', report: '# Report\nbody',
    reportOutline: [{ id: 's1', title: 'Report', level: 1, chars: 13, extra: 'dropped' }],
    outcome: { schemaVersion: 'oneclaw.run_outcome.v1', state: 'verified', files: 2, added: 5, removed: 1, checks: [{ command: 'npm test', ok: true, output: 'dropped' }], checksPassed: 1, checksFailed: 0, gap: null, failureClass: null, secret: 'dropped' },
    handoff: { schemaVersion: 'oneclaw.run_handoff.v1', done: 'brief', changedFiles: ['a.ts'], verifyCommands: ['npm test'], failingChecks: [], open: [], workspacePath: '/w' },
    diffStatFromHead: ' 2 files changed', initialWorktreeChanges: [{ status: 'M', path: 'b.ts' }],
    pythonEnvironment: { status: 'ready', python: '3.12', packages: 4 },
  } }] });
  const output = task.steps[0].output;
  assert.equal(output.brief, 'brief');
  assert.equal(output.runtimeNotice, 'notice');
  assert.equal(output.report, '# Report\nbody');
  assert.deepEqual(output.reportOutline, [{ id: 's1', title: 'Report', level: 1, chars: 13 }]);
  assert.equal(output.outcome.state, 'verified');
  assert.deepEqual(output.outcome.checks, [{ command: 'npm test', ok: true }]);
  assert.equal(output.outcome.secret, undefined);
  assert.deepEqual(output.handoff.verifyCommands, ['npm test']);
  assert.equal(output.diffStatFromHead, ' 2 files changed');
  assert.deepEqual(output.initialWorktreeChanges, [{ status: 'M', path: 'b.ts' }]);
  assert.equal(output.pythonEnvironment.packages, 4);
});

test('compactTask does not silently truncate a long analysis report', () => {
  const report = 'r'.repeat(40000);
  const task = policy.compactTask({ id: 'T-report', status: 'success', logs: [], steps: [{
    stepId: 's', action: 'code.workspace.analyze', status: 'success',
    output: { summary: report, brief: 'short', report, reportChars: report.length, reportTruncated: false },
  }] });
  // The layered report is complete; its duplicated legacy summary stays
  // bounded so polling does not send the same long text twice.
  assert.equal(task.steps[0].output.summary.length, 30000);
  assert.equal(task.steps[0].output.report.length, 40000);
  assert.equal(task.steps[0].output.reportChars, 40000);
  assert.equal(task.steps[0].output.reportTruncated, false);
});

test('TheOne\'s engine runs a OneAI catalogue model with its catalogue entry', () => {
  const picked = ['/Users/me/code/app'];
  const base = { objective: 'fix the failing login test', workspacePath: '/Users/me/code/app' };
  const entry = { id: 'deepseek:deepseek-v3', provider: 'deepseek', selectable: true, routedVia: 'oneai', configured: true, available: true, supportsTools: true, supportsStreaming: true, mappingStatus: 'approved', extra: 'dropped' };
  const input = policy.buildLocalTaskInput({ ...base, model: 'deepseek:deepseek-v3', availableModels: [{ id: 'other:x' }, entry] }, picked);
  assert.equal(input.model, 'deepseek:deepseek-v3');
  assert.deepEqual(input.availableModels, [{ id: 'deepseek:deepseek-v3', provider: 'deepseek', selectable: true, routedVia: 'oneai', configured: true, available: true, supportsTools: true, supportsStreaming: true, mappingStatus: 'approved' }]);
  // Without an entry the runtime refuses it itself; nothing is invented here.
  assert.equal('availableModels' in policy.buildLocalTaskInput({ ...base, model: 'deepseek:deepseek-v3' }, picked), false);
  // Only TheOne's engine, and only a well-formed id.
  assert.throws(() => policy.buildLocalTaskInput({ ...base, engine: 'claude', model: 'deepseek:deepseek-v3' }, picked), /Unknown model/);
  assert.throws(() => policy.buildLocalTaskInput({ ...base, model: 'x:../../etc' }, picked), /Unknown model/);
});

test('the 2026-12 Claude and OpenAI models run on TheOne\'s engine; Claude CLI takes only Claude', () => {
  const picked = ['/Users/me/code/app'];
  const base = { objective: 'fix the failing login test', workspacePath: '/Users/me/code/app' };
  for (const model of ['claude-fable-5-2', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6-luna']) {
    assert.equal(policy.buildLocalTaskInput({ ...base, model }, picked).model, model);
  }
  assert.equal(policy.buildLocalTaskInput({ ...base, engine: 'claude', model: 'claude-opus-5-5' }, picked).model, 'claude-opus-5-5');
  assert.throws(() => policy.buildLocalTaskInput({ ...base, engine: 'claude', model: 'gpt-6.2-astra' }, picked), /Unknown model/);
  assert.throws(() => policy.buildLocalTaskInput({ ...base, model: 'gpt-6.9-nova' }, picked), /Unknown model/);
});

test('a OneAI alias id with a leading ~ runs as a catalogue model, look-alikes do not', () => {
  const picked = ['/Users/me/code/app'];
  const base = { objective: 'fix the failing login test', workspacePath: '/Users/me/code/app' };
  const id = 'openrouter:~deepseek/deepseek-latest';
  const entry = { id, provider: 'openrouter', selectable: true, routedVia: 'oneai', configured: true, available: true, supportsTools: true, supportsStreaming: true, mappingStatus: 'approved' };
  const input = policy.buildLocalTaskInput({ ...base, model: id, availableModels: [entry] }, picked);
  assert.equal(input.model, id);
  assert.deepEqual(input.availableModels, [entry]);
  assert.throws(() => policy.buildLocalTaskInput({ ...base, model: 'openrouter:~' }, picked), /Unknown model/);
  assert.throws(() => policy.buildLocalTaskInput({ ...base, model: '~openrouter:x' }, picked), /Unknown model/);
});
