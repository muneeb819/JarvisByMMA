/**
 * JARVIS Server - WebSocket & HTTP backend for real-time voice assistant
 */

import 'dotenv/config';
import { WebSocketServer, WebSocket } from 'ws';
import { createServer, type IncomingMessage, type ServerResponse } from 'http';
import { existsSync, readFileSync, statSync } from 'fs';
import { fileURLToPath } from 'url';
import path, { dirname, extname } from 'path';
import { randomUUID } from 'crypto';
import { z } from 'zod';
import type {
  JarvisConfig,
  ServerMessage,
  VoiceCommand,
  AssistantResponse,
  ConversationMessage
} from '../shared/types.js';
import { DEFAULT_CONFIG } from '../shared/types.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const CLIENT_DIST_DIR = path.resolve(__dirname, '../../dist-client');
const MAX_HISTORY_MESSAGES = 40;
const CONTEXT_WINDOW_MESSAGES = 10;
const LLM_TIMEOUT_MS = 30_000;
const WS_MAX_PAYLOAD_BYTES = 64 * 1024;
const WS_HEARTBEAT_INTERVAL_MS = 30_000;

function parsePort(rawPort: string | undefined): number {
  if (rawPort === undefined || rawPort === '') return 3001;
  if (!/^\d+$/.test(rawPort.trim())) {
    const err = new RangeError(`Invalid PORT "${rawPort}": must be an integer between 1 and 65535`);
    (err as NodeJS.ErrnoException).code = 'ERR_SOCKET_BAD_PORT';
    throw err;
  }
  const parsed = Number(rawPort.trim());
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    const err = new RangeError(`Invalid PORT "${rawPort}": must be between 1 and 65535`);
    (err as NodeJS.ErrnoException).code = 'ERR_SOCKET_BAD_PORT';
    throw err;
  }
  return parsed;
}

const PORT = parsePort(process.env.PORT);
const HOST = process.env.HOST || '0.0.0.0';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2'
};

// In-memory session store (use Redis/sticky sessions if horizontally scaling)
const sessions = new Map<string, Session>();

interface Session {
  id: string;
  ws: WebSocket;
  config: JarvisConfig;
  history: ConversationMessage[];
  isAlive: boolean;
}

function generateId(): string {
  return `${Date.now()}-${randomUUID().slice(0, 8)}`;
}

function sanitizeConfig(config: JarvisConfig): Omit<JarvisConfig, 'apiKey'> {
  const { apiKey: _redacted, ...safeConfig } = config;
  return safeConfig;
}

function broadcast(session: Session, message: ServerMessage): void {
  if (session.ws.readyState === WebSocket.OPEN) {
    try {
      session.ws.send(JSON.stringify(message));
    } catch (e) {
      console.error('Failed to send message:', e);
    }
  }
}

function createSession(ws: WebSocket): Session {
  const session: Session = {
    id: generateId(),
    ws,
    config: { ...DEFAULT_CONFIG },
    history: [],
    isAlive: true
  };
  sessions.set(session.id, session);
  return session;
}

function buildContextMessages(session: Session, userMessage: string): Array<{ role: 'system' | 'user' | 'assistant'; content: string }> {
  // Slice recent history and ensure we start on a user turn with no internal fields (e.g. timestamp)
  let recent = session.history.slice(-CONTEXT_WINDOW_MESSAGES).map(({ role, content }) => ({
    role,
    content
  }));
  while (recent.length > 0 && recent[0].role !== 'user') {
    recent = recent.slice(1);
  }
  return [
    { role: 'system', content: session.config.systemPrompt },
    ...recent,
    { role: 'user', content: userMessage }
  ];
}

interface LLMResult {
  text: string;
  ok: boolean;
}

// LLM Integration
async function callLLM(session: Session, userMessage: string): Promise<LLMResult> {
  const { config } = session;
  const messages = buildContextMessages(session, userMessage);

  try {
    switch (config.llmProvider) {
      case 'openai':
        return await callOpenAI(config, messages);
      case 'anthropic':
        return await callAnthropic(config, messages);
      case 'local':
        return await callLocalLLM(config, messages);
      case 'custom':
        return await callCustomLLM(config, messages);
      default:
        return { text: "I'm not configured with an LLM provider yet.", ok: false };
    }
  } catch (error) {
    console.error('LLM Error:', error);
    return { text: 'I encountered an error processing that request.', ok: false };
  }
}

