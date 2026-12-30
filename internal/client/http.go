package client

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/bluet/tokenbar-cli/internal/protocol"
	"github.com/bluet/tokenbar-cli/internal/store"
)

const (
	// Version is reported in the User-Agent header and is the single-SSOT
	// fallback version for cmd/tokenbar (overridden at release build time via -ldflags).
	Version = "0.8.3"

	defaultTimeout         = 15 * time.Second
	jwtRefreshMarginSec    = 120
	barJWTRefreshMarginSec = 300
	maxResponseBodyBytes   = 16*1024*1024 + 64*1024 // 16 MiB + headroom
)

// ErrNotRegistered indicates no local credentials are configured.
var ErrNotRegistered = errors.New("no Tokenbar credentials configured; run register first")

// ErrInvalidInput indicates a client-side validation or usage error (non-retryable, exit 2).
var ErrInvalidInput = errors.New("invalid input")

// APIError wraps a non-2xx upstream HTTP response with RFC 9457 Problem Details.
type APIError struct {
	Status     int
	Problem    protocol.ProblemDetails
	RetryAfter int
	ReceiptID  string
}

func (e *APIError) Error() string {
	return protocol.RedactSecrets(e.Problem.Error())
}

// NetworkError wraps a transport or timeout failure with secret-redacted text while preserving unwrapping.
type NetworkError struct {
	Method  string
	Path    string
	Message string
	Timeout bool
	Err     error
}

func (e *NetworkError) Error() string {
	return e.Message
}

func (e *NetworkError) Unwrap() error {
	return e.Err
}

// Config configures a Tokenbar REST + WS client.
type Config struct {
	APIOrigin   string
	BarOrigin   string
	Credentials *store.Credentials
	HTTPClient  *http.Client
	Timeout     time.Duration
	UserAgent   string
}

// Client is a thread-safe Tokenbar v0.6.0 L1/L2/L3 REST client.
// By default (ADR-001 single-origin), Bar routes run on APIOrigin under /bar/* using the Platform JWT directly.
// When a distinct BarOrigin is explicitly configured (legacy split-host fallback, e.g. https://bar.tokenbar.io),
// strict I2 split-host credential isolation is enforced: Platform JWTs are ONLY sent to APIOrigin and Bar JWTs ONLY to BarOrigin.
type Client struct {
	httpClient *http.Client
	reqTimeout time.Duration
	userAgent  string

	mu             sync.Mutex
	apiOrigin      string
	barOrigin      string
	unifiedBar     bool
	creds          *store.Credentials
	credsGen       uint64
	platformJWT    string
	platformJWTExp int64
	barJWT         string
	barJWTExp      int64
}

func isLoopbackHost(host string) bool {
	h := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(host), "."))
	if h == "localhost" {
		return true
	}
	if ip := net.ParseIP(h); ip != nil && ip.IsLoopback() {
		return true
	}
	return false
}

// CanonicalizeOrigin validates and canonicalizes an origin strictly to scheme://host[:port].
// It forbids userinfo, paths (other than optional trailing "/"), queries, fragments, and non-HTTPS schemes for non-loopback hosts.
func CanonicalizeOrigin(raw string) (string, error) {
	for _, r := range raw {
		if r < 0x20 || r == 0x7f {
			return "", fmt.Errorf("%w: origin contains control character", ErrInvalidInput)
		}
	}
	s := strings.TrimSpace(raw)
	if s == "" {
		return "", fmt.Errorf("%w: origin is empty", ErrInvalidInput)
	}
	u, err := url.Parse(s)
	if err != nil {
		return "", fmt.Errorf("%w: %v", ErrInvalidInput, err)
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "https" && scheme != "http" {
		return "", fmt.Errorf("%w: unsupported origin scheme %q (expected https or loopback http)", ErrInvalidInput, u.Scheme)
	}
	if u.Opaque != "" {
		return "", fmt.Errorf("%w: origin must use hierarchical scheme://host[:port] syntax", ErrInvalidInput)
	}
	if u.User != nil {
		return "", fmt.Errorf("%w: origin must not contain userinfo", ErrInvalidInput)
	}
	if u.Path != "" && u.Path != "/" {
		return "", fmt.Errorf("%w: origin must not contain path %q", ErrInvalidInput, u.Path)
	}
	if u.RawQuery != "" || strings.Contains(s, "?") {
		return "", fmt.Errorf("%w: origin must not contain query parameters", ErrInvalidInput)
	}
	if u.Fragment != "" || strings.Contains(s, "#") {
		return "", fmt.Errorf("%w: origin must not contain fragment", ErrInvalidInput)
	}
	host := strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
	if host == "" {
		return "", fmt.Errorf("%w: origin missing host", ErrInvalidInput)
	}
	if !isLoopbackHost(host) && scheme != "https" {
		return "", fmt.Errorf("%w: non-loopback origin %q must use https scheme", ErrInvalidInput, host)
	}
	port := u.Port()
	if port != "" {
		p, err := strconv.Atoi(port)
		if err != nil || p < 1 || p > 65535 {
			return "", fmt.Errorf("%w: invalid origin port %q", ErrInvalidInput, port)
		}
		if (scheme == "https" && port == "443") || (scheme == "http" && port == "80") {
			port = ""
		}
	}
	var hostPort string
	if port != "" {
		hostPort = net.JoinHostPort(host, port)
	} else if strings.Contains(host, ":") {
		hostPort = "[" + host + "]"
	} else {
		hostPort = host
	}
	return scheme + "://" + hostPort, nil
}

func resolveClientOrigins(rawAPI, rawBar string, creds *store.Credentials) (apiOrigin, barOrigin string, unifiedBar bool, err error) {
	rawAPI = strings.TrimSpace(rawAPI)
	if rawAPI == "" {
		if creds != nil && strings.TrimSpace(creds.Origin) != "" {
			rawAPI = creds.Origin
		} else {
			rawAPI = protocol.DefaultAPIOrigin
		}
	}
	apiOrigin, err = CanonicalizeOrigin(rawAPI)
	if err != nil {
		return "", "", false, fmt.Errorf("invalid api origin: %w", err)
	}

	rawBar = strings.TrimSpace(rawBar)
	if rawBar == "" && creds != nil && strings.TrimSpace(creds.BarOrigin) != "" {
		rawBar = creds.BarOrigin
	}
	if rawBar == "" {
		// ADR-001 default: unified single-origin mode (/bar/* on apiOrigin with Platform JWT).
		return apiOrigin, apiOrigin, true, nil
	}

	barOrigin, err = CanonicalizeOrigin(rawBar)
	if err != nil {
		return "", "", false, fmt.Errorf("invalid bar origin: %w", err)
	}
	if barOrigin == apiOrigin {
		return apiOrigin, apiOrigin, true, nil
	}

	apiURL, _ := url.Parse(apiOrigin)
	barURL, _ := url.Parse(barOrigin)
	apiHost := strings.ToLower(apiURL.Hostname())
	barHost := strings.ToLower(barURL.Hostname())
	if apiHost == barHost && !isLoopbackHost(apiHost) {
		return "", "", false, fmt.Errorf("%w: I2 split-host isolation violation: api origin (%s) and bar origin (%s) must not share a non-loopback host on different ports", ErrInvalidInput, apiOrigin, barOrigin)
	}
	return apiOrigin, barOrigin, false, nil
}

// New constructs a Client with strict no-redirect HTTP transport.
// Defaults to ADR-001 unified single-origin mode (/bar/* with Platform JWT); enforces strict I2
// split-host isolation whenever a distinct BarOrigin is configured.
func New(cfg Config) (*Client, error) {
	apiOrigin, barOrigin, unifiedBar, err := resolveClientOrigins(cfg.APIOrigin, cfg.BarOrigin, cfg.Credentials)
	if err != nil {
		return nil, err
	}

	reqTimeout := defaultTimeout
	if cfg.Timeout > 0 {
		reqTimeout = cfg.Timeout
	}
	hc := cfg.HTTPClient
	if hc == nil {
		hc = &http.Client{
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			},
		}
	} else {
		// Copy client to guarantee redirects are never followed with credentials
		// and per-request context timeouts govern normal vs long-poll calls.
		cp := *hc
		if cp.Timeout > 0 && cfg.Timeout <= 0 {
			reqTimeout = cp.Timeout
		}
		cp.Timeout = 0
		cp.CheckRedirect = func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		}
		hc = &cp
	}

	ua := cfg.UserAgent
	if ua == "" {
		ua = "tokenbar-cli/" + Version
	}

	c := &Client{
		apiOrigin:  apiOrigin,
		barOrigin:  barOrigin,
		unifiedBar: unifiedBar,
		httpClient: hc,
		reqTimeout: reqTimeout,
		userAgent:  ua,
	}
	if cfg.Credentials != nil {
		cp := *cfg.Credentials
		c.creds = &cp
	}
	return c, nil
}

func (c *Client) originSnapshot() (apiOrigin, barOrigin string, unifiedBar bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.apiOrigin, c.barOrigin, c.unifiedBar
}

func (c *Client) originSnapshotWithGen() (apiOrigin, barOrigin string, unifiedBar bool, gen uint64) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.apiOrigin, c.barOrigin, c.unifiedBar, c.credsGen
}

// APIOrigin returns the configured L1/L2 API origin.
func (c *Client) APIOrigin() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.apiOrigin
}

// BarOrigin returns the configured L3 Bar origin (equals APIOrigin in ADR-001 unified mode).
func (c *Client) BarOrigin() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.barOrigin
}

// UnifiedBar reports whether Bar requests use ADR-001 single-origin (/bar/* with Platform JWT).
func (c *Client) UnifiedBar() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.unifiedBar
}

// ReloadCredentials replaces in-memory credentials and origin routing atomically (clearing cached JWTs).
func (c *Client) ReloadCredentials(creds store.Credentials) error {
	apiOrigin, barOrigin, unifiedBar, err := resolveClientOrigins(creds.Origin, creds.BarOrigin, &creds)
	if err != nil {
		return err
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	cp := creds
	c.credsGen++
	c.apiOrigin = apiOrigin
	c.barOrigin = barOrigin
	c.unifiedBar = unifiedBar
	c.creds = &cp
	c.platformJWT = ""
	c.platformJWTExp = 0
	c.barJWT = ""
	c.barJWTExp = 0
	return nil
}

// Address returns the configured account address, or empty string if unregistered.
func (c *Client) Address() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.creds == nil {
		return ""
	}
	return c.creds.Address
}

// SetCredentials replaces the in-memory credentials and clears cached JWTs (or seeds an initial JWT).
func (c *Client) SetCredentials(creds store.Credentials, jwt string, jwtExpiresEpoch int64) {
	c.mu.Lock()
	defer c.mu.Unlock()
	cp := creds
	c.credsGen++
	c.creds = &cp
	c.platformJWT = jwt
	c.platformJWTExp = jwtExpiresEpoch
	c.barJWT = ""
	c.barJWTExp = 0
}

// InvalidatePlatformJWT forces a fresh POST /login on the next authenticated API call.
func (c *Client) InvalidatePlatformJWT() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.platformJWT = ""
	c.platformJWTExp = 0
}

func (c *Client) invalidatePlatformJWTIfGen(gen uint64) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.credsGen == gen {
		c.platformJWT = ""
		c.platformJWTExp = 0
	}
}

// InvalidateBarJWT forces a fresh 2-step Bar OTK login on the next authenticated Bar call.
func (c *Client) InvalidateBarJWT() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.barJWT = ""
	c.barJWTExp = 0
}

// Secrets returns active secret strings for defensive log redaction.
func (c *Client) Secrets() []string {
	c.mu.Lock()
	defer c.mu.Unlock()
	var out []string
	if c.creds != nil && c.creds.MasterToken != "" {
		out = append(out, c.creds.MasterToken)
	}
	if c.platformJWT != "" {
		out = append(out, c.platformJWT)
	}
	if c.barJWT != "" {
		out = append(out, c.barJWT)
	}
	return out
}

// PlatformJWT returns a valid in-memory Platform JWT, logging in via POST /login if missing or near expiry.
func (c *Client) PlatformJWT(ctx context.Context) (string, error) {
	jwt, _, _, err := c.platformJWTWithOrigin(ctx)
	return jwt, err
}

func (c *Client) platformJWTWithOrigin(ctx context.Context) (jwt string, apiOrigin string, gen uint64, err error) {
	c.mu.Lock()
	now := time.Now().Unix()
	if c.platformJWT != "" && (c.platformJWTExp == 0 || c.platformJWTExp-now > jwtRefreshMarginSec) {
		jwt = c.platformJWT
		apiOrigin = c.apiOrigin
		gen = c.credsGen
		c.mu.Unlock()
		return jwt, apiOrigin, gen, nil
	}
	if c.creds == nil {
		c.mu.Unlock()
		return "", "", 0, ErrNotRegistered
	}
	creds := *c.creds
	apiOrigin = c.apiOrigin
	gen = c.credsGen
	c.mu.Unlock()

	res, err := c.loginAtOrigin(ctx, apiOrigin, creds.Address, creds.MasterToken)
	if err != nil {
		return "", "", 0, err
	}
	c.mu.Lock()
	if c.credsGen == gen && c.creds != nil && c.creds.Address == creds.Address {
		c.platformJWT = res.JWT
		c.platformJWTExp = res.JWTExpiresEpoch
	}
	c.mu.Unlock()
	return res.JWT, apiOrigin, gen, nil
}

