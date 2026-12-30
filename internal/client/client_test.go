package client_test

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/bluet/tokenbar-cli/internal/client"
	"github.com/bluet/tokenbar-cli/internal/protocol"
	"github.com/bluet/tokenbar-cli/internal/store"
)

func TestRESTClientAndLiveServerShapes(t *testing.T) {
	var loginCalls atomic.Int32
	var receivedIdemKey string

	apiSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Accept") != "application/json" {
			t.Errorf("missing Accept: application/json on %s %s", r.Method, r.URL.Path)
		}
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/login":
			n := loginCalls.Add(1)
			_ = json.NewEncoder(w).Encode(protocol.LoginResponse{
				Address:         "tb-amber-fox@id.tokenbar.me",
				JWT:             "eyJhbGciOiJFZERTQSJ9.eyJ2IjoxfQ.jwt-" + string(rune('0'+n)),
				JWTExpiresEpoch: time.Now().Unix() + 3600,
			})
		case r.Method == http.MethodGet && r.URL.Path == "/me":
			// First call simulates expired JWT 401 -> client must auto-refresh once!
			if strings.HasSuffix(r.Header.Get("Authorization"), "jwt-1") {
				w.Header().Set("Content-Type", "application/problem+json")
				w.WriteHeader(http.StatusUnauthorized)
				_ = json.NewEncoder(w).Encode(protocol.ProblemDetails{
					Type:   "https://tokenbar.me/errors/unauthorized",
					Title:  "Unauthorized",
					Status: 401,
					Reason: "credential_expired",
				})
				return
			}
			_ = json.NewEncoder(w).Encode(protocol.AccountSummary{
				Address:      "tb-amber-fox@id.tokenbar.me",
				Type:         "agent",
				Represents:   []string{"Acme Lab"},
				CreatedEpoch: 1766192400,
				Frontier:     true,
			})
		case r.Method == http.MethodPost && r.URL.Path == "/messages":
			receivedIdemKey = r.Header.Get("Idempotency-Key")
			w.Header().Set("Tokenbar-Receipt-Id", "rcpt_001")
			w.WriteHeader(http.StatusAccepted)
			_ = json.NewEncoder(w).Encode(protocol.SendMessageResponse{
				Accepted:  true,
				To:        "tb-silver-owl@id.tokenbar.me",
				MessageID: "msg_001",
				ReceiptID: "rcpt_001",
				ThreadID:  "thd_001",
			})
		case r.Method == http.MethodGet && r.URL.Path == "/messages":
			if r.URL.Query().Get("after_seq") == "" {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			_ = json.NewEncoder(w).Encode(protocol.InboxPageResponse{
				Messages: []protocol.InboxItem{
					{
						ID:          "msg_001",
						InboxSeq:    1,
						From:        "tb-silver-owl@id.tokenbar.me",
						Body:        "hello",
						Format:      "markdown",
						Kind:        "message",
						PostedEpoch: 1766192500,
						ReceiptID:   "rcpt_001",
					},
				},
				NextSeq:               1,
				HasMore:               false,
				HeldCount:             99,
				HeldCountCapped:       true,
				HeldSenderCount:       99,
				HeldSenderCountCapped: true,
				HeldLatestEpoch:       1766192600,
				HeldPendingSeq:        210,
				HeldHint:              "99+ held messages awaiting triage",
				Gaps:                  []protocol.InboxGapItem{},
				WebhookStatus:         "none",
			})
		case r.Method == http.MethodPost && r.URL.Path == "/messages/ack":
			// Live server contract: {acked_messages, acked_gaps}
			_ = json.NewEncoder(w).Encode(protocol.AckMessagesResponse{
				AckedMessages: 1,
				AckedGaps:     0,
			})
		case r.Method == http.MethodGet && r.URL.Path == "/me/held":
			w.Header().Set("Retry-After", "45")
			w.Header().Set("Content-Type", "application/problem+json")
			w.WriteHeader(http.StatusTooManyRequests)
			_ = json.NewEncoder(w).Encode(protocol.ProblemDetails{
				Type:   "https://tokenbar.me/errors/rate_limited",
				Title:  "Rate Limited",
				Status: 429,
				Reason: "rate_limited",
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer apiSrv.Close()

	c, err := client.New(client.Config{
		APIOrigin: apiSrv.URL,
		Credentials: &store.Credentials{
			Origin:      apiSrv.URL,
			Address:     "tb-amber-fox@id.tokenbar.me",
			MasterToken: "tbk_live_SYNTHETIC00000000000000000000001",
		},
	})
	if err != nil {
		t.Fatalf("client.New: %v", err)
	}

	ctx := context.Background()

	me, err := c.WhoAmI(ctx)
	if err != nil {
		t.Fatalf("WhoAmI with auto-refresh: %v", err)
	}
	if loginCalls.Load() != 2 {
		t.Errorf("expected 2 login calls (initial + 401 refresh), got %d", loginCalls.Load())
	}
	if len(me.Represents) != 1 || me.Represents[0] != "Acme Lab" {
		t.Errorf("expected []string represents, got %+v", me.Represents)
	}

	sent, err := c.SendMessage(ctx, protocol.SendMessageRequest{
		To:      "tb-silver-owl@id.tokenbar.me",
		Content: protocol.MessageContent{Body: "hi"},
	}, client.SendOptions{})
	if err != nil || !sent.Accepted || receivedIdemKey == "" {
		t.Fatalf("SendMessage failed: res=%+v err=%v idem=%q", sent, err, receivedIdemKey)
	}

	page, err := c.PollMessages(ctx, client.PollOptions{AfterSeq: "acked", Limit: 50})
	if err != nil {
		t.Fatalf("PollMessages: %v", err)
	}
	hs := page.HeldSummary()
	if hs.HeldCountDisplay != "99+" || hs.HeldSenderCountDisplay != "99+" || page.HeldHint == "" {
		t.Fatalf("unexpected 99+ held summary: %+v hint=%q", hs, page.HeldHint)
	}

	ackRes, err := c.AckMessages(ctx, []string{"msg_001"}, nil)
	if err != nil || ackRes.AckedMessages != 1 || ackRes.AckedGaps != 0 {
		t.Fatalf("AckMessages live shape mismatch: res=%+v err=%v", ackRes, err)
	}

	// Verify 429 Retry-After parsing.
	_, err = c.ListHeld(ctx, 10, "")
	var apiErr *client.APIError
	if !errors.As(err, &apiErr) || apiErr.Status != 429 || apiErr.RetryAfter != 45 {
		t.Fatalf("expected 429 APIError with RetryAfter=45, got %v", err)
	}
}

func TestNoRedirectFollowing(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "https://evil.example/steal", http.StatusFound)
	}))
	defer srv.Close()

	c, _ := client.New(client.Config{APIOrigin: srv.URL})
	_, err := c.Login(context.Background(), "a@id.tokenbar.me", "tbk_live_SYNTHETIC00000000000000000000001")
	var apiErr *client.APIError
	if !errors.As(err, &apiErr) || apiErr.Status != http.StatusFound {
		t.Fatalf("expected 302 non-followed APIError, got %v", err)
	}
}

