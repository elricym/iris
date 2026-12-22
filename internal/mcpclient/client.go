package mcpclient

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
)

// Transport-level errors.
var (
	// ErrUnauthorized matches (errors.Is) any 401 HTTPError.
	ErrUnauthorized = errors.New("mcpclient: unauthorized")
	// ErrSessionExpired is returned when a re-initialized session is rejected again.
	ErrSessionExpired = errors.New("mcpclient: MCP session expired")
	// ErrNoResponse means an SSE stream ended before the matching response.
	ErrNoResponse = errors.New("mcpclient: stream ended without a response")
)

// Is lets errors.Is(err, ErrUnauthorized) match 401 responses.
func (e *HTTPError) Is(target error) bool {
	return target == ErrUnauthorized && e.StatusCode == http.StatusUnauthorized
}

// RPCError is a JSON-RPC 2.0 error object returned by the server.
type RPCError struct {
	Code    int             `json:"code"`
	Message string          `json:"message"`
	Data    json.RawMessage `json:"data,omitempty"`
}

func (e *RPCError) Error() string {
	return fmt.Sprintf("mcp: JSON-RPC error %d: %s", e.Code, e.Message)
}

// ToolError is returned by CallTool when the tool ran but reported isError.
// The result is returned alongside it.
type ToolError struct {
	Tool   string
	Result *CallToolResult
}

func (e *ToolError) Error() string {
	msg := "mcp: tool " + e.Tool + " reported an error"
	if e.Result != nil {
		for _, c := range e.Result.Content {
			if c.Type == "text" && c.Text != "" {
				t := c.Text
				if len(t) > 300 {
					t = t[:300] + "…"
				}
				return msg + ": " + t
			}
		}
	}
	return msg
}

// Implementation identifies a client or server.
type Implementation struct {
	Name    string `json:"name"`
	Title   string `json:"title,omitempty"`
	Version string `json:"version"`
}

// InitializeResult is the server's answer to initialize.
type InitializeResult struct {
	ProtocolVersion string          `json:"protocolVersion"`
	Capabilities    json.RawMessage `json:"capabilities"`
	ServerInfo      Implementation  `json:"serverInfo"`
	Instructions    string          `json:"instructions,omitempty"`
}

// Tool is one entry of tools/list.
type Tool struct {
	Name         string          `json:"name"`
	Title        string          `json:"title,omitempty"`
	Description  string          `json:"description,omitempty"`
	InputSchema  json.RawMessage `json:"inputSchema,omitempty"`
	OutputSchema json.RawMessage `json:"outputSchema,omitempty"`
	Annotations  json.RawMessage `json:"annotations,omitempty"`
}

type listToolsResult struct {
	Tools      []Tool `json:"tools"`
	NextCursor string `json:"nextCursor,omitempty"`
}

// Content is one content block of a tool result.
type Content struct {
	Type     string          `json:"type"`
	Text     string          `json:"text,omitempty"`
	Data     string          `json:"data,omitempty"`
	MimeType string          `json:"mimeType,omitempty"`
	URI      string          `json:"uri,omitempty"`
	Name     string          `json:"name,omitempty"`
	Resource json.RawMessage `json:"resource,omitempty"`
}

// CallToolResult is the result of tools/call. Raw keeps the exact JSON for golden fixtures.
type CallToolResult struct {
	Content           []Content       `json:"content"`
	StructuredContent json.RawMessage `json:"structuredContent,omitempty"`
	IsError           bool            `json:"isError,omitempty"`
	Raw               json.RawMessage `json:"-"`
}

// ClientOptions configures a Client.
type ClientOptions struct {
	HTTPClient *http.Client
	// TokenSource supplies bearer tokens; nil for unauthenticated servers.
	TokenSource TokenSource
	ClientInfo  Implementation
	// MaxResponseBytes bounds one response body (default DefaultMaxResponseBytes).
	MaxResponseBytes int64
	// OnNotification receives server notifications interleaved in SSE streams.
	OnNotification func(method string, params json.RawMessage)
}

