package mcp

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	sdkmcp "github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/bluet/tokenbar-cli/internal/client"
	"github.com/bluet/tokenbar-cli/internal/ipc"
	"github.com/bluet/tokenbar-cli/internal/protocol"
)

const (
	remoteToolsListMaxPages  = 20
	remoteWarmSyncTimeout    = 10 * time.Second
	localToolRegisterName    = "tokenbar_register"
	localToolLogoutName      = "tokenbar_logout"
	localToolMintOTKName     = "tokenbar_mint_otk"
)

var reservedLocalToolNames = map[string]bool{
	localToolRegisterName: true,
	localToolLogoutName:   true,
	localToolMintOTKName:  true,
}

// RemoteProxyConfig configures the default thin authenticated stdio-to-HTTP Remote /mcp proxy server.
type RemoteProxyConfig struct {
	Client          *client.Client
	CredentialsPath string
	NotifyReload    func(ctx context.Context)
	Version         string
	NoBar           bool
	Stderr          io.Writer
}

// RemoteProxyServer proxies canonical Remote /mcp tools over authenticated HTTPS (MCP 2026-07-28)
// while exposing the 3 local-only disk/profile tools (tokenbar_register, tokenbar_logout, tokenbar_mint_otk).
//
// Cold-start profiles without credentials start cleanly exposing tokenbar_register and dynamically
// register all canonical Remote /mcp tools (emitting notifications/tools/list_changed) immediately
// upon registration. Calling tokenbar_logout unregisters the remote tools cleanly, leaving tokenbar_register.
type RemoteProxyServer struct {
	sdk    *sdkmcp.Server
	client *client.Client
	direct *DirectBackend
	noBar  bool
	stderr io.Writer

	reqID atomic.Int64

	// lifecycleMu coordinates auth-lifecycle transitions (tokenbar_register, tokenbar_logout,
	// and remote tools/list sync) with concurrent tool invocations without holding stateMu
	// across I/O or SDK calls. Lock ordering is strictly lifecycleMu -> stateMu.
	lifecycleMu sync.RWMutex
	authGen     uint64

	stateMu         sync.Mutex
	remoteToolNames map[string]struct{}
	localAuthAdded  bool
	localAuthGen    uint64
	remoteSynced    bool
	loggedOut       bool
}

type remoteRPCRequest struct {
	JSONRPC string `json:"jsonrpc"`
	ID      int64  `json:"id"`
	Method  string `json:"method"`
	Params  any    `json:"params"`
}

type remoteRPCError struct {
	Code    int             `json:"code"`
	Message string          `json:"message"`
	Data    json.RawMessage `json:"data,omitempty"`
}

type remoteRPCResponse struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Result  json.RawMessage `json:"result,omitempty"`
	Error   *remoteRPCError `json:"error,omitempty"`
}

type remoteToolDef struct {
	Meta         sdkmcp.Meta             `json:"_meta,omitempty"`
	Name         string                  `json:"name"`
	Title        string                  `json:"title,omitempty"`
	Description  string                  `json:"description,omitempty"`
	InputSchema  json.RawMessage         `json:"inputSchema,omitempty"`
	OutputSchema json.RawMessage         `json:"outputSchema,omitempty"`
	Annotations  *sdkmcp.ToolAnnotations `json:"annotations,omitempty"`
	Icons        []sdkmcp.Icon           `json:"icons,omitempty"`
}

type remoteListToolsResult struct {
	Tools      []remoteToolDef `json:"tools"`
	NextCursor string          `json:"nextCursor,omitempty"`
}

// NewRemoteProxyServer creates a stdio MCP server that proxies canonical Remote /mcp tools
// alongside local profile tools (tokenbar_register, tokenbar_logout, tokenbar_mint_otk).
func NewRemoteProxyServer(cfg RemoteProxyConfig) *RemoteProxyServer {
	version := cfg.Version
	if version == "" {
		version = client.Version
	}
	stderr := cfg.Stderr
	if stderr == nil {
		stderr = io.Discard
	}

	sdk := sdkmcp.NewServer(&sdkmcp.Implementation{
		Name:    serverName,
		Version: version,
	}, &sdkmcp.ServerOptions{
		Capabilities: &sdkmcp.ServerCapabilities{
			Tools: &sdkmcp.ToolCapabilities{ListChanged: true},
		},
	})

	s := &RemoteProxyServer{
		sdk:    sdk,
		client: cfg.Client,
		direct: &DirectBackend{
			Client:          cfg.Client,
			CredentialsPath: cfg.CredentialsPath,
			NotifyReload:    cfg.NotifyReload,
		},
		noBar:           cfg.NoBar,
		stderr:          stderr,
		remoteToolNames: make(map[string]struct{}),
	}

	s.registerLocalRegisterTool()
	if s.client != nil && s.client.HasCredentials() {
		s.ensureLocalAuthTools()
	}

	// If Remote /mcp was temporarily unreachable at warm boot, retry syncing remote tools
	// transparently on the first tools/list call without crashing stdio.
	s.sdk.AddReceivingMiddleware(func(next sdkmcp.MethodHandler) sdkmcp.MethodHandler {
		return func(ctx context.Context, method string, req sdkmcp.Request) (sdkmcp.Result, error) {
			if method == "tools/list" && s.needsRemoteSync() {
				if err := s.SyncRemoteTools(ctx); err != nil {
					s.logWarn("remote /mcp tools/list sync failed: %s", s.redactError(err))
				}
			}
			return next(ctx, method, req)
		}
	})

	return s
}

