from __future__ import annotations

import json
import os
import socket
import subprocess
import threading
import time
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Callable, Iterator

import httpx
import pytest

REPO_ROOT = Path(__file__).resolve().parent.parent


def get_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


@dataclass
class RecordedRequest:
    method: str
    path: str
    headers: dict[str, str]
    body_text: str
    body_json: Any


@dataclass
class MockLLMController:
    requests: list[RecordedRequest] = field(default_factory=list)
    ollama_handler: Callable[[RecordedRequest], tuple[int, Any]] | None = None
    openai_handler: Callable[[RecordedRequest], tuple[int, Any]] | None = None
    anthropic_handler: Callable[[RecordedRequest], tuple[int, Any]] | None = None
    delay_seconds: float = 0.0

    def reset(self) -> None:
        self.requests.clear()
        self.ollama_handler = None
        self.openai_handler = None
        self.anthropic_handler = None
        self.delay_seconds = 0.0


@pytest.fixture
def mock_llm_server() -> Iterator[tuple[str, MockLLMController]]:
    controller = MockLLMController()

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:
            return

        def do_POST(self) -> None:
            length = int(self.headers.get("Content-Length", "0"))
            raw_body = self.rfile.read(length).decode("utf-8", errors="replace")
            try:
                parsed = json.loads(raw_body) if raw_body else None
            except json.JSONDecodeError:
                parsed = None

            rec = RecordedRequest(
                method="POST",
                path=self.path,
                headers={k.lower(): v for k, v in self.headers.items()},
                body_text=raw_body,
                body_json=parsed,
            )
            controller.requests.append(rec)

            if controller.delay_seconds > 0:
                time.sleep(controller.delay_seconds)

            status = 404
            payload: Any = {"error": "unhandled mock path"}

            if self.path == "/api/chat":
                if controller.ollama_handler:
                    status, payload = controller.ollama_handler(rec)
                else:
                    status = 200
                    payload = {"message": {"role": "assistant", "content": "Mock Ollama response"}}
            elif self.path == "/openai/v1/chat/completions":
                if controller.openai_handler:
                    status, payload = controller.openai_handler(rec)
                else:
                    status = 200
                    payload = {
                        "id": "chatcmpl-mock",
                        "choices": [{"index": 0, "message": {"role": "assistant", "content": "Mock OpenAI response"}}],
                    }
            elif self.path == "/anthropic/v1/messages":
                if controller.anthropic_handler:
                    status, payload = controller.anthropic_handler(rec)
                else:
                    status = 200
                    payload = {
                        "id": "msg_mock",
                        "type": "message",
                        "role": "assistant",
                        "content": [{"type": "text", "text": "Mock Anthropic response"}],
                    }

            body_bytes = (
                payload.encode("utf-8")
                if isinstance(payload, str)
                else json.dumps(payload).encode("utf-8")
            )
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body_bytes)))
            self.end_headers()
            self.wfile.write(body_bytes)

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{port}", controller
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)


@pytest.fixture(scope="session", autouse=True)
def built_server_dist() -> Path:
    """Ensure server and client TypeScript bundles are compiled before running runtime tests."""
    dist_entry = REPO_ROOT / "dist-server" / "server" / "index.js"
    proc = subprocess.run(
        ["npm", "run", "build"],
        cwd=REPO_ROOT,
        capture_output=True,
        text=True,
        timeout=90,
    )
    assert proc.returncode == 0, f"Build failed:\n{proc.stdout}\n{proc.stderr}"
    assert dist_entry.exists(), f"Expected compiled server entry at {dist_entry}"
    return dist_entry


@dataclass
class JarvisProcess:
    port: int
    http_url: str
    ws_url: str
    process: subprocess.Popen[str]


@pytest.fixture
def start_jarvis_server(built_server_dist: Path) -> Iterator[Callable[..., JarvisProcess]]:
    processes: list[subprocess.Popen[str]] = []

    def _start(
        env_overrides: dict[str, str | None] | None = None,
        use_fetch_redirect: bool = False,
        port: int | None = None,
        wait_for_health: bool = True,
    ) -> JarvisProcess:
        chosen_port = port if port is not None else get_free_port()
        env = os.environ.copy()
        # Strip inherited keys so tests are deterministic
        for k in (
            "OPENAI_API_KEY",
            "ANTHROPIC_API_KEY",
            "DEEPGRAM_API_KEY",
            "DEEPGRAM_API_BASE",
            "DEEPGRAM_AGENT_URL",
            "DEEPGRAM_LLM_MODEL",
            "DEEPGRAM_STT_MODEL",
            "DEEPGRAM_TTS_MODEL",
            "LOCAL_LLM_URL",
            "CUSTOM_LLM_URL",
            "CUSTOM_LLM_API_KEY",
            "PORT",
            "NODE_OPTIONS",
            "MOCK_LLM_BASE_URL",
            "ALLOWED_ORIGINS",
            "JARVIS_AUTH_TOKEN",
            "NODE_ENV",
        ):
            env.pop(k, None)

        env["PORT"] = str(chosen_port)
        if use_fetch_redirect:
            preload = REPO_ROOT / "tests" / "fixtures" / "fetch_redirect.mjs"
            env["NODE_OPTIONS"] = f"--import {preload}"

        if env_overrides:
            for key, val in env_overrides.items():
                if val is None:
                    env.pop(key, None)
                else:
                    env[key] = val

        proc = subprocess.Popen(
            ["node", str(built_server_dist)],
            cwd=REPO_ROOT,
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        processes.append(proc)

        http_url = f"http://127.0.0.1:{chosen_port}"
        ws_url = f"ws://127.0.0.1:{chosen_port}"

        if wait_for_health:
            deadline = time.monotonic() + 10.0
            last_err: Exception | None = None
            while time.monotonic() < deadline:
                if proc.poll() is not None:
                    out, err = proc.communicate()
                    raise RuntimeError(f"Server exited early ({proc.returncode}):\n{out}\n{err}")
                try:
                    resp = httpx.get(f"{http_url}/health", timeout=0.5)
                    if resp.status_code == 200:
                        break
                except Exception as exc:
                    last_err = exc
                time.sleep(0.05)
            else:
                raise TimeoutError(f"Server did not become healthy on {http_url}: {last_err}")

        return JarvisProcess(port=chosen_port, http_url=http_url, ws_url=ws_url, process=proc)

    yield _start

    for proc in processes:
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=3)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=2)