// Client is a Streamable HTTP MCP client for one endpoint. It is safe for
// concurrent use; the session is established lazily on first use.
type Client struct {
	endpoint string
	hc       *http.Client
	opts     ClientOptions
	nextID   atomic.Int64

	initMu sync.Mutex // serializes (re-)initialization

	mu          sync.Mutex
	initialized bool
	sessionID   string
	version     string
	initResult  *InitializeResult
}

// NewClient validates endpoint (https, or http on a loopback host) and returns
// a client. With a TokenSource, the endpoint must be exactly the resource the
// tokens are bound to; otherwise no request is ever made.
func NewClient(endpoint string, opts ClientOptions) (*Client, error) {
	if _, err := validateEndpoint(endpoint, true); err != nil {
		return nil, err
	}
	if opts.TokenSource != nil {
		resource, err := CanonicalResource(endpoint)
		if err != nil {
			return nil, err
		}
		if resource != opts.TokenSource.Resource() {
			return nil, fmt.Errorf("%w: tokens are for %q, endpoint is %q", ErrResourceMismatch, opts.TokenSource.Resource(), resource)
		}
	}
	if opts.ClientInfo.Name == "" {
		opts.ClientInfo = Implementation{Name: "iris", Version: "0.1"}
	}
	if opts.MaxResponseBytes <= 0 {
		opts.MaxResponseBytes = DefaultMaxResponseBytes
	}
	return &Client{endpoint: endpoint, hc: noRedirectClient(opts.HTTPClient), opts: opts}, nil
}

type rpcRequest struct {
	JSONRPC string `json:"jsonrpc"`
	ID      *int64 `json:"id,omitempty"`
	Method  string `json:"method"`
	Params  any    `json:"params,omitempty"`
}

type rpcMessage struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method,omitempty"`
	Params  json.RawMessage `json:"params,omitempty"`
	Result  json.RawMessage `json:"result,omitempty"`
	// Error stays raw so a present-but-null "error" key is still detected.
	Error json.RawMessage `json:"error,omitempty"`
}

// rpcError decodes the error member of a validated response (nil if absent).
func (m *rpcMessage) rpcError() *RPCError {
	if m.Error == nil {
		return nil
	}
	var e RPCError
	if err := json.Unmarshal(m.Error, &e); err != nil {
		return &RPCError{Code: -32603, Message: "malformed JSON-RPC error object"}
	}
	return &e
}

func newInitializeRequest(id int64, info Implementation) rpcRequest {
	return rpcRequest{JSONRPC: "2.0", ID: &id, Method: "initialize", Params: map[string]any{
		"protocolVersion": ProtocolVersion,
		"capabilities":    map[string]any{},
		"clientInfo":      info,
	}}
}

// SessionID returns the current Mcp-Session-Id ("" when stateless or not initialized).
func (c *Client) SessionID() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.sessionID
}

// ServerInfo returns the cached initialize result (nil before the first call).
func (c *Client) ServerInfo() *InitializeResult {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.initResult
}

// session returns a consistent (session id, protocol version) pair of an
// initialized session, initializing as needed. Another caller may reset the
// session concurrently (404 recovery), so the snapshot is taken under the
// same lock that guards initialized and re-checked in a loop.
func (c *Client) session(ctx context.Context) (sid, version string, err error) {
	for attempt := 0; attempt < 3; attempt++ {
		c.mu.Lock()
		if c.initialized {
			sid, version = c.sessionID, c.version
			c.mu.Unlock()
			return sid, version, nil
		}
		c.mu.Unlock()
		if _, err := c.Initialize(ctx); err != nil {
			return "", "", err
		}
	}
	return "", "", ErrSessionExpired
}

