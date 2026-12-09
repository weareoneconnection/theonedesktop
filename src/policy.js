'use strict';

/**
 * Pure rules for the desktop app, kept free of Electron so they can be tested
 * with node --test.
 */

const crypto = require('node:crypto');
const path = require('node:path');
const platform = require('./platform');

const PRODUCTION_URL = 'https://www.the1os.io/os';
const LEGACY_PRODUCTION_ORIGIN = 'https://theone-eta.vercel.app';

/** The page the window loads. THEONE_DESKTOP_URL overrides it for development. */
function startUrl(env = process.env) {
  return String(env.THEONE_DESKTOP_URL || PRODUCTION_URL).trim();
}

/**
 * Origins allowed to use the local runtime.
 *
 * The window loads TheOne from the web, and the bridge it gets can start agent
 * runs that edit files on this Mac. So the bridge answers only the origin the
 * app itself was pointed at; anything the page navigates to elsewhere opens in
 * the browser instead, and gets nothing.
 */
function allowedOrigins(env = process.env) {
  // Keep the legacy origin trusted for one migration release. It now returns a
  // permanent redirect, while older saved links and explicit overrides remain
  // safe during the transition.
  const origins = new Set([new URL(PRODUCTION_URL).origin, LEGACY_PRODUCTION_ORIGIN]);
  try { origins.add(new URL(startUrl(env)).origin); } catch { /* invalid override: production only */ }
  return origins;
}

function isAllowedOrigin(url, env = process.env) {
  try {
    return allowedOrigins(env).has(new URL(url).origin);
  } catch {
    return false;
  }
}

/**
 * The window asking to start GitHub sign-in (TheOne's /api/auth/github).
 *
 * Sign-in does not happen in the window: Google and Apple refuse embedded
 * windows, and the person's browser already has their GitHub session,
 * passwords and passkeys. The app opens it in the browser instead and gets the
 * session handed back through theone://auth. Returns the page to come back
 * to, or null when the URL is not a sign-in start.
 */
function signInStart(url, env = process.env) {
  let parsed;
  try { parsed = new URL(url); } catch { return null; }
  if (!isAllowedOrigin(url, env) || parsed.pathname !== '/api/auth/github') return null;
  const returnTo = parsed.searchParams.get('returnTo') || '/os';
  return returnTo.startsWith('/') && !returnTo.startsWith('//') ? returnTo : '/os';
}

/** The one-time code from theone://auth?code=…, or null. */
function authLinkCode(link) {
  let url;
  try { url = new URL(link); } catch { return null; }
  if (url.protocol !== 'theone:' || url.hostname !== 'auth') return null;
  const code = url.searchParams.get('code') || '';
  return /^[A-Za-z0-9_-]{43}$/.test(code) ? code : null;
}

