from __future__ import annotations

import asyncio
import json

import pytest
import websockets


class TestWebSocketHandshakeAndPing:
    async def test_initial_connection_sends_status_and_default_config_on_root_and_ws(self, start_jarvis_server) -> None:
        srv = start_jarvis_server()
        for url in (srv.ws_url, f"{srv.ws_url}/ws"):
            async with websockets.connect(url) as ws:
                raw = await asyncio.wait_for(ws.recv(), timeout=2.0)
                msg = json.loads(raw)
                assert msg["type"] == "status"
                payload = msg["payload"]
                assert payload["status"] == "connected"
                assert isinstance(payload["sessionId"], str) and len(payload["sessionId"]) > 0
                cfg = payload["config"]
                assert cfg["language"] == "en-US"
                assert cfg["llmProvider"] == "deepgram"
                assert cfg["llmModel"] == "gpt-4o-mini"
                assert cfg["sttProvider"] == "deepgram"
                assert cfg["ttsProvider"] == "deepgram"
                assert "apiKey" not in cfg
                assert "deepgramApiKey" not in cfg

    async def test_ping_returns_alive_with_same_session_id(self, start_jarvis_server) -> None:
        srv = start_jarvis_server()
        async with websockets.connect(f"{srv.ws_url}/ws") as ws:
            init_msg = json.loads(await asyncio.wait_for(ws.recv(), timeout=2.0))
            sid = init_msg["payload"]["sessionId"]

            await ws.send(json.dumps({"type": "ping", "payload": {}}))
            pong = json.loads(await asyncio.wait_for(ws.recv(), timeout=2.0))
            assert pong == {
                "type": "status",
                "payload": {"status": "alive", "sessionId": sid},
            }


class TestWebSocketConfigAndValidation:
    async def test_valid_config_update_merges_partially(self, start_jarvis_server) -> None:
        srv = start_jarvis_server()
        async with websockets.connect(srv.ws_url) as ws:
            await ws.recv()

            await ws.send(
                json.dumps(
                    {
                        "type": "config",
                        "payload": {
                            "language": "en-GB",
                            "llmProvider": "local",
                            "llmModel": "llama3",
                            "wakeWord": "jarvis",
                        },
                    }
                )
            )
            resp = json.loads(await asyncio.wait_for(ws.recv(), timeout=2.0))
            assert resp["type"] == "status"
            cfg = resp["payload"]["config"]
            assert cfg["language"] == "en-GB"
            assert cfg["llmProvider"] == "local"
            assert cfg["llmModel"] == "llama3"
            assert cfg["wakeWord"] == "jarvis"
            assert "JARVIS" in cfg["systemPrompt"]

    async def test_invalid_top_level_message_returns_error(self, start_jarvis_server) -> None:
        srv = start_jarvis_server()
        async with websockets.connect(srv.ws_url) as ws:
            await ws.recv()

            await ws.send(json.dumps({"type": "unknown_type", "payload": {}}))
            err = json.loads(await asyncio.wait_for(ws.recv(), timeout=2.0))
            assert err == {"type": "error", "payload": "Invalid message format"}

    async def test_malformed_json_returns_error_message(self, start_jarvis_server) -> None:
        srv = start_jarvis_server()
        async with websockets.connect(srv.ws_url) as ws:
            await ws.recv()
            await ws.send("{not-valid-json")
            msg = json.loads(await asyncio.wait_for(ws.recv(), timeout=2.0))
            assert msg["type"] == "error"

    async def test_invalid_config_payload_returns_error(self, start_jarvis_server) -> None:
        srv = start_jarvis_server()
        async with websockets.connect(srv.ws_url) as ws:
            await ws.recv()
            await ws.send(
                json.dumps(
                    {
                        "type": "config",
                        "payload": {"llmProvider": "nonexistent_provider", "language": 12345},
                    }
                )
            )
            msg = json.loads(await asyncio.wait_for(ws.recv(), timeout=2.0))
            assert msg["type"] == "error"

    async def test_invalid_command_payload_returns_error(self, start_jarvis_server) -> None:
        srv = start_jarvis_server()
        async with websockets.connect(srv.ws_url) as ws:
            await ws.recv()
            await ws.send(
                json.dumps(
                    {
                        "type": "command",
                        "payload": {"transcript": "Hello"},
                    }
                )
            )
            msg = json.loads(await asyncio.wait_for(ws.recv(), timeout=2.0))
            assert msg["type"] == "error"

    async def test_empty_transcript_command_is_rejected(self, start_jarvis_server) -> None:
        srv = start_jarvis_server()
        async with websockets.connect(srv.ws_url) as ws:
            await ws.recv()
            await ws.send(
                json.dumps(
                    {
                        "type": "command",
                        "payload": {"transcript": "   ", "confidence": 0.9, "timestamp": 1700000000000},
                    }
                )
            )
            msg = json.loads(await asyncio.wait_for(ws.recv(), timeout=2.0))
            assert msg["type"] == "error"

    async def test_api_key_is_not_echoed_back_in_plaintext(self, start_jarvis_server) -> None:
        srv = start_jarvis_server()
        secret = "sk-super-secret-test-key-12345"
        async with websockets.connect(srv.ws_url) as ws:
            await ws.recv()
            await ws.send(json.dumps({"type": "config", "payload": {"apiKey": secret}}))
            resp = json.loads(await asyncio.wait_for(ws.recv(), timeout=2.0))
            assert "apiKey" not in resp["payload"]["config"]
            assert secret not in json.dumps(resp)