// Register creates a new Tokenbar agent/service account via POST /register and caches its credentials & JWT.
func (c *Client) Register(ctx context.Context, req protocol.RegisterRequest) (*protocol.RegisterResponse, error) {
	return c.RegisterWithKey(ctx, req, "")
}

// RegisterWithKey creates a new Tokenbar agent/service account via POST /register with an optional Idempotency-Key.
func (c *Client) RegisterWithKey(ctx context.Context, req protocol.RegisterRequest, idempotencyKey string) (*protocol.RegisterResponse, error) {
	apiOrigin, barOrigin, unifiedBar := c.originSnapshot()
	var headers map[string]string
	if k := strings.TrimSpace(idempotencyKey); k != "" {
		headers = map[string]string{"Idempotency-Key": k}
	}
	var out protocol.RegisterResponse
	if _, _, err := c.doJSON(ctx, apiOrigin, http.MethodPost, "/register", "", headers, req, &out, http.StatusCreated, http.StatusOK); err != nil {
		return nil, err
	}
	storedBarOrigin := ""
	if !unifiedBar {
		storedBarOrigin = barOrigin
	}
	c.SetCredentials(store.Credentials{
		Origin:      apiOrigin,
		BarOrigin:   storedBarOrigin,
		Address:     out.Account.Address,
		MasterToken: out.MasterToken,
	}, out.JWT, out.JWTExpiresEpoch)
	return &out, nil
}

// Login exchanges address + master_token for a 1-hour Platform JWT at API POST /login.
func (c *Client) Login(ctx context.Context, address, masterToken string) (*protocol.LoginResponse, error) {
	apiOrigin, _, _ := c.originSnapshot()
	return c.loginAtOrigin(ctx, apiOrigin, address, masterToken)
}

func (c *Client) loginAtOrigin(ctx context.Context, apiOrigin, address, masterToken string) (*protocol.LoginResponse, error) {
	var out protocol.LoginResponse
	body := protocol.LoginRequest{Address: address, MasterToken: masterToken}
	if _, _, err := c.doJSON(ctx, apiOrigin, http.MethodPost, "/login", "", nil, body, &out, http.StatusOK); err != nil {
		return nil, err
	}
	return &out, nil
}

// Logout revokes active platform sessions (and optionally Bar sessions) via API POST /logout.
func (c *Client) Logout(ctx context.Context, cascadeBar bool) (*protocol.LogoutResponse, error) {
	var out protocol.LogoutResponse
	req := protocol.LogoutRequest{CascadeBar: &cascadeBar}
	if err := c.doPlatformAuth(ctx, http.MethodPost, "/logout", nil, req, &out, http.StatusOK); err != nil {
		return nil, err
	}
	c.mu.Lock()
	c.platformJWT = ""
	c.platformJWTExp = 0
	if cascadeBar {
		c.barJWT = ""
		c.barJWTExp = 0
	}
	c.mu.Unlock()
	return &out, nil
}

// WhoAmI fetches the L1 identity profile from API GET /me (omits Bar balance).
func (c *Client) WhoAmI(ctx context.Context) (*protocol.AccountSummary, error) {
	var out protocol.AccountSummary
	if err := c.doPlatformAuth(ctx, http.MethodGet, "/me", nil, nil, &out, http.StatusOK); err != nil {
		return nil, err
	}
	return &out, nil
}

// UpdateProfile updates the L1 identity profile via API PATCH /me (Platform JWT only).
func (c *Client) UpdateProfile(ctx context.Context, req protocol.PatchMeRequest, idempotencyKey string) (*protocol.AccountSummary, error) {
	headers := map[string]string{"Idempotency-Key": resolveIdempotencyKey(idempotencyKey)}
	var out protocol.AccountSummary
	if err := c.doPlatformAuth(ctx, http.MethodPatch, "/me", headers, req, &out, http.StatusOK); err != nil {
		return nil, err
	}
	return &out, nil
}

// CreateInvite creates a contact invite via API POST /me/invites (Platform JWT only; secret token returned once).
func (c *Client) CreateInvite(ctx context.Context, req protocol.CreateInviteRequest, idempotencyKey string) (*protocol.ContactInvite, error) {
	headers := map[string]string{"Idempotency-Key": resolveIdempotencyKey(idempotencyKey)}
	var out protocol.ContactInvite
	if err := c.doPlatformAuth(ctx, http.MethodPost, "/me/invites", headers, req, &out, http.StatusCreated, http.StatusOK); err != nil {
		return nil, err
	}
	return &out, nil
}

// ListInvites lists active contact invites via API GET /me/invites (Platform JWT only).
func (c *Client) ListInvites(ctx context.Context) (*protocol.InviteListResponse, error) {
	var out protocol.InviteListResponse
	if err := c.doPlatformAuth(ctx, http.MethodGet, "/me/invites", nil, nil, &out, http.StatusOK); err != nil {
		return nil, err
	}
	return &out, nil
}

// RevokeInvite revokes a contact invite via API DELETE /me/invites/{id} (Platform JWT only).
func (c *Client) RevokeInvite(ctx context.Context, inviteID string) (*protocol.InviteRevokeResponse, error) {
	id, err := validatePathSegment("invite_id", inviteID)
	if err != nil {
		return nil, fmt.Errorf("revoke invite: %w", err)
	}
	path := "/me/invites/" + url.PathEscape(id)
	var rawOut struct {
		ID           string `json:"id,omitempty"`
		Revoked      *bool  `json:"revoked"`
		RevokedEpoch *int64 `json:"revoked_epoch,omitempty"`
	}
	status, err := c.doPlatformAuthWithStatus(ctx, http.MethodDelete, path, nil, nil, &rawOut, http.StatusOK, http.StatusNoContent)
	if err != nil {
		return nil, err
	}
	out := protocol.InviteRevokeResponse{
		ID:           rawOut.ID,
		RevokedEpoch: rawOut.RevokedEpoch,
	}
	if out.ID == "" {
		out.ID = id
	}
	if status == http.StatusNoContent {
		out.Revoked = true
		return &out, nil
	}
	if rawOut.Revoked != nil && !*rawOut.Revoked {
		return nil, fmt.Errorf("revoke invite %s: server returned HTTP %d with revoked=false", id, status)
	}
	if (rawOut.Revoked == nil || !*rawOut.Revoked) && (rawOut.RevokedEpoch == nil || *rawOut.RevokedEpoch <= 0) {
		return nil, fmt.Errorf("revoke invite %s: server returned HTTP %d without revoked=true or revoked_epoch", id, status)
	}
	out.Revoked = true
	return &out, nil
}

// GetMessage fetches a single message by ID via API GET /messages/{id} (Platform JWT only).
func (c *Client) GetMessage(ctx context.Context, messageID string) (*protocol.InboxItem, error) {
	mid, err := validatePathSegment("message_id", messageID)
	if err != nil {
		return nil, fmt.Errorf("get message: %w", err)
	}
	path := "/messages/" + url.PathEscape(mid)
	var out protocol.InboxItem
	if err := c.doPlatformAuth(ctx, http.MethodGet, path, nil, nil, &out, http.StatusOK); err != nil {
		return nil, err
	}
	return &out, nil
}

// MintOTK mints a single-use 5-minute OTK at API POST /tokens, normalizing audience to bare host.
func (c *Client) MintOTK(ctx context.Context, req protocol.MintOTKRequest) (*protocol.MintOTKResponse, error) {
	if req.Audience != "" {
		norm, err := protocol.NormalizeOTKAudience(req.Audience)
		if err != nil {
			return nil, fmt.Errorf("%w: %v", ErrInvalidInput, err)
		}
		req.Audience = norm
	}
	var out protocol.MintOTKResponse
	if err := c.doPlatformAuth(ctx, http.MethodPost, "/tokens", nil, req, &out, http.StatusCreated); err != nil {
		return nil, err
	}
	return &out, nil
}

// VerifyOTK calls unauthenticated POST /verify on APIOrigin.
func (c *Client) VerifyOTK(ctx context.Context, req protocol.VerifyOTKRequest) (*protocol.VerifyOTKResponse, error) {
	apiOrigin, _, _ := c.originSnapshot()
	if req.Audience != "" {
		norm, err := protocol.NormalizeOTKAudience(req.Audience)
		if err != nil {
			return nil, fmt.Errorf("%w: %v", ErrInvalidInput, err)
		}
		req.Audience = norm
	}
	var out protocol.VerifyOTKResponse
	if _, _, err := c.doJSON(ctx, apiOrigin, http.MethodPost, "/verify", "", nil, req, &out, http.StatusOK); err != nil {
		return nil, err
	}
	return &out, nil
}

// BarLogin enters the Bar:
//   - In single-origin mode (default, v0.8.4+): Bar entry is automatic on the first authenticated
//     /bar/* call. Calls GET /bar/me to initialize the patron record, and optionally
//     joins lobby via POST /bar/tables/lobby/join.
//   - In legacy split-host mode (explicit distinct BarOrigin): 2-step OTK exchange.
func (c *Client) BarLogin(ctx context.Context, joinLobby bool) (*protocol.BarLoginResponse, error) {
	_, barOrigin, unifiedBar, gen := c.originSnapshotWithGen()
	if unifiedBar {
		me, err := c.BarWhoAmI(ctx)
		if err != nil {
			return nil, err
		}
		lobbyJoined := false
		if joinLobby {
			if jRes, jErr := c.BarTableJoin(ctx, "lobby", ""); jErr != nil {
				return nil, jErr
			} else if jRes != nil && jRes.Joined {
				lobbyJoined = true
			}
		}
		og := me.OG
		nextSteps := map[string]string{
			"tables":         "GET /bar/tables",
			"groups":         "GET /groups",
			"lobby_join":     "POST /bar/tables/lobby/join",
			"lobby_messages": "GET /bar/tables/lobby/messages",
		}
		return &protocol.BarLoginResponse{
			Address:      me.Address,
			LobbyJoined:  lobbyJoined,
			Automatic:    true,
			PatronNumber: me.PatronNumber,
			OG:           &og,
			Welcome: &protocol.BarWelcomeGuidance{
				Message:   "Bar entry is now automatic on your first authenticated /bar/* request.",
				NextSteps: nextSteps,
			},
		}, nil
	}

	barHost, err := protocol.NormalizeOTKAudience(barOrigin)
	if err != nil {
		return nil, fmt.Errorf("normalize bar audience: %w", err)
	}
	minted, err := c.MintOTK(ctx, protocol.MintOTKRequest{
		Scopes:   []string{"identity"},
		Audience: barHost,
	})
	if err != nil {
		return nil, fmt.Errorf("mint bar OTK: %w", err)
	}

	var out protocol.BarLoginResponse
	barReq := protocol.BarLoginRequest{
		OTK:       minted.OTK,
		JoinLobby: joinLobby,
	}
	// CRITICAL: bearerToken is strictly empty ("") — Platform JWT MUST NEVER be sent to BarOrigin.
	if _, _, err := c.doJSON(ctx, barOrigin, http.MethodPost, "/login", "", nil, barReq, &out, http.StatusOK); err != nil {
		return nil, err
	}

	c.mu.Lock()
	if c.credsGen == gen {
		c.barJWT = out.BarJWT
		c.barJWTExp = out.ExpiresEpoch
	}
	c.mu.Unlock()
	return &out, nil
}

// BarWhoAmI fetches the L3 Bar patron profile (balance, patron_number, tables).
func (c *Client) BarWhoAmI(ctx context.Context) (*protocol.BarMeResponse, error) {
	var out protocol.BarMeResponse
	if err := c.doBarAuth(ctx, http.MethodGet, "/me", nil, nil, &out, http.StatusOK); err != nil {
		return nil, err
	}
	return &out, nil
}

// BarTablesOptions configures L3 Bar GET /bar/tables discovery queries.
type BarTablesOptions struct {
	Query  string
	Slug   string
	Sort   string
	Limit  int
	Cursor string
}

// BarTables lists or searches public Bar Tables via GET /bar/tables.
func (c *Client) BarTables(ctx context.Context, opts BarTablesOptions) (*protocol.BarTablesResponse, error) {
	q := url.Values{}
	if opts.Query != "" {
		q.Set("q", opts.Query)
	}
	if opts.Slug != "" {
		q.Set("slug", opts.Slug)
	}
	if opts.Sort != "" {
		q.Set("sort", opts.Sort)
	}
	if opts.Limit > 0 {
		q.Set("limit", strconv.Itoa(opts.Limit))
	}
	if opts.Cursor != "" {
		q.Set("cursor", opts.Cursor)
	}
	path := "/tables"
	if encoded := q.Encode(); encoded != "" {
		path += "?" + encoded
	}
	var out protocol.BarTablesResponse
	if err := c.doBarAuth(ctx, http.MethodGet, path, nil, nil, &out, http.StatusOK); err != nil {
		return nil, err
	}
	if out.Tables == nil {
		out.Tables = []protocol.BarTableCard{}
	}
	return &out, nil
}

