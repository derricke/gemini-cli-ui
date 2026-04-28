const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const { spawn } = require('child_process');
const { GoogleGenerativeAI } = require('@google/generative-ai');

const app = express();
app.use(cors());
app.use(express.json());

const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: '*',
    methods: ['GET', 'POST']
  }
});

const isWin = process.platform === 'win32';
const GEMINI_DIR = isWin 
  ? 'C:\\Users\\derri\\commandcenter' 
  : '/mnt/c/Users/derri/commandcenter';
const CLI_MODEL_BY_TIER = {
  // Flash Tier: Gemini 3 Flash
  // Model ID: gemini-3-flash-preview
  // Use Case: Default for general coding, chat, and single-file modifications.
  flash: 'gemini-3-flash-preview',
  // Pro Tier: Gemini 3.1 Pro
  // Model ID: gemini-3.1-pro-preview
  // Use Case: Heavy lifter for Google Workspace plugin and complex MCP tool orchestration.
  pro: 'gemini-3.1-pro-preview'
};
const DEFAULT_CLI_MODEL = CLI_MODEL_BY_TIER.flash;
const ROUTER_MODEL_ID = 'gemini-3.1-flash-lite-preview';
// Trigger context compression (new session with parentSessionId) when token usage
// in a prompt response exceeds this threshold. Keeps context window healthy.
const CONTEXT_COMPRESSION_TOKEN_THRESHOLD = Number(process.env.CONTEXT_COMPRESSION_TOKEN_THRESHOLD || 300000);
const routerApiKey = process.env.GEMINI_API_KEY;
const routerClient = routerApiKey ? new GoogleGenerativeAI(routerApiKey) : null;
const routerModel = routerClient
  ? routerClient.getGenerativeModel({ model: ROUTER_MODEL_ID })
  : null;

let acpProcess = null;
const connectedSockets = new Set();
const pendingRpcRequests = new Map();
const pendingToolCalls = new Map();
let nextRpcId = 1;
let stdoutBuffer = '';
let initializePromise = null;
let isAcpInitialized = false;
let currentSessionId = null;
let sessionPromise = null;
let currentCliModel = null;
let currentSessionModelId = null;
let hasLoggedRouterFallback = false;
let pendingContextCompression = false;
// sessionStreamText: Map<sessionId, string[]> of recent agent message chunks.
const sessionStreamText = new Map();
// workspaceSessions: Map<scope, { sessionId, modelId }>
const workspaceSessions = new Map();

// usageStats: Map<modelId, { model, requests, inputTokens, cacheReads, outputTokens, agents: Map<agentName, AgentUsage> }>
const usageStats = new Map();

const recordUsage = (modelId, agentName, inputTokens, cacheReads, outputTokens) => {
  if (!usageStats.has(modelId)) {
    usageStats.set(modelId, {
      model: modelId,
      requests: 0,
      inputTokens: 0,
      cacheReads: 0,
      outputTokens: 0,
      agents: new Map()
    });
  }

  const stat = usageStats.get(modelId);
  stat.requests += 1;
  stat.inputTokens += inputTokens;
  stat.cacheReads += cacheReads;
  stat.outputTokens += outputTokens;

  if (!stat.agents.has(agentName)) {
    stat.agents.set(agentName, { requests: 0, inputTokens: 0, cacheReads: 0, outputTokens: 0 });
  }

  const agentStat = stat.agents.get(agentName);
  agentStat.requests += 1;
  agentStat.inputTokens += inputTokens;
  agentStat.cacheReads += cacheReads;
  agentStat.outputTokens += outputTokens;

  emitToSockets('usage_update', serializeUsageStats());
};

const serializeUsageStats = () => {
  const payload = {};
  for (const [modelId, stat] of usageStats) {
    const agents = {};
    for (const [agentName, a] of stat.agents) {
      agents[agentName] = { ...a };
    }
    payload[modelId] = {
      model: stat.model,
      requests: stat.requests,
      inputTokens: stat.inputTokens,
      cacheReads: stat.cacheReads,
      outputTokens: stat.outputTokens,
      agents
    };
  }
  return payload;
};

const emitToSockets = (event, payload) => {
  connectedSockets.forEach((socket) => socket.emit(event, payload));
};

const appendSessionStreamText = (sessionId, text) => {
  if (!sessionId || !text) {
    return;
  }

  if (!sessionStreamText.has(sessionId)) {
    sessionStreamText.set(sessionId, []);
  }

  const chunks = sessionStreamText.get(sessionId);
  chunks.push(text);

  // Keep a bounded recent history to prevent unbounded memory growth.
  if (chunks.length > 400) {
    chunks.splice(0, chunks.length - 400);
  }
};

const snapshotSessionStreamTextIndex = (sessionId) => {
  return sessionStreamText.get(sessionId)?.length || 0;
};

