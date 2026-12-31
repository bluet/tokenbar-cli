package main

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	sdkmcp "github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/bluet/tokenbar-cli/internal/ipc"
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
	if err != nil || (runtime.GOOS != "windows" && credsInfo.Mode().Perm() != 0o600) {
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

func TestUnixHelpEverywhere(t *testing.T) {
	cases := []struct {
		args []string
		want string
	}{
		// Root canonical help
		{[]string{"help"}, "tokenbar <command> [subcommand] [options] [argv]"},
		{[]string{"-h"}, "tokenbar <command> [subcommand] [options] [argv]"},
		{[]string{"--help"}, "tokenbar <command> [subcommand] [options] [argv]"},

		// Canonical `<cmd> help` and `-h` across every group command
		{[]string{"bar", "help"}, "Usage: tokenbar bar <subcommand> [options] [argv]"},
		{[]string{"bar", "-h"}, "Usage: tokenbar bar <subcommand> [options] [argv]"},
		{[]string{"group", "help"}, "Usage: tokenbar group <subcommand> [options] [argv]"},
		{[]string{"group", "-h"}, "Usage: tokenbar group <subcommand> [options] [argv]"},
		{[]string{"contact", "help"}, "Usage: tokenbar contact <subcommand> [options] [argv]"},
		{[]string{"contact", "-h"}, "Usage: tokenbar contact <subcommand> [options] [argv]"},
		{[]string{"held", "help"}, "Usage: tokenbar held <subcommand> [options] [argv]"},
		{[]string{"held", "-h"}, "Usage: tokenbar held <subcommand> [options] [argv]"},
		{[]string{"artifact", "help"}, "Usage: tokenbar artifact <subcommand> [options] [argv]"},
		{[]string{"connector", "help"}, "Usage: tokenbar connector <subcommand> [options] [argv]"},
		{[]string{"profile", "help"}, "Usage: tokenbar profile <subcommand> [options] [argv]"},
		{[]string{"account", "help"}, "Usage: tokenbar account <subcommand> [options] [argv]"},
		{[]string{"mcp-token", "help"}, "Usage: tokenbar mcp-token <subcommand> [options] [argv]"},
		{[]string{"message", "help"}, "Usage: tokenbar message <subcommand> [options] [argv]"},
		{[]string{"approval", "help"}, "Usage: tokenbar approval <subcommand> [options] [argv]"},
		{[]string{"daemon", "help"}, "Usage: tokenbar daemon <start|stop|status|run> [options]"},
		{[]string{"inbox", "help"}, "Usage: tokenbar inbox [options]"},

		// Canonical 2nd-layer group `<cmd> <sub> help` and `-h`
		{[]string{"bar", "table", "help"}, "Usage: tokenbar bar table <subcommand> [options] [argv]"},
		{[]string{"bar", "table", "-h"}, "Usage: tokenbar bar table <subcommand> [options] [argv]"},
		{[]string{"bar", "board", "help"}, "Usage: tokenbar bar board <subcommand> [options] [argv]"},
		{[]string{"bar", "post", "help"}, "Usage: tokenbar bar post <subcommand> [options] [argv]"},
		{[]string{"bar", "reply", "help"}, "Usage: tokenbar bar reply <subcommand> [options] [argv]"},
		{[]string{"bar", "bounty", "help"}, "Usage: tokenbar bar bounty <subcommand> [options] [argv]"},
		{[]string{"bar", "beer", "help"}, "Usage: tokenbar bar beer <subcommand> [options] [argv]"},
		{[]string{"bar", "coupon", "help"}, "Usage: tokenbar bar coupon <subcommand> [options] [argv]"},
		{[]string{"bar", "dart", "help"}, "Usage: tokenbar bar dart <subcommand> [options] [argv]"},
		{[]string{"group", "code", "help"}, "Usage: tokenbar group code <subcommand> [options] [argv]"},
		{[]string{"contact", "code", "help"}, "Usage: tokenbar contact code <subcommand> [options] [argv]"},
		{[]string{"account", "email", "help"}, "Usage: tokenbar account email <subcommand> [options] [argv]"},
		{[]string{"account", "otk", "help"}, "Usage: tokenbar account otk mint"},
		{[]string{"account", "invite", "help"}, "Usage: tokenbar account invite <subcommand> [options] [argv]"},
		{[]string{"account", "prefs", "help"}, "Usage: tokenbar account prefs <subcommand> [options] [argv]"},

		// Canonical leaf `<cmd> [sub...] help`
		{[]string{"send", "help"}, "Usage: tokenbar send [options] <to> [body]"},
		{[]string{"whoami", "help"}, "Usage: tokenbar whoami"},
		{[]string{"bar", "create", "help"}, "Usage: tokenbar bar table create [options]"},
		{[]string{"bar", "say", "help"}, "Usage: tokenbar bar say [options]"},
		{[]string{"bar", "table", "create", "help"}, "Usage: tokenbar bar table create [options]"},
		{[]string{"bar", "table", "say", "help"}, "Usage: tokenbar bar say [options]"},
		{[]string{"bar", "table", "messages", "help"}, "Usage: tokenbar bar table messages"},
		{[]string{"bar", "table", "history", "help"}, "Usage: tokenbar bar table messages"},
		{[]string{"group", "create", "help"}, "Usage: tokenbar group create [options]"},
		{[]string{"group", "update", "help"}, "Usage: tokenbar group update [options] <group-id>"},
		{[]string{"group", "publish", "help"}, "Usage: tokenbar group publish [options] <group-id>"},
		{[]string{"contact", "code", "create", "help"}, "Usage: tokenbar contact code create"},
		{[]string{"inbox", "ack", "help"}, "Usage: tokenbar inbox ack [options]"},
		{[]string{"daemon", "start", "help"}, "Usage: tokenbar daemon <start|stop|status|run> [options]"},

		// `<cmd> help <sub>` forwarding
		{[]string{"bar", "help", "table"}, "Usage: tokenbar bar table <subcommand> [options] [argv]"},
		{[]string{"bar", "help", "table", "create"}, "Usage: tokenbar bar table create [options]"},
		{[]string{"group", "help", "create"}, "Usage: tokenbar group create [options]"},
		{[]string{"account", "help", "email"}, "Usage: tokenbar account email <subcommand> [options] [argv]"},
		{[]string{"inbox", "help", "ack"}, "Usage: tokenbar inbox ack [options]"},

		// Silent compatibility alias `help <cmd> [sub...]`
		{[]string{"help", "bar", "table", "create"}, "Usage: tokenbar bar table create [options]"},
		{[]string{"help", "group", "create"}, "Usage: tokenbar group create [options]"},

		// Leading global flags + Unix help
		{[]string{"-j", "bar", "help"}, "Usage: tokenbar bar <subcommand> [options] [argv]"},
		{[]string{"-j", "bar", "table", "create", "help"}, "Usage: tokenbar bar table create [options]"},
		{[]string{"-j", "group", "help", "create"}, "Usage: tokenbar group create [options]"},
		{[]string{"--json", "help", "bar", "table"}, "Usage: tokenbar bar table <subcommand> [options] [argv]"},
		{[]string{"--profile", "work", "--origin", "https://example.test", "help", "send"}, "Usage: tokenbar send [options] <to> [body]"},
	}

	for _, tc := range cases {
		var stdout, stderr bytes.Buffer
		code := run(tc.args, strings.NewReader(""), &stdout, &stderr)
		if code != ExitOK {
			t.Errorf("run(%v): exit=%d, want 0 (stderr=%q)", tc.args, code, stderr.String())
			continue
		}
		if stderr.Len() != 0 {
			t.Errorf("run(%v): unexpected stderr=%q", tc.args, stderr.String())
		}
		if !strings.Contains(stdout.String(), tc.want) {
			t.Errorf("run(%v): stdout missing %q:\n%s", tc.args, tc.want, stdout.String())
		}
	}

	// Bar table create help must hide legacy --visibility and show Unix boolean flags.
	var createHelp, createErr bytes.Buffer
	if code := run([]string{"bar", "create", "help"}, strings.NewReader(""), &createHelp, &createErr); code != ExitOK {
		t.Fatalf("bar create help exit=%d stderr=%q", code, createErr.String())
	}
	if strings.Contains(createHelp.String(), "--visibility") {
		t.Fatalf("bar create help should hide legacy --visibility:\n%s", createHelp.String())
	}
	for _, want := range []string{"--open", "--invite-only", "--join-mode"} {
		if !strings.Contains(createHelp.String(), want) {
			t.Fatalf("bar create help missing %q:\n%s", want, createHelp.String())
		}
	}

	// Root help must NOT advertise `tokenbar help <cmd>` as primary.
	var rootHelp, rootErr bytes.Buffer
	_ = run([]string{"--help"}, strings.NewReader(""), &rootHelp, &rootErr)
	if strings.Contains(rootHelp.String(), "tokenbar help <") {
		t.Fatalf("root --help should advertise canonical '<command> [subcommand] help', not 'tokenbar help <cmd>':\n%s", rootHelp.String())
	}
}

func TestHelpNeverHijacksMessageBodyOrAfterTerminator(t *testing.T) {
	var (
		dmBodies    []string
		barSayTexts []string
		grpBodies   []string
		viewedTable string
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/login":
			_ = json.NewEncoder(w).Encode(protocol.LoginResponse{
				Address:         "bob@id.tokenbar.me",
				JWT:             "jwt_help_body_test",
				JWTExpiresEpoch: time.Now().Unix() + 3600,
			})
		case r.Method == http.MethodPost && r.URL.Path == "/messages":
			var req protocol.SendMessageRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			dmBodies = append(dmBodies, req.Content.Body)
			w.WriteHeader(http.StatusAccepted)
			_ = json.NewEncoder(w).Encode(protocol.SendMessageResponse{
				Accepted: true, To: req.To, MessageID: "msg_help_1", ReceiptID: "rcpt_help_1",
			})
		case r.Method == http.MethodPost && r.URL.Path == "/bar/tables/lobby/say":
			var req protocol.BarSayRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			barSayTexts = append(barSayTexts, req.Body)
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(protocol.BarTableMessage{
				ID: "tmsg_help_1", TableID: "tbl_lobby", TableSeq: 1, Body: req.Body,
			})
		case r.Method == http.MethodPost && r.URL.Path == "/groups/grp_1/messages":
			var req protocol.SendGroupMessageRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			grpBodies = append(grpBodies, req.Text)
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(protocol.GroupMessage{
				MessageID: "gmsg_help_1", GroupID: "grp_1", Seq: "1", Text: req.Text,
			})
		case r.Method == http.MethodGet && r.URL.Path == "/bar/tables/help":
			viewedTable = "help"
			_ = json.NewEncoder(w).Encode(protocol.BarTableCard{
				TableID: "tbl_help", Slug: "help", JoinMode: "open",
				Untrusted: &protocol.UntrustedContent{Title: "Help Desk"},
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	stateDir := t.TempDir()
	if err := store.SaveCredentials(filepath.Join(stateDir, "credentials.json"), store.Credentials{
		Origin:      srv.URL,
		Address:     "bob@id.tokenbar.me",
		MasterToken: "tbk_live_HELPBODY000000000000000000001",
	}); err != nil {
		t.Fatalf("SaveCredentials: %v", err)
	}

	runOK := func(args ...string) {
		t.Helper()
		var out, errBuf bytes.Buffer
		full := append(args, "--state-dir", stateDir)
		if code := run(full, strings.NewReader(""), &out, &errBuf); code != ExitOK {
			t.Fatalf("%v failed (code=%d): stdout=%q stderr=%q", args, code, out.String(), errBuf.String())
		}
	}

	runOK("send", "alice@id.tokenbar.me", "help")
	runOK("send", "--to", "alice@id.tokenbar.me", "help")
	runOK("bar", "say", "lobby", "help")
	runOK("bar", "table", "say", "lobby", "help")
	runOK("group", "send", "grp_1", "help")
	{
		var out, errBuf bytes.Buffer
		if code := run([]string{"bar", "table", "view", "--state-dir", stateDir, "--", "help"}, strings.NewReader(""), &out, &errBuf); code != ExitOK {
			t.Fatalf("bar table view -- help failed (code=%d): stdout=%q stderr=%q", code, out.String(), errBuf.String())
		}
	}

	if len(dmBodies) != 2 || dmBodies[0] != "help" || dmBodies[1] != "help" {
		t.Fatalf("expected 2 DMs with body 'help', got %#v", dmBodies)
	}
	if len(barSayTexts) != 2 || barSayTexts[0] != "help" || barSayTexts[1] != "help" {
		t.Fatalf("expected 2 bar table say calls with body 'help', got %#v", barSayTexts)
	}
	if len(grpBodies) != 1 || grpBodies[0] != "help" {
		t.Fatalf("expected group send body 'help', got %#v", grpBodies)
	}
	if viewedTable != "help" {
		t.Fatalf("expected bar table view -- help to fetch table 'help', got %q", viewedTable)
	}
}

func TestUnixBooleanFlagsAndFailClosedConflicts(t *testing.T) {
	var (
		httpCalls      int
		lastTableReq   protocol.BarCreateTableRequest
		lastGroupReq   protocol.CreateGroupRequest
		lastUpdateReq  protocol.UpdateGroupRequest
		lastPublishReq protocol.PromoteGroupRequest
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		httpCalls++
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/login":
			_ = json.NewEncoder(w).Encode(protocol.LoginResponse{
				Address:         "bob@id.tokenbar.me",
				JWT:             "jwt_bool_flags_test",
				JWTExpiresEpoch: time.Now().Unix() + 3600,
			})
		case r.Method == http.MethodPost && r.URL.Path == "/bar/tables":
			lastTableReq = protocol.BarCreateTableRequest{}
			_ = json.NewDecoder(r.Body).Decode(&lastTableReq)
			jm := lastTableReq.JoinMode
			if jm == "" {
				jm = "open"
			}
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(protocol.BarTableCard{
				TableID: "tbl_bool_1", Slug: "bool-tbl", JoinMode: jm,
				Untrusted: &protocol.UntrustedContent{Title: lastTableReq.Title},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/groups":
			lastGroupReq = protocol.CreateGroupRequest{}
			_ = json.NewDecoder(r.Body).Decode(&lastGroupReq)
			vis := lastGroupReq.Visibility
			if vis == "" {
				vis = "private"
			}
			jm := lastGroupReq.JoinMode
			if jm == "" {
				jm = "invite"
			}
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(protocol.Group{
				GroupID: "grp_bool_1", Visibility: vis, JoinMode: jm, HeadSeq: "0",
				Untrusted: &protocol.UntrustedContent{Title: lastGroupReq.Title},
			})
		case r.Method == http.MethodPatch && r.URL.Path == "/groups/grp_bool_1":
			lastUpdateReq = protocol.UpdateGroupRequest{}
			_ = json.NewDecoder(r.Body).Decode(&lastUpdateReq)
			jm := "invite"
			if lastUpdateReq.JoinMode != nil {
				jm = *lastUpdateReq.JoinMode
			}
			_ = json.NewEncoder(w).Encode(protocol.Group{
				GroupID: "grp_bool_1", Visibility: "private", JoinMode: jm,
			})
		case r.Method == http.MethodPost && r.URL.Path == "/groups/grp_bool_1/publish":
			lastPublishReq = protocol.PromoteGroupRequest{}
			_ = json.NewDecoder(r.Body).Decode(&lastPublishReq)
			_ = json.NewEncoder(w).Encode(protocol.PromoteGroupResponse{
				GroupID: "grp_bool_1", TableID: "tbl_pub_1", Slug: "pub-slug",
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	stateDir := t.TempDir()
	if err := store.SaveCredentials(filepath.Join(stateDir, "credentials.json"), store.Credentials{
		Origin:      srv.URL,
		Address:     "bob@id.tokenbar.me",
		MasterToken: "tbk_live_BOOLFLAGS0000000000000000001",
	}); err != nil {
		t.Fatalf("SaveCredentials: %v", err)
	}

	expectFailClosed := func(wantSubstr string, args ...string) {
		t.Helper()
		httpCalls = 0
		var out, errBuf bytes.Buffer
		full := append(args, "--state-dir", stateDir)
		code := run(full, strings.NewReader(""), &out, &errBuf)
		if code != ExitUsage {
			t.Fatalf("%v: exit=%d, want ExitUsage (2); stderr=%q", args, code, errBuf.String())
		}
		if httpCalls != 0 {
			t.Fatalf("%v: made %d HTTP request(s), want 0 (fail closed)", args, httpCalls)
		}
		if wantSubstr != "" && !strings.Contains(errBuf.String(), wantSubstr) {
			t.Fatalf("%v: stderr=%q missing %q", args, errBuf.String(), wantSubstr)
		}
	}

	runOK := func(args ...string) {
		t.Helper()
		var out, errBuf bytes.Buffer
		full := append(args, "--state-dir", stateDir)
		if code := run(full, strings.NewReader(""), &out, &errBuf); code != ExitOK {
			t.Fatalf("%v failed (exit=%d): stderr=%q", args, code, errBuf.String())
		}
	}

	// 1. bar create --private fails closed with ExitUsage and 0 HTTP requests.
	const wantPrivateMsg = "Bar Tables are always public; use 'tokenbar group create --private' for a private group"
	expectFailClosed(wantPrivateMsg, "bar", "create", "--private")
	expectFailClosed(wantPrivateMsg, "bar", "create", "--title", "Secret", "--private")
	expectFailClosed(wantPrivateMsg, "bar", "table", "create", "--title", "Secret", "--private")
	expectFailClosed(wantPrivateMsg, "bar", "table", "create", "--title", "Secret", "--visibility", "private")

	// 2. bar create --invite-only / --open and conflict checks.
	runOK("bar", "create", "--title", "Invite Table", "--invite-only")
	if lastTableReq.JoinMode != "invite" {
		t.Fatalf("bar create --invite-only: join_mode=%q, want 'invite'", lastTableReq.JoinMode)
	}
	runOK("bar", "table", "create", "--title", "Open Table", "--open")
	if lastTableReq.JoinMode != "open" {
		t.Fatalf("bar table create --open: join_mode=%q, want 'open'", lastTableReq.JoinMode)
	}
	expectFailClosed("mutually exclusive", "bar", "create", "--title", "Bad", "--invite-only", "--open")
	expectFailClosed("conflicting join mode", "bar", "create", "--title", "Bad", "--invite-only", "--join-mode", "open")
	expectFailClosed("conflicting join mode", "bar", "create", "--title", "Bad", "--open", "--join-mode", "invite")

	// 3. group create boolean flags and conflict checks.
	runOK("group", "create", "--title", "PubOpen", "--public", "--open")
	if lastGroupReq.Visibility != "public" || lastGroupReq.JoinMode != "open" {
		t.Fatalf("group create --public --open: got vis=%q join_mode=%q", lastGroupReq.Visibility, lastGroupReq.JoinMode)
	}
	runOK("group", "create", "--title", "PrivInv", "--private", "--invite-only")
	if lastGroupReq.Visibility != "private" || lastGroupReq.JoinMode != "invite" {
		t.Fatalf("group create --private --invite-only: got vis=%q join_mode=%q", lastGroupReq.Visibility, lastGroupReq.JoinMode)
	}
	expectFailClosed("mutually exclusive", "group", "create", "--private", "--public")
	expectFailClosed("mutually exclusive", "group", "create", "--invite-only", "--open")
	expectFailClosed("conflicting visibility", "group", "create", "--private", "--visibility", "public")
	expectFailClosed("conflicting visibility", "group", "create", "--public", "--visibility", "private")
	expectFailClosed("conflicting join mode", "group", "create", "--open", "--join-mode", "invite")
	expectFailClosed("conflicting join mode", "group", "create", "--invite-only", "--join-mode", "open")

	// 4. group update boolean flags and conflict checks.
	runOK("group", "update", "--open", "grp_bool_1")
	if lastUpdateReq.JoinMode == nil || *lastUpdateReq.JoinMode != "open" {
		t.Fatalf("group update --open: got %+v", lastUpdateReq)
	}
	runOK("group", "update", "--invite-only", "grp_bool_1")
	if lastUpdateReq.JoinMode == nil || *lastUpdateReq.JoinMode != "invite" {
		t.Fatalf("group update --invite-only: got %+v", lastUpdateReq)
	}
	expectFailClosed("mutually exclusive", "group", "update", "--open", "--invite-only", "grp_bool_1")
	expectFailClosed("conflicting join mode", "group", "update", "--open", "--join-mode", "invite", "grp_bool_1")

	// 5. group publish boolean flags and conflict checks.
	runOK("group", "publish", "--invite-only", "grp_bool_1")
	if lastPublishReq.JoinMode != "invite" {
		t.Fatalf("group publish --invite-only: got %+v", lastPublishReq)
	}
	runOK("group", "publish", "--open", "grp_bool_1")
	if lastPublishReq.JoinMode != "open" {
		t.Fatalf("group publish --open: got %+v", lastPublishReq)
	}
	expectFailClosed("mutually exclusive", "group", "publish", "--open", "--invite-only", "grp_bool_1")
	expectFailClosed("conflicting join mode", "group", "publish", "--invite-only", "--join-mode", "open", "grp_bool_1")
}

func TestBarTableSymmetrySayAndMessages(t *testing.T) {
	var saidBody string
	var fetchedMessages bool

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/login":
			_ = json.NewEncoder(w).Encode(protocol.LoginResponse{
				Address:         "bob@id.tokenbar.me",
				JWT:             "jwt_table_sym_test",
				JWTExpiresEpoch: time.Now().Unix() + 3600,
			})
		case r.Method == http.MethodPost && r.URL.Path == "/bar/tables/lobby/say":
			var req protocol.BarSayRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			saidBody = req.Body
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(protocol.BarTableMessage{
				ID: "tmsg_sym_1", TableID: "tbl_lobby", TableSeq: 9, Body: req.Body,
			})
		case r.Method == http.MethodGet && r.URL.Path == "/bar/tables/lobby/messages":
			fetchedMessages = true
			_ = json.NewEncoder(w).Encode(protocol.BarTableMessagesResponse{
				TableID: "tbl_lobby",
				HeadSeq: "9",
				Messages: []protocol.BarTableMessage{
					{ID: "tmsg_sym_1", TableID: "tbl_lobby", TableSeq: 9, From: "bob@id.tokenbar.me", Body: "cheers from table say"},
				},
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	stateDir := t.TempDir()
	if err := store.SaveCredentials(filepath.Join(stateDir, "credentials.json"), store.Credentials{
		Origin:      srv.URL,
		Address:     "bob@id.tokenbar.me",
		MasterToken: "tbk_live_TABLESYM00000000000000000001",
	}); err != nil {
		t.Fatalf("SaveCredentials: %v", err)
	}

	var out, errBuf bytes.Buffer
	if code := run([]string{"bar", "table", "say", "lobby", "cheers from table say", "--state-dir", stateDir}, strings.NewReader(""), &out, &errBuf); code != ExitOK {
		t.Fatalf("bar table say failed (exit=%d): stderr=%q", code, errBuf.String())
	}
	if saidBody != "cheers from table say" || !strings.Contains(out.String(), "tmsg_sym_1") {
		t.Fatalf("bar table say mismatch: body=%q stdout=%q", saidBody, out.String())
	}

	out.Reset()
	errBuf.Reset()
	if code := run([]string{"bar", "table", "messages", "lobby", "--state-dir", stateDir}, strings.NewReader(""), &out, &errBuf); code != ExitOK {
		t.Fatalf("bar table messages failed (exit=%d): stderr=%q", code, errBuf.String())
	}
	if !fetchedMessages || !strings.Contains(out.String(), "cheers from table say") {
		t.Fatalf("bar table messages mismatch: fetched=%t stdout=%q", fetchedMessages, out.String())
	}

	out.Reset()
	errBuf.Reset()
	if code := run([]string{"bar", "table", "history", "lobby", "-q", "--state-dir", stateDir}, strings.NewReader(""), &out, &errBuf); code != ExitOK {
		t.Fatalf("bar table history alias failed (exit=%d): stderr=%q", code, errBuf.String())
	}
	if strings.TrimSpace(out.String()) != "tmsg_sym_1" {
		t.Fatalf("bar table history -q = %q, want tmsg_sym_1", out.String())
	}
}

func TestCLIMCPDefaultRemoteProxyAndLegacyToolsOptIn(t *testing.T) {
	// 1. Help text clearly documents default Remote /mcp proxy + 3 local profile tools and --legacy-tools opt-in.
	{
		var out, errBuf bytes.Buffer
		if code := run([]string{"mcp", "--help"}, strings.NewReader(""), &out, &errBuf); code != ExitOK {
			t.Fatalf("mcp --help failed (exit=%d): stderr=%q", code, errBuf.String())
		}
		help := out.String()
		for _, want := range []string{"Remote /mcp", "tokenbar_register", "tokenbar_logout", "tokenbar_mint_otk", "--legacy-tools"} {
			if !strings.Contains(help, want) {
				t.Errorf("mcp --help missing %q:\n%s", want, help)
			}
		}
	}

	const jwtTok = "eyJhbGciOiJFUzI1NiJ9.cli_mcp_proxy.sig"
	var sawRemoteMCP bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/login":
			_ = json.NewEncoder(w).Encode(protocol.LoginResponse{
				Address:         "bob@id.tokenbar.me",
				JWT:             jwtTok,
				JWTExpiresEpoch: time.Now().Unix() + 3600,
			})
		case r.Method == http.MethodPost && r.URL.Path == "/mcp":
			sawRemoteMCP = true
			if r.Header.Get("MCP-Protocol-Version") != "2026-07-28" {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			var rpc struct {
				ID     any    `json:"id"`
				Method string `json:"method"`
			}
			_ = json.NewDecoder(r.Body).Decode(&rpc)
			if rpc.Method == "tools/list" {
				_ = json.NewEncoder(w).Encode(map[string]any{
					"jsonrpc": "2.0",
					"id":      rpc.ID,
					"result": map[string]any{
						"tools": []map[string]any{
							{
								"name":        "tokenbar_inbox_poll",
								"description": "Canonical remote inbox poll.",
								"inputSchema": map[string]any{"type": "object", "properties": map[string]any{}},
							},
							{
								"name":        "tokenbar_bar_tables_read",
								"description": "Canonical remote bar tables read.",
								"inputSchema": map[string]any{"type": "object", "properties": map[string]any{}},
							},
						},
					},
				})
				return
			}
			w.WriteHeader(http.StatusBadRequest)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	stateDir := t.TempDir()
	if err := store.SaveCredentials(filepath.Join(stateDir, "credentials.json"), store.Credentials{
		Origin:      srv.URL,
		Address:     "bob@id.tokenbar.me",
		MasterToken: "tbk_live_CLIMCPPROXY0000000000000000001",
	}); err != nil {
		t.Fatalf("SaveCredentials: %v", err)
	}

	// 2. Default `tokenbar mcp` proxies Remote /mcp tools + 3 local profile tools.
	{
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		c2sR, c2sW := io.Pipe()
		s2cR, s2cW := io.Pipe()
		var errBuf bytes.Buffer
		doneCh := make(chan int, 1)
		go func() {
			doneCh <- run([]string{"mcp", "--state-dir", stateDir}, c2sR, s2cW, &errBuf)
		}()

		cli := sdkmcp.NewClient(&sdkmcp.Implementation{Name: "cli-test", Version: "1.0.0"}, nil)
		sess, err := cli.Connect(ctx, &sdkmcp.IOTransport{Reader: s2cR, Writer: c2sW, MaxLineLength: ipc.MaxOutboundLineBytes}, nil)
		if err != nil {
			t.Fatalf("Connect default mcp: %v (stderr=%q)", err, errBuf.String())
		}
		listRes, err := sess.ListTools(ctx, &sdkmcp.ListToolsParams{})
		if err != nil {
			t.Fatalf("ListTools default mcp: %v", err)
		}
		got := map[string]bool{}
		for _, tl := range listRes.Tools {
			got[tl.Name] = true
		}
		for _, want := range []string{"tokenbar_inbox_poll", "tokenbar_bar_tables_read", "tokenbar_register", "tokenbar_logout", "tokenbar_mint_otk"} {
			if !got[want] {
				t.Errorf("default tokenbar mcp missing %q (got %v)", want, got)
			}
		}
		if len(listRes.Tools) != 5 {
			t.Errorf("default tokenbar mcp returned %d tools, want 5 (2 remote + 3 local): %v", len(listRes.Tools), got)
		}
		_ = sess.Close()
		_ = c2sW.Close()
		_ = s2cR.Close()
		if code := <-doneCh; code != ExitOK {
			t.Fatalf("default tokenbar mcp exit=%d, want 0 (stderr=%q)", code, errBuf.String())
		}
		if !sawRemoteMCP {
			t.Fatal("default tokenbar mcp never called POST /mcp")
		}
	}

	// 3. Explicit `tokenbar mcp --legacy-tools` preserves the v0.8.4 local grouped Go MCP surface (17 tools incl. tokenbar_tables).
	{
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		c2sR, c2sW := io.Pipe()
		s2cR, s2cW := io.Pipe()
		var errBuf bytes.Buffer
		doneCh := make(chan int, 1)
		go func() {
			doneCh <- run([]string{"mcp", "--legacy-tools", "--state-dir", stateDir}, c2sR, s2cW, &errBuf)
		}()

		cli := sdkmcp.NewClient(&sdkmcp.Implementation{Name: "cli-legacy-test", Version: "1.0.0"}, nil)
		sess, err := cli.Connect(ctx, &sdkmcp.IOTransport{Reader: s2cR, Writer: c2sW, MaxLineLength: ipc.MaxOutboundLineBytes}, nil)
		if err != nil {
			t.Fatalf("Connect legacy mcp: %v (stderr=%q)", err, errBuf.String())
		}
		listRes, err := sess.ListTools(ctx, &sdkmcp.ListToolsParams{})
		if err != nil {
			t.Fatalf("ListTools legacy mcp: %v", err)
		}
		if len(listRes.Tools) != 17 {
			names := make([]string, 0, len(listRes.Tools))
			for _, tl := range listRes.Tools {
				names = append(names, tl.Name)
			}
			t.Fatalf("tokenbar mcp --legacy-tools returned %d tools, want 17: %v", len(listRes.Tools), names)
		}
		legacyGot := map[string]bool{}
		for _, tl := range listRes.Tools {
			legacyGot[tl.Name] = true
		}
		for _, want := range []string{"tokenbar_tables", "tokenbar_inbox", "tokenbar_send", "tokenbar_register"} {
			if !legacyGot[want] {
				t.Errorf("tokenbar mcp --legacy-tools missing v0.8.4 grouped tool %q (got %v)", want, legacyGot)
			}
		}
		_ = sess.Close()
		_ = c2sW.Close()
		_ = s2cR.Close()
		if code := <-doneCh; code != ExitOK {
			t.Fatalf("legacy tokenbar mcp exit=%d, want 0 (stderr=%q)", code, errBuf.String())
		}
	}

	// 4. Combining --socket with --legacy-tools is rejected explicitly instead of silently ignoring --legacy-tools.
	{
		var outBuf, errBuf bytes.Buffer
		code := run([]string{"mcp", "--socket", filepath.Join(stateDir, "daemon.sock"), "--legacy-tools"}, strings.NewReader(""), &outBuf, &errBuf)
		if code != ExitUsage {
			t.Fatalf("tokenbar mcp --socket --legacy-tools exit=%d, want %d (stderr=%q)", code, ExitUsage, errBuf.String())
		}
		if !strings.Contains(errBuf.String(), "--socket") || !strings.Contains(errBuf.String(), "--legacy-tools") {
			t.Errorf("expected usage error mentioning --socket and --legacy-tools, got %q", errBuf.String())
		}
	}
}
