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
const MAX_STT_AUDIO_BYTES = 5 * 1024 * 1024;
const MAX_TTS_JSON_BYTES = 64 * 1024;

function getDeepgramApiBase(): string {
  return (process.env.DEEPGRAM_API_BASE || 'https://api.deepgram.com').replace(/\/+$/, '');
}

function getDeepgramAgentUrl(): string {
  return process.env.DEEPGRAM_AGENT_URL || 'wss://agent.deepgram.com/v1/agent/converse';
}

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

const PLACEHOLDER_KEYS = new Set(['sk-...', 'sk-ant-...', 'dg-...', 'sk-your-openai-key', 'your-deepgram-api-key']);

function isRealKey(val: string | undefined): val is string {
  if (!val) return false;
  const trimmed = val.trim();
  return trimmed.length > 0 && !PLACEHOLDER_KEYS.has(trimmed);
}

function getInitialConfig(): JarvisConfig {
  const base: JarvisConfig = { ...DEFAULT_CONFIG };
  const hasDeepgram = isRealKey(process.env.DEEPGRAM_API_KEY);
  const hasOpenAI = isRealKey(process.env.OPENAI_API_KEY);
  const hasAnthropic = isRealKey(process.env.ANTHROPIC_API_KEY);

  if (hasDeepgram || (!hasOpenAI && !hasAnthropic)) {
    base.llmProvider = 'deepgram';
    base.llmModel = process.env.DEEPGRAM_LLM_MODEL || 'gpt-4o-mini';
    base.sttProvider = 'deepgram';
    base.sttModel = process.env.DEEPGRAM_STT_MODEL || 'nova-3';
    base.ttsProvider = 'deepgram';
    base.ttsModel = process.env.DEEPGRAM_TTS_MODEL || 'aura-2-thalia-en';
  } else if (hasOpenAI) {
    base.llmProvider = 'openai';
    base.llmModel = 'gpt-4-turbo-preview';
    base.sttProvider = 'browser';
    base.ttsProvider = 'browser';
  } else if (hasAnthropic) {
    base.llmProvider = 'anthropic';
    base.llmModel = 'claude-3-5-sonnet-20241022';
    base.sttProvider = 'browser';
    base.ttsProvider = 'browser';
  }
  return base;
}

function sanitizeConfig(config: JarvisConfig): Omit<JarvisConfig, 'apiKey' | 'deepgramApiKey'> {
  const { apiKey: _redactedApi, deepgramApiKey: _redactedDg, ...safeConfig } = config;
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
    config: getInitialConfig(),
    history: [],
    isAlive: true
  };
  sessions.set(session.id, session);
  return session;
}

