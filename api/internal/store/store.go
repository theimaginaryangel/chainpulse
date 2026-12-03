package store

import (
	"context"
	"encoding/json"
	"log/slog"
	"math"
	"sort"
	"sync"
	"time"

	"github.com/nats-io/nats.go"
	"github.com/redis/go-redis/v9"
)

const (
	MaxBlocks         = 25
	MaxHistorySamples = 60
	MaxLatencySamples = 120
	NATSSubjectBlocks = "chainpulse.blocks.new"
	RedisKeySnapshot  = "chainpulse:snapshot:v1"
)

type BlockSummary struct {
	Number          uint64  `json:"number"`
	Hash            string  `json:"hash"`
	Timestamp       int64   `json:"timestamp"`
	TxCount         int     `json:"txCount"`
	GasUsed         uint64  `json:"gasUsed"`
	GasLimit        uint64  `json:"gasLimit"`
	GasUsedPct      float64 `json:"gasUsedPct"`
	BaseFeeGwei     float64 `json:"baseFeeGwei"`
	GasPriceGwei    float64 `json:"gasPriceGwei"`
	UpstreamLatMs   int64   `json:"upstreamLatencyMs"`
	CacheStatus     string  `json:"cacheStatus"`
	SampleTxHash    string  `json:"sampleTxHash,omitempty"`
	ObservedAtUnix  int64   `json:"observedAt"`
}

type TelemetryPoint struct {
	Timestamp    int64   `json:"timestamp"`
	BlockNumber  uint64  `json:"blockNumber"`
	GasPriceGwei float64 `json:"gasPriceGwei"`
	BaseFeeGwei  float64 `json:"baseFeeGwei"`
	LatencyMs    int64   `json:"latencyMs"`
}

type Snapshot struct {
	Chain            string           `json:"chain"`
	LatestBlock      uint64           `json:"latestBlock"`
	GasPriceGwei     float64          `json:"gasPriceGwei"`
	BaseFeeGwei      float64          `json:"baseFeeGwei"`
	CacheHitRatioPct float64          `json:"cacheHitRatioPct"`
	P95LatencyMs     int64            `json:"p95LatencyMs"`
	TotalRequests    int64            `json:"totalRequests"`
	CacheHits        int64            `json:"cacheHits"`
	Blocks           []BlockSummary   `json:"blocks"`
	History          []TelemetryPoint `json:"history"`
	UpdatedAt        int64            `json:"updatedAt"`
}

type BlockEvent struct {
	Type     string        `json:"type"`
	Block    *BlockSummary `json:"block,omitempty"`
	Snapshot Snapshot      `json:"snapshot"`
}

type HealthStatus struct {
	RedisConnected bool   `json:"redisConnected"`
	NATSConnected  bool   `json:"natsConnected"`
	Mode           string `json:"mode"`
	CachedBlocks   int    `json:"cachedBlocks"`
	LastPollUnix   int64  `json:"lastPollUnix"`
}

type Store struct {
	mu     sync.RWMutex
	logger *slog.Logger
	chain  string

	redisClient *redis.Client
	natsConn    *nats.Conn

	blocks          []BlockSummary
	seenBlockNums   map[uint64]struct{}
	history         []TelemetryPoint
	latencies       []int64
	totalRequests   int64
	cacheHits       int64
	lastGasGwei     float64
	lastBaseFeeGwei float64
	lastPollUnix    int64

	fallbackSubsMu sync.RWMutex
	fallbackSubs   map[chan []byte]struct{}
}

func New(logger *slog.Logger, chain, redisURL, natsURL string) *Store {
	s := &Store{
		logger:        logger,
		chain:         chain,
		blocks:        make([]BlockSummary, 0, MaxBlocks),
		seenBlockNums: make(map[uint64]struct{}, MaxBlocks*2),
		history:       make([]TelemetryPoint, 0, MaxHistorySamples),
		latencies:     make([]int64, 0, MaxLatencySamples),
		fallbackSubs:  make(map[chan []byte]struct{}),
	}

	if redisURL != "" {
		if opt, err := redis.ParseURL(redisURL); err == nil {
			opt.DialTimeout = 2 * time.Second
			opt.ReadTimeout = 2 * time.Second
			opt.WriteTimeout = 2 * time.Second
			client := redis.NewClient(opt)
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			if err := client.Ping(ctx).Err(); err != nil {
				logger.Warn("redis unreachable at startup; running with in-memory fallback", "error", err)
			} else {
				logger.Info("connected to redis")
			}
			cancel()
			s.redisClient = client
			s.hydrateFromRedis()
		} else {
			logger.Warn("invalid REDIS_URL; running with in-memory fallback", "error", err)
		}
	}

	if natsURL != "" {
		nc, err := nats.Connect(
			natsURL,
			nats.Name("chainpulse-api"),
			nats.Timeout(2*time.Second),
			nats.ReconnectWait(2*time.Second),
			nats.MaxReconnects(-1),
		)
		if err != nil {
			logger.Warn("nats unreachable at startup; running with in-process broadcast fallback", "error", err)
		} else {
			logger.Info("connected to nats", "url", natsURL)
			s.natsConn = nc
		}
	}

	return s
}

