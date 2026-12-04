package server

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"log/slog"
	"math"
	mathrand "math/rand/v2"
	"net/http"
	"regexp"
	"strings"
	"sync/atomic"
	"time"

	"github.com/bennyduah/chainpulse/api/internal/hub"
	"github.com/bennyduah/chainpulse/api/internal/rpc"
	"github.com/bennyduah/chainpulse/api/internal/store"
)

var (
	addressRegex = regexp.MustCompile(`^0x[0-9a-fA-F]{40}$`)
	txHashRegex  = regexp.MustCompile(`^0x[0-9a-fA-F]{64}$`)
)

type Server struct {
	logger       *slog.Logger
	rpc          *rpc.Client
	store        *store.Store
	hub          *hub.Hub
	pollInterval time.Duration
	shuttingDown atomic.Bool
	lastPollErr  atomic.Pointer[string]
}

func New(logger *slog.Logger, rpcClient *rpc.Client, st *store.Store, wsHub *hub.Hub, pollInterval time.Duration) *Server {
	if pollInterval < 2*time.Second {
		pollInterval = 12 * time.Second
	}
	return &Server{
		logger:       logger,
		rpc:          rpcClient,
		store:        st,
		hub:          wsHub,
		pollInterval: pollInterval,
	}
}

func (s *Server) SetShuttingDown() {
	s.shuttingDown.Store(true)
}

func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", s.handleHealthz)
	mux.HandleFunc("GET /readyz", s.handleReadyz)
	mux.HandleFunc("GET /api/blocks", s.handleBlocks)
	mux.HandleFunc("GET /api/lookup", s.handleLookup)
	mux.HandleFunc("GET /ws", s.hub.ServeWS)

	return s.withMiddleware(mux)
}

func (s *Server) withMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		corrID := strings.TrimSpace(r.Header.Get("X-Correlation-Id"))
		if corrID == "" {
			corrID = newCorrelationID()
		}

		w.Header().Set("X-Correlation-Id", corrID)
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Header().Set("Access-Control-Allow-Methods", "GET, OPTIONS")
		w.Header().Set("Access-Control-Allow-Headers", "Content-Type, X-Correlation-Id")
		w.Header().Set("Access-Control-Expose-Headers", "X-Correlation-Id")

		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}

		ctx := context.WithValue(r.Context(), corrIDContextKey{}, corrID)
		r = r.WithContext(ctx)

		// Do not wrap ResponseWriter on /ws so http.Hijacker works natively.
		if r.URL.Path == "/ws" {
			s.logger.Info("ws_connect", "correlation_id", corrID, "remote_addr", r.RemoteAddr)
			next.ServeHTTP(w, r)
			return
		}

		started := time.Now()
		rec := &responseWriter{ResponseWriter: w, status: http.StatusOK}
		next.ServeHTTP(rec, r)

		s.logger.Info("http_request",
			"correlation_id", corrID,
			"method", r.Method,
			"path", r.URL.Path,
			"status", rec.status,
			"duration_ms", time.Since(started).Milliseconds(),
		)
	})
}

type corrIDContextKey struct{}

func correlationIDFromContext(ctx context.Context) string {
	if v, ok := ctx.Value(corrIDContextKey{}).(string); ok && v != "" {
		return v
	}
	return newCorrelationID()
}

type responseWriter struct {
	http.ResponseWriter
	status int
}

func (rw *responseWriter) WriteHeader(code int) {
	rw.status = code
	rw.ResponseWriter.WriteHeader(code)
}

func (s *Server) handleHealthz(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"status": "ok",
	})
}

func (s *Server) handleReadyz(w http.ResponseWriter, r *http.Request) {
	if s.shuttingDown.Load() {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{
			"status": "draining",
		})
		return
	}

	health := s.store.Health(r.Context())
	pollerErr := ""
	if ptr := s.lastPollErr.Load(); ptr != nil {
		pollerErr = *ptr
	}

	pollerHealthy := health.LastPollUnix > 0 && time.Since(time.Unix(health.LastPollUnix, 0)) < 2*time.Minute
	status := "ready"
	httpCode := http.StatusOK
	if !pollerHealthy && pollerErr != "" {
		status = "degraded"
		httpCode = http.StatusServiceUnavailable
	}

	writeJSON(w, httpCode, map[string]any{
		"status":         status,
		"mode":           health.Mode,
		"redisConnected": health.RedisConnected,
		"natsConnected":  health.NATSConnected,
		"pollerHealthy":  pollerHealthy,
		"cachedBlocks":   health.CachedBlocks,
		"wsClients":      s.hub.ClientCount(),
		"lastPollUnix":   health.LastPollUnix,
		"lastPollError":  pollerErr,
	})
}

func (s *Server) handleBlocks(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, s.store.Snapshot())
}

