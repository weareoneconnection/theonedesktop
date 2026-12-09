'use strict';

/**
 * What the TheOne page may ask of the desktop app.
 *
 * Every handler first checks the calling frame's origin. The runtime token
 * never leaves the main process; the page gets results, not credentials.
 */

const path = require('node:path');
const { clearOneAIAccess, validateOneAIAccess, writeOneAIAccess } = require('./oneai-access');
const { access, readFile } = require('node:fs/promises');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { desktopCapturer, dialog, ipcMain, Notification, shell, app } = require('electron');
const { FALLBACK_PATH, mergePath, buildLocalDeliverInput, buildLocalMergeInput, buildLocalTaskInput, compactTask, engineName, fromLocalId, isAllowedOrigin, isOpenAIModel, localAgentCall, looksLikeAnthropicKey, looksLikeOpenAIKey, steeringMessage, toLocalId, usageRows } = require('./policy');
const { engineDocsUrl, listEngines, startCodexLogin } = require('./engines');
const { buildAttestation, loadOrCreateKey } = require('./attestation');
const { bridgeContract } = require('./bridge-contract');
const { installCodex } = require('./codex-install');
const { loginShellPath } = require('./runtime');
const { McpManager } = require('./mcp/manager');
const { approvedToolList, callApprovedTool } = require('./mcp/actions');
const { validateServerDefinition, describeCommandLine } = require('./mcp/config');
const { appendFileSync } = require('node:fs');
const { activeRuns, refusalMessage } = require('./active-work');
const { readActivity } = require('./activity');
const { buildPlan } = require('./files/plan');
const { applyPlan, undoRequest, FileJournal } = require('./files/apply');
const { buildSourceArchive } = require('./source-archive');
const { ComputerSessions } = require('./computer/session');
const { RecordStore } = require('./computer/records');
const { createComputerActions } = require('./computer/actions');
const { createProvider } = require('./computer/provider');
const { validateApp, AppError, isAllowed, normalizeApp } = require('./computer/apps');
const { createTaskOwnershipStore, identityKey } = require('./task-ownership');
const { buildTaskReceipt, taskReceiptStateDigest } = require('./task-receipt');

const execFileAsync = promisify(execFile);
const SETTINGS_SHORTCUT = process.platform === 'darwin' ? '⌘,' : 'Ctrl+,';

async function exists(file) {
  try { await access(file); return true; } catch { return false; }
}

/** Small, read-only project fingerprint shown before a workspace is bound. */
async function inspectWorkspace(folder) {
  const packagePath = path.join(folder, 'package.json');
  const [hasPackage, hasPyProject, hasCargo, hasGo, hasPnpm, hasYarn, hasBun] = await Promise.all([
    exists(packagePath), exists(path.join(folder, 'pyproject.toml')), exists(path.join(folder, 'Cargo.toml')),
    exists(path.join(folder, 'go.mod')), exists(path.join(folder, 'pnpm-lock.yaml')),
    exists(path.join(folder, 'yarn.lock')), exists(path.join(folder, 'bun.lockb')),
  ]);
  let language = hasPackage ? 'Node.js' : hasPyProject ? 'Python' : hasCargo ? 'Rust' : hasGo ? 'Go' : '';
  if (hasPackage) {
    try {
      const pkg = JSON.parse(await readFile(packagePath, 'utf8'));
      if (pkg && (pkg.devDependencies?.typescript || pkg.dependencies?.typescript)) language = 'TypeScript';
    } catch { /* malformed package metadata is not a bridge failure */ }
  }
  let git = false;
  let branch = '';
  let dirtyFiles = 0;
  try {
    const root = await execFileAsync('git', ['-C', folder, 'rev-parse', '--show-toplevel'], { timeout: 3_000 });
    git = Boolean(String(root.stdout || '').trim());
    const [branchResult, statusResult] = await Promise.all([
      execFileAsync('git', ['-C', folder, 'branch', '--show-current'], { timeout: 3_000 }),
      execFileAsync('git', ['-C', folder, 'status', '--porcelain'], { timeout: 3_000 }),
    ]);
    branch = String(branchResult.stdout || '').trim();
    dirtyFiles = String(statusResult.stdout || '').split('\n').filter(Boolean).length;
  } catch { /* an ordinary folder is still a valid workspace */ }
  return {
    path: folder,
    name: path.basename(folder),
    git,
    branch,
    dirtyFiles,
    language,
    packageManager: hasPnpm ? 'pnpm' : hasYarn ? 'Yarn' : hasBun ? 'Bun' : hasPackage ? 'npm' : '',
  };
}