class TestSessionIsolation:
    async def test_concurrent_sessions_have_isolated_ids_and_configs(self, start_jarvis_server) -> None:
        srv = start_jarvis_server()
        async with websockets.connect(srv.ws_url) as ws1, websockets.connect(srv.ws_url) as ws2:
            m1 = json.loads(await asyncio.wait_for(ws1.recv(), timeout=2.0))
            m2 = json.loads(await asyncio.wait_for(ws2.recv(), timeout=2.0))
            assert m1["payload"]["sessionId"] != m2["payload"]["sessionId"]

            await ws1.send(json.dumps({"type": "config", "payload": {"language": "fr-FR", "llmProvider": "local"}}))
            u1 = json.loads(await asyncio.wait_for(ws1.recv(), timeout=2.0))
            assert u1["payload"]["config"]["language"] == "fr-FR"

            await ws2.send(json.dumps({"type": "config", "payload": {"wakeWord": "computer"}}))
            u2 = json.loads(await asyncio.wait_for(ws2.recv(), timeout=2.0))
            assert u2["payload"]["config"]["language"] == "en-US"
            assert u2["payload"]["config"]["llmProvider"] == "deepgram"
            assert u2["payload"]["config"]["wakeWord"] == "computer"


class TestWebSocketSecurity:
    async def test_cross_origin_websocket_connection_is_rejected(self, start_jarvis_server) -> None:
        srv = start_jarvis_server(env_overrides={"NODE_ENV": "production", "ALLOWED_ORIGINS": "https://jarvis.example.com"})
        with pytest.raises(Exception):
            async with websockets.connect(
                srv.ws_url,
                additional_headers={"Origin": "https://evil-attacker.example.com"},
            ) as ws:
                await asyncio.wait_for(ws.recv(), timeout=1.0)

        # Allowed origin succeeds
        async with websockets.connect(
            f"{srv.ws_url}/ws",
            additional_headers={"Origin": "https://jarvis.example.com"},
        ) as ws:
            msg = json.loads(await asyncio.wait_for(ws.recv(), timeout=2.0))
            assert msg["payload"]["status"] == "connected"

    async def test_jarvis_auth_token_enforced_when_configured(self, start_jarvis_server) -> None:
        srv = start_jarvis_server(env_overrides={"JARVIS_AUTH_TOKEN": "aws-prod-token-999"})
        with pytest.raises(Exception):
            async with websockets.connect(f"{srv.ws_url}/ws") as ws:
                await asyncio.wait_for(ws.recv(), timeout=1.0)

        async with websockets.connect(f"{srv.ws_url}/ws?token=aws-prod-token-999") as ws:
            msg = json.loads(await asyncio.wait_for(ws.recv(), timeout=2.0))
            assert msg["payload"]["status"] == "connected"