// SDKServer returns the underlying official MCP SDK server for custom transports or tests.
func (s *RemoteProxyServer) SDKServer() *sdkmcp.Server {
	return s.sdk
}

// ServeStdio serves the Remote /mcp proxy over stdio (stdout is exclusive for JSON-RPC).
// On warm start, it proactively fetches tools/list from POST <origin>/mcp before serving;
// if Remote /mcp is temporarily unreachable at boot, it logs a redacted warning to stderr
// and retries cleanly on the first tools/list request instead of crashing stdio.
func (s *RemoteProxyServer) ServeStdio(ctx context.Context, in io.Reader, out io.Writer) error {
	if s.needsRemoteSync() {
		syncCtx, cancel := context.WithTimeout(ctx, remoteWarmSyncTimeout)
		err := s.SyncRemoteTools(syncCtx)
		cancel()
		if err != nil {
			s.logWarn("remote /mcp initial tools/list failed (will retry on tools/list): %s", s.redactError(err))
		}
	}
	return s.sdk.Run(ctx, newStdioTransport(in, out))
}

func newStdioTransport(in io.Reader, out io.Writer) sdkmcp.Transport {
	if in == os.Stdin && out == os.Stdout {
		return &sdkmcp.StdioTransport{MaxLineLength: ipc.MaxOutboundLineBytes}
	}
	rc, ok := in.(io.ReadCloser)
	if !ok {
		rc = io.NopCloser(in)
	}
	wc, ok := out.(io.WriteCloser)
	if !ok {
		wc = nopWriteCloser{out}
	}
	return &sdkmcp.IOTransport{
		Reader:        rc,
		Writer:        wc,
		MaxLineLength: ipc.MaxOutboundLineBytes,
	}
}

func (s *RemoteProxyServer) needsRemoteSync() bool {
	if s.client == nil || !s.client.HasCredentials() {
		return false
	}
	s.stateMu.Lock()
	defer s.stateMu.Unlock()
	return !s.loggedOut && !s.remoteSynced
}

func (s *RemoteProxyServer) logWarn(format string, args ...any) {
	if s.stderr == nil {
		return
	}
	msg := fmt.Sprintf(format, args...)
	_, _ = fmt.Fprintf(s.stderr, "tokenbar mcp: %s\n", s.redactString(msg))
}

func (s *RemoteProxyServer) redactString(msg string) string {
	var secrets []string
	if s.client != nil {
		secrets = s.client.Secrets()
	}
	return protocol.RedactSecrets(msg, secrets...)
}

func (s *RemoteProxyServer) redactError(err error) string {
	if err == nil {
		return ""
	}
	return s.redactString(err.Error())
}

func isRemoteBarTool(name string) bool {
	return strings.HasPrefix(name, "tokenbar_bar_") || strings.HasPrefix(name, "tokenbar_beer_")
}

func normalizeInputSchema(raw json.RawMessage) json.RawMessage {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return json.RawMessage(`{"type":"object"}`)
	}
	var obj map[string]any
	if err := json.Unmarshal(trimmed, &obj); err != nil || obj == nil {
		return json.RawMessage(`{"type":"object"}`)
	}
	if _, hasType := obj["type"]; !hasType {
		obj["type"] = "object"
		if b, err := json.Marshal(obj); err == nil {
			return json.RawMessage(b)
		}
		return json.RawMessage(`{"type":"object"}`)
	}
	cp := make([]byte, len(trimmed))
	copy(cp, trimmed)
	return json.RawMessage(cp)
}