// Initialize performs initialize + notifications/initialized if needed.
func (c *Client) Initialize(ctx context.Context) (*InitializeResult, error) {
	c.initMu.Lock()
	defer c.initMu.Unlock()
	c.mu.Lock()
	if c.initialized {
		r := c.initResult
		c.mu.Unlock()
		return r, nil
	}
	c.mu.Unlock()

	id := c.nextID.Add(1)
	msg, hdr, err := c.exchange(ctx, newInitializeRequest(id, c.opts.ClientInfo), id, "", "")
	if err != nil {
		return nil, fmt.Errorf("mcp initialize: %w", err)
	}
	if rpcErr := msg.rpcError(); rpcErr != nil {
		return nil, fmt.Errorf("mcp initialize: %w", rpcErr)
	}
	var res InitializeResult
	if err := json.Unmarshal(msg.Result, &res); err != nil {
		return nil, fmt.Errorf("mcp initialize: decode result: %w", err)
	}
	if !supportedProtocolVersions[res.ProtocolVersion] {
		return nil, fmt.Errorf("mcp initialize: server negotiated unsupported protocol version %q", res.ProtocolVersion)
	}
	sid := hdr.Get("Mcp-Session-Id")
	if !validSessionID(sid) {
		return nil, errors.New("mcp initialize: server sent an invalid Mcp-Session-Id")
	}
	if err := c.notify(ctx, "notifications/initialized", nil, sid, res.ProtocolVersion); err != nil {
		return nil, fmt.Errorf("mcp initialized notification: %w", err)
	}
	c.mu.Lock()
	c.initialized, c.sessionID, c.version, c.initResult = true, sid, res.ProtocolVersion, &res
	c.mu.Unlock()
	return &res, nil
}

// validSessionID allows "" (stateless server) or visible ASCII (0x21–0x7E).
func validSessionID(sid string) bool {
	if len(sid) > 1024 {
		return false
	}
	for i := 0; i < len(sid); i++ {
		if sid[i] < 0x21 || sid[i] > 0x7e {
			return false
		}
	}
	return true
}

// resetSession forgets the session only if it is still the one that expired,
// so concurrent callers re-initialize once.
func (c *Client) resetSession(expired string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.initialized && c.sessionID == expired {
		c.initialized, c.sessionID, c.version, c.initResult = false, "", "", nil
	}
}

// Call sends one JSON-RPC request and decodes its result into out (which may
// be *json.RawMessage). JSON-RPC errors are returned as *RPCError.
func (c *Client) Call(ctx context.Context, method string, params, out any) error {
	for attempt := 0; ; attempt++ {
		sid, version, err := c.session(ctx)
		if err != nil {
			return err
		}
		id := c.nextID.Add(1)
		msg, _, err := c.exchange(ctx, rpcRequest{JSONRPC: "2.0", ID: &id, Method: method, Params: params}, id, sid, version)
		if errors.Is(err, ErrSessionExpired) {
			c.resetSession(sid)
			if attempt == 0 {
				continue // the server never processed it; re-initialize and retry once
			}
		}
		if err != nil {
			return fmt.Errorf("mcp %s: %w", method, err)
		}
		if rpcErr := msg.rpcError(); rpcErr != nil {
			return rpcErr
		}
		if out == nil {
			return nil
		}
		if err := json.Unmarshal(msg.Result, out); err != nil {
			return fmt.Errorf("mcp %s: decode result: %w", method, err)
		}
		return nil
	}
}

const maxToolPages = 100

// ListTools returns every tool, following nextCursor pagination.
func (c *Client) ListTools(ctx context.Context) ([]Tool, error) {
	var all []Tool
	seen := map[string]bool{}
	cursor := ""
	for page := 0; page < maxToolPages; page++ {
		var params any
		if cursor != "" {
			params = map[string]any{"cursor": cursor}
		}
		var res listToolsResult
		if err := c.Call(ctx, "tools/list", params, &res); err != nil {
			return nil, err
		}
		all = append(all, res.Tools...)
		if res.NextCursor == "" {
			return all, nil
		}
		if seen[res.NextCursor] {
			return nil, fmt.Errorf("mcp tools/list: server repeated cursor %q", res.NextCursor)
		}
		seen[res.NextCursor] = true
		cursor = res.NextCursor
	}
	return nil, fmt.Errorf("mcp tools/list: more than %d pages", maxToolPages)
}

// CallTool invokes a tool. A tool-level failure (isError) returns the result
// together with a *ToolError; protocol failures return *RPCError / *HTTPError.
func (c *Client) CallTool(ctx context.Context, name string, args any) (*CallToolResult, error) {
	if args == nil {
		args = map[string]any{}
	}
	var raw json.RawMessage
	if err := c.Call(ctx, "tools/call", map[string]any{"name": name, "arguments": args}, &raw); err != nil {
		return nil, err
	}
	var res CallToolResult
	if err := json.Unmarshal(raw, &res); err != nil {
		return nil, fmt.Errorf("mcp tools/call %s: decode result: %w", name, err)
	}
	res.Raw = raw
	if res.IsError {
		return &res, &ToolError{Tool: name, Result: &res}
	}
	return &res, nil
}

