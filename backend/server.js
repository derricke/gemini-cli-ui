require('dotenv').config();

const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const { spawn } = require('child_process');
const os = require('os');
const path = require('path');
const fs = require('fs/promises');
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
const routerEnabled = process.env.ROUTER_ENABLED !== '0' && process.env.ROUTER_ENABLED !== 'false';
// Trigger context compression (new session with parentSessionId) when token usage
// in a prompt response exceeds this threshold. Keeps context window healthy.
const CONTEXT_COMPRESSION_TOKEN_THRESHOLD = Number(process.env.CONTEXT_COMPRESSION_TOKEN_THRESHOLD || 300000);
const STREAM_COALESCE_MS = Number(process.env.STREAM_COALESCE_MS || 45);
const STREAM_COALESCE_MAX_CHARS = Number(process.env.STREAM_COALESCE_MAX_CHARS || 320);
const routerApiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
const routerClient = routerEnabled && routerApiKey ? new GoogleGenerativeAI(routerApiKey) : null;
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
let mainStreamEmitBuffer = '';
let mainStreamEmitTimer = null;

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

const flushMainStreamEmitBuffer = () => {
  if (!mainStreamEmitBuffer) {
    return;
  }

  emitToSockets('chat_stream', mainStreamEmitBuffer);
  mainStreamEmitBuffer = '';
};

const scheduleMainStreamEmitFlush = () => {
  if (mainStreamEmitTimer) {
    return;
  }

  mainStreamEmitTimer = setTimeout(() => {
    mainStreamEmitTimer = null;
    flushMainStreamEmitBuffer();
  }, STREAM_COALESCE_MS);
};

