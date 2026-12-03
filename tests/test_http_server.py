from __future__ import annotations

import asyncio
import signal
import subprocess

import httpx
import websockets

from tests.conftest import REPO_ROOT


class TestHttpServer:
    def test_health_endpoint_returns_ok_and_zero_sessions(self, start_jarvis_server) -> None:
        srv = start_jarvis_server()
        resp = httpx.get(f"{srv.http_url}/health", timeout=2.0)
        assert resp.status_code == 200
        assert resp.headers.get("content-type", "").startswith("application/json")
        data = resp.json()
        assert data["status"] == "ok"
        assert data["sessions"] == 0
        assert isinstance(data["uptime"], int)

    def test_health_endpoint_ignores_query_parameters_and_supports_healthz(self, start_jarvis_server) -> None:
        srv = start_jarvis_server()
        r1 = httpx.get(f"{srv.http_url}/health?verbose=1", timeout=2.0)
        r2 = httpx.get(f"{srv.http_url}/healthz", timeout=2.0)
        r3 = httpx.head(f"{srv.http_url}/health", timeout=2.0)
        assert r1.status_code == 200
        assert r2.status_code == 200
        assert r3.status_code == 200

    async def test_health_endpoint_tracks_active_websocket_sessions(self, start_jarvis_server) -> None:
        srv = start_jarvis_server()
        async with websockets.connect(srv.ws_url) as ws1:
            await ws1.recv()
            r1 = httpx.get(f"{srv.http_url}/health", timeout=2.0)
            assert r1.json()["sessions"] == 1

            async with websockets.connect(srv.ws_url) as ws2:
                await ws2.recv()
                r2 = httpx.get(f"{srv.http_url}/health", timeout=2.0)
                assert r2.json()["sessions"] == 2

        await asyncio.sleep(0.1)
        r3 = httpx.get(f"{srv.http_url}/health", timeout=2.0)
        assert r3.json()["sessions"] == 0

    def test_root_serves_built_frontend_in_production(self, start_jarvis_server) -> None:
        srv = start_jarvis_server()
        resp = httpx.get(f"{srv.http_url}/", timeout=2.0)
        assert resp.status_code == 200
        assert "text/html" in resp.headers.get("content-type", "")
        assert '<div id="root"></div>' in resp.text
        assert resp.headers.get("x-content-type-options") == "nosniff"

    def test_static_path_traversal_is_blocked(self, start_jarvis_server) -> None:
        srv = start_jarvis_server()
        resp = httpx.get(f"{srv.http_url}/../package.json", timeout=2.0)
        assert resp.status_code in (403, 404)

    def test_unknown_routes_return_404(self, start_jarvis_server) -> None:
        srv = start_jarvis_server()
        for path in ("/nonexistent", "/api/unknown", "/status"):
            resp = httpx.get(f"{srv.http_url}{path}", timeout=2.0)
            assert resp.status_code == 404

    def test_invalid_port_env_fails_fast_with_bad_port_error(self, built_server_dist) -> None:
        proc = subprocess.Popen(
            ["node", str(built_server_dist)],
            cwd=REPO_ROOT,
            env={"PATH": "/usr/local/bin:/usr/bin:/bin", "PORT": "not_a_number"},
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        _, err = proc.communicate(timeout=5)
        assert proc.returncode != 0
        assert "ERR_SOCKET_BAD_PORT" in err

    def test_graceful_shutdown_on_sigint_and_sigterm(self, start_jarvis_server) -> None:
        s1 = start_jarvis_server()
        s1.process.send_signal(signal.SIGINT)
        assert s1.process.wait(timeout=5) == 0

        s2 = start_jarvis_server()
        s2.process.send_signal(signal.SIGTERM)
        assert s2.process.wait(timeout=5) == 0