// Close terminates the session with DELETE (best effort; 405 is fine).
func (c *Client) Close(ctx context.Context) error {
	c.initMu.Lock()
	defer c.initMu.Unlock()
	c.mu.Lock()
	sid, version := c.sessionID, c.version
	c.initialized, c.sessionID, c.version, c.initResult = false, "", "", nil
	c.mu.Unlock()
	if sid == "" {
		return nil
	}
	resp, err := c.post(ctx, http.MethodDelete, nil, sid, version)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, maxErrorBodyBytes))
	if resp.StatusCode >= 300 && resp.StatusCode != http.StatusMethodNotAllowed && resp.StatusCode != http.StatusNotFound {
		return &HTTPError{Op: "mcp session close", StatusCode: resp.StatusCode}
	}
	return nil
}

// post sends one HTTP request, attaching the bearer token and retrying once
// after a 401 with a refreshed token.
func (c *Client) post(ctx context.Context, method string, body []byte, sid, version string) (*http.Response, error) {
	var token string
	if ts := c.opts.TokenSource; ts != nil {
		t, err := ts.Token(ctx)
		if err != nil {
			return nil, err
		}
		token = t
	}
	for attempt := 0; ; attempt++ {
		var rd io.Reader
		if body != nil {
			rd = bytes.NewReader(body)
		}
		req, err := http.NewRequestWithContext(ctx, method, c.endpoint, rd)
		if err != nil {
			return nil, err
		}
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		req.Header.Set("Accept", "application/json, text/event-stream")
		req.Header.Set("User-Agent", userAgent)
		if sid != "" {
			req.Header.Set("Mcp-Session-Id", sid)
		}
		if version != "" {
			req.Header.Set("MCP-Protocol-Version", version)
		}
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		resp, err := c.hc.Do(req)
		if err != nil {
			return nil, err
		}
		if resp.StatusCode == http.StatusUnauthorized && c.opts.TokenSource != nil && attempt == 0 {
			_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, maxErrorBodyBytes))
			resp.Body.Close()
			t, err := c.opts.TokenSource.ForceRefresh(ctx, token)
			if err != nil {
				return nil, err
			}
			token = t
			continue
		}
		return resp, nil
	}
}

func (c *Client) notify(ctx context.Context, method string, params any, sid, version string) error {
	body, err := json.Marshal(rpcRequest{JSONRPC: "2.0", Method: method, Params: params})
	if err != nil {
		return err
	}
	return c.postNoReply(ctx, body, sid, version)
}

// postNoReply sends a notification or a response to a server request; the
// server answers 202 Accepted.
func (c *Client) postNoReply(ctx context.Context, body []byte, sid, version string) error {
	resp, err := c.post(ctx, http.MethodPost, body, sid, version)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	data, _ := readBounded(resp.Body, maxErrorBodyBytes)
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return httpErrorFrom("mcp POST", resp, data)
	}
	return nil
}

func httpErrorFrom(op string, resp *http.Response, body []byte) *HTTPError {
	return &HTTPError{
		Op:              op,
		StatusCode:      resp.StatusCode,
		Body:            snippet(body),
		WWWAuthenticate: ParseBearerChallenge(resp.Header.Values("WWW-Authenticate")),
		RetryAfter:      strings.TrimSpace(resp.Header.Get("Retry-After")),
	}
}

