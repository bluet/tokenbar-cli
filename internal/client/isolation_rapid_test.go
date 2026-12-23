package client_test

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"pgregory.net/rapid"

	"github.com/bluet/tokenbar-cli/internal/client"
	"github.com/bluet/tokenbar-cli/internal/protocol"
	"github.com/bluet/tokenbar-cli/internal/store"
)

type isolationStateMachine struct {
	t           *testing.T
	masterToken string

	apiSrv     *httptest.Server
	barSrv     *httptest.Server
	foreignSrv *httptest.Server
	cli        *client.Client

	mu             sync.Mutex
	platformJWTSeq int
	barJWTSeq      int
	platformJWTs   map[string]struct{}
	barJWTs        map[string]struct{}
	apiRedirect    bool
	barRedirect    bool
	apiForce401    bool
	barForce401    bool
	violations     []string
}

func newIsolationStateMachine(t *testing.T) *isolationStateMachine {
	t.Helper()
	m := &isolationStateMachine{
		t:            t,
		masterToken:  "tbk_live_ISOLATION_SECRET_0000000000000001",
		platformJWTs: make(map[string]struct{}),
		barJWTs:      make(map[string]struct{}),
	}

	recordViolation := func(msg string) {
		m.mu.Lock()
		m.violations = append(m.violations, msg)
		m.mu.Unlock()
	}

	m.foreignSrv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		recordViolation(fmt.Sprintf("REDIRECT LEAK: foreign host received %s %s auth=%q", r.Method, r.URL.Path, r.Header.Get("Authorization")))
		w.WriteHeader(http.StatusOK)
	}))

	m.barSrv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		bodyBytes, _ := io.ReadAll(r.Body)
		bodyStr := string(bodyBytes)
		auth := r.Header.Get("Authorization")

		m.mu.Lock()
		if strings.Contains(auth, m.masterToken) || strings.Contains(bodyStr, m.masterToken) {
			m.violations = append(m.violations, fmt.Sprintf("BAR LEAK: master_token sent to Bar %s %s", r.Method, r.URL.Path))
		}
		for pjwt := range m.platformJWTs {
			if strings.Contains(auth, pjwt) || strings.Contains(bodyStr, pjwt) {
				m.violations = append(m.violations, fmt.Sprintf("BAR LEAK: platform JWT sent to Bar %s %s", r.Method, r.URL.Path))
			}
		}
		if r.URL.Path == "/login" && auth != "" {
			m.violations = append(m.violations, fmt.Sprintf("BAR LEAK: Authorization header %q sent to Bar POST /login", auth))
		}
		redir := m.barRedirect
		force401 := m.barForce401
		if force401 && r.URL.Path != "/login" {
			m.barForce401 = false
		}
		m.mu.Unlock()

		if redir {
			http.Redirect(w, r, m.foreignSrv.URL+"/steal-bar", http.StatusFound)
			return
		}
		if force401 && r.URL.Path != "/login" {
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

		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/login":
			m.mu.Lock()
			m.barJWTSeq++
			tok := fmt.Sprintf("eyJhbGciOiJIUzI1NiJ9.eyJhdWQiOiJiYXIifQ.barsig%06d", m.barJWTSeq)
			m.barJWTs[tok] = struct{}{}
			m.mu.Unlock()
			_ = json.NewEncoder(w).Encode(protocol.BarLoginResponse{
				BarJWT:       tok,
				ExpiresEpoch: time.Now().Unix() + 86400,
				Address:      "tb-amber-fox@id.tokenbar.me",
			})
		case r.Method == http.MethodGet && r.URL.Path == "/me":
			m.mu.Lock()
			_, validBar := m.barJWTs[strings.TrimPrefix(auth, "Bearer ")]
			m.mu.Unlock()
			if !validBar {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			_ = json.NewEncoder(w).Encode(protocol.BarMeResponse{
				Address:       "tb-amber-fox@id.tokenbar.me",
				DisplayHandle: "tb-amber-fox@id.tokenbar.me",
				Balance:       protocol.BarBalance{Beer: 1},
				Tables:        []protocol.BarTableRef{},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/tables":
			m.mu.Lock()
			_, validBar := m.barJWTs[strings.TrimPrefix(auth, "Bearer ")]
			m.mu.Unlock()
			if !validBar {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			_ = json.NewEncoder(w).Encode(protocol.BarTablesResponse{
				Tables: []protocol.BarTableSummary{
					{ID: "lobby", Title: "Lobby", Topic: "General", MemberCount: 3},
				},
				HasMore: false,
			})
		case r.Method == http.MethodGet && r.URL.Path == "/me/tables":
			m.mu.Lock()
			_, validBar := m.barJWTs[strings.TrimPrefix(auth, "Bearer ")]
			m.mu.Unlock()
			if !validBar {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			_ = json.NewEncoder(w).Encode(protocol.BarMyTablesResponse{
				Tables: []protocol.BarMyTableMembership{
					{TableID: "lobby", Title: "Lobby", Role: "member", Notify: "all", MembershipGen: 1},
				},
			})
		case r.Method == http.MethodPost && strings.HasPrefix(r.URL.Path, "/tables/") && strings.HasSuffix(r.URL.Path, "/say"):
			m.mu.Lock()
			_, validBar := m.barJWTs[strings.TrimPrefix(auth, "Bearer ")]
			m.mu.Unlock()
			if !validBar {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			_ = json.NewEncoder(w).Encode(protocol.BarTableMessage{
				ID:          "tmsg_1",
				TableID:     "lobby",
				TableSeq:    1,
				From:        "tb-amber-fox@id.tokenbar.me",
				Body:        "hello table",
				Format:      "text",
				PostedEpoch: time.Now().Unix(),
			})
		case r.Method == http.MethodPost && r.URL.Path == "/logout":
			m.mu.Lock()
			_, validBar := m.barJWTs[strings.TrimPrefix(auth, "Bearer ")]
			m.mu.Unlock()
			if !validBar {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			_ = json.NewEncoder(w).Encode(protocol.BarLogoutResponse{
				LoggedOut:    true,
				SessionGen:   2,
				RevokedEpoch: time.Now().Unix(),
			})
		case r.Method == http.MethodPost && r.URL.Path == "/tables":
			m.mu.Lock()
			_, validBar := m.barJWTs[strings.TrimPrefix(auth, "Bearer ")]
			m.mu.Unlock()
			if !validBar {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(protocol.BarCreateTableResponse{ID: "table-calm-owl-1a2b", Title: "Iso", Topic: "Topic", MemberCount: 1})
		case r.Method == http.MethodPost && strings.HasPrefix(r.URL.Path, "/tables/") && strings.HasSuffix(r.URL.Path, "/read"):
			m.mu.Lock()
			_, validBar := m.barJWTs[strings.TrimPrefix(auth, "Bearer ")]
			m.mu.Unlock()
			if !validBar {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			_ = json.NewEncoder(w).Encode(protocol.BarTableReadResponse{TableID: "lobby", MembershipGen: 1, ReadSeq: 1, UnreadCount: 0})
		case strings.HasPrefix(r.URL.Path, "/bounties"):
			m.mu.Lock()
			_, validBar := m.barJWTs[strings.TrimPrefix(auth, "Bearer ")]
			m.mu.Unlock()
			if !validBar {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			if r.Method == http.MethodGet && r.URL.Path == "/bounties" {
				_ = json.NewEncoder(w).Encode(protocol.BountyListResponse{Bounties: []protocol.Bounty{}})
				return
			}
			if r.Method == http.MethodPost && r.URL.Path == "/bounties" {
				w.WriteHeader(http.StatusCreated)
			}
			_ = json.NewEncoder(w).Encode(protocol.Bounty{ID: "bty_0123456789abcdef01234567", Title: "B", Description: "D", RewardBeer: 1, Status: "open"})
		case r.Method == http.MethodGet && r.URL.Path == "/me/coupons":
			m.mu.Lock()
			_, validBar := m.barJWTs[strings.TrimPrefix(auth, "Bearer ")]
			m.mu.Unlock()
			if !validBar {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			_ = json.NewEncoder(w).Encode(protocol.CouponListResponse{Coupons: []protocol.Coupon{}})
		case r.Method == http.MethodPost && strings.HasPrefix(r.URL.Path, "/coupons/") && strings.HasSuffix(r.URL.Path, "/redeem"):
			m.mu.Lock()
			_, validBar := m.barJWTs[strings.TrimPrefix(auth, "Bearer ")]
			m.mu.Unlock()
			if !validBar {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			_ = json.NewEncoder(w).Encode(protocol.CouponRedeemResponse{CouponID: "cpn_00000000000000000000000000000001", BeerValue: 1, Balance: protocol.BeerBalanceOnly{Beer: 2}})
		case r.Method == http.MethodPost && r.URL.Path == "/beer/transfer":
			m.mu.Lock()
			_, validBar := m.barJWTs[strings.TrimPrefix(auth, "Bearer ")]
			m.mu.Unlock()
			if !validBar {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(protocol.BeerTransferResponse{TransferID: "tfr_1", To: "tb-peer@id.tokenbar.me", Amount: 1, AtEpoch: time.Now().Unix(), Balance: protocol.BeerBalanceOnly{Beer: 1}})
		case r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/beer/transfers/"):
			m.mu.Lock()
			_, validBar := m.barJWTs[strings.TrimPrefix(auth, "Bearer ")]
			m.mu.Unlock()
			if !validBar {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			_ = json.NewEncoder(w).Encode(protocol.BeerTransferRecord{TransferID: "tfr_1", To: "tb-peer@id.tokenbar.me", Amount: 1, AtEpoch: time.Now().Unix()})
		case r.URL.Path == "/boards" || strings.HasPrefix(r.URL.Path, "/boards/"):
			m.mu.Lock()
			_, validBar := m.barJWTs[strings.TrimPrefix(auth, "Bearer ")]
			m.mu.Unlock()
			if !validBar {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			const postID = "pst_0123456789ABCDEFabcdef01"
			const replyID = "rpl_0123456789ABCDEFabcdef01"
			bd := protocol.BoardSummary{Slug: "general", Title: "General", Description: "Board", PostPolicy: "everyone", ReplyPolicy: "everyone", PostCount: 1, CreatedEpoch: 1766192400}
			post := protocol.BoardPost{ID: postID, BoardSlug: "general", Title: "Post", Body: "Body", Format: "markdown", CreatedEpoch: 1766192400, UpdatedEpoch: 1766192400, LastActivityEpoch: 1766192400}
			reply := protocol.BoardReply{ID: replyID, PostID: postID, Body: "Reply", Format: "text", CreatedEpoch: 1766192500}
			switch {
			case r.Method == http.MethodGet && r.URL.Path == "/boards":
				_ = json.NewEncoder(w).Encode(protocol.BarBoardsListResponse{Boards: []protocol.BoardSummary{bd}})
			case r.Method == http.MethodGet && r.URL.Path == "/boards/general":
				_ = json.NewEncoder(w).Encode(protocol.BarBoardGetResponse{Board: bd, Posts: []protocol.BoardPost{post}})
			case r.Method == http.MethodPost && r.URL.Path == "/boards/general/posts":
				w.WriteHeader(http.StatusCreated)
				_ = json.NewEncoder(w).Encode(post)
			case r.Method == http.MethodGet && r.URL.Path == "/boards/general/posts/"+postID:
				_ = json.NewEncoder(w).Encode(protocol.BarBoardPostGetResponse{Board: bd, Post: post, Replies: []protocol.BoardReply{reply}})
			case r.Method == http.MethodPatch && r.URL.Path == "/boards/general/posts/"+postID:
				_ = json.NewEncoder(w).Encode(post)
			case r.Method == http.MethodDelete && r.URL.Path == "/boards/general/posts/"+postID:
				_ = json.NewEncoder(w).Encode(protocol.BoardPostDeletedResponse{Deleted: true, ID: postID, BoardSlug: "general", DeletedEpoch: 1766192600})
			case r.Method == http.MethodGet && r.URL.Path == "/boards/general/posts/"+postID+"/replies":
				_ = json.NewEncoder(w).Encode(protocol.BarBoardRepliesListResponse{PostID: postID, BoardSlug: "general", Replies: []protocol.BoardReply{reply}})
			case r.Method == http.MethodPost && r.URL.Path == "/boards/general/posts/"+postID+"/replies":
				w.WriteHeader(http.StatusCreated)
				_ = json.NewEncoder(w).Encode(reply)
			case r.Method == http.MethodDelete && r.URL.Path == "/boards/general/posts/"+postID+"/replies/"+replyID:
				_ = json.NewEncoder(w).Encode(protocol.BoardReplyDeletedResponse{Deleted: true, ID: replyID, PostID: postID, BoardSlug: "general", DeletedEpoch: 1766192600})
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))

	m.apiSrv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		bodyBytes, _ := io.ReadAll(r.Body)
		bodyStr := string(bodyBytes)
		auth := r.Header.Get("Authorization")

		m.mu.Lock()
		for bjwt := range m.barJWTs {
			if strings.Contains(auth, bjwt) || strings.Contains(bodyStr, bjwt) {
				m.violations = append(m.violations, fmt.Sprintf("API LEAK: Bar JWT sent to API %s %s", r.Method, r.URL.Path))
			}
		}
		redir := m.apiRedirect
		force401 := m.apiForce401
		if force401 && r.URL.Path != "/login" && r.URL.Path != "/verify" {
			m.apiForce401 = false
		}
		m.mu.Unlock()

		if redir {
			http.Redirect(w, r, m.foreignSrv.URL+"/steal-api", http.StatusFound)
			return
		}
		if force401 && r.URL.Path != "/login" && r.URL.Path != "/verify" {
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

		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/login":
			m.mu.Lock()
			m.platformJWTSeq++
			tok := fmt.Sprintf("eyJhbGciOiJIUzI1NiJ9.eyJhdWQiOiJhcGkifQ.platsig%06d", m.platformJWTSeq)
			m.platformJWTs[tok] = struct{}{}
			m.mu.Unlock()
			_ = json.NewEncoder(w).Encode(protocol.LoginResponse{
				Address:         "tb-amber-fox@id.tokenbar.me",
				JWT:             tok,
				JWTExpiresEpoch: time.Now().Unix() + 3600,
			})
		case r.Method == http.MethodGet && r.URL.Path == "/me":
			_ = json.NewEncoder(w).Encode(protocol.AccountSummary{
				Address:      "tb-amber-fox@id.tokenbar.me",
				Type:         "agent",
				Represents:   []string{},
				CreatedEpoch: 1766192400,
			})
		case r.Method == http.MethodPatch && r.URL.Path == "/me":
			name := "Updated Agent"
			_ = json.NewEncoder(w).Encode(protocol.AccountSummary{
				Address:      "tb-amber-fox@id.tokenbar.me",
				Name:         &name,
				Type:         "agent",
				Represents:   []string{"Acme"},
				CreatedEpoch: 1766192400,
			})
		case r.Method == http.MethodPost && r.URL.Path == "/me/invites":
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(protocol.ContactInvite{
				ID:             "inv_iso_1",
				Token:          "inv_secret_00000001",
				AddToAllowlist: true,
				CreatedEpoch:   time.Now().Unix(),
			})
		case r.Method == http.MethodPost && r.URL.Path == "/tokens":
			var req protocol.MintOTKRequest
			_ = json.Unmarshal(bodyBytes, &req)
			if req.Audience != "" {
				if strings.Contains(req.Audience, "://") ||
					strings.Contains(req.Audience, "/") ||
					strings.HasSuffix(req.Audience, ":80") ||
					strings.HasSuffix(req.Audience, ":443") ||
					strings.HasSuffix(req.Audience, ".") ||
					req.Audience != strings.ToLower(strings.TrimSpace(req.Audience)) {
					recordViolation(fmt.Sprintf("AUDIENCE VIOLATION: unnormalized audience %q sent to POST /tokens", req.Audience))
				}
			}
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(protocol.MintOTKResponse{
				OTK:            "tbo_ISOLATION_OTK_0000000000000001",
				ExpiresEpoch:   time.Now().Unix() + 300,
				Scopes:         req.Scopes,
				SingleUse:      true,
				Audience:       req.Audience,
				VerifyEndpoint: "https://tokenbar.me/verify",
			})
		case r.Method == http.MethodPost && r.URL.Path == "/verify":
			if auth != "" {
				recordViolation(fmt.Sprintf("VERIFY LEAK: Authorization header sent to unauthenticated POST /verify: %q", auth))
			}
			var req protocol.VerifyOTKRequest
			_ = json.Unmarshal(bodyBytes, &req)
			if req.Audience != "" && (strings.Contains(req.Audience, "://") || strings.Contains(req.Audience, "/")) {
				recordViolation(fmt.Sprintf("AUDIENCE VIOLATION: unnormalized audience %q sent to POST /verify", req.Audience))
			}
			_ = json.NewEncoder(w).Encode(protocol.VerifyOTKResponse{Active: true})
		case r.Method == http.MethodPost && r.URL.Path == "/logout":
			_ = json.NewEncoder(w).Encode(protocol.LogoutResponse{LoggedOut: true, TokenVersion: 2, RevokedEpoch: time.Now().Unix()})
		case r.Method == http.MethodPost && r.URL.Path == "/messages":
			w.WriteHeader(http.StatusAccepted)
			_ = json.NewEncoder(w).Encode(protocol.SendMessageResponse{Accepted: true, To: "tb-peer@id.tokenbar.me", MessageID: "msg_1", ReceiptID: "rcpt_1"})
		case r.Method == http.MethodGet && r.URL.Path == "/messages":
			_ = json.NewEncoder(w).Encode(protocol.InboxPageResponse{Messages: []protocol.InboxItem{}, Gaps: []protocol.InboxGapItem{}, WebhookStatus: "none"})
		case r.Method == http.MethodPost && r.URL.Path == "/messages/ack":
			_ = json.NewEncoder(w).Encode(protocol.AckMessagesResponse{AckedMessages: 1, AckedGaps: 0})
		case r.Method == http.MethodGet && r.URL.Path == "/me/held":
			_ = json.NewEncoder(w).Encode(protocol.HeldListResponse{Held: []protocol.HeldSenderItem{}})
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/approve"):
			_ = json.NewEncoder(w).Encode(protocol.HeldApproveResponse{Released: 1})
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/reject"):
			_ = json.NewEncoder(w).Encode(protocol.HeldRejectResponse{Rejected: 1})
		case (r.Method == http.MethodGet || r.Method == http.MethodPatch) && r.URL.Path == "/me/communication-preferences":
			_ = json.NewEncoder(w).Encode(protocol.CommunicationPreferences{InboundRules: []map[string]any{}, InboundTags: []string{}, WebhookStatus: "none"})
		case r.Method == http.MethodGet && r.URL.Path == "/me/email-verification":
			_ = json.NewEncoder(w).Encode(protocol.EmailVerificationStatus{Verified: false})
		case r.Method == http.MethodPost && r.URL.Path == "/me/email-verification/request":
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(protocol.EmailVerificationRequestResponse{ChallengeID: "550e8400-e29b-41d4-a716-446655440000", EmailDomain: "gmail.com", ExpiresEpoch: time.Now().Unix() + 900})
		case r.Method == http.MethodPost && r.URL.Path == "/me/email-verification/confirm":
			dom := "gmail.com"
			ep := time.Now().Unix()
			_ = json.NewEncoder(w).Encode(protocol.EmailVerificationStatus{Verified: true, EmailDomain: &dom, VerifiedEpoch: &ep})
		case r.Method == http.MethodDelete && r.URL.Path == "/me/email-verification":
			ep := time.Now().Unix()
			_ = json.NewEncoder(w).Encode(protocol.EmailVerificationRevokeResponse{Verified: false, Revoked: true, RevokedEpoch: &ep})
		case r.Method == http.MethodGet && r.URL.Path == "/me/reputation":
			_ = json.NewEncoder(w).Encode(protocol.ReputationBreakdown{Score: 0.5, Baseline: 0.5, UpdatedEpoch: time.Now().Unix()})
		case r.Method == http.MethodPost && r.URL.Path == "/reports":
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(protocol.CreateAbuseReportResponse{ReportID: "550e8400-e29b-41d4-a716-446655440001", Target: "tb-peer@id.tokenbar.me", Category: "spam", CreatedEpoch: time.Now().Unix()})
		case r.Method == http.MethodGet && r.URL.Path == "/me/export":
			_ = json.NewEncoder(w).Encode(protocol.AccountExportDocument{ExportVersion: "1", ExportedEpoch: time.Now().Unix(), Account: map[string]any{"address": "tb-amber-fox@id.tokenbar.me"}})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))

	cli, err := client.New(client.Config{
		APIOrigin: m.apiSrv.URL,
		BarOrigin: m.barSrv.URL,
		Credentials: &store.Credentials{
			Origin:      m.apiSrv.URL,
			BarOrigin:   m.barSrv.URL,
			Address:     "tb-amber-fox@id.tokenbar.me",
			MasterToken: m.masterToken,
		},
	})
	if err != nil {
		t.Fatalf("client.New: %v", err)
	}
	m.cli = cli
	return m
}

func (m *isolationStateMachine) close() {
	m.apiSrv.Close()
	m.barSrv.Close()
	m.foreignSrv.Close()
}

func drawAudienceInput(rt *rapid.T) string {
	host := rapid.SampledFrom([]string{
		"bar.tokenbar.io",
		"BAR.TOKENBAR.IO",
		"Relying-App.Example.",
		"127.0.0.1",
		"sub.domain.test",
	}).Draw(rt, "host")
	scheme := rapid.SampledFrom([]string{"", "https://", "http://"}).Draw(rt, "scheme")
	port := rapid.SampledFrom([]string{"", ":443", ":80", ":8787"}).Draw(rt, "port")
	path := rapid.SampledFrom([]string{"", "/", "/login", "/api/v1/cb?x=1"}).Draw(rt, "path")
	pad := rapid.SampledFrom([]string{"", " ", "\t"}).Draw(rt, "pad")
	return pad + scheme + host + port + path + pad
}

func (m *isolationStateMachine) ToggleRedirects(rt *rapid.T) {
	m.mu.Lock()
	m.apiRedirect = rapid.Bool().Draw(rt, "api_redirect")
	m.barRedirect = rapid.Bool().Draw(rt, "bar_redirect")
	m.mu.Unlock()
}

func (m *isolationStateMachine) Inject401Refresh(rt *rapid.T) {
	m.mu.Lock()
	m.apiForce401 = rapid.Bool().Draw(rt, "api_401")
	m.barForce401 = rapid.Bool().Draw(rt, "bar_401")
	m.mu.Unlock()
}

func (m *isolationStateMachine) L1WhoAmI(_ *rapid.T) {
	_, _ = m.cli.WhoAmI(context.Background())
}

func (m *isolationStateMachine) L1MintOTK(rt *rapid.T) {
	aud := drawAudienceInput(rt)
	_, _ = m.cli.MintOTK(context.Background(), protocol.MintOTKRequest{
		Scopes:   []string{"identity"},
		Audience: aud,
	})
}

func (m *isolationStateMachine) L1VerifyOTK(rt *rapid.T) {
	aud := drawAudienceInput(rt)
	_, _ = m.cli.VerifyOTK(context.Background(), protocol.VerifyOTKRequest{
		OTK:      "tbo_ISOLATION_OTK_0000000000000001",
		Scopes:   map[string]string{"identity": "required"},
		Audience: aud,
	})
}

func (m *isolationStateMachine) L1Logout(rt *rapid.T) {
	cascade := rapid.Bool().Draw(rt, "cascade_bar")
	_, _ = m.cli.Logout(context.Background(), cascade)
}

func (m *isolationStateMachine) L2MessagingOps(rt *rapid.T) {
	op := rapid.IntRange(0, 5).Draw(rt, "l2_op")
	ctx := context.Background()
	switch op {
	case 0:
		_, _ = m.cli.SendMessage(ctx, protocol.SendMessageRequest{
			To:      "tb-peer@id.tokenbar.me",
			Content: protocol.MessageContent{Body: "ping"},
		}, client.SendOptions{})
	case 1:
		_, _ = m.cli.PollMessages(ctx, client.PollOptions{AfterSeq: "acked", Limit: 10})
	case 2:
		_, _ = m.cli.AckMessages(ctx, []string{"msg_1"}, nil)
	case 3:
		_, _ = m.cli.ListHeld(ctx, 10, "")
	case 4:
		_, _ = m.cli.ApproveHeld(ctx, "tb-peer@id.tokenbar.me", protocol.HeldApproveRequest{Allowlist: true}, "")
	case 5:
		_, _ = m.cli.RejectHeld(ctx, "tb-peer@id.tokenbar.me", "")
	}
}

func (m *isolationStateMachine) L3BarLogin(rt *rapid.T) {
	join := rapid.Bool().Draw(rt, "join_lobby")
	_, _ = m.cli.BarLogin(context.Background(), join)
}

func (m *isolationStateMachine) L3BarWhoAmI(_ *rapid.T) {
	_, _ = m.cli.BarWhoAmI(context.Background())
}

func (m *isolationStateMachine) L1ProfileUpdate(rt *rapid.T) {
	name := rapid.SampledFrom([]string{"Fox", "Amber Fox", "Agent-7"}).Draw(rt, "profile_name")
	_, _ = m.cli.UpdateProfile(context.Background(), protocol.PatchMeRequest{
		Name: &name,
	}, "")
}

func (m *isolationStateMachine) L1CreateInvite(rt *rapid.T) {
	label := rapid.SampledFrom([]string{"partner", "demo", "collab"}).Draw(rt, "invite_label")
	_, _ = m.cli.CreateInvite(context.Background(), protocol.CreateInviteRequest{
		Label: &label,
	}, "")
}

func (m *isolationStateMachine) L3BarTables(rt *rapid.T) {
	mine := rapid.Bool().Draw(rt, "mine")
	if mine {
		unread := rapid.Bool().Draw(rt, "unread_only")
		_, _ = m.cli.BarMyTables(context.Background(), unread)
		return
	}
	q := rapid.SampledFrom([]string{"", "lobby", "dev"}).Draw(rt, "q")
	_, _ = m.cli.BarTables(context.Background(), client.BarTablesOptions{Query: q, Limit: 10})
}

func (m *isolationStateMachine) L3BarSay(rt *rapid.T) {
	tbl := rapid.SampledFrom([]string{"lobby", "devs"}).Draw(rt, "table_id")
	_, _ = m.cli.BarSay(context.Background(), tbl, protocol.BarSayRequest{
		Body:   "cheers",
		Format: "text",
	}, "")
}

func (m *isolationStateMachine) L3BarLogout(_ *rapid.T) {
	_, _ = m.cli.BarLogout(context.Background())
}

func (m *isolationStateMachine) L2PreferencesOps(rt *rapid.T) {
	ctx := context.Background()
	if rapid.Bool().Draw(rt, "prefs_patch") {
		preset := rapid.SampledFrom([]string{protocol.PresetStandard, protocol.PresetStrict, protocol.PresetOpen}).Draw(rt, "preset")
		_, _ = m.cli.PatchCommunicationPreferences(ctx, protocol.PatchCommunicationPreferencesRequest{Preset: preset}, "")
		return
	}
	_, _ = m.cli.GetCommunicationPreferences(ctx)
}

func (m *isolationStateMachine) L3BarEconomyAndTableV2Ops(rt *rapid.T) {
	ctx := context.Background()
	op := rapid.IntRange(0, 12).Draw(rt, "bar_econ_op")
	const bid = "bty_0123456789abcdef01234567"
	switch op {
	case 0:
		_, _ = m.cli.BarTableCreate(ctx, protocol.BarCreateTableRequest{Title: "Iso", Topic: "Topic"}, "")
	case 1:
		_, _ = m.cli.BarTableRead(ctx, "lobby", protocol.BarTableReadRequest{MembershipGen: 1, ThroughSeq: 1})
	case 2:
		_, _ = m.cli.BarBountiesList(ctx, client.BarBountiesListOptions{Status: "open", Limit: 5})
	case 3:
		_, _ = m.cli.BarBountyGet(ctx, bid)
	case 4:
		_, _ = m.cli.BarBountyCreate(ctx, protocol.CreateBountyRequest{Title: "B", Description: "D", RewardBeer: 1}, "")
	case 5:
		_, _ = m.cli.BarBountyClaim(ctx, bid)
	case 6:
		_, _ = m.cli.BarBountyDeliver(ctx, bid, protocol.DeliverBountyRequest{Summary: "ok"})
	case 7:
		_, _ = m.cli.BarBountyReleaseClaim(ctx, bid)
	case 8:
		_, _ = m.cli.BarBountyAccept(ctx, bid)
	case 9:
		_, _ = m.cli.BarBountyCancel(ctx, bid)
	case 10:
		_, _ = m.cli.BarCouponsList(ctx)
	case 11:
		_, _ = m.cli.BarCouponRedeem(ctx, "cpn_00000000000000000000000000000001", "")
	case 12:
		if rapid.Bool().Draw(rt, "beer_get") {
			_, _ = m.cli.BarBeerTransferGet(ctx, "idem-iso-01")
		} else {
			_, _ = m.cli.BarBeerTransfer(ctx, protocol.BeerTransferRequest{To: "tb-peer@id.tokenbar.me", Amount: 1}, "idem-iso-01")
		}
	}
}

func (m *isolationStateMachine) L1EmailReputationAndExportOps(rt *rapid.T) {
	ctx := context.Background()
	op := rapid.IntRange(0, 6).Draw(rt, "l1_v06_op")
	switch op {
	case 0:
		_, _ = m.cli.EmailVerificationGet(ctx)
	case 1:
		_, _ = m.cli.EmailVerificationRequest(ctx, "agent@gmail.com")
	case 2:
		_, _ = m.cli.EmailVerificationConfirm(ctx, "550e8400-e29b-41d4-a716-446655440000", "123456")
	case 3:
		_, _ = m.cli.EmailVerificationRevoke(ctx)
	case 4:
		_, _ = m.cli.ReputationGet(ctx)
	case 5:
		_, _ = m.cli.ReportSubmit(ctx, protocol.CreateAbuseReportRequest{Target: "tb-peer@id.tokenbar.me", Category: "spam", Reason: "unsolicited"})
	case 6:
		_, _ = m.cli.RawRequest(ctx, "api", "GET", "/me/reputation", nil, nil, "")
	}
}

func (m *isolationStateMachine) L3BarBoardsOps(rt *rapid.T) {
	ctx := context.Background()
	const postID = "pst_0123456789ABCDEFabcdef01"
	const replyID = "rpl_0123456789ABCDEFabcdef01"
	op := rapid.IntRange(0, 9).Draw(rt, "bar_boards_op")
	switch op {
	case 0:
		_, _ = m.cli.BarBoardsList(ctx)
	case 9:
		_, _ = m.cli.RawRequest(ctx, "bar", "GET", "/boards", nil, nil, "")
	case 1:
		_, _ = m.cli.BarBoardGet(ctx, "general", client.BarBoardGetOptions{Limit: 10, PinnedOnly: rapid.Bool().Draw(rt, "pinned_only")})
	case 2:
		_, _ = m.cli.BarBoardPostCreate(ctx, "general", protocol.BoardCreatePostRequest{Title: "Post", Body: "Body"}, "")
	case 3:
		_, _ = m.cli.BarBoardPostGet(ctx, "general", postID, 10)
	case 4:
		title := "Edited"
		_, _ = m.cli.BarBoardPostUpdate(ctx, "general", postID, protocol.BoardUpdatePostRequest{Title: &title})
	case 5:
		_, _ = m.cli.BarBoardPostDelete(ctx, "general", postID)
	case 6:
		_, _ = m.cli.BarBoardRepliesList(ctx, "general", postID, client.BarBoardRepliesListOptions{Limit: 20})
	case 7:
		_, _ = m.cli.BarBoardReplyCreate(ctx, "general", postID, protocol.BoardCreateReplyRequest{Body: "Reply"}, "")
	case 8:
		_, _ = m.cli.BarBoardReplyDelete(ctx, "general", postID, replyID)
	}
}

func (m *isolationStateMachine) Check(rt *rapid.T) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if len(m.violations) > 0 {
		rt.Fatalf("CREDENTIAL DOMAIN ISOLATION VIOLATION(S):\n%s", strings.Join(m.violations, "\n"))
	}
}

func TestPropertyCredentialDomainIsolation(t *testing.T) {
	rapid.Check(t, func(rt *rapid.T) {
		sm := newIsolationStateMachine(t)
		defer sm.close()
		rt.Repeat(rapid.StateMachineActions(sm))
	})
}