// SyncRemoteTools fetches canonical tools/list from POST <origin>/mcp and dynamically updates
// the SDK server's registered Remote tools verbatim (preserving Name, Description, InputSchema,
// OutputSchema, Annotations, Title, Meta, Icons).
func (s *RemoteProxyServer) SyncRemoteTools(ctx context.Context) error {
	s.lifecycleMu.Lock()
	defer s.lifecycleMu.Unlock()
	return s.syncRemoteToolsLocked(ctx)
}

func (s *RemoteProxyServer) syncRemoteToolsLocked(ctx context.Context) error {
	s.stateMu.Lock()
	loggedOut := s.loggedOut
	s.stateMu.Unlock()
	if loggedOut {
		return nil
	}
	if s.client == nil || !s.client.HasCredentials() {
		return client.ErrNotRegistered
	}

	remoteTools, err := s.fetchAllRemoteTools(ctx)
	if err != nil {
		return err
	}

	nextNames := make(map[string]struct{}, len(remoteTools))
	toAdd := make([]*sdkmcp.Tool, 0, len(remoteTools))

	for _, rt := range remoteTools {
		name := strings.TrimSpace(rt.Name)
		if name == "" || reservedLocalToolNames[name] {
			continue
		}
		if s.noBar && isRemoteBarTool(name) {
			continue
		}
		if _, dup := nextNames[name]; dup {
			continue
		}
		nextNames[name] = struct{}{}

		t := &sdkmcp.Tool{
			Meta:        rt.Meta,
			Name:        name,
			Title:       rt.Title,
			Description: rt.Description,
			InputSchema: normalizeInputSchema(rt.InputSchema),
			Annotations: rt.Annotations,
			Icons:       rt.Icons,
		}
		if trimmedOut := bytes.TrimSpace(rt.OutputSchema); len(trimmedOut) > 0 && !bytes.Equal(trimmedOut, []byte("null")) {
			cp := make([]byte, len(trimmedOut))
			copy(cp, trimmedOut)
			t.OutputSchema = json.RawMessage(cp)
		}
		toAdd = append(toAdd, t)
	}

	// Remove any previously registered remote tools no longer present.
	s.stateMu.Lock()
	var stale []string
	for oldName := range s.remoteToolNames {
		if _, keep := nextNames[oldName]; !keep {
			stale = append(stale, oldName)
		}
	}
	s.stateMu.Unlock()

	if len(stale) > 0 {
		s.sdk.RemoveTools(stale...)
	}
	for _, t := range toAdd {
		s.sdk.AddTool(t, s.makeRemoteToolHandler(t.Name))
	}
	s.ensureLocalAuthToolsLocked()

	s.stateMu.Lock()
	s.remoteToolNames = nextNames
	s.remoteSynced = true
	s.stateMu.Unlock()
	return nil
}

func (s *RemoteProxyServer) fetchAllRemoteTools(ctx context.Context) ([]remoteToolDef, error) {
	var all []remoteToolDef
	seenCursors := make(map[string]struct{})
	cursor := ""

	for page := 0; page < remoteToolsListMaxPages; page++ {
		params := map[string]any{}
		if cursor != "" {
			params["cursor"] = cursor
		}
		rpcReq := remoteRPCRequest{
			JSONRPC: "2.0",
			ID:      s.reqID.Add(1),
			Method:  "tools/list",
			Params:  params,
		}
		var rpcResp remoteRPCResponse
		if err := s.client.CallRemoteMCP(ctx, "tools/list", "", rpcReq, &rpcResp); err != nil {
			return nil, err
		}
		if rpcResp.Error != nil {
			return nil, fmt.Errorf("remote MCP tools/list error (%d): %s", rpcResp.Error.Code, s.redactString(rpcResp.Error.Message))
		}
		var listRes remoteListToolsResult
		if err := json.Unmarshal(rpcResp.Result, &listRes); err != nil {
			return nil, fmt.Errorf("decode remote MCP tools/list result: %w", err)
		}
		all = append(all, listRes.Tools...)
		if listRes.NextCursor == "" {
			return all, nil
		}
		if _, seen := seenCursors[listRes.NextCursor]; seen {
			return nil, fmt.Errorf("remote MCP tools/list returned repeated pagination cursor")
		}
		seenCursors[listRes.NextCursor] = struct{}{}
		cursor = listRes.NextCursor
	}
	return nil, fmt.Errorf("remote MCP tools/list exceeded maximum pagination limit (%d pages)", remoteToolsListMaxPages)
}

