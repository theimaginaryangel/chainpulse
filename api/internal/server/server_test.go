package server

import (
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/bennyduah/chainpulse/api/internal/hub"
	"github.com/bennyduah/chainpulse/api/internal/rpc"
	"github.com/bennyduah/chainpulse/api/internal/store"
)

func TestValidateLookupQuery(t *testing.T) {
	cases := []struct {
		name     string
		input    string
		wantKind string
		wantOK   bool
	}{
		{
			name:     "valid ethereum address",
			input:    "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045",
			wantKind: "address",
			wantOK:   true,
		},
		{
			name:     "valid tx hash",
			input:    "0x4e3a3754410177e6937ef1f84bba68ea139e8d1a2258c5f85db9f1cd715a1bdd",
			wantKind: "transaction",
			wantOK:   true,
		},
		{
			name:   "missing 0x prefix",
			input:  "d8dA6BF26964aF9D7eEd9e03E53415D37aA96045",
			wantOK: false,
		},
		{
			name:   "too short",
			input:  "0x123456",
			wantOK: false,
		},
		{
			name:   "non-hex characters",
			input:  "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA960ZZ",
			wantOK: false,
		},
		{
			name:   "empty query",
			input:  "",
			wantOK: false,
		},
		{
			name:   "injection attempt",
			input:  "0x1234; DROP TABLE blocks;--",
			wantOK: false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			kind, _, ok := ValidateLookupQuery(tc.input)
			if ok != tc.wantOK || kind != tc.wantKind {
				t.Fatalf("ValidateLookupQuery(%q) = (%q, %v), want (%q, %v)",
					tc.input, kind, ok, tc.wantKind, tc.wantOK)
			}
		})
	}
}

func TestHTTPEndpointsLookupAndHealth(t *testing.T) {
	mockRPC := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Method string `json:"method"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("X-Cache", "HIT")
		w.Header().Set("X-Upstream-Latency-Ms", "0")

		switch body.Method {
		case "eth_getBalance":
			// 2.5 ETH in wei = 2500000000000000000 = 0x22b1c8c1227a0000
			_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":"0x22b1c8c1227a0000"}`))
		case "eth_getBlockByNumber":
			_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{"number":"0x1406f40","hash":"0xabc","timestamp":"0x67500000","gasUsed":"0xe4e1c0","gasLimit":"0x1c9c380","baseFeePerGas":"0x3b9aca00","transactions":["0x4e3a3754410177e6937ef1f84bba68ea139e8d1a2258c5f85db9f1cd715a1bdd"]}}`))
		case "eth_gasPrice":
			_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":"0x77359400"}`))
		default:
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"error":{"code":-32601,"message":"disallowed"}}`))
		}
	}))
	defer mockRPC.Close()

	logger := slog.New(slog.NewJSONHandler(io.Discard, nil))
	st := store.New(logger, "Ethereum Mainnet", "", "")
	defer st.Close()
	wsHub := hub.New(logger, st, 8)
	defer wsHub.Close()
	srv := New(logger, rpc.NewClient(mockRPC.URL, 2*time.Second), st, wsHub, 8*time.Second)

	// Poll once to populate snapshot.
	if err := srv.PollOnce(t.Context()); err != nil {
		t.Fatalf("PollOnce failed: %v", err)
	}

	handler := srv.Handler()

	// 1. Invalid lookup -> 400
	reqBad := httptest.NewRequest(http.MethodGet, "/api/lookup?q=not-a-hex", nil)
	recBad := httptest.NewRecorder()
	handler.ServeHTTP(recBad, reqBad)
	if recBad.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid lookup, got %d", recBad.Code)
	}

	// 2. Valid address lookup -> 200 with 2.500000 ETH and cache status HIT
	reqGood := httptest.NewRequest(http.MethodGet, "/api/lookup?q=0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045", nil)
	recGood := httptest.NewRecorder()
	handler.ServeHTTP(recGood, reqGood)
	if recGood.Code != http.StatusOK {
		t.Fatalf("expected 200 for valid lookup, got %d: %s", recGood.Code, recGood.Body.String())
	}
	var lookupResp LookupResponse
	if err := json.Unmarshal(recGood.Body.Bytes(), &lookupResp); err != nil {
		t.Fatalf("decode lookup response: %v", err)
	}
	if lookupResp.BalanceEth != "2.500000" || lookupResp.CacheStatus != "HIT" {
		t.Fatalf("unexpected lookup response: %+v", lookupResp)
	}
	if lookupResp.UpstreamLatencyMs < 1 {
		t.Fatalf("expected non-zero measured round-trip latency on edge cache HIT, got %d ms", lookupResp.UpstreamLatencyMs)
	}

	// 3. /api/blocks returns the polled block
	reqBlocks := httptest.NewRequest(http.MethodGet, "/api/blocks", nil)
	recBlocks := httptest.NewRecorder()
	handler.ServeHTTP(recBlocks, reqBlocks)
	if recBlocks.Code != http.StatusOK {
		t.Fatalf("expected 200 for /api/blocks, got %d", recBlocks.Code)
	}
	var snap store.Snapshot
	if err := json.Unmarshal(recBlocks.Body.Bytes(), &snap); err != nil {
		t.Fatalf("decode blocks snapshot: %v", err)
	}
	if snap.LatestBlock != 0x1406f40 || len(snap.Blocks) != 1 {
		t.Fatalf("unexpected snapshot: %+v", snap)
	}

	// 4. /healthz and /readyz return 200
	for _, path := range []string{"/healthz", "/readyz"} {
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
		if rec.Code != http.StatusOK {
			t.Fatalf("expected 200 for %s, got %d", path, rec.Code)
		}
	}
}
