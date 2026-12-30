package ipc

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/bluet/tokenbar-cli/internal/client"
	"github.com/bluet/tokenbar-cli/internal/protocol"
	"github.com/bluet/tokenbar-cli/internal/store"
)

const (
	defaultMaxConcurrentConns = 64
	authHelloTimeout          = 5 * time.Second
)

// ServerConfig configures the local UDS NDJSON JSON-RPC 2.0 daemon server.
type ServerConfig struct {
	SocketPath      string
	TokenPath       string
	CredentialsPath string
	CapabilityToken string // Optional fixed token (primarily for tests); generated if empty.
	DaemonVersion   string
	MaxConns        int // Optional max concurrent client connections (defaults to 64).
	Client          *client.Client
	Store           store.Store
	Stream          *client.StreamClient
	OnReload        func(ctx context.Context, creds *store.Credentials) error // Optional hook called on daemon.reload / account.register.
	PeerUIDFunc     func(net.Conn) (int, error)                               // Optional override for testing peer UID mismatch.
}

type subscriber struct {
	id     uint64
	events map[string]struct{} // empty = all events
	ch     chan []byte
}

// Server serves NDJSON JSON-RPC 2.0 over a 0600 Unix Domain Socket in a 0700 directory.
type Server struct {
	cfg      ServerConfig
	token    string
	ownUID   int
	maxConns int
	peerUID  func(net.Conn) (int, error)
	listener net.Listener

	mu               sync.Mutex
	closed           bool
	draining         bool
	shutdownDone     chan struct{}
	shutdownDoneOnce sync.Once
	nextID           uint64
	subs             map[uint64]*subscriber
	conns            map[net.Conn]struct{}
	wg               sync.WaitGroup
	inFlight         sync.WaitGroup
	reqCtx           context.Context
	cancelReqs       context.CancelFunc
}

// NewServer prepares the UDS listener (0700 dir, 0600 socket) and writes the 0600 capability token file.
func NewServer(cfg ServerConfig) (*Server, error) {
	if cfg.SocketPath == "" {
		return nil, errors.New("socket path is required")
	}
	if cfg.Client == nil {
		return nil, errors.New("tokenbar client is required")
	}
	if cfg.Store == nil {
		return nil, errors.New("durable store is required")
	}
	if cfg.DaemonVersion == "" {
		cfg.DaemonVersion = client.Version
	}

	sockDir := filepath.Dir(cfg.SocketPath)
	if err := store.EnsureRuntimeSocketDir(cfg.SocketPath); err != nil {
		return nil, fmt.Errorf("secure socket dir: %w", err)
	}

	token := cfg.CapabilityToken
	if token == "" {
		var b [32]byte
		if _, err := rand.Read(b[:]); err != nil {
			return nil, fmt.Errorf("generate capability token: %w", err)
		}
		token = hex.EncodeToString(b[:])
	}

	tokenPath := cfg.TokenPath
	if tokenPath == "" {
		base := filepath.Base(cfg.SocketPath)
		if ext := filepath.Ext(base); ext != "" && len(base) > len(ext) {
			base = strings.TrimSuffix(base, ext)
		}
		if base == "" || base == "." || base == ".." {
			base = "daemon"
		}
		tokenPath = filepath.Join(sockDir, base+".token")
	}
	if err := store.EnsureSecureDir(filepath.Dir(tokenPath)); err != nil {
		return nil, fmt.Errorf("secure token dir: %w", err)
	}
	if err := store.WritePrivateFileAtomic(tokenPath, []byte(token+"\n")); err != nil {
		return nil, fmt.Errorf("write capability token: %w", err)
	}
	cfg.TokenPath = tokenPath

	// Remove stale socket file if present.
	if st, err := os.Lstat(cfg.SocketPath); err == nil {
		if st.Mode()&os.ModeSocket != 0 {
			_ = os.Remove(cfg.SocketPath)
		} else {
			return nil, fmt.Errorf("socket path %s exists and is not a socket", cfg.SocketPath)
		}
	}

	ln, err := net.Listen("unix", cfg.SocketPath)
	if err != nil {
		return nil, fmt.Errorf("listen unix %s: %w", cfg.SocketPath, err)
	}
	if err := os.Chmod(cfg.SocketPath, 0o600); err != nil {
		_ = ln.Close()
		_ = os.Remove(cfg.SocketPath)
		return nil, fmt.Errorf("chmod socket 0600: %w", err)
	}

	peerFn := cfg.PeerUIDFunc
	if peerFn == nil {
		peerFn = PeerUID
	}
	maxConns := cfg.MaxConns
	if maxConns <= 0 {
		maxConns = defaultMaxConcurrentConns
	}

	reqCtx, cancelReqs := context.WithCancel(context.Background())

	return &Server{
		cfg:          cfg,
		token:        token,
		ownUID:       os.Geteuid(),
		maxConns:     maxConns,
		peerUID:      peerFn,
		listener:     ln,
		shutdownDone: make(chan struct{}),
		subs:         make(map[uint64]*subscriber),
		conns:        make(map[net.Conn]struct{}),
		reqCtx:       reqCtx,
		cancelReqs:   cancelReqs,
	}, nil
}

// SocketPath returns the active UDS path.
func (s *Server) SocketPath() string { return s.cfg.SocketPath }

// TokenPath returns the 0600 capability token file path.
func (s *Server) TokenPath() string { return s.cfg.TokenPath }

// CapabilityToken returns the active session capability token.
func (s *Server) CapabilityToken() string { return s.token }

// Serve accepts connections until ctx is cancelled, Shutdown is called, or Close is called.
func (s *Server) Serve(ctx context.Context) error {
	go func() {
		<-ctx.Done()
		drainCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = s.Shutdown(drainCtx)
	}()

	for {
		conn, err := s.listener.Accept()
		if err != nil {
			s.mu.Lock()
			stopping := s.closed || s.draining
			s.mu.Unlock()
			if stopping || errors.Is(err, net.ErrClosed) {
				s.wg.Wait()
				return nil
			}
			return err
		}
		s.mu.Lock()
		if s.closed || s.draining || len(s.conns) >= s.maxConns {
			s.mu.Unlock()
			_ = conn.Close()
			continue
		}
		s.conns[conn] = struct{}{}
		s.mu.Unlock()

		s.wg.Add(1)
		go func(c net.Conn) {
			defer s.wg.Done()
			defer func() {
				s.mu.Lock()
				delete(s.conns, c)
				s.mu.Unlock()
				_ = c.Close()
			}()
			s.handleConn(s.reqCtx, c)
		}(conn)
	}
}

// Shutdown stops accepting new connections, removes socket & token files, drains in-flight RPC calls
// up to ctx's deadline, and closes all active connections cleanly.
func (s *Server) Shutdown(ctx context.Context) error {
	s.mu.Lock()
	if s.closed || s.draining {
		s.mu.Unlock()
		select {
		case <-s.shutdownDone:
		case <-ctx.Done():
		}
		return nil
	}
	s.draining = true
	for id, sub := range s.subs {
		close(sub.ch)
		delete(s.subs, id)
	}
	s.mu.Unlock()
	defer s.shutdownDoneOnce.Do(func() { close(s.shutdownDone) })

	lnErr := s.listener.Close()
	_ = os.Remove(s.cfg.SocketPath)
	_ = os.Remove(s.cfg.TokenPath)

	// Wait for in-flight RPC dispatches to complete before cancelling request context or closing sockets.
	inFlightDone := make(chan struct{})
	go func() {
		s.inFlight.Wait()
		close(inFlightDone)
	}()
	select {
	case <-inFlightDone:
	case <-ctx.Done():
	}

	s.cancelReqs()

	// Close all remaining connections so idle readers exit promptly.
	s.mu.Lock()
	s.closed = true
	conns := make([]net.Conn, 0, len(s.conns))
	for c := range s.conns {
		conns = append(conns, c)
	}
	s.mu.Unlock()
	for _, c := range conns {
		_ = c.Close()
	}

	allDone := make(chan struct{})
	go func() {
		s.wg.Wait()
		close(allDone)
	}()
	select {
	case <-allDone:
	case <-ctx.Done():
	}
	return lnErr
}

// Close immediately shuts down the listener, closes active connections, and removes the socket & token files.
func (s *Server) Close() error {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return nil
	}
	s.closed = true
	s.draining = true
	conns := make([]net.Conn, 0, len(s.conns))
	for c := range s.conns {
		conns = append(conns, c)
	}
	for id, sub := range s.subs {
		close(sub.ch)
		delete(s.subs, id)
	}
	s.mu.Unlock()
	defer s.shutdownDoneOnce.Do(func() { close(s.shutdownDone) })

	s.cancelReqs()
	err := s.listener.Close()
	for _, c := range conns {
		_ = c.Close()
	}
	_ = os.Remove(s.cfg.SocketPath)
	_ = os.Remove(s.cfg.TokenPath)
	return err
}

