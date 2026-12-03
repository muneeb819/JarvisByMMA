from __future__ import annotations

import asyncio
import json

import websockets


async def recv_until(ws, target_types: set[str], timeout: float = 5.0) -> list[dict]:
    collected: list[dict] = []
    seen_types: set[str] = set()
    deadline = asyncio.get_event_loop().time() + timeout
    while not target_types.issubset(seen_types):
        remaining = deadline - asyncio.get_event_loop().time()
        if remaining <= 0:
            raise TimeoutError(f"Timed out waiting for {target_types}; got {collected}")
        raw = await asyncio.wait_for(ws.recv(), timeout=remaining)
        msg = json.loads(raw)
        collected.append(msg)
        seen_types.add(msg["type"])
    return collected


class TestLocalOllamaE2E:
    async def test_single_turn_local_llm_e2e(self, start_jarvis_server, mock_llm_server) -> None:
        mock_url, ctrl = mock_llm_server
        ctrl.ollama_handler = lambda req: (
            200,
            {"message": {"role": "assistant", "content": f"Echo: {req.body_json['messages'][-1]['content']}"}},
        )

        srv = start_jarvis_server(env_overrides={"LOCAL_LLM_URL": mock_url})
        async with websockets.connect(srv.ws_url) as ws:
            await ws.recv()

            await ws.send(
                json.dumps(
                    {
                        "type": "config",
                        "payload": {"llmProvider": "local", "llmModel": "llama3", "systemPrompt": "Be concise."},
                    }
                )
            )
            await ws.recv()

            await ws.send(
                json.dumps(
                    {
                        "type": "command",
                        "payload": {
                            "transcript": "What time is it?",
                            "confidence": 0.95,
                            "timestamp": 1700000000000,
                        },
                    }
                )
            )

            msgs = await recv_until(ws, {"transcript", "response"})
            transcript_msg = next(m for m in msgs if m["type"] == "transcript")
            response_msg = next(m for m in msgs if m["type"] == "response")

            assert transcript_msg["payload"]["transcript"] == "What time is it?"
            assert isinstance(transcript_msg["payload"]["id"], str) and transcript_msg["payload"]["id"]
            assert response_msg["payload"]["text"] == "Echo: What time is it?"

        assert len(ctrl.requests) == 1
        sent = ctrl.requests[0].body_json
        assert sent["model"] == "llama3"
        assert sent["stream"] is False
        assert sent["messages"] == [
            {"role": "system", "content": "Be concise."},
            {"role": "user", "content": "What time is it?"},
        ]

    async def test_history_windowing_limits_to_last_10_messages_and_starts_with_user(
        self, start_jarvis_server, mock_llm_server
    ) -> None:
        mock_url, ctrl = mock_llm_server
        srv = start_jarvis_server(env_overrides={"LOCAL_LLM_URL": mock_url})

        async with websockets.connect(srv.ws_url) as ws:
            await ws.recv()
            await ws.send(json.dumps({"type": "config", "payload": {"llmProvider": "local", "llmModel": "llama3"}}))
            await ws.recv()

            # Send 7 turns -> before turn 7, history has 12 messages (6 user + 6 assistant)
            for i in range(1, 8):
                await ws.send(
                    json.dumps(
                        {
                            "type": "command",
                            "payload": {
                                "id": f"cmd-{i}",
                                "transcript": f"Turn {i}",
                                "confidence": 0.9,
                                "timestamp": 1700000000000 + i,
                            },
                        }
                    )
                )
                await recv_until(ws, {"transcript", "response"})

        last_sent_messages = ctrl.requests[-1].body_json["messages"]
        # 1 system + 10 history + 1 current user = 12 messages max
        assert len(last_sent_messages) == 12
        assert last_sent_messages[0]["role"] == "system"
        assert last_sent_messages[1] == {"role": "user", "content": "Turn 2"}
        assert last_sent_messages[-1] == {"role": "user", "content": "Turn 7"}
        for msg in last_sent_messages:
            assert set(msg.keys()) == {"role", "content"}


