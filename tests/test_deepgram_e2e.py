from __future__ import annotations

import asyncio
import base64
import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Iterator

import httpx
import pytest
import websockets

from tests.test_llm_e2e import recv_until


@pytest.fixture
def mock_deepgram_rest() -> Iterator[tuple[str, dict[str, Any]]]:
    state: dict[str, Any] = {"requests": []}

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:
            return

        def do_POST(self) -> None:
            length = int(self.headers.get("Content-Length", "0"))
            body = self.rfile.read(length)
            state["requests"].append(
                {
                    "path": self.path,
                    "headers": {k.lower(): v for k, v in self.headers.items()},
                    "body": body,
                }
            )

            if self.path.startswith("/v1/listen"):
                payload = json.dumps(
                    {
                        "results": {
                            "channels": [
                                {"alternatives": [{"transcript": "Hello JARVIS via Deepgram", "confidence": 0.98}]}
                            ]
                        }
                    }
                ).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)
            elif self.path.startswith("/v1/speak"):
                audio_bytes = b"ID3MOCKMP3DATA"
                self.send_response(200)
                self.send_header("Content-Type", "audio/mpeg")
                self.send_header("Content-Length", str(len(audio_bytes)))
                self.end_headers()
                self.wfile.write(audio_bytes)
            else:
                self.send_response(404)
                self.end_headers()

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    port = server.server_address[1]
    t = threading.Thread(target=server.serve_forever, daemon=True)
    t.start()
    try:
        yield f"http://127.0.0.1:{port}", state
    finally:
        server.shutdown()
        server.server_close()
        t.join(timeout=2)


