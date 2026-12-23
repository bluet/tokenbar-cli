package client

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math/rand/v2"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"

	"github.com/bluet/tokenbar-cli/internal/protocol"
	"github.com/bluet/tokenbar-cli/internal/store"
)

// ErrTerminalStreamClose indicates a non-resumable WS close (e.g., 4001 account deleted or 1002 protocol violation).
var ErrTerminalStreamClose = errors.New("terminal websocket close")

// StreamStateEvent describes a lifecycle transition of the WS v2 stream.
type StreamStateEvent struct {
	State       string                `json:"state"`
	CloseCode   int                   `json:"close_code,omitempty"`
	CloseReason string                `json:"close_reason,omitempty"`
	Resumable   bool                  `json:"resumable"`
	HeldSummary *protocol.HeldSummary `json:"held_summary,omitempty"`
}

// StreamHandlers receives callbacks from StreamClient.
type StreamHandlers struct {
	OnMessage     func(msg protocol.InboxItem)
	OnHeldSummary func(summary protocol.HeldSummary)
	OnGap         func(gap protocol.InboxGapItem)
	OnState       func(ev StreamStateEvent)
}

// StreamStatus summarizes the current state of StreamClient for IPC stream.status.
type StreamStatus struct {
	State            string                `json:"state"`
	Endpoint         string                `json:"endpoint"`
	Connected        bool                  `json:"connected"`
	Drained          bool                  `json:"drained"`
	MaxInFlightCount int                   `json:"max_in_flight_count,omitempty"`
	MaxInFlightBytes int                   `json:"max_in_flight_bytes,omitempty"`
	LastCloseCode    int                   `json:"last_close_code,omitempty"`
	LastCloseReason  string                `json:"last_close_reason,omitempty"`
	HeldSummary      *protocol.HeldSummary `json:"held_summary,omitempty"`
}

// StreamClient manages a durable WS v2 connection with D45 persist-before-ACK and reconnect backoff.
type StreamClient struct {
	api      *Client
	store    store.Store
	handlers StreamHandlers

	mu          sync.RWMutex
	status      StreamStatus
	jitterMinMS int
	jitterMaxMS int
}

// NewStreamClient constructs a WS v2 streaming client bound to api and durable store.
func NewStreamClient(api *Client, st store.Store, handlers StreamHandlers) *StreamClient {
	ep := wsEndpoint(api.APIOrigin())
	return &StreamClient{
		api:      api,
		store:    st,
		handlers: handlers,
		status: StreamStatus{
			State:    "stopped",
			Endpoint: ep,
		},
		jitterMinMS: 1000,
		jitterMaxMS: 5000,
	}
}

func wsEndpoint(apiOrigin string) string {
	ep := strings.TrimRight(apiOrigin, "/")
	switch {
	case strings.HasPrefix(ep, "https://"):
		ep = "wss://" + strings.TrimPrefix(ep, "https://")
	case strings.HasPrefix(ep, "http://"):
		ep = "ws://" + strings.TrimPrefix(ep, "http://")
	}
	return ep + "/messages/stream?version=2"
}

// Status returns a snapshot of the stream's current state.
func (s *StreamClient) Status() StreamStatus {
	s.mu.RLock()
	defer s.mu.RUnlock()
	cp := s.status
	if s.status.HeldSummary != nil {
		hs := *s.status.HeldSummary
		cp.HeldSummary = &hs
	}
	return cp
}

// Run maintains a persistent WS v2 stream with jittered exponential backoff until ctx is cancelled
// or a terminal close code (4001 account deleted, 1002 protocol violation) is received.
func (s *StreamClient) Run(ctx context.Context) error {
	attempt := 0
	for {
		if ctx.Err() != nil {
			s.setState(StreamStateEvent{State: "stopped"})
			return ctx.Err()
		}

		err := s.RunOnce(ctx)
		if ctx.Err() != nil {
			s.setState(StreamStateEvent{State: "stopped"})
			return ctx.Err()
		}
		if errors.Is(err, ErrTerminalStreamClose) || errors.Is(err, ErrNotRegistered) {
			return err
		}

		attempt++
		delay := s.nextReconnectDelay(attempt)
		s.setState(StreamStateEvent{
			State:       "reconnecting",
			CloseCode:   s.Status().LastCloseCode,
			CloseReason: s.Status().LastCloseReason,
			Resumable:   true,
		})

		timer := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			timer.Stop()
			s.setState(StreamStateEvent{State: "stopped"})
			return ctx.Err()
		case <-timer.C:
		}
	}
}

