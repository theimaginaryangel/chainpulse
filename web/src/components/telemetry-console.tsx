"use client";

import * as React from "react";
import {
  Activity,
  Blocks,
  CheckCircle2,
  Clock,
  Cpu,
  Flame,
  Gauge,
  RefreshCw,
  Search,
  Server,
  ShieldCheck,
  Wifi,
  WifiOff,
  XCircle,
} from "lucide-react";
import { Badge, Button, Card, CardContent, CardHeader, CardTitle, Input } from "@/components/ui/primitives";
import type { BlockEvent, LookupResponse, Snapshot, TelemetryPoint } from "@/lib/types";
import { cn, formatRelativeAge, truncateHex } from "@/lib/utils";

const API_BASE =
  process.env.NEXT_PUBLIC_API_URL?.replace(/\/$/, "") || "http://localhost:8080";

const WS_URL =
  process.env.NEXT_PUBLIC_WS_URL ||
  `${API_BASE.replace(/^http/, "ws")}/ws`;

const VITALIK_ADDRESS = "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045";

type ConnectionMode = "connecting" | "ws" | "rest-fallback";

function SparklineChart({ points }: { points: TelemetryPoint[] }) {
  const width = 620;
  const height = 168;
  const padX = 8;
  const padY = 16;
  const innerW = width - padX * 2;
  const innerH = height - padY * 2;

  if (points.length < 2) {
    return (
      <div className="flex h-[168px] items-center justify-center rounded-md border border-dashed border-zinc-800 bg-[#09090b]/60 text-xs text-zinc-500">
        Collecting live gas &amp; latency samples…
      </div>
    );
  }

  const gasVals = points.map((p) => p.gasPriceGwei);
  const latVals = points.map((p) => p.latencyMs);

  const gasMin = Math.min(...gasVals);
  const gasMax = Math.max(...gasVals, gasMin + 0.5);
  const latMin = 0;
  const latMax = Math.max(...latVals, 50);

  const buildPath = (values: number[], minV: number, maxV: number) => {
    const span = Math.max(maxV - minV, 0.001);
    return values
      .map((val, i) => {
        const x = padX + (i / (values.length - 1)) * innerW;
        const y = padY + innerH - ((val - minV) / span) * innerH;
        return `${i === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(" ");
  };

  const gasPath = buildPath(gasVals, gasMin, gasMax);
  const latPath = buildPath(latVals, latMin, latMax);
  const gasArea = `${gasPath} L${(padX + innerW).toFixed(1)},${(padY + innerH).toFixed(1)} L${padX},${(padY + innerH).toFixed(1)} Z`;

  const latest = points[points.length - 1];

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex items-center gap-4">
          <span className="inline-flex items-center gap-1.5 text-zinc-300">
            <span className="h-2 w-2 rounded-full bg-cyan-400" />
            Gas Price
            <span className="font-mono font-medium text-cyan-300 tabular-nums">
              {latest.gasPriceGwei.toFixed(2)} Gwei
            </span>
          </span>
          <span className="inline-flex items-center gap-1.5 text-zinc-300">
            <span className="h-2 w-2 rounded-full bg-emerald-400" />
            RPC Latency
            <span className="font-mono font-medium text-emerald-300 tabular-nums">
              {latest.latencyMs} ms
            </span>
          </span>
        </div>
        <span className="font-mono text-[11px] text-zinc-500 tabular-nums">
          {points.length} samples · peak {Math.max(...latVals)}ms
        </span>
      </div>

      <div className="rounded-md border border-zinc-800/80 bg-[#09090b] p-2">
        <svg
          viewBox={`0 0 ${width} ${height}`}
          className="h-[168px] w-full overflow-visible"
          role="img"
          aria-label="Live Gas Price and RPC Latency Sparkline"
        >
          <defs>
            <linearGradient id="gasGradient" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="#22d3ee" stopOpacity="0.22" />
              <stop offset="100%" stopColor="#22d3ee" stopOpacity="0.0" />
            </linearGradient>
          </defs>

          {[0.25, 0.5, 0.75].map((ratio) => {
            const y = padY + innerH * ratio;
            return (
              <line
                key={ratio}
                x1={padX}
                y1={y}
                x2={width - padX}
                y2={y}
                stroke="#27272a"
                strokeDasharray="3 4"
                strokeWidth="1"
              />
            );
          })}

          <path d={gasArea} fill="url(#gasGradient)" />
          <path
            d={gasPath}
            fill="none"
            stroke="#22d3ee"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path
            d={latPath}
            fill="none"
            stroke="#10b981"
            strokeWidth="1.75"
            strokeDasharray="4 3"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </div>
    </div>
  );
}

function CacheBadge({ status }: { status: string }) {
  const upper = (status || "DIRECT").toUpperCase();
  if (upper === "HIT") {
    return <Badge variant="emerald">HIT</Badge>;
  }
  if (upper === "MISS") {
    return <Badge variant="default">MISS</Badge>;
  }
  return <Badge variant="cyan">{upper}</Badge>;
}

export function TelemetryConsole() {
  const [snapshot, setSnapshot] = React.useState<Snapshot | null>(null);
  const [connMode, setConnMode] = React.useState<ConnectionMode>("connecting");
  const [nowMs, setNowMs] = React.useState<number>(() => Date.now());
  const [lastHighlightedBlock, setLastHighlightedBlock] = React.useState<number | null>(null);
  const [isRefreshing, setIsRefreshing] = React.useState(false);

  // Lookup state
  const [query, setQuery] = React.useState("");
  const [lookupLoading, setLookupLoading] = React.useState(false);
  const [lookupError, setLookupError] = React.useState<string | null>(null);
  const [lookupResult, setLookupResult] = React.useState<LookupResponse | null>(null);

  const fetchSnapshot = React.useCallback(async () => {
    try {
      const res = await fetch(`${API_BASE}/api/blocks`, { cache: "no-store" });
      if (!res.ok) return;
      const data = (await res.json()) as Snapshot;
      setSnapshot(data);
    } catch {
      // Keep last known snapshot during transient disconnects
    }
  }, []);

  // Tick relative timestamps every second
  React.useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);

  // WebSocket stream with bounded exponential reconnect + REST polling fallback
  React.useEffect(() => {
    let active = true;
    let ws: WebSocket | null = null;
    let reconnectTimer: number | null = null;
    let restFallbackTimer: number | null = null;
    let attempt = 0;

    const startRestFallback = () => {
      if (restFallbackTimer !== null) return;
      void fetchSnapshot();
      restFallbackTimer = window.setInterval(() => {
        void fetchSnapshot();
      }, 6000);
    };

    const stopRestFallback = () => {
      if (restFallbackTimer !== null) {
        window.clearInterval(restFallbackTimer);
        restFallbackTimer = null;
      }
    };

    const connect = () => {
      if (!active) return;
      try {
        ws = new WebSocket(WS_URL);
      } catch {
        setConnMode("rest-fallback");
        startRestFallback();
        return;
      }

      ws.onopen = () => {
        if (!active) return;
        attempt = 0;
        setConnMode("ws");
        stopRestFallback();
      };

      ws.onmessage = (event) => {
        if (!active) return;
        try {
          const parsed = JSON.parse(event.data as string) as BlockEvent;
          if (parsed.snapshot) {
            setSnapshot(parsed.snapshot);
          }
          if (parsed.type === "block" && parsed.block) {
            setLastHighlightedBlock(parsed.block.number);
          }
        } catch {
          // Ignore malformed frame
        }
      };

      ws.onerror = () => {
        ws?.close();
      };

      ws.onclose = () => {
        if (!active) return;
        setConnMode("rest-fallback");
        startRestFallback();
        attempt += 1;
        const delayMs = Math.min(15000, 1500 * Math.pow(1.6, Math.min(attempt, 6)));
        reconnectTimer = window.setTimeout(connect, delayMs);
      };
    };

    void fetchSnapshot();
    connect();

    return () => {
      active = false;
      stopRestFallback();
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      ws?.close();
    };
  }, [fetchSnapshot]);

  const handleManualRefresh = async () => {
    setIsRefreshing(true);
    await fetchSnapshot();
    window.setTimeout(() => setIsRefreshing(false), 300);
  };

  const runLookup = React.useCallback(async (inputValue: string) => {
    const trimmed = inputValue.trim();
    setQuery(trimmed);
    setLookupError(null);

    if (!/^0x([0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/.test(trimmed)) {
      setLookupResult(null);
      setLookupError("Enter a valid 0x Ethereum address (40 hex chars) or tx hash (64 hex chars).");
      return;
    }

    setLookupLoading(true);
    try {
      const res = await fetch(
        `${API_BASE}/api/lookup?q=${encodeURIComponent(trimmed)}`,
        { cache: "no-store" }
      );
      const data = await res.json();
      if (!res.ok) {
        setLookupResult(null);
        setLookupError(data.error || `Lookup failed (HTTP ${res.status})`);
        return;
      }
      setLookupResult(data as LookupResponse);
    } catch {
      setLookupResult(null);
      setLookupError("Unable to reach ChainPulse API. Check backend connectivity.");
    } finally {
      setLookupLoading(false);
    }
  }, []);

  const handleLookupSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void runLookup(query);
  };

  const latestSampleTx = snapshot?.blocks.find((b) => Boolean(b.sampleTxHash))?.sampleTxHash;
  const p95 = snapshot?.p95LatencyMs ?? 0;
  const latencyVariant = p95 === 0 ? "default" : p95 < 180 ? "emerald" : p95 < 450 ? "amber" : "rose";

  return (
    <div className="mx-auto flex min-h-screen max-w-7xl flex-col gap-5 px-4 py-5 sm:px-6 lg:px-8">
      {/* Top Operator Bar */}
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-zinc-800/80 pb-4">
        <div className="flex items-center gap-3">
          <div className="flex h-9 w-9 items-center justify-center rounded-lg border border-emerald-500/30 bg-emerald-500/10 text-emerald-400">
            <Activity className="h-4 w-4" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h1 className="text-base font-semibold tracking-tight text-zinc-50">
                ChainPulse
              </h1>
              <Badge variant="default">{snapshot?.chain || "Ethereum Mainnet"}</Badge>
              <Badge variant="cyan" className="hidden sm:inline-flex">
                <ShieldCheck className="h-3 w-3" />
                GetBlock JSON-RPC Edge
              </Badge>
            </div>
            <p className="text-xs text-zinc-400">
              Live EVM block, gas &amp; edge RPC telemetry · Go · NATS · Redis · Cloudflare Workers
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2.5">
          {connMode === "ws" ? (
            <Badge variant="emerald">
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-400" />
              <Wifi className="h-3 w-3" />
              LIVE · WS
            </Badge>
          ) : connMode === "rest-fallback" ? (
            <Badge variant="amber">
              <WifiOff className="h-3 w-3" />
              REST FALLBACK
            </Badge>
          ) : (
            <Badge variant="default">CONNECTING…</Badge>
          )}

          <Button
            variant="outline"
            onClick={handleManualRefresh}
            aria-label="Refresh telemetry snapshot"
          >
            <RefreshCw className={cn("h-3.5 w-3.5", isRefreshing && "animate-spin")} />
            <span className="hidden sm:inline">Refresh</span>
          </Button>
        </div>
      </header>

      {/* Top KPI Strip */}
      <section className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Card>
          <CardContent className="flex items-start justify-between p-4">
            <div className="space-y-1">
              <p className="text-[11px] font-medium uppercase tracking-wider text-zinc-400">
                Latest Block
              </p>
              <p className="font-mono text-2xl font-semibold tracking-tight text-zinc-50 tabular-nums">
                {snapshot?.latestBlock ? `#${snapshot.latestBlock.toLocaleString()}` : "—"}
              </p>
              <p className="font-mono text-[11px] text-zinc-500 tabular-nums">
                {snapshot?.blocks[0]
                  ? `${snapshot.blocks[0].txCount} txns · ${formatRelativeAge(snapshot.blocks[0].timestamp, nowMs)}`
                  : "Waiting for head block"}
              </p>
            </div>
            <Blocks className="h-4 w-4 text-zinc-500" />
          </CardContent>
        </Card>

        <Card>
          <CardContent className="flex items-start justify-between p-4">
            <div className="space-y-1">
              <p className="text-[11px] font-medium uppercase tracking-wider text-zinc-400">
                Gas Price
              </p>
              <p className="font-mono text-2xl font-semibold tracking-tight text-cyan-300 tabular-nums">
                {snapshot ? `${snapshot.gasPriceGwei.toFixed(2)}` : "—"}{" "}
                <span className="text-sm font-normal text-zinc-400">Gwei</span>
              </p>
              <p className="font-mono text-[11px] text-zinc-500 tabular-nums">
                Base Fee {snapshot ? `${snapshot.baseFeeGwei.toFixed(2)} Gwei` : "—"}
              </p>
            </div>
            <Flame className="h-4 w-4 text-cyan-400/80" />
          </CardContent>
        </Card>

        <Card>
          <CardContent className="flex items-start justify-between p-4">
            <div className="space-y-1">
              <p className="text-[11px] font-medium uppercase tracking-wider text-zinc-400">
                Edge Cache Hit
              </p>
              <p className="font-mono text-2xl font-semibold tracking-tight text-emerald-300 tabular-nums">
                {snapshot ? `${snapshot.cacheHitRatioPct.toFixed(1)}%` : "—"}
              </p>
              <p className="font-mono text-[11px] text-zinc-500 tabular-nums">
                {snapshot
                  ? `${snapshot.cacheHits} hits / ${snapshot.totalRequests} RPC calls`
                  : "Cloudflare Cache API"}
              </p>
            </div>
            <Server className="h-4 w-4 text-emerald-400/80" />
          </CardContent>
        </Card>

        <Card>
          <CardContent className="flex items-start justify-between p-4">
            <div className="space-y-1">
              <p className="text-[11px] font-medium uppercase tracking-wider text-zinc-400">
                P95 RPC Latency
              </p>
              <div className="flex items-baseline gap-2">
                <p className="font-mono text-2xl font-semibold tracking-tight text-zinc-50 tabular-nums">
                  {snapshot ? `${snapshot.p95LatencyMs}` : "—"}{" "}
                  <span className="text-sm font-normal text-zinc-400">ms</span>
                </p>
                {snapshot && snapshot.p95LatencyMs > 0 && (
                  <Badge variant={latencyVariant}>
                    {p95 < 180 ? "FAST" : p95 < 450 ? "NOMINAL" : "ELEVATED"}
                  </Badge>
                )}
              </div>
              <p className="font-mono text-[11px] text-zinc-500 tabular-nums">
                Upstream tail latency (5s timeout)
              </p>
            </div>
            <Gauge className="h-4 w-4 text-zinc-500" />
          </CardContent>
        </Card>
      </section>

      {/* Telemetry Chart + 1-Box Lookup Panel */}
      <section className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        <Card className="lg:col-span-7">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Cpu className="h-3.5 w-3.5 text-zinc-400" />
              Gas &amp; Upstream Latency Stream
            </CardTitle>
            <span className="font-mono text-[11px] text-zinc-500 tabular-nums">
              {snapshot?.updatedAt
                ? `Updated ${formatRelativeAge(snapshot.updatedAt, nowMs)}`
                : "Standby"}
            </span>
          </CardHeader>
          <CardContent>
            <SparklineChart points={snapshot?.history ?? []} />
          </CardContent>
        </Card>

        <Card className="lg:col-span-5">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Search className="h-3.5 w-3.5 text-zinc-400" />
              Address / Tx Hash Lookup
            </CardTitle>
            <span className="text-[11px] text-zinc-500">via Edge RPC Proxy</span>
          </CardHeader>
          <CardContent className="space-y-3">
            <form onSubmit={handleLookupSubmit} className="flex gap-2">
              <Input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="0x address (40 hex) or tx hash (64 hex)"
                aria-label="Ethereum address or transaction hash"
                spellCheck={false}
              />
              <Button type="submit" variant="primary" disabled={lookupLoading}>
                {lookupLoading ? "Querying…" : "Lookup"}
              </Button>
            </form>

            <div className="flex flex-wrap items-center gap-2 text-[11px]">
              <span className="text-zinc-500">Quick test:</span>
              <button
                type="button"
                onClick={() => void runLookup(VITALIK_ADDRESS)}
                className="rounded border border-zinc-800 bg-zinc-900 px-2 py-0.5 font-mono text-zinc-300 transition hover:border-zinc-700 hover:text-zinc-100 cursor-pointer"
              >
                vitalik.eth
              </button>
              {latestSampleTx && (
                <button
                  type="button"
                  onClick={() => void runLookup(latestSampleTx)}
                  className="rounded border border-zinc-800 bg-zinc-900 px-2 py-0.5 font-mono text-zinc-300 transition hover:border-zinc-700 hover:text-zinc-100 cursor-pointer"
                >
                  Latest Tx ({truncateHex(latestSampleTx, 4, 4)})
                </button>
              )}
            </div>

            {lookupError && (
              <div className="flex items-start gap-2 rounded-md border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-200">
                <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" />
                <span>{lookupError}</span>
              </div>
            )}

            {lookupResult && (
              <div className="space-y-2.5 rounded-md border border-zinc-800 bg-[#09090b] p-3 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800/80 pb-2">
                  <div className="flex items-center gap-2">
                    <Badge variant="cyan" className="uppercase">
                      {lookupResult.kind}
                    </Badge>
                    {lookupResult.kind === "transaction" && (
                      <Badge
                        variant={
                          lookupResult.txStatus === "confirmed"
                            ? "emerald"
                            : lookupResult.txStatus === "pending"
                              ? "amber"
                              : "rose"
                        }
                      >
                        {lookupResult.txStatus === "confirmed" && (
                          <CheckCircle2 className="h-3 w-3" />
                        )}
                        {lookupResult.txStatus}
                      </Badge>
                    )}
                  </div>
                  <div className="flex items-center gap-2 font-mono text-[11px] text-zinc-400 tabular-nums">
                    <CacheBadge status={lookupResult.cacheStatus} />
                    <span>{lookupResult.upstreamLatencyMs} ms</span>
                  </div>
                </div>

                {lookupResult.kind === "address" ? (
                  <div className="space-y-1.5">
                    <div className="flex items-baseline justify-between">
                      <span className="text-zinc-400">ETH Balance</span>
                      <span className="font-mono text-base font-semibold text-zinc-50 tabular-nums">
                        {lookupResult.balanceEth} ETH
                      </span>
                    </div>
                    <div className="flex items-center justify-between text-[11px] text-zinc-500">
                      <span>Address</span>
                      <span className="font-mono text-zinc-300">
                        {truncateHex(lookupResult.query, 8, 6)}
                      </span>
                    </div>
                  </div>
                ) : lookupResult.found ? (
                  <div className="grid grid-cols-2 gap-x-4 gap-y-1.5 font-mono text-[11px] tabular-nums">
                    <div>
                      <span className="block font-sans text-zinc-500">Block</span>
                      <span className="text-zinc-200">
                        {lookupResult.blockNumber
                          ? `#${lookupResult.blockNumber.toLocaleString()}`
                          : "Pending"}
                      </span>
                    </div>
                    <div>
                      <span className="block font-sans text-zinc-500">Value</span>
                      <span className="text-zinc-200">
                        {lookupResult.valueEth ? `${lookupResult.valueEth} ETH` : "0 ETH"}
                      </span>
                    </div>
                    <div>
                      <span className="block font-sans text-zinc-500">From</span>
                      <span className="text-zinc-300">
                        {truncateHex(lookupResult.from || "—", 6, 4)}
                      </span>
                    </div>
                    <div>
                      <span className="block font-sans text-zinc-500">To</span>
                      <span className="text-zinc-300">
                        {truncateHex(lookupResult.to || "Contract Creation", 6, 4)}
                      </span>
                    </div>
                    <div>
                      <span className="block font-sans text-zinc-500">Gas Used</span>
                      <span className="text-zinc-200">
                        {lookupResult.gasUsed?.toLocaleString() || "—"}
                      </span>
                    </div>
                    <div>
                      <span className="block font-sans text-zinc-500">Eff. Gas</span>
                      <span className="text-zinc-200">
                        {lookupResult.effectiveGasGwei
                          ? `${lookupResult.effectiveGasGwei} Gwei`
                          : "—"}
                      </span>
                    </div>
                  </div>
                ) : (
                  <p className="text-zinc-400">
                    Transaction hash was not found on the connected network.
                  </p>
                )}
              </div>
            )}
          </CardContent>
        </Card>
      </section>

      {/* Live Block Feed Table */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Clock className="h-3.5 w-3.5 text-zinc-400" />
            Live Block Feed
          </CardTitle>
          <span className="font-mono text-[11px] text-zinc-500 tabular-nums">
            Showing {snapshot?.blocks.length ?? 0} of 25 cached head blocks
          </span>
        </CardHeader>

        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-zinc-800/80 bg-[#0d0d10] text-[11px] uppercase tracking-wider text-zinc-500">
                <th className="px-4 py-2.5 font-medium">Block</th>
                <th className="px-4 py-2.5 font-medium">Hash</th>
                <th className="px-4 py-2.5 text-right font-medium">Txns</th>
                <th className="px-4 py-2.5 font-medium">Gas Used</th>
                <th className="px-4 py-2.5 text-right font-medium">Base Fee</th>
                <th className="px-4 py-2.5 text-right font-medium">Age</th>
                <th className="px-4 py-2.5 text-right font-medium">Latency</th>
                <th className="px-4 py-2.5 text-right font-medium">Cache</th>
                <th className="px-4 py-2.5 text-right font-medium">Inspect</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-800/60 font-mono tabular-nums">
              {!snapshot || snapshot.blocks.length === 0 ? (
                <tr>
                  <td colSpan={9} className="px-4 py-8 text-center font-sans text-zinc-500">
                    Streaming live Ethereum blocks from JSON-RPC…
                  </td>
                </tr>
              ) : (
                snapshot.blocks.map((block) => {
                  const isFresh = block.number === lastHighlightedBlock;
                  const gasPct = Math.min(100, Math.max(0, block.gasUsedPct));
                  return (
                    <tr
                      key={block.number}
                      className={cn(
                        "transition-colors hover:bg-zinc-900/70",
                        isFresh && "bg-emerald-500/[0.06]"
                      )}
                    >
                      <td className="px-4 py-2.5 font-semibold text-zinc-100">
                        #{block.number.toLocaleString()}
                      </td>
                      <td className="px-4 py-2.5 text-zinc-400">
                        {truncateHex(block.hash, 6, 4)}
                      </td>
                      <td className="px-4 py-2.5 text-right text-zinc-200">
                        {block.txCount}
                      </td>
                      <td className="px-4 py-2.5">
                        <div className="flex items-center gap-2">
                          <div className="h-1.5 w-20 overflow-hidden rounded-full bg-zinc-800">
                            <div
                              className={cn(
                                "h-full rounded-full",
                                gasPct > 85
                                  ? "bg-amber-400"
                                  : gasPct > 55
                                    ? "bg-cyan-400"
                                    : "bg-emerald-400"
                              )}
                              style={{ width: `${gasPct}%` }}
                            />
                          </div>
                          <span className="w-12 text-right text-[11px] text-zinc-300">
                            {gasPct.toFixed(1)}%
                          </span>
                        </div>
                      </td>
                      <td className="px-4 py-2.5 text-right text-cyan-300">
                        {block.baseFeeGwei.toFixed(2)} Gwei
                      </td>
                      <td className="px-4 py-2.5 text-right text-zinc-400">
                        {formatRelativeAge(block.timestamp, nowMs)}
                      </td>
                      <td className="px-4 py-2.5 text-right text-zinc-300">
                        {block.upstreamLatencyMs} ms
                      </td>
                      <td className="px-4 py-2.5 text-right">
                        <CacheBadge status={block.cacheStatus} />
                      </td>
                      <td className="px-4 py-2.5 text-right">
                        {block.sampleTxHash ? (
                          <button
                            type="button"
                            onClick={() => void runLookup(block.sampleTxHash!)}
                            className="rounded border border-zinc-800 px-2 py-0.5 font-sans text-[11px] text-zinc-300 transition hover:border-emerald-500/40 hover:text-emerald-300 cursor-pointer"
                          >
                            Tx
                          </button>
                        ) : (
                          <span className="text-zinc-600">—</span>
                        )}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </Card>
    </div>
  );
}
