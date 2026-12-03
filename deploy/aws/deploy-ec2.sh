#!/usr/bin/env bash
# One-shot EC2 deployment script for JARVIS (Ubuntu 22.04/24.04 & Amazon Linux 2023)
# Usage on your EC2 instance:
#   REPO_URL="https://github.com/muneeb819/JarvisByMMA.git" \
#   BRANCH="arena/62485a2e-jarvisbymma" \
#   OPENAI_API_KEY="sk-..." \
#   bash deploy-ec2.sh

set -euo pipefail

REPO_URL="${REPO_URL:-https://github.com/muneeb819/JarvisByMMA.git}"
BRANCH="${BRANCH:-arena/62485a2e-jarvisbymma}"
APP_DIR="${APP_DIR:-/opt/jarvis}"
DOMAIN="${DOMAIN:-ec2-3-26-177-58.ap-southeast-2.compute.amazonaws.com}"
PORT="${PORT:-3001}"

echo "==> Detecting OS and installing prerequisites (git, curl, docker, nginx)..."
if command -v apt-get >/dev/null 2>&1; then
  sudo apt-get update -y
  sudo apt-get install -y git curl ca-certificates nginx
  if ! command -v docker >/dev/null 2>&1; then
    curl -fsSL https://get.docker.com | sudo sh
    sudo usermod -aG docker "$USER" || true
  fi
  if ! docker compose version >/dev/null 2>&1; then
    sudo apt-get install -y docker-compose-plugin || true
  fi
elif command -v dnf >/dev/null 2>&1; then
  sudo dnf update -y
  sudo dnf install -y git curl docker nginx
  sudo systemctl enable --now docker
  sudo usermod -aG docker "$USER" || true
  if ! docker compose version >/dev/null 2>&1; then
    sudo mkdir -p /usr/local/lib/docker/cli-plugins
    sudo curl -SL "https://github.com/docker/compose/releases/latest/download/docker-compose-linux-$(uname -m)" \
      -o /usr/local/lib/docker/cli-plugins/docker-compose
    sudo chmod +x /usr/local/lib/docker/cli-plugins/docker-compose
  fi
else
  echo "Unsupported package manager. Install git, docker, docker compose, and nginx manually." >&2
  exit 1
fi

echo "==> Cloning/updating ${REPO_URL} (branch: ${BRANCH}) into ${APP_DIR}..."
sudo mkdir -p "$APP_DIR"
sudo chown -R "$USER":"$USER" "$APP_DIR"

if [ -d "${APP_DIR}/.git" ]; then
  git -C "$APP_DIR" fetch origin
  git -C "$APP_DIR" checkout "$BRANCH"
  git -C "$APP_DIR" pull --ff-only origin "$BRANCH"
else
  git clone --branch "$BRANCH" "$REPO_URL" "$APP_DIR"
fi

cd "$APP_DIR"

echo "==> Writing production .env..."
if [ ! -f .env ]; then
  cp .env.example .env
fi

# Update/set key variables safely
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
if [ -n "${JARVIS_AUTH_TOKEN:-}" ]; then set_env "JARVIS_AUTH_TOKEN" "$JARVIS_AUTH_TOKEN"; fi

echo "==> Building and starting JARVIS container..."
sudo docker compose up -d --build

echo "==> Configuring Nginx reverse proxy for ${DOMAIN}..."
NGINX_CONF_CONTENT="map \$http_upgrade \$connection_upgrade {
    default upgrade;
    ''      close;
}

server {
    listen 80;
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

if [ -d /etc/nginx/sites-available ]; then
  echo "$NGINX_CONF_CONTENT" | sudo tee /etc/nginx/sites-available/jarvis.conf >/dev/null
  sudo ln -sf /etc/nginx/sites-available/jarvis.conf /etc/nginx/sites-enabled/jarvis.conf
  sudo rm -f /etc/nginx/sites-enabled/default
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

echo "Health check failed; check container logs with: sudo docker compose logs -f" >&2
exit 1