const queueMainStreamTextForEmit = (text) => {
  if (!text) {
    return;
  }

  mainStreamEmitBuffer += text;

  if (mainStreamEmitBuffer.length >= STREAM_COALESCE_MAX_CHARS || mainStreamEmitBuffer.includes('\n\n')) {
    if (mainStreamEmitTimer) {
      clearTimeout(mainStreamEmitTimer);
      mainStreamEmitTimer = null;
    }
    flushMainStreamEmitBuffer();
    return;
  }

  scheduleMainStreamEmitFlush();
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
      if (!routerEnabled) {
        console.warn('[Router] Disabled by ROUTER_ENABLED, defaulting prompts to flash tier');
      } else {
        console.warn('[Router] No GEMINI_API_KEY or GOOGLE_API_KEY set for @google/generative-ai, defaulting prompts to flash tier');
      }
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
        queueMainStreamTextForEmit(content.text);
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
  if (mainStreamEmitTimer) {
    clearTimeout(mainStreamEmitTimer);
    mainStreamEmitTimer = null;
  }
  mainStreamEmitBuffer = '';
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

const extractMessageTokenBreakdown = (promptResult) => {
  const quotaTokenCount = promptResult?._meta?.quota?.token_count;
  if (quotaTokenCount) {
    return {
      inputTokens: quotaTokenCount.input_tokens || 0,
      outputTokens: quotaTokenCount.output_tokens || 0
    };
  }

  const acpMeta = promptResult?.usageMetadata;
  return {
    inputTokens: acpMeta?.promptTokenCount || acpMeta?.inputTokenCount || 0,
    outputTokens: acpMeta?.candidatesTokenCount || acpMeta?.outputTokenCount || 0
  };
};

const parseSimpleList = (rawText) => {
  if (!rawText || typeof rawText !== 'string') {
    return [];
  }

  const items = [];
  const seen = new Set();
  const lines = rawText.split(/\r?\n/);

  for (const line of lines) {
    let text = line.trim();
    if (!text || text === '```') {
      continue;
    }

    if (text.startsWith('#') || text.startsWith('>')) {
      continue;
    }

    if (text.includes('|')) {
      const columns = text
        .split('|')
        .map((part) => part.trim())
        .filter(Boolean);

      if (columns.length > 0 && !/^[-:]+$/.test(columns[0])) {
        text = columns[0];
      }
    }

    text = text
      .replace(/^[-*]\s+/, '')
      .replace(/^\d+\.\s+/, '')
      .replace(/^`([^`]+)`$/, '$1')
      .trim();

    if (!text || text.length < 2) {
      continue;
    }

    if (
      /^\/?(?:mcp|skills)\s+list/i.test(text) ||
      /^(available|configured|installed|loaded|here are|name\b|server\b)/i.test(text)
    ) {
      continue;
    }

    if (!seen.has(text.toLowerCase())) {
      seen.add(text.toLowerCase());
      items.push(text);
    }
  }

  return items.slice(0, 50);
};

const extractSkillNames = (items) => {
  const names = [];
  const seen = new Set();

  for (const item of items) {
    const match = item.match(/^([A-Za-z0-9][A-Za-z0-9._-]*)/);
    if (!match) {
      continue;
    }

    const name = match[1];
    const key = name.toLowerCase();
    if (seen.has(key)) {
      continue;
    }

    seen.add(key);
    names.push(name);
  }

  return names;
};

const runGeminiCliCommand = (args, timeoutMs = 15000) => new Promise((resolve, reject) => {
  const command = isWin ? 'gemini.cmd' : 'gemini';
  const child = spawn(command, args, {
    cwd: GEMINI_DIR,
    env: process.env,
    shell: false,
    windowsHide: true
  });

  let stdout = '';
  let stderr = '';
  let finished = false;

  const timer = setTimeout(() => {
    if (finished) {
      return;
    }

    finished = true;
    child.kill('SIGTERM');
    reject(new Error(`Gemini CLI command timed out: ${command} ${args.join(' ')}`));
  }, timeoutMs);

  child.stdout.on('data', (chunk) => {
    stdout += chunk.toString();
  });

  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
  });

  child.on('error', (err) => {
    if (finished) {
      return;
    }

    finished = true;
    clearTimeout(timer);
    reject(err);
  });

  child.on('close', (code) => {
    if (finished) {
      return;
    }

    finished = true;
    clearTimeout(timer);

    if (code !== 0) {
      reject(new Error(`Gemini CLI exited with code ${code}: ${stderr || stdout}`));
      return;
    }

    resolve({
      stdout,
      stderr
    });
  });
});

const parseMcpNamesFromCliOutput = (output) => {
  const names = [];
  const seen = new Set();
  const lines = (output || '').split(/\r?\n/);

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || /^configured mcp servers:?$/i.test(trimmed)) {
      continue;
    }

    const match = trimmed.match(/^(?:[✓*\-]\s+)?([A-Za-z0-9][A-Za-z0-9._-]*)(?:\s|:|$)/);
    if (!match) {
      continue;
    }

    const name = match[1];
    const key = name.toLowerCase();
    if (seen.has(key)) {
      continue;
    }

    seen.add(key);
    names.push(name);
  }

  return names;
};

const listMcpServersFromCli = async () => {
  const { stdout, stderr } = await runGeminiCliCommand(['mcp', 'list']);
  return parseMcpNamesFromCliOutput(`${stdout}\n${stderr}`);
};

const listSkillsFromCli = async () => {
  const { stdout, stderr } = await runGeminiCliCommand(['skills', 'list', '--all']);
  const parsed = parseSimpleList(`${stdout}\n${stderr}`);
  return extractSkillNames(parsed);
};

const runWorkspacePrompt = async (scope, prompt, agentName) => {
  // Always use flash for internal workspace utility prompts — never call the router API for these.
  let selectedModel = DEFAULT_CLI_MODEL;
  let sessionId = await ensureWorkspaceSession(scope, selectedModel);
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
    sessionId = await ensureWorkspaceSession(scope, selectedModel);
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

  recordPromptUsage(promptResult, agentName, selectedModel);

  const streamedText = getSessionStreamTextSince(sessionId, streamStartIndex);
  const text = streamedText || extractPromptText(promptResult);

  return {
    model: selectedModel,
    text: text || ''
  };
};

const listSubdirectories = async (parentDir) => {
  try {
    const entries = await fs.readdir(parentDir, { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch {
    return [];
  }
};

const fileExists = async (filePath) => {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
};

const listInstalledSkills = async () => {
  const home = os.homedir();
  const collected = new Set();

  const copilotSkillsRoot = path.join(home, '.copilot', 'skills');
  const copilotSkillDirs = await listSubdirectories(copilotSkillsRoot);
  for (const skillName of copilotSkillDirs) {
    const skillFile = path.join(copilotSkillsRoot, skillName, 'SKILL.md');
    if (await fileExists(skillFile)) {
      collected.add(skillName);
    }
  }

  const extensionRoots = [
    path.join(home, '.vscode-server', 'extensions'),
    path.join(home, '.vscode-server-insiders', 'extensions'),
    path.join(home, '.vscode', 'extensions')
  ];

  for (const extensionsRoot of extensionRoots) {
    const extensionDirs = await listSubdirectories(extensionsRoot);
    for (const extDir of extensionDirs) {
      const candidateSkillsRoots = [
        path.join(extensionsRoot, extDir, 'src', 'lm', 'skills'),
        path.join(extensionsRoot, extDir, 'dist', 'lm', 'skills'),
        path.join(extensionsRoot, extDir, 'lm', 'skills'),
        path.join(extensionsRoot, extDir, 'skills')
      ];

      for (const skillsRoot of candidateSkillsRoots) {
        const skillDirs = await listSubdirectories(skillsRoot);
        for (const skillName of skillDirs) {
          const skillFile = path.join(skillsRoot, skillName, 'SKILL.md');
          if (await fileExists(skillFile)) {
            collected.add(skillName);
          }
        }
      }
    }
  }

  return Array.from(collected).sort((a, b) => a.localeCompare(b));
};

const readJsonFile = async (filePath) => {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
};

const normalizeNameList = (values) => {
  const names = new Set();

  for (const value of values) {
    if (typeof value !== 'string') {
      continue;
    }

    const name = value.trim();
    if (!name) {
      continue;
    }

    names.add(name);
  }

  return Array.from(names).sort((a, b) => a.localeCompare(b));
};

const listConfiguredMcpServers = async () => {
  const home = os.homedir();
  const configPaths = [
    path.join(home, '.gemini', 'settings.json'),
    path.join(home, '.gemini', 'config.json'),
    path.join(home, '.config', 'gemini', 'settings.json'),
    path.join(GEMINI_DIR, '.gemini', 'settings.json'),
    path.join(GEMINI_DIR, '.gemini', 'config.json')
  ];

  const collected = new Set();

  for (const configPath of configPaths) {
    const parsed = await readJsonFile(configPath);
    if (!parsed || typeof parsed !== 'object') {
      continue;
    }

    const mcpServers = parsed.mcpServers || parsed.mcp_servers || parsed.mcp;
    if (!mcpServers || typeof mcpServers !== 'object') {
      continue;
    }

    for (const name of Object.keys(mcpServers)) {
      if (typeof name === 'string' && name.trim()) {
        collected.add(name.trim());
      }
    }
  }

  return Array.from(collected).sort((a, b) => a.localeCompare(b));
};

const extractMcpServerNames = (items) => {
  const names = [];
  const seen = new Set();

  for (const item of items) {
    if (typeof item !== 'string') {
      continue;
    }

    const token = item.trim().split(/\s+/)[0] || '';
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(token)) {
      continue;
    }

    const normalized = token.toLowerCase();
    if (
      normalized === 'name' ||
      normalized === 'names' ||
      normalized === 'server' ||
      normalized === 'servers' ||
      normalized === 'mcp'
    ) {
      continue;
    }

    if (!seen.has(normalized)) {
      seen.add(normalized);
      names.push(token);
    }
  }

  return names;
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

const sanitizeAgendaSummary = (summary) => {
  if (!summary || typeof summary !== 'string') {
    return '';
  }

  let cleaned = summary.trim();

  // Strip leading tool-intent narration frequently produced by MCP planning.
  cleaned = cleaned.replace(/^(?:\s*I will[^.!?]*[.!?]\s*)+/i, '').trim();

  const sectionStart = cleaned.search(/(?:^|\n)(#{1,6}\s*)?(Urgent Action Items|Actionable Items|Meetings|Today's Agenda)\b/i);
  if (sectionStart >= 0) {
    const normalizedStart = cleaned[sectionStart] === '\n' ? sectionStart + 1 : sectionStart;
    return cleaned.slice(normalizedStart).trim();
  }

  return cleaned;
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

    const runMainChatPrompt = async (msg, { socket = null } = {}) => {
      let selectedModel = await determineRequiredModel(msg);
      if (socket) {
        socket.emit('chat_meta', { model: selectedModel });
      }

      const sessionId = await ensureAcpProcess();
      await ensureSessionModel(sessionId, selectedModel);
      const streamStartIndex = snapshotSessionStreamTextIndex(sessionId);

      const runPromptWithModel = async (modelId) => {
        await ensureSessionModel(sessionId, modelId);
        if (socket) {
          socket.emit('chat_meta', { model: modelId });
        }

        return sendRpcRequestWithFallback([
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
      };

      let promptResult;
      try {
        promptResult = await runPromptWithModel(selectedModel);
      } catch (err) {
        if (!(selectedModel === CLI_MODEL_BY_TIER.flash && isRateLimitError(err))) {
          throw err;
        }

        selectedModel = CLI_MODEL_BY_TIER.pro;
        promptResult = await runPromptWithModel(selectedModel);
      }

      const tokenBreakdown = extractMessageTokenBreakdown(promptResult);
      if (socket) {
        socket.emit('chat_meta', {
          model: selectedModel,
          ...tokenBreakdown
        });
      }

      const tokenCount = extractTokenCount(promptResult);
      if (tokenCount > 0) {
        console.log(`[ACP] Token usage after prompt: ${tokenCount}`);
        if (tokenCount >= CONTEXT_COMPRESSION_TOKEN_THRESHOLD) {
          await triggerContextCompression();
        }
      }

      recordPromptUsage(promptResult, 'main', selectedModel);

      const streamedText = getSessionStreamTextSince(sessionId, streamStartIndex);
      const reply = streamedText || extractPromptText(promptResult) || '';

      flushMainStreamEmitBuffer();

      if (socket) {
        socket.emit('chat_done');
      }

      return {
        model: selectedModel,
        reply,
        inputTokens: tokenBreakdown.inputTokens || 0,
        outputTokens: tokenBreakdown.outputTokens || 0
      };
    };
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

  ensureAcpProcess().catch((err) => {
    emitBackendError('Failed to initialize ACP session on socket connect', err);
  });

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
      await runMainChatPrompt(msg, { socket });
    } catch (err) {
      emitBackendError('Error sending message to ACP', err);
      flushMainStreamEmitBuffer();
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

app.post('/api/chat', async (req, res) => {
  const msg = req.body?.message || req.body?.prompt || req.query?.message || req.query?.prompt;

  if (!msg || typeof msg !== 'string' || !msg.trim()) {
    res.status(400).json({
      error: 'Missing message'
    });
    return;
  }

  try {
    const result = await runMainChatPrompt(msg.trim());
    res.json({
      message: msg.trim(),
      model: result.model,
      reply: result.reply,
      inputTokens: result.inputTokens,
      outputTokens: result.outputTokens,
      refreshedAt: new Date().toISOString()
    });
  } catch (err) {
    console.error('[Backend] Failed to handle direct chat request', err);
    flushMainStreamEmitBuffer();
    res.status(500).json({
      error: 'Failed to handle chat request',
      detail: err?.message || String(err)
    });
  }
});

app.post('/api/workspace/agenda/refresh', async (_req, res) => {
  const prompt = 'summarize my calendar agenda for today. Return only the final summary content with no preamble, no narration, no tool steps, and no status updates. List urgent action items first, then meetings in chronological order.';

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

    const streamedSummary = getSessionStreamTextSince(sessionId, streamStartIndex);
    const rawSummary = streamedSummary || extractPromptText(promptResult);
    const summary = sanitizeAgendaSummary(rawSummary);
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

    const streamedSummary = getSessionStreamTextSince(sessionId, streamStartIndex);
    const rawSummary = streamedSummary || extractPromptText(promptResult);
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

app.get('/api/workspace/mcp', async (_req, res) => {
  try {
    const sources = [];
    let fromCli = [];
    try {
      fromCli = await listMcpServersFromCli();
      if (fromCli.length > 0) {
        sources.push('gemini_cli');
      }
    } catch {
      // Keep returning deterministic sources if CLI fetch fails.
    }

    const fromConfig = await listConfiguredMcpServers();
    if (fromConfig.length > 0) {
      sources.push('config');
    }

    const items = normalizeNameList([...fromCli, ...fromConfig]);

    res.json({
      items,
      source: sources.length > 0 ? sources.join('+') : 'none',
      promptModel: null,
      refreshedAt: new Date().toISOString()
    });
  } catch (err) {
    console.error('[Workspace] Failed to fetch MCP list', err);
    res.status(500).json({
      error: 'Failed to list MCP servers',
      detail: err?.message || String(err)
    });
  }
});

app.get('/api/workspace/skills', async (_req, res) => {
  try {
    const sources = [];
    let fromCli = [];
    try {
      fromCli = await listSkillsFromCli();
      if (fromCli.length > 0) {
        sources.push('gemini_cli');
      }
    } catch {
      // Keep returning deterministic sources if CLI fetch fails.
    }

    const fromFilesystem = await listInstalledSkills();
    if (fromFilesystem.length > 0) {
      sources.push('filesystem');
    }

    const skills = normalizeNameList([...fromCli, ...fromFilesystem]);

    res.json({
      skills,
      source: sources.length > 0 ? sources.join('+') : 'none',
      promptModel: null,
      refreshedAt: new Date().toISOString()
    });
  } catch (err) {
    console.error('[Workspace] Failed to fetch skills list', err);
    res.status(500).json({
      error: 'Failed to list skills',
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
