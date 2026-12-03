#!/usr/bin/env bash
# One-shot EC2 deployment script for JARVIS (Ubuntu 22.04/24.04 & Amazon Linux 2023)
# Usage on your EC2 instance:
#   OPENAI_API_KEY="sk-..." bash deploy-ec2.sh

set -euo pipefail

REPO_URL="${REPO_URL:-https://github.com/muneeb819/JarvisByMMA.git}"
BRANCH="${BRANCH:-arena/62485a2e-jarvisbymma}"
APP_DIR="${APP_DIR:-/opt/jarvis}"
DOMAIN="${DOMAIN:-ec2-3-26-177-58.ap-southeast-2.compute.amazonaws.com}"
PORT="${PORT:-3001}"

# Ensure 2 GB swap on low-RAM instances (e.g. t3.micro 1 GB) so Docker/Vite builds don't OOM
TOTAL_MEM_MB=$(awk '/MemTotal/ {print int($2/1024)}' /proc/meminfo 2>/dev/null || echo 2048)
if [ "$TOTAL_MEM_MB" -lt 1800 ] && [ ! -f /swapfile ] && [ "$(swapon --show | wc -l)" -eq 0 ]; then
  echo "==> Detected ${TOTAL_MEM_MB}MB RAM (t3.micro); creating 2G swapfile for reliable builds..."
  sudo fallocate -l 2G /swapfile 2>/dev/null || sudo dd if=/dev/zero of=/swapfile bs=1M count=2048
  sudo chmod 600 /swapfile
  sudo mkswap /swapfile
  sudo swapon /swapfile
  echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab >/dev/null
fi

echo "==> Detecting OS and installing missing prerequisites (git, curl, docker, nginx)..."
if command -v apt-get >/dev/null 2>&1; then
  sudo apt-get update -y
  APT_PKGS=()
  command -v git >/dev/null 2>&1 || APT_PKGS+=(git)
  command -v curl >/dev/null 2>&1 || APT_PKGS+=(curl)
  command -v nginx >/dev/null 2>&1 || APT_PKGS+=(nginx)
  APT_PKGS+=(ca-certificates)
  sudo apt-get install -y "${APT_PKGS[@]}"

  if ! command -v docker >/dev/null 2>&1; then
    curl -fsSL https://get.docker.com | sudo sh
    sudo usermod -aG docker "$USER" || true
  fi
  if ! sudo docker compose version >/dev/null 2>&1; then
    sudo apt-get install -y docker-compose-plugin || true
  fi
elif command -v dnf >/dev/null 2>&1; then
  DNF_PKGS=()
  command -v git >/dev/null 2>&1 || DNF_PKGS+=(git)
  # Amazon Linux 2023 ships curl-minimal, which conflicts with the full curl package
  command -v curl >/dev/null 2>&1 || DNF_PKGS+=(curl-minimal)
  command -v docker >/dev/null 2>&1 || DNF_PKGS+=(docker)
  command -v nginx >/dev/null 2>&1 || DNF_PKGS+=(nginx)
  if [ "${#DNF_PKGS[@]}" -gt 0 ]; then
    sudo dnf install -y "${DNF_PKGS[@]}"
  fi
  sudo systemctl enable --now docker
  sudo usermod -aG docker "$USER" || true
else
  echo "Unsupported package manager. Install git, docker, and nginx manually." >&2
  exit 1
fi

echo "==> Syncing ${REPO_URL} (branch: ${BRANCH}) into ${APP_DIR}..."
sudo mkdir -p "$APP_DIR"
sudo chown -R "$USER":"$USER" "$APP_DIR"

if [ -d "${APP_DIR}/.git" ]; then
  git -C "$APP_DIR" fetch origin "$BRANCH"
  git -C "$APP_DIR" checkout -B "$BRANCH" "origin/${BRANCH}"
  git -C "$APP_DIR" reset --hard "origin/${BRANCH}"
else
  if [ -n "$(ls -A "$APP_DIR" 2>/dev/null)" ]; then
    echo "Backing up existing non-git ${APP_DIR} to ${APP_DIR}.bak.$(date +%s)"
    sudo mv "$APP_DIR" "${APP_DIR}.bak.$(date +%s)"
    sudo mkdir -p "$APP_DIR"
    sudo chown -R "$USER":"$USER" "$APP_DIR"
  fi
  git clone --branch "$BRANCH" "$REPO_URL" "$APP_DIR"
fi

cd "$APP_DIR"

echo "==> Writing production .env..."
if [ ! -f .env ]; then
  cp .env.example .env
fi

set_env() {
  local key="$1" val="$2"
  if grep -q "^${key}=" .env; then
    sed -i "s|^${key}=.*|${key}=${val}|" .env
  elif grep -q "^# *${key}=" .env; then
    sed -i "s|^# *${key}=.*|${key}=${val}|" .env
  else
    echo "${key}=${val}" >> .env
  fi
}

