# JARVIS (`JarvisByMMA`) — End-to-End Reverse Engineering, Security Audit & Testing Report

**Repository:** `muneeb819/JarvisByMMA` (commit `bc31cbf5752ce164c1bf14258e5c1e795c839df0`)  
**Audit Date:** 2026-12-03  
**Test Suite Runner:** Python 3.11.2 (`pytest 9.2.0`, `pytest-asyncio 1.5.0`, `websockets 17.4`, `httpx 0.29.0`) + Node.js `v22.22.3`  

---

## 1. Executive Summary

> **Stack Clarification:** Although the audit prompt was framed for Python, the repository contains **zero Python source files**. `JarvisByMMA` is a **TypeScript + React 18 + Vite 5 + Node.js (`ws`, `zod`, `dotenv`)** full-stack web voice-assistant application. To honor the request for Python-expert end-to-end validation, a complete **Python (`pytest`) end-to-end, protocol, security, and mock-LLM integration test suite** was built in `tests/` and executed directly against the unmodified Node.js backend and Vite frontend.

### High-Level Assessment

The project implements a clean baseline architecture: a React frontend capturing speech via the browser Web Speech API (`SpeechRecognition`) and Web Audio API (`AudioContext`/`AnalyserNode`), streaming transcripts over WebSockets to a Node.js backend, which routes conversation history to OpenAI, Anthropic, or a local Ollama server.

However, **end-to-end reverse engineering and live testing uncovered 23 confirmed defects and security gaps** (`21 passed, 23 xfailed` in `pytest`), including several critical runtime bugs that break multi-turn and Anthropic LLM calls, prevent production static serving, expose API keys, and disable advertised UI controls.

| Category | Key Findings |
|---|---|
| **Critical Functional Bugs** | Every user turn is **duplicated twice** in LLM payloads (`BUG-08a`), internal `timestamp` metadata leaks into OpenAI/Anthropic/Ollama request schemas (`BUG-08b`), and sliding-window slicing can start on an orphaned `assistant` message (`BUG-08c`). |
| **Build & Deployment Breaks** | `tsconfig.client.json` fails `tsc` (`TS2688` for invalid `"dom"` in `"types"`, `BUG-01`); production `npm start` returns `404` on `/` with no static file server (`BUG-02`); client hardcodes `ws://<host>:3001` instead of `/ws` proxy (`BUG-13`). |
| **Security Vulnerabilities** | No WebSocket `Origin` verification / CSWSH (`SEC-01`), plaintext `apiKey` echoed back by server (`BUG-10`), missing WS `maxPayload` and LLM `fetch` timeouts, unauthenticated session/endpoint access, and **6 `npm audit` CVEs (1 Critical, 4 High, 1 Moderate)**. |
| **Client UX & Documentation Drift** | Exponential reconnect backoff is permanently reset to 1s (`BUG-12`); `VoiceVisualizer.onend` restarts recognition even after user clicks Stop (`BUG-19`); `TTS`, `Space` shortcut, `wakeWord`, `voice`, `language`, `custom` LLM provider, and `Test Connection` are unimplemented stubs. |

---

## 2. Reverse-Engineered System Architecture

### 2.1 Component Topology & Data Flow

```text
+-------------------------------------------------------------------------+
| Browser (React 18 + Vite 5 Client)                                      |
|                                                                         |
|  +------------------+   onVoiceCommand   +---------------------------+  |
|  | VoiceVisualizer  | -----------------> | App.tsx                   |  |
|  | - SpeechRecog    |                    | - config state            |  |
|  | - AudioContext   |   transcripts[]    | - transcripts state       |  |
|  | - SVG Rings      | <----------------- +-------------+-------------+  |
|  +------------------+                                  |                |
|                                                        v                |
|  +------------------+   render           +---------------------------+  |
|  | TranscriptLog    | <----------------- | useJarvis.ts              |  |
|  | SettingsPanel    | --updateConfig---> | WS_URL = ws://host:3001   |  |
|  +------------------+                    | (bypasses Vite /ws proxy) |  |
+------------------------------------------+-------------+-------------+--+
                                                         | WebSocket JSON
                                                         v
+-------------------------------------------------------------------------+
| Node.js Backend (src/server/index.ts)                                   |
|                                                                         |
|  +---------------------+      +--------------------------------------+  |
|  | HTTP Server (:3001) |      | WebSocketServer (ws)                 |  |
|  |  GET /health -> 200 |      |  sessions: Map<string, Session>      |  |
|  |  *           -> 404 |      |  handleMessage() [Zod validation]    |  |
|  +---------------------+      +------------------+-------------------+  |
|                                                  |                      |
|                                                  v                      |
|                               +--------------------------------------+  |
|                               | processCommand() -> callLLM()        |  |
|                               |  - openai:    api.openai.com         |  |
|                               |  - anthropic: api.anthropic.com      |  |
|                               |  - local:     LOCAL_LLM_URL/api/chat |  |
|                               |  - custom:    (unimplemented stub)   |  |
|                               +--------------------------------------+  |
+-------------------------------------------------------------------------+
```