async function callOpenAI(
  config: JarvisConfig,
  messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>
): Promise<LLMResult> {
  const apiKey = config.apiKey || process.env.OPENAI_API_KEY;
  if (!apiKey) {
    return { text: 'OpenAI API key not configured. Please add it in Settings or .env file.', ok: false };
  }

  const response = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`
    },
    body: JSON.stringify({
      model: config.llmModel,
      messages,
      temperature: 0.7,
      max_tokens: 500
    }),
    signal: AbortSignal.timeout(LLM_TIMEOUT_MS)
  });

  if (!response.ok) {
    const err = await response.text();
    throw new Error(`OpenAI error (${response.status}): ${err}`);
  }

  const data = (await response.json()) as { choices?: Array<{ message?: { content?: string } }> };
  return { text: data.choices?.[0]?.message?.content || '', ok: true };
}

async function callAnthropic(
  config: JarvisConfig,
  messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>
): Promise<LLMResult> {
  const apiKey = config.apiKey || process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    return { text: 'Anthropic API key not configured. Please add it in Settings or .env file.', ok: false };
  }

  const systemMessage = messages.find((m) => m.role === 'system');
  const conversationMessages = messages.filter((m) => m.role !== 'system');

  const response = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01'
    },
    body: JSON.stringify({
      model: config.llmModel,
      system: systemMessage?.content,
      messages: conversationMessages,
      max_tokens: 500,
      temperature: 0.7
    }),
    signal: AbortSignal.timeout(LLM_TIMEOUT_MS)
  });

  if (!response.ok) {
    const err = await response.text();
    throw new Error(`Anthropic error (${response.status}): ${err}`);
  }

  const data = (await response.json()) as { content?: Array<{ text?: string }> };
  return { text: data.content?.[0]?.text || '', ok: true };
}

async function callLocalLLM(
  config: JarvisConfig,
  messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>
): Promise<LLMResult> {
  const baseUrl = (process.env.LOCAL_LLM_URL || 'http://localhost:11434').replace(/\/+$/, '');

  const response = await fetch(`${baseUrl}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: config.llmModel,
      messages,
      stream: false
    }),
    signal: AbortSignal.timeout(LLM_TIMEOUT_MS)
  });

  if (!response.ok) {
    throw new Error(`Local LLM error (${response.status})`);
  }

  const data = (await response.json()) as { message?: { content?: string } };
  return { text: data.message?.content || '', ok: true };
}

async function callCustomLLM(
  config: JarvisConfig,
  messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>
): Promise<LLMResult> {
  const endpoint = process.env.CUSTOM_LLM_URL;
  if (!endpoint) {
    return {
      text: 'Custom LLM endpoint not configured. Set CUSTOM_LLM_URL on the server.',
      ok: false
    };
  }

  const apiKey = config.apiKey || process.env.CUSTOM_LLM_API_KEY;
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  const response = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: config.llmModel,
      messages,
      temperature: 0.7,
      max_tokens: 500
    }),
    signal: AbortSignal.timeout(LLM_TIMEOUT_MS)
  });

  if (!response.ok) {
    const err = await response.text();
    throw new Error(`Custom LLM error (${response.status}): ${err}`);
  }

  const data = (await response.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
    message?: { content?: string };
    text?: string;
  };
  const text = data.choices?.[0]?.message?.content || data.message?.content || data.text || '';
  return { text, ok: true };
}

const configUpdateSchema = z.object({
  wakeWord: z.string().max(100).optional(),
  language: z.string().min(2).max(20).optional(),
  voice: z.string().max(200).optional(),
  llmProvider: z.enum(['openai', 'anthropic', 'local', 'custom']).optional(),
  llmModel: z.string().min(1).max(200).optional(),
  apiKey: z.string().max(500).optional(),
  systemPrompt: z.string().max(8000).optional()
});

