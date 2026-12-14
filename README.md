# Domain Mailbox (`manascharchi.com`)

Lightweight self-hosted domain email dashboard powered by **FastAPI + SQLite + React** and **Mailgun + Cloudflare DNS**.

## Architecture

- **Inbound (Free option — Recommended)**: **Cloudflare Email Routing** (free) + `cloudflare-worker/worker.js` forwards raw MIME emails to `POST /api/webhooks/cloudflare/inbound` (verified via `X-Webhook-Secret`). No paid Mailgun plan needed.
- **Inbound (Mailgun paid option)**: Mailgun Inbound Routes forward parsed payloads to `POST /api/webhooks/mailgun/inbound` (verified with HMAC-SHA256).
- **Outbound**: Supports **Resend** (free tier supports custom domains), **SMTP** (Brevo, Gmail App Password, Zoho, etc.), **Mailgun HTTP API**, or **Dry-Run** mode.
- **FastAPI + SQLite**: Stores all Inbound (`inbox`), Outbound (`outbox`), and Deleted (`trash`) messages plus attachments in SQLite (`/data/mailbox.db` in Docker), and serves the React dashboard.
- **React + Vite**: 3-pane mailbox UI with Inbox, Outbox, Trash, search, star/unread filters, attachments, sandboxed HTML rendering, Reply/Forward/Compose, and a built-in routing & DNS setup reference.

## Docker (Single Container for Frontend + Backend)

Build and start the single container (multi-stage build compiles React into FastAPI's runtime image and persists SQLite in a Docker volume):

```bash
cp .env.example .env
# Edit .env with MAILGUN_API_KEY, MAILGUN_WEBHOOK_SIGNING_KEY, DASHBOARD_PASSWORD, etc.
docker compose up -d --build
```

Then open `http://localhost:8000`.

Or build & run directly with `docker`:

```bash
docker build -t manascharchi-mailbox .
docker run -d --name mailbox -p 8000:8000 --env-file .env -v mailbox_data:/data manascharchi-mailbox
```

## Quick Start (Local Development)

1. Copy `.env.example` to `.env` and fill in your Mailgun values (or leave `MAILGUN_DRY_RUN=true` to test locally without sending live emails):
   ```bash
   cp .env.example .env
   ```

2. Start the FastAPI backend:
   ```bash
   cd backend
   python3 -m venv .venv
   source .venv/bin/activate
   pip install -r requirements.txt
   uvicorn app.main:app --reload --port 8000
   ```

3. In another terminal, start the React frontend (or build it for single-process serving):
   ```bash
   cd frontend
   npm install
   npm run dev
   ```
   Open `http://localhost:5173`.

## Single-Server Production Run

Build the React bundle into `frontend/dist` and let FastAPI serve both the API and the UI on one port:

```bash
cd frontend
npm install
npm run build

cd ../backend
source .venv/bin/activate
uvicorn app.main:app --host 0.0.0.0 --port 8000
```

Before exposing publicly:
- Set `MAILGUN_API_KEY`, `MAILGUN_WEBHOOK_SIGNING_KEY`, and `MAILGUN_DRY_RUN=false`.
- Set a strong `DASHBOARD_PASSWORD` in `.env`.
- Set `ALLOW_UNSIGNED_WEBHOOKS=false` and `ALLOW_SIMULATE_INBOUND=false`.
- Put FastAPI behind HTTPS (Caddy, Nginx, or Cloudflare Tunnel) and point your Mailgun Inbound Route to `https://<your-host>/api/webhooks/mailgun/inbound`.

## Running Tests

```bash
cd backend
source .venv/bin/activate
pytest -v
```

## CI/CD Pipeline (GitHub Actions)

Every push to `main` runs [`.github/workflows/ci-cd.yml`](.github/workflows/ci-cd.yml):

1. **Test & Build Check**: Runs `pytest -v` on the FastAPI backend and `npm ci && npm run build` on the React frontend.
2. **Clean Docker Build & Smoke Test**: Builds the Docker image from scratch (`no-cache: true`), boots a test container, verifies `/api/health` and `/`, and pushes `:latest` + `:<sha>` to GitHub Container Registry (`ghcr.io/manas-charchi/mymail`).
3. **Auto-Deploy**:
   - **Remote VPS (SSH)**: Add GitHub Repository Secrets `VPS_HOST`, `VPS_USER`, `VPS_SSH_KEY` (and optional `VPS_PORT`, `VPS_APP_DIR`). Put your `.env` in `$VPS_APP_DIR/.env` on the server; every push pulls the new image and recreates the container while preserving `mailbox_data` (`/data/mailbox.db`).
   - **Self-Hosted Runner (Your own PC / server)**: If you register a GitHub self-hosted runner on the machine running Docker, set Repository Variable `ENABLE_SELF_HOSTED_DEPLOY=true` to use [`.github/workflows/deploy-self-hosted.yml`](.github/workflows/deploy-self-hosted.yml), which runs `docker compose build --no-cache && docker compose up -d --force-recreate` directly on that host.

# mymail
