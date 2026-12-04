from __future__ import annotations

import json
import re
import subprocess
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parent.parent


class TestRepositoryArchitecture:
    def test_expected_project_structure_exists(self) -> None:
        expected = [
            "package.json",
            "package-lock.json",
            "tsconfig.json",
            "tsconfig.client.json",
            "vite.config.ts",
            "index.html",
            ".env.example",
            "README.md",
            "Dockerfile",
            ".dockerignore",
            "docker-compose.yml",
            "deploy/aws/nginx.conf",
            "deploy/aws/jarvis.service",
            "deploy/aws/apprunner.yaml",
            "deploy/aws/ecs-task-definition.json",
            "deploy/aws/DEPLOY_AWS.md",
            "src/shared/types.ts",
            "src/server/index.ts",
            "src/client/main.tsx",
            "src/client/App.tsx",
            "src/client/hooks/useJarvis.ts",
            "src/client/components/VoiceVisualizer.tsx",
            "src/client/components/TranscriptLog.tsx",
            "src/client/components/SettingsPanel.tsx",
            "src/client/styles.css",
            "src/global.d.ts",
        ]
        missing = [p for p in expected if not (REPO_ROOT / p).is_file()]
        assert not missing, f"Missing expected files: {missing}"

    def test_package_manifest_scripts_and_dependencies(self) -> None:
        pkg = json.loads((REPO_ROOT / "package.json").read_text(encoding="utf-8"))
        assert pkg["type"] == "module"
        assert set(
            ["dev", "dev:server", "dev:client", "build", "build:server", "build:client", "typecheck:client", "start"]
        ).issubset(pkg["scripts"].keys())
        assert set(["dotenv", "react", "react-dom", "ws", "zod"]).issubset(pkg["dependencies"].keys())
        assert "typescript" in pkg["devDependencies"]
        assert "vite" in pkg["devDependencies"]

    def test_app_imports_shared_default_config(self) -> None:
        app_tsx = (REPO_ROOT / "src/client/App.tsx").read_text(encoding="utf-8")
        assert "DEFAULT_CONFIG" in app_tsx

    @pytest.mark.slow
    def test_full_build_succeeds(self) -> None:
        proc = subprocess.run(
            ["npm", "run", "build"],
            cwd=REPO_ROOT,
            capture_output=True,
            text=True,
            timeout=90,
        )
        assert proc.returncode == 0, f"npm run build failed:\n{proc.stdout}\n{proc.stderr}"
        assert (REPO_ROOT / "dist-server/server/index.js").is_file()
        assert (REPO_ROOT / "dist-client/index.html").is_file()

    def test_client_tsconfig_typecheck_succeeds(self) -> None:
        proc = subprocess.run(
            ["npx", "tsc", "-p", "tsconfig.client.json", "--noEmit"],
            cwd=REPO_ROOT,
            capture_output=True,
            text=True,
            timeout=60,
        )
        assert proc.returncode == 0, f"Client tsc failed:\n{proc.stdout}\n{proc.stderr}"

    def test_build_output_dir_matches_vite_and_tsconfig(self) -> None:
        vite_cfg = (REPO_ROOT / "vite.config.ts").read_text(encoding="utf-8")
        client_ts = json.loads((REPO_ROOT / "tsconfig.client.json").read_text(encoding="utf-8"))
        m = re.search(r"outDir:\s*'([^']+)'", vite_cfg)
        assert m is not None
        assert m.group(1) == client_ts["compilerOptions"]["outDir"].lstrip("./")


class TestClientAndDeployConfig:
    def test_documented_tts_and_space_shortcut_implemented(self) -> None:
        client_files = list((REPO_ROOT / "src/client").rglob("*.ts*"))
        combined = "\n".join(p.read_text(encoding="utf-8") for p in client_files)
        assert "speechSynthesis" in combined
        assert "Space" in combined and "keydown" in combined

    def test_voice_visualizer_uses_configured_language(self) -> None:
        vv_src = (REPO_ROOT / "src/client/components/VoiceVisualizer.tsx").read_text(encoding="utf-8")
        assert "language" in vv_src
        assert "recog.lang = language" in vv_src

    def test_settings_panel_connection_test_is_implemented(self) -> None:
        sp_src = (REPO_ROOT / "src/client/components/SettingsPanel.tsx").read_text(encoding="utf-8")
        assert "alert('Connection test would go here')" not in sp_src
        assert "/health" in sp_src

    def test_ecs_task_definition_is_valid_json(self) -> None:
        ecs = json.loads((REPO_ROOT / "deploy/aws/ecs-task-definition.json").read_text(encoding="utf-8"))
        assert ecs["containerDefinitions"][0]["portMappings"][0]["containerPort"] == 3001