/** A PKCE-style pair: the verifier stays in the app, the challenge goes to the browser. */
function signInPair(randomBytes = crypto.randomBytes) {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

/** The TheOne path for a theone:// link: theone://task/<id>, theone://code/new, theone://os. */
function deepLinkPath(link) {
  let url;
  try { url = new URL(link); } catch { return null; }
  if (url.protocol !== 'theone:') return null;
  const parts = [url.hostname, ...url.pathname.split('/')].filter(Boolean);
  if (parts[0] === 'task' && /^[A-Za-z0-9:_-]{4,80}$/.test(parts[1] || '')) return `/os?task=${encodeURIComponent(parts[1])}`;
  if (parts[0] === 'code' && parts[1] === 'new') return '/os?code=new';
  // theone://auth is the sign-in hand-off, handled on its own.
  if (parts[0] === 'auth') return null;
  return '/os';
}

const TASK_ID = /^[A-Za-z0-9_-]{4,64}$/;
const LOCAL_PREFIX = 'local:';

function toLocalId(id) {
  return `${LOCAL_PREFIX}${id}`;
}

function fromLocalId(value) {
  const text = String(value || '');
  const id = text.startsWith(LOCAL_PREFIX) ? text.slice(LOCAL_PREFIX.length) : text;
  if (!TASK_ID.test(id)) throw new Error('invalid task id');
  return id;
}

function isInside(root, target) {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

const ENGINES = ['theone', 'claude', 'codex'];

/** The three engines, by the names the product and the runtime both use. */
function engineName(value) {
  const text = String(value || '').trim().toLowerCase();
  if (text === 'claude' || text === 'claude-agent') return 'claude';
  if (text === 'codex') return 'codex';
  return 'theone';
}

/** At most six files, 8MB each, 20MB together — the runtime's own limits. */
function localAttachments(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new Error('Attachments must be a list.');
  if (raw.length > 6) throw new Error('一次最多带 6 个附件。');
  const files = [];
  let total = 0;
  for (const item of raw) {
    const record = item && typeof item === 'object' ? item : {};
    const name = String(record.name || '').trim();
    const content = String(record.content || '');
    if (!name || !content) throw new Error('附件缺少文件名或内容。');
    const payload = content.startsWith('data:') ? content.slice(content.indexOf(',') + 1) : content;
    const bytes = Math.floor((payload.length * 3) / 4);
    if (bytes > 8 * 1024 * 1024) throw new Error(`附件“${name}”太大了（超过 8MB）。`);
    total += bytes;
    if (total > 20 * 1024 * 1024) throw new Error('附件加起来太大了（超过 20MB）。');
    files.push({ name: name.slice(0, 120), content });
  }
  return files;
}

/**
 * Whether an objective is too short to act on. Chinese says in four characters
 * what English needs a sentence for, so "修复分页测试" is a whole instruction.
 */
function objectiveTooShort(text) {
  const value = String(text || '').trim();
  const cjk = (value.match(/[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) || []).length;
  return cjk >= 4 ? false : value.length < 8;
}

/**
 * What to tell someone about an engine that cannot run yet, and the one thing
 * that would fix it. The runtime reports availability; this turns "not signed
 * in" into a button the app can actually offer.
 */
function engineAction(availability) {
  const engine = engineName(availability && availability.engine);
  const ready = Boolean(availability && availability.ready);
  if (ready) return { engine, action: 'none' };
  const detail = String((availability && availability.detail) || '');
  if (engine === 'codex') return { engine, action: detail.includes('未找到') ? 'install' : 'login' };
  if (engine === 'claude') return { engine, action: detail.includes('未安装') ? 'install' : 'key' };
  return { engine, action: 'key' };
}

/**
 * A local coding task, validated before it reaches the runtime.
 *
 * The workspace must be a folder the person picked in this app — not any path
 * the page names — so a page cannot point the agent at ~/.ssh.
 */
/** The models the task form offers. Keep in step with MODEL_OPTIONS in theone-complete. */
const CLAUDE_MODELS = ['claude-sonnet-5', 'claude-opus-5', 'claude-fable-5-1', 'claude-fable-5-2', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'];
/** OpenAI models, which only TheOne's own engine runs (the Claude CLI cannot). */
const OPENAI_MODELS = ['gpt-6-astra', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6-luna'];
const ONEAI_MODEL = /^[a-z0-9][a-z0-9._-]{0,79}:~?[a-z0-9][a-z0-9._:/-]{0,159}$/i;

function oneAICatalogueEntry(list, model) {
  const item = (Array.isArray(list) ? list : []).find((candidate) => candidate && typeof candidate === 'object' && candidate.id === model);
  if (!item) return null;
  return {
    id: model,
    provider: typeof item.provider === 'string' ? item.provider.slice(0, 80) : null,
    selectable: item.selectable === true,
    routedVia: 'oneai',
    configured: item.configured !== false,
    available: item.available !== false,
    supportsTools: item.supportsTools === true,
    supportsStreaming: item.supportsStreaming === true,
    mappingStatus: item.mappingStatus === 'approved' ? 'approved' : 'unverified',
  };
}

function isOpenAIModel(value) {
  return OPENAI_MODELS.includes(String(value || '').trim());
}

/**
 * `taskCopiesRoot` is where the runtime keeps each task's working copy. A
 * thread's next turn continues in the copy the last turn left behind, which
 * lives there rather than in a folder the person picked: without this, the
 * turn after a kept copy was refused as "not opened in TheOne". Only a copy
 * inside it is accepted, never the directory itself, which would hand one
 * task every other task's copy.
 */
function buildLocalTaskInput(body, pickedWorkspaces, taskCopiesRoot) {
  const value = body && typeof body === 'object' ? body : {};
  const objective = String(value.objective || '').trim();
  const workspacePath = String(value.workspacePath || '').trim();
  if (objectiveTooShort(objective)) throw new Error('Describe the change in at least a sentence.');
  // Follow-up turns include a compact checkpoint from the previous run. The
  // old 8k cap rejected a perfectly valid "继续" after a large task stopped
  // at its safety limit. 32k still bounds IPC/input size while leaving room
  // for that checkpoint and the person's next instruction.
  if (objective.length > 32000) throw new Error('The objective is too long (32,000 characters maximum).');
  if (!workspacePath || !path.isAbsolute(workspacePath)) throw new Error('Choose a folder on this computer.');
  const picked = (pickedWorkspaces || []).some((folder) => isInside(folder, workspacePath));
  const taskCopy = Boolean(taskCopiesRoot)
    && isInside(taskCopiesRoot, workspacePath)
    && path.resolve(taskCopiesRoot) !== path.resolve(workspacePath);
  if (!picked && !taskCopy) throw new Error('That folder was not opened in TheOne. Use "Open folder…" first.');

  const input = { objective, workspacePath };
  // Files handed to the run — a screenshot, a log, a spec. The runtime writes
  // them into the workspace before the agent starts; the caps match its own.
  const attachments = localAttachments(value.attachments);
  if (attachments.length) input.attachments = attachments;
  // A big task does not fit in the runtime's default turn limit.
  if (value.maxTurns !== undefined && value.maxTurns !== '') {
    const turns = Number(value.maxTurns);
    if (!Number.isInteger(turns) || turns < 10 || turns > 1000) throw new Error('Turn limit must be a whole number between 10 and 1,000.');
    input.maxTurns = turns;
  }
  // Which agent executes it. The runtime falls back to its own engine when the
  // chosen one is not installed or not signed in on this Mac.
  const engine = engineName(value.engine);
  if (engine !== 'theone') input.engine = engine;
  // Which Claude model it runs on. The runtime hands it to the Claude CLI as
  // --model, so only the models the form offers get through; Codex runs
  // OpenAI models and never takes one.
  const model = String(value.model || '').trim();
  if (model && engine !== 'codex') {
    // A OneAI catalogue model (provider:model) runs on TheOne's own engine through the
    // signed-in account (oneai-access.js). It is not a CLI flag, so any well-formed id passes.
    const oneAI = engine === 'theone' && ONEAI_MODEL.test(model);
    const known = oneAI || CLAUDE_MODELS.includes(model) || (engine === 'theone' && OPENAI_MODELS.includes(model));
    if (!known) throw new Error(`Unknown model: ${model.slice(0, 40)}`);
    input.model = model;
    // The runtime runs a OneAI model only with TheOne's catalogue entry for it saying it is
    // approved and can call tools; keep that one entry, by its known fields only.
    const entry = oneAI ? oneAICatalogueEntry(value.availableModels, model) : null;
    if (entry) input.availableModels = [entry];
  }
  // Keep the worktree after the run so a follow-up message in this thread
  // continues in the same copy instead of a fresh checkout. The app always
  // asks for this; dropped silently here, every local follow-up looked like
  // a brand new task with no memory of what the thread had already done.
  if (value.keepWorkspace === true) input.keepWorkspace = true;
  // Which conversation this turn belongs to. The runtime does not act on it;
  // it is kept with the task so its record says which thread it was part of.
  const threadId = String(value.threadId || '').trim();
  if (/^[A-Za-z0-9_:-]{6,80}$/.test(threadId)) input.threadId = threadId;
  const parentTaskId = String(value.parentTaskId || '').trim();
  if (/^[A-Za-z0-9_:-]{4,80}$/.test(parentTaskId)) input.parentTaskId = parentTaskId;
  // TheOne deliberately chooses whether repository-owned automatic checks
  // should run. Preserve that boolean across the desktop bridge instead of
  // relying on whichever default happens to be bundled in this OneClaw.
  if (typeof value.autoVerify === 'boolean') input.autoVerify = value.autoVerify;
  // An analysis reads and reports; the runtime runs it once, in a copy.
  if (value.analyze === true) {
    input.analyze = true;
    return input;
  }
  if (value.isolate === true) input.isolate = true;
  // Work in the person's folder itself (like Claude Code), not a copy.
  if (value.inPlace === true && value.isolate !== true) input.inPlace = true;
  const attempts = value.attempts === undefined ? 1 : Number(value.attempts);
  if (!Number.isInteger(attempts) || attempts < 1 || attempts > 3) throw new Error('Attempts must be 1, 2 or 3.');
  if (attempts > 1) {
    if (value.isolate !== true) throw new Error('Several attempts need "Work on a copy".');
    input.attempts = attempts;
  }
  const verify = String(value.verify || '').trim();
  if (verify.length > 500) throw new Error('The verify command is too long.');
  if (verify) input.verify = verify;
  const setup = String(value.setup || '').trim();
  if (setup.length > 2000) throw new Error('The setup script is too long.');
  if (setup) input.setup = setup;
  // Explore first and stop at the first change (OneClaw AgentTask.writeGate).
  // The runtime itself refuses it for anything it could not stop there.
  if (value.writeGate === true && attempts === 1) input.writeGate = true;
  return input;
}

/**
 * A request to commit and push a local folder's finished work. The runtime
 * does it in the folder itself (OneClaw code.workspace.deliver), so only a
 * folder the person opened qualifies — never one of the runtime's own copies.
 */
function buildLocalDeliverInput(body, pickedWorkspaces) {
  const value = body && typeof body === 'object' ? body : {};
  const workspacePath = String(value.workspacePath || '').trim();
  if (!workspacePath || !path.isAbsolute(workspacePath)) throw new Error('Choose a folder on this computer.');
  if (!(pickedWorkspaces || []).some((folder) => isInside(folder, workspacePath))) throw new Error('That folder was not opened in TheOne. Use "Open folder…" first.');
  const input = { workspacePath };
  const objective = String(value.objective || '').trim().slice(0, 2000);
  if (objective) input.objective = objective;
  const message = String(value.message || '').trim();
  if (message) input.message = message.slice(0, 500);
  const branch = String(value.branch || '').trim();
  if (branch) {
    if (!/^[A-Za-z0-9._/-]{1,100}$/.test(branch)) throw new Error('Not a valid branch name.');
    input.branch = branch;
  }
  if (value.openPr === false) input.openPr = false;
  // Push to the branch the folder is on (main included), no PR: only when
  // the person asked for exactly that and approved it in TheOne.
  if (value.pushCurrentBranch === true) input.pushCurrentBranch = true;
  const parentTaskId = String(value.parentTaskId || '').trim();
  if (/^[A-Za-z0-9_:-]{4,80}$/.test(parentTaskId)) input.parentTaskId = parentTaskId;
  const threadId = String(value.threadId || '').trim();
  if (/^[A-Za-z0-9_:-]{6,80}$/.test(threadId)) input.threadId = threadId;
  return input;
}

/**
 * "合并 PR": which PR, how, in a folder opened here. The runtime merges with
 * this Mac's gh only when the checks passed and GitHub allows it.
 */
function buildLocalMergeInput(body, pickedWorkspaces) {
  const value = body && typeof body === 'object' ? body : {};
  const workspacePath = String(value.workspacePath || '').trim();
  if (!workspacePath || !path.isAbsolute(workspacePath)) throw new Error('Choose a folder on this computer.');
  if (!(pickedWorkspaces || []).some((folder) => isInside(folder, workspacePath))) throw new Error('That folder was not opened in TheOne. Use "Open folder…" first.');
  const input = { workspacePath };
  const pr = String(value.pr || '').trim();
  if (pr) {
    // A number, a branch or a github.com PR link; nothing that gh would read as a flag.
    if (!/^(#?\d{1,7}|[A-Za-z0-9._/-]{1,100}|https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d{1,7})$/.test(pr) || pr.startsWith('-')) throw new Error('Not a valid pull request.');
    input.pr = pr;
  }
  if (value.method === 'merge' || value.method === 'rebase' || value.method === 'squash') input.method = value.method;
  if (value.deleteBranch === true) input.deleteBranch = true;
  const threadId = String(value.threadId || '').trim();
  if (/^[A-Za-z0-9_:-]{6,80}$/.test(threadId)) input.threadId = threadId;
  return input;
}

function plain(value, project) {
  return value && typeof value === 'object' && !Array.isArray(value) ? project(value) : null;
}

/**
 * The execution-result verification receipt is a protocol object, not prose.
 * Keep its bounded, typed evidence intact for TheOne while dropping any
 * runtime-specific fields that have not been reviewed for the desktop bridge.
 */
function compactVerification(value) {
  return plain(value, (item) => {
    const rawStatus = String(item.status || '').slice(0, 64);
    const status = ['passed', 'failed', 'insufficient', 'not_run', 'not_applicable'].includes(rawStatus)
      ? rawStatus
      : 'not_run';
    return {
      status,
      agentVerified: item.agentVerified === true,
      explicitVerifyPassed: typeof item.explicitVerifyPassed === 'boolean' ? item.explicitVerifyPassed : null,
      automaticVerifyPassed: typeof item.automaticVerifyPassed === 'boolean' ? item.automaticVerifyPassed : null,
      acceptancePassed: typeof item.acceptancePassed === 'boolean' ? item.acceptancePassed : null,
      gap: item.gap == null ? null : String(item.gap).slice(0, 200),
      noGit: item.noGit === true,
      acceptanceReason: item.acceptanceReason == null ? null : String(item.acceptanceReason).slice(0, 200),
      acceptanceSummary: item.acceptanceSummary == null ? null : String(item.acceptanceSummary).slice(0, 1000),
      acceptanceAssurance: ['independent', 'runtime_checks'].includes(item.acceptanceAssurance) ? item.acceptanceAssurance : null,
    };
  });
}

function compactChangedFiles(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 200).flatMap((item) => {
    if (typeof item === 'string') return [item.slice(0, 1000)];
    if (!item || typeof item !== 'object') return [];
    const path = String(item.path || '').slice(0, 1000);
    if (!path) return [];
    return [{ path, ...(typeof item.changed === 'boolean' ? { changed: item.changed } : {}) }];
  });
}

function boundedString(value, max = 1000) {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  return text ? text.slice(0, max) : undefined;
}

function nullableString(value, max = 1000) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  return boundedString(value, max) || null;
}

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function compactDigest(value, nullable = false) {
  if (nullable && value === null) return null;
  const text = boundedString(value, 80);
  return text && /^sha256:[a-f0-9]{64}$/.test(text) ? text : nullable ? null : '';
}

// Provider usage payloads are evidence, but they are not a safe place for
// prompts or completions. Keep only reviewed counters. In particular, fuzzy
// matches such as `output_text` and `input_prompt` must never cross the bridge.
const USAGE_COUNTER_FIELDS = new Set([
  'input_tokens', 'output_tokens', 'total_tokens', 'prompt_tokens', 'completion_tokens',
  'cached_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens',
  'cache_write_input_tokens', 'cache_write_tokens', 'cache_creation_5m_input_tokens',
  'cache_creation_1h_input_tokens', 'reasoning_tokens', 'audio_tokens',
  'accepted_prediction_tokens', 'rejected_prediction_tokens',
  'prompt_eval_count', 'eval_count',
  'inputTokens', 'outputTokens', 'cacheReadInputTokens', 'cacheCreationInputTokens',
]);
const USAGE_DETAIL_FIELDS = new Set(['input_tokens_details', 'output_tokens_details', 'cache_creation']);

function compactRawUsage(value, depth = 0) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || depth > 2) return null;
  const output = {};
  for (const key of USAGE_COUNTER_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
    const item = value[key];
    if (typeof item === 'number' && Number.isFinite(item) && item >= 0) output[key] = item;
  }
  for (const key of USAGE_DETAIL_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
    const nested = compactRawUsage(value[key], depth + 1);
    if (nested && Object.keys(nested).length) output[key] = nested;
  }
  return output;
}

const PROVIDER_RECEIPT_STRING_FIELDS = [
  'provider', 'requestedChannel', 'resolvedChannel', 'actualChannel',
  'gatewayRequestId', 'upstreamProvider', 'providerIdentityStatus',
  'requestedModel', 'resolvedModel', 'providerResponseModel', 'gatewayResponseModel',
  'providerResponseId', 'providerRequestId', 'providerEndpoint', 'actualEngine',
  'actualModel', 'invocationId', 'startedAt', 'completedAt', 'billingStatus',
];
const PROVIDER_RECEIPT_NUMBER_FIELDS = ['retryCount', 'maxRetries', 'timeoutMs', 'activeMs', 'costUsd'];
const PROVIDER_FAILURE_KINDS = new Set(['auth_invalid', 'rate_limited', 'model_unavailable', 'timeout', 'cancelled', 'unknown']);
const PROVIDER_FAILURE_SOURCES = new Set(['provider', 'gateway', 'client']);

function compactProviderEndpoint(value) {
  const text = boundedString(value, 1000);
  if (!text) return null;
  try {
    const url = new URL(text);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    return url.toString().slice(0, 1000);
  } catch {
    return null;
  }
}

function compactProviderFailure(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (!PROVIDER_FAILURE_KINDS.has(value.kind) || !PROVIDER_FAILURE_SOURCES.has(value.source)) return null;
  const statusCode = Number.isInteger(value.statusCode) && value.statusCode >= 100 && value.statusCode <= 599
    ? value.statusCode : null;
  const retryAfterMs = Number.isInteger(value.retryAfterMs) && value.retryAfterMs >= 0 && value.retryAfterMs <= 86_400_000
    ? value.retryAfterMs : null;
  return {
    kind: value.kind,
    source: value.source,
    provider: nullableString(value.provider, 80) ?? null,
    retryable: ['rate_limited', 'timeout', 'cancelled', 'unknown'].includes(value.kind),
    statusCode,
    code: nullableString(value.code, 120) ?? null,
    message: nullableString(value.message, 500) ?? null,
    requestId: nullableString(value.requestId, 200) ?? null,
    retryAfterMs,
  };
}

/** A provider proof is evidence, not a passthrough for the provider response. */
function compactProviderReceipt(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const output = {};
  for (const key of PROVIDER_RECEIPT_STRING_FIELDS) {
    if (!(key in value)) continue;
    const text = key === 'providerEndpoint' ? compactProviderEndpoint(value[key]) : nullableString(value[key], 300);
    output[key] = text;
  }
  for (const key of PROVIDER_RECEIPT_NUMBER_FIELDS) {
    if (key in value) output[key] = finiteNumber(value[key]);
  }
  for (const key of ['timedOut', 'cancelled']) if (key in value) output[key] = value[key] === true;
  if ('rawUsage' in value) output.rawUsage = compactRawUsage(value.rawUsage);
  if ('mappedUsage' in value) output.mappedUsage = compactRawUsage(value.mappedUsage);
  if ('failure' in value) output.failure = compactProviderFailure(value.failure);
  return output;
}

function compactAgentUsage(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const output = {};
  for (const key of ['inputTokens', 'outputTokens', 'llmCalls', 'cacheCreationInputTokens', 'cacheReadInputTokens']) {
    if (typeof value[key] === 'number' && Number.isFinite(value[key]) && value[key] >= 0) output[key] = value[key];
  }
  return output;
}

function compactAttempts(value) {
  if (!Array.isArray(value)) return null;
  return value.slice(0, 3).map((raw) => {
    const item = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    return {
      attempt: Number(item.attempt) || 0,
      engine: String(item.engine || '').slice(0, 100),
      model: item.model == null ? null : String(item.model).slice(0, 200),
      status: String(item.status || '').slice(0, 100),
      verifyPassed: typeof item.verifyPassed === 'boolean' ? item.verifyPassed : null,
      autoVerifyPassed: typeof item.autoVerifyPassed === 'boolean' ? item.autoVerifyPassed : null,
      acceptancePassed: typeof item.acceptancePassed === 'boolean' ? item.acceptancePassed : null,
      acceptanceReason: item.acceptanceReason == null ? null : String(item.acceptanceReason).slice(0, 200),
      timedOut: item.timedOut === true,
      settled: item.settled !== false,
      selfVerified: item.selfVerified === true,
      diffLines: Number(item.diffLines) || 0,
      llmUsage: Number(item.llmUsage) || 0,
      costUsd: finiteNumber(item.costUsd),
      costEstimated: item.costEstimated === true,
      durationMs: Number(item.durationMs) || 0,
      workspaceKept: item.workspaceKept === true,
    };
  });
}

function compactPreview(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (value.error) return { error: String(value.error).slice(0, 500) };
  const shot = (raw) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const at = String(raw.at || '').slice(0, 100);
    if (raw.ok === true && typeof raw.image === 'string' && /^data:image\/(?:jpeg|png|webp);base64,/.test(raw.image) && raw.image.length <= 2_000_000) {
      return { ok: true, image: raw.image, at };
    }
    return { ok: false, error: String(raw.error || (raw.ok === true ? 'The screenshot was too large to show.' : 'No screenshot.')).slice(0, 800), at };
  };
  return {
    url: String(value.url || '').slice(0, 500),
    command: String(value.command || '').slice(0, 500),
    before: shot(value.before),
    after: shot(value.after),
  };
}

const FAILURE_REASONS = new Set([
  'passed', 'test_failure', 'native_failure', 'timeout', 'fallback_unavailable',
  'fallback_verify_failure', 'capability_gap', 'security_rejection', 'cancelled',
  'budget_exceeded', 'explicit_verification_missing_or_failed', 'repository_check_failed',
]);

function compactFailureReason(value) {
  const text = boundedString(value, 200);
  return text && FAILURE_REASONS.has(text) ? text : null;
}

/** One model call's usage, the fields TheOne's cost ledger reads. */
function usageRecord(record) {
  const value = record && typeof record === 'object' ? record : {};
  return {
    provider: nullableString(value.provider, 100) ?? null,
    providerResponseModel: nullableString(value.providerResponseModel, 200) ?? null,
    providerResponseId: nullableString(value.providerResponseId, 300) ?? null,
    requestedModel: nullableString(value.requestedModel, 200) ?? null,
    rawUsage: compactRawUsage(value.rawUsage),
    mappedUsage: compactRawUsage(value.mappedUsage),
    costUsd: finiteNumber(value.costUsd),
  };
}

/** The same compact task shape TheOne's /api/theone/agent/task returns. */
function compactTask(raw) {
  const task = raw && typeof raw === 'object' && 'task' in raw ? raw.task : raw;
  if (!task || typeof task !== 'object') return null;
  const logs = Array.isArray(task.logs) ? task.logs.slice(-200).map(String) : [];
  const steps = Array.isArray(task.steps) ? task.steps.map((step) => {
    const output = (step && step.output) || {};
    return {
      stepId: String(step.stepId || ''),
      action: String(step.action || ''),
      status: String(step.status || ''),
      startedAt: step.startedAt ? String(step.startedAt) : undefined,
      finishedAt: step.finishedAt ? String(step.finishedAt) : undefined,
      output: {
        schemaVersion: output.schemaVersion ? String(output.schemaVersion) : undefined,
        taskId: output.taskId ? toLocalId(String(output.taskId).replace(/^local:/, '')) : undefined,
        taskMode: output.taskMode ? String(output.taskMode) : undefined,
        status: String(output.status || ''),
        verified: output.verified === true,
        verification: compactVerification(output.verification),
        verifyPassed: typeof output.verifyPassed === 'boolean' ? output.verifyPassed : null,
        // Keep the complete layered report for the person. Its duplicated
        // legacy summary stays bounded so polling does not send the same long
        // text twice; TheOne also excludes report text from the next model turn.
        summary: output.report
          ? String(output.summary || '').slice(0, 30000)
          : String(output.summary || ''),
        // The layered result (OneClaw run-outcome): a brief for the person and
        // the conversation, the runtime's own facts, a handoff for the next
        // run, and the report with its outline. Without these the page fell
        // back to printing the whole summary.
        brief: output.brief ? String(output.brief).slice(0, 2000) : undefined,
        runtimeNotice: output.runtimeNotice ? String(output.runtimeNotice).slice(0, 2000) : undefined,
        report: output.report ? String(output.report) : undefined,
        reportChars: Number.isFinite(Number(output.reportChars))
          ? Math.max(0, Number(output.reportChars))
          : output.report ? String(output.report).length : undefined,
        reportTruncated: output.reportTruncated === true,
        reportOutline: Array.isArray(output.reportOutline)
          ? output.reportOutline.slice(0, 40).map((item) => ({
            id: String(item && item.id || '').slice(0, 20), title: String(item && item.title || '').slice(0, 120),
            level: Number(item && item.level) || 1, chars: Number(item && item.chars) || 0,
          }))
          : undefined,
        outcome: plain(output.outcome, (value) => ({
          schemaVersion: String(value.schemaVersion || ''),
          state: String(value.state || '').slice(0, 40),
          files: Number(value.files) || 0, added: Number(value.added) || 0, removed: Number(value.removed) || 0,
          checks: Array.isArray(value.checks) ? value.checks.slice(0, 12).map((item) => ({ command: String(item && item.command || '').slice(0, 200), ok: Boolean(item && item.ok) })) : [],
          checksPassed: Number(value.checksPassed) || 0, checksFailed: Number(value.checksFailed) || 0,
          gap: value.gap ? String(value.gap).slice(0, 40) : null,
          failureClass: value.failureClass ? String(value.failureClass).slice(0, 60) : null,
        })),
        handoff: plain(output.handoff, (value) => ({
          schemaVersion: String(value.schemaVersion || ''),
          done: String(value.done || '').slice(0, 2000),
          changedFiles: Array.isArray(value.changedFiles) ? value.changedFiles.slice(0, 40).map((item) => String(item).slice(0, 300)) : [],
          verifyCommands: Array.isArray(value.verifyCommands) ? value.verifyCommands.slice(0, 6).map((item) => String(item).slice(0, 200)) : [],
          failingChecks: Array.isArray(value.failingChecks) ? value.failingChecks.slice(0, 6).map((item) => String(item).slice(0, 200)) : [],
          open: Array.isArray(value.open) ? value.open.slice(0, 10).map((item) => String(item).slice(0, 400)) : [],
          workspacePath: value.workspacePath ? String(value.workspacePath).slice(0, 500) : null,
        })),
        // What the summary card reads and the bridge used to drop.
        diffStatFromHead: output.diffStatFromHead ? String(output.diffStatFromHead).slice(0, 4000) : undefined,
        initialWorktreeChanges: Array.isArray(output.initialWorktreeChanges)
          ? output.initialWorktreeChanges.slice(0, 200).map((item) => ({ status: String(item && item.status || '').slice(0, 8), path: String(item && item.path || '').slice(0, 500) }))
          : undefined,
        pythonEnvironment: plain(output.pythonEnvironment, (value) => ({
          status: String(value.status || '').slice(0, 20),
          python: value.python ? String(value.python).slice(0, 200) : undefined,
          project: value.project ? String(value.project).slice(0, 500) : undefined,
          packages: typeof value.packages === 'number' ? value.packages : undefined,
          reason: value.reason ? String(value.reason).slice(0, 500) : undefined,
        })),
        mode: String(output.mode || ''),
        diff: String(output.diff || '').slice(0, 200000),
        diffStat: String(output.diffStat || '').slice(0, 4000),
        diffDigest: compactDigest(output.diffDigest, true),
        resultDigest: compactDigest(output.resultDigest),
        rollbackToken: String(output.rollbackToken || ''),
        workspaceMode: String(output.workspaceMode || ''),
        workspacePath: String(output.workspacePath || ''),
        // Whether the copy was kept is what lets the next turn of a thread
        // continue in it; without it the page believed every copy was gone
        // and sent the next turn to the original folder instead.
        workspaceKept: output.workspaceKept === true,
        // Who did the work and what it cost, as the task card shows it.
        engine: String(output.engine || ''),
        engineRequested: String(output.engineRequested || output.requestedEngine || ''),
        engineModel: output.engineModel ? String(output.engineModel) : null,
        resolvedModel: nullableString(output.resolvedModel, 200) ?? null,
        requestedEngine: String(output.requestedEngine || output.engineRequested || '').slice(0, 100),
        actualEngine: String(output.actualEngine || output.engine || '').slice(0, 100),
        requestedModel: nullableString(output.requestedModel, 200) ?? null,
        actualModel: nullableString(output.actualModel, 200) ?? null,
        providerResponseModel: nullableString(output.providerResponseModel, 200) ?? null,
        providerResponseId: nullableString(output.providerResponseId, 300) ?? null,
        providerEndpoint: nullableString(output.providerEndpoint, 1000) ?? null,
        providerRequestId: nullableString(output.providerRequestId, 300) ?? null,
        routeStatus: String(output.routeStatus || '').slice(0, 100),
        routeMismatch: output.routeMismatch === true,
        engineCostUsd: finiteNumber(output.engineCostUsd),
        engineCostEstimated: output.engineCostEstimated === true,
        totalCostUsd: finiteNumber(output.totalCostUsd),
        costKnown: output.costKnown === true,
        budgetUsd: finiteNumber(output.budgetUsd),
        budgetRemainingUsd: finiteNumber(output.budgetRemainingUsd),
        allAttemptsUsage: finiteNumber(output.allAttemptsUsage),
        changedFiles: compactChangedFiles(output.changedFiles),
        repo: String(output.repo || ''),
        prUrl: String(output.prUrl || ''),
        branch: String(output.branch || ''),
        ci: output.ci && typeof output.ci === 'object' ? output.ci : null,
        keptAttempt: typeof output.keptAttempt === 'number' ? output.keptAttempt : null,
        attempts: compactAttempts(output.attempts),
        preview: compactPreview(output.preview),
        setupOutput: String(output.setupOutput || '').slice(0, 4000),
        error: String(step.error || output.error || '').slice(0, 2000),
        // What happened to the work after the run, as the result card reads
        // it. Leaving these out made every written-back local run read "still
        // in the copy", and every local receipt "cost UNKNOWN".
        lifecycleStatus: output.lifecycleStatus ? String(output.lifecycleStatus) : undefined,
        failureClass: output.failureClass ? String(output.failureClass) : null,
        retryable: typeof output.retryable === 'boolean' ? output.retryable : null,
        nextAction: output.nextAction ? String(output.nextAction) : undefined,
        finalFailureReason: compactFailureReason(output.finalFailureReason),
        acceptancePassed: typeof output.acceptancePassed === 'boolean' ? output.acceptancePassed : null,
        acceptanceReason: output.acceptanceReason == null ? null : String(output.acceptanceReason).slice(0, 200),
        acceptanceSummary: output.acceptanceSummary == null ? null : String(output.acceptanceSummary).slice(0, 500),
        acceptanceAssurance: ['independent', 'runtime_checks'].includes(output.acceptanceAssurance) ? output.acceptanceAssurance : null,
        sourceWorkspacePath: output.sourceWorkspacePath ? String(output.sourceWorkspacePath) : undefined,
        workUnitId: boundedString(output.workUnitId, 200),
        parentTaskId: nullableString(output.parentTaskId, 200),
        continuedFromTaskId: nullableString(output.continuedFromTaskId, 200),
        runtimeOrigin: boundedString(output.runtimeOrigin, 64),
        dirtyFiles: Array.isArray(output.dirtyFiles) ? output.dirtyFiles.slice(0, 50).map(String) : undefined,
        trustedStagingWriteback: plain(output.trustedStagingWriteback, (value) => ({
          applied: value.applied === true,
          changedFiles: Array.isArray(value.changedFiles) ? value.changedFiles.slice(0, 200).map(String) : [],
        })),
        trustedStagingWritebackError: output.trustedStagingWritebackError ? String(output.trustedStagingWritebackError).slice(0, 1000) : null,
        trustedStagingConflicts: Array.isArray(output.trustedStagingConflicts)
          ? output.trustedStagingConflicts.slice(0, 100).map((item) => ({ path: String(item && item.path || ''), inFolder: String(item && item.inFolder || 'changed') }))
          : null,
        trustedStagingHeadMoved: plain(output.trustedStagingHeadMoved, (value) => ({ sourceHead: String(value.sourceHead || ''), stagingHead: String(value.stagingHead || '') })),
        verificationBinding: plain(output.verificationBinding, (value) => ({
          status: String(value.status || ''), verifiedTree: value.verifiedTree ? String(value.verifiedTree) : null,
          deliveredCommit: value.deliveredCommit ? String(value.deliveredCommit) : null, finalCommit: value.finalCommit ? String(value.finalCommit) : null, ci: value.ci ? String(value.ci) : null,
        })),
        pendingWrite: plain(output.pendingWrite, (value) => ({ tool: String(value.tool || ''), target: String(value.target || '').slice(0, 300) })),
        // A local delivery (code.workspace.deliver): what was committed and pushed where.
        commit: output.commit ? String(output.commit) : undefined,
        pushed: typeof output.pushed === 'boolean' ? output.pushed : undefined,
        base: output.base ? String(output.base) : undefined,
        compareUrl: output.compareUrl ? String(output.compareUrl) : undefined,
        message: output.message ? String(output.message).slice(0, 2000) : undefined,
        files: Array.isArray(output.files) ? output.files.slice(0, 200).map(String) : undefined,
        blocked: Array.isArray(output.blocked) ? output.blocked.slice(0, 50).map(String) : undefined,
        adoptedCopyCommits: Array.isArray(output.adoptedCopyCommits) ? output.adoptedCopyCommits.slice(0, 50).map(String) : undefined,
        // A PR merge (code.pr.merge): which PR, whether GitHub merged it, and why not.
        number: typeof output.number === 'number' ? output.number : undefined,
        title: output.title ? String(output.title).slice(0, 300) : undefined,
        head: output.head ? String(output.head) : undefined,
        mergeCommit: output.mergeCommit ? String(output.mergeCommit) : undefined,
        method: output.method ? String(output.method) : undefined,
        reason: output.reason ? String(output.reason) : undefined,
        checks: Array.isArray(output.checks) ? output.checks.slice(0, 50).map((item) => ({ name: String(item && item.name || ''), state: String(item && item.state || '') })) : undefined,
        repository: plain(output.repository, (value) => ({
          remote: value.remote ? String(value.remote) : null, branch: value.branch ? String(value.branch) : null, head: String(value.head || ''),
          upstream: value.upstream ? String(value.upstream) : null,
          behind: typeof value.behind === 'number' ? value.behind : null, ahead: typeof value.ahead === 'number' ? value.ahead : null,
        })),
        autoVerifyPassed: typeof output.autoVerifyPassed === 'boolean' ? output.autoVerifyPassed : null,
        providerReceipt: compactProviderReceipt(output.providerReceipt),
        // Usage only, for the cost receipt: no diff, summary or commands twice.
        agentReceipt: plain(output.agentReceipt, (value) => ({
          startedAt: value.startedAt ? String(value.startedAt) : undefined,
          finishedAt: value.finishedAt ? String(value.finishedAt) : undefined,
          // The agent's own tool calls: one coding step makes dozens.
          toolCalls: typeof value.toolCalls === 'number' ? value.toolCalls : undefined,
          usage: compactAgentUsage(value.usage),
          modelUsageRecords: Array.isArray(value.modelUsageRecords) ? value.modelUsageRecords.slice(0, 500).map(usageRecord) : [],
        })),
      },
    };
  }) : [];
  const planned = task.metadata && task.metadata.normalizedTask && Array.isArray(task.metadata.normalizedTask.steps) ? task.metadata.normalizedTask.steps : [];
  const agentInput = (planned.find((step) => step && ['code.patch.apply', 'code.workspace.analyze', 'code.workspace.deliver'].includes(step.action)) || {}).input || {};
  const taskThreadId = /^[A-Za-z0-9_:-]{6,80}$/.test(String(agentInput.threadId || '')) ? String(agentInput.threadId) : undefined;
  return {
    id: toLocalId(String(task.id || '')),
    status: String(task.status || ''),
    // Dispatched to stop before its first change (TheOne code/write-gate.ts).
    writeGate: agentInput.writeGate === true,
    taskName: String(task.taskName || ''),
    objective: String(agentInput.objective || '').slice(0, 2000),
    ...(taskThreadId ? { threadId: taskThreadId } : {}),
    target: String(agentInput.workspacePath || agentInput.repo || ''),
    createdAt: String(task.createdAt || ''),
    startedAt: task.startedAt ? String(task.startedAt) : '',
    completedAt: task.completedAt ? String(task.completedAt) : '',
    ...(task.updatedAt ? { updatedAt: String(task.updatedAt) } : {}),
    logs,
    steps,
  };
}

/**
 * PATH for the runtime.
 *
 * An app started from Finder inherits launchd's PATH (/usr/bin:/bin:…), so git
 * from Homebrew, node, pnpm and friends are missing and every agent command
 * that needs them fails. The login shell's PATH is merged in, then the usual
 * install locations as a fallback.
 */
function mergePath(...sources) {
  return platform.mergePath(process.platform, ...sources);
}

const FALLBACK_PATH = platform.fallbackPath();

/** Updates run in the packaged app only, unless THEONE_DESKTOP_DISABLE_UPDATES=1. */
function updatesEnabled({ isPackaged, env = process.env }) {
  if (!isPackaged) return false;
  return !['1', 'true', 'yes'].includes(String(env.THEONE_DESKTOP_DISABLE_UPDATES || '').trim().toLowerCase());
}

/** The menu item for the updater's state. */
function updateMenuItem(state) {
  switch (state && state.status) {
    case 'ready': return { label: `重启以更新到 ${state.version}`, action: 'install', enabled: true };
    case 'checking': return { label: '正在检查更新…', action: 'none', enabled: false };
    case 'downloading': return { label: `正在下载 ${state.version}（${state.progress || 0}%）`, action: 'none', enabled: false };
    case 'disabled': return { label: '检查更新…', action: 'none', enabled: false };
    default: return { label: '检查更新…', action: 'check', enabled: true };
  }
}

function looksLikeAnthropicKey(value) {
  return /^sk-ant-[A-Za-z0-9_-]{20,}$/.test(String(value || '').trim());
}

/**
 * How the runtime's Codex signs in.
 *
 * By default, with the person's own `codex login` (their ChatGPT plan) in
 * ~/.codex, which the runtime never touches. With "Codex 用 API 密钥" on, it
 * gets a Codex home of its own in the app's data folder and the OpenAI key:
 * the runtime signs Codex in there with the key, so Codex bills the key and
 * the ChatGPT login stays as it was — switching back is turning it off.
 */
function codexEnv({ openaiKey, codexUsesKey, dataDir }) {
  if (!codexUsesKey || !openaiKey) return {};
  return { OPENAI_API_KEY: openaiKey, CODEX_HOME: path.join(dataDir, 'codex-api') };
}

/**
 * What each local task cost, for the account menu's monthly total.
 *
 * Local tasks never reach the server, so the server's figure left them out:
 * a month of runs on this Mac read as "$0.00 · 0 个任务". The page prices
 * them with the same table as the task card; an engine that reports its own
 * cost (the Claude CLI) is believed over the table.
 */
function usageRows(items) {
  return (Array.isArray(items) ? items : []).flatMap((task) => {
    if (!task || typeof task !== 'object') return [];
    const step = (Array.isArray(task.steps) ? task.steps : []).find((item) => item && item.action === 'code.patch.apply');
    if (!step) return [];
    const output = step.output || {};
    const receipt = output.agentReceipt || {};
    const usage = output.usage || receipt.usage || null;
    return [{
      taskId: toLocalId(String(task.id || '')),
      createdAt: String(task.createdAt || ''),
      status: String(task.status || ''),
      engine: String(output.engine || ''),
      model: output.engineModel ? String(output.engineModel) : '',
      reportedUsd: typeof output.engineCostUsd === 'number' ? output.engineCostUsd : null,
      usage: usage && typeof usage === 'object' ? {
        inputTokens: Number(usage.inputTokens) || 0,
        outputTokens: Number(usage.outputTokens) || 0,
        cacheCreationInputTokens: Number(usage.cacheCreationInputTokens) || 0,
        cacheReadInputTokens: Number(usage.cacheReadInputTokens) || 0,
      } : null,
    }];
  });
}

/**
 * What the chat agent may run on this Mac, and where.
 *
 * The agent itself runs in the cloud; these are the bounded calls it hands
 * back to the local OneClaw runtime. Direct code turns are deliberately not
 * shell access: every payload is rebuilt here, patches are full-file and
 * path-bounded, tests are an allowlist, and the runtime stages every write.
 */
const LOCAL_AGENT_ACTIONS = new Set([
  'file.read', 'file.list', 'file.exists', 'file.search',
  'code.workspace.inspect', 'code.environment.doctor', 'code.impact.analyze', 'code.git.review',
  'code.diff.prepare', 'code.patch.apply', 'code.test.run', 'code.verify',
  // One shell command in an opened folder the person turned the terminal on for. Rebuilt in terminalCall.
  'terminal.exec',
  // The tools of the MCP servers the person turned on, and one call to them. Rebuilt in mcpCall; run in the app, not the runtime.
  'mcp.list', 'mcp.call',
  // How an application the person allowed looks, and a picture of its window. Rebuilt in computerCall; run in the app.
  'computer.state', 'computer.screenshot', 'computer.act',
  // A preview of file operations, and doing an approved one, in an opened folder the person turned file management on for. Rebuilt in filesCall.
  'files.plan', 'files.apply',
  // A gzip-tar of an opened folder's allowlisted source, for a OneHack security audit. Read-only; rebuilt in archiveCall.
  'files.archive',
]);

/**
 * Programs a saved allow rule may never name, however it is written: shells and
 * interpreters, wrappers that run other commands, and anything that deletes,
 * escalates or reaches the network. The runtime refuses the same names; this
 * list keeps a bad rule from even being sent. (Mirror of OneClaw's
 * RULE_FORBIDDEN_PROGRAMS; `python -m <checker>` is the one interpreter form a rule may use.)
 */
const RULE_FORBIDDEN = new Set([
  'sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'csh', 'tcsh', 'pwsh', 'powershell', 'cmd',
  'python', 'python2', 'python3', 'node', 'nodejs', 'deno', 'bun', 'ruby', 'perl', 'php', 'lua', 'tclsh', 'osascript', 'jshell', 'swift', 'Rscript', 'julia',
  'env', 'xargs', 'find', 'rm', 'mv', 'chmod', 'chown', 'curl', 'wget', 'sed', 'awk', 'perl', 'tee', 'eval', 'source', '.', 'exec',
  'sudo', 'su', 'doas', 'ssh', 'scp', 'sftp', 'nc', 'ncat', 'socat', 'telnet', 'dd', 'kill', 'killall', 'pkill', 'launchctl', 'systemctl', 'crontab',
  'npx', 'bunx', 'pnpx', 'dlx', 'docker', 'podman', 'brew', 'pip', 'pip3', 'busybox', 'toybox', 'open', 'defaults', 'security',
]);
const PY_CHECKERS = /^(pytest|unittest|mypy|ruff|black|flake8|pylint|isort|compileall|json\.tool|coverage|pyright)$/;
const RULE_WORD = /^[A-Za-z0-9_.@:+=%,/-]{1,64}$/;

/** The rules the page sent, kept only where they are well-formed and allowed; at most 50. */
function terminalRules(raw, root) {
  if (!Array.isArray(raw)) return [];
  const rules = [];
  for (const item of raw.slice(0, 200)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const words = Array.isArray(item.words) ? item.words.map((word) => String(word)) : [];
    if (!words.length || words.length > 6 || !words.every((word) => RULE_WORD.test(word))) continue;
    const pythonChecker = /^python[0-9.]*$/.test(words[0]) && words.length === 3 && words[1] === '-m' && PY_CHECKERS.test(words[2]);
    if (!pythonChecker && RULE_FORBIDDEN.has(words[0])) continue;
    const scope = item.scope === 'folder' ? 'folder' : 'session';
    // A folder rule belongs to one folder: this one, or it is dropped.
    if (scope === 'folder' && path.normalize(String(item.folder || '')) !== path.normalize(root)) continue;
    rules.push({ words, scope, ...(scope === 'folder' ? { folder: root } : {}), ...(item.network === true ? { network: true } : {}) });
    if (rules.length >= 50) break;
  }
  return rules;
}

/**
 * terminal.exec, rebuilt field by field. The terminal must be on, and on for
 * the opened folder this command runs in; the runtime then decides whether the
 * command itself may run, needs approval, or is refused.
 */
function terminalCall(value, pickedWorkspaces, terminal) {
  const input = value.input && typeof value.input === 'object' ? value.input : {};
  if (!terminal || terminal.enabled !== true) throw new Error('The terminal is off. Turn it on in TheOne Desktop settings.');
  const command = String(input.command ?? '');
  if (!command.trim()) throw new Error('A terminal command needs a command.');
  if (command.length > 8000 || command.includes('\0')) throw new Error('That command is too long or malformed.');
  const target = String(input.workspacePath || '').trim();
  if (!target || !path.isAbsolute(target)) throw new Error('A terminal command needs the absolute path of an opened folder.');
  const root = (pickedWorkspaces || []).find((folder) => isInside(folder, target));
  if (!root) throw new Error('That path is not inside a folder opened in TheOne.');
  if (!(terminal.folders || []).some((folder) => path.normalize(folder) === path.normalize(root))) {
    throw new Error('The terminal is not turned on for this folder. Turn it on for the folder in TheOne Desktop settings.');
  }
  let cwd;
  if (input.cwd !== undefined && String(input.cwd).trim()) {
    const raw = String(input.cwd).trim();
    if (path.isAbsolute(raw) ? !isInside(root, raw) : raw.split(/[\\/]+/).includes('..')) throw new Error('The working directory must stay inside the opened folder.');
    cwd = raw;
  }
  const approval = input.approval && typeof input.approval === 'object' && /^[0-9a-f]{64}$/.test(String(input.approval.digest || ''))
    ? { digest: String(input.approval.digest), network: input.approval.network === true }
    : undefined;
  const timeout = Number(input.timeoutMs);
  const session = String(input.sessionId || '');
  return {
    action: 'terminal.exec',
    input: {
      command,
      workspacePath: target,
      ...(cwd ? { cwd } : {}),
      mode: input.mode === 'plan' ? 'plan' : 'standard',
      ...(approval ? { approval } : {}),
      rules: terminalRules(input.rules, root),
      ...(Number.isFinite(timeout) && timeout > 0 ? { timeoutMs: Math.min(Math.max(Math.floor(timeout), 1000), 600000) } : {}),
      ...(/^[A-Za-z0-9_:-]{4,120}$/.test(session) ? { sessionId: session } : {}),
    },
  };
}

function directCodeFiles(raw) {
  if (!Array.isArray(raw) || !raw.length || raw.length > 20) throw new Error('A code patch needs 1–20 files.');
  let total = 0;
  return raw.map((entry, index) => {
    const item = entry && typeof entry === 'object' ? entry : {};
    const relative = String(item.path || '').trim();
    if (!relative || path.isAbsolute(relative) || relative.split(/[\\/]+/).includes('..')) {
      throw new Error(`files[${index}].path must stay inside the opened folder.`);
    }
    const content = String(item.content ?? '');
    if (content.length > 1024 * 1024) throw new Error(`files[${index}] is too large.`);
    total += Buffer.byteLength(content, 'utf8');
    if (total > 4 * 1024 * 1024) throw new Error('The code patch is too large.');
    return { path: relative.replace(/\\/g, '/'), content };
  });
}

const MCP_SERVER_ID = /^srv_[0-9a-f]{12}$/;
const MCP_TOOL_NAME = /^[A-Za-z0-9_.-]{1,64}$/;

/**
 * An MCP action, rebuilt field by field: the page names a server by its id, a tool by its name and
 * gives arguments. Whether that server and tool may be used is decided where they are kept (the
 * app's settings and the MCP manager), never by what the page says about them.
 */
function mcpCall(action, value) {
  const input = value.input && typeof value.input === 'object' && !Array.isArray(value.input) ? value.input : {};
  if (action === 'mcp.list') return { action, input: {} };
  // Strings only: a number that happens to look like a name is not a name.
  const server = typeof input.server === 'string' ? input.server : '';
  if (!MCP_SERVER_ID.test(server)) throw new Error('A tool call names a server by its id.');
  const tool = typeof input.tool === 'string' ? input.tool : '';
  if (!MCP_TOOL_NAME.test(tool)) throw new Error('That is not a valid tool name.');
  const args = input.arguments === undefined ? {} : input.arguments;
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Tool arguments must be an object.');
  let size;
  try { size = Buffer.byteLength(JSON.stringify(args), 'utf8'); } catch { throw new Error('Tool arguments must be plain JSON.'); }
  if (size > 256 * 1024) throw new Error('Tool arguments are too large.');
  const session = String(input.sessionId || '');
  return { action, input: { server, tool, arguments: JSON.parse(JSON.stringify(args)), ...(/^[A-Za-z0-9_:-]{4,120}$/.test(session) ? { sessionId: session } : {}) } };
}

/**
 * A computer-use action, rebuilt field by field: an application's name, the conversation, and whether
 * the person approved this look. Which applications may be looked at is decided in the app's settings.
 */
function computerCall(action, value) {
  const input = value.input && typeof value.input === 'object' && !Array.isArray(value.input) ? value.input : {};
  const raw = typeof input.app === 'string' ? input.app : '';
  const app = raw.replace(/ +/g, ' ').trim();
  // Checked as written: a newline or tab is refused, not turned into a space.
  // eslint-disable-next-line no-control-regex
  if (!app || app.length > 80 || /[\u0000-\u001f\u007f/\\]/.test(raw)) throw new Error('A screen action names one application.');
  const session = String(input.sessionId || '');
  if (action === 'computer.state') return { action, input: { app } };
  if (action === 'computer.act') {
    // One click, one text or one key, with the digest of the action the person approved. Field by field, by type.
    const kind = typeof input.kind === 'string' ? input.kind : '';
    const num = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);
    const out = { app, kind: kind.slice(0, 10), ...(/^[A-Za-z0-9_:-]{4,120}$/.test(session) ? { sessionId: session } : {}) };
    if (kind === 'click') Object.assign(out, { x: num(input.x), y: num(input.y), imageWidth: num(input.imageWidth), imageHeight: num(input.imageHeight), ...(input.double === true ? { double: true } : {}) });
    else if (kind === 'type') Object.assign(out, { text: typeof input.text === 'string' ? input.text.slice(0, 600) : '' });
    else if (kind === 'key') Object.assign(out, { key: typeof input.key === 'string' ? input.key.slice(0, 12) : '' });
    else throw new Error('A screen action is a click, some text to type or one key.');
    const digest = input.approval && typeof input.approval === 'object' && /^[0-9a-f]{64}$/.test(String(input.approval.digest || '')) ? String(input.approval.digest) : '';
    return { action, input: { ...out, ...(digest ? { approval: { digest } } : {}) } };
  }
  return { action, input: { app, ...(/^[A-Za-z0-9_:-]{4,120}$/.test(session) ? { sessionId: session } : {}), ...(input.approved === true ? { approved: true } : {}) } };
}

/**
 * files.plan / files.apply, rebuilt field by field. File management must be on, and on for the opened
 * folder; the operations are only {op, from, to} text (checked again where they are planned) and an
 * approval is only the digest of the plan the person saw.
 */
function filesCall(action, value, pickedWorkspaces, files) {
  const input = value.input && typeof value.input === 'object' && !Array.isArray(value.input) ? value.input : {};
  if (!files || files.enabled !== true) throw new Error('File management is off. Turn it on in TheOne Desktop settings.');
  const target = String(input.workspacePath || '').trim();
  if (!target || !path.isAbsolute(target)) throw new Error('File operations need the absolute path of an opened folder.');
  const root = (pickedWorkspaces || []).find((folder) => isInside(folder, target));
  if (!root) throw new Error('That path is not inside a folder opened in TheOne.');
  if (!(files.folders || []).some((folder) => path.normalize(folder) === path.normalize(root))) throw new Error('File management is not turned on for this folder. Turn it on for the folder in TheOne Desktop settings.');
  const raw = Array.isArray(input.operations) ? input.operations : [];
  if (!raw.length || raw.length > 200) throw new Error('A request has between 1 and 200 operations.');
  const operations = raw.map((item) => {
    const entry = item && typeof item === 'object' && !Array.isArray(item) ? item : {};
    const out = { op: typeof entry.op === 'string' ? entry.op.slice(0, 10) : '' };
    if (typeof entry.from === 'string') out.from = entry.from.slice(0, 1100);
    if (typeof entry.to === 'string') out.to = entry.to.slice(0, 1100);
    return out;
  });
  const digest = input.approval && typeof input.approval === 'object' && /^[0-9a-f]{64}$/.test(String(input.approval.digest || '')) ? String(input.approval.digest) : '';
  return { action, input: { root, operations, ...(action === 'files.apply' && digest ? { approval: { digest } } : {}) } };
}

/**
 * files.archive, rebuilt field by field. A read: it packs the allowlisted source of ONE opened folder so a
 * OneHack audit the person asked for has code to scan. Gated exactly like the other local reads — the path
 * must be inside a folder opened in TheOne — and nothing but that resolved root reaches the archiver.
 */
function archiveCall(value, pickedWorkspaces) {
  const input = value.input && typeof value.input === 'object' && !Array.isArray(value.input) ? value.input : {};
  const target = String(input.workspacePath || input.path || '').trim();
  if (!target || !path.isAbsolute(target)) throw new Error('Archiving needs the absolute path of an opened folder.');
  const root = (pickedWorkspaces || []).find((folder) => isInside(folder, target));
  if (!root) throw new Error('That path is not inside a folder opened in TheOne.');
  return { action: 'files.archive', input: { root } };
}

function localAgentCall(body, pickedWorkspaces, terminal, files) {
  const value = body && typeof body === 'object' ? body : {};
  const action = String(value.action || '').trim();
  if (!LOCAL_AGENT_ACTIONS.has(action)) throw new Error(`This computer does not run "${action.slice(0, 40)}" for the chat agent.`);
  if (action === 'terminal.exec') return terminalCall(value, pickedWorkspaces, terminal);
  if (action === 'mcp.list' || action === 'mcp.call') return mcpCall(action, value);
  if (action === 'computer.state' || action === 'computer.screenshot' || action === 'computer.act') return computerCall(action, value);
  if (action === 'files.plan' || action === 'files.apply') return filesCall(action, value, pickedWorkspaces, files);
  if (action === 'files.archive') return archiveCall(value, pickedWorkspaces);
  const input = value.input && typeof value.input === 'object' ? value.input : {};
  const isCodeAction = action.startsWith('code.');
  const target = String(isCodeAction ? (input.workspacePath || input.path) : input.path || '').trim();
  if (!target || !path.isAbsolute(target)) throw new Error('A local read needs an absolute path.');
  if (!(pickedWorkspaces || []).some((folder) => isInside(folder, target))) {
    throw new Error('That path is not inside a folder opened in TheOne.');
  }
  const limit = Number(input.limit);
  const bounded = Number.isFinite(limit) && limit > 0 ? { limit: Math.min(Math.floor(limit), 2000) } : {};

  if (isCodeAction) {
    if (action === 'code.workspace.inspect' || action === 'code.environment.doctor' || action === 'code.git.review') {
      return { action, input: { workspacePath: target } };
    }
    if (action === 'code.impact.analyze') {
      const seeds = Array.isArray(input.seeds)
        ? input.seeds.map((seed) => String(seed || '').trim()).filter(Boolean).slice(0, 20)
        : [];
      if (!seeds.length) throw new Error('Impact analysis needs at least one symbol or path seed.');
      return { action, input: { workspacePath: target, seeds } };
    }
    if (action === 'code.verify') return { action, input: { workspacePath: target } };
    if (action === 'code.test.run') {
      const safeScripts = new Set(['check', 'typecheck', 'lint', 'test', 'build']);
      const scripts = Array.isArray(input.scripts)
        ? input.scripts.map((script) => String(script || '').trim()).filter((script, index, all) => safeScripts.has(script) && all.indexOf(script) === index).slice(0, 4)
        : [];
      return { action, input: { workspacePath: target, ...(scripts.length ? { scripts } : {}) } };
    }
    const files = directCodeFiles(input.files);
    return {
      action,
      input: {
        workspacePath: target,
        files,
        // Never let a web page opt out of protected staging for a local write.
        ...(action === 'code.patch.apply' ? { trustedStaging: true } : {}),
      },
    };
  }

  // Rebuilt field by field rather than passed through: whatever the page
  // sends, only what this action is defined to take reaches the runtime.
  if (action === 'file.search') {
    const query = String(input.query || '').trim();
    if (!query) throw new Error('A search needs something to look for.');
    const extensions = String(input.extensions || '').trim();
    return {
      action,
      input: { path: target, query: query.slice(0, 200), ...(extensions ? { extensions: extensions.slice(0, 120) } : {}), ...bounded },
    };
  }

  return { action, input: { path: target, ...bounded } };
}

function looksLikeOpenAIKey(value) {
  const key = String(value || '').trim();
  return /^sk-[A-Za-z0-9_-]{20,}$/.test(key) && !key.startsWith('sk-ant-');
}

/** A note for a running task: plain text, not empty, not a novel. */
function steeringMessage(value) {
  const text = String(value || '').trim();
  if (!text) throw new Error('Write what the agent should take into account.');
  if (text.length > 2000) throw new Error('The note is too long (2,000 characters maximum).');
  return text;
}

module.exports = {
  buildLocalDeliverInput,
  buildLocalMergeInput,
  PRODUCTION_URL,
  OPENAI_MODELS,
  isOpenAIModel,
  looksLikeOpenAIKey,
  codexEnv,
  usageRows,
  localAgentCall,
  LOCAL_AGENT_ACTIONS,
  ENGINES,
  engineName,
  engineAction,
  localAttachments,
  objectiveTooShort,
  FALLBACK_PATH,
  startUrl,
  allowedOrigins,
  isAllowedOrigin,
  signInStart,
  authLinkCode,
  signInPair,
  deepLinkPath,
  toLocalId,
  fromLocalId,
  isInside,
  buildLocalTaskInput,
  steeringMessage,
  compactTask,
  mergePath,
  looksLikeAnthropicKey,
  updatesEnabled,
  updateMenuItem,
};
