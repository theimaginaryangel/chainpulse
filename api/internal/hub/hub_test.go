package hub

import (
	"context"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/bennyduah/chainpulse/api/internal/store"
	"github.com/gorilla/websocket"
)

func TestSlowClientSheddingDoesNotBlockFastClient(t *testing.T) {
	logger := slog.New(slog.NewJSONHandler(io.Discard, nil))
	st := store.New(logger, "Ethereum Mainnet", "", "")
	defer st.Close()

	// Production send buffer (16) for healthy clients; stalled client uses a small full buffer.
	h := New(logger, st, DefaultSendBuffer)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go h.Run(ctx)

	ts := httptest.NewServer(http.HandlerFunc(h.ServeWS))
	defer ts.Close()

	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http")

	// Connect a fast client that reads messages continuously.
	fastConn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("dial fast client: %v", err)
	}
	defer fastConn.Close()

	// Read initial snapshot on fast client.
	_ = fastConn.SetReadDeadline(time.Now().Add(2 * time.Second))
	if _, _, err := fastConn.ReadMessage(); err != nil {
		t.Fatalf("fast client initial snapshot: %v", err)
	}

	// Register a synthetic stalled client with a tiny buffer (2) and no reader draining it.
	stalledConn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("dial stalled conn: %v", err)
	}
	defer stalledConn.Close()

	// Drain stalledConn's initial server-side registration so we isolate our synthetic stalled client.
	_ = stalledConn.SetReadDeadline(time.Now().Add(2 * time.Second))
	_, _, _ = stalledConn.ReadMessage()

	stalled := &client{
		hub:  h,
		conn: stalledConn,
		send: make(chan []byte, 2),
	}
	h.register(stalled)

	receivedFast := make(chan int, 1)
	go func() {
		count := 0
		for i := 0; i < 6; i++ {
			_ = fastConn.SetReadDeadline(time.Now().Add(2 * time.Second))
			if _, _, err := fastConn.ReadMessage(); err != nil {
				break
			}
			count++
		}
		receivedFast <- count
	}()

	start := time.Now()
	for i := 0; i < 6; i++ {
		h.Broadcast([]byte(`{"type":"block","seq":` + string(rune('0'+i)) + `}`))
	}
	elapsed := time.Since(start)

	if elapsed > 500*time.Millisecond {
		t.Fatalf("broadcast blocked on slow consumer: took %v", elapsed)
	}
	if h.ShedCount() != 1 {
		t.Fatalf("expected exactly 1 stalled slow consumer to be shed, got shedCount=%d", h.ShedCount())
	}

	got := <-receivedFast
	if got != 6 {
		t.Fatalf("expected fast client to receive all 6 broadcasts without disruption, got %d", got)
	}
}
