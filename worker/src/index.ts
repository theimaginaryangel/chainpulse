const ALLOWED_METHODS = new Set<string>([
  "eth_blockNumber",
  "eth_getBlockByNumber",
  "eth_gasPrice",
  "eth_feeHistory",
  "eth_getBalance",
  "eth_getTransactionByHash",
  "eth_getTransactionReceipt",
]);

const IMMUTABLE_METHODS = new Set<string>([
  "eth_getTransactionByHash",
  "eth_getTransactionReceipt",
]);

const SHORT_CACHE_TTL_SECONDS = 3;
const IMMUTABLE_CACHE_TTL_SECONDS = 86400;
const UPSTREAM_TIMEOUT_MS = 5000;
const MAX_RATE_LIMIT_ENTRIES = 2000;

interface RateLimitBucket {
  count: number;
  resetAt: number;
}

const rateBuckets = new Map<string, RateLimitBucket>();

interface JsonRpcRequest {
  jsonrpc: string;
  id: string | number | null;
  method: string;
  params?: unknown[];
}

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

type WorkerEnv = Env & {
  GETBLOCK_RPC_URL?: string;
};

function corsHeaders(correlationId: string): Headers {
  const headers = new Headers();
  headers.set("Access-Control-Allow-Origin", "*");
  headers.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  headers.set("Access-Control-Allow-Headers", "Content-Type, X-Correlation-Id");
  headers.set(
    "Access-Control-Expose-Headers",
    "X-Cache, X-Upstream, X-Upstream-Latency-Ms, X-Correlation-Id, Retry-After"
  );
  headers.set("X-Correlation-Id", correlationId);
  return headers;
}

function jsonResponse(
  body: unknown,
  status: number,
  correlationId: string,
  extraHeaders?: Record<string, string>
): Response {
  const headers = corsHeaders(correlationId);
  headers.set("Content-Type", "application/json; charset=utf-8");
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      headers.set(k, v);
    }
  }
  return new Response(JSON.stringify(body), { status, headers });
}

function rpcErrorResponse(
  id: string | number | null,
  code: number,
  message: string,
  status: number,
  correlationId: string,
  extraHeaders?: Record<string, string>
): Response {
  return jsonResponse(
    { jsonrpc: "2.0", id, error: { code, message } },
    status,
    correlationId,
    extraHeaders
  );
}

function checkRateLimit(
  ip: string,
  maxRequests: number,
  windowMs: number,
  now: number
): { allowed: boolean; retryAfterSec: number } {
  if (rateBuckets.size >= MAX_RATE_LIMIT_ENTRIES) {
    for (const [key, bucket] of rateBuckets) {
      if (bucket.resetAt <= now) {
        rateBuckets.delete(key);
      }
    }
    if (rateBuckets.size >= MAX_RATE_LIMIT_ENTRIES) {
      const oldestKey = rateBuckets.keys().next().value;
      if (oldestKey !== undefined) {
        rateBuckets.delete(oldestKey);
      }
    }
  }

  const current = rateBuckets.get(ip);
  if (!current || current.resetAt <= now) {
    rateBuckets.set(ip, { count: 1, resetAt: now + windowMs });
    return { allowed: true, retryAfterSec: 0 };
  }

  if (current.count >= maxRequests) {
    const retryAfterSec = Math.max(1, Math.ceil((current.resetAt - now) / 1000));
    return { allowed: false, retryAfterSec };
  }

  current.count += 1;
  return { allowed: true, retryAfterSec: 0 };
}

async function readBoundedBody(
  request: Request,
  maxBytes: number
): Promise<{ ok: true; text: string } | { ok: false }> {
  const contentLength = request.headers.get("Content-Length");
  if (contentLength !== null) {
    const parsed = Number.parseInt(contentLength, 10);
    if (Number.isFinite(parsed) && parsed > maxBytes) {
      return { ok: false };
    }
  }

  if (!request.body) {
    return { ok: true, text: "" };
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return { ok: false };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return { ok: true, text: new TextDecoder().decode(merged) };
}

function getCacheTtlSeconds(method: string, params: unknown[]): number {
  if (IMMUTABLE_METHODS.has(method)) {
    return IMMUTABLE_CACHE_TTL_SECONDS;
  }
  if (method === "eth_getBlockByNumber") {
    const tag = typeof params[0] === "string" ? params[0] : "";
    if (/^0x[0-9a-fA-F]+$/.test(tag)) {
      return IMMUTABLE_CACHE_TTL_SECONDS;
    }
    return SHORT_CACHE_TTL_SECONDS;
  }
  if (
    method === "eth_blockNumber" ||
    method === "eth_gasPrice" ||
    method === "eth_feeHistory" ||
    method === "eth_getBalance"
  ) {
    return SHORT_CACHE_TTL_SECONDS;
  }
  return 0;
}

async function buildCacheRequest(method: string, params: unknown[]): Promise<Request> {
  const payload = JSON.stringify({ method, params });
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(payload));
  const hashHex = Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return new Request(`https://cache.chainpulse.internal/rpc/${method}/${hashHex}`, {
    method: "GET",
  });
}