const getSessionStreamTextSince = (sessionId, startIndex) => {
  const chunks = sessionStreamText.get(sessionId) || [];
  if (startIndex < 0 || startIndex >= chunks.length) {
    return '';
  }
  return chunks.slice(startIndex).join('').trim();
};

const emitBackendError = (message, err) => {
  const detail = err ? (err.stack || err.message || String(err)) : '';
  if (detail) {
    console.error(message, detail);
  } else {
    console.error(message);
  }

  emitToSockets('chat_stream', `\n[Backend Error] ${message}${detail ? `\n${detail}` : ''}\n`);
  emitToSockets('chat_error', {
    message,
    detail,
    timestamp: new Date().toISOString()
  });
};

const settlePendingRpcRequests = (err) => {
  pendingRpcRequests.forEach(({ reject, timer }, id) => {
    clearTimeout(timer);
    reject(err);
    pendingRpcRequests.delete(id);
  });
};

const flushStdoutBuffer = (reason) => {
  const leftover = stdoutBuffer.trim();
  stdoutBuffer = '';

  if (!leftover) {
    return;
  }

  console.warn(`[ACP STDOUT PARTIAL ${reason}] ${leftover}`);
};

const parseRouterDecision = (text) => {
  if (!text) {
    throw new Error('Router returned empty output');
  }

  const trimmed = text.trim();
  const jsonText = trimmed.match(/\{[\s\S]*\}/)?.[0] || trimmed;
  const parsed = JSON.parse(jsonText);
  return parsed?.tier === 'pro' ? 'pro' : 'flash';
};

const determineRequiredModel = async (userPrompt) => {
  if (!routerModel) {
    if (!hasLoggedRouterFallback) {
      hasLoggedRouterFallback = true;
      console.warn('[Router] GEMINI_API_KEY not set for @google/generative-ai, defaulting prompts to flash tier');
    }
    return DEFAULT_CLI_MODEL;
  }

  const routingInstruction = [
    'You are a routing system for Gemini CLI ACP model selection.',
    'Return JSON only — no explanation, no markdown.',
    '',
    'TIER DEFINITIONS:',
    '- pro (gemini-3.1-pro-preview): The heavy lifter. Use for Google Workspace plugin tasks,',
    '  complex MCP tool orchestration, multi-step reasoning, deep debugging, architecture decisions,',
    '  or any prompt that requires reading multiple files and synthesizing a plan.',
    '- flash (gemini-3-flash-preview): The default. Use for general coding questions, chat,',
    '  single-file modifications, quick lookups, summarization, and simple text generation.',
    '',
    'Choose {"tier":"pro"} only when the prompt clearly demands the heavy lifter capabilities above.',
    'Choose {"tier":"flash"} for everything else.',
    `Prompt: ${JSON.stringify(userPrompt)}`
  ].join('\n');

  try {
    const response = await routerModel.generateContent(routingInstruction);
    const tier = parseRouterDecision(response.response.text());
    const selectedModel = CLI_MODEL_BY_TIER[tier] || DEFAULT_CLI_MODEL;
    console.log(`[Router] Selected ${selectedModel} for prompt`);

    const meta = response.response.usageMetadata;
    if (meta) {
      recordUsage(
        ROUTER_MODEL_ID,
        'utility_router',
        meta.promptTokenCount || 0,
        meta.cachedContentTokenCount || 0,
        meta.candidatesTokenCount || 0
      );
    }

    return selectedModel;
  } catch (err) {
    console.error('[Router] Routing failed, defaulting to flash model', err);
    return DEFAULT_CLI_MODEL;
  }
};

const sendRpcMessage = (message) => {
  if (!acpProcess?.stdin || acpProcess.stdin.destroyed || !acpProcess.stdin.writable) {
    throw new Error('ACP stdin is not writable');
  }

  const line = `${JSON.stringify(message)}\n`;
  acpProcess.stdin.write(line);
};

const sendRpcResponse = (id, result, error) => {
  const message = { jsonrpc: '2.0', id };

  if (error) {
    message.error = error;
  } else {
    message.result = result;
  }

  sendRpcMessage(message);
};

const sendRpcRequest = (method, params, options = {}) => {
  if (!acpProcess) {
    return Promise.reject(new Error('ACP process is not running'));
  }

  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : 30000;

  const id = nextRpcId++;

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingRpcRequests.delete(id);
      reject(new Error(`Timed out waiting for ACP response to ${method}`));
    }, timeoutMs);

    pendingRpcRequests.set(id, { resolve, reject, timer, method });

    try {
      console.log(`[ACP] Sending RPC request ${method} (id=${id})`);
      sendRpcMessage({
        jsonrpc: '2.0',
        id,
        method,
        params
      });
    } catch (err) {
      clearTimeout(timer);
      pendingRpcRequests.delete(id);
      reject(err);
    }
  });
};