set_env "PORT" "$PORT"
set_env "HOST" "0.0.0.0"
set_env "NODE_ENV" "production"
set_env "ALLOWED_ORIGINS" "${ALLOWED_ORIGINS:-http://${DOMAIN},https://${DOMAIN},http://3.26.177.58}"
if [ -n "${OPENAI_API_KEY:-}" ]; then set_env "OPENAI_API_KEY" "$OPENAI_API_KEY"; fi
if [ -n "${ANTHROPIC_API_KEY:-}" ]; then set_env "ANTHROPIC_API_KEY" "$ANTHROPIC_API_KEY"; fi
if [ -n "${DEEPGRAM_API_KEY:-}" ]; then
  set_env "DEEPGRAM_API_KEY" "$DEEPGRAM_API_KEY"
  # Remove placeholder OpenAI/Anthropic values if present so Deepgram acts as universal key
  sed -i '/^OPENAI_API_KEY=sk-\(\.\.\.\|your-openai-key\)$/d' .env
  sed -i '/^ANTHROPIC_API_KEY=sk-ant-\.\.\.$/d' .env
fi
if [ -n "${DEEPGRAM_LLM_MODEL:-}" ]; then set_env "DEEPGRAM_LLM_MODEL" "$DEEPGRAM_LLM_MODEL"; fi
if [ -n "${DEEPGRAM_STT_MODEL:-}" ]; then set_env "DEEPGRAM_STT_MODEL" "$DEEPGRAM_STT_MODEL"; fi
if [ -n "${DEEPGRAM_TTS_MODEL:-}" ]; then set_env "DEEPGRAM_TTS_MODEL" "$DEEPGRAM_TTS_MODEL"; fi
if [ -n "${JARVIS_AUTH_TOKEN:-}" ]; then set_env "JARVIS_AUTH_TOKEN" "$JARVIS_AUTH_TOKEN"; fi

echo "==> Building and starting JARVIS container (using legacy Docker builder; no buildx plugin required)..."
sudo DOCKER_BUILDKIT=0 docker build -t jarvis-assistant:latest .
sudo docker rm -f jarvis >/dev/null 2>&1 || true
sudo docker run -d \
  --name jarvis \
  --restart unless-stopped \
  -p "${PORT}:${PORT}" \
  --env-file .env \
  jarvis-assistant:latest

echo "==> Configuring Nginx reverse proxy for ${DOMAIN}..."
NGINX_CONF_CONTENT="map \$http_upgrade \$connection_upgrade {
    default upgrade;
    ''      close;
}

server {
    listen 80 default_server;
    server_name ${DOMAIN} 3.26.177.58 _;

    location /ws {
        proxy_pass http://127.0.0.1:${PORT};
        proxy_http_version 1.1;
        proxy_set_header Upgrade \$http_upgrade;
        proxy_set_header Connection \$connection_upgrade;
        proxy_set_header Host \$host;
        proxy_set_header Origin \$http_origin;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }

    location / {
        proxy_pass http://127.0.0.1:${PORT};
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
    }
}
"

# Remove stock default server configs that conflict on port 80
sudo rm -f /etc/nginx/sites-enabled/default /etc/nginx/conf.d/default.conf
if [ -f /etc/nginx/nginx.conf ] && grep -Eq '^\s*listen\s+(\[::\]:)?80\b' /etc/nginx/nginx.conf; then
  sudo cp -n /etc/nginx/nginx.conf /etc/nginx/nginx.conf.bak || true
  sudo python3 - <<'PY'
import pathlib, re
p = pathlib.Path('/etc/nginx/nginx.conf')
txt = p.read_text()
m = re.search(r'(?m)^[ \t]*server\s*\{', txt)
if m:
    start = m.start()
    depth = 0
    end = start
    for i in range(m.end() - 1, len(txt)):
        if txt[i] == '{':
            depth += 1
        elif txt[i] == '}':
            depth -= 1
            if depth == 0:
                end = i + 1
                break
    if depth == 0:
        p.write_text(txt[:start] + txt[end:])
PY
fi

if [ -d /etc/nginx/sites-available ]; then
  echo "$NGINX_CONF_CONTENT" | sudo tee /etc/nginx/sites-available/jarvis.conf >/dev/null
  sudo ln -sf /etc/nginx/sites-available/jarvis.conf /etc/nginx/sites-enabled/jarvis.conf
else
  echo "$NGINX_CONF_CONTENT" | sudo tee /etc/nginx/conf.d/jarvis.conf >/dev/null
fi

sudo nginx -t
sudo systemctl enable --now nginx
sudo systemctl reload nginx

echo "==> Waiting for health check..."
for i in $(seq 1 20); do
  if curl -fsS "http://127.0.0.1:${PORT}/health" >/dev/null 2>&1; then
    echo "JARVIS is UP!"
    curl -s "http://127.0.0.1:${PORT}/health" && echo ""
    echo "Open: http://${DOMAIN} (or http://3.26.177.58)"
    exit 0
  fi
  sleep 1
done

echo "Health check failed; check container logs with: sudo docker logs -f jarvis" >&2
exit 1