function buildContextMessages(
  session: Session,
  userMessage: string
): Array<{ role: 'system' | 'user' | 'assistant'; content: string }> {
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

function resolveDeepgramApiKey(config?: JarvisConfig, headerKey?: string): string | undefined {
  for (const candidate of [headerKey, config?.deepgramApiKey, config?.apiKey, process.env.DEEPGRAM_API_KEY]) {
    if (isRealKey(candidate)) return candidate.trim();
  }
  return undefined;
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
      case 'deepgram':
        return await callDeepgramLLM(config, messages);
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
  const apiKey = isRealKey(config.apiKey)
    ? config.apiKey.trim()
    : isRealKey(process.env.OPENAI_API_KEY)
      ? process.env.OPENAI_API_KEY.trim()
      : undefined;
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
  const apiKey = isRealKey(config.apiKey)
    ? config.apiKey.trim()
    : isRealKey(process.env.ANTHROPIC_API_KEY)
      ? process.env.ANTHROPIC_API_KEY.trim()
      : undefined;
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

function inferDeepgramThinkProvider(model: string): 'open_ai' | 'anthropic' | 'google' {
  const lower = model.toLowerCase();
  if (lower.startsWith('claude')) return 'anthropic';
  if (lower.startsWith('gemini')) return 'google';
  return 'open_ai';
}

async function callDeepgramLLM(
  config: JarvisConfig,
  messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>
): Promise<LLMResult> {
  const apiKey = resolveDeepgramApiKey(config);
  if (!apiKey) {
    return { text: 'Deepgram API key not configured. Please add it in Settings or .env file.', ok: false };
  }

  const systemPrompt = messages.find((m) => m.role === 'system')?.content || config.systemPrompt;
  const userMessage = messages[messages.length - 1]?.content || '';
  const priorMessages = messages.slice(1, -1);
  const thinkModel = config.llmModel || process.env.DEEPGRAM_LLM_MODEL || 'gpt-4o-mini';
  const thinkProviderType = inferDeepgramThinkProvider(thinkModel);
  const sttModel = config.sttModel || process.env.DEEPGRAM_STT_MODEL || 'nova-3';
  const ttsModel = config.ttsModel || config.voice || process.env.DEEPGRAM_TTS_MODEL || 'aura-2-thalia-en';
  const shortLang = (config.language || 'en').split('-')[0].toLowerCase();

  return await new Promise<LLMResult>((resolve, reject) => {
    const agentWs = new WebSocket(getDeepgramAgentUrl(), {
      headers: { Authorization: `Token ${apiKey}` }
    });

    let settled = false;
    let settingsSent = false;
    let injectedUser = false;

    const cleanup = () => {
      clearTimeout(timer);
      if (agentWs.readyState === WebSocket.OPEN || agentWs.readyState === WebSocket.CONNECTING) {
        try {
          agentWs.close();
        } catch {
          // ignore
        }
      }
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const succeed = (text: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ text, ok: true });
    };

    const timer = setTimeout(() => {
      fail(new Error('Deepgram Voice Agent request timed out'));
    }, LLM_TIMEOUT_MS);

    agentWs.on('error', (err) => fail(err instanceof Error ? err : new Error(String(err))));

    agentWs.on('close', () => {
      if (!settled) {
        fail(new Error('Deepgram Voice Agent connection closed before response'));
      }
    });

    agentWs.on('message', (raw, isBinary) => {
      if (isBinary) return;
      try {
        const msg = JSON.parse(raw.toString()) as {
          type?: string;
          role?: string;
          content?: string;
          conversational_behavior?: string;
          description?: string;
          code?: string;
        };

        if (msg.type === 'Welcome' && !settingsSent) {
          settingsSent = true;
          agentWs.send(
            JSON.stringify({
              type: 'Settings',
              audio: {
                input: { encoding: 'linear16', sample_rate: 16000 },
                output: { encoding: 'mp3', container: 'none' }
              },
              agent: {
                language: shortLang,
                listen: {
                  provider: { type: 'deepgram', model: sttModel }
                },
                think: {
                  provider: { type: thinkProviderType, model: thinkModel },
                  prompt: systemPrompt
                },
                speak: {
                  provider: { type: 'deepgram', model: ttsModel }
                },
                ...(priorMessages.length > 0 ? { context: { messages: priorMessages } } : {})
              }
            })
          );
          return;
        }

        if (msg.type === 'SettingsApplied' && !injectedUser) {
          injectedUser = true;
          agentWs.send(
            JSON.stringify({
              type: 'InjectUserMessage',
              content: userMessage
            })
          );
          return;
        }

        if (
          msg.type === 'ConversationText' &&
          msg.role === 'assistant' &&
          (!msg.conversational_behavior || msg.conversational_behavior === 'default')
        ) {
          succeed(msg.content || '');
          return;
        }

        if (msg.type === 'Error') {
          fail(new Error(`Deepgram Agent error (${msg.code || 'unknown'}): ${msg.description || 'unknown error'}`));
        }
      } catch (e) {
        fail(e instanceof Error ? e : new Error(String(e)));
      }
    });
  });
}

async function synthesizeDeepgramTTS(
  text: string,
  model: string,
  apiKey: string
): Promise<{ buffer: Buffer; contentType: string }> {
  const url = `${getDeepgramApiBase()}/v1/speak?model=${encodeURIComponent(model)}`;
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Token ${apiKey}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ text: text.slice(0, 2000) }),
    signal: AbortSignal.timeout(LLM_TIMEOUT_MS)
  });

  if (!response.ok) {
    const err = await response.text();
    throw new Error(`Deepgram TTS error (${response.status}): ${err}`);
  }

  const arrayBuffer = await response.arrayBuffer();
  const contentType = response.headers.get('content-type') || 'audio/mpeg';
  return { buffer: Buffer.from(arrayBuffer), contentType };
}