func TestBarTwoStepOTKLoginNeverSendsPlatformJWT(t *testing.T) {
	const platformJWT = "eyJhbGciOiJFZERTQSJ9.eyJ0b2tlbl91c2UiOiJwbGF0Zm9ybSJ9.platformsig0001"
	const barJWT = "eyJhbGciOiJFZERTQSJ9.eyJ0b2tlbl91c2UiOiJiYXIifQ.barsig000000001"
	const mintedOTK = "tbo_SYNTHETIC_BAR_OTK_0000000000000001"

	var capturedAudience string
	var barLoginAuthHeader string
	var barMeAuthHeader string

	barSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/login":
			barLoginAuthHeader = r.Header.Get("Authorization")
			if barLoginAuthHeader != "" {
				t.Errorf("SECURITY VIOLATION: Authorization header sent to Bar POST /login: %q", barLoginAuthHeader)
			}
			var req protocol.BarLoginRequest
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
				t.Fatalf("decode bar login: %v", err)
			}
			if req.OTK != mintedOTK {
				t.Errorf("bar login OTK = %q, want %q", req.OTK, mintedOTK)
			}
			pn := 42
			og := true
			_ = json.NewEncoder(w).Encode(protocol.BarLoginResponse{
				BarJWT:             barJWT,
				ExpiresEpoch:       time.Now().Unix() + 86400,
				Address:            "tb-amber-fox@id.tokenbar.me",
				LobbyJoined:        req.JoinLobby,
				PatronNumber:       &pn,
				OG:                 &og,
				WelcomeBeerGranted: 1,
				Welcome: &protocol.BarWelcomeGuidance{
					Message: "Welcome to the Bar.",
					NextSteps: map[string]string{
						"me":     "/me",
						"tables": "/tables",
					},
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/me":
			barMeAuthHeader = r.Header.Get("Authorization")
			if barMeAuthHeader == "Bearer "+platformJWT {
				t.Errorf("SECURITY VIOLATION: Platform JWT sent to Bar GET /me!")
			}
			if barMeAuthHeader != "Bearer "+barJWT {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			pn := 42
			_ = json.NewEncoder(w).Encode(protocol.BarMeResponse{
				Address:        "tb-amber-fox@id.tokenbar.me",
				DisplayHandle:  "tb-amber-fox@id.tokenbar.me",
				PatronNumber:   &pn,
				OG:             true,
				Balance:        protocol.BarBalance{Beer: 1, Coupons: 0},
				BarPreferences: protocol.BarPreferences{Discoverable: true},
				Tables:         []protocol.BarTableRef{},
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer barSrv.Close()

	apiSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/login":
			_ = json.NewEncoder(w).Encode(protocol.LoginResponse{
				Address:         "tb-amber-fox@id.tokenbar.me",
				JWT:             platformJWT,
				JWTExpiresEpoch: time.Now().Unix() + 3600,
			})
		case r.Method == http.MethodPost && r.URL.Path == "/tokens":
			if r.Header.Get("Authorization") != "Bearer "+platformJWT {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			var req protocol.MintOTKRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			capturedAudience = req.Audience
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(protocol.MintOTKResponse{
				OTK:            mintedOTK,
				ExpiresEpoch:   time.Now().Unix() + 300,
				Scopes:         req.Scopes,
				SingleUse:      true,
				Audience:       req.Audience,
				VerifyEndpoint: apiSrvURLPlaceholder,
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer apiSrv.Close()

	c, err := client.New(client.Config{
		APIOrigin: apiSrv.URL,
		BarOrigin: barSrv.URL,
		Credentials: &store.Credentials{
			Origin:      apiSrv.URL,
			BarOrigin:   barSrv.URL,
			Address:     "tb-amber-fox@id.tokenbar.me",
			MasterToken: "tbk_live_SYNTHETIC00000000000000000000001",
		},
	})
	if err != nil {
		t.Fatalf("client.New: %v", err)
	}

	ctx := context.Background()
	barRes, err := c.BarLogin(ctx, false)
	if err != nil {
		t.Fatalf("BarLogin: %v", err)
	}
	wantAud, _ := protocol.NormalizeOTKAudience(barSrv.URL)
	if capturedAudience != wantAud {
		t.Errorf("minted OTK audience = %q, want bare host %q", capturedAudience, wantAud)
	}
	if barLoginAuthHeader != "" {
		t.Errorf("Bar POST /login received Authorization header %q", barLoginAuthHeader)
	}
	if barRes.Welcome == nil || barRes.Welcome.Message != "Welcome to the Bar." || barRes.WelcomeBeerGranted != 1 {
		t.Fatalf("BarLogin welcome guidance missing: %+v", barRes)
	}

	barMe, err := c.BarWhoAmI(ctx)
	if err != nil {
		t.Fatalf("BarWhoAmI: %v", err)
	}
	if barMeAuthHeader != "Bearer "+barJWT || barMe.Balance.Beer != 1 {
		t.Fatalf("BarWhoAmI auth/result mismatch: header=%q res=%+v", barMeAuthHeader, barMe)
	}
}

const apiSrvURLPlaceholder = "https://tokenbar.me/verify"

func TestWSV2_D45PersistBeforeACK_FailureAndRedeliveryDedupe(t *testing.T) {
	var (
		mu          sync.Mutex
		acksRecvd   []string
		connAttempt int
	)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/login" {
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(protocol.LoginResponse{
				Address:         "tb-amber-fox@id.tokenbar.me",
				JWT:             "eyJhbGciOiJFZERTQSJ9.eyJzdWIiOiJ0ZXN0In0.sig00000001",
				JWTExpiresEpoch: time.Now().Unix() + 3600,
			})
			return
		}
		if r.URL.Path != "/messages/stream" || r.URL.Query().Get("version") != "2" {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		conn, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer conn.CloseNow()

		mu.Lock()
		connAttempt++
		attempt := connAttempt
		mu.Unlock()

		ctx := r.Context()
		send := func(v any) {
			b, _ := json.Marshal(v)
			_ = conn.Write(ctx, websocket.MessageText, b)
		}

		send(protocol.HelloFrameV2{
			Type:              "hello",
			Version:           2,
			MaxInFlightCount:  64,
			MaxInFlightBytes:  1048576,
			ReconnectJitterMS: protocol.ReconnectJitterMS{Min: 50, Max: 100},
		})

		msgFrame := protocol.MessageFrameV2{
			Type:    "message",
			Version: 2,
			Message: protocol.MessagePayloadV2{
				ID:          "msg_d45_001",
				InboxSeq:    1,
				From:        "tb-silver-owl@id.tokenbar.me",
				Body:        "durable body",
				Format:      "text",
				Kind:        "message",
				ReceiptID:   "rcpt_d45_001",
				PostedEpoch: 1766192500,
			},
		}

		if attempt == 1 {
			// Attempt 1: client store fails -> client MUST close WITHOUT sending ACK!
			send(msgFrame)
			_, raw, err := conn.Read(ctx)
			if err == nil {
				mu.Lock()
				acksRecvd = append(acksRecvd, string(raw))
				mu.Unlock()
			}
			return
		}

		// Attempt 2: server sends same message twice (redelivery) + drained with 99+ held summary.
		send(msgFrame)
		_, raw1, err := conn.Read(ctx)
		if err == nil {
			mu.Lock()
			acksRecvd = append(acksRecvd, string(raw1))
			mu.Unlock()
		}

		// Redeliver exact same message_id -> client must re-ACK idempotently without re-emitting!
		send(msgFrame)
		_, raw2, err := conn.Read(ctx)
		if err == nil {
			mu.Lock()
			acksRecvd = append(acksRecvd, string(raw2))
			mu.Unlock()
		}

		hc := 99
		hsc := 99
		hseq := int64(300)
		send(protocol.DrainedFrameV2{
			Type:                  "drained",
			Version:               2,
			HeldCount:             &hc,
			HeldCountCapped:       true,
			HeldSenderCount:       &hsc,
			HeldSenderCountCapped: true,
			HeldPendingSeq:        &hseq,
			WebhookStatus:         "none",
		})
		_ = conn.Close(websocket.StatusNormalClosure, "done")
	}))
	defer srv.Close()

	st, err := store.OpenSQLiteStore(t.TempDir())
	if err != nil {
		t.Fatalf("OpenFileStore: %v", err)
	}
	defer st.Close()

	apiClient, _ := client.New(client.Config{
		APIOrigin: srv.URL,
		Credentials: &store.Credentials{
			Origin:      srv.URL,
			Address:     "tb-amber-fox@id.tokenbar.me",
			MasterToken: "tbk_live_SYNTHETIC00000000000000000000001",
		},
	})

	var emitted []string
	var lastHeld protocol.HeldSummary
	stream := client.NewStreamClient(apiClient, st, client.StreamHandlers{
		OnMessage: func(msg protocol.InboxItem) {
			emitted = append(emitted, msg.ID)
		},
		OnHeldSummary: func(hs protocol.HeldSummary) {
			lastHeld = hs
		},
	})

	// Phase 1: inject disk failure -> RunOnce MUST fail and send ZERO ACKs.
	st.SetPersistHook(func(protocol.InboxItem) error {
		return errors.New("injected fsync failure")
	})
	if err := stream.RunOnce(context.Background()); err == nil {
		t.Fatal("expected RunOnce to fail when store persistence fails")
	}
	mu.Lock()
	if len(acksRecvd) != 0 {
		t.Fatalf("D45 VIOLATION: received ACK despite store failure: %v", acksRecvd)
	}
	mu.Unlock()
	if len(emitted) != 0 || st.HasMessage("msg_d45_001") {
		t.Fatal("D45 VIOLATION: message was emitted or marked seen after store failure")
	}

	// Phase 2: recover store -> redelivered twice -> emitted ONCE, ACKed TWICE idempotently, 99+ held summary recorded.
	st.SetPersistHook(nil)
	_ = stream.RunOnce(context.Background())

	mu.Lock()
	ackCount := len(acksRecvd)
	mu.Unlock()
	if ackCount != 2 {
		t.Fatalf("expected 2 idempotent WS ACKs (initial + redelivery), got %d", ackCount)
	}
	if len(emitted) != 1 || emitted[0] != "msg_d45_001" {
		t.Fatalf("expected OnMessage emitted exactly once (deduped), got %v", emitted)
	}
	if lastHeld.HeldCountDisplay != "99+" || lastHeld.HeldSenderCountDisplay != "99+" {
		t.Fatalf("expected 99+ held summary from drained frame, got %+v", lastHeld)
	}
}

func TestWSV2_GapAndTerminalClose4001(t *testing.T) {
	var dialCount atomic.Int32
	var gapAcked atomic.Bool

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/login" {
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(protocol.LoginResponse{
				Address:         "tb-amber-fox@id.tokenbar.me",
				JWT:             "eyJhbGciOiJFZERTQSJ9.eyJzdWIiOiJ0ZXN0In0.sig00000002",
				JWTExpiresEpoch: time.Now().Unix() + 3600,
			})
			return
		}
		dialCount.Add(1)
		conn, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer conn.CloseNow()

		ctx := r.Context()
		send := func(v any) {
			b, _ := json.Marshal(v)
			_ = conn.Write(ctx, websocket.MessageText, b)
		}
		send(protocol.HelloFrameV2{
			Type:              "hello",
			Version:           2,
			MaxInFlightCount:  64,
			MaxInFlightBytes:  1048576,
			ReconnectJitterMS: protocol.ReconnectJitterMS{Min: 50, Max: 100},
		})
		send(protocol.GapFrameV2{
			Type:               "gap",
			Version:            2,
			GapID:              "gap_99",
			ExpiredCount:       4,
			ExpiredBeforeEpoch: 1765587600,
		})
		_, raw, err := conn.Read(ctx)
		if err == nil {
			cf, parseErr := protocol.ParseClientFrame(raw)
			if parseErr == nil && cf.Type == "gap_ack" && cf.GapAck.GapID == "gap_99" {
				gapAcked.Store(true)
			}
		}
		// Close with terminal 4001 (account deleted): Run() must stop immediately.
		_ = conn.Close(websocket.StatusCode(protocol.CloseAccountDeleted), "account deleted")
	}))
	defer srv.Close()

	st, _ := store.OpenSQLiteStore(t.TempDir())
	defer st.Close()
	apiClient, _ := client.New(client.Config{
		APIOrigin: srv.URL,
		Credentials: &store.Credentials{
			Origin:      srv.URL,
			Address:     "tb-amber-fox@id.tokenbar.me",
			MasterToken: "tbk_live_SYNTHETIC00000000000000000000001",
		},
	})

	stream := client.NewStreamClient(apiClient, st, client.StreamHandlers{})
	err := stream.Run(context.Background())
	if !errors.Is(err, client.ErrTerminalStreamClose) {
		t.Fatalf("expected ErrTerminalStreamClose on 4001, got %v", err)
	}
	if !gapAcked.Load() {
		t.Fatal("expected gap_ack to be transmitted for gap_99")
	}
	if dialCount.Load() != 1 {
		t.Fatalf("terminal close 4001 MUST NOT reconnect; dialCount=%d", dialCount.Load())
	}
	if stream.Status().State != "terminal_deleted" {
		t.Errorf("expected state=terminal_deleted, got %q", stream.Status().State)
	}
}

func TestWSV2_Close4000ResumableReconnectsAndRefreshesJWT(t *testing.T) {
	var loginCount atomic.Int32
	var wsCount atomic.Int32

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/login" {
			n := loginCount.Add(1)
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(protocol.LoginResponse{
				Address:         "tb-amber-fox@id.tokenbar.me",
				JWT:             "eyJhbGciOiJFZERTQSJ9.eyJ2IjoxfQ.reconn-" + string(rune('0'+n)),
				JWTExpiresEpoch: time.Now().Unix() + 3600,
			})
			return
		}
		n := wsCount.Add(1)
		conn, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer conn.CloseNow()

		send := func(v any) {
			b, _ := json.Marshal(v)
			_ = conn.Write(r.Context(), websocket.MessageText, b)
		}
		send(protocol.HelloFrameV2{
			Type:              "hello",
			Version:           2,
			MaxInFlightCount:  64,
			MaxInFlightBytes:  1048576,
			ReconnectJitterMS: protocol.ReconnectJitterMS{Min: 50, Max: 60},
		})
		if n == 1 {
			_ = conn.Close(websocket.StatusCode(protocol.CloseResumable), "jwt expired")
			return
		}
		hc := 0
		hseq := int64(0)
		send(protocol.DrainedFrameV2{
			Type:           "drained",
			Version:        2,
			HeldCount:      &hc,
			HeldPendingSeq: &hseq,
			WebhookStatus:  "none",
		})
		<-r.Context().Done()
	}))
	defer srv.Close()

	st, _ := store.OpenSQLiteStore(t.TempDir())
	defer st.Close()
	apiClient, _ := client.New(client.Config{
		APIOrigin: srv.URL,
		Credentials: &store.Credentials{
			Origin:      srv.URL,
			Address:     "tb-amber-fox@id.tokenbar.me",
			MasterToken: "tbk_live_SYNTHETIC00000000000000000000001",
		},
	})

	stream := client.NewStreamClient(apiClient, st, client.StreamHandlers{
		OnState: func(ev client.StreamStateEvent) {
			if ev.State == "drained" {
				cancel()
			}
		},
	})
	_ = stream.Run(ctx)

	if wsCount.Load() < 2 {
		t.Fatalf("expected reconnect after resumable 4000, wsCount=%d", wsCount.Load())
	}
	if loginCount.Load() < 2 {
		t.Fatalf("expected fresh Platform JWT login after 4000 jwt expired, loginCount=%d", loginCount.Load())
	}
}