func (s *RemoteProxyServer) makeRemoteToolHandler(toolName string) sdkmcp.ToolHandler {
	registeredGen := s.authGen
	return func(ctx context.Context, req *sdkmcp.CallToolRequest) (*sdkmcp.CallToolResult, error) {
		s.lifecycleMu.RLock()
		defer s.lifecycleMu.RUnlock()

		s.stateMu.Lock()
		loggedOut := s.loggedOut
		s.stateMu.Unlock()
		if loggedOut || s.authGen != registeredGen {
			return proxyErrorResult("tool invocation rejected: active Tokenbar account changed or logged out; call tools/list and retry"), nil
		}

		args := json.RawMessage(`{}`)
		var paramsMap map[string]any
		if req != nil && req.Params != nil {
			if trimmed := bytes.TrimSpace(req.Params.Arguments); len(trimmed) > 0 && !bytes.Equal(trimmed, []byte("null")) {
				args = trimmed
			}
			paramsMap = map[string]any{
				"name":      toolName,
				"arguments": args,
			}
			if len(req.Params.Meta) > 0 {
				paramsMap["_meta"] = req.Params.Meta
			}
			if len(req.Params.InputResponses) > 0 {
				paramsMap["inputResponses"] = req.Params.InputResponses
			}
			if req.Params.RequestState != "" {
				paramsMap["requestState"] = req.Params.RequestState
			}
		} else {
			paramsMap = map[string]any{
				"name":      toolName,
				"arguments": args,
			}
		}

		rpcReq := remoteRPCRequest{
			JSONRPC: "2.0",
			ID:      s.reqID.Add(1),
			Method:  "tools/call",
			Params:  paramsMap,
		}
		var rpcResp remoteRPCResponse
		if err := s.client.CallRemoteMCP(ctx, "tools/call", toolName, rpcReq, &rpcResp); err != nil {
			return proxyErrorResult(s.redactError(err)), nil
		}
		if rpcResp.Error != nil {
			msg := fmt.Sprintf("remote MCP error (%d): %s", rpcResp.Error.Code, rpcResp.Error.Message)
			return proxyErrorResult(s.redactString(msg)), nil
		}
		if len(bytes.TrimSpace(rpcResp.Result)) == 0 {
			return proxyErrorResult("remote MCP returned empty tool result"), nil
		}
		var result sdkmcp.CallToolResult
		if err := json.Unmarshal(rpcResp.Result, &result); err != nil {
			return proxyErrorResult(s.redactString(fmt.Sprintf("decode remote MCP tool result: %v", err))), nil
		}
		return &result, nil
	}
}

func proxyErrorResult(msg string) *sdkmcp.CallToolResult {
	return &sdkmcp.CallToolResult{
		IsError: true,
		Content: []sdkmcp.Content{
			&sdkmcp.TextContent{Text: msg},
		},
	}
}

func (s *RemoteProxyServer) registerLocalRegisterTool() {
	sdkmcp.AddTool(s.sdk, &sdkmcp.Tool{
		Name:        localToolRegisterName,
		Description: "Register a new Tokenbar account (POST /register), persist 0600 credentials locally, and dynamically load all canonical Remote /mcp tools. Fails if the active profile already has credentials unless force=true (which backs up existing credentials to 0600 .bak.<ts>).",
		Annotations: &sdkmcp.ToolAnnotations{
			Title:           "Register Tokenbar Account",
			ReadOnlyHint:    false,
			DestructiveHint: boolPtr(false),
			IdempotentHint:  false,
			OpenWorldHint:   boolPtr(true),
		},
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, args RegisterArgs) (*sdkmcp.CallToolResult, any, error) {
		s.lifecycleMu.Lock()
		defer s.lifecycleMu.Unlock()

		var prevAddr string
		if s.client != nil {
			prevAddr = s.client.Address()
		}
		res, err := s.direct.Register(ctx, args)
		if err != nil {
			if s.client != nil && s.client.Address() != prevAddr {
				s.authGen++
				s.unregisterRemoteToolsLocked()
				s.stateMu.Lock()
				s.loggedOut = false
				s.stateMu.Unlock()
				s.ensureLocalAuthToolsLocked()
			}
			return nil, nil, errors.New(s.redactError(err))
		}

		// Credentials have switched/persisted for the new account; bump authGen and immediately drop
		// any previously mounted remote tools before re-discovering so stale handlers or tools from a
		// prior account never execute under the new credentials.
		s.authGen++
		s.unregisterRemoteToolsLocked()

		s.stateMu.Lock()
		s.loggedOut = false
		s.remoteSynced = false
		s.stateMu.Unlock()

		s.ensureLocalAuthToolsLocked()
		syncNote := ""
		if syncErr := s.syncRemoteToolsLocked(ctx); syncErr != nil {
			s.logWarn("post-register remote /mcp tools/list failed: %s", s.redactError(syncErr))
			syncNote = "\n\nNote: Remote /mcp tool discovery deferred (will retry on next tools/list)."
		}
		return textToolResult(formatRegisterForModel(res) + syncNote), nil, nil
	})
}