func (s *Store) hydrateFromRedis() {
	if s.redisClient == nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()

	raw, err := s.redisClient.Get(ctx, RedisKeySnapshot).Bytes()
	if err != nil {
		return
	}
	var snap Snapshot
	if err := json.Unmarshal(raw, &snap); err != nil {
		return
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	for _, b := range snap.Blocks {
		if len(s.blocks) >= MaxBlocks {
			break
		}
		if _, exists := s.seenBlockNums[b.Number]; !exists {
			s.blocks = append(s.blocks, b)
			s.seenBlockNums[b.Number] = struct{}{}
		}
	}
	if len(snap.History) > MaxHistorySamples {
		s.history = append([]TelemetryPoint(nil), snap.History[len(snap.History)-MaxHistorySamples:]...)
	} else {
		s.history = append([]TelemetryPoint(nil), snap.History...)
	}
	s.lastGasGwei = snap.GasPriceGwei
	s.lastBaseFeeGwei = snap.BaseFeeGwei
	s.totalRequests = snap.TotalRequests
	s.cacheHits = snap.CacheHits
}

func (s *Store) Close() {
	if s.natsConn != nil {
		_ = s.natsConn.Drain()
		s.natsConn.Close()
	}
	if s.redisClient != nil {
		_ = s.redisClient.Close()
	}
}

func (s *Store) NATSConn() *nats.Conn {
	return s.natsConn
}

func (s *Store) SubscribeFallback() (chan []byte, func()) {
	ch := make(chan []byte, 32)
	s.fallbackSubsMu.Lock()
	s.fallbackSubs[ch] = struct{}{}
	s.fallbackSubsMu.Unlock()

	cancel := func() {
		s.fallbackSubsMu.Lock()
		if _, ok := s.fallbackSubs[ch]; ok {
			delete(s.fallbackSubs, ch)
			close(ch)
		}
		s.fallbackSubsMu.Unlock()
	}
	return ch, cancel
}

func (s *Store) RecordRPCCall(latencyMs int64, cacheStatus string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.recordMetricLocked(latencyMs, cacheStatus)
}

func (s *Store) recordMetricLocked(latencyMs int64, cacheStatus string) {
	s.totalRequests++
	if cacheStatus == "HIT" {
		s.cacheHits++
	}
	if latencyMs < 0 {
		latencyMs = 0
	}
	if len(s.latencies) >= MaxLatencySamples {
		s.latencies = append(s.latencies[1:], latencyMs)
	} else {
		s.latencies = append(s.latencies, latencyMs)
	}
}

// RecordBlock deduplicates by block number. Returns true if the block was new and published.
func (s *Store) RecordBlock(block BlockSummary) (bool, Snapshot) {
	now := time.Now().Unix()

	s.mu.Lock()
	s.lastPollUnix = now
	s.lastGasGwei = block.GasPriceGwei
	if block.BaseFeeGwei > 0 {
		s.lastBaseFeeGwei = block.BaseFeeGwei
	}
	s.recordMetricLocked(block.UpstreamLatMs, block.CacheStatus)

	point := TelemetryPoint{
		Timestamp:    now,
		BlockNumber:  block.Number,
		GasPriceGwei: round2(block.GasPriceGwei),
		BaseFeeGwei:  round2(block.BaseFeeGwei),
		LatencyMs:    block.UpstreamLatMs,
	}
	if len(s.history) >= MaxHistorySamples {
		s.history = append(s.history[1:], point)
	} else {
		s.history = append(s.history, point)
	}

	_, duplicate := s.seenBlockNums[block.Number]
	isNew := !duplicate
	if isNew {
		s.seenBlockNums[block.Number] = struct{}{}
		s.blocks = append([]BlockSummary{block}, s.blocks...)
		if len(s.blocks) > MaxBlocks {
			evicted := s.blocks[MaxBlocks:]
			s.blocks = s.blocks[:MaxBlocks]
			for _, old := range evicted {
				delete(s.seenBlockNums, old.Number)
			}
		}
	}

	snap := s.snapshotLocked(now)
	s.mu.Unlock()

	s.persistSnapshotAsync(snap)

	if isNew {
		event := BlockEvent{
			Type:     "block",
			Block:    &block,
			Snapshot: snap,
		}
		if payload, err := json.Marshal(event); err == nil {
			s.publishEvent(payload)
		}
	}

	return isNew, snap
}

func (s *Store) publishEvent(payload []byte) {
	publishedNATS := false
	if s.natsConn != nil && s.natsConn.IsConnected() {
		if err := s.natsConn.Publish(NATSSubjectBlocks, payload); err != nil {
			s.logger.Warn("nats publish failed; falling back to local broadcast", "error", err)
		} else {
			publishedNATS = true
		}
	}

	if !publishedNATS {
		s.fallbackSubsMu.RLock()
		for ch := range s.fallbackSubs {
			select {
			case ch <- payload:
			default:
			}
		}
		s.fallbackSubsMu.RUnlock()
	}
}

func (s *Store) persistSnapshotAsync(snap Snapshot) {
	if s.redisClient == nil {
		return
	}
	data, err := json.Marshal(snap)
	if err != nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 1500*time.Millisecond)
	defer cancel()
	if err := s.redisClient.Set(ctx, RedisKeySnapshot, data, 15*time.Minute).Err(); err != nil {
		s.logger.Debug("redis snapshot write skipped", "error", err)
	}
}