const isMethodNotFoundError = (err, method) => {
  if (!err || err.code !== -32601) {
    return false;
  }

  const methodFromData = err.data?.method;
  return !methodFromData || methodFromData === method;
};

const sendRpcRequestWithFallback = async (attempts, options = {}) => {
  let lastErr = null;

  for (let i = 0; i < attempts.length; i += 1) {
    const attempt = attempts[i];

    try {
      return await sendRpcRequest(attempt.method, attempt.params, options);
    } catch (err) {
      lastErr = err;

      const hasMoreAttempts = i < attempts.length - 1;
      if (!hasMoreAttempts || !isMethodNotFoundError(err, attempt.method)) {
        throw err;
      }

      console.warn(`[ACP] Method ${attempt.method} not found, trying fallback ${attempts[i + 1].method}`);
    }
  }

  throw lastErr || new Error('ACP request failed');
};

const handleToolRequest = (method, params, id) => {
  const toolCallId = Date.now().toString();

  pendingToolCalls.set(toolCallId, {
    resolve: (result) => sendRpcResponse(id, result),
    reject: (err) => sendRpcResponse(id, null, {
      code: -32000,
      message: err.message || 'Tool call denied'
    })
  });

  emitToSockets('tool_request', {
    id: toolCallId,
    name: params?.name || method,
    parameters: params,
    status: 'pending'
  });
};

const handleRpcRequest = (message) => {
  console.log(`Received RPC Request: ${message.method}`, message.params);

  if (message.method === 'tool/request' || message.method === 'execute_tool') {
    handleToolRequest(message.method, message.params, message.id);
    return;
  }

  sendRpcResponse(message.id, null, {
    code: -32601,
    message: `Unsupported ACP request method: ${message.method}`
  });
};

const handleRpcNotification = (message) => {
  console.log(`Received RPC Notification: ${message.method}`, message.params);

  if (message.method === 'chat/stream' || message.method === 'text') {
    emitToSockets('chat_stream', message.params?.text || message.params || '');
    return;
  }

  if (message.method === 'session/update') {
    const sessionId = message.params?.sessionId;
    const update = message.params?.update;
    const content = update?.content;

    if (update?.sessionUpdate === 'agent_message_chunk' && content?.type === 'text' && typeof content.text === 'string') {
      appendSessionStreamText(sessionId, content.text);
      // Only stream to the chat UI for the main chat session
      if (sessionId === currentSessionId) {
        emitToSockets('chat_stream', content.text);
      }
    }
    return;
  }

  if (message.method === 'initialized' || message.method === 'ready') {
    emitToSockets('chat_stream', '\n[Backend] Gemini ACP signaled ready.\n');
  }
};

const handleRpcResponse = (message) => {
  const pending = pendingRpcRequests.get(message.id);

  if (!pending) {
    console.warn(`Received ACP response for unknown id=${message.id}`);
    return;
  }

  clearTimeout(pending.timer);
  pendingRpcRequests.delete(message.id);

  if (message.error) {
    const err = new Error(message.error.message || `ACP request ${pending.method} failed`);
    err.code = message.error.code;
    err.data = message.error.data;
    pending.reject(err);
    return;
  }

  pending.resolve(message.result);
};

const processStdoutChunk = (chunk) => {
  stdoutBuffer += chunk.toString();
  const lines = stdoutBuffer.split(/\r?\n/);
  stdoutBuffer = lines.pop() || '';

  for (const rawLine of lines) {
    const line = rawLine.trim();

    if (!line) {
      continue;
    }

    let message;

    try {
      message = JSON.parse(line);
    } catch (err) {
      console.warn(`[ACP STDOUT NON-JSON] ${line}`);
      continue;
    }

    if (message.method && Object.prototype.hasOwnProperty.call(message, 'id')) {
      handleRpcRequest(message);
      continue;
    }

    if (message.method) {
      handleRpcNotification(message);
      continue;
    }

    if (Object.prototype.hasOwnProperty.call(message, 'id')) {
      handleRpcResponse(message);
    }
  }
};

const initializeAcp = () => {
  if (isAcpInitialized) {
    return Promise.resolve();
  }

  if (initializePromise) {
    return initializePromise;
  }

  initializePromise = sendRpcRequest('initialize', {
    protocolVersion: 1,
    clientCapabilities: {
      fs: {
        readTextFile: false,
        writeTextFile: false
      }
    }
  }).then((result) => {
    isAcpInitialized = true;
    emitToSockets('chat_stream', '\n[Backend] Gemini ACP initialize completed.\n');
    return result;
  }).catch((err) => {
    initializePromise = null;
    throw err;
  });

  return initializePromise;
};

