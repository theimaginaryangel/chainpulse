package store

import (
	"context"
	"io"
	"log/slog"
	"testing"
	"time"
)

func discardLogger() *slog.Logger {
	return slog.New(slog.NewJSONHandler(io.Discard, nil))
}

func TestBlockDeduplicationAndRingBuffer(t *testing.T) {
	st := New(discardLogger(), "Ethereum Mainnet", "", "")
	defer st.Close()

	subCh, cancel := st.SubscribeFallback()
	defer cancel()

	first := BlockSummary{
		Number:        21000001,
		Hash:          "0xaaa",
		TxCount:       142,
		GasUsedPct:    51.2,
		GasPriceGwei:  12.4,
		UpstreamLatMs: 45,
		CacheStatus:   "MISS",
	}

	isNew, snap := st.RecordBlock(first)
	if !isNew {
		t.Fatalf("expected first block to be treated as new")
	}
	if len(snap.Blocks) != 1 || snap.LatestBlock != 21000001 {
		t.Fatalf("unexpected snapshot after first block: %+v", snap)
	}

	select {
	case <-subCh:
	case <-time.After(time.Second):
		t.Fatalf("expected broadcast event for new block")
	}

	// Recording the exact same block number again must NOT duplicate or republish.
	isNewDup, snapDup := st.RecordBlock(first)
	if isNewDup {
		t.Fatalf("expected duplicate block number to be deduplicated")
	}
	if len(snapDup.Blocks) != 1 {
		t.Fatalf("expected 1 block after duplicate, got %d", len(snapDup.Blocks))
	}

	select {
	case unexpected := <-subCh:
		t.Fatalf("duplicate block should not publish event, got %s", string(unexpected))
	case <-time.After(80 * time.Millisecond):
	}

	// Verify ring buffer caps at MaxBlocks (25).
	for i := 2; i <= MaxBlocks+10; i++ {
		st.RecordBlock(BlockSummary{
			Number:        uint64(21000000 + i),
			Hash:          "0xbbb",
			UpstreamLatMs: int64(20 + i),
			CacheStatus:   "HIT",
		})
	}

	finalSnap := st.Snapshot()
	if len(finalSnap.Blocks) != MaxBlocks {
		t.Fatalf("expected ring buffer capped at %d blocks, got %d", MaxBlocks, len(finalSnap.Blocks))
	}
	if finalSnap.LatestBlock != uint64(21000000+MaxBlocks+10) {
		t.Fatalf("unexpected latest block: %d", finalSnap.LatestBlock)
	}
	if finalSnap.CacheHitRatioPct <= 0 || finalSnap.P95LatencyMs <= 0 {
		t.Fatalf("expected positive cache hit ratio and p95 latency, got hit=%.2f p95=%d",
			finalSnap.CacheHitRatioPct, finalSnap.P95LatencyMs)
	}
}

func TestRedisAndNATSGracefulFallback(t *testing.T) {
	// Point to closed local ports so both Redis and NATS fail to connect.
	st := New(discardLogger(), "Ethereum Mainnet", "redis://127.0.0.1:1", "nats://127.0.0.1:1")
	defer st.Close()

	subCh, cancel := st.SubscribeFallback()
	defer cancel()

	isNew, snap := st.RecordBlock(BlockSummary{
		Number:        22000001,
		Hash:          "0xfallback",
		TxCount:       88,
		GasPriceGwei:  9.5,
		UpstreamLatMs: 32,
		CacheStatus:   "MISS",
	})
	if !isNew || snap.LatestBlock != 22000001 {
		t.Fatalf("expected fallback store to succeed without Redis/NATS")
	}

	select {
	case msg := <-subCh:
		if len(msg) == 0 {
			t.Fatalf("expected non-empty fallback broadcast payload")
		}
	case <-time.After(time.Second):
		t.Fatalf("expected fallback broadcast delivery when NATS is down")
	}

	health := st.Health(context.Background())
	if health.RedisConnected || health.NATSConnected {
		t.Fatalf("expected redis/nats disconnected in fallback test: %+v", health)
	}
	if health.Mode != "degraded-fallback" {
		t.Fatalf("expected mode degraded-fallback, got %s", health.Mode)
	}
}