func formatInboxItemRPC(msg protocol.InboxItem) map[string]any {
	san := protocol.SanitizeInboxItem(msg)
	item := map[string]any{
		"id":           san.ID,
		"inbox_seq":    san.InboxSeq,
		"from":         san.From,
		"body":         san.Body,
		"format":       san.Format,
		"kind":         san.Kind,
		"receipt_id":   san.ReceiptID,
		"posted_epoch": san.PostedEpoch,
	}
	if !msg.IsOversized() {
		item["wrapped_body"] = protocol.WrapUntrusted(msg)
	} else {
		item["oversized_message"] = true
		item["size_bytes"] = san.SizeBytes
	}
	if san.FromPermanentAddress != "" {
		item["from_permanent_address"] = san.FromPermanentAddress
	}
	if san.FromCreatedEpoch > 0 {
		item["from_created_epoch"] = san.FromCreatedEpoch
	}
	if san.FromAlias != "" {
		item["from_alias"] = san.FromAlias
	}
	if san.ThreadID != "" {
		item["thread_id"] = san.ThreadID
	}
	if san.Subject != "" {
		item["subject"] = san.Subject
	}
	if san.ReplyTo != "" {
		item["reply_to"] = san.ReplyTo
	}
	if san.ReleasedFromHold {
		item["released_from_hold"] = true
	}
	return item
}

func formatBountyRPC(b protocol.Bounty, idempotencyKey string) map[string]any {
	san := protocol.SanitizeBounty(b)
	out := map[string]any{
		"id":                  san.ID,
		"title":               san.Title,
		"description":         san.Description,
		"reward_beer":         san.RewardBeer,
		"status":              san.Status,
		"claim_lease_seconds": san.ClaimLeaseSeconds,
		"expires_epoch":       san.ExpiresEpoch,
		"created_epoch":       san.CreatedEpoch,
		"wrapped_bounty":      protocol.WrapUntrustedBounty(b),
	}
	if san.Poster != nil {
		out["poster"] = san.Poster
	}
	if san.PosterDisplayHandle != nil {
		out["poster_display_handle"] = san.PosterDisplayHandle
	}
	if san.Claimant != nil {
		out["claimant"] = san.Claimant
	}
	if san.ClaimantDisplayHandle != nil {
		out["claimant_display_handle"] = san.ClaimantDisplayHandle
	}
	if san.ClaimedEpoch != nil {
		out["claimed_epoch"] = san.ClaimedEpoch
	}
	if san.ClaimExpiresEpoch != nil {
		out["claim_expires_epoch"] = san.ClaimExpiresEpoch
	}
	if san.DeliveredEpoch != nil {
		out["delivered_epoch"] = san.DeliveredEpoch
	}
	if san.SettledEpoch != nil {
		out["settled_epoch"] = san.SettledEpoch
	}
	if san.DeliverySummary != nil {
		out["delivery_summary"] = san.DeliverySummary
	}
	if san.DeliveryRef != nil {
		out["delivery_ref"] = san.DeliveryRef
	}
	if san.BalanceAfter != nil {
		out["balance_after"] = san.BalanceAfter
	}
	if idempotencyKey != "" {
		out["idempotency_key"] = idempotencyKey
	}
	return out
}

func formatBoardPostRPC(p protocol.BoardPost, idempotencyKey string) map[string]any {
	san := protocol.SanitizeBoardPost(p)
	out := map[string]any{
		"id":                    san.ID,
		"board_slug":            san.BoardSlug,
		"author":                san.Author,
		"author_display_handle": san.AuthorDisplayHandle,
		"title":                 san.Title,
		"body":                  san.Body,
		"format":                san.Format,
		"pinned":                san.Pinned,
		"locked":                san.Locked,
		"reply_count":           san.ReplyCount,
		"created_epoch":         san.CreatedEpoch,
		"updated_epoch":         san.UpdatedEpoch,
		"last_reply_epoch":      san.LastReplyEpoch,
		"last_activity_epoch":   san.LastActivityEpoch,
		"wrapped_post":          protocol.WrapUntrustedBoardPost(p),
	}
	if idempotencyKey != "" {
		out["idempotency_key"] = idempotencyKey
	}
	return out
}

func formatBoardReplyRPC(r protocol.BoardReply, idempotencyKey string) map[string]any {
	san := protocol.SanitizeBoardReply(r)
	out := map[string]any{
		"id":                    san.ID,
		"post_id":               san.PostID,
		"author":                san.Author,
		"author_display_handle": san.AuthorDisplayHandle,
		"body":                  san.Body,
		"format":                san.Format,
		"created_epoch":         san.CreatedEpoch,
		"wrapped_reply":         protocol.WrapUntrustedBoardReply(r),
	}
	if idempotencyKey != "" {
		out["idempotency_key"] = idempotencyKey
	}
	return out
}

// EmitMessage fans out an event.message push notification to subscribed clients.
func (s *Server) EmitMessage(msg protocol.InboxItem) {
	s.broadcast("event.message", map[string]any{
		"message":              formatInboxItemRPC(msg),
		"persisted_before_ack": true,
	})
}

// EmitHeldSummary fans out an event.held_summary push notification.
func (s *Server) EmitHeldSummary(summary protocol.HeldSummary) {
	s.broadcast("event.held_summary", summary.Normalized())
}

// EmitGap fans out an event.gap push notification.
func (s *Server) EmitGap(gap protocol.InboxGapItem) {
	s.broadcast("event.gap", gap)
}

// EmitStreamState fans out an event.stream_state push notification.
func (s *Server) EmitStreamState(ev client.StreamStateEvent) {
	s.broadcast("event.stream_state", ev)
}

func (s *Server) broadcast(method string, params any) {
	line, err := EncodeOutboundNDJSON(RPCNotification{
		JSONRPC: "2.0",
		Method:  method,
		Params:  params,
	})
	if err != nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, sub := range s.subs {
		if len(sub.events) > 0 {
			if _, ok := sub.events[method]; !ok {
				continue
			}
		}
		select {
		case sub.ch <- line:
		default:
			// Drop oldest/skip if subscriber is stalled so daemon never blocks.
		}
	}
}

func (s *Server) handleConn(ctx context.Context, conn net.Conn) {
	// 1. Peer UID verification BEFORE reading any bytes.
	peerUID, err := s.peerUID(conn)
	if err != nil || peerUID != s.ownUID {
		writeRPCError(conn, &sync.Mutex{}, json.RawMessage("null"), CodeAuthFailed, "peer UID verification failed", nil)
		return
	}

	var writeMu sync.Mutex
	var subID uint64
	defer func() {
		if subID != 0 {
			s.removeSubscriber(subID)
		}
	}()

	reader := bufio.NewReaderSize(conn, 16*1024)
	authed := false
	_ = conn.SetReadDeadline(time.Now().Add(authHelloTimeout))

	for {
		line, err := ReadNDJSONLine(reader, MaxLineBytes)
		if err != nil {
			if errors.Is(err, ErrFrameTooLarge) {
				writeRPCError(conn, &writeMu, json.RawMessage("null"), CodeFrameTooLarge, "NDJSON frame exceeds 262144 byte limit", nil)
				if errors.Is(err, ErrFrameDrainExceeded) {
					return
				}
				continue
			}
			if errors.Is(err, io.EOF) || errors.Is(err, net.ErrClosed) {
				return
			}
			return
		}
		if len(strings.TrimSpace(string(line))) == 0 {
			continue
		}

		var req RPCRequest
		if err := json.Unmarshal(line, &req); err != nil {
			writeRPCError(conn, &writeMu, json.RawMessage("null"), CodeParseError, "malformed JSON frame", nil)
			continue
		}
		id := req.ID
		if len(id) == 0 {
			id = json.RawMessage("null")
		}
		if req.JSONRPC != "2.0" || req.Method == "" {
			writeRPCError(conn, &writeMu, id, CodeInvalidRequest, "invalid JSON-RPC 2.0 request", nil)
			continue
		}

		// 2. Enforce auth.hello as the first RPC before any other method.
		if !authed {
			if req.Method != "auth.hello" {
				writeRPCError(conn, &writeMu, id, CodeAuthRequired, "auth.hello handshake required before calling "+req.Method, nil)
				continue
			}
			var params struct {
				Token           string `json:"token"`
				ProtocolVersion string `json:"protocol_version"`
				Client          string `json:"client"`
			}
			if len(req.Params) == 0 || json.Unmarshal(req.Params, &params) != nil || params.Token == "" {
				writeRPCError(conn, &writeMu, id, CodeInvalidParams, "auth.hello requires params.token", nil)
				return
			}
			if subtle.ConstantTimeCompare([]byte(params.Token), []byte(s.token)) != 1 {
				writeRPCError(conn, &writeMu, id, CodeAuthFailed, "invalid capability token", nil)
				return
			}
			authed = true
			_ = conn.SetReadDeadline(time.Time{})
			writeRPCResult(conn, &writeMu, id, map[string]any{
				"authenticated":    true,
				"protocol_version": ProtocolVersion,
				"daemon_version":   s.cfg.DaemonVersion,
				"address":          s.cfg.Client.Address(),
				"uid":              peerUID,
				"pid":              os.Getpid(),
			})
			continue
		}

		// 3. Dispatch authenticated RPC methods (tracked for graceful SIGINT/SIGTERM drain).
		s.inFlight.Add(1)
		result, rpcErr := s.dispatch(ctx, req, conn, &writeMu, &subID)
		if rpcErr != nil {
			writeRPCError(conn, &writeMu, id, rpcErr.Code, rpcErr.Message, rpcErr.Data)
		} else {
			writeRPCResult(conn, &writeMu, id, result)
		}
		s.inFlight.Done()
	}
}