function registerBridge({ runtime, settings, getWindow, openSettings, onSettingsInApp, log, preview, devServers, computerOptions = {}, onComputerActive = null }) {
  const guard = (handler) => async (event, ...args) => {
    const url = event.senderFrame ? event.senderFrame.url : '';
    if (!isAllowedOrigin(url)) {
      log(`refused bridge call from ${url || 'unknown frame'}`);
      throw new Error('This page is not allowed to use TheOne desktop features.');
    }
    return handler(...args);
  };

  const handle = (channel, handler) => ipcMain.handle(channel, guard(handler));
  const handleWithEvent = (channel, handler) => ipcMain.handle(channel, async (event, ...args) => {
    const url = event.senderFrame ? event.senderFrame.url : '';
    if (!isAllowedOrigin(url)) {
      log(`refused bridge call from ${url || 'unknown frame'}`);
      throw new Error('This page is not allowed to use TheOne desktop features.');
    }
    return handler(event, ...args);
  });

  const identities = new Map();
  const ownership = createTaskOwnershipStore(app.getPath('userData'));
  const currentIdentity = (event) => {
    const identity = identities.get(event.sender.id);
    if (!identity) throw new Error('Sign in again before using local tasks.');
    return identity;
  };

  handleWithEvent('desktop:setIdentity', async (event, identity) => {
    if (identity === null) { identities.delete(event.sender.id); return { ok: true, identityIsolation: true }; }
    // Validate before retaining it. The raw ids are never persisted here.
    const binding = identityKey(identity);
    const firstBinding = !identities.has(event.sender.id);
    const previous = identities.get(event.sender.id);
    const sameAccount = previous && identityKey(previous) === binding;
    const suppliedSession = /^[A-Za-z0-9_:-]{6,120}$/.test(String(identity.sessionId || '')) ? String(identity.sessionId) : null;
    // Background list/pending refreshes historically rebound only tenant/user.
    // Preserve the active session for the same account instead of silently
    // clearing it just before a task is dispatched.
    const sessionId = suppliedSession || (sameAccount ? previous.sessionId : null);
    identities.set(event.sender.id, { tenantId: String(identity.tenantId), userId: String(identity.userId), sessionId });
    if (firstBinding) event.sender.once('destroyed', () => identities.delete(event.sender.id));
    return { ok: true, identityIsolation: true };
  });

  let attestationKey = null;
  const deviceKey = () => (attestationKey ||= loadOrCreateKey(app.getPath('userData')));

  const dispatchBinding = (body, identity) => {
    const value = body && typeof body === 'object' ? body : {};
    const threadId = /^[A-Za-z0-9_:-]{6,80}$/.test(String(value.threadId || '')) ? String(value.threadId) : null;
    // Persist this at claim time. Never use a renderer's later, current
    // session while signing an older task that may still be polling.
    const candidate = value.sessionId || value.agentSessionId || identity.sessionId || threadId;
    const sessionId = /^[A-Za-z0-9_:-]{6,120}$/.test(String(candidate || '')) ? String(candidate) : null;
    return { threadId, sessionId, createdAt: new Date().toISOString() };
  };

  const signedTaskReceipt = (id, task, identity) => {
    const metadata = ownership.record(id, identity, {
      threadId: task.threadId,
      createdAt: task.createdAt,
      updatedAt: task.updatedAt || task.completedAt || task.startedAt || task.createdAt,
    });
    const input = {
      task,
      identityBinding: identityKey(identity),
      sessionId: metadata.sessionId || null,
      threadId: metadata.threadId || task.threadId || null,
    };
    const stateDigest = taskReceiptStateDigest(input);
    const clock = ownership.receiptSequence(id, identity, stateDigest);
    return buildTaskReceipt({ ...input, ...clock }, { key: deviceKey() });
  };

  const taskEnvelope = (id, task, identity) => {
    let receipt = null;
    try { receipt = signedTaskReceipt(id, task, identity); }
    catch (error) { log(`could not sign local task receipt ${id}: ${error instanceof Error ? error.message : String(error)}`); }
    return { task, receipt };
  };

  const info = ({ signingAvailable = false } = {}) => ({
    version: app.getVersion(),
    platform: process.platform,
    runtime: runtime.state,
    oneClaw: runtime.provenance || null,
    hasApiKey: settings.hasApiKey,
    hasOpenAIKey: settings.hasOpenAIKey,
    codexUsesApiKey: settings.codexUsesApiKey,
    workspaces: settings.workspaces,
    identityIsolation: true,
    bridge: bridgeContract(runtime.provenance || null, { signingAvailable, computerCapture: computerProvider.supported === true, computerAct: Boolean(computerProvider.input && computerProvider.input.supported) }),
  });

  // The project's own dev server, started by a button on the preview toolbar (dev-server.js).
  if (devServers) {
    handle('desktop:devServerStart', (folder) => devServers.start(String(folder || '')));
    handle('desktop:devServerStop', (folder) => devServers.stop(String(folder || '')));
    handle('desktop:devServerState', (folder) => devServers.state(String(folder || '')));
  }

  // The preview view (preview.js). Each call re-checks the origin through `handle`;
  // what may load is decided in the main process, never by the page.
  if (preview) {
    const rectOf = (value) => (value && typeof value === 'object' ? { x: value.x, y: value.y, width: value.width, height: value.height } : null);
    handle('desktop:previewOpen', (input, rect) => preview.open(String(input || ''), rectOf(rect)));
    handle('desktop:previewBounds', (rect) => { preview.setBounds(rectOf(rect)); return { ok: true }; });
    handle('desktop:previewVisible', (flag) => { preview.setVisible(Boolean(flag)); return { ok: true }; });
    handle('desktop:previewReload', () => preview.reload());
    handle('desktop:previewStop', () => preview.stop());
    handle('desktop:previewBack', () => preview.back());
    handle('desktop:previewForward', () => preview.forward());
    handle('desktop:previewDevtools', () => preview.devtools());
    handle('desktop:previewCapture', () => preview.capture());
    handle('desktop:previewState', () => preview.state());
    handle('desktop:previewClose', () => { preview.close(); return { ok: true }; });
  }

  handle('desktop:info', async () => {
    let attestation = null;
    try { attestation = { keyId: deviceKey().keyId, publicKey: deviceKey().publicKey }; } catch { /* key store unavailable */ }
    return { ...info({ signingAvailable: Boolean(attestation) }), attestation };
  });

  // TheOne's challenge in, this Mac's signed statement out. The statement
  // says only what the main process knows; the page cannot shape it.
  handle('desktop:attest', async (input) => buildAttestation(
    { tenantId: input && input.tenantId, challenge: input && input.challenge },
    { key: deviceKey(), version: app.getVersion(), platform: process.platform, arch: process.arch },
  ));

  handle('desktop:pickWorkspace', async () => {
    const window = getWindow();
    const result = await dialog.showOpenDialog(window, {
      title: '选择要让 TheOne 工作的文件夹',
      buttonLabel: '打开',
      properties: ['openDirectory', 'createDirectory'],
    });
    if (result.canceled || !result.filePaths[0]) return null;
    settings.addWorkspace(result.filePaths[0]);
    return result.filePaths[0];
  });

  handle('desktop:forgetWorkspace', async (folder) => settings.removeWorkspace(String(folder || '')));

  handle('desktop:inspectWorkspace', async (folder) => {
    const target = path.resolve(String(folder || ''));
    const opened = settings.workspaces.some((item) => target === path.resolve(item));
    if (!opened) throw new Error('That folder was not opened in TheOne.');
    return inspectWorkspace(target);
  });

  handle('desktop:openSettings', async (locale) => { openSettings(locale); return true; });

  // Which engines this Mac can run, straight from the runtime that would run
  // them, so the page offers only choices that will work.
  handle('desktop:engines', async () => listEngines(runtime));

  // Fix an engine that is not ready: Codex signs in with its own login in
  // Terminal, the rest is a key in Settings or an install page.
  handle('desktop:engineSetup', async (engine) => {
    const name = engineName(engine);
    if (name === 'codex') return startCodexLogin({ dataDir: app.getPath('userData') });
    if (name === 'claude' && !settings.hasApiKey) { openSettings(); return { ok: true, opened: 'settings' }; }
    await shell.openExternal(engineDocsUrl(name));
    return { ok: true, opened: 'docs' };
  });

  handleWithEvent('desktop:createTask', async (event, body) => {
    const identity = currentIdentity(event);
    if (runtime.state.status !== 'ready') {
      throw new Error('本机 Code Runtime 未连接。请在 TheOne Desktop 设置中启动本机运行时后重试。');
    }
    // "提交推送": the runtime commits in the folder, pushes a branch with this
    // Mac's own git credentials and opens a PR. No model runs, so no key is
    // needed. The person's message is the approval; it is recorded as such.
    if (body && body.deliver === true) {
      const created = await runtime.request('POST', '/v1/actions/execute', {
        action: 'code.workspace.deliver',
        approvalMode: 'manual',
        input: buildLocalDeliverInput(body, settings.workspaces),
      }, { 'x-oneclaw-dispatch': 'background' });
      const id = created && (created.id || (created.task && created.task.id));
      if (!id) throw new Error('The local runtime did not return a task id.');
      ownership.claim(String(id), identity, dispatchBinding(body, identity));
      await approveWhenAsked(String(id), 'theone-desktop: the person asked to commit and push');
      return { taskId: toLocalId(id) };
    }
    // "合并 PR": the runtime merges with this Mac's signed-in gh, after
    // checking the PR's checks; the person's approval in TheOne is the approval.
    if (body && body.merge === true) {
      const created = await runtime.request('POST', '/v1/actions/execute', {
        action: 'code.pr.merge',
        approvalMode: 'manual',
        input: buildLocalMergeInput(body, settings.workspaces),
      }, { 'x-oneclaw-dispatch': 'background' });
      const id = created && (created.id || (created.task && created.task.id));
      if (!id) throw new Error('The local runtime did not return a task id.');
      ownership.claim(String(id), identity, dispatchBinding(body, identity));
      await approveWhenAsked(String(id), 'theone-desktop: the person asked to merge the pull request');
      return { taskId: toLocalId(id) };
    }
    // Codex brings its own account; TheOne on a GPT model needs the OpenAI
    // key; the rest call Anthropic and need that key.
    const onOpenAI = engineName(body && body.engine) === 'theone' && isOpenAIModel(body && body.model);
    if (onOpenAI && !settings.hasOpenAIKey) {
      throw new Error(`Add your OpenAI API key in TheOne → Settings (${SETTINGS_SHORTCUT}) to run OpenAI models on this computer.`);
    }
    if (!onOpenAI && !settings.hasApiKey && engineName(body && body.engine) !== 'codex') {
      throw new Error(`Add your Anthropic API key in TheOne → Settings (${SETTINGS_SHORTCUT}) to run tasks on this computer.`);
    }
    // A thread's next turn may continue in a copy the runtime kept.
    const input = buildLocalTaskInput(body, settings.workspaces, path.join(runtime.dataDir, 'tasks'));
    // "Approve the change" on an exploration that stopped at its first change:
    // that click is the approval, so it is checked here against the runtime's
    // own record — the parent is this person's task and really is waiting at
    // its first change — and then recorded as this turn's approval below.
    const firstChange = body && body.approvedFirstChange === true && input.analyze !== true
      ? await awaitingFirstChange(fromLocalId(String(body.parentTaskId || '')), identity)
      : false;
    if (body && body.approvedFirstChange === true && !firstChange) {
      throw new Error('The task this approves is not waiting at its first change; approve the change on its own card instead.');
    }
    // A gated exploration is a read: the runtime stops it before any change.
    const read = input.analyze === true || input.writeGate === true;
    const created = await runtime.request('POST', '/v1/actions/execute', {
      action: read ? 'code.workspace.analyze' : 'code.patch.apply',
      approvalMode: read ? 'auto' : 'manual',
      input,
    }, { 'x-oneclaw-dispatch': 'background' });
    const id = created && (created.id || (created.task && created.task.id));
    if (!id) throw new Error('The local runtime did not return a task id.');
    ownership.claim(String(id), identity, dispatchBinding(body, identity));
    if (firstChange) await approveWhenAsked(String(id), 'theone-desktop: approved at the first change');
    // Approved on the conversation's card before dispatch (TheOne checks the
    // grant): answer the runtime's own request once, so the person is not
    // asked a second time on the task card.
    else if (!read && body && body.approvedInChat === true) await approveWhenAsked(String(id), 'theone-desktop: approved in the conversation');
    return { taskId: toLocalId(id) };
  });

  const awaitingFirstChange = async (parentId, identity) => {
    if (!parentId || !ownership.owns(parentId, identity)) return false;
    const parent = compactTask(await runtime.request('GET', `/v1/tasks/${encodeURIComponent(parentId)}`).catch(() => null));
    return Boolean(parent && parent.steps.some((step) => step.output && step.output.status === 'agent_run_awaiting_write_approval'));
  };

  // The runtime asks for approval once it picks the task up; answer that one
  // request for this task, and nothing else.
  const approveWhenAsked = async (id, decidedBy) => {
    for (let waited = 0; waited < 15_000; waited += 250) {
      const approvals = await pendingFor(id).catch(() => []);
      if (approvals.length) {
        for (const approval of approvals) {
          await runtime.request('POST', `/v1/approvals/${encodeURIComponent(approval.id)}/approve`, { decidedBy }, { 'x-oneclaw-dispatch': 'background' });
        }
        return true;
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    return false;
  };

  const pendingFor = async (id) => {
    const list = await runtime.request('GET', '/v1/approvals/pending');
    return (Array.isArray(list) ? list : [])
      .filter((item) => !id || item.taskId === id)
      .map((item) => ({ id: String(item.id), taskId: toLocalId(String(item.taskId)), stepId: String(item.stepId || ''), action: String(item.action || ''), reason: String(item.reason || '').slice(0, 300), objective: String((item.input && item.input.objective) || '').slice(0, 200) }));
  };

  handleWithEvent('desktop:getTask', async (event, taskId) => {
    const id = fromLocalId(taskId);
    ownership.assertOwns(id, currentIdentity(event));
    const [raw, approvals] = await Promise.all([
      runtime.request('GET', `/v1/tasks/${encodeURIComponent(id)}`),
      pendingFor(id).catch(() => []),
    ]);
    const task = compactTask(raw);
    if (!task) throw new Error('task not found');
    return { ...taskEnvelope(id, task, currentIdentity(event)), approvals };
  });

  /**
   * Durable, account-scoped task history. Ownership is read from the local
   * index rather than inferred from renderer storage; the runtime is queried
   * only for ids already owned by the authenticated account.
   */
  handleWithEvent('desktop:listTasks', async (event, query) => {
    const identity = currentIdentity(event);
    if (runtime.state.status !== 'ready') return { items: [], nextCursor: null, available: false };
    const input = query && typeof query === 'object' ? query : {};
    const threadId = /^[A-Za-z0-9_:-]{6,80}$/.test(String(input.threadId || '')) ? String(input.threadId) : null;
    const limit = Math.max(1, Math.min(100, Number.isFinite(Number(input.limit)) ? Math.floor(Number(input.limit)) : 30));
    let offset = 0;
    if (typeof input.cursor === 'string' && /^[A-Za-z0-9_-]{1,24}$/.test(input.cursor)) {
      try {
        const decoded = Buffer.from(input.cursor, 'base64url').toString('utf8');
        if (/^\d{1,8}$/.test(decoded)) offset = Number(decoded);
      } catch { /* invalid cursors start at the first page */ }
    }

    // One migration window for v1 ownership files: recent runtime records
    // repopulate thread/timestamps, while ownership remains the read gate.
    const recent = await runtime.request('GET', '/v1/tasks?limit=200').catch(() => null);
    for (const raw of Array.isArray(recent && recent.items) ? recent.items : []) {
      if (!ownership.owns(raw && raw.id, identity)) continue;
      const task = compactTask(raw);
      if (task) ownership.record(String(raw.id), identity, {
        threadId: task.threadId,
        createdAt: task.createdAt,
        updatedAt: task.updatedAt || task.completedAt || task.startedAt || task.createdAt,
      });
    }

    const index = ownership.list(identity, { ...(threadId ? { threadId } : {}) });
    const page = index.slice(offset, offset + limit);
    const items = (await Promise.all(page.map(async (entry) => {
      const raw = await runtime.request('GET', `/v1/tasks/${encodeURIComponent(entry.taskId)}`).catch(() => null);
      const task = compactTask(raw);
      if (!task) return null;
      const envelope = taskEnvelope(entry.taskId, task, identity);
      return threadId && envelope.receipt && envelope.receipt.threadId !== threadId ? null : envelope;
    }))).filter(Boolean);
    const nextOffset = offset + page.length;
    return {
      items,
      nextCursor: nextOffset < index.length ? Buffer.from(String(nextOffset)).toString('base64url') : null,
      available: true,
    };
  });

  // A running task's log from a cursor, so a local task streams the same way
  // a cloud one does instead of re-fetching the whole task every two seconds.
  handleWithEvent('desktop:taskLogs', async (event, taskId, since) => {
    const id = fromLocalId(taskId);
    ownership.assertOwns(id, currentIdentity(event));
    const from = Number.isFinite(Number(since)) && Number(since) >= 0 ? Math.floor(Number(since)) : 0;
    const body = await runtime.request('GET', `/v1/tasks/${encodeURIComponent(id)}/logs?since=${from}`);
    return {
      logs: Array.isArray(body && body.logs) ? body.logs : [],
      cursor: Number(body && body.cursor) || from,
      status: String((body && body.status) || ''),
      done: Boolean(body && body.done),
    };
  });

  // What the tasks on this Mac cost: the runtime's recent tasks, reduced to
  // what the account menu needs. Logs and diffs stay here.
  handleWithEvent('desktop:usage', async (event) => {
    if (runtime.state.status !== 'ready') return { rows: [], available: false };
    const body = await runtime.request('GET', '/v1/tasks?limit=200');
    const identity = currentIdentity(event);
    const items = (Array.isArray(body && body.items) ? body.items : []).filter((item) => ownership.owns(item && item.id, identity));
    return { rows: usageRows(items), available: true };
  });

  // A read the chat agent asked this Mac for: the runtime answers it, the
  // allowlist and the folder gate decide whether it may.
  // Set once the MCP manager exists (below); the handler only runs later, from the page.
  let runMcpAction = null;
  let runComputerAction = null;
  let runFilesAction = null;
  handleWithEvent('desktop:runAction', async (event, body) => {
    // Opened folders are device-level capabilities, but using them is still
    // an account action. Never let a renderer keep reading local files after
    // logout or while an account switch has not finished binding.
    currentIdentity(event);
    const call = localAgentCall(body, settings.workspaces, settings.terminal, settings.files);
    // MCP tools run in this app, not in the local runtime: nothing here needs the runtime to be up.
    if (call.action === 'mcp.list' || call.action === 'mcp.call') return runMcpAction(call);
    if (call.action === 'computer.state' || call.action === 'computer.screenshot' || call.action === 'computer.act') return runComputerAction(call);
    if (call.action === 'files.plan' || call.action === 'files.apply') return runFilesAction(call);
    if (call.action === 'files.archive') {
      try {
        const archive = buildSourceArchive(call.input.root);
        return {
          ok: true,
          action: call.action,
          output: {
            status: 'ok',
            archiveBase64: archive.buffer.toString('base64'),
            storedFiles: archive.storedFiles,
            skippedFiles: archive.skippedFiles,
            skipped: archive.skipped,
            totalBytes: archive.totalBytes,
            outputIsData: true,
          },
        };
      } catch (error) {
        return {
          ok: true,
          action: call.action,
          output: { status: 'error', error: { code: (error && error.code) || 'failed', message: String((error && error.message) || error).slice(0, 300) }, outputIsData: true },
        };
      }
    }
    if (runtime.state.status !== 'ready') throw new Error('The local runtime is not running.');
    const result = await runtime.request('POST', '/v1/actions/execute', {
      action: call.action,
      approvalMode: 'auto',
      input: call.input,
    });
    const step = (result && Array.isArray(result.steps) ? result.steps : []).find((item) => item && item.output);
    return { ok: true, action: call.action, output: (step && step.output) || result || null };
  });

  // OneAI models for local coding on the signed-in account (oneai-access.js). Only a signed-in page may set it,
  // only toward its own origin; null (sign-out) removes it. The runtime reads it per call: no restart.
  handleWithEvent('desktop:setOneAIAccess', async (event, access) => {
    const dataDir = app.getPath('userData');
    if (access === null) { clearOneAIAccess(dataDir); return { ok: true }; }
    currentIdentity(event);
    const checked = validateOneAIAccess(access, event.senderFrame ? event.senderFrame.url : '');
    if (checked instanceof Error) throw checked;
    writeOneAIAccess(dataDir, checked);
    return { ok: true };
  });

  // The person pressed stop in a conversation: end the terminal commands running for it. Always
  // allowed (it only ends things), and it answers 0 rather than failing when nothing is running.
  handleWithEvent('desktop:terminalStop', async (event, sessionId) => {
    currentIdentity(event);
    const id = String(sessionId || '').trim();
    if (!/^[A-Za-z0-9_:-]{4,200}$/.test(id)) throw new Error('A conversation id is required.');
    if (runtime.state.status !== 'ready') return { ok: true, stopped: 0 };
    const answer = await runtime.request('POST', '/v1/terminal/stop', { sessionId: id }).catch(() => null);
    return { ok: true, stopped: answer && Number.isFinite(Number(answer.stopped)) ? Number(answer.stopped) : 0 };
  });

  handleWithEvent('desktop:pendingTasks', async (event) => {
    if (runtime.state.status !== 'ready') return [];
    const list = await pendingFor(null);
    const identity = currentIdentity(event);
    return list.filter((item) => item.action === 'code.patch.apply' && ownership.owns(fromLocalId(item.taskId), identity)).map((item) => ({ taskId: item.taskId, objective: item.objective }));
  });

  handleWithEvent('desktop:taskAction', async (event, taskId, action) => {
    const id = fromLocalId(taskId);
    ownership.assertOwns(id, currentIdentity(event));
    if (action === 'approve_all') {
      const approvals = await pendingFor(id);
      for (const approval of approvals) {
        await runtime.request(
          'POST',
          `/v1/approvals/${encodeURIComponent(approval.id)}/approve`,
          { decidedBy: 'theone-desktop' },
          { 'x-oneclaw-dispatch': 'background' },
        );
      }
      return { ok: true, approved: approvals.length };
    }
    if (action === 'abort') {
      await runtime.request('POST', `/v1/tasks/${encodeURIComponent(id)}/agent/abort`, {});
      return { ok: true };
    }
    throw new Error('unsupported action');
  });

  // A note for a task that is still working: the agent reads it before its
  // next step (OneClaw's /agent/steer).
  handleWithEvent('desktop:steerTask', async (event, taskId, message) => {
    const id = fromLocalId(taskId);
    ownership.assertOwns(id, currentIdentity(event));
    await runtime.request('POST', `/v1/tasks/${encodeURIComponent(id)}/agent/steer`, { message: steeringMessage(message) });
    return { ok: true };
  });

  handle('desktop:reveal', async (folder) => {
    const target = String(folder || '');
    if (!settings.workspaces.some((item) => target === item || target.startsWith(`${item}/`))) throw new Error('Not an opened folder.');
    shell.showItemInFolder(target);
    return true;
  });

  handle('desktop:notify', async (title, body) => {
    if (!Notification.isSupported()) return false;
    const notice = new Notification({ title: String(title || 'TheOne').slice(0, 80), body: String(body || '').slice(0, 240) });
    notice.on('click', () => { const window = getWindow(); if (window) { window.show(); window.focus(); } });
    notice.show();
    return true;
  });

  handle('desktop:setBadge', async (count) => {
    const value = Number(count) || 0;
    if (app.dock) app.dock.setBadge(value > 0 ? String(value) : '');
    return true;
  });

  // What settings can change, shared by the two places that change it: the
  // TheOne page's settings centre (0.4.0) and the local settings window kept
  // for older pages. Keys are write-only — neither ever reads one back.
  const announce = (state) => {
    const window = getWindow();
    if (window) window.webContents.send('desktop:event', { type: 'runtime', runtime: state, hasApiKey: settings.hasApiKey });
    return state;
  };
  // Restarting the runtime cuts off a coding run that is going: refuse until it ends. Asked before any
  // dialog or saved setting, so a refused change leaves nothing half-done. If the runtime cannot say
  // (not running, not answering), nothing is known to be running and the restart goes ahead.
  const assertNoRunningWork = async () => {
    if (runtime.state.status !== 'ready') return;
    const body = await runtime.request('GET', '/v1/tasks?limit=200').catch(() => null);
    const count = activeRuns(body && body.items).length;
    if (count) throw new Error(refusalMessage(count, app.getLocale().toLowerCase().startsWith('en')));
  };
  const restartRuntime = async () => announce(await runtime.restart(...settings.runtimeArgs()));
  const ops = {
    get: () => ({ hasApiKey: settings.hasApiKey, hasOpenAIKey: settings.hasOpenAIKey, codexUsesApiKey: settings.codexUsesApiKey, runtime: runtime.state, oneClaw: runtime.provenance || null, workspaces: settings.workspaces, terminal: settings.terminal, version: app.getVersion(), platform: process.platform }),
    // The terminal: whether it is on, and for which opened folders. Turning it off is always allowed;
    // turning it on is confirmed in a native dialog (below).
    terminalState: () => ({ ...settings.terminal, auditFile: path.join(app.getPath('userData'), 'terminal-audit.jsonl') }),
    async setTerminalEnabled(value) {
      await assertNoRunningWork();
      settings.setTerminalEnabled(Boolean(value));
      // The runtime only has the terminal while it is on, so it starts again with the new setting.
      return { terminal: ops.terminalState(), runtime: await restartRuntime() };
    },
    setTerminalFolder(folder, on) {
      settings.setTerminalFolder(folder, Boolean(on));
      return { terminal: ops.terminalState() };
    },
    async setApiKey(value) {
      const key = String(value || '').trim();
      if (key && !looksLikeAnthropicKey(key)) throw new Error('That does not look like an Anthropic API key (sk-ant-…).');
      await assertNoRunningWork();
      settings.setApiKey(key);
      return { hasApiKey: settings.hasApiKey, runtime: await restartRuntime() };
    },
    async setOpenAIKey(value) {
      const key = String(value || '').trim();
      if (key && !looksLikeOpenAIKey(key)) throw new Error('That does not look like an OpenAI API key (sk-…).');
      await assertNoRunningWork();
      settings.setOpenAIKey(key);
      // Without a key there is nothing for Codex to use: back to its own login.
      if (!key) settings.codexUsesApiKey = false;
      return { hasOpenAIKey: settings.hasOpenAIKey, codexUsesApiKey: settings.codexUsesApiKey, runtime: await restartRuntime() };
    },
    async setCodexUsesApiKey(value) {
      if (value && !settings.hasOpenAIKey) throw new Error('Save an OpenAI API key first.');
      await assertNoRunningWork();
      settings.codexUsesApiKey = Boolean(value);
      return { codexUsesApiKey: settings.codexUsesApiKey, runtime: await restartRuntime() };
    },
    // Bring the local runtime back without quitting the app. It can die for
    // reasons that have nothing to do with the app — a crash, the machine
    // sleeping, someone killing the process.
    async restartRuntime() {
      await assertNoRunningWork();
      return { runtime: await restartRuntime(), hasApiKey: settings.hasApiKey };
    },
    async engineSetup(engine) {
      const name = engineName(engine);
      if (name === 'codex') return startCodexLogin({ dataDir: app.getPath('userData') });
      await shell.openExternal(engineDocsUrl(name));
      return { ok: true, opened: 'docs' };
    },
  };
  // Install the pinned Codex into the app's data folder, then restart the
  // runtime so it picks it up. One install at a time.
  let codexInstalling = null;
  const installPinnedCodex = async (onProgress) => {
    await assertNoRunningWork();
    codexInstalling = codexInstalling || installCodex({ dataDir: app.getPath('userData'), onProgress }).finally(() => { codexInstalling = null; });
    const result = await codexInstalling;
    return { binary: result.binary, version: result.version, runtime: await restartRuntime() };
  };

  // The page asks to change a key: the person confirms it here, in a dialog
  // the page cannot draw or click. A page that went wrong — or someone else's
  // script on it — cannot quietly swap in a key of its own, which would send
  // this computer's coding work to their account.
  const confirmKeyChange = async (label, value) => {
    const clearing = !String(value || '').trim();
    const english = app.getLocale().toLowerCase().startsWith('en');
    const window = getWindow();
    const options = {
      type: 'question',
      buttons: english ? [clearing ? 'Remove' : 'Save', 'Cancel'] : [clearing ? '移除' : '保存', '取消'],
      defaultId: 0,
      cancelId: 1,
      message: english
        ? (clearing ? `Remove the ${label} key from this computer?` : `Save a new ${label} key on this computer?`)
        : (clearing ? `从这台电脑上移除 ${label} 密钥？` : `在这台电脑上保存新的 ${label} 密钥？`),
      detail: english
        ? 'Requested from TheOne settings. The key is encrypted in the system keychain and never sent to TheOne.'
        : '来自 TheOne 设置。密钥用系统钥匙串加密保存在本机，不会发送给 TheOne。',
    };
    const { response } = window ? await dialog.showMessageBox(window, options) : await dialog.showMessageBox(options);
    if (response !== 0) throw new Error(english ? 'Cancelled.' : '已取消。');
  };

  // Turning the terminal on, or on for a folder, is confirmed here, in a dialog the page cannot
  // draw or click: a page that went wrong cannot give itself a shell on this computer. Turning it
  // off needs no question; it is the safe direction.
  const confirmTerminal = async (folder) => {
    const english = app.getLocale().toLowerCase().startsWith('en');
    const window = getWindow();
    const options = {
      type: 'warning',
      buttons: english ? ['Turn on', 'Cancel'] : ['开启', '取消'],
      defaultId: 1,
      cancelId: 1,
      message: folder
        ? (english ? `Let TheOne run commands in “${path.basename(folder)}”?` : `允许 TheOne 在“${path.basename(folder)}”里运行命令？`)
        : (english ? 'Let TheOne run commands on this computer?' : '允许 TheOne 在这台电脑上运行命令？'),
      detail: english
        ? `${folder ? `${folder}\n\n` : ''}Commands run as you, only in folders you turn this on for. Commands that only read run on their own; anything that changes files or uses the network asks you first; dangerous ones are refused. Every command is logged on this computer. Requested from TheOne settings.`
        : `${folder ? `${folder}\n\n` : ''}命令以你的身份运行，只在你开启的文件夹里。只读的命令会自己运行；会改文件或联网的会先问你；危险的一律拒绝。每条命令都会记录在这台电脑上。来自 TheOne 设置。`,
    };
    const { response } = window ? await dialog.showMessageBox(window, options) : await dialog.showMessageBox(options);
    if (response !== 0) throw new Error(english ? 'Cancelled.' : '已取消。');
  };

  // The TheOne page's settings centre.
  handle('desktop:settings', async () => ops.get());
  handle('desktop:terminalSettings', async () => ops.terminalState());
  handle('desktop:setTerminalEnabled', async (value) => { await assertNoRunningWork(); if (value) await confirmTerminal(null); return ops.setTerminalEnabled(value); });
  handle('desktop:setTerminalFolder', async (folder, on) => { if (on) await confirmTerminal(String(folder || '')); return ops.setTerminalFolder(String(folder || ''), on); });
  handle('desktop:setApiKey', async (value) => { await assertNoRunningWork(); await confirmKeyChange('Anthropic', value); return ops.setApiKey(value); });
  handle('desktop:setOpenAIKey', async (value) => { await assertNoRunningWork(); await confirmKeyChange('OpenAI', value); return ops.setOpenAIKey(value); });
  handle('desktop:setCodexUsesApiKey', async (value) => ops.setCodexUsesApiKey(value));
  handle('desktop:restartRuntime', async () => ops.restartRuntime());
  handle('desktop:installCodex', async () => installPinnedCodex((progress) => {
    const window = getWindow();
    if (window) window.webContents.send('desktop:event', { type: 'codexInstall', progress });
  }));
  // The page says it has a settings centre: ⌘, opens it there from now on,
  // until the page navigates away (main.js resets it).
  handle('desktop:settingsInApp', async () => { if (onSettingsInApp) onSettingsInApp(); return true; });

  // The local settings window is a file, not the web page: its own channel,
  // checked against the file it was loaded from.
  const local = (handler) => async (event, ...args) => {
    if (!String(event.senderFrame && event.senderFrame.url).startsWith('file://')) throw new Error('refused');
    return handler(event, ...args);
  };
  ipcMain.handle('settings:get', local(() => ops.get()));
  ipcMain.handle('settings:setApiKey', local((_event, value) => ops.setApiKey(value)));
  ipcMain.handle('settings:setOpenAIKey', local((_event, value) => ops.setOpenAIKey(value)));
  ipcMain.handle('settings:setCodexUsesApiKey', local((_event, value) => ops.setCodexUsesApiKey(value)));
  ipcMain.handle('settings:restartRuntime', local(() => ops.restartRuntime()));
  ipcMain.handle('settings:engines', local(() => listEngines(runtime)));
  ipcMain.handle('settings:engineSetup', local((_event, engine) => ops.engineSetup(engine)));
  ipcMain.handle('settings:installCodex', local((event) => installPinnedCodex((progress) => {
    if (!event.sender.isDestroyed()) event.sender.send('settings:codexInstallProgress', progress);
  })));
  ipcMain.handle('settings:forgetWorkspace', local((_event, folder) => settings.removeWorkspace(String(folder || ''))));

  // ------------------------------------------------------------------- MCP ---
  // Servers the person added. The page can list, add, remove and ask what a server offers, but
  // adding, turning on and approving tools are each confirmed in a native dialog the page cannot
  // draw or click: a page that went wrong cannot run a program on this computer or widen what a
  // server may do. Turning off and removing ask nothing (the safe direction).
  let mcpPath = process.env.PATH;
  loginShellPath().then((value) => { mcpPath = mergePath(value, process.env.PATH, FALLBACK_PATH); }).catch(() => undefined);
  const mcpAuditFile = path.join(app.getPath('userData'), 'mcp-audit.jsonl');
  const mcp = new McpManager({
    store: settings.mcpStore(), dataDir: app.getPath('userData'), pathValue: () => mcpPath,
    audit: (entry) => { try { appendFileSync(mcpAuditFile, `${JSON.stringify(entry)}\n`, { mode: 0o600 }); } catch { /* the call still ran or was refused */ } },
  });
  // What the person was last shown for each server, so approving tools can only approve exactly that.
  const discovered = new Map();
  const confirmMcp = async (message, detail, button) => {
    const english = app.getLocale().toLowerCase().startsWith('en');
    const window = getWindow();
    const options = { type: 'warning', buttons: [button, english ? 'Cancel' : '取消'], defaultId: 1, cancelId: 1, message, detail };
    const { response } = window ? await dialog.showMessageBox(window, options) : await dialog.showMessageBox(options);
    if (response !== 0) throw new Error(english ? 'Cancelled.' : '已取消。');
  };
  const mcpView = (server) => ({ ...server, status: mcp.status(server.id) });
  // What the chat asks (policy.js has already rebuilt it): the tools it may use, or one use of one.
  runMcpAction = async (call) => {
    if (call.action === 'mcp.list') return { ok: true, action: call.action, output: approvedToolList(settings.mcpServers, (id) => mcp.status(id)) };
    return { ok: true, action: call.action, output: await callApprovedTool(mcp, call.input, { by: call.input.sessionId || 'chat' }) };
  };
  const isEnglish = () => app.getLocale().toLowerCase().startsWith('en');
  const known = (id) => { const server = settings.mcpStore().get(String(id || '')); if (!server) throw new Error('That server does not exist.'); return server; };

  handle('desktop:mcpServers', async () => settings.mcpServers.map(mcpView));
  handle('desktop:mcpAddServer', async (input) => {
    const def = validateServerDefinition(input, settings.mcpServers);
    const shown = describeCommandLine(def);
    await confirmMcp(
      isEnglish() ? `Add the MCP server “${def.name}”?` : `添加 MCP 服务器“${def.name}”？`,
      isEnglish()
        ? `It is a program that runs on this computer as you whenever it is used:\n\n${shown.line}${shown.env.length ? `\n\nEnvironment variables: ${shown.env.join(', ')}` : ''}\n\nIt is added turned off; you turn it on, and choose its tools, separately. Requested from TheOne settings.`
        : `它是一个程序，每次使用时以你的身份在这台电脑上运行：\n\n${shown.line}${shown.env.length ? `\n\n环境变量：${shown.env.join('、')}` : ''}\n\n添加后默认关闭；开启和选择它的工具是另外的步骤。来自 TheOne 设置。`,
      isEnglish() ? 'Add' : '添加',
    );
    const id = settings.addMcpServer(def);
    return mcpView(settings.mcpServers.find((server) => server.id === id));
  });
  handle('desktop:mcpRemoveServer', async (id) => {
    const server = known(id);
    await mcp.stop(server.id).catch(() => undefined);
    settings.removeMcpServer(server.id);
    discovered.delete(server.id);
    return { ok: true };
  });
  handle('desktop:mcpSetEnabled', async (id, on) => {
    const server = known(id);
    if (on) {
      const shown = describeCommandLine(server);
      await confirmMcp(
        isEnglish() ? `Turn on “${server.name}”?` : `开启“${server.name}”？`,
        isEnglish() ? `This runs on this computer as you:\n\n${shown.line}` : `这会以你的身份在这台电脑上运行：\n\n${shown.line}`,
        isEnglish() ? 'Turn on' : '开启',
      );
    }
    settings.setMcpEnabled(server.id, Boolean(on));
    if (!on) { await mcp.stop(server.id).catch(() => undefined); discovered.delete(server.id); }
    mcp.reset(server.id);
    return mcpView(settings.mcpServers.find((item) => item.id === server.id));
  });
  handle('desktop:mcpDiscover', async (id) => {
    const server = known(id);
    const found = await mcp.discover(server.id);
    discovered.set(server.id, { digest: found.digest, names: new Set(found.tools.map((tool) => tool.name)), tools: found.tools, at: Date.now() });
    return { tools: found.tools, dropped: found.dropped, digest: found.digest, serverInfo: found.serverInfo };
  });
  handle('desktop:mcpApproveTools', async (id, names, digest) => {
    const server = known(id);
    const shown = discovered.get(server.id);
    // Only exactly what was just listed, and only recently: a page cannot approve a list it never showed.
    if (!shown || shown.digest !== String(digest || '') || Date.now() - shown.at > 15 * 60_000) throw new Error('Look at the server\'s tools again before choosing.');
    const chosen = Array.isArray(names) ? [...new Set(names.map(String))] : [];
    if (chosen.length > 40 || chosen.some((name) => !shown.names.has(name))) throw new Error('One of those tools is not in the list you were shown.');
    if (chosen.length) {
      await confirmMcp(
        isEnglish() ? `Let TheOne use ${chosen.length} tool${chosen.length === 1 ? '' : 's'} of “${server.name}”?` : `允许 TheOne 使用“${server.name}”的 ${chosen.length} 个工具？`,
        `${chosen.join('\n')}\n\n${isEnglish() ? 'Each call still asks you first unless you allow it on the approval card. If the server later changes its tools, they stop until you look again.' : '每次调用仍会先问你，除非你在批准卡片上允许。如果服务器之后改了工具，它们会暂停，直到你重新查看。'}`,
        isEnglish() ? 'Allow' : '允许',
      );
    }
    settings.setMcpTools(server.id, chosen, shown.digest, shown.tools);
    mcp.reset(server.id);
    await mcp.stop(server.id).catch(() => undefined);
    return mcpView(settings.mcpServers.find((item) => item.id === server.id));
  });
  handle('desktop:mcpReset', async (id) => { const server = known(id); mcp.reset(server.id); return mcpView(settings.mcpServers.find((item) => item.id === server.id)); });

  // ---------------------------------------------------------- computer use ---
  // Looking at applications the person chose. Turning it on and adding an application are each
  // confirmed in a native dialog; turning off, removing, stopping and clearing records ask nothing.
  // What can capture a window is `provider`: until one is verified on a real Mac this says "not
  // supported", every look is refused with that reason, and nothing is ever captured.
  const computerRecords = new RecordStore({ dir: path.join(app.getPath('userData'), 'computer'), retentionDays: settings.computer.retentionDays });
  const computerSessions = new ComputerSessions({ onActive: (active) => { if (onComputerActive) onComputerActive(active); } });
  // The system's own way of taking one application's window (computer/mac-provider.js, win-provider.js); none elsewhere.
  const computerProvider = computerOptions.provider || createProvider(process.platform, { desktopCapturer });
  const computerActions = createComputerActions({ settings: () => settings.computer, provider: computerProvider, sessions: computerSessions, records: computerRecords });
  runComputerAction = async (call) => {
    const output = call.action === 'computer.state' ? await computerActions.state(call.input) : call.action === 'computer.act' ? await computerActions.act(call.input) : await computerActions.screenshot(call.input);
    return { ok: true, action: call.action, output };
  };
  const computerView = () => ({ ...settings.computer, captureSupported: computerProvider.supported === true, platform: process.platform,
    // Checked on a real Mac; the Windows provider is written and tested with stand-ins but not yet run on Windows.
    captureVerified: computerProvider.supported === true && process.platform === 'darwin', halted: computerSessions.halted, records: computerRecords.count(), takeovers: computerSessions.takeoverCount });
  handle('desktop:computerState', async () => ({ ...computerView(), inputSupported: Boolean(computerProvider.input && computerProvider.input.supported), inputTrusted: computerProvider.input && computerProvider.input.supported ? await computerProvider.input.trusted().catch(() => false) : false }));
  // Acting (click, type) is a separate choice from looking, confirmed in a dialog the page cannot draw; turning it off asks nothing.
  handle('desktop:computerSetInput', async (on) => {
    if (on) {
      if (!settings.computer.enabled) throw new Error(isEnglish() ? 'Turn computer use on first.' : '请先开启电脑使用。');
      if (!(computerProvider.input && computerProvider.input.supported)) throw new Error(isEnglish() ? 'Clicking and typing is not available on this system yet.' : '这个系统暂时还不支持点击和输入。');
      await confirmMcp(
        isEnglish() ? 'Let TheOne click and type in the applications you added?' : '允许 TheOne 在你添加的应用里点击和输入吗？',
        isEnglish()
          ? 'TheOne will be able to click and type in the windows of the applications you added, only after it has looked at the window, and only one action at a time: every click, every text and every key press is shown to you first and needs your approval. It never types passwords, keys or card numbers, and refuses sign-in and payment windows. It can still make mistakes: a click can land on the wrong thing. The stop key and “Turn everything off” end it at once. This needs your permission under Accessibility in System Settings.'
          : 'TheOne 只能在看过窗口之后，在你添加的应用的窗口里点击和输入，并且一次只做一个动作：每一次点击、每一段文字、每一个按键都会先给你看，经你批准才执行。它不会输入密码、密钥或卡号，遇到登录和支付窗口会拒绝。它仍可能出错，比如点到不对的地方。停止键和“全部关闭”会立刻终止它。这需要你在系统设置的“辅助功能”里允许。',
        isEnglish() ? 'Turn on' : '开启',
      );
    }
    settings.setComputerInput(Boolean(on));
    if (!on) computerSessions.interrupt();
    return computerView();
  });
  handle('desktop:computerOpenAccessibilitySettings', async () => {
    if (process.platform !== 'darwin') return { opened: false };
    await shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility');
    return { opened: true };
  });
  // Takeover: act in one app, in this conversation, for ten minutes, without a card for each step. Only a person can start
  // it, in a native dialog this page cannot click; it needs the app to be allowed and already looked at in this conversation.
  handle('desktop:computerTakeOver', async (appName, sessionId) => {
    const name = validateApp(String(appName || ''));
    if (!settings.computer.enabled || settings.computer.allowInput !== true) throw new Error(isEnglish() ? 'Turn on clicking and typing in settings first.' : '请先在设置里开启“允许点击和输入”。');
    if (!isAllowed(settings.computer.apps, name)) throw new Error(isEnglish() ? 'That application is not in the allowed list.' : '这个应用不在允许列表里。');
    const key = normalizeApp(name);
    if (!computerSessions.isApproved(String(sessionId || ''), key)) throw new Error(isEnglish() ? 'Look at the application in this conversation first.' : '请先在这个对话里让它看过这个应用。');
    await confirmMcp(
      isEnglish() ? `Let TheOne take over ${name} for 10 minutes?` : `允许 TheOne 接管“${name}”10 分钟吗？`,
      isEnglish()
        ? 'For 10 minutes, TheOne can click, type and press keys in this application’s window in this conversation without asking for each step. Every step still appears in the chat with a new picture. It stays limited to this one application; sign-in and payment windows are refused; it never types passwords, keys or card numbers; the Return key still asks every time. The stop key, “Turn everything off” or locking the screen ends it at once. It can still make mistakes: a click can land on the wrong thing.'
        : '这 10 分钟里，TheOne 可以在这个对话里，在这个应用的窗口中点击、输入和按键，不再每一步都问你。每一步仍会在聊天里显示，并附上新的截图。它只限这一个应用；登录和支付窗口会被拒绝；不会输入密码、密钥或卡号；回车键仍然每次都问。停止键、“全部关闭”或锁屏会立刻结束接管。它仍可能出错，比如点到不对的地方。',
      isEnglish() ? 'Take over' : '接管',
    );
    return computerSessions.takeOver(String(sessionId || ''), key);
  });
  handle('desktop:computerEndTakeover', async (sessionId) => { computerSessions.endTakeover(String(sessionId || '')); return computerView(); });
  handle('desktop:computerSetEnabled', async (on) => {
    if (on) {
      await confirmMcp(
        isEnglish() ? 'Let TheOne look at applications you choose?' : '允许 TheOne 查看你选定的应用吗？',
        isEnglish()
          ? 'TheOne will be able to see the window of each application you add, one at a time. A picture it looks at is sent to the AI model so it can read it. It never sees the whole screen, cannot click or type, and every look is recorded on this computer. You can stop it at any time.'
          : '你逐个添加的应用，TheOne 才能看到它的窗口。它看过的图片会发给 AI 模型，模型才能读懂。它看不到整个屏幕，也不能点击或输入；每一次查看都会记录在这台电脑上。你随时可以叫停。',
        isEnglish() ? 'Turn on' : '开启',
      );
      computerSessions.release();
    } else {
      computerSessions.stopAll();
    }
    settings.setComputerEnabled(Boolean(on));
    return computerView();
  });
  // Opens the system's own page where the person allows TheOne to record the screen (macOS). It only opens a page.
  handle('desktop:computerOpenPermissionSettings', async () => {
    if (process.platform !== 'darwin') return { opened: false };
    await shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture');
    return { opened: true };
  });
  handle('desktop:computerAddApp', async (name) => {
    let clean;
    try { clean = validateApp(name); } catch (error) { if (error instanceof AppError) throw new Error(error.message); throw error; }
    if (!settings.computer.enabled) throw new Error(isEnglish() ? 'Turn computer use on first.' : '请先开启电脑使用。');
    await confirmMcp(
      isEnglish() ? `Let TheOne look at "${clean}"?` : `允许 TheOne 查看“${clean}”吗？`,
      isEnglish() ? 'Anything shown in that application\'s window can be seen, including private messages or documents open in it. The first look in each conversation asks you again.' : '这个应用窗口里显示的任何内容都可能被看到，包括里面打开的私人消息或文档。每个对话里第一次查看时还会再问你。',
      isEnglish() ? 'Allow' : '允许',
    );
    settings.addComputerApp(clean);
    return computerView();
  });
  handle('desktop:computerRemoveApp', async (name) => { settings.removeComputerApp(String(name || '')); computerSessions.interrupt(); return computerView(); });
  handle('desktop:computerStop', async () => { computerSessions.stopAll(); return computerView(); });
  handle('desktop:computerClearRecords', async () => { computerRecords.clear(); return computerView(); });
  // ----------------------------------------------------------------- files ---
  // Moving, copying, renaming, making folders and sending to the trash, in opened folders the person turned
  // this on for. A preview changes nothing; doing it needs the digest of the plan the person approved, and
  // the trash is the system's (nothing is ever deleted for good). Turning it on, and undoing a request, are
  // confirmed in a native dialog the page cannot draw; turning it off asks nothing.
  const filesJournal = new FileJournal(path.join(app.getPath('userData'), 'files-journal.jsonl'));
  const shortStep = (step) => ({ index: step.index, op: step.op, ...(step.from !== undefined ? { from: step.from } : {}), ...(step.to !== undefined ? { to: step.to } : {}), kind: step.kind, ...(step.entries ? { entries: step.entries, bytes: step.bytes } : {}) });
  runFilesAction = async (call) => {
    const { root, operations, approval } = call.input;
    try {
      if (call.action === 'files.plan') {
        const plan = await buildPlan({ root, operations });
        return { ok: true, action: call.action, output: { status: plan.ok ? 'plan' : 'invalid', digest: plan.digest, counts: plan.counts, steps: plan.steps.slice(0, 200).map(shortStep), problems: plan.problems.slice(0, 20), outputIsData: true } };
      }
      const result = await applyPlan({ root, operations, approvalDigest: approval && approval.digest, journal: filesJournal, trashItem: (target) => shell.trashItem(target) });
      return { ok: true, action: call.action, output: { status: result.status, id: result.id, done: result.done.length, ...(result.error ? { error: { code: result.error.code, message: result.error.message } } : {}), outputIsData: true } };
    } catch (error) {
      return { ok: true, action: call.action, output: { status: 'error', error: { code: (error && error.code) || 'failed', message: String((error && error.message) || error).slice(0, 300) }, outputIsData: true } };
    }
  };
  const filesView = () => ({ ...settings.files, journal: filesJournal.list(20).map((entry) => ({ id: entry.id, at: entry.at, root: entry.root, status: entry.status, steps: Array.isArray(entry.steps) ? entry.steps.length : 0, undone: Boolean(entry.undoneAt), undoable: entry.status === 'applied' && !entry.undoneAt && (entry.steps || []).some((step) => step.op !== 'trash') })) });
  handle('desktop:filesState', async () => filesView());
  handle('desktop:filesSetEnabled', async (on) => {
    if (on) {
      await confirmMcp(
        isEnglish() ? 'Let TheOne manage files on this computer?' : '允许 TheOne 在这台电脑上管理文件吗？',
        isEnglish()
          ? 'In folders you turn this on for, TheOne can move, copy, rename and create folders, and send files to the trash. Nothing is overwritten and nothing is deleted for good. Every change is shown to you first and needs your approval, and most can be undone from settings. Files sent to the trash are restored from the system trash.'
          : '在你开启的文件夹里，TheOne 可以移动、复制、重命名、新建文件夹，以及把文件放进废纸篓。不会覆盖任何文件，也不会永久删除。每一次改动都会先给你看，经你批准才执行，大多数可以在设置里撤销。放进废纸篓的文件要从系统废纸篓还原。',
        isEnglish() ? 'Turn on' : '开启',
      );
    }
    settings.setFilesEnabled(Boolean(on));
    return filesView();
  });
  handle('desktop:filesSetFolder', async (folder, on) => {
    const value = String(folder || '');
    if (on) {
      if (!settings.files.enabled) throw new Error(isEnglish() ? 'Turn file management on first.' : '请先开启文件管理。');
      await confirmMcp(
        isEnglish() ? `Let TheOne manage files in “${path.basename(value)}”?` : `允许 TheOne 管理“${path.basename(value)}”里的文件吗？`,
        `${value}\n\n${isEnglish() ? 'It can move, copy, rename, create folders and send files to the trash here, each time after you approve.' : '它可以在这里移动、复制、重命名、新建文件夹和把文件放进废纸篓，每次都要经你批准。'}`,
        isEnglish() ? 'Allow' : '允许',
      );
    }
    settings.setFilesFolder(value, Boolean(on));
    return filesView();
  });
  handle('desktop:filesUndo', async (id) => {
    const entry = filesJournal.get(String(id || ''));
    if (!entry) throw new Error(isEnglish() ? 'There is no such request.' : '没有这个请求。');
    const reversible = (entry.steps || []).filter((step) => step.op !== 'trash').length;
    await confirmMcp(
      isEnglish() ? `Undo ${reversible} change${reversible === 1 ? '' : 's'}?` : `撤销 ${reversible} 项改动吗？`,
      `${entry.root}\n\n${isEnglish() ? 'Moves and renames are moved back, copies and new folders are removed. Files sent to the trash are not restored: take them from the system trash.' : '移动和重命名会移回原处，复制出来的文件和新建的文件夹会被删掉。放进废纸篓的文件不会恢复，请从系统废纸篓里取回。'}`,
      isEnglish() ? 'Undo' : '撤销',
    );
    const result = await undoRequest({ id: entry.id, journal: filesJournal });
    return { undone: result.undone.length, notUndone: result.notUndone.map((step) => ({ op: step.op, from: step.from, to: step.to, reason: step.reason })), view: filesView() };
  });

  // ------------------------------------------------------- control center ---
  // One place to see what TheOne may do on this computer and what it has done, and one switch that turns
  // all of it off. Everything here only reads, or turns things off (the safe direction): nothing is asked.
  const activityFiles = { terminalAudit: path.join(app.getPath('userData'), 'terminal-audit.jsonl'), mcpAudit: mcpAuditFile, computerLog: computerRecords.log, filesJournal: filesJournal.file };
  const controlCenterView = (limit) => {
    const servers = settings.mcpServers;
    const computerState = settings.computer;
    return {
      terminal: { ...settings.terminal },
      mcp: { servers: servers.length, enabledServers: servers.filter((server) => server.enabled).length, enabledTools: servers.reduce((sum, server) => sum + (server.enabled ? server.enabledTools.length : 0), 0) },
      files: { enabled: settings.files.enabled, folders: settings.files.folders.length },
      computer: { enabled: computerState.enabled, allowInput: computerState.allowInput === true, apps: computerState.apps.length, captureSupported: computerProvider.supported === true, halted: computerSessions.halted, takeovers: computerSessions.takeoverCount },
      folders: settings.workspaces.length,
      activity: readActivity({ ...activityFiles, limit }),
    };
  };
  handle('desktop:controlCenter', async (limit) => controlCenterView(limit));
  handle('desktop:disableAllLocal', async () => {
    const stopped = { terminal: settings.terminal.enabled, mcp: 0, computer: settings.computer.enabled, files: settings.files.enabled };
    // The page can no longer send a command: the bridge checks this setting on every call, so no restart is needed.
    settings.setTerminalEnabled(false);
    for (const server of settings.mcpServers) {
      if (!server.enabled) continue;
      await mcp.stop(server.id).catch(() => undefined);
      settings.setMcpEnabled(server.id, false);
      mcp.reset(server.id);
      stopped.mcp += 1;
    }
    computerSessions.stopAll();
    settings.setComputerEnabled(false);
    settings.setFilesEnabled(false);
    return { stopped, view: controlCenterView(30) };
  });
  const computer = { stop: () => computerSessions.stopAll(), interrupt: () => computerSessions.interrupt(), sessions: computerSessions };

  return { info, mcp, computer };
}

module.exports = { registerBridge };