const ensureSession = () => {
  if (currentSessionId) {
    return Promise.resolve(currentSessionId);
  }

  if (sessionPromise) {
    return sessionPromise;
  }

  sessionPromise = sendRpcRequestWithFallback([
    {
      method: 'session/new',
      params: {
        cwd: GEMINI_DIR,
        mcpServers: []
      }
    },
    {
      method: 'newSession',
      params: {
        cwd: GEMINI_DIR,
        mcpServers: []
      }
    }
  ]).then((result) => {
    if (!result?.sessionId) {
      throw new Error('ACP newSession did not return a sessionId');
    }

    currentSessionId = result.sessionId;
    currentSessionModelId = result?.models?.currentModelId || currentCliModel;
    sessionPromise = null;
    emitToSockets('chat_stream', '\n[Backend] Gemini ACP session created.\n');
    return currentSessionId;
  }).catch((err) => {
    sessionPromise = null;
    throw err;
  });

  return sessionPromise;
};

const stopAcpProcess = (reason) => {
  if (!acpProcess) {
    return;
  }

  console.log(`[Backend] Stopping Gemini ACP process (${reason})`);

  flushStdoutBuffer(reason);
  initializePromise = null;
  isAcpInitialized = false;
  currentSessionId = null;
  currentSessionModelId = null;
  sessionPromise = null;
  currentCliModel = null;
  workspaceSessions.clear();
  pendingContextCompression = false;
  settlePendingRpcRequests(new Error(`ACP stopped: ${reason}`));
  pendingToolCalls.forEach(({ reject }) => reject(new Error(`ACP stopped: ${reason}`)));
  pendingToolCalls.clear();

  acpProcess.kill();
  acpProcess = null;
};

const startAcpProcess = (modelId = DEFAULT_CLI_MODEL) => {
  if (acpProcess) {
    return;
  }

  try {
    console.log(`Spawning Gemini CLI in ACP mode in ${GEMINI_DIR} with model ${modelId}`);
    // Spawn directly (without shell) to avoid shell argument interpolation risks.
    // We still need a child process because ACP JSON-RPC runs over stdio streams.
    acpProcess = spawn(isWin ? 'gemini.cmd' : 'gemini', ['--acp', '--yolo', '--model', modelId], {
      cwd: GEMINI_DIR,
      env: process.env
    });
    currentCliModel = modelId;

    console.log(`Spawned Gemini ACP process (pid=${acpProcess.pid})`);

    let receivedFirstByte = false;
    const startupTimeout = setTimeout(() => {
      if (!receivedFirstByte) {
        const msg = 'Gemini ACP produced no output within 10s — process may be stuck or --acp flag unsupported';
        console.error(msg);
        emitToSockets('chat_stream', `\n[Backend Warning] ${msg}\n`);
      }
    }, 10000);

    stdoutBuffer = '';
    initializePromise = null;
    isAcpInitialized = false;
    currentSessionId = null;
    currentSessionModelId = null;
    sessionPromise = null;

    acpProcess.stdout.on('data', (chunk) => {
      if (!receivedFirstByte) {
        receivedFirstByte = true;
        clearTimeout(startupTimeout);
        console.log(`[ACP] Received first stdout bytes from Gemini (pid=${acpProcess.pid})`);
      }

      processStdoutChunk(chunk);
    });

    acpProcess.stderr.on('data', (data) => {
      const stderrText = data.toString();
      console.error('ACP STDERR:', stderrText);
      emitToSockets('chat_stream', `\n[ACP STDERR] ${stderrText}`);
    });

    acpProcess.stdout.on('error', (err) => {
      emitBackendError('ACP stdout stream error', err);
    });

    acpProcess.stdin.on('error', (err) => {
      emitBackendError('ACP stdin stream error', err);
    });

    acpProcess.stderr.on('error', (err) => {
      emitBackendError('ACP stderr stream error', err);
    });

    acpProcess.on('error', (err) => {
      clearTimeout(startupTimeout);
      emitBackendError('Failed to start Gemini process', err);
      emitToSockets('chat_done', { code: null, reason: 'spawn_error' });
      settlePendingRpcRequests(err);
      pendingToolCalls.forEach(({ reject }) => reject(err));
      pendingToolCalls.clear();
      acpProcess = null;
      initializePromise = null;
      isAcpInitialized = false;
      currentSessionId = null;
      currentSessionModelId = null;
      sessionPromise = null;
      currentCliModel = null;
      workspaceSessions.clear();
    });

    acpProcess.on('close', (code) => {
      clearTimeout(startupTimeout);
      flushStdoutBuffer(`close:${code}`);
      console.log(`Gemini CLI exited with code ${code}`);
      if (code !== 0) {
        emitToSockets('chat_stream', `\n[Backend] Gemini CLI exited with non-zero code: ${code}\n`);
      }
      emitToSockets('chat_done', { code, reason: 'process_close' });
      settlePendingRpcRequests(new Error(`ACP process closed with code ${code}`));
      pendingToolCalls.forEach(({ reject }) => reject(new Error(`ACP process closed with code ${code}`)));
      pendingToolCalls.clear();
      acpProcess = null;
      initializePromise = null;
      isAcpInitialized = false;
      currentSessionId = null;
      currentSessionModelId = null;
      sessionPromise = null;
      currentCliModel = null;
      workspaceSessions.clear();
    });

    initializeAcp().catch((err) => {
      emitBackendError('ACP initialize failed', err);
    });
  } catch (err) {
    emitBackendError(`Failed to spawn Gemini in ${GEMINI_DIR}`, err);
    emitToSockets('chat_done', { code: null, reason: 'spawn_exception' });
  }
};