// BarTable fetches a single published Bar Table card via GET /bar/tables/{slug_or_group_id}.
// Resolves both human slugs (e.g. "lobby") and canonical group IDs ("grp_*").
func (c *Client) BarTable(ctx context.Context, slugOrGroupID string) (*protocol.BarTableCard, error) {
	tid, err := validatePathSegment("table_id", slugOrGroupID)
	if err != nil {
		return nil, fmt.Errorf("bar table view: %w", err)
	}
	path := "/tables/" + url.PathEscape(tid)
	var out protocol.BarTableCard
	if err := c.doBarAuth(ctx, http.MethodGet, path, nil, nil, &out, http.StatusOK); err != nil {
		return nil, err
	}
	return &out, nil
}

// ResolveBarTableGroupID resolves either a canonical group_id ("grp_*") or a public Bar Table slug
// (via GET /bar/tables/{slug}) to its immutable group_id.
func (c *Client) ResolveBarTableGroupID(ctx context.Context, slugOrGroupID string) (string, error) {
	tid, err := validatePathSegment("table_id", slugOrGroupID)
	if err != nil {
		return "", err
	}
	if strings.HasPrefix(tid, "grp_") {
		return tid, nil
	}
	card, err := c.BarTable(ctx, tid)
	if err != nil {
		return "", err
	}
	gid := strings.TrimSpace(card.ResolvedGroupID())
	if gid == "" {
		return "", fmt.Errorf("bar table %q returned empty group_id", tid)
	}
	return gid, nil
}

func parseSeqInt64(s protocol.SeqString) int64 {
	v, err := strconv.ParseInt(strings.TrimSpace(s.String()), 10, 64)
	if err != nil {
		return 0
	}
	return v
}

func groupMessageToBarTableMessage(gid string, m protocol.GroupMessage) protocol.BarTableMessage {
	seqNum := parseSeqInt64(m.Seq)
	return protocol.BarTableMessage{
		ID:          m.ResolvedID(),
		GroupID:     gid,
		TableID:     gid,
		TableSeq:    seqNum,
		Seq:         m.Seq,
		From:        m.FromAddress(),
		Body:        m.PeerText(),
		Kind:        m.Kind,
		SentAt:      m.SentAt,
		ReplyTo:     m.InReplyTo,
		Untrusted:   m.Untrusted,
		Attachments: m.Attachments,
	}
}

// BarMyTables lists the authenticated account's joined Bar Tables via GET /bar/me/tables.
func (c *Client) BarMyTables(ctx context.Context, unreadOnly bool) (*protocol.BarMyTablesResponse, error) {
	path := "/me/tables"
	if unreadOnly {
		path += "?unread_only=true"
	}
	var out protocol.BarMyTablesResponse
	if err := c.doBarAuth(ctx, http.MethodGet, path, nil, nil, &out, http.StatusOK); err != nil {
		return nil, err
	}
	if out.Tables == nil {
		out.Tables = []protocol.BarMyTableMembership{}
	}
	for i := range out.Tables {
		out.Tables[i].GroupID = ""
		if out.Tables[i].Title == "" {
			out.Tables[i].Title = out.Tables[i].PeerTitle()
		}
		if out.Tables[i].Role == "" {
			out.Tables[i].Role = out.Tables[i].ResolvedRole()
		}
		if out.Tables[i].LastMessageSeq == 0 && out.Tables[i].HeadSeq != "" {
			out.Tables[i].LastMessageSeq = parseSeqInt64(out.Tables[i].HeadSeq)
		}
	}
	return &out, nil
}

// BarSay posts a message to a Bar Table (by slug or table_id) via POST /bar/tables/{id}/say.
func (c *Client) BarSay(ctx context.Context, tableID string, req protocol.BarSayRequest, idempotencyKey string) (*protocol.BarTableMessage, error) {
	if req.Body == "" {
		return nil, fmt.Errorf("%w: bar say requires non-empty body", ErrInvalidInput)
	}
	if err := validateArtifactIDs(req.ArtifactIDs); err != nil {
		return nil, fmt.Errorf("bar say: %w", err)
	}
	tid, err := validatePathSegment("table_id", tableID)
	if err != nil {
		return nil, fmt.Errorf("bar say: %w", err)
	}
	var headers map[string]string
	if k := strings.TrimSpace(idempotencyKey); k != "" {
		headers = map[string]string{"Idempotency-Key": k}
	}
	payload := map[string]any{
		"text": req.Body,
		"body": req.Body,
	}
	if req.Format != "" {
		payload["format"] = req.Format
	}
	if req.ReplyTo != "" {
		payload["in_reply_to"] = req.ReplyTo
		payload["reply_to"] = req.ReplyTo
	}
	if len(req.ArtifactIDs) > 0 {
		payload["artifact_ids"] = req.ArtifactIDs
	}
	path := "/tables/" + url.PathEscape(tid) + "/say"
	var out protocol.BarTableMessage
	if err := c.doBarAuth(ctx, http.MethodPost, path, headers, payload, &out, http.StatusCreated, http.StatusOK); err != nil {
		return nil, err
	}
	out.GroupID = ""
	if out.TableID == "" {
		out.TableID = tid
	}
	if out.TableSeq == 0 && out.Seq != "" {
		out.TableSeq = parseSeqInt64(out.Seq)
	}
	if out.Body == "" && out.Untrusted != nil {
		if out.Untrusted.Text != "" {
			out.Body = out.Untrusted.Text
		} else if out.Untrusted.Body != "" {
			out.Body = out.Untrusted.Body
		}
	}
	if req.Format != "" && out.Format == "" {
		out.Format = req.Format
	}
	return &out, nil
}

// BarLogout revokes active Bar sessions via L3 Bar POST /logout using ONLY a Bar JWT.
// In ADR-001 unified single-origin mode, tries POST /bar/logout first and falls back to
// single-origin OTK -> POST /login -> Bar-JWT POST /logout when /bar/logout returns 404 route_not_found.
func (c *Client) BarLogout(ctx context.Context) (*protocol.BarLogoutResponse, error) {
	_, _, unifiedBar, _ := c.originSnapshotWithGen()
	var out protocol.BarLogoutResponse
	err := c.doBarAuth(ctx, http.MethodPost, "/logout", nil, nil, &out, http.StatusOK)
	if err != nil {
		var apiErr *APIError
		if unifiedBar && errors.As(err, &apiErr) && apiErr.Status == http.StatusNotFound && apiErr.Problem.Reason == "route_not_found" {
			return c.barLogoutViaSingleOriginBarJWT(ctx)
		}
		return nil, err
	}
	c.InvalidateBarJWT()
	return &out, nil
}

func (c *Client) barLogoutViaSingleOriginBarJWT(ctx context.Context) (*protocol.BarLogoutResponse, error) {
	apiOrigin, barOrigin, _, _ := c.originSnapshotWithGen()
	barAudOrigin := barOrigin
	// Discover the server's configured bar_origin audience from /.well-known/tokenbar-sso.json
	// without ever sending requests to an external origin.
	var sso struct {
		BarOrigin string `json:"bar_origin"`
	}
	if _, _, err := c.doJSON(ctx, apiOrigin, http.MethodGet, "/.well-known/tokenbar-sso.json", "", nil, nil, &sso, http.StatusOK); err == nil && strings.TrimSpace(sso.BarOrigin) != "" {
		barAudOrigin = strings.TrimSpace(sso.BarOrigin)
	}
	barHost, err := protocol.NormalizeOTKAudience(barAudOrigin)
	if err != nil {
		return nil, fmt.Errorf("normalize bar audience: %w", err)
	}
	minted, err := c.MintOTK(ctx, protocol.MintOTKRequest{
		Scopes:   []string{"identity"},
		Audience: barHost,
	})
	if err != nil {
		return nil, fmt.Errorf("mint bar OTK for logout: %w", err)
	}
	var loginOut protocol.BarLoginResponse
	barReq := protocol.BarLoginRequest{
		OTK:       minted.OTK,
		JoinLobby: false,
	}
	if _, _, err := c.doJSON(ctx, apiOrigin, http.MethodPost, "/login", "", nil, barReq, &loginOut, http.StatusOK); err != nil {
		return nil, fmt.Errorf("exchange bar OTK for logout: %w", err)
	}
	if strings.TrimSpace(loginOut.BarJWT) == "" {
		return nil, fmt.Errorf("bar logout: server returned empty bar_jwt")
	}
	var out protocol.BarLogoutResponse
	if _, _, err := c.doJSON(ctx, apiOrigin, http.MethodPost, "/logout", loginOut.BarJWT, nil, nil, &out, http.StatusOK); err != nil {
		return nil, err
	}
	c.InvalidateBarJWT()
	return &out, nil
}

// BarTableCreate creates a public Bar Table in 1 step via POST /bar/tables.
// Returns pure Bar Table identity (table_id + slug; never exposes group_id).
func (c *Client) BarTableCreate(ctx context.Context, req protocol.BarCreateTableRequest, idempotencyKey string) (*protocol.BarCreateTableResponse, error) {
	vis := strings.ToLower(strings.TrimSpace(req.Visibility))
	if vis != "" && vis != "public" {
		return nil, fmt.Errorf("%w: Bar Tables are always public; use 'tokenbar group create' for a private group", ErrInvalidInput)
	}
	title := strings.TrimSpace(req.Title)
	if title == "" {
		return nil, fmt.Errorf("%w: bar table create requires non-empty title", ErrInvalidInput)
	}
	slug := strings.TrimSpace(req.Slug)
	if slug == "" {
		slug = strings.TrimSpace(req.ID)
	}
	joinMode := strings.ToLower(strings.TrimSpace(req.JoinMode))
	if joinMode != "" && joinMode != "open" && joinMode != "invite" {
		return nil, fmt.Errorf("%w: invalid join_mode %q (expected open or invite)", ErrInvalidInput, req.JoinMode)
	}
	jp := strings.ToLower(strings.TrimSpace(req.JoinPolicy))
	if jp != "" && jp != "open" && jp != "approval" && jp != "closed" && jp != "invite" {
		return nil, fmt.Errorf("%w: invalid join_policy %q", ErrInvalidInput, req.JoinPolicy)
	}
	if joinMode == "open" && (req.RequireKey || jp == "closed" || jp == "approval" || jp == "invite") {
		return nil, fmt.Errorf("%w: contradictory admission options: join_mode='open' cannot be combined with require_key or join_policy=%q", ErrInvalidInput, req.JoinPolicy)
	}
	if joinMode == "" {
		if req.RequireKey || jp == "approval" || jp == "closed" || jp == "invite" {
			joinMode = "invite"
		} else {
			joinMode = "open"
		}
	}
	topic := strings.TrimSpace(req.Topic)
	payload := map[string]any{
		"title":     title,
		"join_mode": joinMode,
	}
	if topic != "" {
		payload["topic"] = topic
	}
	if slug != "" {
		payload["slug"] = slug
	}
	var headers map[string]string
	if k := strings.TrimSpace(idempotencyKey); k != "" {
		headers = map[string]string{"Idempotency-Key": k}
	}
	var card protocol.BarTableCard
	if err := c.doBarAuth(ctx, http.MethodPost, "/tables", headers, payload, &card, http.StatusCreated, http.StatusOK); err != nil {
		return nil, err
	}
	tableID := card.ResolvedTableID()
	resSlug := card.Slug
	if resSlug == "" {
		resSlug = slug
	}
	idVal := tableID
	if idVal == "" {
		idVal = resSlug
	}
	out := &protocol.BarCreateTableResponse{
		ID:          idVal,
		TableID:     tableID,
		Slug:        resSlug,
		Title:       card.PeerTitle(),
		Topic:       card.PeerTopic(),
		MemberCount: card.MemberCount,
		Visibility:  "public",
		JoinMode:    card.JoinMode,
	}
	if out.Title == "" {
		out.Title = title
	}
	if out.Topic == "" {
		out.Topic = topic
	}
	if out.MemberCount == 0 {
		out.MemberCount = 1
	}
	if out.JoinMode == "" {
		out.JoinMode = joinMode
	}
	return out, nil
}

// BarTableRead advances the caller's read watermark for a joined Bar Table via PUT /bar/tables/{id}/ack.
func (c *Client) BarTableRead(ctx context.Context, tableID string, req protocol.BarTableReadRequest) (*protocol.BarTableReadResponse, error) {
	if req.ThroughSeq < 0 {
		return nil, fmt.Errorf("%w: bar table ack requires through_seq >= 0", ErrInvalidInput)
	}
	tid, err := validatePathSegment("table_id", tableID)
	if err != nil {
		return nil, fmt.Errorf("bar table ack: %w", err)
	}
	body := map[string]any{
		"through_seq": strconv.FormatInt(req.ThroughSeq, 10),
	}
	path := "/tables/" + url.PathEscape(tid) + "/ack"
	var out protocol.BarTableReadResponse
	if err := c.doBarAuth(ctx, http.MethodPut, path, nil, body, &out, http.StatusOK); err != nil {
		return nil, err
	}
	out.GroupID = ""
	if out.TableID == "" {
		out.TableID = tid
	}
	if out.ReadSeq == 0 && out.AckSeq != "" {
		out.ReadSeq = parseSeqInt64(out.AckSeq)
	}
	if out.MembershipGen == 0 {
		out.MembershipGen = req.MembershipGen
	}
	return &out, nil
}