### 2.2 Repository Inventory

| File | Role | Lines |
|---|---|---|
| `src/shared/types.ts` | Shared TypeScript interfaces (`VoiceCommand`, `AssistantResponse`, `Action`, `ConversationMessage`, `ServerMessage`, `ClientMessage`, `JarvisConfig`) and `DEFAULT_CONFIG`. | 59 |
| `src/server/index.ts` | HTTP health endpoint, WebSocket server, in-memory `Session` map, Zod input validation, LLM provider dispatch (`callOpenAI`, `callAnthropic`, `callLocalLLM`), unused `executeAction` stub, `SIGINT`/exception hooks. | 324 |
| `src/client/main.tsx` | React 18 root mount (`ReactDOM.createRoot` without `StrictMode`). | 8 |
| `src/client/App.tsx` | Top-level layout, header/status badge, local `config` & `transcripts` state, wiring between `useJarvis`, `VoiceVisualizer`, `TranscriptLog`, and `SettingsPanel`. | 116 |
| `src/client/hooks/useJarvis.ts` | WebSocket client lifecycle, auto-reconnect timer, `sendCommand`, `updateConfig`. | 186 |
| `src/client/components/VoiceVisualizer.tsx` | Web Speech API (`SpeechRecognition`) listener, Web Audio `AnalyserNode` FFT meter, 32-bar animated SVG orbital visualizer. | 295 |
| `src/client/components/TranscriptLog.tsx` | Date-grouped conversation history viewer with `Clear` button (renders items in reverse chronological order). | 90 |
| `src/client/components/SettingsPanel.tsx` | Modal UI for LLM provider/model/API key, voice language/wakeWord/voice, and system prompt. | 156 |
| `src/client/styles.css` | Dark/light theme variables, glassmorphism styling, SVG animations, responsive breakpoints, `prefers-reduced-motion`. | 761 |
| `src/global.d.ts` | Ambient TypeScript definitions for `SpeechRecognition`, `webkitSpeechRecognition`, and related DOM event interfaces. | 102 |
| `vite.config.ts` | React plugin, `@` / `@shared` path aliases, `dist-client` build output, `/ws` dev proxy to `ws://localhost:3001`. | 29 |
| `tsconfig.json` / `tsconfig.client.json` | Server (`NodeNext` -> `dist-server`) and Client (`Bundler` -> `dist/client`) TS configs. | 31 / 28 |

### 2.3 Reverse-Engineered WebSocket Protocol

**Client -> Server (`ClientMessage`):**
- `{ "type": "ping", "payload": ... }` -> Server responds `{ "type": "status", "payload": { "status": "alive", "sessionId": "<id>" } }`.
- `{ "type": "config", "payload": Partial<JarvisConfig> }` -> Server merges into `session.config` and responds `{ "type": "status", "payload": { "config": <full session.config> } }`.
- `{ "type": "command", "payload": { "id"?: string, "transcript": string, "confidence": number, "timestamp": number } }` -> Server echoes `{ "type": "transcript", "payload": VoiceCommand }`, calls LLM, and emits `{ "type": "response", "payload": AssistantResponse }`.

**Server -> Client (`ServerMessage`):**
- `status`: Initial handshake (`{ status: "connected", sessionId, config }`), `ping` reply (`{ status: "alive", sessionId }`), or config ack (`{ config }`).
- `transcript`: Echo of accepted `VoiceCommand` with guaranteed `id`.
- `response`: `{ id, text, timestamp }`.
- `error`: Sent **only** when top-level `{ type, payload }` Zod schema fails (`"Invalid message format"`).

