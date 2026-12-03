# ChainPulse

[![CI & Publish API Image](https://github.com/theimaginaryangel/chainpulse/actions/workflows/ci.yml/badge.svg)](https://github.com/theimaginaryangel/chainpulse/actions/workflows/ci.yml)

**ChainPulse** is a live Ethereum block, gas, and JSON-RPC telemetry monitor. It polls real mainnet blocks through an edge RPC proxy, fans updates out over NATS and WebSockets, and renders live chain health and address/transaction lookups in a dark operator console.

- **Live Dashboard:** https://chainpulse-five.vercel.app *(custom domain: `rpc.bennyduah.com`)*
- **Live API Readiness:** https://api-production-d6c6e66d.up.railway.app/readyz
- **Stack:** Go 1.26 · NATS · Redis · Cloudflare Workers · WebSockets · Next.js (TypeScript) · Docker · Kubernetes

---

## How It Works

```mermaid
flowchart LR
  UI["Next.js Dashboard<br/>(Vercel)"] <-->|"WebSocket /ws + REST"| API["Go 1.26 API<br/>(Railway / K8s)"]
  API -->|"Pub/Sub: chainpulse.blocks.new"| NATS["NATS 2"]
  NATS -->|"Fan-out to WS Hub"| API
  API <-->|"Head 25 blocks + history"| Redis["Redis 7"]
  API -->|"JSON-RPC (5s timeout)"| Edge["Cloudflare Worker<br/>Edge RPC Proxy"]
  Edge -->|"Allowlist · Cache · Rate Limit"| RPC["GetBlock / Ethereum RPC"]
```

1. **Edge Proxy (`worker/`):** Sits in front of GetBlock's JSON-RPC endpoint. It hides the API key, blocks unsafe RPC methods, caches finalized blocks and receipts at the edge, and returns `X-Cache`, `X-Upstream-Latency-Ms`, and `X-Correlation-Id` headers.
2. **Backend Service (`api/`):** A single Go 1.26 binary polls the head block and gas price every 8 seconds, deduplicates blocks by number, saves the last 25 blocks and latency history in Redis, and publishes new blocks to NATS (`chainpulse.blocks.new`).
3. **Live Stream (`api/internal/hub`):** A WebSocket hub listens to NATS, sends an immediate snapshot when a client connects, and pushes every new block live.
4. **Operator Console (`web/`):** A Next.js dashboard displays the latest block, gas/base fee, edge cache hit rate, P95 RPC latency, a live gas/latency chart, a scrolling block feed, and a single-box wallet address or transaction hash lookup.

---

## Production Safeguards

| Failure / Risk | How ChainPulse Handles It |
| :--- | :--- |
| **Exposed RPC keys or method abuse** | Worker keeps `GETBLOCK_RPC_URL` as a server secret, strictly allowlists 7 read-only EVM methods (`403` otherwise), caps bodies at 16 KB (`413`), and enforces per-IP rate limits (`429` + `Retry-After`). |
| **Upstream RPC hangs or errors** | Every outbound call has a hard 5-second timeout. The poller retries with bounded exponential backoff + jitter (2s to 30s) and never crashes. |
| **Duplicate block events** | Blocks are deduplicated by block number before publishing to NATS or WebSockets. |
| **Slow WebSocket clients** | Each client has a bounded 16-message buffer. Stalled clients are disconnected cleanly without blocking healthy subscribers. |
| **Redis or NATS downtime** | The Go API falls back automatically to an in-memory ring buffer and local broadcast channel, reporting `degraded-fallback` on `/readyz` while keeping the UI alive. |
| **Debugging at 2 AM** | Every request propagates `X-Correlation-Id` across Go JSON `slog` logs and Cloudflare Workers Logs/Traces, alongside P95 tail latency and `/healthz` + `/readyz` probes. |
| **Safe deploys** | Handles `SIGTERM` / `SIGINT` with a 10-second connection drain and includes non-root Dockerfiles + Kubernetes manifests. |

---

## API Reference

| Endpoint | Purpose |
| :--- | :--- |
| `GET /ws` | Live WebSocket stream (initial `snapshot` on connect, then `block` updates; ping/pong heartbeat) |
| `GET /api/blocks` | Latest 25 cached blocks, current gas/base fee (Gwei), edge cache hit %, P95 latency, and chart history |
| `GET /api/lookup?q=<0x...>` | Strict hex validation (`400` on invalid input); fetches ETH balance (40-hex address) or tx receipt (64-hex hash) |
| `GET /healthz` | Liveness check (`200 OK`) |
| `GET /readyz` | Readiness status for Redis, NATS, poller health, and active WebSocket clients |

---

## Repository Structure

```text
chainpulse/
├── worker/                 # Cloudflare Worker JSON-RPC proxy (TypeScript, wrangler.toml)
├── api/                    # Go 1.26 service (poller, Redis/NATS store, WS hub, REST API, tests)
├── web/                    # Next.js App Router dashboard (TypeScript, Tailwind v4, HeroUI v3)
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
   ```bash
   cd worker
   npx wrangler login
   npx wrangler secret put GETBLOCK_RPC_URL   # Paste your GetBlock JSON-RPC endpoint
   npx wrangler deploy
   ```
2. **Go API + Redis + NATS (`api/` on Railway):**
   - Deploy `redis:7-alpine`, `nats:2-alpine`, and `ghcr.io/theimaginaryangel/chainpulse-api:latest` (auto-built on every push to `main` via GitHub Actions).
   - Set `RPC_URL` (your Worker URL), `REDIS_URL`, `NATS_URL`, `CHAIN_NAME`, and `POLL_INTERVAL_SECONDS=8`.
3. **Next.js Dashboard (`web/` on Vercel):**
   - Link this repo with Root Directory `web`, set `NEXT_PUBLIC_API_URL` and `NEXT_PUBLIC_WS_URL` to your Railway API URL, and attach your domain (`rpc.bennyduah.com`).