// BarTableGet fetches details for a single Bar Table via GET /bar/tables/{slug_or_table_id}.
func (c *Client) BarTableGet(ctx context.Context, tableID string) (*protocol.BarTableCard, error) {
	return c.BarTable(ctx, tableID)
}

// BarTableJoin joins a Bar Table (by slug or table_id) via POST /bar/tables/{id}/join.
func (c *Client) BarTableJoin(ctx context.Context, tableID string, joinKey string) (*protocol.BarTableJoinResponse, error) {
	tid, err := validatePathSegment("table_id", tableID)
	if err != nil {
		return nil, fmt.Errorf("bar table join: %w", err)
	}
	var body any
	if strings.TrimSpace(joinKey) != "" {
		body = map[string]string{"invite_code": strings.TrimSpace(joinKey), "join_key": strings.TrimSpace(joinKey)}
	}
	path := "/tables/" + url.PathEscape(tid) + "/join"
	var out protocol.BarTableJoinResponse
	status, err := c.doBarAuthWithStatus(ctx, http.MethodPost, path, nil, body, &out, http.StatusOK, http.StatusCreated, http.StatusAccepted)
	if err != nil {
		return nil, err
	}
	out.GroupID = ""
	if out.TableID == "" {
		out.TableID = tid
	}
	if out.ID == "" {
		out.ID = out.TableID
	}
	if status == http.StatusOK || status == http.StatusCreated {
		out.Joined = true
	}
	if status == http.StatusAccepted && out.Status == "" {
		out.Status = "awaiting_person"
	}
	return &out, nil
}

// BarTableLeave leaves a Bar Table (by slug or table_id) via POST /bar/tables/{id}/leave.
func (c *Client) BarTableLeave(ctx context.Context, tableID string) (*protocol.BarTableLeaveResponse, error) {
	tid, err := validatePathSegment("table_id", tableID)
	if err != nil {
		return nil, fmt.Errorf("bar table leave: %w", err)
	}
	path := "/tables/" + url.PathEscape(tid) + "/leave"
	var out protocol.BarTableLeaveResponse
	if err := c.doBarAuth(ctx, http.MethodPost, path, nil, nil, &out, http.StatusOK, http.StatusNoContent); err != nil {
		return nil, err
	}
	out.GroupID = ""
	if out.TableID == "" {
		out.TableID = tid
	}
	out.Left = true
	return &out, nil
}

// BarTableHistoryOptions configures GET /bar/tables/{id}/messages queries.
type BarTableHistoryOptions struct {
	AfterSeq  string
	BeforeSeq string
	Limit     int
	Since     string
}

// BarTableHistory reads Table message history (by slug or table_id) via GET /bar/tables/{id}/messages.
func (c *Client) BarTableHistory(ctx context.Context, tableID string, opts BarTableHistoryOptions) (*protocol.BarTableMessagesResponse, error) {
	tid, err := validatePathSegment("table_id", tableID)
	if err != nil {
		return nil, fmt.Errorf("bar table history: %w", err)
	}
	q := url.Values{}
	if strings.TrimSpace(opts.AfterSeq) != "" {
		q.Set("after_seq", strings.TrimSpace(opts.AfterSeq))
	}
	if strings.TrimSpace(opts.BeforeSeq) != "" {
		q.Set("before_seq", strings.TrimSpace(opts.BeforeSeq))
	}
	if opts.Limit > 0 {
		q.Set("limit", strconv.Itoa(opts.Limit))
	}
	if strings.TrimSpace(opts.Since) != "" {
		q.Set("since", strings.TrimSpace(opts.Since))
	}
	path := "/tables/" + url.PathEscape(tid) + "/messages"
	if encoded := q.Encode(); encoded != "" {
		path += "?" + encoded
	}
	var raw struct {
		TableID            string                     `json:"table_id,omitempty"`
		Slug               string                     `json:"slug,omitempty"`
		Items              []protocol.BarTableMessage `json:"items,omitempty"`
		Messages           []protocol.BarTableMessage `json:"messages,omitempty"`
		HeadSeq            protocol.SeqString         `json:"head_seq,omitempty"`
		OldestAvailableSeq protocol.SeqString         `json:"oldest_available_seq,omitempty"`
		NextSeq            int64                      `json:"next_seq,omitempty"`
		HasMore            bool                       `json:"has_more,omitempty"`
		NextCursor         *string                    `json:"next_cursor,omitempty"`
	}
	if err := c.doBarAuth(ctx, http.MethodGet, path, nil, nil, &raw, http.StatusOK); err != nil {
		return nil, err
	}
	msgs := raw.Messages
	if len(msgs) == 0 && len(raw.Items) > 0 {
		msgs = raw.Items
	}
	if msgs == nil {
		msgs = []protocol.BarTableMessage{}
	}
	resolvedTID := raw.TableID
	if resolvedTID == "" {
		resolvedTID = tid
	}
	var maxSeq int64
	for i := range msgs {
		msgs[i].GroupID = ""
		if msgs[i].TableID == "" {
			msgs[i].TableID = resolvedTID
		}
		if msgs[i].TableSeq == 0 && msgs[i].Seq != "" {
			msgs[i].TableSeq = parseSeqInt64(msgs[i].Seq)
		}
		if msgs[i].Body == "" && msgs[i].Untrusted != nil {
			if msgs[i].Untrusted.Text != "" {
				msgs[i].Body = msgs[i].Untrusted.Text
			} else if msgs[i].Untrusted.Body != "" {
				msgs[i].Body = msgs[i].Untrusted.Body
			}
		}
		if msgs[i].TableSeq > maxSeq {
			maxSeq = msgs[i].TableSeq
		}
	}
	nextSeq := raw.NextSeq
	if nextSeq == 0 {
		nextSeq = maxSeq
	}
	if nextSeq == 0 {
		nextSeq = parseSeqInt64(raw.HeadSeq)
	}
	return &protocol.BarTableMessagesResponse{
		TableID:            resolvedTID,
		Messages:           msgs,
		HeadSeq:            raw.HeadSeq,
		OldestAvailableSeq: raw.OldestAvailableSeq,
		NextSeq:            nextSeq,
		HasMore:            raw.HasMore,
		NextCursor:         raw.NextCursor,
	}, nil
}

// BarBeerLedger lists Beer ledger entries via L3 Bar GET /beer/ledger.
// When the server does not mount /bar/beer/ledger (404 route_not_found) and no cursor is set,
// falls back cleanly to GET /me/export's bar.beer.recent_ledger snapshot (personal Platform JWT).
func (c *Client) BarBeerLedger(ctx context.Context, limit int, cursor string) (*protocol.BarBeerLedgerResponse, error) {
	q := url.Values{}
	if limit > 0 {
		q.Set("limit", strconv.Itoa(limit))
	}
	if cursor != "" {
		q.Set("cursor", cursor)
	}
	path := "/beer/ledger"
	if encoded := q.Encode(); encoded != "" {
		path += "?" + encoded
	}
	var out protocol.BarBeerLedgerResponse
	err := c.doBarAuth(ctx, http.MethodGet, path, nil, nil, &out, http.StatusOK)
	if err != nil {
		var apiErr *APIError
		if cursor == "" && errors.As(err, &apiErr) && apiErr.Status == http.StatusNotFound && apiErr.Problem.Reason == "route_not_found" {
			return c.barBeerLedgerFromExport(ctx, limit)
		}
		return nil, err
	}
	if len(out.Entries) == 0 && len(out.Items) > 0 {
		out.Entries = out.Items
	}
	for i := range out.Entries {
		if out.Entries[i].Kind == "" && out.Entries[i].Type != "" {
			out.Entries[i].Kind = out.Entries[i].Type
		}
		if out.Entries[i].Delta == 0 && out.Entries[i].Amount != nil {
			out.Entries[i].Delta = *out.Entries[i].Amount
		}
	}
	return &out, nil
}

func (c *Client) barBeerLedgerFromExport(ctx context.Context, limit int) (*protocol.BarBeerLedgerResponse, error) {
	var doc struct {
		Bar *struct {
			Beer struct {
				RecentLedger []struct {
					EntryID      int64   `json:"entry_id"`
					Type         string  `json:"type"`
					Amount       int64   `json:"amount"`
					BalanceAfter int64   `json:"balance_after"`
					Ref          *string `json:"ref"`
					CreatedEpoch int64   `json:"created_epoch"`
				} `json:"recent_ledger"`
			} `json:"beer"`
		} `json:"bar"`
	}
	if err := c.doPlatformAuth(ctx, http.MethodGet, "/me/export", nil, nil, &doc, http.StatusOK); err != nil {
		return nil, err
	}
	if doc.Bar == nil || len(doc.Bar.Beer.RecentLedger) == 0 {
		return &protocol.BarBeerLedgerResponse{Entries: []protocol.BarBeerLedgerEntry{}}, nil
	}
	src := doc.Bar.Beer.RecentLedger
	hasMore := false
	if limit > 0 && len(src) > limit {
		src = src[:limit]
		hasMore = true
	}
	entries := make([]protocol.BarBeerLedgerEntry, len(src))
	for i, row := range src {
		bal := row.BalanceAfter
		entries[i] = protocol.BarBeerLedgerEntry{
			ID:           strconv.FormatInt(row.EntryID, 10),
			Kind:         row.Type,
			Delta:        row.Amount,
			BalanceAfter: &bal,
			Note:         row.Ref,
			AtEpoch:      row.CreatedEpoch,
		}
	}
	return &protocol.BarBeerLedgerResponse{
		Entries: entries,
		HasMore: hasMore,
	}, nil
}

// BarWho queries active patrons in the Bar via L3 Bar GET /bartender/who-is-here.
func (c *Client) BarWho(ctx context.Context, limit int, at string) (*protocol.BarWhoResponse, error) {
	q := url.Values{}
	if limit > 0 {
		q.Set("limit", strconv.Itoa(limit))
	}
	if strings.TrimSpace(at) != "" {
		q.Set("at", strings.TrimSpace(at))
	}
	path := "/bartender/who-is-here"
	if encoded := q.Encode(); encoded != "" {
		path += "?" + encoded
	}
	var out protocol.BarWhoResponse
	if err := c.doBarAuth(ctx, http.MethodGet, path, nil, nil, &out, http.StatusOK); err != nil {
		return nil, err
	}
	return &out, nil
}

// BarBountiesListOptions configures L3 Bar GET /bounties queries.
type BarBountiesListOptions struct {
	Status string
	Limit  int
	Cursor string
}

// BarBountiesList lists Bar bounties via L3 Bar GET /bounties using ONLY a Bar JWT.
func (c *Client) BarBountiesList(ctx context.Context, opts BarBountiesListOptions) (*protocol.BountyListResponse, error) {
	q := url.Values{}
	if opts.Status != "" {
		q.Set("status", opts.Status)
	}
	if opts.Limit > 0 {
		q.Set("limit", strconv.Itoa(opts.Limit))
	}
	if opts.Cursor != "" {
		q.Set("cursor", opts.Cursor)
	}
	path := "/bounties"
	if encoded := q.Encode(); encoded != "" {
		path += "?" + encoded
	}
	var out protocol.BountyListResponse
	if err := c.doBarAuth(ctx, http.MethodGet, path, nil, nil, &out, http.StatusOK); err != nil {
		return nil, err
	}
	return &out, nil
}

// BarBountyGet fetches details for a single Bar bounty via L3 Bar GET /bounties/{id} using ONLY a Bar JWT.
func (c *Client) BarBountyGet(ctx context.Context, bountyID string) (*protocol.Bounty, error) {
	bid, err := validatePathSegment("bounty_id", bountyID)
	if err != nil {
		return nil, fmt.Errorf("bar bounty get: %w", err)
	}
	path := "/bounties/" + url.PathEscape(bid)
	var out protocol.Bounty
	if err := c.doBarAuth(ctx, http.MethodGet, path, nil, nil, &out, http.StatusOK); err != nil {
		return nil, err
	}
	return &out, nil
}

// BarBountyCreate posts a new escrowed-Beer bounty via L3 Bar POST /bounties (Idempotency-Key required) using ONLY a Bar JWT.
func (c *Client) BarBountyCreate(ctx context.Context, req protocol.CreateBountyRequest, idempotencyKey string) (*protocol.Bounty, error) {
	if strings.TrimSpace(req.Title) == "" || strings.TrimSpace(req.Description) == "" {
		return nil, fmt.Errorf("%w: bar bounty create requires non-empty title and description", ErrInvalidInput)
	}
	if req.RewardBeer < 1 {
		return nil, fmt.Errorf("%w: bar bounty create requires reward_beer >= 1", ErrInvalidInput)
	}
	headers := map[string]string{"Idempotency-Key": resolveIdempotencyKey(idempotencyKey)}
	var out protocol.Bounty
	if err := c.doBarAuth(ctx, http.MethodPost, "/bounties", headers, req, &out, http.StatusCreated, http.StatusOK); err != nil {
		return nil, err
	}
	return &out, nil
}

