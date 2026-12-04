package rpc

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net/http"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

const (
	DefaultTimeout = 5 * time.Second
	maxRespBytes   = 2 << 20 // 2 MiB safety bound
)

type Client struct {
	endpoint   string
	httpClient *http.Client
	reqID      atomic.Uint64
}

func NewClient(endpoint string, timeout time.Duration) *Client {
	if timeout <= 0 {
		timeout = DefaultTimeout
	}
	return &Client{
		endpoint: strings.TrimSpace(endpoint),
		httpClient: &http.Client{
			Timeout: timeout,
		},
	}
}

type CallMeta struct {
	LatencyMs int64
	Cache     string // "HIT", "MISS", or "DIRECT"
}

type rpcRequest struct {
	JSONRPC string `json:"jsonrpc"`
	ID      uint64 `json:"id"`
	Method  string `json:"method"`
	Params  []any  `json:"params"`
}

type rpcError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

type rpcResponse struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Result  json.RawMessage `json:"result"`
	Error   *rpcError       `json:"error,omitempty"`
}

func (c *Client) Call(ctx context.Context, correlationID, method string, params []any, out any) (CallMeta, error) {
	if params == nil {
		params = []any{}
	}
	payload, err := json.Marshal(rpcRequest{
		JSONRPC: "2.0",
		ID:      c.reqID.Add(1),
		Method:  method,
		Params:  params,
	})
	if err != nil {
		return CallMeta{}, fmt.Errorf("marshal rpc request: %w", err)
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.endpoint, bytes.NewReader(payload))
	if err != nil {
		return CallMeta{}, fmt.Errorf("create rpc request: %w", err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	if correlationID != "" {
		req.Header.Set("X-Correlation-Id", correlationID)
	}

	started := time.Now()
	resp, err := c.httpClient.Do(req)
	measuredMs := max(time.Since(started).Milliseconds(), 1)
	if err != nil {
		return CallMeta{LatencyMs: measuredMs, Cache: "MISS"}, fmt.Errorf("rpc %s request failed: %w", method, err)
	}
	defer resp.Body.Close()

	cacheStatus := strings.ToUpper(strings.TrimSpace(resp.Header.Get("X-Cache")))
	if cacheStatus == "" {
		cacheStatus = "DIRECT"
	}

	latencyMs := measuredMs
	if cacheStatus != "HIT" {
		if hdr := strings.TrimSpace(resp.Header.Get("X-Upstream-Latency-Ms")); hdr != "" {
			if parsed, parseErr := strconv.ParseInt(hdr, 10, 64); parseErr == nil && parsed > 0 {
				latencyMs = parsed
			}
		}
	}
	meta := CallMeta{LatencyMs: latencyMs, Cache: cacheStatus}

	body, err := io.ReadAll(io.LimitReader(resp.Body, maxRespBytes))
	if err != nil {
		return meta, fmt.Errorf("read rpc response: %w", err)
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return meta, fmt.Errorf("rpc %s returned HTTP %d", method, resp.StatusCode)
	}

	var envelope rpcResponse
	if err := json.Unmarshal(body, &envelope); err != nil {
		return meta, fmt.Errorf("decode rpc envelope: %w", err)
	}
	if envelope.Error != nil {
		return meta, fmt.Errorf("rpc %s error (%d): %s", method, envelope.Error.Code, envelope.Error.Message)
	}

	if out != nil {
		if len(envelope.Result) == 0 || string(envelope.Result) == "null" {
			return meta, ErrNotFound
		}
		if err := json.Unmarshal(envelope.Result, out); err != nil {
			return meta, fmt.Errorf("decode rpc result for %s: %w", method, err)
		}
	}
	return meta, nil
}

var ErrNotFound = errors.New("rpc resource not found")

type RawBlock struct {
	Number        string   `json:"number"`
	Hash          string   `json:"hash"`
	Timestamp     string   `json:"timestamp"`
	GasUsed       string   `json:"gasUsed"`
	GasLimit      string   `json:"gasLimit"`
	BaseFeePerGas string   `json:"baseFeePerGas"`
	Miner         string   `json:"miner"`
	Transactions  []string `json:"transactions"`
}

type RawTransaction struct {
	Hash        string `json:"hash"`
	BlockNumber string `json:"blockNumber"`
	From        string `json:"from"`
	To          string `json:"to"`
	Value       string `json:"value"`
	GasPrice    string `json:"gasPrice"`
}

type RawReceipt struct {
	TransactionHash   string `json:"transactionHash"`
	BlockNumber       string `json:"blockNumber"`
	From              string `json:"from"`
	To                string `json:"to"`
	GasUsed           string `json:"gasUsed"`
	EffectiveGasPrice string `json:"effectiveGasPrice"`
	Status            string `json:"status"`
}

func (c *Client) GetLatestBlock(ctx context.Context, correlationID string) (RawBlock, CallMeta, error) {
	var block RawBlock
	meta, err := c.Call(ctx, correlationID, "eth_getBlockByNumber", []any{"latest", false}, &block)
	return block, meta, err
}

func (c *Client) GetGasPrice(ctx context.Context, correlationID string) (*big.Int, CallMeta, error) {
	var hexVal string
	meta, err := c.Call(ctx, correlationID, "eth_gasPrice", []any{}, &hexVal)
	if err != nil {
		return nil, meta, err
	}
	wei, err := ParseHexBigInt(hexVal)
	return wei, meta, err
}

func (c *Client) GetBalance(ctx context.Context, correlationID, address string) (*big.Int, CallMeta, error) {
	var hexVal string
	meta, err := c.Call(ctx, correlationID, "eth_getBalance", []any{address, "latest"}, &hexVal)
	if err != nil {
		return nil, meta, err
	}
	wei, err := ParseHexBigInt(hexVal)
	return wei, meta, err
}

func (c *Client) GetTransactionReceipt(ctx context.Context, correlationID, hash string) (RawReceipt, CallMeta, error) {
	var receipt RawReceipt
	meta, err := c.Call(ctx, correlationID, "eth_getTransactionReceipt", []any{hash}, &receipt)
	return receipt, meta, err
}

func (c *Client) GetTransactionByHash(ctx context.Context, correlationID, hash string) (RawTransaction, CallMeta, error) {
	var tx RawTransaction
	meta, err := c.Call(ctx, correlationID, "eth_getTransactionByHash", []any{hash}, &tx)
	return tx, meta, err
}

func ParseHexUint64(h string) (uint64, error) {
	cleaned := strings.TrimPrefix(strings.TrimSpace(h), "0x")
	if cleaned == "" {
		return 0, nil
	}
	return strconv.ParseUint(cleaned, 16, 64)
}

func ParseHexBigInt(h string) (*big.Int, error) {
	cleaned := strings.TrimPrefix(strings.TrimSpace(h), "0x")
	if cleaned == "" {
		return big.NewInt(0), nil
	}
	v, ok := new(big.Int).SetString(cleaned, 16)
	if !ok {
		return nil, fmt.Errorf("invalid hex big int: %q", h)
	}
	return v, nil
}

func WeiToGwei(wei *big.Int) float64 {
	if wei == nil || wei.Sign() <= 0 {
		return 0
	}
	r := new(big.Rat).SetFrac(wei, big.NewInt(1_000_000_000))
	f, _ := r.Float64()
	return f
}

func WeiToEthString(wei *big.Int) string {
	if wei == nil || wei.Sign() == 0 {
		return "0.000000"
	}
	divisor := new(big.Int).Exp(big.NewInt(10), big.NewInt(18), nil)
	r := new(big.Rat).SetFrac(wei, divisor)
	return r.FloatString(6)
}