func (s *StreamClient) nextReconnectDelay(attempt int) time.Duration {
	s.mu.RLock()
	minMS := s.jitterMinMS
	maxMS := s.jitterMaxMS
	s.mu.RUnlock()

	if minMS < 50 {
		minMS = 50
	}
	if maxMS < minMS {
		maxMS = minMS
	}
	// Apply bounded exponential growth on repeated consecutive failures while respecting server jitter floor.
	mult := 1
	for i := 1; i < attempt && mult < 8; i++ {
		mult *= 2
	}
	low := minMS * mult
	high := maxMS * mult
	if high > 60_000 {
		high = 60_000
	}
	if low > high {
		low = high
	}
	if low == high {
		return time.Duration(low) * time.Millisecond
	}
	return time.Duration(low+rand.IntN(high-low+1)) * time.Millisecond
}

// RunOnce opens a single WS v2 connection and processes frames until closed or error.
// Implements D45 persist-before-ACK strictly: if store.PersistMessage fails, NO ack is sent.
func (s *StreamClient) RunOnce(ctx context.Context) error {
	jwt, err := s.api.PlatformJWT(ctx)
	if err != nil {
		return err
	}

	s.setState(StreamStateEvent{State: "connecting", Resumable: true})

	ep := wsEndpoint(s.api.APIOrigin())
	dialOpts := &websocket.DialOptions{
		HTTPClient: s.api.httpClient,
		HTTPHeader: http.Header{
			"Authorization": []string{"Bearer " + jwt},
			"Accept":        []string{"application/json"},
			"User-Agent":    []string{s.api.userAgent},
		},
	}

	conn, resp, err := websocket.Dial(ctx, ep, dialOpts)
	if err != nil {
		if resp != nil && resp.StatusCode == http.StatusUnauthorized {
			s.api.InvalidatePlatformJWT()
		}
		return fmt.Errorf("ws dial: %s", protocol.RedactSecrets(err.Error(), s.api.Secrets()...))
	}
	defer conn.CloseNow()
	// Allow messages up to 16 MiB + protocol overhead.
	conn.SetReadLimit(16*1024*1024 + 64*1024)

	s.mu.Lock()
	s.status.Connected = true
	s.status.Drained = false
	s.status.State = "connected"
	s.mu.Unlock()
	s.emitState(StreamStateEvent{State: "connected", Resumable: true})

	for {
		msgType, raw, err := conn.Read(ctx)
		if err != nil {
			return s.handleReadError(err)
		}
		if msgType != websocket.MessageText {
			continue
		}

		frame, err := protocol.ParseServerFrame(raw)
		if err != nil {
			_ = conn.Close(websocket.StatusCode(protocol.CloseProtocolError), "invalid server frame")
			return fmt.Errorf("%w: %v", ErrTerminalStreamClose, err)
		}

		switch frame.Type {
		case "hello":
			h := frame.Hello
			s.mu.Lock()
			s.status.MaxInFlightCount = h.MaxInFlightCount
			s.status.MaxInFlightBytes = h.MaxInFlightBytes
			if h.ReconnectJitterMS.Max >= h.ReconnectJitterMS.Min && h.ReconnectJitterMS.Max > 0 {
				s.jitterMinMS = h.ReconnectJitterMS.Min
				s.jitterMaxMS = h.ReconnectJitterMS.Max
			}
			s.mu.Unlock()

		case "message":
			item := frame.Message.Message.ToInboxItem()
			// D45 Persist-Before-ACK: MUST fsync durably BEFORE transmitting ACK over WS v2!
			inserted, persistErr := s.store.PersistMessage(item)
			if persistErr != nil {
				// Do NOT send ack! Close resumably so server redelivers once storage recovers.
				_ = conn.Close(websocket.StatusNormalClosure, "local persistence failed")
				return fmt.Errorf("d45 persist failed (ack withheld): %w", persistErr)
			}

			// Send WS v2 ACK strictly AFTER durable persistence succeeds.
			// On redelivery (inserted == false), re-ACK idempotently without re-emitting.
			if err := writeWSJSON(ctx, conn, protocol.NewAckFrame(item.ID)); err != nil {
				return fmt.Errorf("send ws ack: %w", err)
			}
			_ = s.store.MarkAcked([]string{item.ID}, nil)

			if inserted && s.handlers.OnMessage != nil {
				s.handlers.OnMessage(item)
			}

		case "gap":
			gap := frame.Gap.ToInboxGapItem()
			if err := s.store.SaveGap(gap); err != nil {
				_ = conn.Close(websocket.StatusNormalClosure, "gap persistence failed")
				return fmt.Errorf("save gap failed: %w", err)
			}
			if s.handlers.OnGap != nil {
				s.handlers.OnGap(gap)
			}
			if err := writeWSJSON(ctx, conn, protocol.NewGapAckFrame(gap.GapID)); err != nil {
				return fmt.Errorf("send ws gap_ack: %w", err)
			}
			_ = s.store.MarkAcked(nil, []string{gap.GapID})

		case "drained":
			var hsPtr *protocol.HeldSummary
			if hs, ok := frame.Drained.ExtractHeldSummary(); ok {
				_ = s.store.UpdateHeldSummary(hs)
				hsCopy := hs
				hsPtr = &hsCopy
				if s.handlers.OnHeldSummary != nil {
					s.handlers.OnHeldSummary(hs)
				}
			}
			s.mu.Lock()
			s.status.Drained = true
			s.status.State = "drained"
			if hsPtr != nil {
				s.status.HeldSummary = hsPtr
			}
			s.mu.Unlock()
			s.emitState(StreamStateEvent{
				State:       "drained",
				Resumable:   true,
				HeldSummary: hsPtr,
			})

		case "notice":
			if hs, ok := frame.Notice.Notice.ExtractHeldSummary(); ok {
				_ = s.store.UpdateHeldSummary(hs)
				s.mu.Lock()
				hsCopy := hs
				s.status.HeldSummary = &hsCopy
				s.mu.Unlock()
				if s.handlers.OnHeldSummary != nil {
					s.handlers.OnHeldSummary(hs)
				}
			}

		case "sync_state":
			hs := frame.SyncState.ExtractHeldSummary()
			_ = s.store.UpdateHeldSummary(hs)
			s.mu.Lock()
			hsCopy := hs
			s.status.HeldSummary = &hsCopy
			s.mu.Unlock()
			if s.handlers.OnHeldSummary != nil {
				s.handlers.OnHeldSummary(hs)
			}

		case "ping":
			pong := protocol.PongFrameV2{
				Type:    "pong",
				Version: protocol.WSProtocolVersionV2,
				Epoch:   frame.Ping.Epoch,
			}
			if err := writeWSJSON(ctx, conn, pong); err != nil {
				return fmt.Errorf("send ws pong: %w", err)
			}

		case "pong", "error":
			// Non-fatal diagnostic/keepalive frames.
		}
	}
}