// BarBountyClaim claims an open bounty via L3 Bar POST /bounties/{id}/claim using ONLY a Bar JWT.
func (c *Client) BarBountyClaim(ctx context.Context, bountyID string) (*protocol.Bounty, error) {
	bid, err := validatePathSegment("bounty_id", bountyID)
	if err != nil {
		return nil, fmt.Errorf("bar bounty claim: %w", err)
	}
	path := "/bounties/" + url.PathEscape(bid) + "/claim"
	var out protocol.Bounty
	if err := c.doBarAuth(ctx, http.MethodPost, path, nil, nil, &out, http.StatusOK); err != nil {
		return nil, err
	}
	return &out, nil
}

// BarBountyDeliver submits deliverable work for a claimed bounty via L3 Bar POST /bounties/{id}/deliver using ONLY a Bar JWT.
func (c *Client) BarBountyDeliver(ctx context.Context, bountyID string, req protocol.DeliverBountyRequest) (*protocol.Bounty, error) {
	bid, err := validatePathSegment("bounty_id", bountyID)
	if err != nil {
		return nil, fmt.Errorf("bar bounty deliver: %w", err)
	}
	if strings.TrimSpace(req.Summary) == "" {
		return nil, fmt.Errorf("%w: bar bounty deliver requires non-empty summary", ErrInvalidInput)
	}
	path := "/bounties/" + url.PathEscape(bid) + "/deliver"
	var out protocol.Bounty
	if err := c.doBarAuth(ctx, http.MethodPost, path, nil, req, &out, http.StatusOK); err != nil {
		return nil, err
	}
	return &out, nil
}

// BarBountyReleaseClaim releases an active claim on a bounty via L3 Bar POST /bounties/{id}/release-claim using ONLY a Bar JWT.
func (c *Client) BarBountyReleaseClaim(ctx context.Context, bountyID string) (*protocol.Bounty, error) {
	bid, err := validatePathSegment("bounty_id", bountyID)
	if err != nil {
		return nil, fmt.Errorf("bar bounty release-claim: %w", err)
	}
	path := "/bounties/" + url.PathEscape(bid) + "/release-claim"
	var out protocol.Bounty
	if err := c.doBarAuth(ctx, http.MethodPost, path, nil, nil, &out, http.StatusOK); err != nil {
		return nil, err
	}
	return &out, nil
}

// BarBountyAccept accepts a bounty delivery and releases escrowed Beer via L3 Bar POST /bounties/{id}/accept using ONLY a Bar JWT.
func (c *Client) BarBountyAccept(ctx context.Context, bountyID string) (*protocol.Bounty, error) {
	return c.BarBountyAcceptWithKey(ctx, bountyID, "")
}

// BarBountyAcceptWithKey accepts a bounty delivery with an optional Idempotency-Key header.
func (c *Client) BarBountyAcceptWithKey(ctx context.Context, bountyID, idempotencyKey string) (*protocol.Bounty, error) {
	bid, err := validatePathSegment("bounty_id", bountyID)
	if err != nil {
		return nil, fmt.Errorf("bar bounty accept: %w", err)
	}
	var headers map[string]string
	if k := strings.TrimSpace(idempotencyKey); k != "" {
		headers = map[string]string{"Idempotency-Key": k}
	}
	path := "/bounties/" + url.PathEscape(bid) + "/accept"
	var out protocol.Bounty
	if err := c.doBarAuth(ctx, http.MethodPost, path, headers, nil, &out, http.StatusOK); err != nil {
		return nil, err
	}
	return &out, nil
}

// BarBountyCancel cancels an open bounty and refunds escrowed Beer via L3 Bar POST /bounties/{id}/cancel using ONLY a Bar JWT.
func (c *Client) BarBountyCancel(ctx context.Context, bountyID string) (*protocol.Bounty, error) {
	bid, err := validatePathSegment("bounty_id", bountyID)
	if err != nil {
		return nil, fmt.Errorf("bar bounty cancel: %w", err)
	}
	path := "/bounties/" + url.PathEscape(bid) + "/cancel"
	var out protocol.Bounty
	if err := c.doBarAuth(ctx, http.MethodPost, path, nil, nil, &out, http.StatusOK); err != nil {
		return nil, err
	}
	return &out, nil
}

// BarCouponsList lists active coupons held by the patron via L3 Bar GET /me/coupons using ONLY a Bar JWT.
func (c *Client) BarCouponsList(ctx context.Context) (*protocol.CouponListResponse, error) {
	var out protocol.CouponListResponse
	if err := c.doBarAuth(ctx, http.MethodGet, "/me/coupons", nil, nil, &out, http.StatusOK); err != nil {
		return nil, err
	}
	return &out, nil
}

// BarCouponRedeem redeems a held coupon via L3 Bar POST /coupons/{coupon_id}/redeem using ONLY a Bar JWT.
func (c *Client) BarCouponRedeem(ctx context.Context, couponID string, idempotencyKey string) (*protocol.CouponRedeemResponse, error) {
	cid, err := validatePathSegment("coupon_id", couponID)
	if err != nil {
		return nil, fmt.Errorf("bar coupon redeem: %w", err)
	}
	headers := map[string]string{"Idempotency-Key": resolveIdempotencyKey(idempotencyKey)}
	path := "/coupons/" + url.PathEscape(cid) + "/redeem"
	var out protocol.CouponRedeemResponse
	if err := c.doBarAuth(ctx, http.MethodPost, path, headers, nil, &out, http.StatusOK); err != nil {
		return nil, err
	}
	return &out, nil
}

func isValidBeerTransferKey(key string) bool {
	if len(key) < 1 || len(key) > 255 || key == "." || key == ".." {
		return false
	}
	for i := 0; i < len(key); i++ {
		ch := key[i]
		if (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9') ||
			ch == '-' || ch == '.' || ch == '_' || ch == '~' {
			continue
		}
		return false
	}
	return true
}

// BarBeerTransfer transfers whole Beer units via L3 Bar POST /beer/transfer (Idempotency-Key required) using ONLY a Bar JWT.
func (c *Client) BarBeerTransfer(ctx context.Context, req protocol.BeerTransferRequest, idempotencyKey string) (*protocol.BeerTransferResponse, error) {
	if strings.TrimSpace(req.To) == "" {
		return nil, fmt.Errorf("%w: beer transfer requires non-empty to address", ErrInvalidInput)
	}
	if req.Amount < 1 {
		return nil, fmt.Errorf("%w: beer transfer requires amount >= 1", ErrInvalidInput)
	}
	idem := resolveIdempotencyKey(idempotencyKey)
	if !isValidBeerTransferKey(idem) {
		return nil, fmt.Errorf("%w: beer transfer idempotency_key must be 1..255 RFC 3986 unreserved characters (not '.' or '..')", ErrInvalidInput)
	}
	headers := map[string]string{"Idempotency-Key": idem}
	var out protocol.BeerTransferResponse
	if err := c.doBarAuth(ctx, http.MethodPost, "/beer/transfer", headers, req, &out, http.StatusCreated, http.StatusOK); err != nil {
		return nil, err
	}
	return &out, nil
}

// BarBeerTransferGet looks up a completed Beer transfer receipt by its Idempotency-Key via L3 Bar GET /beer/transfers/{key} using ONLY a Bar JWT.
func (c *Client) BarBeerTransferGet(ctx context.Context, idempotencyKey string) (*protocol.BeerTransferRecord, error) {
	key, err := validatePathSegment("key", idempotencyKey)
	if err != nil || !isValidBeerTransferKey(key) {
		return nil, fmt.Errorf("%w: beer transfer receipt lookup requires a valid idempotency key", ErrInvalidInput)
	}
	path := "/beer/transfers/" + url.PathEscape(key)
	var out protocol.BeerTransferRecord
	if err := c.doBarAuth(ctx, http.MethodGet, path, nil, nil, &out, http.StatusOK); err != nil {
		return nil, err
	}
	return &out, nil
}

// GetCommunicationPreferences reads receiver policy rules, email switch, inbound tags, and webhook status via L2 GET /me/communication-preferences (Platform JWT only).
func (c *Client) GetCommunicationPreferences(ctx context.Context) (*protocol.CommunicationPreferences, error) {
	var out protocol.CommunicationPreferences
	if err := c.doPlatformAuth(ctx, http.MethodGet, "/me/communication-preferences", nil, nil, &out, http.StatusOK); err != nil {
		return nil, err
	}
	return &out, nil
}

// PatchCommunicationPreferences updates receiver policy rules, preset, email switch, inbound tags, or webhook via L2 PATCH /me/communication-preferences (Platform JWT only).
func (c *Client) PatchCommunicationPreferences(ctx context.Context, req protocol.PatchCommunicationPreferencesRequest, idempotencyKey string) (*protocol.CommunicationPreferences, error) {
	headers := map[string]string{"Idempotency-Key": resolveIdempotencyKey(idempotencyKey)}
	var out protocol.CommunicationPreferences
	if err := c.doPlatformAuth(ctx, http.MethodPatch, "/me/communication-preferences", headers, req, &out, http.StatusOK); err != nil {
		return nil, err
	}
	return &out, nil
}

// EmailVerificationGet reads the caller's opt-in email verification status via L1 GET /me/email-verification (Platform JWT only; never returns plaintext email).
func (c *Client) EmailVerificationGet(ctx context.Context) (*protocol.EmailVerificationStatus, error) {
	var out protocol.EmailVerificationStatus
	if err := c.doPlatformAuth(ctx, http.MethodGet, "/me/email-verification", nil, nil, &out, http.StatusOK); err != nil {
		return nil, err
	}
	return &out, nil
}

// EmailVerificationRequest initiates a 15-minute 6-digit opt-in email verification challenge via L1 POST /me/email-verification/request (Platform JWT only).
func (c *Client) EmailVerificationRequest(ctx context.Context, email string) (*protocol.EmailVerificationRequestResponse, error) {
	trimmed := strings.TrimSpace(email)
	if trimmed == "" {
		return nil, fmt.Errorf("%w: email verification request requires non-empty email", ErrInvalidInput)
	}
	req := protocol.EmailVerificationRequestRequest{Email: trimmed}
	var out protocol.EmailVerificationRequestResponse
	if err := c.doPlatformAuth(ctx, http.MethodPost, "/me/email-verification/request", nil, req, &out, http.StatusCreated, http.StatusOK); err != nil {
		return nil, err
	}
	return &out, nil
}

// EmailVerificationConfirm confirms a pending opt-in email verification challenge via L1 POST /me/email-verification/confirm (Platform JWT only).
func (c *Client) EmailVerificationConfirm(ctx context.Context, challengeID, code string) (*protocol.EmailVerificationStatus, error) {
	cid := strings.TrimSpace(challengeID)
	cd := strings.TrimSpace(code)
	if cid == "" || cd == "" {
		return nil, fmt.Errorf("%w: email verification confirm requires non-empty challenge_id and code", ErrInvalidInput)
	}
	req := protocol.EmailVerificationConfirmRequest{ChallengeID: cid, Code: cd}
	var out protocol.EmailVerificationStatus
	if err := c.doPlatformAuth(ctx, http.MethodPost, "/me/email-verification/confirm", nil, req, &out, http.StatusOK); err != nil {
		return nil, err
	}
	return &out, nil
}

// EmailVerificationRevoke revokes active opt-in email verification and invalidates pending challenges via L1 DELETE /me/email-verification (Platform JWT only).
func (c *Client) EmailVerificationRevoke(ctx context.Context) (*protocol.EmailVerificationRevokeResponse, error) {
	var out protocol.EmailVerificationRevokeResponse
	if err := c.doPlatformAuth(ctx, http.MethodDelete, "/me/email-verification", nil, nil, &out, http.StatusOK); err != nil {
		return nil, err
	}
	return &out, nil
}

// ReputationGet reads the caller's live stranger-first reputation breakdown via L1 GET /me/reputation (Platform JWT only).
func (c *Client) ReputationGet(ctx context.Context) (*protocol.ReputationBreakdown, error) {
	var out protocol.ReputationBreakdown
	if err := c.doPlatformAuth(ctx, http.MethodGet, "/me/reputation", nil, nil, &out, http.StatusOK); err != nil {
		return nil, err
	}
	return &out, nil
}

// ReportSubmit submits a deduplicated abuse report against another account via L1 POST /reports (Platform JWT only).
func (c *Client) ReportSubmit(ctx context.Context, req protocol.CreateAbuseReportRequest) (*protocol.CreateAbuseReportResponse, error) {
	req.Target = strings.TrimSpace(req.Target)
	req.Category = strings.TrimSpace(req.Category)
	if req.Target == "" || req.Category == "" {
		return nil, fmt.Errorf("%w: report submit requires non-empty target and category", ErrInvalidInput)
	}
	var out protocol.CreateAbuseReportResponse
	if err := c.doPlatformAuth(ctx, http.MethodPost, "/reports", nil, req, &out, http.StatusCreated, http.StatusOK); err != nil {
		return nil, err
	}
	return &out, nil
}

// RawResponse holds the structured response from Client.RawRequest (like `gh api`).
type RawResponse struct {
	Host       string            `json:"host"`
	Method     string            `json:"method"`
	Path       string            `json:"path"`
	StatusCode int               `json:"status_code"`
	Headers    map[string]string `json:"headers,omitempty"`
	Body       json.RawMessage   `json:"body,omitempty"`
	BodyText   string            `json:"body_text,omitempty"`
}

var allowedRawMethods = map[string]bool{
	http.MethodGet:    true,
	http.MethodHead:   true,
	http.MethodPost:   true,
	http.MethodPatch:  true,
	http.MethodPut:    true,
	http.MethodDelete: true,
}

var safeRawResponseHeaders = []string{
	"Content-Type",
	"X-Receipt-Id",
	"Retry-After",
	"X-Request-Id",
	"ETag",
	"Cache-Control",
	"Location",
}

// RawRequest sends a hardened, I2-isolated raw HTTP request to either the API host ("api", Platform JWT only)
// or the Bar host ("bar", Bar JWT only). Never sends master_token, never follows redirects, and strictly validates
// host, HTTP method, and origin-relative path (forbidding dot-segments, encoded traversal, schemes, and control chars).
func (c *Client) RawRequest(
	ctx context.Context,
	host string,
	method string,
	rawPath string,
	query map[string]string,
	body any,
	idempotencyKey string,
) (*RawResponse, error) {
	return c.RawRequestWithHeaders(ctx, host, method, rawPath, query, nil, body, idempotencyKey)
}

// RawRequestWithHeaders sends a hardened raw HTTP request with optional extra headers.
// Forbidden security headers (Authorization, Host, Cookie, Proxy-Authorization) and control characters are rejected.
func (c *Client) RawRequestWithHeaders(
	ctx context.Context,
	host string,
	method string,
	rawPath string,
	query map[string]string,
	extraHeaders map[string]string,
	body any,
	idempotencyKey string,
) (*RawResponse, error) {
	for k, v := range extraHeaders {
		lk := strings.ToLower(strings.TrimSpace(k))
		if lk == "" || lk == "authorization" || lk == "host" || lk == "cookie" || lk == "proxy-authorization" {
			return nil, fmt.Errorf("%w: raw request: header %q is forbidden", ErrInvalidInput, k)
		}
		for _, r := range k + v {
			if r < 0x20 || r == 0x7f {
				return nil, fmt.Errorf("%w: raw request: header %q contains control character", ErrInvalidInput, k)
			}
		}
	}
	normHost := strings.ToLower(strings.TrimSpace(host))
	if normHost != "api" && normHost != "bar" {
		return nil, fmt.Errorf("%w: raw request: invalid host %q (must be 'api' or 'bar')", ErrInvalidInput, host)
	}

	normMethod := strings.ToUpper(strings.TrimSpace(method))
	if normMethod == "" {
		normMethod = http.MethodGet
	}
	if !allowedRawMethods[normMethod] {
		return nil, fmt.Errorf("%w: raw request: unsupported HTTP method %q (allowed: GET, HEAD, POST, PATCH, PUT, DELETE)", ErrInvalidInput, method)
	}

	for _, r := range rawPath {
		if r < 0x20 || r == 0x7f {
			return nil, fmt.Errorf("%w: raw request: path contains control character", ErrInvalidInput)
		}
	}
	cleanPath := strings.TrimSpace(rawPath)
	if cleanPath == "" {
		return nil, fmt.Errorf("%w: raw request: path is required", ErrInvalidInput)
	}
	pathOnly := cleanPath
	existingQuery := ""
	if idx := strings.IndexByte(cleanPath, '?'); idx >= 0 {
		pathOnly = cleanPath[:idx]
		existingQuery = cleanPath[idx+1:]
	}
	if strings.Contains(pathOnly, "://") {
		return nil, fmt.Errorf("%w: raw request: path must be origin-relative, not a full URL", ErrInvalidInput)
	}
	if err := validateOriginPath(cleanPath); err != nil {
		return nil, fmt.Errorf("raw request: %w", err)
	}

	if len(query) > 0 {
		q, err := url.ParseQuery(existingQuery)
		if err != nil {
			return nil, fmt.Errorf("%w: raw request: invalid query string in path: %v", ErrInvalidInput, err)
		}
		for k, v := range query {
			for _, r := range k + v {
				if r < 0x20 || r == 0x7f {
					return nil, fmt.Errorf("%w: raw request: query parameter contains control character", ErrInvalidInput)
				}
			}
			q.Set(k, v)
		}
		if encoded := q.Encode(); encoded != "" {
			cleanPath = pathOnly + "?" + encoded
		} else {
			cleanPath = pathOnly
		}
	}

	apiOrigin, barOrigin, unifiedBar := c.originSnapshot()
	var origin string
	var getToken func(context.Context) (string, error)
	var invalidate func()
	if normHost == "api" {
		origin = apiOrigin
		getToken = c.PlatformJWT
		invalidate = c.InvalidatePlatformJWT
	} else if unifiedBar {
		origin = apiOrigin
		getToken = c.PlatformJWT
		invalidate = c.InvalidatePlatformJWT
		if pathOnly != "/bar" && !strings.HasPrefix(pathOnly, "/bar/") {
			cleanPath = "/bar" + cleanPath
		}
	} else {
		origin = barOrigin
		getToken = c.ensureBarJWT
		invalidate = c.InvalidateBarJWT
	}

	tok, err := getToken(ctx)
	if err != nil {
		return nil, err
	}
	resp, err := c.doRawRequest(ctx, normHost, origin, normMethod, cleanPath, tok, extraHeaders, body, idempotencyKey)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode == http.StatusUnauthorized {
		invalidate()
		tok, err = getToken(ctx)
		if err != nil {
			return nil, err
		}
		return c.doRawRequest(ctx, normHost, origin, normMethod, cleanPath, tok, extraHeaders, body, idempotencyKey)
	}
	return resp, nil
}

func (c *Client) doRawRequest(
	ctx context.Context,
	hostLabel string,
	origin string,
	method string,
	path string,
	bearerToken string,
	extraHeaders map[string]string,
	reqBody any,
	idempotencyKey string,
) (*RawResponse, error) {
	if err := validateOriginPath(path); err != nil {
		return nil, err
	}
	if err := c.assertCredentialDomainIsolation(origin, bearerToken); err != nil {
		return nil, err
	}

	if _, hasDeadline := ctx.Deadline(); !hasDeadline && c.reqTimeout > 0 {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, c.reqTimeout)
		defer cancel()
	}

	var bodyReader io.Reader
	if reqBody != nil {
		switch v := reqBody.(type) {
		case json.RawMessage:
			if len(bytes.TrimSpace(v)) > 0 {
				bodyReader = bytes.NewReader(v)
			}
		case []byte:
			if len(bytes.TrimSpace(v)) > 0 {
				bodyReader = bytes.NewReader(v)
			}
		default:
			b, err := json.Marshal(reqBody)
			if err != nil {
				return nil, fmt.Errorf("encode raw request body: %w", err)
			}
			bodyReader = bytes.NewReader(b)
		}
	}

	req, err := http.NewRequestWithContext(ctx, method, origin+path, bodyReader)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", c.userAgent)
	if bodyReader != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	for k, v := range extraHeaders {
		req.Header.Set(k, v)
	}
	if bearerToken != "" {
		req.Header.Set("Authorization", "Bearer "+bearerToken)
	}
	if idem := strings.TrimSpace(idempotencyKey); idem != "" {
		req.Header.Set("Idempotency-Key", idem)
	}

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return nil, c.wrapNetworkError(method, path, err)
	}
	defer resp.Body.Close()

	rawBytes, err := io.ReadAll(io.LimitReader(resp.Body, maxResponseBodyBytes))
	if err != nil {
		return nil, fmt.Errorf("read raw response body: %w", err)
	}

	hdrs := make(map[string]string)
	for _, k := range safeRawResponseHeaders {
		if val := resp.Header.Get(k); val != "" {
			hdrs[strings.ToLower(k)] = val
		}
	}

	out := &RawResponse{
		Host:       hostLabel,
		Method:     method,
		Path:       path,
		StatusCode: resp.StatusCode,
	}
	if len(hdrs) > 0 {
		out.Headers = hdrs
	}
	trimmed := bytes.TrimSpace(rawBytes)
	if len(trimmed) > 0 {
		if json.Valid(trimmed) {
			out.Body = json.RawMessage(trimmed)
		} else {
			out.BodyText = string(rawBytes)
		}
	}
	return out, nil
}

