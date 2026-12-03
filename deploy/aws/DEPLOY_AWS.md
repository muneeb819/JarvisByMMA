# Deploying JARVIS on AWS

JARVIS is built as a unified production service (`npm run build && npm start`) that serves both the compiled React UI (`dist-client/`) and the WebSocket/HTTP backend (`dist-server/`) on port `3001`.

> **Important Browser Requirement:** Web Speech API (`SpeechRecognition`) and microphone capture (`getUserMedia`) require a **secure origin (`https://`)** in production browsers. Always terminate TLS (`https://` / `wss://`) in front of JARVIS via AWS ALB + ACM, AWS App Runner, CloudFront, or Nginx + Let's Encrypt.

---

## Option 1: AWS EC2 + Docker (Fastest Self-Managed Server)

1. **Launch an EC2 Instance** (Ubuntu 24.04 or Amazon Linux 2023, `t3.small` or larger).
   - Security Group inbound rules: `22/tcp` (your IP), `80/tcp`, `443/tcp`. Keep `3001/tcp` private behind Nginx or an ALB.
2. **Install Docker & Compose**, clone the repo, and configure `.env`:
   ```bash
   cp .env.example .env
   # Set OPENAI_API_KEY / ANTHROPIC_API_KEY and ALLOWED_ORIGINS=https://your-domain.com
   docker compose up -d --build
   ```
3. **Configure Nginx + HTTPS (for `wss://` and microphone access):**
   - Copy `deploy/aws/nginx.conf` to `/etc/nginx/sites-available/jarvis.conf` (update `server_name`).
   - Run `sudo certbot --nginx -d your-domain.com`.
   - Verify: `curl https://your-domain.com/health`.

---

## Option 2: AWS EC2 + Native Node.js (`systemd`)

1. Install Node.js 22 LTS on EC2 and copy the repo to `/opt/jarvis`.
2. Build and configure:
   ```bash
   cd /opt/jarvis
   npm ci
   npm run build
   cp .env.example .env
   # Edit .env with API keys and ALLOWED_ORIGINS=https://your-domain.com
   ```
3. Install the `systemd` unit:
   ```bash
   sudo cp deploy/aws/jarvis.service /etc/systemd/system/jarvis.service
   sudo systemctl daemon-reload
   sudo systemctl enable --now jarvis
   sudo systemctl status jarvis
   ```
4. Front with `deploy/aws/nginx.conf` + Certbot TLS.

---

## Option 3: AWS ECS Fargate + Application Load Balancer (Containerized)

1. **Push Image to ECR:**
   ```bash
   aws ecr create-repository --repository-name jarvis-assistant
   aws ecr get-login-password --region <REGION> | docker login --username AWS --password-stdin <ACCOUNT_ID>.dkr.ecr.<REGION>.amazonaws.com
   docker build -t jarvis-assistant:latest .
   docker tag jarvis-assistant:latest <ACCOUNT_ID>.dkr.ecr.<REGION>.amazonaws.com/jarvis-assistant:latest
   docker push <ACCOUNT_ID>.dkr.ecr.<REGION>.amazonaws.com/jarvis-assistant:latest
   ```
2. **Store API keys in AWS Secrets Manager** and update placeholders in `deploy/aws/ecs-task-definition.json`.
3. **ALB Target Group Settings:**
   - Protocol: `HTTP`, Port: `3001`
   - Health check path: `/health` (`200` OK)
   - Listener: `HTTPS:443` with ACM certificate (automatically handles `wss://` WebSocket upgrades)
   - Target group stickiness: Enable if scaling > 1 task (sessions are stored in-memory) and set ALB idle timeout >= `120s` (JARVIS sends WS ping heartbeats every `30s`).

---

## Option 4: AWS App Runner

1. Connect your GitHub repository to AWS App Runner and select `deploy/aws/apprunner.yaml` (or deploy the `Dockerfile` image from ECR).
2. Add environment variables (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `ALLOWED_ORIGINS=https://<your-apprunner-domain>`).
3. Configure App Runner health check protocol `HTTP` on path `/health`.

---

## Production Security Checklist

- Set `NODE_ENV=production` and `ALLOWED_ORIGINS=https://your-domain.com` to block Cross-Site WebSocket Hijacking.
- Keep `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` in AWS Secrets Manager or `.env` rather than entering them in browser settings.
- Optionally set `JARVIS_AUTH_TOKEN` to require token auth on WebSocket connections.
- Use IMDSv2 (`HttpTokens: required`) on EC2/ECS hosts.
