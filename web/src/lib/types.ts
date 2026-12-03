export interface BlockSummary {
  number: number;
  hash: string;
  timestamp: number;
  txCount: number;
  gasUsed: number;
  gasLimit: number;
  gasUsedPct: number;
  baseFeeGwei: number;
  gasPriceGwei: number;
  upstreamLatencyMs: number;
  cacheStatus: "HIT" | "MISS" | "DIRECT" | string;
  sampleTxHash?: string;
  observedAt: number;
}

export interface TelemetryPoint {
  timestamp: number;
  blockNumber: number;
  gasPriceGwei: number;
  baseFeeGwei: number;
  latencyMs: number;
}

export interface Snapshot {
  chain: string;
  latestBlock: number;
  gasPriceGwei: number;
  baseFeeGwei: number;
  cacheHitRatioPct: number;
  p95LatencyMs: number;
  totalRequests: number;
  cacheHits: number;
  blocks: BlockSummary[];
  history: TelemetryPoint[];
  updatedAt: number;
}

export interface BlockEvent {
  type: "snapshot" | "block";
  block?: BlockSummary;
  snapshot: Snapshot;
}

export interface LookupResponse {
  kind: "address" | "transaction";
  query: string;
  found: boolean;
  balanceWei?: string;
  balanceEth?: string;
  txStatus?: "confirmed" | "pending" | "failed" | "not_found" | string;
  blockNumber?: number;
  from?: string;
  to?: string;
  valueEth?: string;
  gasUsed?: number;
  effectiveGasGwei?: string;
  upstreamLatencyMs: number;
  cacheStatus: string;
}