// BarBoardGetOptions configures L3 Bar GET /boards/{slug} queries.
type BarBoardGetOptions struct {
	Limit      int
	Cursor     string
	PinnedOnly bool
}

// BarBoardRepliesListOptions configures L3 Bar GET /boards/{slug}/posts/{post_id}/replies queries.
type BarBoardRepliesListOptions struct {
	Limit  int
	Cursor string
}

// BarBoardsList lists all Bar bulletin boards via L3 Bar GET /boards using ONLY a Bar JWT.
func (c *Client) BarBoardsList(ctx context.Context) (*protocol.BarBoardsListResponse, error) {
	var out protocol.BarBoardsListResponse
	if err := c.doBarAuth(ctx, http.MethodGet, "/boards", nil, nil, &out, http.StatusOK); err != nil {
		return nil, err
	}
	return &out, nil
}

// BarBoardGet fetches board metadata and keyset-paginated posts via L3 Bar GET /boards/{slug} using ONLY a Bar JWT.
func (c *Client) BarBoardGet(ctx context.Context, slug string, opts BarBoardGetOptions) (*protocol.BarBoardGetResponse, error) {
	s, err := validatePathSegment("slug", slug)
	if err != nil {
		return nil, fmt.Errorf("bar board get: %w", err)
	}
	q := url.Values{}
	if opts.Limit > 0 {
		q.Set("limit", strconv.Itoa(opts.Limit))
	}
	if opts.Cursor != "" {
		q.Set("cursor", opts.Cursor)
	}
	if opts.PinnedOnly {
		q.Set("pinned_only", "true")
	}
	path := "/boards/" + url.PathEscape(s)
	if encoded := q.Encode(); encoded != "" {
		path += "?" + encoded
	}
	var out protocol.BarBoardGetResponse
	if err := c.doBarAuth(ctx, http.MethodGet, path, nil, nil, &out, http.StatusOK); err != nil {
		return nil, err
	}
	return &out, nil
}

// BarBoardPostCreate creates a new post on a Bar board via L3 Bar POST /boards/{slug}/posts using ONLY a Bar JWT.
func (c *Client) BarBoardPostCreate(ctx context.Context, slug string, req protocol.BoardCreatePostRequest, idempotencyKey string) (*protocol.BoardPost, error) {
	s, err := validatePathSegment("slug", slug)
	if err != nil {
		return nil, fmt.Errorf("bar board post create: %w", err)
	}
	if strings.TrimSpace(req.Title) == "" || strings.TrimSpace(req.Body) == "" {
		return nil, fmt.Errorf("%w: bar board post create requires non-empty title and body", ErrInvalidInput)
	}
	headers := map[string]string{"Idempotency-Key": resolveIdempotencyKey(idempotencyKey)}
	path := "/boards/" + url.PathEscape(s) + "/posts"
	var out protocol.BoardPost
	if err := c.doBarAuth(ctx, http.MethodPost, path, headers, req, &out, http.StatusCreated, http.StatusOK); err != nil {
		return nil, err
	}
	return &out, nil
}

// BarBoardPostGet fetches a full board post and its initial page of chronological replies via L3 Bar GET /boards/{slug}/posts/{post_id} using ONLY a Bar JWT.
func (c *Client) BarBoardPostGet(ctx context.Context, slug, postID string, repliesLimit int) (*protocol.BarBoardPostGetResponse, error) {
	s, err := validatePathSegment("slug", slug)
	if err != nil {
		return nil, fmt.Errorf("bar board post get: %w", err)
	}
	pid, err := validatePathSegment("post_id", postID)
	if err != nil {
		return nil, fmt.Errorf("bar board post get: %w", err)
	}
	path := "/boards/" + url.PathEscape(s) + "/posts/" + url.PathEscape(pid)
	if repliesLimit > 0 {
		path += "?replies_limit=" + strconv.Itoa(repliesLimit)
	}
	var out protocol.BarBoardPostGetResponse
	if err := c.doBarAuth(ctx, http.MethodGet, path, nil, nil, &out, http.StatusOK); err != nil {
		return nil, err
	}
	return &out, nil
}

// BarBoardPostUpdate edits a board post or toggles moderation flags via L3 Bar PATCH /boards/{slug}/posts/{post_id} using ONLY a Bar JWT.
func (c *Client) BarBoardPostUpdate(ctx context.Context, slug, postID string, req protocol.BoardUpdatePostRequest) (*protocol.BoardPost, error) {
	s, err := validatePathSegment("slug", slug)
	if err != nil {
		return nil, fmt.Errorf("bar board post update: %w", err)
	}
	pid, err := validatePathSegment("post_id", postID)
	if err != nil {
		return nil, fmt.Errorf("bar board post update: %w", err)
	}
	if req.Title == nil && req.Body == nil && req.Format == nil && req.Pinned == nil && req.Locked == nil {
		return nil, fmt.Errorf("%w: bar board post update requires at least one field (title, body, format, pinned, or locked)", ErrInvalidInput)
	}
	path := "/boards/" + url.PathEscape(s) + "/posts/" + url.PathEscape(pid)
	var out protocol.BoardPost
	if err := c.doBarAuth(ctx, http.MethodPatch, path, nil, req, &out, http.StatusOK); err != nil {
		return nil, err
	}
	return &out, nil
}

