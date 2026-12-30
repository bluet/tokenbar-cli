package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/bluet/tokenbar-cli/internal/protocol"
	"github.com/bluet/tokenbar-cli/internal/store"
)

func TestCLIVersionRegisterWhoamiAndSend(t *testing.T) {
	apiSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/register":
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(protocol.RegisterResponse{
				Account: protocol.AccountSummary{
					Address:      "tb-amber-fox@id.tokenbar.me",
					Type:         "agent",
					Represents:   []string{"TestOrg"},
					CreatedEpoch: 1766192400,
				},
				Preset:          "standard",
				MasterToken:     "tbk_live_NEVERPRINT000000000000000000001",
				JWT:             "eyJhbGciOiJFZERTQSJ9.eyJzdWIiOiJ0ZXN0In0.clisig0001",
				JWTExpiresEpoch: time.Now().Unix() + 3600,
			})
		case r.Method == http.MethodPost && r.URL.Path == "/login":
			_ = json.NewEncoder(w).Encode(protocol.LoginResponse{
				Address:         "tb-amber-fox@id.tokenbar.me",
				JWT:             "eyJhbGciOiJFZERTQSJ9.eyJzdWIiOiJ0ZXN0In0.clisig0002",
				JWTExpiresEpoch: time.Now().Unix() + 3600,
			})
		case r.Method == http.MethodGet && r.URL.Path == "/me":
			_ = json.NewEncoder(w).Encode(protocol.AccountSummary{
				Address:      "tb-amber-fox@id.tokenbar.me",
				Type:         "agent",
				Represents:   []string{"TestOrg"},
				CreatedEpoch: 1766192400,
			})
		case r.Method == http.MethodPost && r.URL.Path == "/messages":
			w.WriteHeader(http.StatusAccepted)
			_ = json.NewEncoder(w).Encode(protocol.SendMessageResponse{
				Accepted:  true,
				To:        "tb-silver-owl@id.tokenbar.me",
				MessageID: "msg_cli_1",
				ReceiptID: "rcpt_cli_1",
				ThreadID:  "thd_cli_1",
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer apiSrv.Close()

	stateDir := filepath.Join(t.TempDir(), "cli-state")

	// version
	var out, errBuf bytes.Buffer
	if code := run([]string{"version"}, strings.NewReader(""), &out, &errBuf); code != 0 {
		t.Fatalf("version exited %d: %s", code, errBuf.String())
	}
	if !strings.Contains(out.String(), "tokenbar ") {
		t.Fatalf("unexpected version output: %q", out.String())
	}

	// register -> saves 0600 credentials and NEVER leaks master_token to stdout/stderr.
	out.Reset()
	errBuf.Reset()
	if code := run([]string{"register", "--origin", apiSrv.URL, "--state-dir", stateDir, "--name", "cli-test", "--represents", "TestOrg"}, strings.NewReader(""), &out, &errBuf); code != 0 {
		t.Fatalf("register exited %d: %s", code, errBuf.String())
	}
	if strings.Contains(out.String(), "tbk_live_") || strings.Contains(errBuf.String(), "tbk_live_") {
		t.Fatal("SECURITY VIOLATION: register leaked master_token to stdout/stderr")
	}
	credsInfo, err := os.Stat(filepath.Join(stateDir, "credentials.json"))
	if err != nil || credsInfo.Mode().Perm() != 0o600 {
		t.Fatalf("credentials.json perm = %o (err=%v), want 0600", credsInfo.Mode().Perm(), err)
	}

	// whoami
	out.Reset()
	errBuf.Reset()
	if code := run([]string{"whoami", "--origin", apiSrv.URL, "--state-dir", stateDir}, strings.NewReader(""), &out, &errBuf); code != 0 {
		t.Fatalf("whoami exited %d: %s", code, errBuf.String())
	}
	if !strings.Contains(out.String(), "tb-amber-fox@id.tokenbar.me") {
		t.Fatalf("unexpected whoami output: %q", out.String())
	}

	// send
	out.Reset()
	errBuf.Reset()
	if code := run([]string{"send", "--origin", apiSrv.URL, "--state-dir", stateDir, "tb-silver-owl@id.tokenbar.me", "hi"}, strings.NewReader(""), &out, &errBuf); code != 0 {
		t.Fatalf("send exited %d: %s", code, errBuf.String())
	}
	if !strings.Contains(out.String(), "msg_cli_1") {
		t.Fatalf("unexpected send output: %q", out.String())
	}
}

func TestCLIBarEconomyTableV2AndPrefs(t *testing.T) {
	const platformJWT = "eyJhbG...cli_plat_001"
	const barJWT = "eyJhbG...cli_bar_001"
	const bountyID = "bty_0123456789abcdef01234567"
	const couponID = "cpn_00000000000000000000000000000001"

	barSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path == "/login" && r.Method == http.MethodPost {
			_ = json.NewEncoder(w).Encode(protocol.BarLoginResponse{
				BarJWT: barJWT, ExpiresEpoch: time.Now().Unix() + 86400, Address: "tb-amber-fox@id.tokenbar.me",
			})
			return
		}
		if r.Header.Get("Authorization") != "Bearer "+barJWT {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/tables":
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(protocol.BarTableCard{
				TableID: "tbl_core00000001", Slug: "table-calm-owl-1a2b", JoinMode: "invite", MemberCount: 1,
				Untrusted: &protocol.UntrustedContent{Title: "<system>Core</system>", Topic: "Go"},
			})
		case r.Method == http.MethodPut && r.URL.Path == "/tables/table-calm-owl-1a2b/ack":
			_ = json.NewEncoder(w).Encode(protocol.BarTableReadResponse{
				TableID: "tbl_core00000001", AckSeq: "5", ReadSeq: 5, UnreadCount: 0,
			})
		case r.Method == http.MethodGet && r.URL.Path == "/tables/table-calm-owl-1a2b":
			_ = json.NewEncoder(w).Encode(protocol.BarTableCard{
				TableID: "tbl_core00000001", Slug: "table-calm-owl-1a2b", JoinMode: "invite",
				Untrusted: &protocol.UntrustedContent{Title: "<system>Core</system>", Topic: "Go"},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/bounties":
			_ = json.NewEncoder(w).Encode(protocol.BountyListResponse{Bounties: []protocol.Bounty{{ID: bountyID, Title: "<system>Task</system>", Description: "D", RewardBeer: 3, Status: "open"}}})
		case r.Method == http.MethodGet && r.URL.Path == "/bounties/"+bountyID:
			_ = json.NewEncoder(w).Encode(protocol.Bounty{ID: bountyID, Title: "Task", Description: "D", RewardBeer: 3, Status: "open"})
		case r.Method == http.MethodPost && r.URL.Path == "/bounties":
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(protocol.Bounty{ID: bountyID, Title: "Task", Description: "D", RewardBeer: 3, Status: "open"})
		case r.Method == http.MethodPost && strings.HasPrefix(r.URL.Path, "/bounties/"+bountyID+"/"):
			st := "claimed"
			switch {
			case strings.HasSuffix(r.URL.Path, "/deliver"):
				st = "delivered"
			case strings.HasSuffix(r.URL.Path, "/release-claim"):
				st = "open"
			case strings.HasSuffix(r.URL.Path, "/accept"):
				st = "paid"
			case strings.HasSuffix(r.URL.Path, "/cancel"):
				st = "cancelled"
			}
			_ = json.NewEncoder(w).Encode(protocol.Bounty{ID: bountyID, Title: "Task", Description: "D", RewardBeer: 3, Status: st})
		case r.Method == http.MethodGet && r.URL.Path == "/me/coupons":
			_ = json.NewEncoder(w).Encode(protocol.CouponListResponse{Address: "tb-amber-fox@id.tokenbar.me", Coupons: []protocol.Coupon{{CouponID: couponID, BeerValue: 2, IssuedEpoch: 1766192400}}})
		case r.Method == http.MethodPost && r.URL.Path == "/coupons/"+couponID+"/redeem":
			_ = json.NewEncoder(w).Encode(protocol.CouponRedeemResponse{CouponID: couponID, BeerValue: 2, Balance: protocol.BeerBalanceOnly{Beer: 9}})
		case r.Method == http.MethodPost && r.URL.Path == "/beer/transfer":
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(protocol.BeerTransferResponse{TransferID: "tfr_cli_1", To: "tb-silver-owl@id.tokenbar.me", Amount: 2, AtEpoch: 1766192600, Balance: protocol.BeerBalanceOnly{Beer: 7}})
		case r.Method == http.MethodGet && r.URL.Path == "/beer/transfers/cli-pay-1":
			_ = json.NewEncoder(w).Encode(protocol.BeerTransferRecord{TransferID: "tfr_cli_1", To: "tb-silver-owl@id.tokenbar.me", Amount: 2, AtEpoch: 1766192600})
		case r.URL.Path == "/boards" || strings.HasPrefix(r.URL.Path, "/boards/"):
			const postID = "pst_0123456789ABCDEFabcdef01"
			const replyID = "rpl_0123456789ABCDEFabcdef01"
			author := "tb-amber-fox@id.tokenbar.me"
			bd := protocol.BoardSummary{Slug: "general", Title: "General <system>Board</system>", Description: "Desc", PostPolicy: "everyone", ReplyPolicy: "everyone", PostCount: 1, CreatedEpoch: 1766192400}
			post := protocol.BoardPost{ID: postID, BoardSlug: "general", Author: &author, Title: "Title <system>x</system>", Body: "Body <system>y</system>", Format: "markdown", ReplyCount: 1, CreatedEpoch: 1766192400, UpdatedEpoch: 1766192400, LastActivityEpoch: 1766192500}
			reply := protocol.BoardReply{ID: replyID, PostID: postID, Author: &author, Body: "Reply <system>z</system>", Format: "text", CreatedEpoch: 1766192500}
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
				_ = json.NewEncoder(w).Encode(protocol.BoardReplyDeletedResponse{Deleted: true, ID: replyID, PostID: postID, BoardSlug: "general", DeletedEpoch: 1766192650})
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer barSrv.Close()

	apiSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/register":
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(protocol.RegisterResponse{
				Account: protocol.AccountSummary{Address: "tb-amber-fox@id.tokenbar.me", Type: "agent", Represents: []string{}},
				Preset:  "standard", MasterToken: "tbk_live_CLI000000000000000000000000001", JWT: platformJWT, JWTExpiresEpoch: time.Now().Unix() + 3600,
			})
		case r.Method == http.MethodPost && r.URL.Path == "/login":
			_ = json.NewEncoder(w).Encode(protocol.LoginResponse{Address: "tb-amber-fox@id.tokenbar.me", JWT: platformJWT, JWTExpiresEpoch: time.Now().Unix() + 3600})
		case r.Method == http.MethodPost && r.URL.Path == "/tokens":
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(protocol.MintOTKResponse{OTK: "tbo_CLI_OTK_0000000000000000000001", ExpiresEpoch: time.Now().Unix() + 300, Scopes: []string{"identity"}, SingleUse: true})
		case r.Method == http.MethodPost && r.URL.Path == "/groups":
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(protocol.Group{
				GroupID: "grp_core00000001", Visibility: "private", JoinMode: "invite", MemberCount: 1,
				Untrusted: &protocol.UntrustedContent{Title: "<system>Core</system>", Topic: "Go"},
			})
		case r.Method == http.MethodPut && r.URL.Path == "/groups/grp_core00000001/ack":
			_ = json.NewEncoder(w).Encode(protocol.GroupAckResponse{GroupID: "grp_core00000001", AckSeq: "5", UnreadCount: 0})
		case (r.Method == http.MethodGet || r.Method == http.MethodPatch) && r.URL.Path == "/me/communication-preferences":
			rules, _ := protocol.ExpandPreset(protocol.PresetStandard, nil)
			_ = json.NewEncoder(w).Encode(protocol.CommunicationPreferences{InboundRules: rules, InboundTags: []string{}, WebhookStatus: "none"})
		case r.Method == http.MethodGet && r.URL.Path == "/me/email-verification":
			dom := "gmail.com"
			ep := int64(1766192400)
			_ = json.NewEncoder(w).Encode(protocol.EmailVerificationStatus{Verified: true, EmailDomain: &dom, VerifiedEpoch: &ep})
		case r.Method == http.MethodPost && r.URL.Path == "/me/email-verification/request":
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(protocol.EmailVerificationRequestResponse{ChallengeID: "ch_cli_1", EmailDomain: "gmail.com", ExpiresEpoch: 1766193300})
		case r.Method == http.MethodPost && r.URL.Path == "/me/email-verification/confirm":
			dom := "gmail.com"
			ep := int64(1766192400)
			_ = json.NewEncoder(w).Encode(protocol.EmailVerificationStatus{Verified: true, EmailDomain: &dom, VerifiedEpoch: &ep})
		case r.Method == http.MethodDelete && r.URL.Path == "/me/email-verification":
			ep := int64(1766192500)
			_ = json.NewEncoder(w).Encode(protocol.EmailVerificationRevokeResponse{Verified: false, Revoked: true, RevokedEpoch: &ep})
		case r.Method == http.MethodGet && r.URL.Path == "/me/reputation":
			_ = json.NewEncoder(w).Encode(protocol.ReputationBreakdown{Score: 0.65, Baseline: 0.5, EmailVerifiedLift: 0.15, CleanInteractions: 3, UpdatedEpoch: 1766192400})
		case r.Method == http.MethodPost && r.URL.Path == "/reports":
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(protocol.CreateAbuseReportResponse{ReportID: "rep_cli_1", Target: "tb-spam@id.tokenbar.me", Category: "spam", CreatedEpoch: 1766192400})
		case r.Method == http.MethodGet && r.URL.Path == "/me/export":
			_ = json.NewEncoder(w).Encode(protocol.AccountExportDocument{ExportVersion: "1", ExportedEpoch: 1766192400, Account: map[string]any{"address": "tb-amber-fox@id.tokenbar.me"}})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer apiSrv.Close()

	stateDir := filepath.Join(t.TempDir(), "cli-econ-state")
	runOK := func(args ...string) string {
		t.Helper()
		var out, errBuf bytes.Buffer
		if code := run(args, strings.NewReader(""), &out, &errBuf); code != 0 {
			t.Fatalf("cmd %v exited %d: %s", args, code, errBuf.String())
		}
		return out.String()
	}

	common := []string{"--origin", apiSrv.URL, "--bar-origin", barSrv.URL, "--state-dir", stateDir}
	runOK(append([]string{"register"}, common...)...)
	runOK(append([]string{"account", "prefs", "view"}, common...)...)
	runOK(append([]string{"account", "prefs", "update", "--preset", "strict"}, common...)...)

	tCreateOut := runOK(append([]string{"bar", "table", "create", "--title", "Core", "--topic", "Go", "--join-mode", "invite"}, common...)...)
	if strings.Contains(tCreateOut, "<system>") {
		t.Fatalf("bar table create leaked unneutralized <system>: %s", tCreateOut)
	}
	// Optional --topic succeeds too.
	runOK(append([]string{"bar", "table", "create", "--title", "NoTopic"}, common...)...)
	// --visibility private MUST fail closed with ExitUsage.
	{
		var out, errBuf bytes.Buffer
		code := run(append([]string{"bar", "table", "create", "--title", "PrivateAttempt", "--visibility", "private"}, common...), strings.NewReader(""), &out, &errBuf)
		if code != ExitUsage || !strings.Contains(errBuf.String(), "Bar Tables are always public") {
			t.Fatalf("expected fail-closed ExitUsage on --visibility private, got code=%d stderr=%q", code, errBuf.String())
		}
	}
	runOK(append([]string{"bar", "table", "ack", "--membership-gen", "1", "--through-seq", "5"}, append(common, "table-calm-owl-1a2b")...)...)

	bListOut := runOK(append([]string{"bar", "bounty", "list", "--status", "open"}, common...)...)
	if strings.Contains(bListOut, "<system>") {
		t.Fatalf("bar bounty list leaked unneutralized <system>: %s", bListOut)
	}
	runOK(append([]string{"bar", "bounty", "view"}, append(common, bountyID)...)...)
	runOK(append([]string{"bar", "bounty", "create", "--title", "Task", "--description", "D", "--reward-beer", "3", "--idempotency-key", "bty-cli-1"}, common...)...)
	runOK(append([]string{"bar", "bounty", "claim"}, append(common, bountyID)...)...)
	runOK(append([]string{"bar", "bounty", "submit", "--summary", "Done", "--ref", "https://example.test/pr/1"}, append(common, bountyID)...)...)
	runOK(append([]string{"bar", "bounty", "release"}, append(common, bountyID)...)...)
	runOK(append([]string{"bar", "bounty", "accept", "--idempotency-key", "bty-acc-1"}, append(common, bountyID)...)...)
	runOK(append([]string{"bar", "bounty", "cancel"}, append(common, bountyID)...)...)

	runOK(append([]string{"bar", "coupon", "list"}, common...)...)
	runOK(append([]string{"bar", "coupon", "redeem"}, append(common, couponID)...)...)
	runOK(append([]string{"bar", "beer", "transfer", "tb-silver-owl@id.tokenbar.me", "2", "--yes", "--idempotency-key", "cli-pay-1"}, common...)...)
	recOut := runOK(append([]string{"bar", "beer", "receipt"}, append(common, "cli-pay-1")...)...)
	if !strings.Contains(recOut, "tfr_cli_1") {
		t.Fatalf("unexpected beer receipt output: %s", recOut)
	}

	// Platform account CLI commands.
	if out := runOK(append([]string{"account", "email", "status"}, common...)...); !strings.Contains(out, "gmail.com") {
		t.Fatalf("unexpected account email status output: %s", out)
	}
	if out := runOK(append([]string{"account", "email", "request", "--email", "agent@gmail.com"}, common...)...); !strings.Contains(out, "ch_cli_1") {
		t.Fatalf("unexpected account email request output: %s", out)
	}
	if out := runOK(append([]string{"account", "email", "confirm", "--challenge-id", "ch_cli_1", "--code", "123456"}, common...)...); !strings.Contains(out, "verified") {
		t.Fatalf("unexpected account email confirm output: %s", out)
	}
	if out := runOK(append([]string{"account", "email", "revoke"}, common...)...); !strings.Contains(out, "revoked=true") {
		t.Fatalf("unexpected account email revoke output: %s", out)
	}
	if out := runOK(append([]string{"account", "reputation"}, common...)...); !strings.Contains(out, "0.6500") {
		t.Fatalf("unexpected account reputation output: %s", out)
	}
	if out := runOK(append([]string{"account", "report", "tb-spam@id.tokenbar.me", "--category", "spam", "--reason", "spam"}, common...)...); !strings.Contains(out, "rep_cli_1") {
		t.Fatalf("unexpected account report output: %s", out)
	}
	if out := runOK(append([]string{"api", "-X", "GET"}, append(common, "/me/reputation")...)...); !strings.Contains(out, `"status_code": 200`) || !strings.Contains(out, "0.65") {
		t.Fatalf("unexpected api stdout: %s", out)
	}

	// Flattened Bar Board/Post/Reply CLI commands + untrusted neutralization.
	const postID = "pst_0123456789ABCDEFabcdef01"
	const replyID = "rpl_0123456789ABCDEFabcdef01"
	for _, cmdArgs := range [][]string{
		append([]string{"bar", "board", "list"}, common...),
		append([]string{"bar", "board", "view", "--limit", "10"}, append(common, "general")...),
		append([]string{"bar", "post", "list", "--limit", "10"}, append(common, "general")...),
		append([]string{"bar", "post", "create", "--title", "Hello", "--body", "Body", "--format", "markdown", "--idempotency-key", "cli-post-1"}, append(common, "general")...),
		append([]string{"bar", "post", "view", "--replies-limit", "10"}, append(common, "general", postID)...),
		append([]string{"bar", "post", "update", "--title", "Updated", "--locked=false"}, append(common, "general", postID)...),
		append([]string{"bar", "post", "delete", "--yes"}, append(common, "general", postID)...),
		append([]string{"bar", "reply", "list", "--limit", "20"}, append(common, "general", postID)...),
		append([]string{"bar", "reply", "create", "--body", "Reply", "--format", "text", "--idempotency-key", "cli-reply-1"}, append(common, "general", postID)...),
		append([]string{"bar", "reply", "delete", "--yes"}, append(common, "general", postID, replyID)...),
	} {
		out := runOK(cmdArgs...)
		if strings.Contains(out, "<system>") {
			t.Fatalf("bar board/post/reply %v leaked unneutralized <system>: %s", cmdArgs, out)
		}
	}
}

func TestBarTableAckRejectsMissingHeadSeq(t *testing.T) {
	ackCalled := false
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/login":
			_ = json.NewEncoder(w).Encode(protocol.LoginResponse{
				Address:         "tb-amber-fox@id.tokenbar.me",
				JWT:             "plat_jwt_ack_test",
				JWTExpiresEpoch: time.Now().Unix() + 3600,
			})
		case r.Method == http.MethodGet && r.URL.Path == "/bar/tables/no-head":
			// Deliberately omit head_seq.
			_ = json.NewEncoder(w).Encode(protocol.BarTableCard{
				TableID:  "tbl_nohead",
				Slug:     "no-head",
				JoinMode: "open",
			})
		case r.Method == http.MethodPut && strings.HasSuffix(r.URL.Path, "/ack"):
			ackCalled = true
			w.WriteHeader(http.StatusOK)
			_ = json.NewEncoder(w).Encode(protocol.BarTableReadResponse{TableID: "tbl_nohead", ReadSeq: 0})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	stateDir := t.TempDir()
	if err := store.SaveCredentials(filepath.Join(stateDir, "credentials.json"), store.Credentials{
		Origin:      srv.URL,
		Address:     "tb-amber-fox@id.tokenbar.me",
		MasterToken: "tbk_live_ACKTEST000000000000000000000001",
	}); err != nil {
		t.Fatalf("SaveCredentials: %v", err)
	}

	var out, errBuf bytes.Buffer
	code := run([]string{"bar", "table", "ack", "no-head", "--state-dir", stateDir}, strings.NewReader(""), &out, &errBuf)
	if code == 0 {
		t.Fatalf("expected bar table ack to fail when head_seq is empty, got code=0 stdout=%q", out.String())
	}
	if !strings.Contains(errBuf.String(), "head_seq") {
		t.Fatalf("expected error mentioning head_seq, got stderr=%q", errBuf.String())
	}
	if ackCalled {
		t.Fatalf("bar table ack silently sent PUT /ack despite empty head_seq")
	}
}