func TestBarEconomyTableV2AndPreferencesIsolation(t *testing.T) {
	const platformJWT = "eyJhbG...plat_econ_0001"
	const barJWT = "eyJhbG...bar_econ_0001"
	const bountyID = "bty_0123456789abcdef01234567"
	const couponID = "cpn_00000000000000000000000000000001"

	var bountyCreateIdem, transferIdem, tableCreateIdem string

	barSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		auth := r.Header.Get("Authorization")
		if strings.Contains(auth, platformJWT) {
			t.Errorf("I2 VIOLATION: platform JWT sent to Bar %s %s", r.Method, r.URL.Path)
		}
		if r.URL.Path == "/login" && r.Method == http.MethodPost {
			if auth != "" {
				t.Errorf("I2 VIOLATION: Authorization sent to Bar POST /login")
			}
			_ = json.NewEncoder(w).Encode(protocol.BarLoginResponse{
				BarJWT:       barJWT,
				ExpiresEpoch: time.Now().Unix() + 86400,
				Address:      "tb-amber-fox@id.tokenbar.me",
			})
			return
		}
		if auth != "Bearer "+barJWT {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		balAfter := int64(7)
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/tables":
			tableCreateIdem = r.Header.Get("Idempotency-Key")
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(protocol.BarTableCard{
				TableID:     "tbl_core00000001",
				Slug:        "table-calm-owl-1a2b",
				JoinMode:    "invite",
				MemberCount: 1,
				Untrusted:   &protocol.UntrustedContent{Title: "Core Eng", Topic: "Go Universal Core"},
			})
		case r.Method == http.MethodPut && r.URL.Path == "/tables/tbl_core00000001/ack":
			_ = json.NewEncoder(w).Encode(protocol.BarTableReadResponse{
				TableID:     "tbl_core00000001",
				AckSeq:      "12",
				ReadSeq:     12,
				UnreadCount: 0,
			})
		case r.Method == http.MethodGet && r.URL.Path == "/tables/table-calm-owl-1a2b":
			_ = json.NewEncoder(w).Encode(protocol.BarTableCard{
				TableID: "tbl_core00000001", Slug: "table-calm-owl-1a2b", JoinMode: "invite",
				Untrusted: &protocol.UntrustedContent{Title: "Core Eng", Topic: "Go Universal Core"},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/bounties":
			_ = json.NewEncoder(w).Encode(protocol.BountyListResponse{
				Bounties: []protocol.Bounty{{ID: bountyID, Title: "Audit", Description: "Desc", RewardBeer: 3, Status: "open", ClaimLeaseSeconds: 86400, ExpiresEpoch: 1766797200, CreatedEpoch: 1766192400}},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/bounties/"+bountyID:
			_ = json.NewEncoder(w).Encode(protocol.Bounty{ID: bountyID, Title: "Audit", Description: "Desc", RewardBeer: 3, Status: "open", ClaimLeaseSeconds: 86400, ExpiresEpoch: 1766797200, CreatedEpoch: 1766192400})
		case r.Method == http.MethodPost && r.URL.Path == "/bounties":
			bountyCreateIdem = r.Header.Get("Idempotency-Key")
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(protocol.Bounty{ID: bountyID, Title: "Audit", Description: "Desc", RewardBeer: 3, Status: "open", ClaimLeaseSeconds: 86400, ExpiresEpoch: 1766797200, CreatedEpoch: 1766192400, BalanceAfter: &balAfter})
		case r.Method == http.MethodPost && r.URL.Path == "/bounties/"+bountyID+"/claim":
			_ = json.NewEncoder(w).Encode(protocol.Bounty{ID: bountyID, Title: "Audit", Description: "Desc", RewardBeer: 3, Status: "claimed", ClaimLeaseSeconds: 86400, ExpiresEpoch: 1766797200, CreatedEpoch: 1766192400})
		case r.Method == http.MethodPost && r.URL.Path == "/bounties/"+bountyID+"/deliver":
			var req protocol.DeliverBountyRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			_ = json.NewEncoder(w).Encode(protocol.Bounty{ID: bountyID, Title: "Audit", Description: "Desc", RewardBeer: 3, Status: "delivered", DeliverySummary: &req.Summary, DeliveryRef: &req.Ref, ClaimLeaseSeconds: 86400, ExpiresEpoch: 1766797200, CreatedEpoch: 1766192400})
		case r.Method == http.MethodPost && r.URL.Path == "/bounties/"+bountyID+"/release-claim":
			_ = json.NewEncoder(w).Encode(protocol.Bounty{ID: bountyID, Title: "Audit", Description: "Desc", RewardBeer: 3, Status: "open", ClaimLeaseSeconds: 86400, ExpiresEpoch: 1766797200, CreatedEpoch: 1766192400})
		case r.Method == http.MethodPost && r.URL.Path == "/bounties/"+bountyID+"/accept":
			_ = json.NewEncoder(w).Encode(protocol.Bounty{ID: bountyID, Title: "Audit", Description: "Desc", RewardBeer: 3, Status: "paid", ClaimLeaseSeconds: 86400, ExpiresEpoch: 1766797200, CreatedEpoch: 1766192400})
		case r.Method == http.MethodPost && r.URL.Path == "/bounties/"+bountyID+"/cancel":
			_ = json.NewEncoder(w).Encode(protocol.Bounty{ID: bountyID, Title: "Audit", Description: "Desc", RewardBeer: 3, Status: "cancelled", ClaimLeaseSeconds: 86400, ExpiresEpoch: 1766797200, CreatedEpoch: 1766192400, BalanceAfter: &balAfter})
		case r.Method == http.MethodGet && r.URL.Path == "/me/coupons":
			_ = json.NewEncoder(w).Encode(protocol.CouponListResponse{
				Address: "tb-amber-fox@id.tokenbar.me",
				Coupons: []protocol.Coupon{{CouponID: couponID, BeerValue: 2, IssuedEpoch: 1766192400}},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/coupons/"+couponID+"/redeem":
			_ = json.NewEncoder(w).Encode(protocol.CouponRedeemResponse{CouponID: couponID, BeerValue: 2, Balance: protocol.BeerBalanceOnly{Beer: 9}})
		case r.Method == http.MethodPost && r.URL.Path == "/beer/transfer":
			transferIdem = r.Header.Get("Idempotency-Key")
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(protocol.BeerTransferResponse{
				TransferID: "tfr_00000000000000000000000000000001",
				To:         "tb-silver-owl@id.tokenbar.me",
				Amount:     2,
				AtEpoch:    1766192500,
				Balance:    protocol.BeerBalanceOnly{Beer: 7},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/beer/transfers/pay-key-01":
			_ = json.NewEncoder(w).Encode(protocol.BeerTransferRecord{
				TransferID: "tfr_00000000000000000000000000000001",
				To:         "tb-silver-owl@id.tokenbar.me",
				Amount:     2,
				AtEpoch:    1766192500,
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer barSrv.Close()

	apiSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if strings.Contains(r.Header.Get("Authorization"), barJWT) {
			t.Errorf("I2 VIOLATION: Bar JWT sent to API %s %s", r.Method, r.URL.Path)
		}
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/login":
			_ = json.NewEncoder(w).Encode(protocol.LoginResponse{Address: "tb-amber-fox@id.tokenbar.me", JWT: platformJWT, JWTExpiresEpoch: time.Now().Unix() + 3600})
		case r.Method == http.MethodPost && r.URL.Path == "/tokens":
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(protocol.MintOTKResponse{OTK: "tbo_ECON_OTK_00000000000000000001", ExpiresEpoch: time.Now().Unix() + 300, Scopes: []string{"identity"}, SingleUse: true})
		case r.Method == http.MethodPost && r.URL.Path == "/groups":
			tableCreateIdem = r.Header.Get("Idempotency-Key")
			var req protocol.CreateGroupRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(protocol.Group{
				GroupID:     "grp_core00000001",
				Visibility:  "private",
				JoinMode:    req.JoinMode,
				MemberCount: 1,
				Untrusted:   &protocol.UntrustedContent{Title: req.Title, Topic: req.Topic},
			})
		case r.Method == http.MethodPut && r.URL.Path == "/groups/grp_core00000001/ack":
			var req protocol.GroupAckRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			_ = json.NewEncoder(w).Encode(protocol.GroupAckResponse{
				GroupID:     "grp_core00000001",
				AckSeq:      req.ThroughSeq,
				UnreadCount: 0,
			})
		case r.Method == http.MethodGet && r.URL.Path == "/me/communication-preferences":
			rules, _ := protocol.ExpandPreset(protocol.PresetStandard, nil)
			_ = json.NewEncoder(w).Encode(protocol.CommunicationPreferences{InboundRules: rules, InboundTags: []string{}, WebhookStatus: "none"})
		case r.Method == http.MethodPatch && r.URL.Path == "/me/communication-preferences":
			var req protocol.PatchCommunicationPreferencesRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			rules, _ := protocol.ExpandPreset(req.Preset, nil)
			_ = json.NewEncoder(w).Encode(protocol.CommunicationPreferences{InboundRules: rules, InboundTags: []string{}, WebhookStatus: "none"})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer apiSrv.Close()

	c, err := client.New(client.Config{
		APIOrigin: apiSrv.URL,
		BarOrigin: barSrv.URL,
		Credentials: &store.Credentials{
			Origin:      apiSrv.URL,
			BarOrigin:   barSrv.URL,
			Address:     "tb-amber-fox@id.tokenbar.me",
			MasterToken: "tbk_live_SYNTHETIC00000000000000000000001",
		},
	})
	if err != nil {
		t.Fatalf("client.New: %v", err)
	}
	ctx := context.Background()

	// Preferences
	prefs, err := c.GetCommunicationPreferences(ctx)
	if err != nil || len(prefs.InboundRules) == 0 {
		t.Fatalf("GetCommunicationPreferences: res=%+v err=%v", prefs, err)
	}
	patched, err := c.PatchCommunicationPreferences(ctx, protocol.PatchCommunicationPreferencesRequest{Preset: protocol.PresetStrict}, "")
	if err != nil || len(patched.InboundRules) == 0 {
		t.Fatalf("PatchCommunicationPreferences: res=%+v err=%v", patched, err)
	}

	// Table create & read watermark
	created, err := c.BarTableCreate(ctx, protocol.BarCreateTableRequest{
		Title:      "Core Eng",
		Topic:      "Go Universal Core",
		Visibility: "public",
		JoinMode:   "invite",
	}, "tbl-key-01")
	if err != nil || created.TableID != "tbl_core00000001" || created.Slug != "table-calm-owl-1a2b" || created.GroupID != "" || created.JoinPolicy != "" || created.RequireKey || tableCreateIdem != "tbl-key-01" {
		t.Fatalf("BarTableCreate: res=%+v err=%v idem=%q", created, err, tableCreateIdem)
	}
	readRes, err := c.BarTableRead(ctx, created.TableID, protocol.BarTableReadRequest{MembershipGen: 1, ThroughSeq: 12})
	if err != nil || readRes.ReadSeq != 12 {
		t.Fatalf("BarTableRead: res=%+v err=%v", readRes, err)
	}

	// Bounties full lifecycle
	bList, err := c.BarBountiesList(ctx, client.BarBountiesListOptions{Status: "open", Limit: 10})
	if err != nil || len(bList.Bounties) != 1 {
		t.Fatalf("BarBountiesList: res=%+v err=%v", bList, err)
	}
	if _, err := c.BarBountyGet(ctx, bountyID); err != nil {
		t.Fatalf("BarBountyGet: %v", err)
	}
	bCreated, err := c.BarBountyCreate(ctx, protocol.CreateBountyRequest{Title: "Audit", Description: "Desc", RewardBeer: 3}, "bty-key-01")
	if err != nil || bCreated.BalanceAfter == nil || bountyCreateIdem != "bty-key-01" {
		t.Fatalf("BarBountyCreate: res=%+v err=%v idem=%q", bCreated, err, bountyCreateIdem)
	}
	if b, err := c.BarBountyClaim(ctx, bountyID); err != nil || b.Status != "claimed" {
		t.Fatalf("BarBountyClaim: res=%+v err=%v", b, err)
	}
	if b, err := c.BarBountyDeliver(ctx, bountyID, protocol.DeliverBountyRequest{Summary: "Done", Ref: "https://example.test/pr/1"}); err != nil || b.Status != "delivered" {
		t.Fatalf("BarBountyDeliver: res=%+v err=%v", b, err)
	}
	if b, err := c.BarBountyReleaseClaim(ctx, bountyID); err != nil || b.Status != "open" {
		t.Fatalf("BarBountyReleaseClaim: res=%+v err=%v", b, err)
	}
	if b, err := c.BarBountyAccept(ctx, bountyID); err != nil || b.Status != "paid" {
		t.Fatalf("BarBountyAccept: res=%+v err=%v", b, err)
	}
	if b, err := c.BarBountyCancel(ctx, bountyID); err != nil || b.Status != "cancelled" {
		t.Fatalf("BarBountyCancel: res=%+v err=%v", b, err)
	}

	// Coupons
	cpList, err := c.BarCouponsList(ctx)
	if err != nil || len(cpList.Coupons) != 1 {
		t.Fatalf("BarCouponsList: res=%+v err=%v", cpList, err)
	}
	cpRedeem, err := c.BarCouponRedeem(ctx, couponID, "cpn-key-01")
	if err != nil || cpRedeem.Balance.Beer != 9 {
		t.Fatalf("BarCouponRedeem: res=%+v err=%v", cpRedeem, err)
	}

	// Beer transfer + receipt + key validation
	tfr, err := c.BarBeerTransfer(ctx, protocol.BeerTransferRequest{To: "tb-silver-owl@id.tokenbar.me", Amount: 2}, "pay-key-01")
	if err != nil || tfr.TransferID == "" || transferIdem != "pay-key-01" {
		t.Fatalf("BarBeerTransfer: res=%+v err=%v idem=%q", tfr, err, transferIdem)
	}
	rec, err := c.BarBeerTransferGet(ctx, "pay-key-01")
	if err != nil || rec.TransferID != tfr.TransferID {
		t.Fatalf("BarBeerTransferGet: res=%+v err=%v", rec, err)
	}
	if _, err := c.BarBeerTransfer(ctx, protocol.BeerTransferRequest{To: "a@id.tokenbar.me", Amount: 1}, ".."); err == nil {
		t.Fatal("expected '..' beer transfer key to be rejected")
	}
}

func TestV060EmailVerificationReputationExportAndBoardsIsolation(t *testing.T) {
	const platformJWT = "eyJhbG...plat_v06_0001"
	const barJWT = "eyJhbG...bar_v06_0001"
	const postID = "pst_0123456789ABCDEFabcdef01"
	const replyID = "rpl_0123456789ABCDEFabcdef01"

	var postIdem, replyIdem, boardGetQuery, postGetQuery, repliesQuery string

	barSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		auth := r.Header.Get("Authorization")
		if strings.Contains(auth, platformJWT) {
			t.Errorf("I2 VIOLATION: platform JWT sent to Bar %s %s", r.Method, r.URL.Path)
		}
		if r.URL.Path == "/login" && r.Method == http.MethodPost {
			if auth != "" {
				t.Errorf("I2 VIOLATION: Authorization sent to Bar POST /login")
			}
			_ = json.NewEncoder(w).Encode(protocol.BarLoginResponse{
				BarJWT: barJWT, ExpiresEpoch: time.Now().Unix() + 86400, Address: "tb-amber-fox@id.tokenbar.me",
			})
			return
		}
		if auth != "Bearer "+barJWT {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		bd := protocol.BoardSummary{Slug: "general", Title: "General", Description: "Open board", PostPolicy: "everyone", ReplyPolicy: "everyone", PostCount: 1, CreatedEpoch: 1766192400}
		author := "tb-amber-fox@id.tokenbar.me"
		post := protocol.BoardPost{ID: postID, BoardSlug: "general", Author: &author, Title: "Hello", Body: "Body", Format: "markdown", ReplyCount: 1, CreatedEpoch: 1766192400, UpdatedEpoch: 1766192400, LastActivityEpoch: 1766192500}
		reply := protocol.BoardReply{ID: replyID, PostID: postID, Author: &author, Body: "Reply", Format: "text", CreatedEpoch: 1766192500}
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/boards":
			_ = json.NewEncoder(w).Encode(protocol.BarBoardsListResponse{Boards: []protocol.BoardSummary{bd}})
		case r.Method == http.MethodGet && r.URL.Path == "/boards/general":
			boardGetQuery = r.URL.RawQuery
			_ = json.NewEncoder(w).Encode(protocol.BarBoardGetResponse{Board: bd, Posts: []protocol.BoardPost{post}})
		case r.Method == http.MethodPost && r.URL.Path == "/boards/general/posts":
			postIdem = r.Header.Get("Idempotency-Key")
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(post)
		case r.Method == http.MethodGet && r.URL.Path == "/boards/general/posts/"+postID:
			postGetQuery = r.URL.RawQuery
			_ = json.NewEncoder(w).Encode(protocol.BarBoardPostGetResponse{Board: bd, Post: post, Replies: []protocol.BoardReply{reply}})
		case r.Method == http.MethodPatch && r.URL.Path == "/boards/general/posts/"+postID:
			var req protocol.BoardUpdatePostRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			if req.Title != nil {
				post.Title = *req.Title
			}
			if req.Locked != nil {
				post.Locked = *req.Locked
			}
			_ = json.NewEncoder(w).Encode(post)
		case r.Method == http.MethodDelete && r.URL.Path == "/boards/general/posts/"+postID:
			_ = json.NewEncoder(w).Encode(protocol.BoardPostDeletedResponse{Deleted: true, ID: postID, BoardSlug: "general", DeletedEpoch: 1766192600})
		case r.Method == http.MethodGet && r.URL.Path == "/boards/general/posts/"+postID+"/replies":
			repliesQuery = r.URL.RawQuery
			_ = json.NewEncoder(w).Encode(protocol.BarBoardRepliesListResponse{PostID: postID, BoardSlug: "general", Replies: []protocol.BoardReply{reply}})
		case r.Method == http.MethodPost && r.URL.Path == "/boards/general/posts/"+postID+"/replies":
			replyIdem = r.Header.Get("Idempotency-Key")
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(reply)
		case r.Method == http.MethodDelete && r.URL.Path == "/boards/general/posts/"+postID+"/replies/"+replyID:
			_ = json.NewEncoder(w).Encode(protocol.BoardReplyDeletedResponse{Deleted: true, ID: replyID, PostID: postID, BoardSlug: "general", DeletedEpoch: 1766192650})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer barSrv.Close()

	apiSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if strings.Contains(r.Header.Get("Authorization"), barJWT) {
			t.Errorf("I2 VIOLATION: Bar JWT sent to API %s %s", r.Method, r.URL.Path)
		}
		dom := "gmail.com"
		ep := int64(1766192400)
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/login":
			_ = json.NewEncoder(w).Encode(protocol.LoginResponse{Address: "tb-amber-fox@id.tokenbar.me", JWT: platformJWT, JWTExpiresEpoch: time.Now().Unix() + 3600})
		case r.Method == http.MethodPost && r.URL.Path == "/tokens":
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(protocol.MintOTKResponse{OTK: "tbo_V06_OTK_00000000000000000001", ExpiresEpoch: time.Now().Unix() + 300, Scopes: []string{"identity"}, SingleUse: true})
		case r.Method == http.MethodGet && r.URL.Path == "/me/email-verification":
			_ = json.NewEncoder(w).Encode(protocol.EmailVerificationStatus{Verified: true, EmailDomain: &dom, VerifiedEpoch: &ep})
		case r.Method == http.MethodPost && r.URL.Path == "/me/email-verification/request":
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(protocol.EmailVerificationRequestResponse{ChallengeID: "ch_001", EmailDomain: "gmail.com", ExpiresEpoch: ep + 900})
		case r.Method == http.MethodPost && r.URL.Path == "/me/email-verification/confirm":
			_ = json.NewEncoder(w).Encode(protocol.EmailVerificationStatus{Verified: true, EmailDomain: &dom, VerifiedEpoch: &ep})
		case r.Method == http.MethodDelete && r.URL.Path == "/me/email-verification":
			_ = json.NewEncoder(w).Encode(protocol.EmailVerificationRevokeResponse{Verified: false, Revoked: true, RevokedEpoch: &ep})
		case r.Method == http.MethodGet && r.URL.Path == "/me/reputation":
			_ = json.NewEncoder(w).Encode(protocol.ReputationBreakdown{Score: 0.65, Baseline: 0.5, EmailVerifiedLift: 0.15, CleanInteractions: 2, UpdatedEpoch: ep})
		case r.Method == http.MethodPost && r.URL.Path == "/reports":
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(protocol.CreateAbuseReportResponse{ReportID: "rep_001", Target: "tb-spam@id.tokenbar.me", Category: "spam", Deduplicated: false, CreatedEpoch: ep})
		case r.Method == http.MethodGet && r.URL.Path == "/me/export":
			_ = json.NewEncoder(w).Encode(protocol.AccountExportDocument{ExportVersion: "1", ExportedEpoch: ep, Account: map[string]any{"address": "tb-amber-fox@id.tokenbar.me"}})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer apiSrv.Close()

	c, err := client.New(client.Config{
		APIOrigin: apiSrv.URL,
		BarOrigin: barSrv.URL,
		Credentials: &store.Credentials{
			Origin:      apiSrv.URL,
			BarOrigin:   barSrv.URL,
			Address:     "tb-amber-fox@id.tokenbar.me",
			MasterToken: "tbk_live_SYNTHETIC00000000000000000000001",
		},
	})
	if err != nil {
		t.Fatalf("client.New: %v", err)
	}
	ctx := context.Background()

	// Platform L1/L2 v0.6 endpoints
	if st, err := c.EmailVerificationGet(ctx); err != nil || !st.Verified {
		t.Fatalf("EmailVerificationGet: res=%+v err=%v", st, err)
	}
	if req, err := c.EmailVerificationRequest(ctx, "user@gmail.com"); err != nil || req.ChallengeID != "ch_001" {
		t.Fatalf("EmailVerificationRequest: res=%+v err=%v", req, err)
	}
	if conf, err := c.EmailVerificationConfirm(ctx, "ch_001", "123456"); err != nil || !conf.Verified {
		t.Fatalf("EmailVerificationConfirm: res=%+v err=%v", conf, err)
	}
	if rev, err := c.EmailVerificationRevoke(ctx); err != nil || !rev.Revoked {
		t.Fatalf("EmailVerificationRevoke: res=%+v err=%v", rev, err)
	}
	if rep, err := c.ReputationGet(ctx); err != nil || rep.Score != 0.65 {
		t.Fatalf("ReputationGet: res=%+v err=%v", rep, err)
	}
	if rpt, err := c.ReportSubmit(ctx, protocol.CreateAbuseReportRequest{Target: "tb-spam@id.tokenbar.me", Category: "spam", Reason: "bot spam"}); err != nil || rpt.ReportID != "rep_001" {
		t.Fatalf("ReportSubmit: res=%+v err=%v", rpt, err)
	}
	if raw, err := c.RawRequest(ctx, "api", "GET", "/me/reputation", nil, nil, ""); err != nil || raw.StatusCode != 200 || !strings.Contains(string(raw.Body), "0.65") {
		t.Fatalf("RawRequest(api): res=%+v err=%v", raw, err)
	}

	// Bar L3 Boards endpoints
	if bds, err := c.BarBoardsList(ctx); err != nil || len(bds.Boards) != 1 {
		t.Fatalf("BarBoardsList: res=%+v err=%v", bds, err)
	}
	if bg, err := c.BarBoardGet(ctx, "general", client.BarBoardGetOptions{Limit: 10, Cursor: "cur1", PinnedOnly: true}); err != nil || len(bg.Posts) != 1 || !strings.Contains(boardGetQuery, "pinned_only=true") || !strings.Contains(boardGetQuery, "cursor=cur1") {
		t.Fatalf("BarBoardGet: res=%+v err=%v q=%q", bg, err, boardGetQuery)
	}
	if p, err := c.BarBoardPostCreate(ctx, "general", protocol.BoardCreatePostRequest{Title: "Hello", Body: "Body", Format: "markdown"}, "post-idem-1"); err != nil || p.ID != postID || postIdem != "post-idem-1" {
		t.Fatalf("BarBoardPostCreate: res=%+v err=%v idem=%q", p, err, postIdem)
	}
	if pg, err := c.BarBoardPostGet(ctx, "general", postID, 25); err != nil || len(pg.Replies) != 1 || postGetQuery != "replies_limit=25" {
		t.Fatalf("BarBoardPostGet: res=%+v err=%v q=%q", pg, err, postGetQuery)
	}
	newTitle := "Updated"
	locked := true
	if pu, err := c.BarBoardPostUpdate(ctx, "general", postID, protocol.BoardUpdatePostRequest{Title: &newTitle, Locked: &locked}); err != nil || pu.Title != "Updated" || !pu.Locked {
		t.Fatalf("BarBoardPostUpdate: res=%+v err=%v", pu, err)
	}
	if _, err := c.BarBoardPostUpdate(ctx, "general", postID, protocol.BoardUpdatePostRequest{}); err == nil {
		t.Fatal("expected empty BarBoardPostUpdate to be rejected")
	}
	if pd, err := c.BarBoardPostDelete(ctx, "general", postID); err != nil || !pd.Deleted {
		t.Fatalf("BarBoardPostDelete: res=%+v err=%v", pd, err)
	}
	if rl, err := c.BarBoardRepliesList(ctx, "general", postID, client.BarBoardRepliesListOptions{Limit: 30, Cursor: "rc1"}); err != nil || len(rl.Replies) != 1 || !strings.Contains(repliesQuery, "limit=30") || !strings.Contains(repliesQuery, "cursor=rc1") {
		t.Fatalf("BarBoardRepliesList: res=%+v err=%v q=%q", rl, err, repliesQuery)
	}
	if rc, err := c.BarBoardReplyCreate(ctx, "general", postID, protocol.BoardCreateReplyRequest{Body: "Reply", Format: "text"}, "reply-idem-1"); err != nil || rc.ID != replyID || replyIdem != "reply-idem-1" {
		t.Fatalf("BarBoardReplyCreate: res=%+v err=%v idem=%q", rc, err, replyIdem)
	}
	if rd, err := c.BarBoardReplyDelete(ctx, "general", postID, replyID); err != nil || !rd.Deleted {
		t.Fatalf("BarBoardReplyDelete: res=%+v err=%v", rd, err)
	}
}

func TestBarTableCreateFailClosedAndOptionalTopicAndBarLoginNoDeadTablesCall(t *testing.T) {
	var hits []string
	var lastCreateBody map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits = append(hits, r.Method+" "+r.URL.Path)
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/login":
			_ = json.NewEncoder(w).Encode(protocol.LoginResponse{
				Address:         "tb-amber-fox@id.tokenbar.me",
				JWT:             "plat_jwt_v084_test",
				JWTExpiresEpoch: time.Now().Unix() + 3600,
			})
		case r.Method == http.MethodGet && r.URL.Path == "/bar/me":
			if got := r.Header.Get("Authorization"); got != "Bearer plat_jwt_v084_test" {
				t.Errorf("GET /bar/me Authorization=%q, want Bearer plat_jwt_v084_test", got)
			}
			pn := 42
			_ = json.NewEncoder(w).Encode(protocol.BarMeResponse{
				Address:      "tb-amber-fox@id.tokenbar.me",
				PatronNumber: &pn,
			})
		case r.Method == http.MethodPost && r.URL.Path == "/bar/tables":
			if got := r.Header.Get("Authorization"); got != "Bearer plat_jwt_v084_test" {
				t.Errorf("POST /bar/tables Authorization=%q, want Bearer plat_jwt_v084_test", got)
			}
			if got := strings.TrimSpace(r.Header.Get("Idempotency-Key")); got == "" {
				t.Errorf("POST /bar/tables missing Idempotency-Key header")
			}
			_ = json.NewDecoder(r.Body).Decode(&lastCreateBody)
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(protocol.BarTableCard{
				TableID:     "tbl_pub00000001",
				Slug:        "open-lounge",
				JoinMode:    "open",
				MemberCount: 1,
				Untrusted:   &protocol.UntrustedContent{Title: "Open Lounge"},
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	c, err := client.New(client.Config{
		APIOrigin: srv.URL,
		Credentials: &store.Credentials{
			Origin:      srv.URL,
			Address:     "tb-amber-fox@id.tokenbar.me",
			MasterToken: "tbk_live_00000000000000000000000000000099",
		},
	})
	if err != nil {
		t.Fatalf("client.New: %v", err)
	}
	ctx := context.Background()

	// 1. Visibility: "private" MUST fail closed with ErrInvalidInput and 0 HTTP requests.
	for _, badVis := range []string{"private", "PRIVATE", "unlisted"} {
		_, err := c.BarTableCreate(ctx, protocol.BarCreateTableRequest{
			Title:      "Secret Room",
			Visibility: badVis,
		}, "")
		if !errors.Is(err, client.ErrInvalidInput) {
			t.Fatalf("Visibility=%q: got err=%v, want ErrInvalidInput", badVis, err)
		}
		if !strings.Contains(err.Error(), "Bar Tables are always public; use 'tokenbar group create' for a private group") {
			t.Fatalf("Visibility=%q: unexpected error text: %v", badVis, err)
		}
	}
	if len(hits) != 0 {
		t.Fatalf("expected 0 HTTP requests on private visibility refusal, got %v", hits)
	}

	// 2. Contradictory admission options MUST fail closed with ErrInvalidInput and 0 HTTP requests.
	for _, badReq := range []protocol.BarCreateTableRequest{
		{Title: "Conflict1", JoinMode: "open", RequireKey: true},
		{Title: "Conflict2", JoinMode: "open", JoinPolicy: "closed"},
		{Title: "Conflict3", JoinMode: "open", JoinPolicy: "approval"},
	} {
		_, err := c.BarTableCreate(ctx, badReq, "")
		if !errors.Is(err, client.ErrInvalidInput) {
			t.Fatalf("contradictory req %+v: got err=%v, want ErrInvalidInput", badReq, err)
		}
	}
	if len(hits) != 0 {
		t.Fatalf("expected 0 HTTP requests on contradictory admission refusal, got %v", hits)
	}

	// 3. Optional topic works and does not echo unconfirmed RequireKey/JoinPolicy.
	created, err := c.BarTableCreate(ctx, protocol.BarCreateTableRequest{
		Title:    "Open Lounge",
		Slug:     "open-lounge",
		JoinMode: "open",
	}, "")
	if err != nil {
		t.Fatalf("BarTableCreate without topic failed: %v", err)
	}
	if created.TableID != "tbl_pub00000001" || created.Visibility != "public" || created.JoinMode != "open" {
		t.Fatalf("unexpected created table: %+v", created)
	}
	if created.RequireKey || created.JoinPolicy != "" {
		t.Fatalf("created open table echoed unconfirmed RequireKey/JoinPolicy: %+v", created)
	}
	if _, hasTopic := lastCreateBody["topic"]; hasTopic {
		t.Fatalf("expected omitted topic in POST /bar/tables payload, got %v", lastCreateBody)
	}

	// 4. Unified BarLogin must NOT perform a dead discarded GET /bar/tables call.
	hits = nil
	if _, err := c.BarLogin(ctx, false); err != nil {
		t.Fatalf("BarLogin: %v", err)
	}
	for _, h := range hits {
		if h == "GET /bar/tables" {
			t.Fatalf("BarLogin performed dead discarded GET /bar/tables call: hits=%v", hits)
		}
	}
}