---

## 3. Dependency & Supply-Chain Audit

### 3.1 Application Dependencies (`package.json` / `package-lock.json`)

- **Runtime:** `dotenv@^16.4.5`, `react@^18.2.0`, `react-dom@^18.2.0`, `ws@^8.16.0`, `zod@^3.22.4`.
- **Development:** `typescript@^5.3.3`, `vite@^5.0.12` (resolved `5.4.21`), `@vitejs/plugin-react@^4.2.1`, `tsx@^4.7.0`, `concurrently@^8.2.2`, `@types/node@^20.11.0`, `@types/react@^18.2.48`, `@types/react-dom@^18.2.18`, `@types/ws@^8.5.10`.
- **Test Harness Added (`requirements-test.txt`):** `pytest>=8.0.0`, `pytest-asyncio>=0.23.0`, `websockets>=12.0`, `httpx>=0.27.0`.

### 3.2 Known Dependency Vulnerabilities (`npm audit`)

`npm audit` reports **6 vulnerabilities (1 Critical, 4 High, 1 Moderate)**:

| Package | Severity | Advisory | Summary |
|---|---|---|---|
| `shell-quote` (`1.8.4 - 1.10.0`, via `concurrently`) | **Critical** | `GHSA-pqg4-j6r4-53mv` (CVSS 8.1, CWE-78) | `quote()` command injection via line terminator after a `{ comment }` token. |
| `ws` (`8.0.0 - 8.22.2`) | **High** | `GHSA-37g9-w4hg-h9qr` | Memory exhaustion DoS via unbounded automatic pong responses (directly affects production backend). |
| `zod` (`<4.6.6`) | **High** | `GHSA-mrhx-c7xc-m3w5` | Memory exhaustion while validating oversized constrained collections. |
| `source-map-js` (`1.0.0 - 1.2.1`) | **High** | `GHSA-68fv-2mgg-jv7q` (CVSS 7.5, CWE-1284) | Event-loop DoS through indexed source-map section offsets. |
| `vite` (`<=6.4.3`) | **High / Mod** | `GHSA-4w7w-66w2-5vf9` (CWE-22/200) | Path traversal in optimized deps `.map` handling (dev server). |
| `esbuild` (`<=0.24.2`, via `vite`) | **Moderate** | `GHSA-67mh-4wv8-2f99` (CVSS 5.3, CWE-346) | Any website can send requests to the Vite dev server and read responses. |

---

## 4. Potential Vulnerabilities & Security Findings

| ID | Severity | CWE | Location | Finding & Impact | Remediation |
|---|---|---|---|---|---|
| **SEC-01** | **High** | CWE-346 | `src/server/index.ts:218` | **Cross-Site WebSocket Hijacking (CSWSH) / Missing `Origin` Validation:** `WebSocketServer` accepts connections from any `Origin` without authentication. Any malicious website visited by a developer running JARVIS locally can open `ws://localhost:3001`, invoke LLMs using server `.env` API keys (`OPENAI_API_KEY` / `ANTHROPIC_API_KEY`), or abuse `LOCAL_LLM_URL`. | Enforce a `verifyClient` / upgrade `Origin` allowlist, and require a session token/API auth header for non-local use. |
| **SEC-02** | **High** | CWE-200 / CWE-319 | `src/server/index.ts:183`, `useJarvis.ts:18` | **Plaintext API Key Echo & Cleartext `ws://` Transport:** `handleMessage` echoes `session.config` (including `apiKey` in plaintext) back to the client on every config update, and `SettingsPanel` re-sends the entire config including `apiKey` on every keystroke (`SettingsPanel.tsx:20`). `WS_URL` forces `ws://` instead of `wss://`. | Strip/redact `apiKey` before broadcasting `config` (`apiKey: session.config.apiKey ? '***' : undefined`), send only diffs, and use `wss://` in TLS environments. |
| **SEC-03** | **Medium** | CWE-770 / CWE-400 | `src/server/index.ts:218,234` | **Unbounded Memory & Payload DoS:** `WebSocketServer` sets no `maxPayload` (defaults to 100 MiB), `session.history` grows unboundedly (`push` without eviction; only `.slice(-10)` on read), and there is no rate limiting or concurrency cap on `processCommand`. | Set `maxPayload: 64 * 1024`, cap `session.history` length (e.g., `slice(-20)`), and add per-session rate/in-flight limits. |
| **SEC-04** | **Medium** | CWE-400 | `src/server/index.ts:78-145` | **Missing HTTP Timeouts on Upstream LLM Requests:** `fetch()` calls to OpenAI, Anthropic, and Ollama have no `AbortSignal.timeout()`. Hanging upstream endpoints hold open promises and session resources indefinitely. | Pass `signal: AbortSignal.timeout(30_000)` to all `fetch()` calls. |
| **SEC-05** | **Medium** | CWE-1395 | `package-lock.json` | **Vulnerable `ws` (`GHSA-37g9-w4hg-h9qr`) & `zod` (`GHSA-mrhx-c7xc-m3w5`):** Production dependencies carry known memory-exhaustion CVEs. | Upgrade `ws` (`npm audit fix`) and evaluate upgrading `zod` / `vite`. |
| **SEC-06** | **Low** | CWE-20 | `src/server/index.ts:187-197` | **Unvalidated Client `timestamp` & Unbounded `transcript`/`systemPrompt` Lengths:** `command.timestamp` is trusted unchecked; `transcript`, `systemPrompt`, and `llmModel` have no max-length bounds in Zod schemas. | Add `.min(1).max(4000)` on `transcript`, bounds on `systemPrompt`, and generate/clamp server timestamps. |