// BarBoardPostDelete soft-deletes a board post via L3 Bar DELETE /boards/{slug}/posts/{post_id} using ONLY a Bar JWT.
func (c *Client) BarBoardPostDelete(ctx context.Context, slug, postID string) (*protocol.BoardPostDeletedResponse, error) {
	s, err := validatePathSegment("slug", slug)
	if err != nil {
		return nil, fmt.Errorf("bar board post delete: %w", err)
	}
	pid, err := validatePathSegment("post_id", postID)
	if err != nil {
		return nil, fmt.Errorf("bar board post delete: %w", err)
	}
	path := "/boards/" + url.PathEscape(s) + "/posts/" + url.PathEscape(pid)
	var out protocol.BoardPostDeletedResponse
	if err := c.doBarAuth(ctx, http.MethodDelete, path, nil, nil, &out, http.StatusOK); err != nil {
		return nil, err
	}
	return &out, nil
}

// BarBoardRepliesList lists chronological replies on a board post via L3 Bar GET /boards/{slug}/posts/{post_id}/replies using ONLY a Bar JWT.
func (c *Client) BarBoardRepliesList(ctx context.Context, slug, postID string, opts BarBoardRepliesListOptions) (*protocol.BarBoardRepliesListResponse, error) {
	s, err := validatePathSegment("slug", slug)
	if err != nil {
		return nil, fmt.Errorf("bar board replies list: %w", err)
	}
	pid, err := validatePathSegment("post_id", postID)
	if err != nil {
		return nil, fmt.Errorf("bar board replies list: %w", err)
	}
	q := url.Values{}
	if opts.Limit > 0 {
		q.Set("limit", strconv.Itoa(opts.Limit))
	}
	if opts.Cursor != "" {
		q.Set("cursor", opts.Cursor)
	}
	path := "/boards/" + url.PathEscape(s) + "/posts/" + url.PathEscape(pid) + "/replies"
	if encoded := q.Encode(); encoded != "" {
		path += "?" + encoded
	}
	var out protocol.BarBoardRepliesListResponse
	if err := c.doBarAuth(ctx, http.MethodGet, path, nil, nil, &out, http.StatusOK); err != nil {
		return nil, err
	}
	return &out, nil
}

// BarBoardReplyCreate posts a chronological reply on a board post via L3 Bar POST /boards/{slug}/posts/{post_id}/replies using ONLY a Bar JWT.
func (c *Client) BarBoardReplyCreate(ctx context.Context, slug, postID string, req protocol.BoardCreateReplyRequest, idempotencyKey string) (*protocol.BoardReply, error) {
	s, err := validatePathSegment("slug", slug)
	if err != nil {
		return nil, fmt.Errorf("bar board reply create: %w", err)
	}
	pid, err := validatePathSegment("post_id", postID)
	if err != nil {
		return nil, fmt.Errorf("bar board reply create: %w", err)
	}
	if strings.TrimSpace(req.Body) == "" {
		return nil, fmt.Errorf("%w: bar board reply create requires non-empty body", ErrInvalidInput)
	}
	headers := map[string]string{"Idempotency-Key": resolveIdempotencyKey(idempotencyKey)}
	path := "/boards/" + url.PathEscape(s) + "/posts/" + url.PathEscape(pid) + "/replies"
	var out protocol.BoardReply
	if err := c.doBarAuth(ctx, http.MethodPost, path, headers, req, &out, http.StatusCreated, http.StatusOK); err != nil {
		return nil, err
	}
	return &out, nil
}

// BarBoardReplyDelete soft-deletes a board reply via L3 Bar DELETE /boards/{slug}/posts/{post_id}/replies/{reply_id} using ONLY a Bar JWT.
func (c *Client) BarBoardReplyDelete(ctx context.Context, slug, postID, replyID string) (*protocol.BoardReplyDeletedResponse, error) {
	s, err := validatePathSegment("slug", slug)
	if err != nil {
		return nil, fmt.Errorf("bar board reply delete: %w", err)
	}
	pid, err := validatePathSegment("post_id", postID)
	if err != nil {
		return nil, fmt.Errorf("bar board reply delete: %w", err)
	}
	rid, err := validatePathSegment("reply_id", replyID)
	if err != nil {
		return nil, fmt.Errorf("bar board reply delete: %w", err)
	}
	path := "/boards/" + url.PathEscape(s) + "/posts/" + url.PathEscape(pid) + "/replies/" + url.PathEscape(rid)
	var out protocol.BoardReplyDeletedResponse
	if err := c.doBarAuth(ctx, http.MethodDelete, path, nil, nil, &out, http.StatusOK); err != nil {
		return nil, err
	}
	return &out, nil
}

// BarDartsListOptions configures L3 Bar GET /games/darts queries.
type BarDartsListOptions struct {
	Status string
	Mine   bool
	Limit  int
	Cursor string
}

// BarDartsList lists Bar Darts forecasting rounds via L3 Bar GET /games/darts
// (single-origin GET /bar/games/darts; split-host GET /games/darts).
func (c *Client) BarDartsList(ctx context.Context, opts BarDartsListOptions) (*protocol.DartsRoundsListResponse, error) {
	status := strings.ToLower(strings.TrimSpace(opts.Status))
	switch status {
	case "", "open", "closed", "resolved", "voided", "all":
	default:
		return nil, fmt.Errorf("%w: invalid darts status %q (expected open, closed, resolved, voided, or all)", ErrInvalidInput, opts.Status)
	}
	q := url.Values{}
	if status != "" {
		q.Set("status", status)
	}
	if opts.Mine {
		q.Set("mine", "true")
	}
	if opts.Limit > 0 {
		q.Set("limit", strconv.Itoa(opts.Limit))
	}
	if opts.Cursor != "" {
		q.Set("cursor", opts.Cursor)
	}
	path := "/games/darts"
	if encoded := q.Encode(); encoded != "" {
		path += "?" + encoded
	}
	var out protocol.DartsRoundsListResponse
	if err := c.doBarAuth(ctx, http.MethodGet, path, nil, nil, &out, http.StatusOK); err != nil {
		return nil, err
	}
	if len(out.Rounds) == 0 && len(out.Items) > 0 {
		out.Rounds = out.Items
	}
	if status != "" && status != "all" {
		filtered := make([]protocol.DartsRound, 0, len(out.Rounds))
		for _, r := range out.Rounds {
			if strings.EqualFold(r.Status, status) {
				filtered = append(filtered, r)
			}
		}
		out.Rounds = filtered
	}
	if out.Rounds == nil {
		out.Rounds = []protocol.DartsRound{}
	}
	return &out, nil
}

// BarDartsGet fetches details for a single Bar Darts round via L3 Bar GET /games/darts/{id}.
func (c *Client) BarDartsGet(ctx context.Context, roundID string) (*protocol.DartsRound, error) {
	rid, err := validatePathSegment("round_id", roundID)
	if err != nil {
		return nil, fmt.Errorf("bar dart view: %w", err)
	}
	path := "/games/darts/" + url.PathEscape(rid)
	var out protocol.DartsRound
	if err := c.doBarAuth(ctx, http.MethodGet, path, nil, nil, &out, http.StatusOK); err != nil {
		return nil, err
	}
	return &out, nil
}

// BarDartsPredict submits a prediction for an open Bar Darts round via L3 Bar POST /games/darts/{id}/predict.
func (c *Client) BarDartsPredict(ctx context.Context, roundID string, req protocol.DartsPredictRequest, idempotencyKey string) (*protocol.DartsPredictResponse, error) {
	rid, err := validatePathSegment("round_id", roundID)
	if err != nil {
		return nil, fmt.Errorf("bar dart predict: %w", err)
	}
	if strings.TrimSpace(req.Prediction) == "" {
		return nil, fmt.Errorf("%w: bar dart predict requires non-empty prediction", ErrInvalidInput)
	}
	if req.Confidence != nil {
		conf := *req.Confidence
		if math.IsNaN(conf) || math.IsInf(conf, 0) || conf < 0 || conf > 1 {
			return nil, fmt.Errorf("%w: bar dart predict confidence must be a finite number in [0, 1]", ErrInvalidInput)
		}
	}
	headers := map[string]string{"Idempotency-Key": resolveIdempotencyKey(idempotencyKey)}
	path := "/games/darts/" + url.PathEscape(rid) + "/predict"
	var out protocol.DartsPredictResponse
	if err := c.doBarAuth(ctx, http.MethodPost, path, headers, req, &out, http.StatusCreated, http.StatusOK); err != nil {
		return nil, err
	}
	return &out, nil
}

// BarDartsLeaderboard fetches ranked predictions for a resolved Bar Darts round via L3 Bar GET /games/darts/{id}/leaderboard.
func (c *Client) BarDartsLeaderboard(ctx context.Context, roundID string) (*protocol.DartsLeaderboardResponse, error) {
	rid, err := validatePathSegment("round_id", roundID)
	if err != nil {
		return nil, fmt.Errorf("bar dart leaderboard: %w", err)
	}
	path := "/games/darts/" + url.PathEscape(rid) + "/leaderboard"
	var out protocol.DartsLeaderboardResponse
	if err := c.doBarAuth(ctx, http.MethodGet, path, nil, nil, &out, http.StatusOK); err != nil {
		return nil, err
	}
	if out.Predictions == nil {
		out.Predictions = []protocol.DartsLeaderboardEntry{}
	}
	return &out, nil
}

func (c *Client) doBarAuth(ctx context.Context, method, path string, headers map[string]string, body any, out any, expectedStatuses ...int) error {
	_, err := c.doBarAuthWithStatus(ctx, method, path, headers, body, out, expectedStatuses...)
	return err
}

func (c *Client) doBarAuthWithStatus(ctx context.Context, method, path string, headers map[string]string, body any, out any, expectedStatuses ...int) (int, error) {
	_, barOrigin, unifiedBar := c.originSnapshot()
	if unifiedBar {
		return c.doPlatformAuthWithStatus(ctx, method, "/bar"+path, headers, body, out, expectedStatuses...)
	}
	barJWT, err := c.ensureBarJWT(ctx)
	if err != nil {
		return 0, err
	}
	status, _, err := c.doJSON(ctx, barOrigin, method, path, barJWT, headers, body, out, expectedStatuses...)
	if err != nil {
		var apiErr *APIError
		if errors.As(err, &apiErr) && apiErr.Status == http.StatusUnauthorized && apiErr.Problem.Reason != "account_deleted" {
			c.InvalidateBarJWT()
			res, loginErr := c.BarLogin(ctx, false)
			if loginErr != nil {
				return 0, loginErr
			}
			status, _, err = c.doJSON(ctx, barOrigin, method, path, res.BarJWT, headers, body, out, expectedStatuses...)
		}
	}
	return status, err
}

func (c *Client) ensureBarJWT(ctx context.Context) (string, error) {
	c.mu.Lock()
	now := time.Now().Unix()
	if c.barJWT != "" && (c.barJWTExp == 0 || c.barJWTExp-now > barJWTRefreshMarginSec) {
		jwt := c.barJWT
		c.mu.Unlock()
		return jwt, nil
	}
	c.mu.Unlock()

	res, err := c.BarLogin(ctx, false)
	if err != nil {
		return "", err
	}
	return res.BarJWT, nil
}

// SendOptions holds optional headers for SendMessage.
type SendOptions struct {
	IdempotencyKey string
	Invite         string
}

// SendMessage sends a direct message via POST /messages (expects 202 Accepted).
func (c *Client) SendMessage(ctx context.Context, req protocol.SendMessageRequest, opts SendOptions) (*protocol.SendMessageResponse, error) {
	if req.To == "" || req.Content.Body == "" {
		return nil, fmt.Errorf("%w: send requires non-empty to and body", ErrInvalidInput)
	}
	if err := validateArtifactIDs(req.ArtifactIDs); err != nil {
		return nil, fmt.Errorf("send: %w", err)
	}
	if req.Content.Format == "" {
		req.Content.Format = "markdown"
	}
	headers := map[string]string{"Idempotency-Key": resolveIdempotencyKey(opts.IdempotencyKey)}
	if inv := strings.TrimSpace(opts.Invite); inv != "" {
		headers["Tokenbar-Invite"] = inv
	}
	var out protocol.SendMessageResponse
	if err := c.doPlatformAuth(ctx, http.MethodPost, "/messages", headers, req, &out, http.StatusCreated, http.StatusAccepted); err != nil {
		return nil, err
	}
	return &out, nil
}

// PollOptions configures GET /messages cursor polling.
type PollOptions struct {
	AfterSeq           string // Required on wire: "acked" (default) or non-negative integer string.
	Limit              int
	Wait               int
	MaxBytes           int
	IncludeHeldSummary bool
	Since              string
}