class TestDeepgramE2E:
    async def test_deepgram_env_auto_configures_session_for_llm_stt_tts(self, start_jarvis_server) -> None:
        # Even if a placeholder OPENAI_API_KEY is present, Deepgram universal key takes priority
        srv = start_jarvis_server(
            env_overrides={
                "DEEPGRAM_API_KEY": "dg-secret-env-key",
                "OPENAI_API_KEY": "sk-...",
            }
        )
        async with websockets.connect(f"{srv.ws_url}/ws") as ws:
            init_msg = json.loads(await asyncio.wait_for(ws.recv(), timeout=2.0))
            cfg = init_msg["payload"]["config"]
            assert cfg["llmProvider"] == "deepgram"
            assert cfg["llmModel"] == "gpt-4o-mini"
            assert cfg["sttProvider"] == "deepgram"
            assert cfg["sttModel"] == "nova-3"
            assert cfg["ttsProvider"] == "deepgram"
            assert cfg["ttsModel"] == "aura-2-thalia-en"
            assert "deepgramApiKey" not in cfg
            assert "dg-secret-env-key" not in json.dumps(init_msg)

    async def test_deepgram_api_key_is_redacted_on_config_update(self, start_jarvis_server) -> None:
        srv = start_jarvis_server()
        async with websockets.connect(f"{srv.ws_url}/ws") as ws:
            await ws.recv()
            await ws.send(json.dumps({"type": "config", "payload": {"deepgramApiKey": "dg-client-secret-123"}}))
            resp = json.loads(await asyncio.wait_for(ws.recv(), timeout=2.0))
            assert "deepgramApiKey" not in resp["payload"]["config"]
            assert "dg-client-secret-123" not in json.dumps(resp)

    def test_deepgram_stt_endpoint_e2e(self, start_jarvis_server, mock_deepgram_rest) -> None:
        dg_url, state = mock_deepgram_rest
        srv = start_jarvis_server(
            env_overrides={
                "DEEPGRAM_API_KEY": "dg-stt-key",
                "DEEPGRAM_API_BASE": dg_url,
            }
        )
        resp = httpx.post(
            f"{srv.http_url}/api/stt?model=nova-3&language=en-US",
            content=b"WEBM_AUDIO_BYTES",
            headers={"Content-Type": "audio/webm"},
            timeout=5.0,
        )
        assert resp.status_code == 200
        assert resp.json() == {"transcript": "Hello JARVIS via Deepgram", "confidence": 0.98}
        assert len(state["requests"]) == 1
        req = state["requests"][0]
        assert req["headers"]["authorization"] == "Token dg-stt-key"
        assert req["body"] == b"WEBM_AUDIO_BYTES"

    def test_deepgram_tts_endpoint_e2e(self, start_jarvis_server, mock_deepgram_rest) -> None:
        dg_url, state = mock_deepgram_rest
        srv = start_jarvis_server(
            env_overrides={
                "DEEPGRAM_API_KEY": "dg-tts-key",
                "DEEPGRAM_API_BASE": dg_url,
            }
        )
        resp = httpx.post(
            f"{srv.http_url}/api/tts",
            json={"text": "Systems online, Sir.", "model": "aura-2-thalia-en"},
            timeout=5.0,
        )
        assert resp.status_code == 200
        assert resp.headers["content-type"].startswith("audio/mpeg")
        assert resp.content == b"ID3MOCKMP3DATA"
        req = state["requests"][0]
        assert req["headers"]["authorization"] == "Token dg-tts-key"
        assert json.loads(req["body"].decode("utf-8")) == {"text": "Systems online, Sir."}

    async def test_deepgram_voice_agent_llm_and_tts_audio_e2e(
        self, start_jarvis_server, mock_deepgram_rest
    ) -> None:
        dg_rest_url, _ = mock_deepgram_rest
        agent_records: list[dict[str, Any]] = []

        async def mock_agent(ws):
            agent_records.append({"headers": dict(ws.request.headers), "messages": []})
            await ws.send(json.dumps({"type": "Welcome", "request_id": "req-dg-1"}))
            async for raw in ws:
                msg = json.loads(raw)
                agent_records[-1]["messages"].append(msg)
                if msg["type"] == "Settings":
                    await ws.send(json.dumps({"type": "SettingsApplied"}))
                elif msg["type"] == "InjectUserMessage":
                    await ws.send(
                        json.dumps(
                            {
                                "type": "ConversationText",
                                "role": "assistant",
                                "conversational_behavior": "default",
                                "content": f"Deepgram reply to: {msg['content']}",
                            }
                        )
                    )
                    await ws.send(json.dumps({"type": "AgentAudioDone"}))

        async with websockets.serve(mock_agent, "127.0.0.1", 0) as agent_srv:
            agent_port = agent_srv.sockets[0].getsockname()[1]
            srv = start_jarvis_server(
                env_overrides={
                    "DEEPGRAM_API_KEY": "dg-unified-key",
                    "DEEPGRAM_API_BASE": dg_rest_url,
                    "DEEPGRAM_AGENT_URL": f"ws://127.0.0.1:{agent_port}",
                }
            )

            async with websockets.connect(f"{srv.ws_url}/ws") as ws:
                await ws.recv()  # initial status (auto-configured to deepgram)
                await ws.send(
                    json.dumps(
                        {
                            "type": "command",
                            "payload": {
                                "transcript": "Check reactor status",
                                "confidence": 0.99,
                                "timestamp": 1700000000000,
                            },
                        }
                    )
                )
                msgs = await recv_until(ws, {"transcript", "response"})
                resp = next(m for m in msgs if m["type"] == "response")["payload"]
                assert resp["text"] == "Deepgram reply to: Check reactor status"
                expected_b64 = base64.b64encode(b"ID3MOCKMP3DATA").decode("ascii")
                assert resp["audioUrl"] == f"data:audio/mpeg;base64,{expected_b64}"

        assert len(agent_records) == 1
        assert agent_records[0]["headers"].get("authorization") == "Token dg-unified-key"
        settings_msg = agent_records[0]["messages"][0]
        assert settings_msg["type"] == "Settings"
        assert settings_msg["agent"]["listen"]["provider"] == {"type": "deepgram", "model": "nova-3"}
        assert settings_msg["agent"]["think"]["provider"] == {"type": "open_ai", "model": "gpt-4o-mini"}
        assert settings_msg["agent"]["speak"]["provider"] == {"type": "deepgram", "model": "aura-2-thalia-en"}
        assert agent_records[0]["messages"][1] == {
            "type": "InjectUserMessage",
            "content": "Check reactor status",
        }
