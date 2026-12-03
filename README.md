# ChainPulse

[![CI & Publish API Image](https://github.com/theimaginaryangel/chainpulse/actions/workflows/ci.yml/badge.svg)](https://github.com/theimaginaryangel/chainpulse/actions/workflows/ci.yml)

**ChainPulse** is a live Ethereum block, gas, and JSON-RPC telemetry monitor. It polls mainnet blocks through a Cloudflare Worker edge proxy in front of GetBlock, streams updates over NATS and WebSockets, and renders live chain health and address/transaction lookups in a clean HeroUI console.

- **Live Dashboard:** https://chainpulse-five.vercel.app *(custom domain: `rpc.bennyduah.com`)*
- **Live API Readiness:** https://api-production-d6c6e66d.up.railway.app/readyz
- **Live Edge RPC Proxy:** https://chainpulse.bennyasanteduah.workers.dev/healthz
- **Stack:** Go 1.26 · NATS · Redis · Cloudflare Workers · WebSockets · Next.js 15 (TypeScript) · HeroUI v3 · Docker · Kubernetes

---

## How It Works

```mermaid
flowchart LR
  UI["Next.js + HeroUI v3<br/>(Vercel)"] <-->|"WebSocket /ws + REST"| API["Go 1.26 API<br/>(Railway / K8s)"]
  API -->|"Pub/Sub: chainpulse.blocks.new"| NATS["NATS 2"]
  NATS -->|"Fan-out to WS Hub"| API
  API <-->|"Head 25 blocks + history"| Redis["Redis 7"]
  API -->|"JSON-RPC (5s timeout, 12s poll)"| Edge["Cloudflare Worker<br/>Edge RPC Proxy"]
  Edge -->|"Primary (Secret)"| GetBlock["GetBlock Ethereum RPC"]
  Edge -.->|"Auto Failover (402/429/5xx)"| Fallback["Public Ethereum RPC"]
```

1. **Edge RPC Proxy (`worker/`):** Protects the GetBlock API key, allowlists only 7 read-only EVM methods, caches finalized blocks and receipts at Cloudflare's edge (`X-Cache: HIT|MISS`), fails over automatically if the primary hits quota or errors (`X-Upstream`), and emits `X-Upstream-Latency-Ms` and `X-Correlation-Id`.
2. **Backend Service (`api/`):** A single Go 1.26 binary polls head block and gas price every 12 seconds (matching Ethereum's slot time), deduplicates by block number, caches the last 25 blocks and latency samples in Redis, and publishes new blocks to NATS (`chainpulse.blocks.new`).
3. **WebSocket Hub (`api/internal/hub`):** Subscribes to NATS, sends a full snapshot immediately on connect, and pushes new blocks live while shedding stalled clients cleanly.
4. **Operator Console (`web/`):** Built with Next.js App Router and HeroUI v3 (React Aria + Tailwind v4). Features a Light/Dark theme toggle, live KPI strip, interactive hover-scrub Gas/Latency chart, click-to-copy recent blocks table, and a 1-box Wallet Address / Tx Hash lookup.

---

## Production Safeguards

| Failure / Risk | How ChainPulse Handles It |
| :--- | :--- |
| **Exposed RPC keys or method abuse** | `GETBLOCK_RPC_URL` stays in Worker secrets; only 7 read-only EVM methods are allowed (`403` otherwise); payloads > 16 KB return `413`; per-IP rate limits return `429` + `Retry-After`. |
| **Primary RPC quota limit or outage** | Every upstream call has a 5-second timeout. On `402`/`429`/`5xx` or timeout, the Worker automatically fails over to `FALLBACK_RPC_URL`. The Go poller uses bounded exponential backoff + jitter (2s to 30s). |
| **Duplicate block events** | Deduplicated by block number before publishing to NATS or WebSockets. |
| **Slow WebSocket clients** | Bounded 16-message buffer per client; slow consumers are dropped cleanly without blocking the hub. |
| **Redis or NATS downtime** | Automatic fallback to an in-memory ring buffer and local broadcast channel; `/readyz` reports `degraded-fallback` while the dashboard stays live. |
| **Debugging in production** | `X-Correlation-Id` propagates across Go JSON `slog` logs and Cloudflare Workers Logs/Traces, alongside P95 tail latency and `/healthz` + `/readyz` probes. |
| **Zero-downtime deploys** | `SIGTERM`/`SIGINT` 10-second connection drain, non-root Docker images, Kubernetes probes, and GitHub Actions CI running `go test -race -v ./...`. |

---

## API Reference

| Endpoint | Purpose |
| :--- | :--- |
| `GET /ws` | Live WebSocket stream (initial `snapshot` on connect, then `block` updates; ping/pong heartbeat) |
| `GET /api/blocks` | Latest 25 cached blocks, gas/base fee (Gwei), edge cache hit %, P95 latency, and chart history |
| `GET /api/lookup?q=<0x...>` | Strict hex validation (`400` on invalid input); fetches ETH balance (40-hex address) or tx receipt (64-hex hash) |
| `GET /healthz` | Liveness probe (`200 OK`) |
| `GET /readyz` | Readiness check for Redis, NATS, poller health, cached block count, and active WS clients |

---

## Repository Structure

```text
chainpulse/
├── worker/                 # Cloudflare Worker edge RPC proxy (TypeScript, wrangler.toml)
├── api/                    # Go 1.26 service (poller, Redis/NATS store, WS hub, REST API, tests)
├── web/                    # Next.js 15 App Router console (TypeScript, Tailwind v4, HeroUI v3)
├── k8s/                    # Kubernetes Deployment & Service manifests for the Go API
├── .github/workflows/      # CI: go vet, go test -race, and GHCR Docker image publish
└── docker-compose.yml      # One-command local stack (Redis + NATS + Go API + Next.js)
```

---

## Run Locally

**Full stack with Docker:**
```bash
docker compose up --build
```
Dashboard: `http://localhost:3000` · API: `http://localhost:8080/readyz`

**Run tests & typechecks:**
```bash
cd api && go test -race -v ./...      # Block dedup, lookup validation, WS slow-client shedding, Redis/NATS fallback
cd worker && npm run typecheck        # Cloudflare Worker TypeScript check
cd web && npm run typecheck && npm run build
```

---

## Deploy

1. **Cloudflare Worker (`worker/`):**
   - Connect this repo in Cloudflare Workers & Pages with Root Directory `worker` and deploy command `npx wrangler deploy`.
   - Add Runtime Secret `GETBLOCK_RPC_URL` = your GetBlock Ethereum JSON-RPC URL.
2. **Go API + Redis + NATS (`api/` on Railway):**
   - Deploy `redis:7-alpine`, `nats:2-alpine`, and `ghcr.io/theimaginaryangel/chainpulse-api:latest` (published automatically on every push to `main`).
   - Set `RPC_URL` to your `*.workers.dev` URL, `REDIS_URL`, `NATS_URL`, `CHAIN_NAME=Ethereum Mainnet`, and `POLL_INTERVAL_SECONDS=12`.
3. **Next.js Dashboard (`web/` on Vercel):**
   - Link this repo with Root Directory `web`, set `NEXT_PUBLIC_API_URL` and `NEXT_PUBLIC_WS_URL` to your Railway API URL, and attach your domain (`rpc.bennyduah.com`).
