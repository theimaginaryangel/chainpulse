"use client";

import * as React from "react";
import {
  Alert,
  Button,
  Card,
  Chip,
  ProgressBar,
  SearchField,
  Separator,
  Skeleton,
  Surface,
  Table,
  Tabs,
  Tooltip,
} from "@heroui/react";
import {
  ArrowUpRight,
  Check,
  Copy,
  Moon,
  RefreshCw,
  Sun,
} from "lucide-react";
import type {
  BlockEvent,
  LookupResponse,
  Snapshot,
  TelemetryPoint,
} from "@/lib/types";
import { formatRelativeAge, truncateHex } from "@/lib/utils";

const API_BASE =
  process.env.NEXT_PUBLIC_API_URL?.replace(/\/$/, "") || "http://localhost:8080";

const WS_URL =
  process.env.NEXT_PUBLIC_WS_URL || `${API_BASE.replace(/^http/, "ws")}/ws`;

const VITALIK_ADDRESS = "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045";

type ConnectionMode = "connecting" | "ws" | "rest-fallback";
type ChartMetric = "gas" | "latency";

function formatClock(unixSeconds: number): string {
  if (!unixSeconds) return "—";
  return new Date(unixSeconds * 1000).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function CopyTextButton({
  value,
  display,
}: {
  value: string;
  display?: string;
}) {
  const [copied, setCopied] = React.useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1400);
    } catch {
      // Clipboard unavailable
    }
  };

  return (
    <button
      type="button"
      onClick={() => void handleCopy()}
      className="group inline-flex items-center gap-1.5 font-mono text-xs text-muted transition-colors hover:text-foreground cursor-pointer"
      title={`Copy ${value}`}
    >
      <span>{display ?? truncateHex(value, 6, 4)}</span>
      {copied ? (
        <Check className="h-3 w-3 text-success" />
      ) : (
        <Copy className="h-3 w-3 opacity-0 transition-opacity group-hover:opacity-70" />
      )}
    </button>
  );
}