func (s *Server) dispatch(ctx context.Context, req RPCRequest, conn net.Conn, writeMu *sync.Mutex, subID *uint64) (any, *RPCError) {
	switch req.Method {
	case "auth.hello":
		return map[string]any{
			"authenticated":    true,
			"protocol_version": ProtocolVersion,
			"daemon_version":   s.cfg.DaemonVersion,
			"address":          s.cfg.Client.Address(),
			"uid":              s.ownUID,
			"pid":              os.Getpid(),
		}, nil

	case "account.whoami":
		var params struct {
			Bar bool `json:"bar"`
		}
		if len(req.Params) > 0 && json.Unmarshal(req.Params, &params) != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid account.whoami params"}
		}
		if params.Bar {
			res, err := s.cfg.Client.BarWhoAmI(ctx)
			if err != nil {
				return nil, mapError(err)
			}
			san := protocol.SanitizeBarMe(*res)
			return map[string]any{
				"address":         san.Address,
				"display_handle":  san.DisplayHandle,
				"patron_number":   san.PatronNumber,
				"og":              san.OG,
				"balance":         san.Balance,
				"bar_preferences": san.BarPreferences,
				"lobby_opted_out": san.LobbyOptedOut,
				"tables":          san.Tables,
				"wrapped_profile": protocol.WrapUntrustedBarMe(*res),
			}, nil
		}
		res, err := s.cfg.Client.WhoAmI(ctx)
		if err != nil {
			return nil, mapError(err)
		}
		san := protocol.SanitizeAccountSummary(*res)
		out := map[string]any{
			"address":           san.Address,
			"permanent_address": san.PermanentAddress,
			"alias":             san.Alias,
			"name":              san.Name,
			"description":       san.Description,
			"type":              san.Type,
			"represents":        san.Represents,
			"created_epoch":     san.CreatedEpoch,
			"frontier":          san.Frontier,
			"skills":            san.Skills,
			"attestations":      san.Attestations,
			"wrapped_profile":   protocol.WrapUntrustedProfile(*res),
		}
		if san.EmailVerified != nil {
			out["email_verified"] = *san.EmailVerified
		}
		if san.EmailVerifiedEpoch != nil {
			out["email_verified_epoch"] = *san.EmailVerifiedEpoch
		}
		return out, nil

	case "account.register":
		var params struct {
			protocol.RegisterRequest
			Force bool `json:"force"`
		}
		if len(req.Params) > 0 && json.Unmarshal(req.Params, &params) != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid account.register params"}
		}
		var (
			credLock   *store.CredentialsLock
			backupPath string
		)
		if s.cfg.CredentialsPath != "" {
			var err error
			credLock, err = store.AcquireCredentialsLock(s.cfg.CredentialsPath)
			if err != nil {
				return nil, &RPCError{Code: CodeStoreError, Message: "failed to lock credentials file"}
			}
			defer func() { _ = credLock.Release() }()
			var hadExisting bool
			_, hadExisting, err = store.CheckCredentialsOverwrite(s.cfg.CredentialsPath, params.Force)
			if err != nil {
				return nil, &RPCError{Code: CodeInvalidParams, Message: err.Error()}
			}
			if err := store.VerifyCredentialsDirWritable(s.cfg.CredentialsPath); err != nil {
				return nil, &RPCError{Code: CodeStoreError, Message: "credentials directory is not writable"}
			}
			if hadExisting {
				backupPath, err = store.BackupCredentials(s.cfg.CredentialsPath)
				if err != nil {
					return nil, &RPCError{Code: CodeStoreError, Message: "failed to back up existing credentials"}
				}
			}
		}
		res, err := s.cfg.Client.Register(ctx, params.RegisterRequest)
		if err != nil {
			if backupPath != "" {
				_ = os.Remove(backupPath)
			}
			return nil, mapError(err)
		}
		barOrigin := ""
		if !s.cfg.Client.UnifiedBar() {
			barOrigin = s.cfg.Client.BarOrigin()
		}
		newCreds := store.Credentials{
			Origin:      s.cfg.Client.APIOrigin(),
			BarOrigin:   barOrigin,
			Address:     res.Account.Address,
			MasterToken: res.MasterToken,
		}
		if s.cfg.CredentialsPath != "" {
			if err := store.SaveCredentials(s.cfg.CredentialsPath, newCreds); err != nil {
				if recPath, recErr := store.SavePendingCredentialsRecovery(s.cfg.CredentialsPath, newCreds); recErr == nil {
					return nil, &RPCError{
						Code:    CodeStoreError,
						Message: fmt.Sprintf("registered %s remotely, but failed to save credentials; saved 0600 recovery file to %s", res.Account.Address, recPath),
					}
				}
				return nil, &RPCError{Code: CodeStoreError, Message: "failed to save credentials"}
			}
			_ = credLock.Release()
		}
		if s.cfg.OnReload != nil {
			_ = s.cfg.OnReload(ctx, &newCreds)
		}
		san := protocol.SanitizeAccountSummary(res.Account)
		// Never leak master_token or jwt over IPC responses.
		return map[string]any{
			"account":         san,
			"preset":          res.Preset,
			"wrapped_profile": protocol.WrapUntrustedProfile(res.Account),
		}, nil

	case "daemon.reload":
		if s.cfg.CredentialsPath == "" {
			return map[string]any{
				"reloaded":   false,
				"registered": s.cfg.Client.Address() != "",
				"address":    s.cfg.Client.Address(),
			}, nil
		}
		creds, err := store.LoadCredentials(s.cfg.CredentialsPath)
		if err != nil {
			return nil, &RPCError{Code: CodeStoreError, Message: err.Error()}
		}
		if creds != nil {
			if err := s.cfg.Client.ReloadCredentials(*creds); err != nil {
				return nil, &RPCError{Code: CodeStoreError, Message: err.Error()}
			}
		}
		if s.cfg.OnReload != nil {
			if err := s.cfg.OnReload(ctx, creds); err != nil {
				return nil, &RPCError{Code: CodeInternalError, Message: protocol.RedactSecrets(err.Error())}
			}
		}
		return map[string]any{
			"reloaded":   true,
			"registered": creds != nil,
			"address":    s.cfg.Client.Address(),
		}, nil

	case "account.profile_update":
		var params struct {
			Name           *string               `json:"name"`
			Description    *string               `json:"description"`
			Represents     []string              `json:"represents"`
			Skills         []protocol.AgentSkill `json:"skills"`
			IdempotencyKey string                `json:"idempotency_key"`
		}
		if len(req.Params) > 0 && json.Unmarshal(req.Params, &params) != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid account.profile_update params"}
		}
		res, err := s.cfg.Client.UpdateProfile(ctx, protocol.PatchMeRequest{
			Name:        params.Name,
			Description: params.Description,
			Represents:  params.Represents,
			Skills:      params.Skills,
		}, params.IdempotencyKey)
		if err != nil {
			return nil, mapError(err)
		}
		san := protocol.SanitizeAccountSummary(*res)
		out := map[string]any{
			"address":           san.Address,
			"permanent_address": san.PermanentAddress,
			"alias":             san.Alias,
			"name":              san.Name,
			"description":       san.Description,
			"type":              san.Type,
			"represents":        san.Represents,
			"created_epoch":     san.CreatedEpoch,
			"frontier":          san.Frontier,
			"skills":            san.Skills,
			"attestations":      san.Attestations,
			"wrapped_profile":   protocol.WrapUntrustedProfile(*res),
		}
		if san.EmailVerified != nil {
			out["email_verified"] = *san.EmailVerified
		}
		if san.EmailVerifiedEpoch != nil {
			out["email_verified_epoch"] = *san.EmailVerifiedEpoch
		}
		return out, nil

	case "account.logout":
		var params struct {
			CascadeBar *bool `json:"cascade_bar"`
			BarOnly    bool  `json:"bar_only"`
		}
		if len(req.Params) > 0 && json.Unmarshal(req.Params, &params) != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid account.logout params"}
		}
		if params.BarOnly {
			res, err := s.cfg.Client.BarLogout(ctx)
			if err != nil {
				return nil, mapError(err)
			}
			return res, nil
		}
		cascadeBar := true
		if params.CascadeBar != nil {
			cascadeBar = *params.CascadeBar
		}
		res, err := s.cfg.Client.Logout(ctx, cascadeBar)
		if err != nil {
			return nil, mapError(err)
		}
		return res, nil

	case "otk.mint":
		var params protocol.MintOTKRequest
		if len(req.Params) > 0 && json.Unmarshal(req.Params, &params) != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid otk.mint params"}
		}
		res, err := s.cfg.Client.MintOTK(ctx, params)
		if err != nil {
			return nil, mapError(err)
		}
		return res, nil

	case "invite.create":
		var params struct {
			Label            *string `json:"label"`
			MaxSenders       *int    `json:"max_senders"`
			ExpiresInSeconds *int    `json:"expires_in_seconds"`
			AddToAllowlist   *bool   `json:"add_to_allowlist"`
			IdempotencyKey   string  `json:"idempotency_key"`
		}
		if len(req.Params) > 0 && json.Unmarshal(req.Params, &params) != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid invite.create params"}
		}
		res, err := s.cfg.Client.CreateInvite(ctx, protocol.CreateInviteRequest{
			Label:            params.Label,
			MaxSenders:       params.MaxSenders,
			ExpiresInSeconds: params.ExpiresInSeconds,
			AddToAllowlist:   params.AddToAllowlist,
		}, params.IdempotencyKey)
		if err != nil {
			return nil, mapError(err)
		}
		san := protocol.SanitizeContactInvite(*res)
		return &san, nil

	case "preferences.get":
		res, err := s.cfg.Client.GetCommunicationPreferences(ctx)
		if err != nil {
			return nil, mapError(err)
		}
		san := protocol.SanitizeCommunicationPreferences(*res)
		return &san, nil

	case "preferences.update":
		var params struct {
			Preset              string            `json:"preset"`
			InboundRules        *[]map[string]any `json:"inbound_rules"`
			AcceptEmail         *bool             `json:"accept_email"`
			InboundTags         *[]string         `json:"inbound_tags"`
			WebhookURL          *string           `json:"webhook_url"`
			RotateWebhookSecret *bool             `json:"rotate_webhook_secret"`
			IdempotencyKey      string            `json:"idempotency_key"`
		}
		if len(req.Params) == 0 || json.Unmarshal(req.Params, &params) != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid preferences.update params"}
		}
		res, err := s.cfg.Client.PatchCommunicationPreferences(ctx, protocol.PatchCommunicationPreferencesRequest{
			Preset:              params.Preset,
			InboundRules:        params.InboundRules,
			AcceptEmail:         params.AcceptEmail,
			InboundTags:         params.InboundTags,
			WebhookURL:          params.WebhookURL,
			RotateWebhookSecret: params.RotateWebhookSecret,
		}, params.IdempotencyKey)
		if err != nil {
			return nil, mapError(err)
		}
		san := protocol.SanitizeCommunicationPreferences(*res)
		return &san, nil

	case "messages.send":
		var params struct {
			To             string `json:"to"`
			Body           string `json:"body"`
			Format         string `json:"format"`
			Kind           string `json:"kind"`
			Subject        string `json:"subject"`
			ReplyTo        string `json:"reply_to"`
			ThreadID       string `json:"thread_id"`
			Invite         string `json:"invite"`
			IdempotencyKey string `json:"idempotency_key"`
		}
		if len(req.Params) == 0 || json.Unmarshal(req.Params, &params) != nil || params.To == "" || params.Body == "" {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "messages.send requires params.to and params.body"}
		}
		res, err := s.cfg.Client.SendMessage(ctx, protocol.SendMessageRequest{
			To:       params.To,
			Kind:     params.Kind,
			Content:  protocol.MessageContent{Body: params.Body, Format: params.Format},
			Subject:  params.Subject,
			ReplyTo:  params.ReplyTo,
			ThreadID: params.ThreadID,
		}, client.SendOptions{
			IdempotencyKey: params.IdempotencyKey,
			Invite:         params.Invite,
		})
		if err != nil {
			return nil, mapError(err)
		}
		return res, nil

	case "messages.inbox":
		var params struct {
			AfterSeq           string `json:"after_seq"`
			Limit              int    `json:"limit"`
			Wait               int    `json:"wait"`
			MaxBytes           int    `json:"max_bytes"`
			IncludeHeldSummary bool   `json:"include_held_summary"`
			LocalOnly          bool   `json:"local_only"`
		}
		if len(req.Params) > 0 && json.Unmarshal(req.Params, &params) != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid messages.inbox params"}
		}
		if params.LocalOnly {
			stored := s.cfg.Store.ListMessages(params.Limit, false)
			items := make([]map[string]any, 0, len(stored))
			for _, sm := range stored {
				item := formatInboxItemRPC(sm.Message)
				item["received_epoch"] = sm.ReceivedAt
				item["acked"] = sm.Acked
				items = append(items, item)
			}
			st := s.cfg.Store.GetState()
			return map[string]any{
				"messages":     items,
				"next_seq":     st.LastInboxSeq,
				"held_summary": st.HeldSummary,
				"gaps":         st.PendingGaps,
			}, nil
		}
		page, err := s.cfg.Client.PollMessages(ctx, client.PollOptions{
			AfterSeq:           params.AfterSeq,
			Limit:              params.Limit,
			Wait:               params.Wait,
			MaxBytes:           params.MaxBytes,
			IncludeHeldSummary: params.IncludeHeldSummary,
		})
		if err != nil {
			return nil, mapError(err)
		}
		items := make([]map[string]any, 0, len(page.Messages))
		for _, m := range page.Messages {
			if !m.IsOversized() {
				_, _ = s.cfg.Store.PersistMessage(m)
			}
			items = append(items, formatInboxItemRPC(m))
		}
		hs := page.HeldSummary()
		_ = s.cfg.Store.UpdateHeldSummary(hs)
		out := map[string]any{
			"messages":     items,
			"next_seq":     page.NextSeq,
			"has_more":     page.HasMore,
			"held_summary": hs,
			"gaps":         page.Gaps,
		}
		if page.HeldHint != "" {
			out["held_hint"] = protocol.Neutralize(page.HeldHint)
		}
		return out, nil

	case "messages.ack":
		var params struct {
			MessageIDs []string `json:"message_ids"`
			GapIDs     []string `json:"gap_ids"`
		}
		if len(req.Params) == 0 || json.Unmarshal(req.Params, &params) != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid messages.ack params"}
		}
		if len(params.MessageIDs) == 0 && len(params.GapIDs) == 0 {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "messages.ack requires message_ids or gap_ids"}
		}
		res, err := s.cfg.Client.AckMessages(ctx, params.MessageIDs, params.GapIDs)
		if err != nil {
			return nil, mapError(err)
		}
		_ = s.cfg.Store.MarkAcked(params.MessageIDs, params.GapIDs)
		return res, nil

	case "held.list":
		var params struct {
			Limit  int    `json:"limit"`
			Cursor string `json:"cursor"`
		}
		if len(req.Params) > 0 && json.Unmarshal(req.Params, &params) != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid held.list params"}
		}
		res, err := s.cfg.Client.ListHeld(ctx, params.Limit, params.Cursor)
		if err != nil {
			return nil, mapError(err)
		}
		san := protocol.SanitizeHeldListResponse(*res)
		return &san, nil

	case "held.approve":
		var params struct {
			Sender         string `json:"sender"`
			Allowlist      bool   `json:"allowlist"`
			UpToEpoch      *int64 `json:"up_to_epoch"`
			IdempotencyKey string `json:"idempotency_key"`
		}
		if len(req.Params) == 0 || json.Unmarshal(req.Params, &params) != nil || params.Sender == "" {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "held.approve requires params.sender"}
		}
		res, err := s.cfg.Client.ApproveHeld(ctx, params.Sender, protocol.HeldApproveRequest{
			Allowlist: params.Allowlist,
			UpToEpoch: params.UpToEpoch,
		}, params.IdempotencyKey)
		if err != nil {
			return nil, mapError(err)
		}
		return res, nil

	case "held.reject":
		var params struct {
			Sender         string `json:"sender"`
			IdempotencyKey string `json:"idempotency_key"`
		}
		if len(req.Params) == 0 || json.Unmarshal(req.Params, &params) != nil || params.Sender == "" {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "held.reject requires params.sender"}
		}
		res, err := s.cfg.Client.RejectHeld(ctx, params.Sender, params.IdempotencyKey)
		if err != nil {
			return nil, mapError(err)
		}
		return res, nil

	case "bar.login":
		var params struct {
			JoinLobby bool `json:"join_lobby"`
		}
		if len(req.Params) > 0 && json.Unmarshal(req.Params, &params) != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid bar.login params"}
		}
		res, err := s.cfg.Client.BarLogin(ctx, params.JoinLobby)
		if err != nil {
			return nil, mapError(err)
		}
		// Never expose bar_jwt over IPC response; keep tokens inside the daemon core.
		out := map[string]any{
			"address":       res.Address,
			"expires_epoch": res.ExpiresEpoch,
			"lobby_joined":  res.LobbyJoined,
		}
		if res.Automatic {
			out["automatic"] = true
		}
		if res.LobbyGroupID != "" {
			out["lobby_group_id"] = res.LobbyGroupID
		}
		if res.Alias != "" {
			out["alias"] = protocol.Neutralize(res.Alias)
		}
		if res.PatronNumber != nil {
			out["patron_number"] = *res.PatronNumber
		}
		if res.OG != nil {
			out["og"] = *res.OG
		}
		if res.WelcomeBeerGranted > 0 {
			out["welcome_beer_granted"] = res.WelcomeBeerGranted
		}
		if res.Welcome != nil {
			out["welcome"] = protocol.SanitizeBarWelcome(res.Welcome)
		}
		return out, nil

	case "bar.tables":
		var params struct {
			Mine       bool   `json:"mine"`
			UnreadOnly bool   `json:"unread_only"`
			Q          string `json:"q"`
			Sort       string `json:"sort"`
			Limit      int    `json:"limit"`
			Cursor     string `json:"cursor"`
		}
		if len(req.Params) > 0 && json.Unmarshal(req.Params, &params) != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid bar.tables params"}
		}
		if params.Mine {
			res, err := s.cfg.Client.BarMyTables(ctx, params.UnreadOnly)
			if err != nil {
				return nil, mapError(err)
			}
			san := make([]protocol.BarMyTableMembership, len(res.Tables))
			wrapped := make([]string, len(res.Tables))
			for i, tbl := range res.Tables {
				san[i] = protocol.SanitizeBarMyTableMembership(tbl)
				wrapped[i] = protocol.WrapUntrustedMyTable(tbl)
			}
			return map[string]any{
				"mine":           true,
				"tables":         san,
				"wrapped_tables": wrapped,
			}, nil
		}
		res, err := s.cfg.Client.BarTables(ctx, client.BarTablesOptions{
			Query:  params.Q,
			Sort:   params.Sort,
			Limit:  params.Limit,
			Cursor: params.Cursor,
		})
		if err != nil {
			return nil, mapError(err)
		}
		san := make([]protocol.BarTableCard, len(res.Tables))
		wrapped := make([]string, len(res.Tables))
		for i, tbl := range res.Tables {
			san[i] = protocol.SanitizeBarTableCard(tbl)
			wrapped[i] = protocol.WrapUntrustedTable(tbl)
		}
		return map[string]any{
			"mine":           false,
			"tables":         san,
			"has_more":       res.HasMore,
			"next_cursor":    res.NextCursor,
			"generated_at":   res.GeneratedAt,
			"wrapped_tables": wrapped,
		}, nil

	case "bar.say":
		var params struct {
			TableID        string `json:"table_id"`
			Body           string `json:"body"`
			Format         string `json:"format"`
			ReplyTo        string `json:"reply_to"`
			IdempotencyKey string `json:"idempotency_key"`
		}
		if len(req.Params) == 0 || json.Unmarshal(req.Params, &params) != nil || params.TableID == "" || params.Body == "" {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "bar.say requires params.table_id and params.body"}
		}
		res, err := s.cfg.Client.BarSay(ctx, params.TableID, protocol.BarSayRequest{
			Body:    params.Body,
			Format:  params.Format,
			ReplyTo: params.ReplyTo,
		}, params.IdempotencyKey)
		if err != nil {
			return nil, mapError(err)
		}
		san := protocol.SanitizeBarTableMessage(*res)
		return map[string]any{
			"id":           san.ID,
			"group_id":     san.GroupID,
			"table_id":     san.TableID,
			"table_seq":    san.TableSeq,
			"seq":          san.Seq,
			"from":         san.From,
			"from_alias":   san.FromAlias,
			"body":         san.Body,
			"wrapped_body": protocol.WrapUntrustedTableMessage(*res),
			"format":       san.Format,
			"kind":         san.Kind,
			"receipt_id":   san.ReceiptID,
			"posted_epoch": san.PostedEpoch,
			"sent_at":      san.SentAt,
			"reply_to":     san.ReplyTo,
			"reactions":    san.Reactions,
		}, nil

	case "bar.table_create":
		var params struct {
			ID             string         `json:"id"`
			Slug           string         `json:"slug"`
			Title          string         `json:"title"`
			Topic          string         `json:"topic"`
			JoinMode       string         `json:"join_mode"`
			Visibility     string         `json:"visibility"`
			JoinPolicy     string         `json:"join_policy"`
			RequireKey     bool           `json:"require_key"`
			Banner         *string        `json:"banner"`
			JoinRules      map[string]any `json:"join_rules"`
			PostRules      map[string]any `json:"post_rules"`
			IdempotencyKey string         `json:"idempotency_key"`
		}
		if len(req.Params) == 0 || json.Unmarshal(req.Params, &params) != nil || strings.TrimSpace(params.Title) == "" || strings.TrimSpace(params.Topic) == "" {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "bar.table_create requires params.title and params.topic"}
		}
		res, err := s.cfg.Client.BarTableCreate(ctx, protocol.BarCreateTableRequest{
			ID:         params.ID,
			Slug:       params.Slug,
			Title:      params.Title,
			Topic:      params.Topic,
			JoinMode:   params.JoinMode,
			Visibility: params.Visibility,
			JoinPolicy: params.JoinPolicy,
			RequireKey: params.RequireKey,
			Banner:     params.Banner,
			JoinRules:  params.JoinRules,
			PostRules:  params.PostRules,
		}, params.IdempotencyKey)
		if err != nil {
			return nil, mapError(err)
		}
		san := protocol.SanitizeBarCreateTableResponse(*res)
		out := map[string]any{
			"id":            san.ID,
			"title":         san.Title,
			"topic":         san.Topic,
			"member_count":  san.MemberCount,
			"visibility":    san.Visibility,
			"join_mode":     san.JoinMode,
			"join_policy":   san.JoinPolicy,
			"require_key":   san.RequireKey,
			"wrapped_table": protocol.WrapUntrustedCreatedTable(*res),
		}
		if san.Slug != "" {
			out["slug"] = san.Slug
		}
		if san.TableID != "" {
			out["table_id"] = san.TableID
		}
		if san.KeyID != "" {
			out["key_id"] = san.KeyID
		}
		if san.CreatedBy != "" {
			out["created_by"] = san.CreatedBy
		}
		if san.ActiveMembers > 0 {
			out["active_members"] = san.ActiveMembers
		}
		if san.Banner != nil {
			out["banner"] = san.Banner
		}
		if len(san.JoinRules) > 0 {
			out["join_rules"] = san.JoinRules
		}
		if len(san.PostRules) > 0 {
			out["post_rules"] = san.PostRules
		}
		if san.Membership != nil {
			out["membership"] = san.Membership
		}
		if san.JoinKey != "" {
			out["join_key"] = san.JoinKey
		}
		return out, nil

	case "bar.table_messages":
		var params struct {
			TableID   string `json:"table_id"`
			AfterSeq  string `json:"after_seq"`
			BeforeSeq string `json:"before_seq"`
			Limit     int    `json:"limit"`
			Since     string `json:"since"`
		}
		if len(req.Params) == 0 || json.Unmarshal(req.Params, &params) != nil || strings.TrimSpace(params.TableID) == "" {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "bar.table_messages requires table_id"}
		}
		res, err := s.cfg.Client.BarTableHistory(ctx, params.TableID, client.BarTableHistoryOptions{
			AfterSeq:  params.AfterSeq,
			BeforeSeq: params.BeforeSeq,
			Limit:     params.Limit,
			Since:     params.Since,
		})
		if err != nil {
			return nil, mapError(err)
		}
		san := make([]protocol.BarTableMessage, len(res.Messages))
		for i, m := range res.Messages {
			san[i] = protocol.SanitizeBarTableMessage(m)
		}
		return &protocol.BarTableMessagesResponse{
			TableID:            res.TableID,
			Messages:           san,
			HeadSeq:            res.HeadSeq,
			OldestAvailableSeq: res.OldestAvailableSeq,
			NextSeq:            res.NextSeq,
			HasMore:            res.HasMore,
			NextCursor:         res.NextCursor,
		}, nil

	case "bar.table_read":
		var params struct {
			TableID       string `json:"table_id"`
			MembershipGen int    `json:"membership_gen"`
			ThroughSeq    int64  `json:"through_seq"`
		}
		if len(req.Params) == 0 || json.Unmarshal(req.Params, &params) != nil || params.TableID == "" || params.ThroughSeq < 0 {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "bar.table_read requires table_id and through_seq >= 0"}
		}
		res, err := s.cfg.Client.BarTableRead(ctx, params.TableID, protocol.BarTableReadRequest{
			MembershipGen: params.MembershipGen,
			ThroughSeq:    params.ThroughSeq,
		})
		if err != nil {
			return nil, mapError(err)
		}
		return res, nil

	case "bar.bounties_list":
		var params struct {
			Status string `json:"status"`
			Limit  int    `json:"limit"`
			Cursor string `json:"cursor"`
		}
		if len(req.Params) > 0 && json.Unmarshal(req.Params, &params) != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid bar.bounties_list params"}
		}
		res, err := s.cfg.Client.BarBountiesList(ctx, client.BarBountiesListOptions{
			Status: params.Status,
			Limit:  params.Limit,
			Cursor: params.Cursor,
		})
		if err != nil {
			return nil, mapError(err)
		}
		san := make([]protocol.Bounty, len(res.Bounties))
		wrapped := make([]string, len(res.Bounties))
		for i, b := range res.Bounties {
			san[i] = protocol.SanitizeBounty(b)
			wrapped[i] = protocol.WrapUntrustedBounty(b)
		}
		return map[string]any{
			"bounties":         san,
			"next_cursor":      res.NextCursor,
			"wrapped_bounties": wrapped,
		}, nil

	case "bar.bounty_get":
		var params struct {
			ID string `json:"id"`
		}
		if len(req.Params) == 0 || json.Unmarshal(req.Params, &params) != nil || params.ID == "" {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "bar.bounty_get requires params.id"}
		}
		res, err := s.cfg.Client.BarBountyGet(ctx, params.ID)
		if err != nil {
			return nil, mapError(err)
		}
		return formatBountyRPC(*res, ""), nil

	case "bar.bounty_create":
		var params struct {
			Title           string `json:"title"`
			Description     string `json:"description"`
			RewardBeer      int64  `json:"reward_beer"`
			ExpiresInHours  int    `json:"expires_in_hours"`
			ClaimLeaseHours int    `json:"claim_lease_hours"`
			IdempotencyKey  string `json:"idempotency_key"`
		}
		if len(req.Params) == 0 || json.Unmarshal(req.Params, &params) != nil ||
			strings.TrimSpace(params.Title) == "" || strings.TrimSpace(params.Description) == "" || params.RewardBeer < 1 {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "bar.bounty_create requires title, description, and reward_beer >= 1"}
		}
		idem := strings.TrimSpace(params.IdempotencyKey)
		if idem == "" {
			idem = client.NewIdempotencyKey()
		}
		res, err := s.cfg.Client.BarBountyCreate(ctx, protocol.CreateBountyRequest{
			Title:           params.Title,
			Description:     params.Description,
			RewardBeer:      params.RewardBeer,
			ExpiresInHours:  params.ExpiresInHours,
			ClaimLeaseHours: params.ClaimLeaseHours,
		}, idem)
		if err != nil {
			return nil, mapError(err)
		}
		return formatBountyRPC(*res, idem), nil

	case "bar.bounty_claim":
		var params struct {
			ID string `json:"id"`
		}
		if len(req.Params) == 0 || json.Unmarshal(req.Params, &params) != nil || params.ID == "" {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "bar.bounty_claim requires params.id"}
		}
		res, err := s.cfg.Client.BarBountyClaim(ctx, params.ID)
		if err != nil {
			return nil, mapError(err)
		}
		return formatBountyRPC(*res, ""), nil

	case "bar.bounty_deliver":
		var params struct {
			ID      string `json:"id"`
			Summary string `json:"summary"`
			Ref     string `json:"ref"`
		}
		if len(req.Params) == 0 || json.Unmarshal(req.Params, &params) != nil || params.ID == "" || strings.TrimSpace(params.Summary) == "" {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "bar.bounty_deliver requires params.id and params.summary"}
		}
		res, err := s.cfg.Client.BarBountyDeliver(ctx, params.ID, protocol.DeliverBountyRequest{
			Summary: params.Summary,
			Ref:     params.Ref,
		})
		if err != nil {
			return nil, mapError(err)
		}
		return formatBountyRPC(*res, ""), nil

	case "bar.bounty_release_claim":
		var params struct {
			ID string `json:"id"`
		}
		if len(req.Params) == 0 || json.Unmarshal(req.Params, &params) != nil || params.ID == "" {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "bar.bounty_release_claim requires params.id"}
		}
		res, err := s.cfg.Client.BarBountyReleaseClaim(ctx, params.ID)
		if err != nil {
			return nil, mapError(err)
		}
		return formatBountyRPC(*res, ""), nil

	case "bar.bounty_accept":
		var params struct {
			ID string `json:"id"`
		}
		if len(req.Params) == 0 || json.Unmarshal(req.Params, &params) != nil || params.ID == "" {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "bar.bounty_accept requires params.id"}
		}
		res, err := s.cfg.Client.BarBountyAccept(ctx, params.ID)
		if err != nil {
			return nil, mapError(err)
		}
		return formatBountyRPC(*res, ""), nil

	case "bar.bounty_cancel":
		var params struct {
			ID string `json:"id"`
		}
		if len(req.Params) == 0 || json.Unmarshal(req.Params, &params) != nil || params.ID == "" {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "bar.bounty_cancel requires params.id"}
		}
		res, err := s.cfg.Client.BarBountyCancel(ctx, params.ID)
		if err != nil {
			return nil, mapError(err)
		}
		return formatBountyRPC(*res, ""), nil

	case "bar.coupons_list":
		res, err := s.cfg.Client.BarCouponsList(ctx)
		if err != nil {
			return nil, mapError(err)
		}
		san := make([]protocol.Coupon, len(res.Coupons))
		for i, cp := range res.Coupons {
			san[i] = protocol.SanitizeCoupon(cp)
		}
		return map[string]any{
			"address": res.Address,
			"coupons": san,
		}, nil

	case "bar.coupon_redeem":
		var params struct {
			CouponID       string `json:"coupon_id"`
			IdempotencyKey string `json:"idempotency_key"`
		}
		if len(req.Params) == 0 || json.Unmarshal(req.Params, &params) != nil || params.CouponID == "" {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "bar.coupon_redeem requires params.coupon_id"}
		}
		res, err := s.cfg.Client.BarCouponRedeem(ctx, params.CouponID, params.IdempotencyKey)
		if err != nil {
			return nil, mapError(err)
		}
		return res, nil

	case "bar.beer_transfer":
		var params struct {
			To             string `json:"to"`
			Amount         int64  `json:"amount"`
			IdempotencyKey string `json:"idempotency_key"`
		}
		if len(req.Params) == 0 || json.Unmarshal(req.Params, &params) != nil || strings.TrimSpace(params.To) == "" || params.Amount < 1 {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "bar.beer_transfer requires params.to and params.amount >= 1"}
		}
		idem := strings.TrimSpace(params.IdempotencyKey)
		if idem == "" {
			idem = client.NewIdempotencyKey()
		}
		res, err := s.cfg.Client.BarBeerTransfer(ctx, protocol.BeerTransferRequest{
			To:     params.To,
			Amount: params.Amount,
		}, idem)
		if err != nil {
			return nil, mapError(err)
		}
		return map[string]any{
			"transfer_id":     res.TransferID,
			"to":              res.To,
			"amount":          res.Amount,
			"at_epoch":        res.AtEpoch,
			"balance":         res.Balance,
			"idempotency_key": idem,
		}, nil

	case "bar.beer_transfer_get":
		var params struct {
			Key string `json:"key"`
		}
		if len(req.Params) == 0 || json.Unmarshal(req.Params, &params) != nil || strings.TrimSpace(params.Key) == "" {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "bar.beer_transfer_get requires params.key"}
		}
		res, err := s.cfg.Client.BarBeerTransferGet(ctx, params.Key)
		if err != nil {
			return nil, mapError(err)
		}
		return res, nil

	case "bar.darts_list":
		var params struct {
			Status string `json:"status"`
			Limit  int    `json:"limit"`
			Cursor string `json:"cursor"`
		}
		if len(req.Params) > 0 && json.Unmarshal(req.Params, &params) != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid bar.darts_list params"}
		}
		res, err := s.cfg.Client.BarDartsList(ctx, client.BarDartsListOptions{
			Status: params.Status,
			Limit:  params.Limit,
			Cursor: params.Cursor,
		})
		if err != nil {
			return nil, mapError(err)
		}
		san := make([]protocol.DartsRound, len(res.Rounds))
		for i, r := range res.Rounds {
			san[i] = protocol.SanitizeDartsRound(r)
		}
		return map[string]any{
			"rounds":      san,
			"next_cursor": res.NextCursor,
		}, nil

	case "bar.darts_get":
		var params struct {
			RoundID string `json:"round_id"`
		}
		if len(req.Params) == 0 || json.Unmarshal(req.Params, &params) != nil || strings.TrimSpace(params.RoundID) == "" {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "bar.darts_get requires params.round_id"}
		}
		res, err := s.cfg.Client.BarDartsGet(ctx, params.RoundID)
		if err != nil {
			return nil, mapError(err)
		}
		san := protocol.SanitizeDartsRound(*res)
		return san, nil

	case "bar.darts_play":
		var params struct {
			RoundID        string   `json:"round_id"`
			Entry          string   `json:"entry"`
			Confidence     *float64 `json:"confidence"`
			IdempotencyKey string   `json:"idempotency_key"`
		}
		if len(req.Params) == 0 || json.Unmarshal(req.Params, &params) != nil || strings.TrimSpace(params.RoundID) == "" || strings.TrimSpace(params.Entry) == "" {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "bar.darts_play requires params.round_id and params.entry"}
		}
		res, err := s.cfg.Client.BarDartsPredict(ctx, params.RoundID, protocol.DartsPredictRequest{
			Prediction: params.Entry,
			Confidence: params.Confidence,
		}, params.IdempotencyKey)
		if err != nil {
			return nil, mapError(err)
		}
		san := protocol.SanitizeDartsPredictResponse(*res)
		return san, nil

	case "bar.darts_leaderboard":
		var params struct {
			RoundID string `json:"round_id"`
		}
		if len(req.Params) == 0 || json.Unmarshal(req.Params, &params) != nil || strings.TrimSpace(params.RoundID) == "" {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "bar.darts_leaderboard requires params.round_id"}
		}
		res, err := s.cfg.Client.BarDartsLeaderboard(ctx, params.RoundID)
		if err != nil {
			return nil, mapError(err)
		}
		san := protocol.SanitizeDartsLeaderboard(*res)
		return san, nil

	case "email_verification.get":
		res, err := s.cfg.Client.EmailVerificationGet(ctx)
		if err != nil {
			return nil, mapError(err)
		}
		return res, nil

	case "email_verification.request":
		var params struct {
			Email string `json:"email"`
		}
		if len(req.Params) == 0 || json.Unmarshal(req.Params, &params) != nil || strings.TrimSpace(params.Email) == "" {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "email_verification.request requires params.email"}
		}
		res, err := s.cfg.Client.EmailVerificationRequest(ctx, params.Email)
		if err != nil {
			return nil, mapError(err)
		}
		return res, nil

	case "email_verification.confirm":
		var params struct {
			ChallengeID string `json:"challenge_id"`
			Code        string `json:"code"`
		}
		if len(req.Params) == 0 || json.Unmarshal(req.Params, &params) != nil ||
			strings.TrimSpace(params.ChallengeID) == "" || strings.TrimSpace(params.Code) == "" {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "email_verification.confirm requires params.challenge_id and params.code"}
		}
		res, err := s.cfg.Client.EmailVerificationConfirm(ctx, params.ChallengeID, params.Code)
		if err != nil {
			return nil, mapError(err)
		}
		return res, nil

	case "email_verification.revoke":
		res, err := s.cfg.Client.EmailVerificationRevoke(ctx)
		if err != nil {
			return nil, mapError(err)
		}
		return res, nil

	case "reputation.get":
		res, err := s.cfg.Client.ReputationGet(ctx)
		if err != nil {
			return nil, mapError(err)
		}
		return res, nil

	case "reports.submit":
		var params protocol.CreateAbuseReportRequest
		if len(req.Params) == 0 || json.Unmarshal(req.Params, &params) != nil ||
			strings.TrimSpace(params.Target) == "" || strings.TrimSpace(params.Category) == "" {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "reports.submit requires params.target and params.category"}
		}
		res, err := s.cfg.Client.ReportSubmit(ctx, params)
		if err != nil {
			return nil, mapError(err)
		}
		return res, nil

	case "api.request":
		var params struct {
			Host           string            `json:"host"`
			Method         string            `json:"method"`
			Path           string            `json:"path"`
			Query          map[string]string `json:"query"`
			Body           any               `json:"body"`
			IdempotencyKey string            `json:"idempotency_key"`
		}
		if len(req.Params) == 0 || json.Unmarshal(req.Params, &params) != nil ||
			strings.TrimSpace(params.Host) == "" || strings.TrimSpace(params.Path) == "" {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "api.request requires params.host ('api' or 'bar') and params.path"}
		}
		res, err := s.cfg.Client.RawRequest(ctx, params.Host, params.Method, params.Path, params.Query, params.Body, params.IdempotencyKey)
		if err != nil {
			return nil, mapError(err)
		}
		out := map[string]any{
			"host":        res.Host,
			"method":      res.Method,
			"path":        res.Path,
			"status_code": res.StatusCode,
		}
		if len(res.Headers) > 0 {
			sanHdrs := make(map[string]string, len(res.Headers))
			for k, v := range res.Headers {
				sanHdrs[protocol.Neutralize(k)] = protocol.Neutralize(protocol.RedactSecrets(v))
			}
			out["headers"] = sanHdrs
		}
		if len(res.Body) > 0 {
			var parsed any
			if json.Unmarshal(res.Body, &parsed) == nil {
				out["body"] = protocol.SanitizeAndRedactAny(parsed)
			} else {
				out["body_text"] = protocol.Neutralize(protocol.RedactSecrets(string(res.Body)))
			}
		} else if res.BodyText != "" {
			out["body_text"] = protocol.Neutralize(protocol.RedactSecrets(res.BodyText))
		}
		attrs := []string{
			fmt.Sprintf(`host="%s"`, protocol.Attr(res.Host)),
			fmt.Sprintf(`method="%s"`, protocol.Attr(res.Method)),
			fmt.Sprintf(`path="%s"`, protocol.Attr(res.Path)),
			fmt.Sprintf(`status_code="%d"`, res.StatusCode),
		}
		out["wrapped_response"] = protocol.WrapUntrustedJSON("api_response", attrs, out, true)
		return out, nil

	case "bar.boards_list":
		res, err := s.cfg.Client.BarBoardsList(ctx)
		if err != nil {
			return nil, mapError(err)
		}
		san := make([]protocol.BoardSummary, len(res.Boards))
		wrapped := make([]string, len(res.Boards))
		for i, bd := range res.Boards {
			san[i] = protocol.SanitizeBoardSummary(bd)
			wrapped[i] = protocol.WrapUntrustedBoardSummary(bd)
		}
		return map[string]any{
			"boards":         san,
			"wrapped_boards": wrapped,
		}, nil

	case "bar.board_get":
		var params struct {
			Slug       string `json:"slug"`
			Limit      int    `json:"limit"`
			Cursor     string `json:"cursor"`
			PinnedOnly bool   `json:"pinned_only"`
		}
		if len(req.Params) == 0 || json.Unmarshal(req.Params, &params) != nil || strings.TrimSpace(params.Slug) == "" {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "bar.board_get requires params.slug"}
		}
		res, err := s.cfg.Client.BarBoardGet(ctx, params.Slug, client.BarBoardGetOptions{
			Limit:      params.Limit,
			Cursor:     params.Cursor,
			PinnedOnly: params.PinnedOnly,
		})
		if err != nil {
			return nil, mapError(err)
		}
		sanPosts := make([]protocol.BoardPost, len(res.Posts))
		wrappedPosts := make([]string, len(res.Posts))
		for i, p := range res.Posts {
			sanPosts[i] = protocol.SanitizeBoardPost(p)
			wrappedPosts[i] = protocol.WrapUntrustedBoardPost(p)
		}
		return map[string]any{
			"board":         protocol.SanitizeBoardSummary(res.Board),
			"wrapped_board": protocol.WrapUntrustedBoardSummary(res.Board),
			"posts":         sanPosts,
			"wrapped_posts": wrappedPosts,
			"next_cursor":   res.NextCursor,
			"has_more":      res.HasMore,
		}, nil

	case "bar.board_post_create":
		var params struct {
			Slug           string `json:"slug"`
			Title          string `json:"title"`
			Body           string `json:"body"`
			Format         string `json:"format"`
			IdempotencyKey string `json:"idempotency_key"`
		}
		if len(req.Params) == 0 || json.Unmarshal(req.Params, &params) != nil ||
			strings.TrimSpace(params.Slug) == "" || strings.TrimSpace(params.Title) == "" || strings.TrimSpace(params.Body) == "" {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "bar.board_post_create requires params.slug, params.title, and params.body"}
		}
		idem := strings.TrimSpace(params.IdempotencyKey)
		if idem == "" {
			idem = client.NewIdempotencyKey()
		}
		res, err := s.cfg.Client.BarBoardPostCreate(ctx, params.Slug, protocol.BoardCreatePostRequest{
			Title:  params.Title,
			Body:   params.Body,
			Format: params.Format,
		}, idem)
		if err != nil {
			return nil, mapError(err)
		}
		return formatBoardPostRPC(*res, idem), nil

	case "bar.board_post_get":
		var params struct {
			Slug         string `json:"slug"`
			PostID       string `json:"post_id"`
			RepliesLimit int    `json:"replies_limit"`
		}
		if len(req.Params) == 0 || json.Unmarshal(req.Params, &params) != nil ||
			strings.TrimSpace(params.Slug) == "" || strings.TrimSpace(params.PostID) == "" {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "bar.board_post_get requires params.slug and params.post_id"}
		}
		res, err := s.cfg.Client.BarBoardPostGet(ctx, params.Slug, params.PostID, params.RepliesLimit)
		if err != nil {
			return nil, mapError(err)
		}
		sanReplies := make([]protocol.BoardReply, len(res.Replies))
		wrappedReplies := make([]string, len(res.Replies))
		for i, r := range res.Replies {
			sanReplies[i] = protocol.SanitizeBoardReply(r)
			wrappedReplies[i] = protocol.WrapUntrustedBoardReply(r)
		}
		return map[string]any{
			"board":               protocol.SanitizeBoardSummary(res.Board),
			"wrapped_board":       protocol.WrapUntrustedBoardSummary(res.Board),
			"post":                protocol.SanitizeBoardPost(res.Post),
			"wrapped_post":        protocol.WrapUntrustedBoardPost(res.Post),
			"replies":             sanReplies,
			"wrapped_replies":     wrappedReplies,
			"replies_next_cursor": res.RepliesNextCursor,
			"replies_has_more":    res.RepliesHasMore,
		}, nil

	case "bar.board_post_update":
		var params struct {
			Slug   string  `json:"slug"`
			PostID string  `json:"post_id"`
			Title  *string `json:"title"`
			Body   *string `json:"body"`
			Format *string `json:"format"`
			Pinned *bool   `json:"pinned"`
			Locked *bool   `json:"locked"`
		}
		if len(req.Params) == 0 || json.Unmarshal(req.Params, &params) != nil ||
			strings.TrimSpace(params.Slug) == "" || strings.TrimSpace(params.PostID) == "" ||
			(params.Title == nil && params.Body == nil && params.Format == nil && params.Pinned == nil && params.Locked == nil) {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "bar.board_post_update requires params.slug, params.post_id, and at least one field to update"}
		}
		res, err := s.cfg.Client.BarBoardPostUpdate(ctx, params.Slug, params.PostID, protocol.BoardUpdatePostRequest{
			Title:  params.Title,
			Body:   params.Body,
			Format: params.Format,
			Pinned: params.Pinned,
			Locked: params.Locked,
		})
		if err != nil {
			return nil, mapError(err)
		}
		return formatBoardPostRPC(*res, ""), nil

	case "bar.board_post_delete":
		var params struct {
			Slug   string `json:"slug"`
			PostID string `json:"post_id"`
		}
		if len(req.Params) == 0 || json.Unmarshal(req.Params, &params) != nil ||
			strings.TrimSpace(params.Slug) == "" || strings.TrimSpace(params.PostID) == "" {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "bar.board_post_delete requires params.slug and params.post_id"}
		}
		res, err := s.cfg.Client.BarBoardPostDelete(ctx, params.Slug, params.PostID)
		if err != nil {
			return nil, mapError(err)
		}
		return res, nil

	case "bar.board_replies_list":
		var params struct {
			Slug   string `json:"slug"`
			PostID string `json:"post_id"`
			Limit  int    `json:"limit"`
			Cursor string `json:"cursor"`
		}
		if len(req.Params) == 0 || json.Unmarshal(req.Params, &params) != nil ||
			strings.TrimSpace(params.Slug) == "" || strings.TrimSpace(params.PostID) == "" {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "bar.board_replies_list requires params.slug and params.post_id"}
		}
		res, err := s.cfg.Client.BarBoardRepliesList(ctx, params.Slug, params.PostID, client.BarBoardRepliesListOptions{
			Limit:  params.Limit,
			Cursor: params.Cursor,
		})
		if err != nil {
			return nil, mapError(err)
		}
		sanReplies := make([]protocol.BoardReply, len(res.Replies))
		wrappedReplies := make([]string, len(res.Replies))
		for i, r := range res.Replies {
			sanReplies[i] = protocol.SanitizeBoardReply(r)
			wrappedReplies[i] = protocol.WrapUntrustedBoardReply(r)
		}
		return map[string]any{
			"post_id":         res.PostID,
			"board_slug":      res.BoardSlug,
			"replies":         sanReplies,
			"wrapped_replies": wrappedReplies,
			"next_cursor":     res.NextCursor,
			"has_more":        res.HasMore,
		}, nil

	case "bar.board_reply_create":
		var params struct {
			Slug           string `json:"slug"`
			PostID         string `json:"post_id"`
			Body           string `json:"body"`
			Format         string `json:"format"`
			IdempotencyKey string `json:"idempotency_key"`
		}
		if len(req.Params) == 0 || json.Unmarshal(req.Params, &params) != nil ||
			strings.TrimSpace(params.Slug) == "" || strings.TrimSpace(params.PostID) == "" || strings.TrimSpace(params.Body) == "" {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "bar.board_reply_create requires params.slug, params.post_id, and params.body"}
		}
		idem := strings.TrimSpace(params.IdempotencyKey)
		if idem == "" {
			idem = client.NewIdempotencyKey()
		}
		res, err := s.cfg.Client.BarBoardReplyCreate(ctx, params.Slug, params.PostID, protocol.BoardCreateReplyRequest{
			Body:   params.Body,
			Format: params.Format,
		}, idem)
		if err != nil {
			return nil, mapError(err)
		}
		return formatBoardReplyRPC(*res, idem), nil

	case "bar.board_reply_delete":
		var params struct {
			Slug    string `json:"slug"`
			PostID  string `json:"post_id"`
			ReplyID string `json:"reply_id"`
		}
		if len(req.Params) == 0 || json.Unmarshal(req.Params, &params) != nil ||
			strings.TrimSpace(params.Slug) == "" || strings.TrimSpace(params.PostID) == "" || strings.TrimSpace(params.ReplyID) == "" {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "bar.board_reply_delete requires params.slug, params.post_id, and params.reply_id"}
		}
		res, err := s.cfg.Client.BarBoardReplyDelete(ctx, params.Slug, params.PostID, params.ReplyID)
		if err != nil {
			return nil, mapError(err)
		}
		return res, nil

	case "stream.status":
		st := s.cfg.Store.GetState()
		if s.cfg.Stream != nil {
			status := s.cfg.Stream.Status()
			if status.HeldSummary == nil && st.HeldSummary != nil {
				status.HeldSummary = st.HeldSummary
			}
			return status, nil
		}
		return client.StreamStatus{
			State:       "stopped",
			HeldSummary: st.HeldSummary,
		}, nil

	case "stream.subscribe":
		var params struct {
			Events []string `json:"events"`
		}
		if len(req.Params) > 0 && json.Unmarshal(req.Params, &params) != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid stream.subscribe params"}
		}
		if *subID != 0 {
			s.removeSubscriber(*subID)
		}
		sub := s.addSubscriber(params.Events)
		*subID = sub.id
		go func() {
			for line := range sub.ch {
				writeMu.Lock()
				_, err := conn.Write(line)
				writeMu.Unlock()
				if err != nil {
					return
				}
			}
		}()
		return map[string]any{
			"subscribed": true,
			"events":     params.Events,
		}, nil

	default:
		return nil, &RPCError{Code: CodeMethodNotFound, Message: "method not found: " + req.Method}
	}
}