// ---------------------------------------------------------------------------
// ContextCompressionService
// Watches token usage in session/prompt response metadata. When usage exceeds
// CONTEXT_COMPRESSION_TOKEN_THRESHOLD, starts a new session using the current
// sessionId as parentSessionId so the CLI carries forward a compressed summary.
// ---------------------------------------------------------------------------

const extractTokenCount = (promptResult) => {
  if (!promptResult) return 0;
  const quota = promptResult?._meta?.quota;
  if (quota?.token_count) {
    return (quota.token_count.input_tokens || 0) + (quota.token_count.output_tokens || 0);
  }
  return (
    promptResult?.usageMetadata?.totalTokenCount ||
    promptResult?.metadata?.tokenCount ||
    promptResult?.tokenCount ||
    0
  );
};

const isRateLimitError = (err) => {
  if (!err) return false;

  const message = String(err?.message || '').toLowerCase();
  const data = JSON.stringify(err?.data || {}).toLowerCase();
  const code = Number(err?.code);

  if (code === 429) {
    return true;
  }

  return (
    message.includes('429') ||
    message.includes('rate limit') ||
    message.includes('resource_exhausted') ||
    message.includes('quota') ||
    data.includes('429') ||
    data.includes('rate limit') ||
    data.includes('resource_exhausted') ||
    data.includes('quota')
  );
};

const extractPromptText = (promptResult) => {
  const chunks = [];

  const collect = (value) => {
    if (!value) {
      return;
    }

    if (typeof value === 'string') {
      if (value.trim()) {
        chunks.push(value.trim());
      }
      return;
    }

    if (Array.isArray(value)) {
      value.forEach(collect);
      return;
    }

    if (typeof value !== 'object') {
      return;
    }

    if (typeof value.text === 'string' && value.text.trim()) {
      chunks.push(value.text.trim());
    }

    if (typeof value.content === 'string' && value.content.trim()) {
      chunks.push(value.content.trim());
    }

    if (typeof value.output === 'string' && value.output.trim()) {
      chunks.push(value.output.trim());
    }

    if (typeof value.message === 'string' && value.message.trim()) {
      chunks.push(value.message.trim());
    }

    if (value.content) collect(value.content);
    if (value.response) collect(value.response);
    if (value.output) collect(value.output);
    if (value.message) collect(value.message);
    if (value.messages) collect(value.messages);
    if (value.candidates) collect(value.candidates);
    if (value.parts) collect(value.parts);
  };

  collect(promptResult?.response);
  collect(promptResult?.output);
  collect(promptResult?.content);
  collect(promptResult?.message);
  collect(promptResult?.messages);
  collect(promptResult?.candidates);
  collect(promptResult?.result);
  collect(promptResult?.data);
  collect(promptResult?.final);
  collect(promptResult?.answer);

  const deduped = Array.from(new Set(chunks));
  return deduped.join('\n\n').trim();
};