function InteractiveTelemetryChart({
  points,
  metric,
}: {
  points: TelemetryPoint[];
  metric: ChartMetric;
}) {
  const [hoverIdx, setHoverIdx] = React.useState<number | null>(null);

  const width = 640;
  const height = 200;
  const padLeft = 44;
  const padRight = 14;
  const padTop = 16;
  const padBottom = 26;
  const innerW = width - padLeft - padRight;
  const innerH = height - padTop - padBottom;

  if (points.length < 2) {
    return (
      <div className="flex h-[220px] flex-col items-center justify-center gap-2 rounded-xl bg-surface-secondary/50 text-xs text-muted">
        <Skeleton className="h-3 w-40 rounded-md" />
        <span>Waiting for live RPC samples…</span>
      </div>
    );
  }

  const values = points.map((p) =>
    metric === "gas" ? p.gasPriceGwei : p.latencyMs
  );
  const rawMin = Math.min(...values);
  const rawMax = Math.max(...values);
  const minVal = metric === "latency" ? 0 : Math.max(0, rawMin * 0.85);
  const maxVal =
    rawMax === minVal ? minVal + (metric === "gas" ? 1 : 25) : rawMax * 1.12;
  const span = Math.max(maxVal - minVal, 0.001);

  const coords = points.map((p, idx) => {
    const val = values[idx];
    const x = padLeft + (idx / (points.length - 1)) * innerW;
    const y = padTop + innerH - ((val - minVal) / span) * innerH;
    return { x, y, val, point: p };
  });

  const linePath = coords
    .map((c, i) => `${i === 0 ? "M" : "L"}${c.x.toFixed(1)},${c.y.toFixed(1)}`)
    .join(" ");
  const areaPath = `${linePath} L${coords[coords.length - 1].x.toFixed(1)},${(
    padTop + innerH
  ).toFixed(1)} L${coords[0].x.toFixed(1)},${(padTop + innerH).toFixed(1)} Z`;

  const activeIdx = hoverIdx !== null && hoverIdx < coords.length ? hoverIdx : coords.length - 1;
  const active = coords[activeIdx];
  const strokeColor = metric === "gas" ? "var(--accent)" : "var(--success)";

  const yTicks = [0, 0.5, 1].map((t) => {
    const val = maxVal - t * span;
    const y = padTop + t * innerH;
    const label =
      metric === "gas" ? `${val.toFixed(1)}` : `${Math.round(val)}`;
    return { y, label };
  });

  const handlePointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const relX = ((e.clientX - rect.left) / rect.width) * width;
    const clamped = Math.max(padLeft, Math.min(width - padRight, relX));
    const ratio = (clamped - padLeft) / innerW;
    const idx = Math.round(ratio * (coords.length - 1));
    setHoverIdx(Math.max(0, Math.min(coords.length - 1, idx)));
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div className="flex items-baseline gap-2.5 tabular-nums">
          <span className="font-mono text-xl font-semibold tracking-tight text-foreground">
            {metric === "gas"
              ? `${active.point.gasPriceGwei.toFixed(2)} Gwei`
              : `${active.point.latencyMs} ms`}
          </span>
          <span className="font-mono text-xs text-muted">
            Block #{active.point.blockNumber.toLocaleString()}
          </span>
        </div>
        <span className="font-mono text-xs text-muted tabular-nums">
          {hoverIdx !== null
            ? formatClock(active.point.timestamp)
            : `${points.length} samples · max ${
                metric === "gas"
                  ? `${rawMax.toFixed(2)} Gwei`
                  : `${Math.round(rawMax)} ms`
              }`}
        </span>
      </div>

      <div className="rounded-xl bg-surface-secondary/45 p-2">
        <svg
          viewBox={`0 0 ${width} ${height}`}
          className="h-[200px] w-full select-none touch-none"
          onPointerMove={handlePointerMove}
          onPointerLeave={() => setHoverIdx(null)}
          role="img"
          aria-label={
            metric === "gas"
              ? "Ethereum Gas Price History"
              : "Upstream RPC Latency History"
          }
        >
          <defs>
            <linearGradient id={`area-${metric}`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={strokeColor} stopOpacity="0.22" />
              <stop offset="100%" stopColor={strokeColor} stopOpacity="0.0" />
            </linearGradient>
          </defs>

          {yTicks.map((tick, idx) => (
            <g key={idx}>
              <line
                x1={padLeft}
                y1={tick.y}
                x2={width - padRight}
                y2={tick.y}
                stroke="currentColor"
                strokeOpacity="0.09"
                strokeWidth="1"
              />
              <text
                x={padLeft - 8}
                y={tick.y + 3.5}
                textAnchor="end"
                className="fill-muted font-mono text-[10px]"
              >
                {tick.label}
              </text>
            </g>
          ))}

          <path d={areaPath} fill={`url(#area-${metric})`} />
          <path
            d={linePath}
            fill="none"
            stroke={strokeColor}
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />

          <line
            x1={active.x}
            y1={padTop}
            x2={active.x}
            y2={padTop + innerH}
            stroke="currentColor"
            strokeOpacity="0.2"
            strokeDasharray="3 3"
          />
          <circle
            cx={active.x}
            cy={active.y}
            r="4"
            fill={strokeColor}
            stroke="var(--surface)"
            strokeWidth="2"
          />

          <text
            x={padLeft}
            y={height - 6}
            className="fill-muted font-mono text-[10px]"
          >
            {formatClock(points[0].timestamp)}
          </text>
          <text
            x={width - padRight}
            y={height - 6}
            textAnchor="end"
            className="fill-muted font-mono text-[10px]"
          >
            {formatClock(points[points.length - 1].timestamp)}
          </text>
        </svg>
      </div>
    </div>
  );
}