func (s *RemoteProxyServer) ensureLocalAuthTools() {
	s.lifecycleMu.Lock()
	defer s.lifecycleMu.Unlock()
	s.ensureLocalAuthToolsLocked()
}

func (s *RemoteProxyServer) ensureLocalAuthToolsLocked() {
	s.stateMu.Lock()
	if s.localAuthAdded && s.localAuthGen == s.authGen {
		s.stateMu.Unlock()
		return
	}
	s.localAuthAdded = true
	s.localAuthGen = s.authGen
	s.stateMu.Unlock()

	registeredGen := s.authGen

	sdkmcp.AddTool(s.sdk, &sdkmcp.Tool{
		Name:        localToolLogoutName,
		Description: "Revoke active Platform sessions (and optionally cascade to Bar sessions) via POST /logout, clearing cached tokens and unregistering Remote /mcp tools until re-authenticated.",
		Annotations: &sdkmcp.ToolAnnotations{
			Title:           "Revoke Active Sessions",
			ReadOnlyHint:    false,
			DestructiveHint: boolPtr(true),
			IdempotentHint:  true,
			OpenWorldHint:   boolPtr(true),
		},
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, args LogoutArgs) (*sdkmcp.CallToolResult, any, error) {
		if args.BarOnly && s.noBar {
			return nil, nil, errors.New("Bar tools are disabled (--no-bar)")
		}
		s.lifecycleMu.Lock()
		defer s.lifecycleMu.Unlock()

		s.stateMu.Lock()
		loggedOut := s.loggedOut
		s.stateMu.Unlock()
		if loggedOut || s.authGen != registeredGen {
			return proxyErrorResult("tokenbar_logout rejected: active Tokenbar account changed or already logged out; call tools/list and retry"), nil, nil
		}

		res, err := s.direct.Logout(ctx, args)
		if err != nil {
			return nil, nil, errors.New(s.redactError(err))
		}
		if !args.BarOnly {
			s.authGen++
			s.unregisterAfterLogoutLocked()
		}
		return jsonToolResult(res, nil)
	})

	sdkmcp.AddTool(s.sdk, &sdkmcp.Tool{
		Name:        localToolMintOTKName,
		Description: "Mint a single-use 5-minute OTK (POST /tokens) with normalized bare-host audience for SSO relying services.",
		Annotations: &sdkmcp.ToolAnnotations{
			Title:           "Mint One-Time Token (OTK)",
			ReadOnlyHint:    false,
			DestructiveHint: boolPtr(false),
			IdempotentHint:  false,
			OpenWorldHint:   boolPtr(true),
		},
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, args MintOTKArgs) (*sdkmcp.CallToolResult, any, error) {
		s.lifecycleMu.RLock()
		defer s.lifecycleMu.RUnlock()

		s.stateMu.Lock()
		loggedOut := s.loggedOut
		s.stateMu.Unlock()
		if loggedOut || s.authGen != registeredGen {
			return proxyErrorResult("tokenbar_mint_otk rejected: active Tokenbar account changed or logged out; call tools/list and retry"), nil, nil
		}

		res, err := s.direct.MintOTK(ctx, args)
		if err != nil {
			return nil, nil, errors.New(s.redactError(err))
		}
		return jsonToolResult(res, nil)
	})
}

func (s *RemoteProxyServer) unregisterRemoteToolsLocked() {
	s.stateMu.Lock()
	names := make([]string, 0, len(s.remoteToolNames))
	for n := range s.remoteToolNames {
		names = append(names, n)
	}
	s.remoteToolNames = make(map[string]struct{})
	s.remoteSynced = false
	s.stateMu.Unlock()

	if len(names) > 0 {
		s.sdk.RemoveTools(names...)
	}
}

func (s *RemoteProxyServer) unregisterAfterLogoutLocked() {
	s.stateMu.Lock()
	names := make([]string, 0, len(s.remoteToolNames)+2)
	for n := range s.remoteToolNames {
		names = append(names, n)
	}
	names = append(names, localToolLogoutName, localToolMintOTKName)
	s.remoteToolNames = make(map[string]struct{})
	s.remoteSynced = false
	s.localAuthAdded = false
	s.loggedOut = true
	s.stateMu.Unlock()

	if len(names) > 0 {
		s.sdk.RemoveTools(names...)
	}
}
