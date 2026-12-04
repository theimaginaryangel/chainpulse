package main

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"syscall"
	"time"

	"github.com/bennyduah/chainpulse/api/internal/hub"
	"github.com/bennyduah/chainpulse/api/internal/rpc"
	"github.com/bennyduah/chainpulse/api/internal/server"
	"github.com/bennyduah/chainpulse/api/internal/store"
)

func main() {
	logger := slog.New(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{
		Level: slog.LevelInfo,
	}))

	port := envOrDefault("PORT", "8080")
	rpcURL := envOrDefault("RPC_URL", "https://ethereum-rpc.publicnode.com")
	redisURL := os.Getenv("REDIS_URL")
	natsURL := os.Getenv("NATS_URL")
	chain := envOrDefault("CHAIN_NAME", "Ethereum Mainnet")
	pollSeconds := envIntOrDefault("POLL_INTERVAL_SECONDS", 12)

	logger.Info("starting chainpulse api",
		"port", port,
		"chain", chain,
		"poll_interval_seconds", pollSeconds,
		"redis_configured", redisURL != "",
		"nats_configured", natsURL != "",
	)

	rpcClient := rpc.NewClient(rpcURL, rpc.DefaultTimeout)
	st := store.New(logger, chain, redisURL, natsURL)
	wsHub := hub.New(logger, st, hub.DefaultSendBuffer)
	srv := server.New(logger, rpcClient, st, wsHub, time.Duration(pollSeconds)*time.Second)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	go wsHub.Run(ctx)
	go srv.RunPoller(ctx)

	httpServer := &http.Server{
		Addr:              ":" + port,
		Handler:           srv.Handler(),
		ReadHeaderTimeout: 5 * time.Second,
		IdleTimeout:       60 * time.Second,
	}

	errCh := make(chan error, 1)
	go func() {
		logger.Info("http server listening", "addr", httpServer.Addr)
		if err := httpServer.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			errCh <- err
		}
	}()

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)

	select {
	case sig := <-sigCh:
		logger.Info("shutdown signal received; draining connections", "signal", sig.String())
	case err := <-errCh:
		logger.Error("http server fatal error", "error", err)
	}

	srv.SetShuttingDown()
	cancel()
	wsHub.Close()

	shutdownCtx, shutdownCancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer shutdownCancel()
	if err := httpServer.Shutdown(shutdownCtx); err != nil {
		logger.Error("graceful http shutdown error", "error", err)
	}

	st.Close()
	logger.Info("chainpulse api stopped cleanly")
}

func envOrDefault(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}

func envIntOrDefault(key string, fallback int) int {
	if v := os.Getenv(key); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			return n
		}
	}
	return fallback
}
