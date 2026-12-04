from __future__ import annotations

import asyncio
import json
import os
import re
import subprocess
import time

import httpx
import pytest
import websockets

from tests.conftest import REPO_ROOT, get_free_port


class TestViteDevServerAndProxy:
    @pytest.mark.slow
    async def test_vite_serves_app_and_proxies_ws_to_backend(self, start_jarvis_server) -> None:
        backend = start_jarvis_server(port=3001)
        vite_port = get_free_port()

        env = os.environ.copy()
        vite_proc = subprocess.Popen(
            ["npx", "vite", "--port", str(vite_port), "--strictPort", "--host", "127.0.0.1"],
            cwd=REPO_ROOT,
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        try:
            vite_http = f"http://127.0.0.1:{vite_port}"
            deadline = time.monotonic() + 15.0
            while time.monotonic() < deadline:
                if vite_proc.poll() is not None:
                    out, err = vite_proc.communicate()
                    raise RuntimeError(f"Vite exited early:\n{out}\n{err}")
                try:
                    r = httpx.get(vite_http, timeout=1.0)
                    if r.status_code == 200:
                        break
                except Exception:
                    pass
                time.sleep(0.1)
            else:
                raise TimeoutError("Vite dev server did not start in time")

            html_resp = httpx.get(vite_http, timeout=2.0)
            assert html_resp.status_code == 200
            assert "<title>JARVIS</title>" in html_resp.text
            assert "/src/client/main.tsx" in html_resp.text

            health_resp = httpx.get(f"{vite_http}/health", timeout=2.0)
            assert health_resp.status_code == 200
            assert health_resp.json()["status"] == "ok"

            async with websockets.connect(f"ws://127.0.0.1:{vite_port}/ws") as ws:
                msg = json.loads(await asyncio.wait_for(ws.recv(), timeout=3.0))
                assert msg["type"] == "status"
                assert msg["payload"]["status"] == "connected"
            assert backend.process.poll() is None
        finally:
            if vite_proc.poll() is None:
                vite_proc.terminate()
                try:
                    vite_proc.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    vite_proc.kill()
                    vite_proc.wait(timeout=2)


class TestClientBehaviorFixes:
    def test_client_uses_relative_ws_proxy_and_protocol_aware_url(self) -> None:
        hook_src = (REPO_ROOT / "src/client/hooks/useJarvis.ts").read_text(encoding="utf-8")
        assert "`ws://${window.location.hostname}:3001`" not in hook_src
        assert "wss:" in hook_src and "/ws" in hook_src

    def test_use_jarvis_exponential_backoff_is_not_reset_before_connect_succeeds(self) -> None:
        hook_src = (REPO_ROOT / "src/client/hooks/useJarvis.ts").read_text(encoding="utf-8")
        do_connect_body = hook_src.split("const doConnect")[1].split("ws.onopen")[0]
        assert "reconnectAttemptsRef.current = 0" not in do_connect_body

    def test_voice_visualizer_onend_respects_manual_stop(self) -> None:
        vv_src = (REPO_ROOT / "src/client/components/VoiceVisualizer.tsx").read_text(encoding="utf-8")
        onend_block = vv_src.split("recog.onend = () =>")[1].split("};")[0]
        assert "isListeningStateRef.current" in onend_block

    def test_visualizer_core_is_clickable(self) -> None:
        vv_src = (REPO_ROOT / "src/client/components/VoiceVisualizer.tsx").read_text(encoding="utf-8")
        core_div = re.search(r"<div[\s\S]*?className=\{visualizerClasses\}[\s\S]*?>", vv_src)
        assert core_div is not None
        assert "onClick" in core_div.group(0)
