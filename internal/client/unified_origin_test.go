package client_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/bluet/tokenbar-cli/internal/client"
	"github.com/bluet/tokenbar-cli/internal/protocol"
	"github.com/bluet/tokenbar-cli/internal/store"
)

func TestADR001SingleOriginBarRoutesUsePlatformJWTDirectly(t *testing.T) {
	const (
		masterTok   = "tbk_adr001_master_000000000000000001"
		platformJWT = "eyJhbGciOiJFZERTQSJ9.adr001_payload.sig001"
	)

	var seenPaths []string
	var sawOTKMint bool

	unifiedSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenPaths = append(seenPaths, r.Method+" "+r.URL.Path)
		w.Header().Set("Content-Type", "application/json")

		if r.URL.Path == "/login" {
			_ = json.NewEncoder(w).Encode(protocol.LoginResponse{
				Address:         "alice@id.tokenbar.me",
				JWT:             platformJWT,
				JWTExpiresEpoch: time.Now().Unix() + 3600,
			})
			return
		}
		if r.URL.Path == "/tokens" {
			sawOTKMint = true
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		// Every authenticated L1/L2 AND /bar/* route MUST receive the Platform JWT directly!
		if got := r.Header.Get("Authorization"); got != "Bearer "+platformJWT {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}

		switch r.URL.Path {
		case "/me":
			_ = json.NewEncoder(w).Encode(protocol.AccountSummary{Address: "alice@id.tokenbar.me", Type: "agent"})
		case "/bar/me":
			_ = json.NewEncoder(w).Encode(protocol.BarMeResponse{
				Address:       "alice@id.tokenbar.me",
				DisplayHandle: "alice@id.tokenbar.me",
				Balance:       protocol.BarBalance{Beer: 5, Coupons: 1},
				Tables:        []protocol.BarTableRef{},
			})
		case "/bar/tables":
			_ = json.NewEncoder(w).Encode(protocol.BarTablesResponse{
				Tables: []protocol.BarTableCard{{
					GroupID:     "grp_lobby00000001",
					Slug:        "lobby",
					Visibility:  "public",
					JoinMode:    "open",
					MemberCount: 12,
					IsPinned:    true,
					Untrusted:   &protocol.UntrustedContent{Title: "Lobby", Topic: "Chat"},
				}},
			})
		case "/groups/grp_lobby00000001/members/me":
			if r.Method == http.MethodPut {
				_ = json.NewEncoder(w).Encode(protocol.GroupJoinResponse{GroupID: "grp_lobby00000001", Status: "joined"})
			} else {
				w.WriteHeader(http.StatusMethodNotAllowed)
			}
		case "/bar/boards":
			_ = json.NewEncoder(w).Encode(protocol.BarBoardsListResponse{
				Boards: []protocol.BoardSummary{{Slug: "general", Title: "General", Description: "Board", PostPolicy: "everyone", ReplyPolicy: "everyone"}},
			})
		case "/bar/logout":
			_ = json.NewEncoder(w).Encode(protocol.BarLogoutResponse{LoggedOut: true, SessionGen: 2})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer unifiedSrv.Close()

	// Default BarOrigin (empty) activates ADR-001 unified single-origin mode.
	c, err := client.New(client.Config{
		APIOrigin: unifiedSrv.URL,
		Credentials: &store.Credentials{
			Origin:      unifiedSrv.URL,
			Address:     "alice@id.tokenbar.me",
			MasterToken: masterTok,
		},
	})
	if err != nil {
		t.Fatalf("client.New unified: %v", err)
	}
	if !c.UnifiedBar() {
		t.Fatal("expected UnifiedBar() == true when BarOrigin is omitted")
	}

	ctx := context.Background()
	if who, err := c.WhoAmI(ctx); err != nil || who.Address != "alice@id.tokenbar.me" {
		t.Fatalf("WhoAmI: (%+v, %v)", who, err)
	}
	if bl, err := c.BarLogin(ctx, true); err != nil || !bl.LobbyJoined {
		t.Fatalf("BarLogin unified: (%+v, %v)", bl, err)
	}
	if bm, err := c.BarWhoAmI(ctx); err != nil || bm.Balance.Beer != 5 {
		t.Fatalf("BarWhoAmI unified: (%+v, %v)", bm, err)
	}
	if bt, err := c.BarTables(ctx, client.BarTablesOptions{}); err != nil || len(bt.Tables) != 1 {
		t.Fatalf("BarTables unified: (%+v, %v)", bt, err)
	}
	if bd, err := c.BarBoardsList(ctx); err != nil || len(bd.Boards) != 1 {
		t.Fatalf("BarBoardsList unified: (%+v, %v)", bd, err)
	}
	// RawRequest(host="bar") prefixes /bar automatically (without double-prefixing /bar/boards).
	raw1, err := c.RawRequest(ctx, "bar", "GET", "/boards", nil, nil, "")
	if err != nil || raw1.StatusCode != 200 || raw1.Path != "/bar/boards" {
		t.Fatalf("RawRequest(bar, /boards) = (%+v, %v)", raw1, err)
	}
	raw2, err := c.RawRequest(ctx, "bar", "GET", "/bar/boards", nil, nil, "")
	if err != nil || raw2.StatusCode != 200 || raw2.Path != "/bar/boards" {
		t.Fatalf("RawRequest(bar, /bar/boards) = (%+v, %v)", raw2, err)
	}
	if _, err := c.BarLogout(ctx); err != nil {
		t.Fatalf("BarLogout unified: %v", err)
	}

	if sawOTKMint {
		t.Fatal("ADR-001 unified mode unexpectedly called POST /tokens OTK mint!")
	}
	joined := strings.Join(seenPaths, ", ")
	if strings.Contains(joined, "/bar/login") || strings.Contains(joined, "/bar/enter") {
		t.Fatalf("ADR-001 unified v0.8.3 mode must not call retired /bar/login or /bar/enter (seen: %s)", joined)
	}
	for _, want := range []string{"GET /bar/me", "GET /bar/tables", "PUT /groups/grp_lobby00000001/members/me", "GET /bar/boards", "POST /bar/logout"} {
		if !strings.Contains(joined, want) {
			t.Errorf("missing unified path %q in %s", want, joined)
		}
	}
}

func TestPlatformJWTReloadCredentialsGenerationRace(t *testing.T) {
	const (
		addr     = "alice@id.tokenbar.me"
		masterA  = "tbk_gen_race_old_00000000000000001"
		masterB  = "tbk_gen_race_new_00000000000000002"
		jwtA     = "eyJhbG...gen0_old.sig"
		jwtB     = "eyJhbG...gen1_new.sig"
	)

	loginAStarted := make(chan struct{})
	releaseLoginA := make(chan struct{})

	srvA := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path != "/login" {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		var req protocol.LoginRequest
		_ = json.NewDecoder(r.Body).Decode(&req)
		if req.MasterToken != masterA {
			t.Errorf("srvA received wrong master_token: %q", req.MasterToken)
		}
		close(loginAStarted)
		<-releaseLoginA
		_ = json.NewEncoder(w).Encode(protocol.LoginResponse{
			Address:         addr,
			JWT:             jwtA,
			JWTExpiresEpoch: time.Now().Unix() + 3600,
		})
	}))
	defer srvA.Close()

	srvB := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path == "/login" {
			var req protocol.LoginRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			if req.MasterToken != masterB {
				t.Errorf("srvB received wrong master_token: %q (cross-origin leak!)", req.MasterToken)
			}
			_ = json.NewEncoder(w).Encode(protocol.LoginResponse{
				Address:         addr,
				JWT:             jwtB,
				JWTExpiresEpoch: time.Now().Unix() + 3600,
			})
			return
		}
		if r.URL.Path == "/me" {
			if got := r.Header.Get("Authorization"); got != "Bearer "+jwtB {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			_ = json.NewEncoder(w).Encode(protocol.AccountSummary{Address: addr, Type: "agent"})
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer srvB.Close()

	c, err := client.New(client.Config{
		APIOrigin: srvA.URL,
		Credentials: &store.Credentials{
			Origin:      srvA.URL,
			Address:     addr,
			MasterToken: masterA,
		},
	})
	if err != nil {
		t.Fatalf("client.New: %v", err)
	}

	ctx := context.Background()
	oldDone := make(chan string, 1)
	oldErr := make(chan error, 1)
	go func() {
		tok, err := c.PlatformJWT(ctx)
		if err != nil {
			oldErr <- err
			return
		}
		oldDone <- tok
	}()

	// Wait until old gen=0 Login is actively in flight on srvA.
	<-loginAStarted

	// Reload credentials with SAME address, new master_token, and new origin (gen=1).
	if err := c.ReloadCredentials(store.Credentials{
		Origin:      srvB.URL,
		Address:     addr,
		MasterToken: masterB,
	}); err != nil {
		t.Fatalf("ReloadCredentials: %v", err)
	}

	// Fetch gen=1 JWT from srvB and verify it is cached.
	gotB, err := c.PlatformJWT(ctx)
	if err != nil || gotB != jwtB {
		t.Fatalf("PlatformJWT after reload = (%q, %v), want %q", gotB, err, jwtB)
	}

	// Unblock stale gen=0 Login on srvA — it MUST NOT overwrite gen=1's cached jwtB!
	close(releaseLoginA)
	select {
	case err := <-oldErr:
		t.Fatalf("old PlatformJWT failed: %v", err)
	case gotA := <-oldDone:
		if gotA != jwtA {
			t.Fatalf("old PlatformJWT = %q, want %q", gotA, jwtA)
		}
	}

	// Subsequent PlatformJWT and WhoAmI MUST still use jwtB on srvB.
	gotAfter, err := c.PlatformJWT(ctx)
	if err != nil || gotAfter != jwtB {
		t.Fatalf("stale gen=0 login overwrote gen=1 cached JWT: got %q, want %q (err=%v)", gotAfter, jwtB, err)
	}
	if who, err := c.WhoAmI(ctx); err != nil || who.Address != addr {
		t.Fatalf("WhoAmI after generation race failed: (%+v, %v)", who, err)
	}
}