export function TelemetryConsole() {
  const [snapshot, setSnapshot] = React.useState<Snapshot | null>(null);
  const [connMode, setConnMode] = React.useState<ConnectionMode>("connecting");
  const [nowMs, setNowMs] = React.useState<number>(() => Date.now());
  const [freshBlock, setFreshBlock] = React.useState<number | null>(null);
  const [isRefreshing, setIsRefreshing] = React.useState(false);
  const [chartMetric, setChartMetric] = React.useState<ChartMetric>("gas");
  const [isDark, setIsDark] = React.useState(true);

  // Lookup state
  const [query, setQuery] = React.useState("");
  const [lookupLoading, setLookupLoading] = React.useState(false);
  const [lookupError, setLookupError] = React.useState<string | null>(null);
  const [lookupResult, setLookupResult] = React.useState<LookupResponse | null>(
    null
  );

  const toggleTheme = () => {
    const next = !isDark;
    setIsDark(next);
    const root = document.documentElement;
    root.classList.toggle("dark", next);
    root.classList.toggle("light", !next);
    root.setAttribute("data-theme", next ? "dark" : "light");
  };

  const fetchSnapshot = React.useCallback(async () => {
    try {
      const res = await fetch(`${API_BASE}/api/blocks`, { cache: "no-store" });
      if (!res.ok) return;
      const data = (await res.json()) as Snapshot;
      setSnapshot(data);
    } catch {
      // Preserve last known snapshot during brief network blips
    }
  }, []);

  React.useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);

  React.useEffect(() => {
    let active = true;
    let ws: WebSocket | null = null;
    let reconnectTimer: number | null = null;
    let restTimer: number | null = null;
    let attempt = 0;

    const startRestFallback = () => {
      if (restTimer !== null) return;
      void fetchSnapshot();
      restTimer = window.setInterval(() => void fetchSnapshot(), 6000);
    };

    const stopRestFallback = () => {
      if (restTimer !== null) {
        window.clearInterval(restTimer);
        restTimer = null;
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

      ws.onmessage = (evt) => {
        if (!active) return;
        try {
          const parsed = JSON.parse(evt.data as string) as BlockEvent;
          if (parsed.snapshot) setSnapshot(parsed.snapshot);
          if (parsed.type === "block" && parsed.block) {
            setFreshBlock(parsed.block.number);
          }
        } catch {
          // Ignore malformed frame
        }
      };

      ws.onerror = () => ws?.close();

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
      setLookupError(
        "Enter a valid 0x Ethereum address (40 hex) or transaction hash (64 hex)."
      );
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
      setLookupError("Could not reach the ChainPulse API.");
    } finally {
      setLookupLoading(false);
    }
  }, []);

  const latestSampleTx = snapshot?.blocks.find((b) => Boolean(b.sampleTxHash))
    ?.sampleTxHash;
  const p95 = snapshot?.p95LatencyMs ?? 0;

  return (
    <div className="min-h-screen bg-background text-foreground">
      {/* Calm Sticky Header */}
      <header className="sticky top-0 z-30 border-b border-separator/70 bg-background/80 backdrop-blur-md">
        <div className="mx-auto flex h-14 max-w-7xl items-center justify-between px-4 sm:px-6 lg:px-8">
          <div className="flex items-center gap-3">
            <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-foreground text-background">
              <svg
                viewBox="0 0 20 20"
                className="h-4 w-4"
                fill="none"
                aria-hidden="true"
              >
                <path
                  d="M2.5 10.5H6L8.2 5.5L11.5 14.5L13.8 10.5H17.5"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </div>
            <div className="flex items-baseline gap-2.5">
              <span className="text-sm font-semibold tracking-tight">
                ChainPulse
              </span>
              <span className="hidden text-xs text-muted sm:inline">
                {snapshot?.chain || "Ethereum Mainnet"}
              </span>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <Tooltip delay={200}>
              <Tooltip.Trigger>
                <Chip
                  size="sm"
                  variant="soft"
                  color={
                    connMode === "ws"
                      ? "success"
                      : connMode === "rest-fallback"
                        ? "warning"
                        : "default"
                  }
                >
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${
                      connMode === "ws"
                        ? "bg-success"
                        : connMode === "rest-fallback"
                          ? "bg-warning"
                          : "bg-muted"
                    }`}
                  />
                  <Chip.Label>
                    {connMode === "ws"
                      ? "Live"
                      : connMode === "rest-fallback"
                        ? "Polling"
                        : "Connecting"}
                  </Chip.Label>
                </Chip>
              </Tooltip.Trigger>
              <Tooltip.Content showArrow>
                {connMode === "ws"
                  ? "Connected to real-time WebSocket stream"
                  : "Reconnecting WebSocket; polling REST snapshot"}
              </Tooltip.Content>
            </Tooltip>

            <Button
              size="sm"
              variant="ghost"
              isIconOnly
              aria-label="Refresh telemetry"
              onPress={() => void handleManualRefresh()}
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${isRefreshing ? "animate-spin" : ""}`}
              />
            </Button>

            <Button
              size="sm"
              variant="ghost"
              isIconOnly
              aria-label="Toggle color theme"
              onPress={toggleTheme}
            >
              {isDark ? (
                <Sun className="h-3.5 w-3.5" />
              ) : (
                <Moon className="h-3.5 w-3.5" />
              )}
            </Button>
          </div>
        </div>
      </header>

      <main className="mx-auto flex max-w-7xl flex-col gap-6 px-4 py-6 sm:px-6 lg:px-8">
        {/* KPI Strip */}
        <section
          aria-label="Key network metrics"
          className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4"
        >
          <Card>
            <Card.Content className="space-y-1.5 p-5">
              <p className="text-xs font-medium text-muted">Head Block</p>
              {snapshot ? (
                <>
                  <p className="font-mono text-2xl font-semibold tracking-tight tabular-nums">
                    #{snapshot.latestBlock.toLocaleString()}
                  </p>
                  <p className="font-mono text-xs text-muted tabular-nums">
                    {snapshot.blocks[0]
                      ? `${snapshot.blocks[0].txCount} txns · ${formatRelativeAge(
                          snapshot.blocks[0].timestamp,
                          nowMs
                        )}`
                      : "Syncing head"}
                  </p>
                </>
              ) : (
                <div className="space-y-2 pt-1">
                  <Skeleton className="h-7 w-32 rounded-md" />
                  <Skeleton className="h-3.5 w-24 rounded-md" />
                </div>
              )}
            </Card.Content>
          </Card>

          <Card>
            <Card.Content className="space-y-1.5 p-5">
              <p className="text-xs font-medium text-muted">Gas Price</p>
              {snapshot ? (
                <>
                  <p className="font-mono text-2xl font-semibold tracking-tight tabular-nums">
                    {snapshot.gasPriceGwei.toFixed(2)}{" "}
                    <span className="text-sm font-normal text-muted">Gwei</span>
                  </p>
                  <p className="font-mono text-xs text-muted tabular-nums">
                    Base fee {snapshot.baseFeeGwei.toFixed(2)} Gwei
                  </p>
                </>
              ) : (
                <div className="space-y-2 pt-1">
                  <Skeleton className="h-7 w-28 rounded-md" />
                  <Skeleton className="h-3.5 w-24 rounded-md" />
                </div>
              )}
            </Card.Content>
          </Card>

          <Card>
            <Card.Content className="space-y-1.5 p-5">
              <p className="text-xs font-medium text-muted">P95 RPC Latency</p>
              {snapshot ? (
                <>
                  <div className="flex items-baseline gap-2">
                    <p className="font-mono text-2xl font-semibold tracking-tight tabular-nums">
                      {p95}{" "}
                      <span className="text-sm font-normal text-muted">ms</span>
                    </p>
                    {p95 > 0 && (
                      <span
                        className={`text-xs font-medium ${
                          p95 < 180
                            ? "text-success"
                            : p95 < 450
                              ? "text-warning"
                              : "text-danger"
                        }`}
                      >
                        {p95 < 180 ? "Healthy" : p95 < 450 ? "Moderate" : "Slow"}
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-muted">
                    Upstream tail latency (5s cap)
                  </p>
                </>
              ) : (
                <div className="space-y-2 pt-1">
                  <Skeleton className="h-7 w-24 rounded-md" />
                  <Skeleton className="h-3.5 w-28 rounded-md" />
                </div>
              )}
            </Card.Content>
          </Card>

          <Card>
            <Card.Content className="space-y-1.5 p-5">
              <p className="text-xs font-medium text-muted">Edge Cache Hit</p>
              {snapshot ? (
                <>
                  <p className="font-mono text-2xl font-semibold tracking-tight tabular-nums">
                    {snapshot.cacheHitRatioPct.toFixed(1)}%
                  </p>
                  <p className="font-mono text-xs text-muted tabular-nums">
                    {snapshot.cacheHits} hits / {snapshot.totalRequests} RPC calls
                  </p>
                </>
              ) : (
                <div className="space-y-2 pt-1">
                  <Skeleton className="h-7 w-20 rounded-md" />
                  <Skeleton className="h-3.5 w-28 rounded-md" />
                </div>
              )}
            </Card.Content>
          </Card>
        </section>

        {/* Chart + Inspector Grid */}
        <section className="grid grid-cols-1 gap-5 lg:grid-cols-12">
          <Card className="lg:col-span-7">
            <Card.Header className="flex flex-row items-center justify-between gap-3 px-5 pt-5 pb-2">
              <div>
                <Card.Title className="text-sm font-semibold">
                  Network Telemetry
                </Card.Title>
                <Card.Description className="text-xs text-muted">
                  Hover to inspect individual block samples
                </Card.Description>
              </div>

              <Tabs
                selectedKey={chartMetric}
                onSelectionChange={(key) =>
                  setChartMetric(String(key) as ChartMetric)
                }
              >
                <Tabs.ListContainer>
                  <Tabs.List aria-label="Telemetry metric">
                    <Tabs.Tab id="gas">
                      Gas
                      <Tabs.Indicator />
                    </Tabs.Tab>
                    <Tabs.Tab id="latency">
                      Latency
                      <Tabs.Indicator />
                    </Tabs.Tab>
                  </Tabs.List>
                </Tabs.ListContainer>
              </Tabs>
            </Card.Header>
            <Card.Content className="px-5 pt-2 pb-5">
              <InteractiveTelemetryChart
                points={snapshot?.history ?? []}
                metric={chartMetric}
              />
            </Card.Content>
          </Card>

          <Card className="lg:col-span-5">
            <Card.Header className="px-5 pt-5 pb-2">
              <Card.Title className="text-sm font-semibold">
                Address &amp; Transaction Lookup
              </Card.Title>
              <Card.Description className="text-xs text-muted">
                Query live ETH balance or confirmed receipt over JSON-RPC
              </Card.Description>
            </Card.Header>

            <Card.Content className="flex flex-col gap-3.5 px-5 pt-2 pb-5">
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void runLookup(query);
                }}
                className="flex items-center gap-2"
              >
                <SearchField
                  fullWidth
                  variant="secondary"
                  value={query}
                  onChange={setQuery}
                  aria-label="Ethereum address or transaction hash"
                >
                  <SearchField.Group>
                    <SearchField.SearchIcon />
                    <SearchField.Input
                      placeholder="0x address or tx hash"
                      className="font-mono text-xs"
                    />
                    <SearchField.ClearButton />
                  </SearchField.Group>
                </SearchField>
                <Button
                  type="submit"
                  variant="primary"
                  size="sm"
                  isDisabled={lookupLoading}
                  className="shrink-0"
                >
                  {lookupLoading ? "Loading…" : "Inspect"}
                </Button>
              </form>

              <div className="flex flex-wrap items-center gap-3 text-xs text-muted">
                <span>Try:</span>
                <button
                  type="button"
                  onClick={() => void runLookup(VITALIK_ADDRESS)}
                  className="font-mono underline decoration-separator underline-offset-4 transition-colors hover:text-foreground cursor-pointer"
                >
                  vitalik.eth
                </button>
                {latestSampleTx && (
                  <button
                    type="button"
                    onClick={() => void runLookup(latestSampleTx)}
                    className="font-mono underline decoration-separator underline-offset-4 transition-colors hover:text-foreground cursor-pointer"
                  >
                    latest tx ({truncateHex(latestSampleTx, 4, 4)})
                  </button>
                )}
              </div>

              {lookupError && (
                <Alert status="danger">
                  <Alert.Indicator />
                  <Alert.Content>
                    <Alert.Description className="text-xs">
                      {lookupError}
                    </Alert.Description>
                  </Alert.Content>
                </Alert>
              )}

              {lookupResult ? (
                <Surface
                  variant="secondary"
                  className="space-y-3 rounded-xl p-4 text-xs"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="font-medium capitalize text-foreground">
                        {lookupResult.kind}
                      </span>
                      {lookupResult.kind === "transaction" && (
                        <Chip
                          size="sm"
                          variant="soft"
                          color={
                            lookupResult.txStatus === "confirmed"
                              ? "success"
                              : lookupResult.txStatus === "pending"
                                ? "warning"
                                : "danger"
                          }
                        >
                          <Chip.Label>{lookupResult.txStatus}</Chip.Label>
                        </Chip>
                      )}
                    </div>
                    <span className="font-mono text-[11px] text-muted tabular-nums">
                      {lookupResult.cacheStatus} · {lookupResult.upstreamLatencyMs} ms
                    </span>
                  </div>

                  <Separator />

                  {lookupResult.kind === "address" ? (
                    <div className="space-y-2">
                      <div className="flex items-baseline justify-between">
                        <span className="text-muted">Balance</span>
                        <span className="font-mono text-lg font-semibold text-foreground tabular-nums">
                          {lookupResult.balanceEth} ETH
                        </span>
                      </div>
                      <div className="flex items-center justify-between">
                        <span className="text-muted">Address</span>
                        <CopyTextButton
                          value={lookupResult.query}
                          display={truncateHex(lookupResult.query, 8, 6)}
                        />
                      </div>
                    </div>
                  ) : lookupResult.found ? (
                    <div className="grid grid-cols-2 gap-x-4 gap-y-2.5 tabular-nums">
                      <div>
                        <span className="block text-[11px] text-muted">
                          Block
                        </span>
                        <span className="font-mono text-foreground">
                          {lookupResult.blockNumber
                            ? `#${lookupResult.blockNumber.toLocaleString()}`
                            : "Pending"}
                        </span>
                      </div>
                      <div>
                        <span className="block text-[11px] text-muted">
                          Value
                        </span>
                        <span className="font-mono text-foreground">
                          {lookupResult.valueEth
                            ? `${lookupResult.valueEth} ETH`
                            : "0 ETH"}
                        </span>
                      </div>
                      <div>
                        <span className="block text-[11px] text-muted">
                          From
                        </span>
                        <CopyTextButton value={lookupResult.from || "—"} />
                      </div>
                      <div>
                        <span className="block text-[11px] text-muted">To</span>
                        {lookupResult.to ? (
                          <CopyTextButton value={lookupResult.to} />
                        ) : (
                          <span className="font-mono text-muted">
                            Contract creation
                          </span>
                        )}
                      </div>
                      <div>
                        <span className="block text-[11px] text-muted">
                          Gas Used
                        </span>
                        <span className="font-mono text-foreground">
                          {lookupResult.gasUsed?.toLocaleString() || "—"}
                        </span>
                      </div>
                      <div>
                        <span className="block text-[11px] text-muted">
                          Effective Gas
                        </span>
                        <span className="font-mono text-foreground">
                          {lookupResult.effectiveGasGwei
                            ? `${lookupResult.effectiveGasGwei} Gwei`
                            : "—"}
                        </span>
                      </div>
                    </div>
                  ) : (
                    <p className="text-muted">
                      No matching transaction was found on this network.
                    </p>
                  )}
                </Surface>
              ) : (
                !lookupError && (
                  <div className="flex flex-1 items-center justify-center rounded-xl border border-dashed border-separator/80 p-6 text-center text-xs text-muted">
                    Paste any mainnet address or transaction hash, or click a
                    block row below to inspect a live transaction.
                  </div>
                )
              )}
            </Card.Content>
          </Card>
        </section>

        {/* Live Block Feed Table */}
        <Card>
          <Card.Header className="flex flex-row items-center justify-between gap-2 px-5 pt-5 pb-3">
            <div>
              <Card.Title className="text-sm font-semibold">
                Recent Blocks
              </Card.Title>
              <Card.Description className="text-xs text-muted">
                Latest {snapshot?.blocks.length ?? 0} of 25 head blocks cached in
                Redis
              </Card.Description>
            </div>
            <span className="font-mono text-xs text-muted tabular-nums">
              {snapshot?.updatedAt
                ? `Updated ${formatRelativeAge(snapshot.updatedAt, nowMs)}`
                : "Connecting…"}
            </span>
          </Card.Header>

          <Card.Content className="px-2 pt-0 pb-3 sm:px-5">
            <Table variant="secondary">
              <Table.ScrollContainer>
                <Table.Content aria-label="Live Ethereum blocks">
                  <Table.Header>
                    <Table.Column isRowHeader>Block</Table.Column>
                    <Table.Column>Hash</Table.Column>
                    <Table.Column>Txns</Table.Column>
                    <Table.Column>Gas Utilization</Table.Column>
                    <Table.Column>Base Fee</Table.Column>
                    <Table.Column>Age</Table.Column>
                    <Table.Column>Latency</Table.Column>
                    <Table.Column>Cache</Table.Column>
                    <Table.Column>Inspect</Table.Column>
                  </Table.Header>
                  <Table.Body
                    renderEmptyState={() => (
                      <div className="py-10 text-center text-xs text-muted">
                        Streaming live blocks from JSON-RPC…
                      </div>
                    )}
                  >
                    {(snapshot?.blocks ?? []).map((block) => {
                      const gasPct = Math.min(
                        100,
                        Math.max(0, block.gasUsedPct)
                      );
                      const isFresh = block.number === freshBlock;
                      const cacheUpper = (block.cacheStatus || "DIRECT").toUpperCase();
                      return (
                        <Table.Row
                          key={String(block.number)}
                          id={String(block.number)}
                          className={isFresh ? "bg-accent/5" : undefined}
                        >
                          <Table.Cell className="font-mono text-xs font-semibold tabular-nums">
                            #{block.number.toLocaleString()}
                          </Table.Cell>
                          <Table.Cell>
                            <CopyTextButton value={block.hash} />
                          </Table.Cell>
                          <Table.Cell className="font-mono text-xs tabular-nums">
                            {block.txCount}
                          </Table.Cell>
                          <Table.Cell>
                            <div className="flex min-w-[130px] items-center gap-2.5">
                              <ProgressBar
                                aria-label={`Block ${block.number} gas used`}
                                value={gasPct}
                                size="sm"
                                color={
                                  gasPct > 85
                                    ? "warning"
                                    : gasPct > 55
                                      ? "accent"
                                      : "success"
                                }
                                className="w-20"
                              >
                                <ProgressBar.Track>
                                  <ProgressBar.Fill />
                                </ProgressBar.Track>
                              </ProgressBar>
                              <span className="font-mono text-xs text-muted tabular-nums">
                                {gasPct.toFixed(1)}%
                              </span>
                            </div>
                          </Table.Cell>
                          <Table.Cell className="font-mono text-xs tabular-nums">
                            {block.baseFeeGwei.toFixed(2)} Gwei
                          </Table.Cell>
                          <Table.Cell className="font-mono text-xs text-muted tabular-nums">
                            {formatRelativeAge(block.timestamp, nowMs)}
                          </Table.Cell>
                          <Table.Cell className="font-mono text-xs tabular-nums">
                            {block.upstreamLatencyMs} ms
                          </Table.Cell>
                          <Table.Cell>
                            <Chip
                              size="sm"
                              variant="soft"
                              color={
                                cacheUpper === "HIT" ? "success" : "default"
                              }
                            >
                              <Chip.Label>{cacheUpper}</Chip.Label>
                            </Chip>
                          </Table.Cell>
                          <Table.Cell>
                            {block.sampleTxHash ? (
                              <Button
                                size="sm"
                                variant="ghost"
                                onPress={() =>
                                  void runLookup(block.sampleTxHash!)
                                }
                              >
                                Tx
                                <ArrowUpRight className="h-3 w-3" />
                              </Button>
                            ) : (
                              <span className="text-xs text-muted">—</span>
                            )}
                          </Table.Cell>
                        </Table.Row>
                      );
                    })}
                  </Table.Body>
                </Table.Content>
              </Table.ScrollContainer>
            </Table>
          </Card.Content>
        </Card>
      </main>
    </div>
  );
}