const sanitizeEmailSummary = (summary) => {
  if (!summary || typeof summary !== 'string') {
    return '';
  }

  const trimmed = summary.trim();
  const sectionStart = trimmed.search(/(?:^|\n)(#{1,6}\s*)?(Actionable Items|Remaining Emails)\b/i);

  if (sectionStart >= 0) {
    const normalizedStart = trimmed[sectionStart] === '\n' ? sectionStart + 1 : sectionStart;
    return trimmed.slice(normalizedStart).trim();
  }

  return trimmed
    .replace(/^Here is (?:a |the )?summary of your emails[^\n]*\n*/i, '')
    .replace(/^Based on your emails[^\n]*\n*/i, '')
    .trim();
};

const recordPromptUsage = (promptResult, agentName, selectedModel) => {
  const quota = promptResult?._meta?.quota;
  if (quota) {
    const modelUsage = quota.model_usage;
    if (Array.isArray(modelUsage) && modelUsage.length > 0) {
      for (const mu of modelUsage) {
        const muModel = mu.model || currentSessionModelId || selectedModel;
        recordUsage(
          muModel,
          agentName,
          mu.token_count?.input_tokens || 0,
          mu.token_count?.cached_content_token_count || 0,
          mu.token_count?.output_tokens || 0
        );
      }
      return;
    }

    if (quota.token_count) {
      recordUsage(
        currentSessionModelId || selectedModel,
        agentName,
        quota.token_count.input_tokens || 0,
        quota.token_count.cached_content_token_count || 0,
        quota.token_count.output_tokens || 0
      );
      return;
    }
  }

  const acpMeta = promptResult?.usageMetadata;
  if (acpMeta) {
    recordUsage(
      currentSessionModelId || selectedModel,
      agentName,
      acpMeta.promptTokenCount || acpMeta.inputTokenCount || 0,
      acpMeta.cachedContentTokenCount || acpMeta.cacheReadTokenCount || 0,
      acpMeta.candidatesTokenCount || acpMeta.outputTokenCount || 0
    );
  }
};

const triggerContextCompression = async () => {
  if (pendingContextCompression || !currentSessionId || !isAcpInitialized) {
    return;
  }

  pendingContextCompression = true;
  const parentSessionId = currentSessionId;
  currentSessionId = null;
  sessionPromise = null;

  emitToSockets('chat_stream', '\n[ContextCompression] Token threshold reached — creating checkpoint session...\n');

  try {
    const result = await sendRpcRequestWithFallback([
      {
        method: 'session/new',
        params: { cwd: GEMINI_DIR, mcpServers: [], parentSessionId }
      },
      {
        method: 'newSession',
        params: { cwd: GEMINI_DIR, mcpServers: [], parentSessionId }
      }
    ]);

    if (!result?.sessionId) {
      throw new Error('session/new did not return a sessionId');
    }

    currentSessionId = result.sessionId;
    currentSessionModelId = result?.models?.currentModelId || currentCliModel;
    emitToSockets('chat_stream', '\n[ContextCompression] Context compressed. Continuing in new session.\n');
    console.log(`[ContextCompression] New session ${currentSessionId} (parent: ${parentSessionId})`);
  } catch (err) {
    currentSessionId = parentSessionId;
    console.error('[ContextCompression] Failed to create checkpoint session:', err);
    emitToSockets('chat_stream', `\n[ContextCompression] Compression failed, keeping current session: ${err.message}\n`);
  } finally {
    pendingContextCompression = false;
  }
};

const ensureAcpProcess = async () => {
  if (!acpProcess) {
    startAcpProcess(DEFAULT_CLI_MODEL);
  }

  if (!acpProcess) {
    throw new Error('Failed to start ACP process');
  }

  await initializeAcp();
  return ensureSession();
};

// Creates or reuses an isolated ACP session for workspace use — does NOT touch currentSessionId.
const ensureWorkspaceSession = async (scope, modelId) => {
  if (!acpProcess) {
    startAcpProcess(DEFAULT_CLI_MODEL);
  }
  if (!acpProcess) {
    throw new Error('Failed to start ACP process for workspace session');
  }
  await initializeAcp();

  const existing = workspaceSessions.get(scope);
  if (existing?.sessionId) {
    if (modelId && modelId !== existing.modelId) {
      try {
        await sendRpcRequest('session/set_model', { sessionId: existing.sessionId, modelId }, { timeoutMs: 30000 });
      } catch (err) {
        if (!isMethodNotFoundError(err, 'session/set_model')) {
          throw err;
        }
      }
      existing.modelId = modelId;
    }
    return existing.sessionId;
  }

  const result = await sendRpcRequestWithFallback([
    { method: 'session/new', params: { cwd: GEMINI_DIR, mcpServers: [] } },
    { method: 'newSession', params: { cwd: GEMINI_DIR, mcpServers: [] } }
  ]);

  if (!result?.sessionId) {
    throw new Error('Workspace session creation did not return a sessionId');
  }

  const sessionId = result.sessionId;
  const sessionModel = result?.models?.currentModelId || currentCliModel;

  if (modelId && modelId !== sessionModel) {
    try {
      await sendRpcRequest('session/set_model', { sessionId, modelId }, { timeoutMs: 30000 });
    } catch (err) {
      if (!isMethodNotFoundError(err, 'session/set_model')) {
        throw err;
      }
    }
  }

  workspaceSessions.set(scope, {
    sessionId,
    modelId: modelId || sessionModel
  });

  return sessionId;
};

const ensureSessionModel = async (sessionId, modelId) => {
  if (currentSessionModelId === modelId) {
    return;
  }

  try {
    await sendRpcRequest('session/set_model', {
      sessionId,
      modelId
    }, {
      timeoutMs: 30000
    });
    currentSessionModelId = modelId;
    emitToSockets('chat_stream', `\n[Backend] Session model set to ${modelId}.\n`);
  } catch (err) {
    if (!isMethodNotFoundError(err, 'session/set_model')) {
      throw err;
    }

    emitToSockets('chat_stream', `\n[Backend] session/set_model unavailable, restarting with ${modelId}.\n`);
    stopAcpProcess(`model_switch_fallback:${currentCliModel || 'none'}->${modelId}`);
    startAcpProcess(modelId);
    await initializeAcp();
    await ensureSession();
    currentSessionModelId = modelId;
  }
};



io.on('connection', (socket) => {
  console.log('Frontend connected:', socket.id);
  connectedSockets.add(socket);

  if (acpProcess && isAcpInitialized) {
    socket.emit('chat_stream', '\n[Backend] Gemini ACP process ready.\n');
  }

  socket.on('tool_response', (response) => {
    const pending = pendingToolCalls.get(response.id);

    if (!pending) {
      return;
    }

    pendingToolCalls.delete(response.id);

    if (response.status === 'approved') {
      pending.resolve({ result: 'approved by user' });
      return;
    }

    pending.reject(new Error('User denied execution'));
  });

  socket.on('chat_message', async (msg) => {
    console.log('Received message from UI:', msg);

    try {
      let selectedModel = await determineRequiredModel(msg);
      socket.emit('chat_stream', `\n[Backend] Router selected ${selectedModel}.\n`);
      const sessionId = await ensureAcpProcess();
      await ensureSessionModel(sessionId, selectedModel);

      let promptResult;
      try {
        promptResult = await sendRpcRequestWithFallback([
          {
            method: 'session/prompt',
            params: {
              sessionId,
              prompt: [
                {
                  type: 'text',
                  text: msg
                }
              ]
            }
          },
          {
            method: 'prompt',
            params: {
              sessionId,
              content: [
                {
                  type: 'text',
                  text: msg
                }
              ]
            }
          }
        ], {
          timeoutMs: 180000
        });
      } catch (err) {
        if (!(selectedModel === CLI_MODEL_BY_TIER.flash && isRateLimitError(err))) {
          throw err;
        }

        selectedModel = CLI_MODEL_BY_TIER.pro;
        socket.emit('chat_stream', `\n[Backend] Flash TPM limit hit, retrying on ${selectedModel}.\n`);
        await ensureSessionModel(sessionId, selectedModel);

        promptResult = await sendRpcRequestWithFallback([
          {
            method: 'session/prompt',
            params: {
              sessionId,
              prompt: [
                {
                  type: 'text',
                  text: msg
                }
              ]
            }
          },
          {
            method: 'prompt',
            params: {
              sessionId,
              content: [
                {
                  type: 'text',
                  text: msg
                }
              ]
            }
          }
        ], {
          timeoutMs: 180000
        });
      }

      // ContextCompressionService: check token usage and compress if needed
      const tokenCount = extractTokenCount(promptResult);
      if (tokenCount > 0) {
        console.log(`[ACP] Token usage after prompt: ${tokenCount}`);
        if (tokenCount >= CONTEXT_COMPRESSION_TOKEN_THRESHOLD) {
          await triggerContextCompression();
        }
      }

      // Record ACP prompt usage
      recordPromptUsage(promptResult, 'main', selectedModel);

      socket.emit('chat_done');
    } catch (err) {
      emitBackendError('Error sending message to ACP', err);
      socket.emit('chat_done', { code: null, reason: 'send_request_error' });
    }
  });

  socket.on('disconnect', () => {
    console.log('Frontend disconnected:', socket.id);
    connectedSockets.delete(socket);
  });
});

let isShuttingDown = false;

const shutdownBackend = (signal) => {
  if (isShuttingDown) {
    console.log(`[Backend] Shutdown already in progress (received ${signal})`);
    return;
  }

  isShuttingDown = true;
  console.log(`[Backend] Received ${signal}, shutting down`);

  // Force an exit if close callbacks never fire (e.g., stuck socket handles).
  const forceExitTimer = setTimeout(() => {
    console.error('[Backend] Forced shutdown after timeout');
    process.exit(1);
  }, 5000);

  if (typeof forceExitTimer.unref === 'function') {
    forceExitTimer.unref();
  }

  stopAcpProcess(signal);
  connectedSockets.forEach((socket) => socket.disconnect(true));
  connectedSockets.clear();

  io.close(() => {
    server.close(() => {
      clearTimeout(forceExitTimer);
      process.exit(0);
    });
  });
};

process.once('SIGINT', () => shutdownBackend('SIGINT'));
process.once('SIGTERM', () => shutdownBackend('SIGTERM'));
process.on('exit', () => stopAcpProcess('process_exit'));

app.get('/api/usage', (_req, res) => {
  res.json(serializeUsageStats());
});

app.post('/api/workspace/agenda/refresh', async (_req, res) => {
  const prompt = 'summarize my calendar agenda for today. List urgent action items first, then meetings in chronological order.';

  try {
    let selectedModel = await determineRequiredModel(prompt);
    let sessionId = await ensureWorkspaceSession('agenda', selectedModel);
    const streamStartIndex = snapshotSessionStreamTextIndex(sessionId);

    let promptResult;
    try {
      promptResult = await sendRpcRequestWithFallback([
        {
          method: 'session/prompt',
          params: {
            sessionId,
            prompt: [{ type: 'text', text: prompt }]
          }
        },
        {
          method: 'prompt',
          params: {
            sessionId,
            content: [{ type: 'text', text: prompt }]
          }
        }
      ], {
        timeoutMs: 180000
      });
    } catch (err) {
      if (!(selectedModel === CLI_MODEL_BY_TIER.flash && isRateLimitError(err))) {
        throw err;
      }

      selectedModel = CLI_MODEL_BY_TIER.pro;
      sessionId = await ensureWorkspaceSession('agenda', selectedModel);
      promptResult = await sendRpcRequestWithFallback([
        {
          method: 'session/prompt',
          params: {
            sessionId,
            prompt: [{ type: 'text', text: prompt }]
          }
        },
        {
          method: 'prompt',
          params: {
            sessionId,
            content: [{ type: 'text', text: prompt }]
          }
        }
      ], {
        timeoutMs: 180000
      });
    }

    recordPromptUsage(promptResult, 'workspace_agenda', selectedModel);

    const summary = extractPromptText(promptResult) || getSessionStreamTextSince(sessionId, streamStartIndex);
    res.json({
      prompt,
      model: selectedModel,
      summary: summary || 'Agenda summary completed, but no response text was returned in the ACP payload.',
      refreshedAt: new Date().toISOString()
    });
  } catch (err) {
    console.error('[Workspace] Failed to refresh agenda summary', err);
    res.status(500).json({
      error: 'Failed to summarize agenda from ACP',
      detail: err?.message || String(err)
    });
  }
});

app.post('/api/workspace/emails/refresh', async (_req, res) => {
  const prompt = 'summarize my emails from today. Return only the final summary with these sections when applicable: Actionable Items and Remaining Emails. Do not include any preamble, narration, tool steps, status updates, or explanation of what you are about to do. For each email, format it as a markdown link using the Gmail message URL: [Subject or brief description](https://mail.google.com/mail/u/0/#inbox/MESSAGE_ID) where MESSAGE_ID is the actual Gmail message id. List actionable items first, then remaining emails in chronological order.';

  try {
    let selectedModel = await determineRequiredModel(prompt);
    let sessionId = await ensureWorkspaceSession('emails', selectedModel);
    const streamStartIndex = snapshotSessionStreamTextIndex(sessionId);

    let promptResult;
    try {
      promptResult = await sendRpcRequestWithFallback([
        {
          method: 'session/prompt',
          params: {
            sessionId,
            prompt: [{ type: 'text', text: prompt }]
          }
        },
        {
          method: 'prompt',
          params: {
            sessionId,
            content: [{ type: 'text', text: prompt }]
          }
        }
      ], {
        timeoutMs: 180000
      });
    } catch (err) {
      if (!(selectedModel === CLI_MODEL_BY_TIER.flash && isRateLimitError(err))) {
        throw err;
      }

      selectedModel = CLI_MODEL_BY_TIER.pro;
      sessionId = await ensureWorkspaceSession('emails', selectedModel);
      promptResult = await sendRpcRequestWithFallback([
        {
          method: 'session/prompt',
          params: {
            sessionId,
            prompt: [{ type: 'text', text: prompt }]
          }
        },
        {
          method: 'prompt',
          params: {
            sessionId,
            content: [{ type: 'text', text: prompt }]
          }
        }
      ], {
        timeoutMs: 180000
      });
    }

    recordPromptUsage(promptResult, 'workspace_recent_emails', selectedModel);

    const rawSummary = extractPromptText(promptResult) || getSessionStreamTextSince(sessionId, streamStartIndex);
    const summary = sanitizeEmailSummary(rawSummary);
    res.json({
      prompt,
      model: selectedModel,
      summary: summary || 'Email summary completed, but no response text was returned in the ACP payload.',
      refreshedAt: new Date().toISOString()
    });
  } catch (err) {
    console.error('[Workspace] Failed to refresh recent emails summary', err);
    res.status(500).json({
      error: 'Failed to summarize emails from ACP',
      detail: err?.message || String(err)
    });
  }
});

const PORT = 31337;
server.listen(PORT, () => {
  console.log(`Command Center Backend running on http://localhost:${PORT}`);
  console.log(`Targeting Gemini directory: ${GEMINI_DIR}`);
  startAcpProcess(DEFAULT_CLI_MODEL);
});