class TestOpenAIAnthropicAndCustomE2E:
    async def test_openai_e2e_request_headers_and_response(self, start_jarvis_server, mock_llm_server) -> None:
        mock_url, ctrl = mock_llm_server
        srv = start_jarvis_server(
            env_overrides={
                "MOCK_LLM_BASE_URL": mock_url,
                "OPENAI_API_KEY": "sk-env-openai-test",
            },
            use_fetch_redirect=True,
        )

        async with websockets.connect(srv.ws_url) as ws:
            await ws.recv()
            await ws.send(
                json.dumps(
                    {
                        "type": "config",
                        "payload": {"llmProvider": "openai", "llmModel": "gpt-4-turbo-preview"},
                    }
                )
            )
            await ws.recv()
            await ws.send(
                json.dumps(
                    {
                        "type": "command",
                        "payload": {
                            "id": "oai-1",
                            "transcript": "Status report",
                            "confidence": 0.98,
                            "timestamp": 1700000001000,
                        },
                    }
                )
            )
            msgs = await recv_until(ws, {"transcript", "response"})
            resp = next(m for m in msgs if m["type"] == "response")
            assert resp["payload"]["text"] == "Mock OpenAI response"

        assert len(ctrl.requests) == 1
        req = ctrl.requests[0]
        assert req.path == "/openai/v1/chat/completions"
        assert req.headers["authorization"] == "Bearer sk-env-openai-test"
        assert req.body_json["model"] == "gpt-4-turbo-preview"
        assert req.body_json["max_tokens"] == 500
        assert req.body_json["temperature"] == 0.7

    async def test_client_config_api_key_overrides_env_key(self, start_jarvis_server, mock_llm_server) -> None:
        mock_url, ctrl = mock_llm_server
        srv = start_jarvis_server(
            env_overrides={
                "MOCK_LLM_BASE_URL": mock_url,
                "OPENAI_API_KEY": "sk-env-default",
            },
            use_fetch_redirect=True,
        )

        async with websockets.connect(srv.ws_url) as ws:
            await ws.recv()
            await ws.send(
                json.dumps(
                    {
                        "type": "config",
                        "payload": {"llmProvider": "openai", "apiKey": "sk-user-override"},
                    }
                )
            )
            await ws.recv()
            await ws.send(
                json.dumps(
                    {
                        "type": "command",
                        "payload": {"transcript": "Hello", "confidence": 0.9, "timestamp": 1700000001500},
                    }
                )
            )
            await recv_until(ws, {"transcript", "response"})

        assert ctrl.requests[0].headers["authorization"] == "Bearer sk-user-override"

    async def test_anthropic_multiturn_e2e_alternates_roles_without_timestamp(
        self, start_jarvis_server, mock_llm_server
    ) -> None:
        mock_url, ctrl = mock_llm_server
        srv = start_jarvis_server(
            env_overrides={
                "MOCK_LLM_BASE_URL": mock_url,
                "ANTHROPIC_API_KEY": "sk-ant-env-test",
            },
            use_fetch_redirect=True,
        )

        async with websockets.connect(srv.ws_url) as ws:
            await ws.recv()
            await ws.send(
                json.dumps(
                    {
                        "type": "config",
                        "payload": {
                            "llmProvider": "anthropic",
                            "llmModel": "claude-3-5-sonnet-20241022",
                            "systemPrompt": "Anthropic system prompt",
                        },
                    }
                )
            )
            await ws.recv()
            for idx, text in enumerate(("Hello Claude", "Follow up")):
                await ws.send(
                    json.dumps(
                        {
                            "type": "command",
                            "payload": {
                                "id": f"ant-{idx}",
                                "transcript": text,
                                "confidence": 0.99,
                                "timestamp": 1700000002000 + idx,
                            },
                        }
                    )
                )
                msgs = await recv_until(ws, {"transcript", "response"})
                resp = next(m for m in msgs if m["type"] == "response")
                assert resp["payload"]["text"] == "Mock Anthropic response"

        assert len(ctrl.requests) == 2
        req2 = ctrl.requests[1]
        assert req2.path == "/anthropic/v1/messages"
        assert req2.headers["x-api-key"] == "sk-ant-env-test"
        assert req2.headers["anthropic-version"] == "2023-06-01"
        assert req2.body_json["system"] == "Anthropic system prompt"
        assert req2.body_json["messages"] == [
            {"role": "user", "content": "Hello Claude"},
            {"role": "assistant", "content": "Mock Anthropic response"},
            {"role": "user", "content": "Follow up"},
        ]

    async def test_custom_llm_provider_via_server_env(self, start_jarvis_server, mock_llm_server) -> None:
        mock_url, ctrl = mock_llm_server
        srv = start_jarvis_server(
            env_overrides={
                "CUSTOM_LLM_URL": f"{mock_url}/openai/v1/chat/completions",
                "CUSTOM_LLM_API_KEY": "custom-secret",
            }
        )
        async with websockets.connect(srv.ws_url) as ws:
            await ws.recv()
            await ws.send(json.dumps({"type": "config", "payload": {"llmProvider": "custom", "llmModel": "my-model"}}))
            await ws.recv()
            await ws.send(
                json.dumps(
                    {
                        "type": "command",
                        "payload": {"transcript": "Ping custom", "confidence": 0.9, "timestamp": 1700000000000},
                    }
                )
            )
            msgs = await recv_until(ws, {"transcript", "response"})
            resp = next(m for m in msgs if m["type"] == "response")
            assert resp["payload"]["text"] == "Mock OpenAI response"
            assert ctrl.requests[0].headers["authorization"] == "Bearer custom-secret"

    async def test_missing_api_keys_return_helpful_message(self, start_jarvis_server) -> None:
        srv = start_jarvis_server()
        async with websockets.connect(srv.ws_url) as ws:
            await ws.recv()
            await ws.send(json.dumps({"type": "config", "payload": {"llmProvider": "openai"}}))
            await ws.recv()
            await ws.send(
                json.dumps(
                    {
                        "type": "command",
                        "payload": {"transcript": "Hi", "confidence": 0.9, "timestamp": 1700000000000},
                    }
                )
            )
            msgs = await recv_until(ws, {"transcript", "response"})
            resp = next(m for m in msgs if m["type"] == "response")
            assert "OpenAI API key not configured" in resp["payload"]["text"]

            await ws.send(json.dumps({"type": "config", "payload": {"llmProvider": "anthropic"}}))
            await ws.recv()
            await ws.send(
                json.dumps(
                    {
                        "type": "command",
                        "payload": {"transcript": "Hi", "confidence": 0.9, "timestamp": 1700000000001},
                    }
                )
            )
            msgs = await recv_until(ws, {"transcript", "response"})
            resp = next(m for m in msgs if m["type"] == "response")
            assert "Anthropic API key not configured" in resp["payload"]["text"]

    async def test_upstream_llm_error_does_not_pollute_history(self, start_jarvis_server, mock_llm_server) -> None:
        mock_url, ctrl = mock_llm_server
        call_count = 0

        def handler(req):
            nonlocal call_count
            call_count += 1
            if call_count == 1:
                return (500, {"error": "Upstream failure"})
            return (200, {"message": {"role": "assistant", "content": "Recovered"}})

        ctrl.ollama_handler = handler
        srv = start_jarvis_server(env_overrides={"LOCAL_LLM_URL": mock_url})

        async with websockets.connect(srv.ws_url) as ws:
            await ws.recv()
            await ws.send(json.dumps({"type": "config", "payload": {"llmProvider": "local", "llmModel": "llama3"}}))
            await ws.recv()

            await ws.send(
                json.dumps(
                    {
                        "type": "command",
                        "payload": {"transcript": "First", "confidence": 0.9, "timestamp": 1700000000000},
                    }
                )
            )
            await recv_until(ws, {"transcript", "response"})

            await ws.send(
                json.dumps(
                    {
                        "type": "command",
                        "payload": {"transcript": "Second", "confidence": 0.9, "timestamp": 1700000000001},
                    }
                )
            )
            await recv_until(ws, {"transcript", "response"})

        second_messages = ctrl.requests[1].body_json["messages"]
        contents = [m["content"] for m in second_messages]
        assert "I encountered an error processing that request." not in contents
        assert "First" not in contents