type LookupResponse struct {
	Kind              string `json:"kind"` // "address" or "transaction"
	Query             string `json:"query"`
	Found             bool   `json:"found"`
	BalanceWei        string `json:"balanceWei,omitempty"`
	BalanceEth        string `json:"balanceEth,omitempty"`
	TxStatus          string `json:"txStatus,omitempty"`
	BlockNumber       uint64 `json:"blockNumber,omitempty"`
	From              string `json:"from,omitempty"`
	To                string `json:"to,omitempty"`
	ValueEth          string `json:"valueEth,omitempty"`
	GasUsed           uint64 `json:"gasUsed,omitempty"`
	EffectiveGasGwei  string `json:"effectiveGasGwei,omitempty"`
	UpstreamLatencyMs int64  `json:"upstreamLatencyMs"`
	CacheStatus       string `json:"cacheStatus"`
}

func ValidateLookupQuery(q string) (kind string, normalized string, ok bool) {
	trimmed := strings.TrimSpace(q)
	switch {
	case addressRegex.MatchString(trimmed):
		return "address", trimmed, true
	case txHashRegex.MatchString(trimmed):
		return "transaction", trimmed, true
	default:
		return "", "", false
	}
}

func (s *Server) handleLookup(w http.ResponseWriter, r *http.Request) {
	corrID := correlationIDFromContext(r.Context())
	q := r.URL.Query().Get("q")
	kind, normalized, ok := ValidateLookupQuery(q)
	if !ok {
		writeJSON(w, http.StatusBadRequest, map[string]string{
			"error": "invalid query: expected 0x-prefixed 40-hex address or 64-hex transaction hash",
		})
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), rpc.DefaultTimeout)
	defer cancel()

	if kind == "address" {
		wei, meta, err := s.rpc.GetBalance(ctx, corrID, normalized)
		s.store.RecordRPCCall(meta.LatencyMs, meta.Cache)
		if err != nil {
			s.logger.Warn("lookup balance failed", "correlation_id", corrID, "error", err)
			writeJSON(w, http.StatusBadGateway, map[string]string{
				"error": "upstream RPC failed to fetch balance",
			})
			return
		}
		writeJSON(w, http.StatusOK, LookupResponse{
			Kind:              "address",
			Query:             normalized,
			Found:             true,
			BalanceWei:        wei.String(),
			BalanceEth:        rpc.WeiToEthString(wei),
			UpstreamLatencyMs: meta.LatencyMs,
			CacheStatus:       meta.Cache,
		})
		return
	}

	// Transaction hash lookup: fetch receipt first, enrich with tx details when available.
	receipt, meta, err := s.rpc.GetTransactionReceipt(ctx, corrID, normalized)
	s.store.RecordRPCCall(meta.LatencyMs, meta.Cache)
	if err != nil {
		if errors.Is(err, rpc.ErrNotFound) {
			tx, txMeta, txErr := s.rpc.GetTransactionByHash(ctx, corrID, normalized)
			s.store.RecordRPCCall(txMeta.LatencyMs, txMeta.Cache)
			if txErr != nil {
				if errors.Is(txErr, rpc.ErrNotFound) {
					writeJSON(w, http.StatusOK, LookupResponse{
						Kind:              "transaction",
						Query:             normalized,
						Found:             false,
						TxStatus:          "not_found",
						UpstreamLatencyMs: txMeta.LatencyMs,
						CacheStatus:       txMeta.Cache,
					})
					return
				}
				writeJSON(w, http.StatusBadGateway, map[string]string{
					"error": "upstream RPC failed to fetch transaction",
				})
				return
			}
			valWei, _ := rpc.ParseHexBigInt(tx.Value)
			writeJSON(w, http.StatusOK, LookupResponse{
				Kind:              "transaction",
				Query:             normalized,
				Found:             true,
				TxStatus:          "pending",
				From:              tx.From,
				To:                tx.To,
				ValueEth:          rpc.WeiToEthString(valWei),
				UpstreamLatencyMs: txMeta.LatencyMs,
				CacheStatus:       txMeta.Cache,
			})
			return
		}
		s.logger.Warn("lookup receipt failed", "correlation_id", corrID, "error", err)
		writeJSON(w, http.StatusBadGateway, map[string]string{
			"error": "upstream RPC failed to fetch transaction receipt",
		})
		return
	}

	blockNum, _ := rpc.ParseHexUint64(receipt.BlockNumber)
	gasUsed, _ := rpc.ParseHexUint64(receipt.GasUsed)
	txStatus := "failed"
	if receipt.Status == "0x1" {
		txStatus = "confirmed"
	}

	var valueEth string
	if tx, _, txErr := s.rpc.GetTransactionByHash(ctx, corrID, normalized); txErr == nil {
		if valWei, parseErr := rpc.ParseHexBigInt(tx.Value); parseErr == nil {
			valueEth = rpc.WeiToEthString(valWei)
		}
	}

	var effGasStr string
	if effGasWei, parseErr := rpc.ParseHexBigInt(receipt.EffectiveGasPrice); parseErr == nil && effGasWei.Sign() > 0 {
		effGasStr = formatGwei(rpc.WeiToGwei(effGasWei))
	}

	writeJSON(w, http.StatusOK, LookupResponse{
		Kind:              "transaction",
		Query:             normalized,
		Found:             true,
		TxStatus:          txStatus,
		BlockNumber:       blockNum,
		From:              receipt.From,
		To:                receipt.To,
		ValueEth:          valueEth,
		GasUsed:           gasUsed,
		EffectiveGasGwei:  effGasStr,
		UpstreamLatencyMs: meta.LatencyMs,
		CacheStatus:       meta.Cache,
	})
}