---

## 5. Bugs, Architectural Gaps & Areas for Improvement

### 5.1 Backend & Protocol Bugs (`src/server/index.ts`)

1. **`BUG-08a` (Critical): User Prompt Duplicated Twice on Every Turn** (`src/server/index.ts:56-62, 234-242`)  
   `processCommand` pushes `{ role: 'user', content: transcript, timestamp }` into `session.history` **before** calling `callLLM(session, transcript)`. `callLLM` then builds `[system, ...history.slice(-10), { role: 'user', content: userMessage }]`. **Empirically verified via mock-LLM E2E tests:** on Turn 1, the LLM receives `[system, user, user]`. Besides doubling prompt tokens, Anthropic's Messages API rejects consecutive `user` messages.
2. **`BUG-08b` (Critical): Internal `timestamp` Property Leaked in LLM Payloads** (`src/server/index.ts:59, 237, 248`)  
   `session.history` stores `timestamp` on `ConversationMessage`, and `callLLM` spreads `...history.slice(-10)` directly into OpenAI/Anthropic/Ollama request payloads. Strict APIs (notably Anthropic Messages API) reject unexpected properties on message objects.
3. **`BUG-08c` (High): Sliding Window Produces Orphaned `assistant` First Turn** (`src/server/index.ts:59`)  
   After Turn 6+, `history.slice(-10)` slices an odd-length list (because Turn N's user message was already pushed), causing `messages[1]` to be `{ role: 'assistant', ... }`. Confirmed in `test_history_window_starts_with_user_role_after_eviction`.
4. **`BUG-09` (Medium): `custom` LLM Provider Unimplemented** (`src/server/index.ts:65-75`, `SettingsPanel.tsx:66`)  
   UI and Zod accept `llmProvider: 'custom'`, but `callLLM` has no `'custom'` branch and returns `"I'm not configured with an LLM provider yet."` (`JarvisConfig` also lacks a `customEndpoint` field).
5. **`BUG-11` (Medium): Error Messages Pollute Conversation History** (`src/server/index.ts:72-75, 245-249`)  
   Missing-key hints and `"I encountered an error processing that request."` are returned as normal `AssistantResponse` messages and pushed into `session.history`, corrupting subsequent LLM context.
6. **`BUG-02` & `BUG-03` (High): No Production Static Serving & Brittle `/health` Matching** (`src/server/index.ts:207-216`)  
   Despite `README.md` claiming `npm start` serves static files from `dist/client`, the HTTP server returns `404` for `/` and all non-`/health` routes—and even `/health?verbose=1` returns `404` due to exact `req.url === '/health'` comparison.
7. **`BUG-05`, `BUG-06`, `BUG-07`, `BUG-21` (Medium): Silent Validation Drops & Empty Transcripts** (`src/server/index.ts:164-204, 224-230`)  
   Malformed JSON frames, invalid `config` payloads, and invalid `command` payloads are silently dropped without emitting `{ type: 'error' }`, while whitespace-only `transcript: "   "` is accepted and sent to the LLM.
8. **`BUG-15` & Dead/Unsafe Process Code:** `executeAction()` (`lines 148-160`) and `Session.isListening` (`line 27`) are dead code; `broadcast` allows `readyState === WebSocket.CONNECTING` (`line 34`); `SIGTERM` is unhandled (`line 265`); `uncaughtException` logs and continues in a potentially corrupted state (`line 273`).

### 5.2 Frontend & Build System Bugs (`src/client/`, `tsconfig.client.json`)

1. **`BUG-01` (High): Client TypeScript Check Fails** (`tsconfig.client.json:20`)  
   `"types": ["node", "dom"]` causes `tsc -p tsconfig.client.json --noEmit` to fail with `TS2688: Cannot find type definition file for 'dom'`. Because `npm run build` skips `tsconfig.client.json`, this error is hidden.
2. **`BUG-13` (High): Hardcoded `ws://...:3001` Bypasses Vite Proxy & Breaks TLS** (`src/client/hooks/useJarvis.ts:18`)  
   `WS_URL = \`ws://${window.location.hostname}:3001\`` ignores `vite.config.ts`'s `/ws` proxy and breaks HTTPS (`wss://`) or reverse-proxied deployments.
3. **`BUG-12` (Medium): Exponential Backoff Broken** (`src/client/hooks/useJarvis.ts:50, 100`)  
   `doConnect` resets `reconnectAttemptsRef.current = 0` before connecting, so every `onclose` retry computes `1000 * 2^0 = 1000ms` forever.
4. **`BUG-19` & `BUG-20` (Medium): `VoiceVisualizer` Stop Button & Click Target Broken** (`src/client/components/VoiceVisualizer.tsx:85-92, 185`)  
   `recog.onend` checks `isListeningRef.current` (the `status === 'connected'` prop) instead of `isListeningStateRef.current`, automatically restarting SpeechRecognition when the user clicks Stop. Additionally, `div.visualizer-core` says `"Click to activate"` with `cursor: pointer`, yet has no `onClick` handler.
5. **`BUG-17` & `BUG-18` (Medium): Unwired Settings & Stubs** (`VoiceVisualizer.tsx:50`, `SettingsPanel.tsx:38-41`, `App.tsx`)  
   `recog.lang` is hardcoded to `'en-US'` (ignoring `config.language`), `testConnection()` runs `alert('Connection test would go here')`, switching `llmProvider` does not update `llmModel`, and there is no text-input fallback when Web Speech API is unsupported (Firefox/Safari/headless).
6. **`BUG-16` & `BUG-14` (Documentation Drift):** `README.md` advertises Browser TTS, `Space` keyboard shortcut, `wakeWord` activation, and `dist/client` static serving, none of which exist in code. Furthermore, `TranscriptLog.tsx:60` uses `.reverse()`, displaying conversation messages newest-on-top (putting JARVIS's reply visually above the user's prompt).

---

## 6. Detailed End-to-End Testing Report

### 6.1 Test Suite Architecture

A modular Python (`pytest`) test suite was created under `tests/` with zero modifications to the application source code:

- `tests/conftest.py` & `tests/fixtures/fetch_redirect.mjs`:
  - Compiles `dist-server/server/index.js` once per session.
  - Spawns isolated Node.js server processes on ephemeral free ports with sanitized environment variables.
  - Runs an in-process Python `ThreadingHTTPServer` mock LLM server supporting `/api/chat` (Ollama), `/openai/v1/chat/completions`, and `/anthropic/v1/messages` (using a test-only `NODE_OPTIONS` preload to redirect HTTPS calls to localhost while preserving real headers and payloads).
- `tests/test_architecture_and_build.py`: Repository layout, manifest checks, `npm run build`, `tsc -p tsconfig.client.json --noEmit`, output directory alignment, and static code invariants.
- `tests/test_http_server.py`: `/health` JSON contract, live WS session counting, 404 routing, query-param handling, invalid `PORT` fail-fast behavior, and `SIGINT` graceful shutdown.
- `tests/test_websocket_protocol.py`: WS handshake, `DEFAULT_CONFIG`, `ping`/`status`, partial `config` merging, schema validation, multi-client session isolation, CSWSH `Origin` check, and `apiKey` echo check.
- `tests/test_llm_e2e.py`: End-to-end WS -> Node -> Mock LLM flows for Ollama, OpenAI, and Anthropic, API key precedence, sliding-window context capping, missing key errors, and multi-turn payload/error-history checks.
- `tests/test_frontend_and_proxy.py`: Live Vite dev server startup, HTML/module serving, live WebSocket proxying through `/ws` to backend `:3001`, and client hook/component defect checks.

### 6.2 Execution Results

Command executed:
```bash
.venv/bin/pytest -v -rx --tb=short
```

**Summary:** **`21 passed, 23 xfailed in 22.21s`** (exit code `0`; strict `xfail` tests empirically confirm each documented bug/vulnerability).

| Test Module | Passed | XFailed (Confirmed Bugs) | Key Validated Behaviors & Findings |
|---|---|---|---|
| `tests/test_architecture_and_build.py` | 4 | 6 | Repo structure, `package.json`, `npm run build` pass; `BUG-01`, `BUG-14`, `BUG-15`, `BUG-16`, `BUG-17`, `BUG-18` confirmed. |
| `tests/test_http_server.py` | 5 | 2 | `/health`, session counter sync, 404s, `ERR_SOCKET_BAD_PORT` fail-fast, `SIGINT` exit `0` pass; `BUG-02`, `BUG-03` confirmed. |
| `tests/test_websocket_protocol.py` | 5 | 6 | Handshake, `ping`, partial `config`, top-level Zod error, multi-session isolation pass; `BUG-05`, `BUG-06`, `BUG-07`, `BUG-10`, `BUG-21`, `SEC-01` confirmed. |
| `tests/test_llm_e2e.py` | 6 | 5 | Single-turn Ollama/OpenAI/Anthropic headers & bodies, `apiKey` override, missing keys, 10-msg eviction pass; `BUG-08a`, `BUG-08b`, `BUG-08c`, `BUG-09`, `BUG-11` confirmed. |
| `tests/test_frontend_and_proxy.py` | 1 | 4 | Live Vite dev server HTML + `/ws` WebSocket proxy pass; `BUG-12`, `BUG-13`, `BUG-19`, `BUG-20` confirmed. |

### 6.3 Reproducing the Tests

```bash
# 1. Install Node dependencies
npm ci

# 2. Create Python test environment & install test dependencies
python3 -m venv .venv
.venv/bin/pip install -r requirements-test.txt

# 3. Run the full E2E and verification suite
.venv/bin/pytest -v -rx
```

---

## 7. Prioritized Remediation Roadmap

1. **Fix `processCommand` / `callLLM` message construction (`BUG-08a/b/c`):** Do not append `{ role: 'user', content: userMessage }` again inside `callLLM` (or push to `history` only after building messages), strip `timestamp` to `{ role, content }` before sending to LLM APIs, and align `history.slice(-10)` on an even turn boundary starting with `user`.
2. **Harden WebSocket Security (`SEC-01`, `SEC-02`, `SEC-03`):** Validate `Origin` header, redact `apiKey` in server `status` broadcasts, set `maxPayload`, bound `session.history`, and add `AbortSignal.timeout()` to all `fetch()` calls.
3. **Fix Client WebSocket & Voice Controls (`BUG-12`, `BUG-13`, `BUG-17`, `BUG-19`, `BUG-20`):** Use relative `/ws` (protocol-aware `ws:`/`wss:`), reset `reconnectAttemptsRef` in `ws.onopen` instead of `doConnect`, check `isListeningStateRef` in `recog.onend`, wire `config.language` and `visualizer-core` `onClick`, and add a text input fallback.
4. **Fix Build & Production Serving (`BUG-01`, `BUG-02`, `BUG-03`):** Remove `"dom"` from `tsconfig.client.json` `"types"`, add `typecheck` to `npm run build`, parse `req.url` pathname properly, and serve `dist-client` static assets from `src/server/index.ts`.
5. **Resolve Dependency CVEs:** Run `npm audit fix` for `ws`, `shell-quote`, `source-map-js`, and plan upgrades for `vite` and `zod`.
