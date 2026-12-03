package hub

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"sync"
	"sync/atomic"
	"time"

	"github.com/bennyduah/chainpulse/api/internal/store"
	"github.com/gorilla/websocket"
	"github.com/nats-io/nats.go"
)

const (
	DefaultSendBuffer = 16
	writeWait         = 5 * time.Second
	pongWait          = 45 * time.Second
	pingPeriod        = 25 * time.Second
	maxMessageBytes   = 1024
)

type client struct {
	hub  *Hub
	conn *websocket.Conn
	send chan []byte
	once sync.Once
}

func (c *client) closeSend() {
	c.once.Do(func() {
		close(c.send)
	})
}

type Hub struct {
	logger     *slog.Logger
	store      *store.Store
	sendBuffer int

	mu        sync.RWMutex
	clients   map[*client]struct{}
	closed    bool
	shedCount atomic.Uint64

	upgrader websocket.Upgrader
	natsSub  *nats.Subscription
	stopCh   chan struct{}
	stopOnce sync.Once
}

func New(logger *slog.Logger, st *store.Store, sendBuffer int) *Hub {
	if sendBuffer <= 0 {
		sendBuffer = DefaultSendBuffer
	}
	return &Hub{
		logger:     logger,
		store:      st,
		sendBuffer: sendBuffer,
		clients:    make(map[*client]struct{}),
		stopCh:     make(chan struct{}),
		upgrader: websocket.Upgrader{
			ReadBufferSize:  1024,
			WriteBufferSize: 4096,
			CheckOrigin: func(r *http.Request) bool {
				return true
			},
		},
	}
}

func (h *Hub) Run(ctx context.Context) {
	if nc := h.store.NATSConn(); nc != nil {
		sub, err := nc.Subscribe(store.NATSSubjectBlocks, func(msg *nats.Msg) {
			h.Broadcast(msg.Data)
		})
		if err != nil {
			h.logger.Warn("failed to subscribe to nats subject; relying on fallback channel", "error", err)
		} else {
			h.natsSub = sub
			h.logger.Info("ws hub subscribed to nats", "subject", store.NATSSubjectBlocks)
		}
	}

	fallbackCh, cancelFallback := h.store.SubscribeFallback()
	defer cancelFallback()

	for {
		select {
		case <-ctx.Done():
			h.Close()
			return
		case <-h.stopCh:
			return
		case payload, ok := <-fallbackCh:
			if !ok {
				return
			}
			h.Broadcast(payload)
		}
	}
}

func (h *Hub) ServeWS(w http.ResponseWriter, r *http.Request) {
	h.mu.RLock()
	closed := h.closed
	h.mu.RUnlock()
	if closed {
		http.Error(w, "service shutting down", http.StatusServiceUnavailable)
		return
	}

	conn, err := h.upgrader.Upgrade(w, r, nil)
	if err != nil {
		h.logger.Warn("websocket upgrade failed", "error", err)
		return
	}

	c := &client{
		hub:  h,
		conn: conn,
		send: make(chan []byte, h.sendBuffer),
	}

	h.register(c)

	snapshotEvent := store.BlockEvent{
		Type:     "snapshot",
		Snapshot: h.store.Snapshot(),
	}
	if initialPayload, err := json.Marshal(snapshotEvent); err == nil {
		select {
		case c.send <- initialPayload:
		default:
		}
	}

	go c.writePump()
	go c.readPump()
}

func (h *Hub) register(c *client) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closed {
		c.closeSend()
		_ = c.conn.Close()
		return
	}
	h.clients[c] = struct{}{}
}

func (h *Hub) unregister(c *client) {
	h.mu.Lock()
	if _, ok := h.clients[c]; ok {
		delete(h.clients, c)
		c.closeSend()
	}
	h.mu.Unlock()
}

// Broadcast delivers payload to every connected client without blocking.
// Slow consumers whose bounded send buffer is full are shed immediately.
func (h *Hub) Broadcast(payload []byte) {
	var slow []*client

	h.mu.RLock()
	for c := range h.clients {
		select {
		case c.send <- payload:
		default:
			slow = append(slow, c)
		}
	}
	h.mu.RUnlock()

	for _, c := range slow {
		h.shedClient(c)
	}
}

func (h *Hub) shedClient(c *client) {
	h.mu.Lock()
	_, exists := h.clients[c]
	if exists {
		delete(h.clients, c)
		c.closeSend()
	}
	h.mu.Unlock()

	if exists {
		h.shedCount.Add(1)
		_ = c.conn.Close()
		h.logger.Warn("shed slow websocket consumer")
	}
}

func (h *Hub) ClientCount() int {
	h.mu.RLock()
	defer h.mu.RUnlock()
	return len(h.clients)
}

func (h *Hub) ShedCount() uint64 {
	return h.shedCount.Load()
}

func (h *Hub) Close() {
	h.stopOnce.Do(func() {
		close(h.stopCh)
		if h.natsSub != nil {
			_ = h.natsSub.Unsubscribe()
		}

		h.mu.Lock()
		h.closed = true
		for c := range h.clients {
			delete(h.clients, c)
			c.closeSend()
			_ = c.conn.Close()
		}
		h.mu.Unlock()
	})
}

func (c *client) readPump() {
	defer func() {
		c.hub.unregister(c)
		_ = c.conn.Close()
	}()

	c.conn.SetReadLimit(maxMessageBytes)
	_ = c.conn.SetReadDeadline(time.Now().Add(pongWait))
	c.conn.SetPongHandler(func(string) error {
		return c.conn.SetReadDeadline(time.Now().Add(pongWait))
	})

	for {
		if _, _, err := c.conn.ReadMessage(); err != nil {
			return
		}
	}
}

func (c *client) writePump() {
	ticker := time.NewTicker(pingPeriod)
	defer func() {
		ticker.Stop()
		c.hub.unregister(c)
		_ = c.conn.Close()
	}()

	for {
		select {
		case msg, ok := <-c.send:
			_ = c.conn.SetWriteDeadline(time.Now().Add(writeWait))
			if !ok {
				_ = c.conn.WriteMessage(websocket.CloseMessage, []byte{})
				return
			}
			if err := c.conn.WriteMessage(websocket.TextMessage, msg); err != nil {
				return
			}
		case <-ticker.C:
			_ = c.conn.SetWriteDeadline(time.Now().Add(writeWait))
			if err := c.conn.WriteMessage(websocket.PingMessage, nil); err != nil {
				return
			}
		}
	}
}