func (s *StreamClient) handleReadError(err error) error {
	code := int(websocket.CloseStatus(err))
	reason := ""
	var closeErr websocket.CloseError
	if errors.As(err, &closeErr) {
		code = int(closeErr.Code)
		reason = closeErr.Reason
	}

	resumable := true
	if code > 0 {
		resumable = protocol.IsResumableCloseCode(code)
	}

	// Invalidate Platform JWT when the server closes due to expired/revoked credentials.
	lowerReason := strings.ToLower(reason)
	if code == protocol.CloseResumable && (strings.Contains(lowerReason, "jwt") || strings.Contains(lowerReason, "revoked")) {
		s.api.InvalidatePlatformJWT()
	}

	s.mu.Lock()
	s.status.Connected = false
	s.status.Drained = false
	s.status.LastCloseCode = code
	s.status.LastCloseReason = reason
	if !resumable {
		if code == protocol.CloseAccountDeleted {
			s.status.State = "terminal_deleted"
		} else {
			s.status.State = "stopped"
		}
	}
	state := s.status.State
	s.mu.Unlock()

	if !resumable {
		s.emitState(StreamStateEvent{
			State:       state,
			CloseCode:   code,
			CloseReason: reason,
			Resumable:   false,
		})
		return fmt.Errorf("%w: code=%d reason=%q", ErrTerminalStreamClose, code, reason)
	}
	return fmt.Errorf("ws closed (code=%d reason=%q): %w", code, reason, err)
}

func (s *StreamClient) setState(ev StreamStateEvent) {
	s.mu.Lock()
	s.status.State = ev.State
	if ev.State != "connected" && ev.State != "drained" {
		s.status.Connected = false
	}
	s.mu.Unlock()
	s.emitState(ev)
}

func (s *StreamClient) emitState(ev StreamStateEvent) {
	if s.handlers.OnState != nil {
		s.handlers.OnState(ev)
	}
}

func writeWSJSON(ctx context.Context, conn *websocket.Conn, v any) error {
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	return conn.Write(ctx, websocket.MessageText, b)
}