function isCacheableRpcResult(method: string, body: JsonRpcResponse): boolean {
  if (body.error !== undefined) return false;
  if (body.result === undefined) return false;
  if (IMMUTABLE_METHODS.has(method) && body.result === null) {
    return false;
  }
  if (method === "eth_getBlockByNumber" && body.result === null) {
    return false;
  }
  return true;
}

export default {
  async fetch(
    request: Request,
    rawEnv: Env,
    ctx: ExecutionContext
  ): Promise<Response> {
    const env = rawEnv as WorkerEnv;
    const correlationId =
      request.headers.get("X-Correlation-Id")?.trim() || crypto.randomUUID();
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(correlationId) });
    }

    if (request.method === "GET" && (url.pathname === "/healthz" || url.pathname === "/")) {
      return jsonResponse(
        {
          status: "ok",
          service: "chainpulse-rpc-proxy",
          upstreamMode: env.GETBLOCK_RPC_URL ? "getblock" : "fallback",
        },
        200,
        correlationId
      );
    }

    if (request.method !== "POST") {
      return rpcErrorResponse(
        null,
        -32600,
        "Only POST JSON-RPC requests are supported",
        405,
        correlationId
      );
    }

    const clientIp =
      request.headers.get("CF-Connecting-IP") ||
      request.headers.get("X-Forwarded-For")?.split(",")[0]?.trim() ||
      "local";
    const rateLimitMax = Number.parseInt(env.RATE_LIMIT_MAX || "120", 10);
    const rateLimitWindowMs = Number.parseInt(env.RATE_LIMIT_WINDOW_MS || "60000", 10);
    const rate = checkRateLimit(clientIp, rateLimitMax, rateLimitWindowMs, Date.now());
    if (!rate.allowed) {
      console.log(
        JSON.stringify({
          level: "warn",
          event: "rate_limited",
          correlation_id: correlationId,
          retry_after: rate.retryAfterSec,
        })
      );
      return rpcErrorResponse(
        null,
        -32029,
        "Rate limit exceeded",
        429,
        correlationId,
        { "Retry-After": String(rate.retryAfterSec), "X-Cache": "MISS" }
      );
    }

    const maxBodyBytes = Number.parseInt(env.MAX_BODY_BYTES || "16384", 10);
    const bodyResult = await readBoundedBody(request, maxBodyBytes);
    if (!bodyResult.ok) {
      return rpcErrorResponse(
        null,
        -32600,
        `Request body exceeds ${maxBodyBytes} byte limit`,
        413,
        correlationId,
        { "X-Cache": "MISS" }
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(bodyResult.text);
    } catch {
      return rpcErrorResponse(null, -32700, "Invalid JSON payload", 400, correlationId, {
        "X-Cache": "MISS",
      });
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return rpcErrorResponse(
        null,
        -32600,
        "Batch requests and non-object payloads are not supported",
        400,
        correlationId,
        { "X-Cache": "MISS" }
      );
    }

    const rpcReq = parsed as Partial<JsonRpcRequest>;
    const reqId = rpcReq.id ?? null;
    if (rpcReq.jsonrpc !== "2.0" || typeof rpcReq.method !== "string") {
      return rpcErrorResponse(reqId, -32600, "Invalid JSON-RPC 2.0 request", 400, correlationId, {
        "X-Cache": "MISS",
      });
    }

    if (!ALLOWED_METHODS.has(rpcReq.method)) {
      console.log(
        JSON.stringify({
          level: "warn",
          event: "method_rejected",
          correlation_id: correlationId,
          method: rpcReq.method,
        })
      );
      return rpcErrorResponse(
        reqId,
        -32601,
        `RPC method '${rpcReq.method}' is not allowlisted`,
        403,
        correlationId,
        { "X-Cache": "MISS" }
      );
    }

    const params = Array.isArray(rpcReq.params) ? rpcReq.params : [];
    const cacheTtl = getCacheTtlSeconds(rpcReq.method, params);
    const cache = caches.default;
    const cacheKey = cacheTtl > 0 ? await buildCacheRequest(rpcReq.method, params) : null;

    if (cacheKey) {
      const cacheStartedAt = Date.now();
      const cached = await cache.match(cacheKey);
      if (cached) {
        const edgeHitMs = Math.max(1, Date.now() - cacheStartedAt);
        const cachedPayload = (await cached.json()) as JsonRpcResponse;
        cachedPayload.id = reqId;
        console.log(
          JSON.stringify({
            level: "info",
            event: "rpc_proxy",
            correlation_id: correlationId,
            method: rpcReq.method,
            cache: "HIT",
            edge_cache_latency_ms: edgeHitMs,
            upstream_latency_ms: 0,
          })
        );
        return jsonResponse(cachedPayload, 200, correlationId, {
          "X-Cache": "HIT",
          "X-Upstream": "edge-cache",
          "X-Upstream-Latency-Ms": "0",
        });
      }
    }

    const primaryUrl = (env.GETBLOCK_RPC_URL || "").trim();
    const fallbackUrl = (env.FALLBACK_RPC_URL || "").trim();
    const candidates: Array<{ label: "getblock" | "fallback"; url: string }> = [];
    if (primaryUrl) {
      candidates.push({ label: "getblock", url: primaryUrl });
    }
    if (fallbackUrl && fallbackUrl !== primaryUrl) {
      candidates.push({ label: "fallback", url: fallbackUrl });
    }
    if (candidates.length === 0) {
      return rpcErrorResponse(
        reqId,
        -32603,
        "No upstream RPC endpoint configured",
        503,
        correlationId,
        { "X-Cache": "MISS" }
      );
    }

    const requestBodyJson = JSON.stringify({
      jsonrpc: "2.0",
      id: reqId,
      method: rpcReq.method,
      params,
    });

    let upstreamRes: Response | null = null;
    let usedUpstream: "getblock" | "fallback" = candidates[0].label;
    let latencyMs = 0;

    for (let i = 0; i < candidates.length; i++) {
      const candidate = candidates[i];
      const hasFallback = i < candidates.length - 1;
      const startedAt = Date.now();
      try {
        const res = await fetch(candidate.url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: requestBodyJson,
          signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
        });
        latencyMs = Date.now() - startedAt;
        usedUpstream = candidate.label;

        // Fail over to secondary RPC if primary hits quota/rate-limit (402/429) or 5xx
        if (!res.ok && hasFallback && (res.status === 402 || res.status === 429 || res.status >= 500)) {
          console.error(
            JSON.stringify({
              level: "warn",
              event: "upstream_failover",
              correlation_id: correlationId,
              method: rpcReq.method,
              from: candidate.label,
              upstream_status: res.status,
              upstream_latency_ms: latencyMs,
            })
          );
          continue;
        }
        upstreamRes = res;
        break;
      } catch (err) {
        latencyMs = Date.now() - startedAt;
        console.error(
          JSON.stringify({
            level: "error",
            event: hasFallback ? "upstream_failover_exception" : "upstream_fetch_failed",
            correlation_id: correlationId,
            method: rpcReq.method,
            upstream: candidate.label,
            upstream_latency_ms: latencyMs,
            error: err instanceof Error ? err.message : "unknown_error",
          })
        );
        if (!hasFallback) {
          return rpcErrorResponse(
            reqId,
            -32000,
            "Upstream RPC request failed or timed out",
            502,
            correlationId,
            {
              "X-Cache": "MISS",
              "X-Upstream-Latency-Ms": String(latencyMs),
            }
          );
        }
      }
    }

    if (!upstreamRes || !upstreamRes.ok) {
      const status = upstreamRes?.status ?? 502;
      console.error(
        JSON.stringify({
          level: "error",
          event: "upstream_http_error",
          correlation_id: correlationId,
          method: rpcReq.method,
          upstream: usedUpstream,
          upstream_status: status,
          upstream_latency_ms: latencyMs,
        })
      );
      return rpcErrorResponse(
        reqId,
        -32000,
        `Upstream RPC returned HTTP ${status}`,
        502,
        correlationId,
        {
          "X-Cache": "MISS",
          "X-Upstream-Latency-Ms": String(latencyMs),
        }
      );
    }

    let rpcBody: JsonRpcResponse;
    try {
      rpcBody = (await upstreamRes.json()) as JsonRpcResponse;
    } catch {
      return rpcErrorResponse(
        reqId,
        -32000,
        "Upstream RPC returned malformed JSON",
        502,
        correlationId,
        {
          "X-Cache": "MISS",
          "X-Upstream-Latency-Ms": String(latencyMs),
        }
      );
    }

    rpcBody.id = reqId;
    const responseJson = JSON.stringify(rpcBody);

    if (cacheKey && cacheTtl > 0 && isCacheableRpcResult(rpcReq.method, rpcBody)) {
      const cacheControl =
        cacheTtl >= IMMUTABLE_CACHE_TTL_SECONDS
          ? `public, max-age=${cacheTtl}, immutable`
          : `public, max-age=${cacheTtl}`;
      const toCache = new Response(responseJson, {
        status: 200,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": cacheControl,
        },
      });
      ctx.waitUntil(cache.put(cacheKey, toCache));
    }

    console.log(
      JSON.stringify({
        level: "info",
        event: "rpc_proxy",
        correlation_id: correlationId,
        method: rpcReq.method,
        upstream: usedUpstream,
        cache: "MISS",
        upstream_latency_ms: latencyMs,
      })
    );

    const headers = corsHeaders(correlationId);
    headers.set("Content-Type", "application/json; charset=utf-8");
    headers.set("X-Cache", "MISS");
    headers.set("X-Upstream", usedUpstream);
    headers.set("X-Upstream-Latency-Ms", String(latencyMs));
    return new Response(responseJson, { status: 200, headers });
  },
} satisfies ExportedHandler<Env>;