// exchange POSTs a request and returns the JSON-RPC response with matching id.
func (c *Client) exchange(ctx context.Context, req rpcRequest, id int64, sid, version string) (*rpcMessage, http.Header, error) {
	body, err := json.Marshal(req)
	if err != nil {
		return nil, nil, err
	}
	resp, err := c.post(ctx, http.MethodPost, body, sid, version)
	if err != nil {
		return nil, nil, err
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusNotFound && sid != "" {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, maxErrorBodyBytes))
		return nil, nil, ErrSessionExpired
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		data, _ := readBounded(resp.Body, maxErrorBodyBytes)
		return nil, nil, httpErrorFrom("mcp "+req.Method, resp, data)
	}
	wantID := []byte(strconv.FormatInt(id, 10))
	body2 := &limitReader{r: resp.Body, n: c.opts.MaxResponseBytes}
	ct, _, _ := mime.ParseMediaType(resp.Header.Get("Content-Type"))
	switch ct {
	case "application/json":
		data, err := io.ReadAll(body2)
		if err != nil {
			return nil, nil, err
		}
		msg, err := c.findResponse(ctx, data, wantID, sid, version)
		if err != nil {
			return nil, nil, err
		}
		if msg == nil {
			return nil, nil, errors.New("JSON response does not answer the request id")
		}
		return msg, resp.Header, nil
	case "text/event-stream":
		maxEvent := int(min(c.opts.MaxResponseBytes, int64(^uint(0)>>1)))
		sr := newSSEReader(body2, maxEvent)
		for {
			ev, err := sr.next()
			if err != nil {
				if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
					return nil, nil, ErrNoResponse
				}
				return nil, nil, err
			}
			if ev.Event != "" && ev.Event != "message" {
				continue
			}
			msg, err := c.findResponse(ctx, ev.Data, wantID, sid, version)
			if err != nil {
				return nil, nil, err
			}
			if msg != nil {
				return msg, resp.Header, nil
			}
		}
	default:
		return nil, nil, fmt.Errorf("unexpected response Content-Type %q", resp.Header.Get("Content-Type"))
	}
}

// findResponse decodes one JSON-RPC message (or a legacy batch), dispatches
// server notifications/requests, and returns the response matching wantID.
func (c *Client) findResponse(ctx context.Context, data []byte, wantID []byte, sid, version string) (*rpcMessage, error) {
	data = bytes.TrimSpace(data)
	var msgs []rpcMessage
	if len(data) > 0 && data[0] == '[' {
		if err := json.Unmarshal(data, &msgs); err != nil {
			return nil, fmt.Errorf("decode JSON-RPC batch: %w", err)
		}
	} else {
		var m rpcMessage
		if err := json.Unmarshal(data, &m); err != nil {
			return nil, fmt.Errorf("decode JSON-RPC message: %w", err)
		}
		msgs = []rpcMessage{m}
	}
	var found *rpcMessage
	for i := range msgs {
		m := &msgs[i]
		if m.JSONRPC != "2.0" {
			return nil, fmt.Errorf("invalid JSON-RPC version %q", m.JSONRPC)
		}
		switch {
		case m.Method != "" && len(m.ID) > 0:
			if err := c.answerServerRequest(ctx, m, sid, version); err != nil {
				return nil, err
			}
		case m.Method != "":
			if c.opts.OnNotification != nil {
				c.opts.OnNotification(m.Method, m.Params)
			}
		case bytes.Equal(bytes.TrimSpace(m.ID), wantID):
			// Key presence, not value: {"result":{},"error":null} is invalid too.
			if (m.Result == nil) == (m.Error == nil) {
				return nil, errors.New("JSON-RPC response must carry exactly one of result or error")
			}
			if e := bytes.TrimSpace(m.Error); m.Error != nil && (len(e) == 0 || e[0] != '{') {
				return nil, errors.New("JSON-RPC error member must be an object")
			}
			found = m
		}
	}
	return found, nil
}

// answerServerRequest replies to a server→client request: ping succeeds,
// everything else (sampling, elicitation, roots) is declined as unsupported.
func (c *Client) answerServerRequest(ctx context.Context, m *rpcMessage, sid, version string) error {
	reply := map[string]any{"jsonrpc": "2.0", "id": m.ID}
	if m.Method == "ping" {
		reply["result"] = map[string]any{}
	} else {
		reply["error"] = RPCError{Code: -32601, Message: "method not supported by client: " + strings.TrimSpace(m.Method)}
	}
	body, err := json.Marshal(reply)
	if err != nil {
		return err
	}
	return c.postNoReply(ctx, body, sid, version)
}