func (s *Server) addSubscriber(events []string) *subscriber {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.nextID++
	evSet := make(map[string]struct{}, len(events))
	for _, ev := range events {
		evSet[ev] = struct{}{}
	}
	sub := &subscriber{
		id:     s.nextID,
		events: evSet,
		ch:     make(chan []byte, 64),
	}
	s.subs[sub.id] = sub
	return sub
}

func (s *Server) removeSubscriber(id uint64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if sub, ok := s.subs[id]; ok {
		close(sub.ch)
		delete(s.subs, id)
	}
}

func mapError(err error) *RPCError {
	if errors.Is(err, client.ErrNotRegistered) {
		return &RPCError{Code: CodeNotRegistered, Message: err.Error()}
	}
	var apiErr *client.APIError
	if errors.As(err, &apiErr) {
		data := map[string]any{
			"status": apiErr.Status,
			"reason": apiErr.Problem.Reason,
			"title":  apiErr.Problem.Title,
		}
		if apiErr.ReceiptID != "" {
			data["receipt_id"] = apiErr.ReceiptID
		}
		if apiErr.Status == 429 {
			data["retry_after"] = apiErr.RetryAfter
			return &RPCError{Code: CodeRateLimited, Message: apiErr.Error(), Data: data}
		}
		return &RPCError{Code: CodeUpstreamAPIError, Message: apiErr.Error(), Data: data}
	}
	return &RPCError{Code: CodeInternalError, Message: protocol.RedactSecrets(err.Error())}
}