async function transcribeDeepgramSTT(
  audioBuffer: Buffer,
  contentType: string,
  model: string,
  language: string,
  apiKey: string
): Promise<{ transcript: string; confidence: number }> {
  const params = new URLSearchParams({
    model,
    smart_format: 'true',
    language: language || 'en-US'
  });
  const url = `${getDeepgramApiBase()}/v1/listen?${params.toString()}`;
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Token ${apiKey}`,
      'Content-Type': contentType || 'audio/webm'
    },
    body: new Uint8Array(audioBuffer),
    signal: AbortSignal.timeout(LLM_TIMEOUT_MS)
  });

  if (!response.ok) {
    const err = await response.text();
    throw new Error(`Deepgram STT error (${response.status}): ${err}`);
  }

  const data = (await response.json()) as {
    results?: {
      channels?: Array<{
        alternatives?: Array<{ transcript?: string; confidence?: number }>;
      }>;
    };
  };
  const alt = data.results?.channels?.[0]?.alternatives?.[0];
  return {
    transcript: alt?.transcript || '',
    confidence: typeof alt?.confidence === 'number' ? alt.confidence : 0
  };
}

const configUpdateSchema = z.object({
  wakeWord: z.string().max(100).optional(),
  language: z.string().min(2).max(20).optional(),
  voice: z.string().max(200).optional(),
  llmProvider: z.enum(['openai', 'anthropic', 'local', 'custom', 'deepgram']).optional(),
  llmModel: z.string().min(1).max(200).optional(),
  apiKey: z.string().max(500).optional(),
  deepgramApiKey: z.string().max(500).optional(),
  sttProvider: z.enum(['browser', 'deepgram']).optional(),
  sttModel: z.string().min(1).max(100).optional(),
  ttsProvider: z.enum(['browser', 'deepgram']).optional(),
  ttsModel: z.string().min(1).max(100).optional(),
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

  let audioUrl: string | undefined;
  if (result.ok && result.text.trim() && session.config.ttsProvider === 'deepgram') {
    const dgKey = resolveDeepgramApiKey(session.config);
    if (dgKey) {
      try {
        const ttsModel =
          session.config.ttsModel || session.config.voice || process.env.DEEPGRAM_TTS_MODEL || 'aura-2-thalia-en';
        const tts = await synthesizeDeepgramTTS(result.text, ttsModel, dgKey);
        audioUrl = `data:${tts.contentType};base64,${tts.buffer.toString('base64')}`;
      } catch (err) {
        console.error('Deepgram TTS synthesis failed (continuing with text response):', err);
      }
    }
  }

  const response: AssistantResponse = {
    id: generateId(),
    text: result.text,
    ...(audioUrl ? { audioUrl } : {}),
    timestamp: responseTimestamp
  };

  broadcast(session, { type: 'response', payload: response });
}

function isOriginAllowed(req: IncomingMessage): boolean {
  const originHeader = req.headers.origin;
  if (!originHeader) {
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

async function readRequestBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new Error('PAYLOAD_TOO_LARGE');
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, { 'Content-Type': 'application/json' });
  res.end(payload);
}

async function handleApiRequest(req: IncomingMessage, res: ServerResponse, parsedUrl: URL): Promise<boolean> {
  const { pathname } = parsedUrl;
  if (pathname !== '/api/stt' && pathname !== '/api/tts') {
    return false;
  }

  if (!isOriginAllowed(req)) {
    sendJson(res, 403, { error: 'Forbidden Origin' });
    return true;
  }
  if (!isAuthorizedRequest(req)) {
    sendJson(res, 401, { error: 'Unauthorized' });
    return true;
  }
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method Not Allowed' });
    return true;
  }

  const headerKey = typeof req.headers['x-deepgram-key'] === 'string' ? req.headers['x-deepgram-key'] : undefined;
  const apiKey = resolveDeepgramApiKey(undefined, headerKey);
  if (!apiKey) {
    sendJson(res, 400, { error: 'Deepgram API key not configured on server or request header' });
    return true;
  }

  if (pathname === '/api/stt') {
    try {
      const audioBuffer = await readRequestBody(req, MAX_STT_AUDIO_BYTES);
      if (audioBuffer.length === 0) {
        sendJson(res, 400, { error: 'Empty audio payload' });
        return true;
      }
      const model = parsedUrl.searchParams.get('model') || process.env.DEEPGRAM_STT_MODEL || 'nova-3';
      const language = parsedUrl.searchParams.get('language') || 'en-US';
      const contentType = (req.headers['content-type'] || 'audio/webm').split(';')[0];
      const result = await transcribeDeepgramSTT(audioBuffer, contentType, model, language, apiKey);
      sendJson(res, 200, result);
    } catch (err) {
      if (err instanceof Error && err.message === 'PAYLOAD_TOO_LARGE') {
        sendJson(res, 413, { error: 'Audio payload too large' });
      } else {
        console.error('STT endpoint error:', err);
        sendJson(res, 502, { error: 'Deepgram STT failed' });
      }
    }
    return true;
  }

  if (pathname === '/api/tts') {
    try {
      const raw = await readRequestBody(req, MAX_TTS_JSON_BYTES);
      const parsed = z
        .object({
          text: z.string().trim().min(1).max(2000),
          model: z.string().min(1).max(100).optional()
        })
        .safeParse(JSON.parse(raw.toString('utf-8')));
      if (!parsed.success) {
        sendJson(res, 400, { error: 'Invalid TTS payload' });
        return true;
      }
      const model = parsed.data.model || process.env.DEEPGRAM_TTS_MODEL || 'aura-2-thalia-en';
      const tts = await synthesizeDeepgramTTS(parsed.data.text, model, apiKey);
      res.writeHead(200, {
        'Content-Type': tts.contentType,
        'Content-Length': tts.buffer.length,
        'Cache-Control': 'no-store'
      });
      res.end(tts.buffer);
    } catch (err) {
      if (err instanceof Error && err.message === 'PAYLOAD_TOO_LARGE') {
        sendJson(res, 413, { error: 'TTS payload too large' });
      } else {
        console.error('TTS endpoint error:', err);
        sendJson(res, 502, { error: 'Deepgram TTS failed' });
      }
    }
    return true;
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

// Create HTTP server for health checks, Deepgram STT/TTS APIs, and production static frontend assets
const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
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

  if (await handleApiRequest(req, res, parsedUrl)) {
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