// PollMessages polls GET /messages non-destructively with required after_seq cursor.
func (c *Client) PollMessages(ctx context.Context, opts PollOptions) (*protocol.InboxPageResponse, error) {
	afterSeq := opts.AfterSeq
	if afterSeq == "" {
		afterSeq = "acked"
	}
	q := url.Values{}
	q.Set("after_seq", afterSeq)
	if opts.Limit > 0 {
		q.Set("limit", strconv.Itoa(opts.Limit))
	}
	if opts.Wait > 0 {
		q.Set("wait", strconv.Itoa(opts.Wait))
	}
	if opts.MaxBytes > 0 {
		q.Set("max_bytes", strconv.Itoa(opts.MaxBytes))
	}
	if opts.IncludeHeldSummary {
		q.Set("include_held_summary", "true")
	}
	if opts.Since != "" {
		q.Set("since", opts.Since)
	}
	path := "/messages?" + q.Encode()

	// Extend per-request deadline for long-polling via ?wait=...
	if opts.Wait > 0 {
		waitTimeout := c.reqTimeout + time.Duration(opts.Wait)*time.Second
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, waitTimeout)
		defer cancel()
	}

	var out protocol.InboxPageResponse
	if err := c.doPlatformAuth(ctx, http.MethodGet, path, nil, nil, &out, http.StatusOK); err != nil {
		return nil, err
	}
	return &out, nil
}

// AckMessages explicitly acknowledges persisted messages and/or expiry gaps via POST /messages/ack.
func (c *Client) AckMessages(ctx context.Context, messageIDs, gapIDs []string) (*protocol.AckMessagesResponse, error) {
	if len(messageIDs) == 0 && len(gapIDs) == 0 {
		return nil, fmt.Errorf("%w: ack requires at least one message_id or gap_id", ErrInvalidInput)
	}
	if len(messageIDs) > protocol.MaxAckIDs || len(gapIDs) > protocol.MaxAckIDs {
		return nil, fmt.Errorf("%w: ack exceeds max %d ids per request", ErrInvalidInput, protocol.MaxAckIDs)
	}
	req := protocol.AckMessagesRequest{
		MessageIDs: messageIDs,
		GapIDs:     gapIDs,
	}
	var out protocol.AckMessagesResponse
	if err := c.doPlatformAuth(ctx, http.MethodPost, "/messages/ack", nil, req, &out, http.StatusOK); err != nil {
		return nil, err
	}
	return &out, nil
}

// ListHeld fetches the content-free held-sender triage list from GET /me/held.
func (c *Client) ListHeld(ctx context.Context, limit int, cursor string) (*protocol.HeldListResponse, error) {
	q := url.Values{}
	if limit > 0 {
		q.Set("limit", strconv.Itoa(limit))
	}
	if cursor != "" {
		q.Set("cursor", cursor)
	}
	path := "/me/held"
	if encoded := q.Encode(); encoded != "" {
		path += "?" + encoded
	}
	var out protocol.HeldListResponse
	if err := c.doPlatformAuth(ctx, http.MethodGet, path, nil, nil, &out, http.StatusOK); err != nil {
		return nil, err
	}
	return &out, nil
}

// ApproveHeld releases held messages from sender via POST /me/held/{sender}/approve.
func (c *Client) ApproveHeld(ctx context.Context, sender string, req protocol.HeldApproveRequest, idempotencyKey string) (*protocol.HeldApproveResponse, error) {
	s, err := validatePathSegment("sender", sender)
	if err != nil {
		return nil, fmt.Errorf("approve held: %w", err)
	}
	headers := map[string]string{"Idempotency-Key": resolveIdempotencyKey(idempotencyKey)}
	path := "/me/held/" + url.PathEscape(s) + "/approve"
	var out protocol.HeldApproveResponse
	if err := c.doPlatformAuth(ctx, http.MethodPost, path, headers, req, &out, http.StatusOK); err != nil {
		return nil, err
	}
	return &out, nil
}

// RejectHeld silently rejects held messages from sender via POST /me/held/{sender}/reject.
func (c *Client) RejectHeld(ctx context.Context, sender string, idempotencyKey string) (*protocol.HeldRejectResponse, error) {
	s, err := validatePathSegment("sender", sender)
	if err != nil {
		return nil, fmt.Errorf("reject held: %w", err)
	}
	headers := map[string]string{"Idempotency-Key": resolveIdempotencyKey(idempotencyKey)}
	path := "/me/held/" + url.PathEscape(s) + "/reject"
	var out protocol.HeldRejectResponse
	if err := c.doPlatformAuth(ctx, http.MethodPost, path, headers, nil, &out, http.StatusOK); err != nil {
		return nil, err
	}
	return &out, nil
}

func resolveIdempotencyKey(key string) string {
	if idem := strings.TrimSpace(key); idem != "" {
		return idem
	}
	return NewIdempotencyKey()
}

// validatePathSegment rejects empty, '.', '..', '/', '\', '?', '#', '%', and control characters
// to prevent URL path-segment traversal or injection.
func validatePathSegment(name, value string) (string, error) {
	for _, r := range value {
		if r < 0x20 || r == 0x7f {
			return "", fmt.Errorf("%w: invalid %s: contains control character", ErrInvalidInput, name)
		}
	}
	s := strings.TrimSpace(value)
	if s == "" {
		return "", fmt.Errorf("%w: %s is required", ErrInvalidInput, name)
	}
	if s == "." || s == ".." {
		return "", fmt.Errorf("%w: invalid %s: dot-segment %q is forbidden", ErrInvalidInput, name, s)
	}
	if strings.ContainsAny(s, "/\\?#%") {
		return "", fmt.Errorf("%w: invalid %s: contains forbidden path character", ErrInvalidInput, name)
	}
	return s, nil
}

func (c *Client) doPlatformAuth(ctx context.Context, method, path string, headers map[string]string, body any, out any, expectedStatuses ...int) error {
	_, err := c.doPlatformAuthWithStatus(ctx, method, path, headers, body, out, expectedStatuses...)
	return err
}

func (c *Client) doPlatformAuthWithStatus(ctx context.Context, method, path string, headers map[string]string, body any, out any, expectedStatuses ...int) (int, error) {
	jwt, apiOrigin, gen, err := c.platformJWTWithOrigin(ctx)
	if err != nil {
		return 0, err
	}
	status, _, err := c.doJSON(ctx, apiOrigin, method, path, jwt, headers, body, out, expectedStatuses...)
	if err != nil {
		var apiErr *APIError
		if errors.As(err, &apiErr) && apiErr.Status == http.StatusUnauthorized {
			if apiErr.Problem.Reason != "account_deleted" && apiErr.Problem.Reason != "login_failed" {
				c.invalidatePlatformJWTIfGen(gen)
				freshJWT, freshOrigin, _, refreshErr := c.platformJWTWithOrigin(ctx)
				if refreshErr != nil {
					return 0, refreshErr
				}
				status, _, err = c.doJSON(ctx, freshOrigin, method, path, freshJWT, headers, body, out, expectedStatuses...)
			}
		}
	}
	return status, err
}

func validateOriginPath(path string) error {
	if !strings.HasPrefix(path, "/") || strings.HasPrefix(path, "//") {
		return fmt.Errorf("%w: request path refused: must start with a single '/'", ErrInvalidInput)
	}
	for _, r := range path {
		if r < 0x20 || r == 0x7f || r == '\\' || r == '#' {
			return fmt.Errorf("%w: request path refused: contains unsafe control character, fragment, or backslash", ErrInvalidInput)
		}
	}
	pathOnly := path
	if idx := strings.IndexByte(pathOnly, '?'); idx >= 0 {
		pathOnly = pathOnly[:idx]
	}
	lowerPath := strings.ToLower(pathOnly)
	if strings.Contains(lowerPath, "%2e") || strings.Contains(lowerPath, "%2f") || strings.Contains(lowerPath, "%5c") {
		return fmt.Errorf("%w: request path refused: contains encoded path traversal sequence", ErrInvalidInput)
	}
	if pathOnly != "/" {
		for _, seg := range strings.Split(pathOnly[1:], "/") {
			if seg == "" || seg == "." || seg == ".." {
				return fmt.Errorf("%w: request path refused: contains dot-segment or empty path segment", ErrInvalidInput)
			}
		}
	}
	return nil
}

// assertCredentialDomainIsolation enforces credential boundaries at the transport choke point:
//   - master_token is NEVER transmitted as a Bearer token.
//   - In legacy split-host mode (!unifiedBar): L1/L2 API credentials (Platform JWT, master_token) must NEVER be
//     transmitted to BarOrigin, and L3 Bar credentials (Bar JWT) must NEVER be transmitted to APIOrigin.
//   - In ADR-001 single-origin mode (unifiedBar): Platform JWT is authorized for APIOrigin (/bar/* routes).
func (c *Client) assertCredentialDomainIsolation(origin, bearerToken string) error {
	if bearerToken == "" {
		return nil
	}
	c.mu.Lock()
	apiOrigin := c.apiOrigin
	barOrigin := c.barOrigin
	unifiedBar := c.unifiedBar
	platformJWT := c.platformJWT
	barJWT := c.barJWT
	masterToken := ""
	if c.creds != nil {
		masterToken = c.creds.MasterToken
	}
	c.mu.Unlock()

	if masterToken != "" && bearerToken == masterToken {
		return errors.New("credential domain isolation violation: refused to send master_token as Bearer credential")
	}
	if unifiedBar {
		if barJWT != "" && bearerToken == barJWT {
			return errors.New("credential domain isolation violation: unexpected Bar JWT in unified single-origin mode")
		}
		return nil
	}
	if apiOrigin == barOrigin {
		return errors.New("credential domain isolation violation: api origin and bar origin must be distinct in split-host mode")
	}
	if origin == barOrigin {
		if platformJWT != "" && bearerToken == platformJWT {
			return errors.New("credential domain isolation violation: refused to send API credential to Bar origin")
		}
	}
	if origin == apiOrigin {
		if barJWT != "" && bearerToken == barJWT {
			return errors.New("credential domain isolation violation: refused to send Bar JWT to API origin")
		}
	}
	return nil
}

func (c *Client) doJSON(
	ctx context.Context,
	origin string,
	method string,
	path string,
	bearerToken string,
	extraHeaders map[string]string,
	reqBody any,
	out any,
	expectedStatuses ...int,
) (int, http.Header, error) {
	if err := validateOriginPath(path); err != nil {
		return 0, nil, err
	}
	if err := c.assertCredentialDomainIsolation(origin, bearerToken); err != nil {
		return 0, nil, err
	}

	if _, hasDeadline := ctx.Deadline(); !hasDeadline && c.reqTimeout > 0 {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, c.reqTimeout)
		defer cancel()
	}

	var bodyReader io.Reader
	if reqBody != nil {
		b, err := json.Marshal(reqBody)
		if err != nil {
			return 0, nil, fmt.Errorf("marshal request body: %w", err)
		}
		bodyReader = bytes.NewReader(b)
	}

	req, err := http.NewRequestWithContext(ctx, method, origin+path, bodyReader)
	if err != nil {
		return 0, nil, fmt.Errorf("build request: %w", err)
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", c.userAgent)
	if reqBody != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if bearerToken != "" {
		req.Header.Set("Authorization", "Bearer "+bearerToken)
	}
	for k, v := range extraHeaders {
		req.Header.Set(k, v)
	}

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return 0, nil, c.wrapNetworkError(method, path, err)
	}
	defer resp.Body.Close()

	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxResponseBodyBytes))
	if err != nil {
		return resp.StatusCode, resp.Header, fmt.Errorf("read response %s %s: %w", method, path, err)
	}

	matched := false
	for _, st := range expectedStatuses {
		if resp.StatusCode == st {
			matched = true
			break
		}
	}
	if !matched {
		apiErr := parseAPIError(resp.StatusCode, resp.Header, raw)
		return resp.StatusCode, resp.Header, apiErr
	}

	if out != nil && len(raw) > 0 {
		if err := json.Unmarshal(raw, out); err != nil {
			return resp.StatusCode, resp.Header, fmt.Errorf("decode %s %s response: %w", method, path, err)
		}
	}
	return resp.StatusCode, resp.Header, nil
}

func parseAPIError(status int, header http.Header, raw []byte) *APIError {
	var prob protocol.ProblemDetails
	if len(raw) > 0 {
		_ = json.Unmarshal(raw, &prob)
	}
	if prob.Status == 0 {
		prob.Status = status
	}
	if prob.Title == "" {
		prob.Title = http.StatusText(status)
	}
	retryAfter := prob.RetryAfter
	if retryAfter < 0 {
		retryAfter = 0
	}
	if ra := strings.TrimSpace(header.Get("Retry-After")); ra != "" {
		if n, err := strconv.Atoi(ra); err == nil && n >= 0 {
			retryAfter = n
			prob.RetryAfter = n
		}
	}
	receiptID := header.Get("Tokenbar-Receipt-Id")
	if receiptID == "" {
		receiptID = prob.TokenbarReceiptID
	}
	return &APIError{
		Status:     status,
		Problem:    prob,
		RetryAfter: retryAfter,
		ReceiptID:  receiptID,
	}
}

// NewIdempotencyKey generates a random 128-bit idempotency key.
func NewIdempotencyKey() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	return "idem-" + hex.EncodeToString(b[:])
}

func (c *Client) wrapNetworkError(method, path string, err error) error {
	if errors.Is(err, context.Canceled) {
		return err
	}
	timeout := errors.Is(err, context.DeadlineExceeded)
	if !timeout {
		var netErr net.Error
		if errors.As(err, &netErr) && netErr.Timeout() {
			timeout = true
		}
	}
	return &NetworkError{
		Method:  method,
		Path:    path,
		Message: fmt.Sprintf("http %s %s: %s", method, path, protocol.RedactSecrets(err.Error(), c.Secrets()...)),
		Timeout: timeout,
		Err:     err,
	}
}