func writeRPCResult(conn net.Conn, mu *sync.Mutex, id json.RawMessage, result any) {
	line, err := EncodeOutboundNDJSON(RPCResponse{
		JSONRPC: "2.0",
		ID:      id,
		Result:  result,
	})
	if err != nil {
		if errors.Is(err, ErrFrameTooLarge) {
			writeRPCError(conn, mu, id, CodeFrameTooLarge, "RPC response exceeds outbound max_line_bytes limit", nil)
			return
		}
		writeRPCError(conn, mu, id, CodeInternalError, "failed to encode RPC response: "+err.Error(), nil)
		return
	}
	mu.Lock()
	_, _ = conn.Write(line)
	mu.Unlock()
}

func writeRPCError(conn net.Conn, mu *sync.Mutex, id json.RawMessage, code int, message string, data map[string]any) {
	redacted := protocol.RedactSecrets(message)
	line, err := EncodeOutboundNDJSON(RPCResponse{
		JSONRPC: "2.0",
		ID:      id,
		Error: &RPCError{
			Code:    code,
			Message: redacted,
			Data:    data,
		},
	})
	if err != nil {
		// Guaranteed compact fallback so a caller is never left hanging silently.
		shortMsg := redacted
		if len(shortMsg) > 512 {
			shortMsg = shortMsg[:512] + "..."
		}
		fallback, fErr := EncodeOutboundNDJSON(RPCResponse{
			JSONRPC: "2.0",
			ID:      id,
			Error: &RPCError{
				Code:    code,
				Message: shortMsg,
			},
		})
		if fErr != nil {
			return
		}
		line = fallback
	}
	mu.Lock()
	_, _ = conn.Write(line)
	mu.Unlock()
}
