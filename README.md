# ChainPulse

Live Ethereum/BSC block, gas, and JSON-RPC telemetry console powered by **GetBlock JSON-RPC**, **Cloudflare Workers**, **Go 1.26**, **NATS**, **Redis**, **WebSockets**, and **Next.js**.

## Architecture

```mermaid
flowchart LR
  UI["Next.js Dashboard (Vercel)"] -- "WebSocket /ws & REST /api/*" --> API["Go 1.26 Telemetry API (Railway / K8s)"]
  API -- "Publish chainpulse.blocks.new" --> NATS["NATS Pub/Sub"]
  NATS -- "Fan-out to WS Hub" --> API
  API -- "Cache 25 head blocks + history" --> Redis["Redis 7"]
  API -- "JSON-RPC (5s timeout + backoff)" --> Edge["Cloudflare Worker RPC Proxy"]
  Edge -- "Allowlist · Rate Limit · Edge Cache" --> GetBlock["GetBlock Ethereum JSON-RPC"]
```

## Production Engineering Highlights

- **Edge Security & Caching (`worker/`)**: Strictly allowlists 7 read-only EVM RPC methods (`403` otherwise), bounds request bodies (`413`), enforces per-IP rate limiting (`429` + `Retry-After`), caches immutable blocks/receipts via Cloudflare Cache API, propagates `X-Correlation-Id`, and emits `X-Cache` & `X-Upstream-Latency-Ms` without ever exposing upstream API keys.
- **Resilient Go Backend (`api/`)**: Single Go 1.26 binary with 5s outbound RPC timeouts, bounded exponential backoff + jitter, block-number deduplication, NATS pub/sub fan-out, Redis head-block snapshot caching with automatic in-memory fallback, bounded per-client WebSocket send buffers that shed slow consumers without blocking the hub, structured JSON `slog` logs, `/healthz` + `/readyz` probes, and `SIGTERM` graceful drain.
- **Operator Telemetry Console (`web/`)**: Dark Linear/Vercel-inspired Next.js App Router dashboard with `shadcn/ui` primitives, live WebSocket auto-reconnect + REST fallback, P95 latency & cache-hit KPIs, lightweight SVG gas/latency sparkline, live block table, and 1-box Wallet Address / Tx Hash Lookup.

## Repository Layout

```text
chainpulse/
├── worker/          # Cloudflare Worker edge JSON-RPC proxy (TypeScript, wrangler.toml)
├── api/             # Go 1.26 poller, NATS + Redis store, WebSocket hub, REST API, Dockerfile
├── web/             # Next.js App Router dark telemetry console (TypeScript, Tailwind, shadcn/ui)
├── k8s/             # Kubernetes Deployment & Service manifests for the Go API
└── docker-compose.yml
```

## Local Development

### Option A — Full Stack with Docker Compose
```bash
docker compose up --build
```
Open `http://localhost:3000`. API health: `http://localhost:8080/readyz`.

### Option B — Run Services Individually
1. **Cloudflare Worker (Edge RPC Proxy):**
   ```bash
   cd worker
   cp .dev.vars.example .dev.vars   # Optional: add your GetBlock RPC URL (uses public ETH fallback if unset)
   npm install
   npm run dev                      # Runs on http://127.0.0.1:8787
   ```
2. **Go API:**
   ```bash
   cd api
   RPC_URL=http://127.0.0.1:8787 go run ./cmd/chainpulse
   # Run tests with race detector:
   go test -race -v ./...
   ```
3. **Next.js Dashboard:**
   ```bash
   cd web
   npm install
   npm run dev                      # Runs on http://localhost:3000
   ```

## Deployment Guide

### 1. Deploy Edge RPC Proxy to Cloudflare Workers
```bash
cd worker
npx wrangler login
npx wrangler secret put GETBLOCK_RPC_URL   # Paste your GetBlock JSON-RPC URL
npx wrangler deploy
```
Copy your deployed Worker URL (e.g., `https://chainpulse-rpc-proxy.<your-subdomain>.workers.dev`).

### 2. Deploy Go API + Redis + NATS to Railway
1. Create a new Railway project and add **Redis** from the template catalog.
2. Add a **NATS** service using Docker image `nats:2-alpine` (internal port `4222`).
3. Add a service from your GitHub repo with **Root Directory** set to `api` (Railway auto-detects `api/Dockerfile`).
4. Configure environment variables on the `api` service:
   - `RPC_URL` = your Cloudflare Worker URL
   - `REDIS_URL` = `${{Redis.REDIS_URL}}`
   - `NATS_URL` = `nats://nats.railway.internal:4222`
   - `CHAIN_NAME` = `Ethereum Mainnet` (or `BNB Smart Chain`)
   - `POLL_INTERVAL_SECONDS` = `8`
5. Generate a public Railway domain (e.g., `api-chainpulse.up.railway.app`).

### 3. Deploy Dashboard to Vercel (`rpc.bennyduah.com`)
```bash
cd web
npx vercel link
npx vercel env add NEXT_PUBLIC_API_URL production   # https://<your-railway-api-domain>
npx vercel env add NEXT_PUBLIC_WS_URL production    # wss://<your-railway-api-domain>/ws
npx vercel --prod
```
Bind your custom subdomain (`rpc.bennyduah.com`) in **Vercel → Project Settings → Domains**.