const commandSchema = z.object({
  id: z.string().max(100).optional(),
  transcript: z.string().trim().min(1).max(4000),
  confidence: z.number().min(0).max(1),
  timestamp: z.number().finite()
});

function handleMessage(session: Session, data: unknown): void {
  const message = z
    .object({
      type: z.enum(['command', 'config', 'ping']),
      payload: z.unknown()
    })
    .safeParse(data);

  if (!message.success) {
    broadcast(session, { type: 'error', payload: 'Invalid message format' });
    return;
  }

  switch (message.data.type) {
    case 'ping':
      broadcast(session, { type: 'status', payload: { status: 'alive', sessionId: session.id } });
      break;

    case 'config': {
      const configUpdate = configUpdateSchema.safeParse(message.data.payload);
      if (!configUpdate.success) {
        broadcast(session, { type: 'error', payload: 'Invalid configuration payload' });
        return;
      }
      session.config = { ...session.config, ...configUpdate.data };
      broadcast(session, { type: 'status', payload: { config: sanitizeConfig(session.config) } });
      break;
    }

    case 'command': {
      const command = commandSchema.safeParse(message.data.payload);
      if (!command.success) {
        broadcast(session, { type: 'error', payload: 'Invalid command payload' });
        return;
      }
      const cmd = command.data;
      void processCommand(session, {
        ...cmd,
        id: cmd.id || generateId()
      });
      break;
    }
  }
}

async function processCommand(session: Session, voiceCommand: VoiceCommand): Promise<void> {
  const { transcript } = voiceCommand;

  broadcast(session, { type: 'transcript', payload: voiceCommand });

  const result = await callLLM(session, transcript);
  const responseTimestamp = Date.now();

  if (result.ok) {
    session.history.push(
      {
        role: 'user',
        content: transcript,
        timestamp: voiceCommand.timestamp
      },
      {
        role: 'assistant',
        content: result.text,
        timestamp: responseTimestamp
      }
    );
    if (session.history.length > MAX_HISTORY_MESSAGES) {
      session.history = session.history.slice(-MAX_HISTORY_MESSAGES);
    }
  }

  const response: AssistantResponse = {
    id: generateId(),
    text: result.text,
    timestamp: responseTimestamp
  };

  broadcast(session, { type: 'response', payload: response });
}

function isOriginAllowed(req: IncomingMessage): boolean {
  const originHeader = req.headers.origin;
  if (!originHeader) {
    // Non-browser clients (CLI, server-to-server, tests) do not send an Origin header
    return true;
  }

  const allowedEnv = process.env.ALLOWED_ORIGINS;
  if (allowedEnv) {
    const allowedList = allowedEnv
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (allowedList.includes('*') || allowedList.includes(originHeader)) {
      return true;
    }
  }

  try {
    const originUrl = new URL(originHeader);
    const hostHeader = req.headers.host;
    if (hostHeader && originUrl.host === hostHeader) {
      return true;
    }
    if (
      process.env.NODE_ENV !== 'production' &&
      (originUrl.hostname === 'localhost' || originUrl.hostname === '127.0.0.1') &&
      hostHeader &&
      (hostHeader.startsWith('localhost:') || hostHeader.startsWith('127.0.0.1:'))
    ) {
      return true;
    }
  } catch {
    return false;
  }

  return false;
}

function isAuthorizedRequest(req: IncomingMessage): boolean {
  const requiredToken = process.env.JARVIS_AUTH_TOKEN;
  if (!requiredToken) return true;

  const authHeader = req.headers.authorization;
  if (authHeader === `Bearer ${requiredToken}`) return true;

  try {
    const reqUrl = new URL(req.url || '/', 'http://localhost');
    if (reqUrl.searchParams.get('token') === requiredToken) return true;
  } catch {
    return false;
  }

  return false;
}

function tryServeStatic(pathname: string, res: ServerResponse): boolean {
  if (!existsSync(CLIENT_DIST_DIR)) return false;

  const relativePath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const resolved = path.resolve(CLIENT_DIST_DIR, relativePath);

  if (resolved !== CLIENT_DIST_DIR && !resolved.startsWith(CLIENT_DIST_DIR + path.sep)) {
    res.writeHead(403);
    res.end();
    return true;
  }

  if (!existsSync(resolved)) {
    return false;
  }

  const stat = statSync(resolved);
  if (!stat.isFile()) {
    return false;
  }

  const ext = extname(resolved).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  const isImmutableAsset = pathname.startsWith('/assets/');
  const body = readFileSync(resolved);

  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': body.length,
    'Cache-Control': isImmutableAsset ? 'public, max-age=31536000, immutable' : 'no-cache'
  });
  res.end(body);
  return true;
}