func (s *Server) RunPoller(ctx context.Context) {
	const (
		minBackoff = 2 * time.Second
		maxBackoff = 30 * time.Second
	)
	consecutiveFailures := 0

	for {
		if err := s.PollOnce(ctx); err != nil {
			consecutiveFailures++
			errMsg := err.Error()
			s.lastPollErr.Store(&errMsg)
			backoff := computeBackoff(consecutiveFailures, minBackoff, maxBackoff)
			s.logger.Warn("rpc poll failed; backing off",
				"attempt", consecutiveFailures,
				"backoff_ms", backoff.Milliseconds(),
				"error", err,
			)
			select {
			case <-ctx.Done():
				return
			case <-time.After(backoff):
			}
			continue
		}

		consecutiveFailures = 0
		empty := ""
		s.lastPollErr.Store(&empty)

		select {
		case <-ctx.Done():
			return
		case <-time.After(s.pollInterval):
		}
	}
}

func (s *Server) PollOnce(ctx context.Context) error {
	corrID := newCorrelationID()
	pollCtx, cancel := context.WithTimeout(ctx, rpc.DefaultTimeout)
	defer cancel()

	rawBlock, blockMeta, err := s.rpc.GetLatestBlock(pollCtx, corrID)
	if err != nil {
		return err
	}

	gasWei, gasMeta, err := s.rpc.GetGasPrice(pollCtx, corrID)
	if err != nil {
		// Degrade gracefully: keep polling even if eth_gasPrice hiccups, fall back to baseFee.
		s.logger.Warn("eth_gasPrice failed; using block baseFee", "correlation_id", corrID, "error", err)
	} else {
		s.store.RecordRPCCall(gasMeta.LatencyMs, gasMeta.Cache)
	}

	blockNum, err := rpc.ParseHexUint64(rawBlock.Number)
	if err != nil {
		return err
	}
	blockTS, _ := rpc.ParseHexUint64(rawBlock.Timestamp)
	gasUsed, _ := rpc.ParseHexUint64(rawBlock.GasUsed)
	gasLimit, _ := rpc.ParseHexUint64(rawBlock.GasLimit)
	baseFeeWei, _ := rpc.ParseHexBigInt(rawBlock.BaseFeePerGas)

	baseFeeGwei := rpc.WeiToGwei(baseFeeWei)
	gasPriceGwei := baseFeeGwei
	if gasWei != nil {
		gasPriceGwei = rpc.WeiToGwei(gasWei)
	}

	var gasUsedPct float64
	if gasLimit > 0 {
		gasUsedPct = math.Round((float64(gasUsed)/float64(gasLimit))*10000) / 100
	}

	sampleTx := ""
	if len(rawBlock.Transactions) > 0 {
		sampleTx = rawBlock.Transactions[0]
	}

	summary := store.BlockSummary{
		Number:         blockNum,
		Hash:           rawBlock.Hash,
		Timestamp:      int64(blockTS),
		TxCount:        len(rawBlock.Transactions),
		GasUsed:        gasUsed,
		GasLimit:       gasLimit,
		GasUsedPct:     gasUsedPct,
		BaseFeeGwei:    math.Round(baseFeeGwei*100) / 100,
		GasPriceGwei:   math.Round(gasPriceGwei*100) / 100,
		UpstreamLatMs:  blockMeta.LatencyMs,
		CacheStatus:    blockMeta.Cache,
		SampleTxHash:   sampleTx,
		ObservedAtUnix: time.Now().Unix(),
	}

	isNew, _ := s.store.RecordBlock(summary)
	s.logger.Info("rpc_poll_ok",
		"correlation_id", corrID,
		"block", blockNum,
		"is_new", isNew,
		"tx_count", summary.TxCount,
		"gas_gwei", summary.GasPriceGwei,
		"latency_ms", blockMeta.LatencyMs,
		"cache", blockMeta.Cache,
	)
	return nil
}

func computeBackoff(attempt int, base, max time.Duration) time.Duration {
	if attempt < 1 {
		attempt = 1
	}
	shift := min(attempt-1, 6)
	exp := base * time.Duration(1<<shift)
	if exp > max {
		exp = max
	}
	// Equal jitter: [exp/2, exp]
	half := exp / 2
	jitter := time.Duration(mathrand.Int64N(int64(half) + 1))
	return half + jitter
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func newCorrelationID() string {
	var b [8]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "cp-fallback"
	}
	return "cp-" + hex.EncodeToString(b[:])
}

func formatGwei(gwei float64) string {
	rounded := math.Round(gwei*100) / 100
	data, _ := json.Marshal(rounded)
	return string(data)
}