func (s *Store) Snapshot() Snapshot {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.snapshotLocked(time.Now().Unix())
}

func (s *Store) snapshotLocked(now int64) Snapshot {
	blocksCopy := make([]BlockSummary, len(s.blocks))
	copy(blocksCopy, s.blocks)

	historyCopy := make([]TelemetryPoint, len(s.history))
	copy(historyCopy, s.history)

	var latestBlock uint64
	if len(blocksCopy) > 0 {
		latestBlock = blocksCopy[0].Number
	}

	var hitRatio float64
	if s.totalRequests > 0 {
		hitRatio = round2((float64(s.cacheHits) / float64(s.totalRequests)) * 100)
	}

	return Snapshot{
		Chain:            s.chain,
		LatestBlock:      latestBlock,
		GasPriceGwei:     round2(s.lastGasGwei),
		BaseFeeGwei:      round2(s.lastBaseFeeGwei),
		CacheHitRatioPct: hitRatio,
		P95LatencyMs:     computeP95(s.latencies),
		TotalRequests:    s.totalRequests,
		CacheHits:        s.cacheHits,
		Blocks:           blocksCopy,
		History:          historyCopy,
		UpdatedAt:        now,
	}
}

func (s *Store) Health(ctx context.Context) HealthStatus {
	redisOK := false
	if s.redisClient != nil {
		pingCtx, cancel := context.WithTimeout(ctx, 1*time.Second)
		redisOK = s.redisClient.Ping(pingCtx).Err() == nil
		cancel()
	}
	natsOK := s.natsConn != nil && s.natsConn.IsConnected()

	s.mu.RLock()
	cachedBlocks := len(s.blocks)
	lastPoll := s.lastPollUnix
	s.mu.RUnlock()

	mode := "full"
	if !redisOK || !natsOK {
		mode = "degraded-fallback"
	}

	return HealthStatus{
		RedisConnected: redisOK,
		NATSConnected:  natsOK,
		Mode:           mode,
		CachedBlocks:   cachedBlocks,
		LastPollUnix:   lastPoll,
	}
}

func computeP95(samples []int64) int64 {
	if len(samples) == 0 {
		return 0
	}
	cp := make([]int64, len(samples))
	copy(cp, samples)
	sort.Slice(cp, func(i, j int) bool { return cp[i] < cp[j] })
	idx := int(math.Ceil(0.95*float64(len(cp)))) - 1
	if idx < 0 {
		idx = 0
	}
	if idx >= len(cp) {
		idx = len(cp) - 1
	}
	return cp[idx]
}

func round2(v float64) float64 {
	return math.Round(v*100) / 100
}