// Create HTTP server for health checks and production static frontend assets
const server = createServer((req: IncomingMessage, res: ServerResponse) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');

  const parsedUrl = new URL(req.url || '/', 'http://localhost');
  const pathname = parsedUrl.pathname;

  if (pathname === '/health' || pathname === '/healthz') {
    const payload = JSON.stringify({
      status: 'ok',
      sessions: sessions.size,
      uptime: Math.floor(process.uptime())
    });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(req.method === 'HEAD' ? undefined : payload);
    return;
  }

  if ((req.method === 'GET' || req.method === 'HEAD') && tryServeStatic(pathname, res)) {
    return;
  }

  res.writeHead(404);
  res.end();
});

const wss = new WebSocketServer({
  server,
  maxPayload: WS_MAX_PAYLOAD_BYTES,
  verifyClient: ({ req }, callback) => {
    const pathname = new URL(req.url || '/', 'http://localhost').pathname;
    if (pathname !== '/' && pathname !== '/ws') {
      callback(false, 404, 'Not Found');
      return;
    }
    if (!isOriginAllowed(req)) {
      callback(false, 403, 'Forbidden Origin');
      return;
    }
    if (!isAuthorizedRequest(req)) {
      callback(false, 401, 'Unauthorized');
      return;
    }
    callback(true);
  }
});

wss.on('connection', (ws) => {
  const session = createSession(ws);
  console.log(`New session: ${session.id}`);

  ws.on('pong', () => {
    session.isAlive = true;
  });

  ws.on('message', (data) => {
    try {
      const parsed = JSON.parse(data.toString());
      handleMessage(session, parsed);
    } catch (e) {
      console.error('Message parse error:', e);
      broadcast(session, { type: 'error', payload: 'Invalid JSON message' });
    }
  });

  ws.on('close', () => {
    sessions.delete(session.id);
    console.log(`Session ended: ${session.id}`);
  });

  ws.on('error', (err) => {
    console.error(`Session error ${session.id}:`, err);
    try {
      ws.close();
    } catch {
      // ignore close errors
    }
    sessions.delete(session.id);
  });

  broadcast(session, {
    type: 'status',
    payload: {
      status: 'connected',
      sessionId: session.id,
      config: sanitizeConfig(session.config)
    }
  });
});

// Keep WebSocket connections alive across AWS ALB / Nginx idle timeouts
const heartbeatTimer = setInterval(() => {
  for (const session of sessions.values()) {
    if (!session.isAlive) {
      session.ws.terminate();
      sessions.delete(session.id);
      continue;
    }
    session.isAlive = false;
    try {
      session.ws.ping();
    } catch {
      // ignore ping failures; close/error handler cleans up
    }
  }
}, WS_HEARTBEAT_INTERVAL_MS);
heartbeatTimer.unref();

server.listen(PORT, HOST, () => {
  console.log(`JARVIS Server running on http://${HOST}:${PORT} (WS: /ws)`);
  console.log(`Health check: http://${HOST}:${PORT}/health`);
});

let isShuttingDown = false;
function shutdown(signalName: string): void {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(`\nReceived ${signalName}, shutting down gracefully...`);
  clearInterval(heartbeatTimer);

  for (const session of sessions.values()) {
    try {
      session.ws.close(1001, 'Server shutting down');
    } catch {
      // ignore
    }
  }

  const forceExit = setTimeout(() => process.exit(1), 5000);
  forceExit.unref();

  wss.close(() => {
    server.close(() => process.exit(0));
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

process.on('uncaughtException', (err) => {
  console.error('Uncaught exception:', err);
  shutdown('uncaughtException');
});

process.on('unhandledRejection', (reason) => {
  console.error('Unhandled rejection:', reason);
});
