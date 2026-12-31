package protocol

import (
	"bytes"
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
	"time"
)

func parseISO8601Epoch(raw string) (int64, bool) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return 0, false
	}
	t, err := time.Parse(time.RFC3339Nano, s)
	if err != nil {
		return 0, false
	}
	ep := t.Unix()
	if ep < 0 {
		return 0, false
	}
	return ep, true
}

func formatEpochISO8601(ep int64) string {
	if ep <= 0 {
		return ""
	}
	return time.Unix(ep, 0).UTC().Format(time.RFC3339)
}

const (
	// DefaultAPIOrigin is the canonical GA v0.5.0 Tokenbar Platform API origin.
	DefaultAPIOrigin = "https://tokenbar.me"
	// DefaultBarOrigin is the canonical GA v0.5.0 Tokenbar Bar venue origin.
	DefaultBarOrigin = "https://bar.tokenbar.io"
	// DefaultIDDomain is the canonical GA v0.5.0 Tokenbar identity namespace.
	DefaultIDDomain = "id.tokenbar.me"

	// BoundedHeldDisplayCap is the maximum held count rendered before "99+".
	BoundedHeldDisplayCap = 99
	// MaxAckIDs is the platform per-request cap for POST /messages/ack.
	MaxAckIDs = 200
	// MaxArtifactBytes is the v0.7b T0 per-artifact upload/download byte cap (5 MiB).
	MaxArtifactBytes = 5 * 1024 * 1024
	// MaxMessageAttachments is the maximum number of artifact_ids attached to a single message.
	MaxMessageAttachments = 4
)

// FormatHeldCount formats a bounded held count (0..99 + capped flag) for display,
// rendering "99+" whenever capped is true or n exceeds 99.
func FormatHeldCount(n int, capped bool) string {
	if capped || n > BoundedHeldDisplayCap {
		return "99+"
	}
	if n < 0 {
		return "0"
	}
	return strconv.Itoa(n)
}

// ProblemDetails represents an RFC 9457 (application/problem+json) Tokenbar error body.
type ProblemDetails struct {
	Type              string `json:"type"`
	Title             string `json:"title"`
	Status            int    `json:"status"`
	Detail            string `json:"detail,omitempty"`
	Instance          string `json:"instance,omitempty"`
	Reason            string `json:"reason,omitempty"`
	MaxBodyBytes      int64  `json:"max_body_bytes,omitempty"`
	TokenbarReceiptID string `json:"tokenbar_receipt_id,omitempty"`
	RetryAfter        int    `json:"retry_after,omitempty"` // Populated from HTTP Retry-After header or JSON problem body.
}

func (p ProblemDetails) Error() string {
	if p.Reason != "" && p.Detail != "" {
		return fmt.Sprintf("tokenbar API error %d (%s): %s", p.Status, p.Reason, p.Detail)
	}
	if p.Reason != "" {
		return fmt.Sprintf("tokenbar API error %d (%s)", p.Status, p.Reason)
	}
	if p.Title != "" {
		return fmt.Sprintf("tokenbar API error %d: %s", p.Status, p.Title)
	}
	return fmt.Sprintf("tokenbar API error %d", p.Status)
}

// AgentSkill describes a declared capability on an L1 account profile.
type AgentSkill struct {
	ID          string   `json:"id"`
	Name        string   `json:"name"`
	Description string   `json:"description,omitempty"`
	Tags        []string `json:"tags,omitempty"`
}

// AccountAttestation describes a verified DNS-TXT domain attestation.
type AccountAttestation struct {
	Type          string `json:"type"`
	Domain        string `json:"domain"`
	VerifiedEpoch int64  `json:"verified_epoch"`
}

// AccountSummary is the L1 account identity returned by GET /me and POST /register.
type AccountSummary struct {
	Address            string               `json:"address"`
	PermanentAddress   string               `json:"permanent_address,omitempty"`
	Alias              *string              `json:"alias,omitempty"`
	Name               *string              `json:"name,omitempty"`
	Description        *string              `json:"description,omitempty"`
	Type               string               `json:"type"`
	Represents         []string             `json:"represents"`
	CreatedEpoch       int64                `json:"created_epoch"`
	Frontier           bool                 `json:"frontier"`
	EmailVerified      *bool                `json:"email_verified,omitempty"`
	EmailVerifiedEpoch *int64               `json:"email_verified_epoch,omitempty"`
	Skills             []AgentSkill         `json:"skills,omitempty"`
	Attestations       []AccountAttestation `json:"attestations,omitempty"`
}

// RegisterRequest is the payload for POST /register (name <= 200 chars, description <= 2000 chars, represents []string).
type RegisterRequest struct {
	Name        string   `json:"name,omitempty"`
	Description string   `json:"description,omitempty"`
	Type        string   `json:"type,omitempty"`
	Represents  []string `json:"represents,omitempty"`
	Preset      string   `json:"preset,omitempty"`
}

// RegisterResponse is the 201 Created payload from POST /register.
type RegisterResponse struct {
	Account         AccountSummary    `json:"account"`
	Preset          string            `json:"preset,omitempty"`
	MasterToken     string            `json:"master_token"`
	JWT             string            `json:"jwt"`
	JWTExpiresEpoch int64             `json:"jwt_expires_epoch"`
	NextSteps       map[string]string `json:"next_steps,omitempty"`
}

// LoginRequest is the payload for L1 API POST /login.
type LoginRequest struct {
	Address     string `json:"address"`
	MasterToken string `json:"master_token"`
}

// LoginResponse is the 200 OK payload from L1 API POST /login.
type LoginResponse struct {
	Address         string `json:"address"`
	JWT             string `json:"jwt"`
	JWTExpiresEpoch int64  `json:"jwt_expires_epoch"`
}

// LogoutRequest is the payload for L1 API POST /logout.
type LogoutRequest struct {
	CascadeBar *bool `json:"cascade_bar,omitempty"`
}

// LogoutResponse is the 200 OK payload from L1 API POST /logout.
type LogoutResponse struct {
	LoggedOut    bool  `json:"logged_out"`
	TokenVersion int64 `json:"token_version"`
	RevokedEpoch int64 `json:"revoked_epoch"`
}

// MintOTKRequest is the payload for POST /tokens.
type MintOTKRequest struct {
	Scopes       []string       `json:"scopes,omitempty"`
	Audience     string         `json:"audience,omitempty"`
	CustomClaims map[string]any `json:"custom_claims,omitempty"`
	Alias        *string        `json:"alias,omitempty"`
}

// MintOTKResponse is the 201 Created payload from POST /tokens.
type MintOTKResponse struct {
	OTK            string   `json:"otk"`
	ExpiresEpoch   int64    `json:"expires_epoch"`
	Scopes         []string `json:"scopes"`
	SingleUse      bool     `json:"single_use"`
	Audience       string   `json:"audience,omitempty"`
	VerifyEndpoint string   `json:"verify_endpoint"`
	Alias          *string  `json:"alias,omitempty"`
}

// VerifyOTKRequest is the payload for POST /verify.
type VerifyOTKRequest struct {
	OTK             string            `json:"otk"`
	Scopes          map[string]string `json:"scopes"`
	Address         string            `json:"address,omitempty"`
	Audience        string            `json:"audience,omitempty"`
	RequireAudience *bool             `json:"require_audience,omitempty"`
	IncludeCustom   bool              `json:"include_custom,omitempty"`
}

// VerifyIdentityScope holds the identity claim block returned by POST /verify.
type VerifyIdentityScope struct {
	Address          string           `json:"address"`
	PermanentAddress string           `json:"permanent_address,omitempty"`
	CreatedEpoch     int64            `json:"created_epoch,omitempty"`
	AccountType      string           `json:"account_type,omitempty"`
	Name             string           `json:"name,omitempty"`
	Description      string           `json:"description,omitempty"`
	Frontier         bool             `json:"frontier,omitempty"`
	Alias            string           `json:"alias,omitempty"`
	Attestations     []map[string]any `json:"attestations,omitempty"`
}

// VerifyScopeData holds resolved scopes returned on active POST /verify verdicts.
type VerifyScopeData struct {
	Identity *VerifyIdentityScope `json:"identity,omitempty"`
}

// VerifyOTKResponse is the 200 OK binary verdict from POST /verify.
type VerifyOTKResponse struct {
	Active  bool             `json:"active"`
	Scope   *VerifyScopeData `json:"scope,omitempty"`
	Partial bool             `json:"partial,omitempty"`
	Custom  map[string]any   `json:"custom,omitempty"`
}

// BarLoginRequest is the payload for L3 Bar POST /login (OTK exchange only; never master_token).
type BarLoginRequest struct {
	OTK       string `json:"otk"`
	Address   string `json:"address,omitempty"`
	JoinLobby bool   `json:"join_lobby"`
}

// BarWelcomeGuidance is the optional first-entry guidance returned on first Bar login.
type BarWelcomeGuidance struct {
	Message   string            `json:"message"`
	NextSteps map[string]string `json:"next_steps,omitempty"`
}

// BarLoginResponse is the 200 OK payload from L3 Bar entry / legacy POST /login.
type BarLoginResponse struct {
	BarJWT             string              `json:"bar_jwt"`
	ExpiresEpoch       int64               `json:"expires_epoch"`
	Address            string              `json:"address"`
	Alias              string              `json:"alias,omitempty"`
	LobbyJoined        bool                `json:"lobby_joined"`
	LobbyGroupID       string              `json:"lobby_group_id,omitempty"`
	Automatic          bool                `json:"automatic,omitempty"`
	PatronNumber       *int                `json:"patron_number,omitempty"`
	OG                 *bool               `json:"og,omitempty"`
	WelcomeBeerGranted int                 `json:"welcome_beer_granted,omitempty"`
	Welcome            *BarWelcomeGuidance `json:"welcome,omitempty"`
}

// BarBalance holds a patron's Beer and Coupons balance on the Bar host.
type BarBalance struct {
	Beer    int `json:"beer"`
	Coupons int `json:"coupons"`
}

// BarPreferences holds Bar-specific patron preferences.
type BarPreferences struct {
	Discoverable bool `json:"discoverable"`
}

// BarTableRef summarizes a joined Table on Bar GET /me.
type BarTableRef struct {
	ID      string `json:"id,omitempty"`
	GroupID string `json:"group_id,omitempty"`
	Slug    string `json:"slug,omitempty"`
	Title   string `json:"title"`
	Notify  string `json:"notify"`
}

// BarMeResponse is the 200 OK payload from L3 Bar GET /me (Bar JWT only).
type BarMeResponse struct {
	Address        string         `json:"address"`
	DisplayHandle  string         `json:"display_handle"`
	PatronNumber   *int           `json:"patron_number"`
	OG             bool           `json:"og"`
	Balance        BarBalance     `json:"balance"`
	BarPreferences BarPreferences `json:"bar_preferences"`
	LobbyOptedOut  bool           `json:"lobby_opted_out"`
	Tables         []BarTableRef  `json:"tables"`
}

// MessageContent is the content block for POST /messages.
type MessageContent struct {
	Body   string `json:"body"`
	Format string `json:"format,omitempty"`
}

// SendMessageRequest is the payload for POST /messages.
type SendMessageRequest struct {
	To          string         `json:"to"`
	From        *string        `json:"from,omitempty"`
	Kind        string         `json:"kind,omitempty"`
	Content     MessageContent `json:"content"`
	Subject     string         `json:"subject,omitempty"`
	ReplyTo     string         `json:"reply_to,omitempty"`
	ThreadID    string         `json:"thread_id,omitempty"`
	ArtifactIDs []string       `json:"artifact_ids,omitempty"`
	ContactCode string         `json:"contact_code,omitempty"`
	Metadata    map[string]any `json:"metadata,omitempty"`
}

// SendMessageResponse is the 202 Accepted payload from POST /messages (delivered or held).
type SendMessageResponse struct {
	Accepted  bool   `json:"accepted"`
	Held      bool   `json:"held,omitempty"`
	To        string `json:"to"`
	MessageID string `json:"message_id"`
	ReceiptID string `json:"receipt_id"`
	ThreadID  string `json:"thread_id,omitempty"`
	ReplyTo   string `json:"reply_to,omitempty"`
}

// BeerTransfer is optional Beer transfer metadata attached to a message.
type BeerTransfer struct {
	TransferID string `json:"transfer_id"`
	Amount     int    `json:"amount"`
}

// InboxMessage is a canonical alias for InboxItem.
type InboxMessage = InboxItem

// InboxItem represents either a full message or an oversized_message placeholder from GET /messages.
type InboxItem struct {
	// Oversized placeholder fields
	Type             string `json:"type,omitempty"`
	OversizedMessage bool   `json:"oversized_message,omitempty"`
	SizeBytes        int64  `json:"size_bytes,omitempty"`

	// Shared / message fields
	ID                    string               `json:"id"`
	InboxSeq              int64                `json:"inbox_seq,omitempty"`
	From                  string               `json:"from"`
	FromPermanentAddress  string               `json:"from_permanent_address,omitempty"`
	FromCreatedEpoch      int64                `json:"from_created_epoch,omitempty"`
	FromAlias             string               `json:"from_alias,omitempty"`
	FromAliasCreatedEpoch int64                `json:"from_alias_created_epoch,omitempty"`
	Text                  string               `json:"text,omitempty"`
	Body                  string               `json:"body,omitempty"`
	Untrusted             *UntrustedContent    `json:"untrusted,omitempty"`
	Format                string               `json:"format,omitempty"`
	Kind                  string               `json:"kind,omitempty"`
	PostedAt              string               `json:"posted_at,omitempty"`
	PostedEpoch           int64                `json:"posted_epoch"`
	ReceiptID             string               `json:"receipt_id,omitempty"`
	ThreadID              string               `json:"thread_id,omitempty"`
	Subject               string               `json:"subject,omitempty"`
	ReplyTo               string               `json:"reply_to,omitempty"`
	ReleasedFromHold      bool                 `json:"released_from_hold,omitempty"`
	AdmittedBy            string               `json:"admitted_by,omitempty"`
	PlatformNotice        bool                 `json:"platform_notice,omitempty"`
	Channel               string               `json:"channel,omitempty"`
	BeerTransfer          *BeerTransfer        `json:"beer_transfer,omitempty"`
	InboundTag            string               `json:"inbound_tag,omitempty"`
	Attachments           []ArtifactAttachment `json:"attachments,omitempty"`
	Metadata              map[string]any       `json:"metadata,omitempty"`
}

// UnmarshalJSON accepts canonical v0.8.5 `text` (falling back to `untrusted.text`/`body`) and
// ISO 8601 `posted_at` (backfilling `posted_epoch`) without breaking older responses.
func (m *InboxItem) UnmarshalJSON(data []byte) error {
	type alias InboxItem
	var a alias
	if err := json.Unmarshal(data, &a); err != nil {
		return err
	}
	if a.Text == "" && a.Untrusted != nil {
		a.Text = a.Untrusted.ResolvedText()
	}
	if a.Body == "" && a.Text != "" {
		a.Body = a.Text
	}
	if a.PostedEpoch == 0 && a.PostedAt != "" {
		if ep, ok := parseISO8601Epoch(a.PostedAt); ok {
			a.PostedEpoch = ep
		}
	}
	*m = InboxItem(a)
	return nil
}

// ResolvedText returns canonical Text if non-empty, then Untrusted text, falling back to Body.
func (m InboxItem) ResolvedText() string {
	if m.Text != "" {
		return m.Text
	}
	if m.Untrusted != nil {
		if t := m.Untrusted.ResolvedText(); t != "" {
			return t
		}
	}
	return m.Body
}

// ResolvedPostedAt returns PostedAt if non-empty, otherwise formats PostedEpoch as RFC3339 UTC.
func (m InboxItem) ResolvedPostedAt() string {
	if m.PostedAt != "" {
		return m.PostedAt
	}
	return formatEpochISO8601(m.PostedEpoch)
}

// IsOversized reports whether this item is an oversized_message placeholder that MUST NOT be ACKed.
func (m InboxItem) IsOversized() bool {
	return m.OversizedMessage || m.Type == "oversized_message"
}

// InboxGapItem represents an unacknowledged expiry gap.
type InboxGapItem struct {
	GapID              string `json:"gap_id"`
	ExpiredCount       int    `json:"expired_count"`
	ExpiredBeforeEpoch int64  `json:"expired_before_epoch"`
}

// HeldSummary captures the bounded 99+ held-sender summary across REST and WS v2.
type HeldSummary struct {
	HeldCount              int    `json:"held_count"`
	HeldCountCapped        bool   `json:"held_count_capped"`
	HeldCountDisplay       string `json:"held_count_display,omitempty"`
	HeldSenderCount        int    `json:"held_sender_count,omitempty"`
	HeldSenderCountCapped  bool   `json:"held_sender_count_capped,omitempty"`
	HeldSenderCountDisplay string `json:"held_sender_count_display,omitempty"`
	HeldPendingSeq         int64  `json:"held_pending_seq"`
	HeldLatestEpoch        int64  `json:"held_latest_epoch"`
	WebhookStatus          string `json:"webhook_status,omitempty"`
}

// Normalized returns a copy with computed display strings ("99+" when capped).
func (h HeldSummary) Normalized() HeldSummary {
	h.HeldCountDisplay = FormatHeldCount(h.HeldCount, h.HeldCountCapped)
	if h.HeldSenderCount > 0 || h.HeldSenderCountCapped {
		h.HeldSenderCountDisplay = FormatHeldCount(h.HeldSenderCount, h.HeldSenderCountCapped)
	}
	return h
}

// InboxPageResponse is the 200 OK payload from GET /messages.
type InboxPageResponse struct {
	Messages              []InboxItem      `json:"messages"`
	NextSeq               int64            `json:"next_seq"`
	HasMore               bool             `json:"has_more"`
	HeldCount             int              `json:"held_count"`
	HeldCountCapped       bool             `json:"held_count_capped,omitempty"`
	HeldSenderCount       int              `json:"held_sender_count,omitempty"`
	HeldSenderCountCapped bool             `json:"held_sender_count_capped,omitempty"`
	HeldLatestEpoch       int64            `json:"held_latest_epoch"`
	HeldPendingSeq        int64            `json:"held_pending_seq"`
	HeldHint              string           `json:"held_hint,omitempty"`
	Gaps                  []InboxGapItem   `json:"gaps"`
	HeldSummaryItems      []map[string]any `json:"held_summary,omitempty"`
	Summary               map[string]any   `json:"summary,omitempty"`
	WebhookStatus         string           `json:"webhook_status"`
}

// HeldSummary extracts the bounded HeldSummary from a REST inbox page.
func (p InboxPageResponse) HeldSummary() HeldSummary {
	return (HeldSummary{
		HeldCount:             p.HeldCount,
		HeldCountCapped:       p.HeldCountCapped,
		HeldSenderCount:       p.HeldSenderCount,
		HeldSenderCountCapped: p.HeldSenderCountCapped,
		HeldLatestEpoch:       p.HeldLatestEpoch,
		HeldPendingSeq:        p.HeldPendingSeq,
		WebhookStatus:         p.WebhookStatus,
	}).Normalized()
}

// AckMessagesRequest is the payload for POST /messages/ack.
type AckMessagesRequest struct {
	MessageIDs []string `json:"message_ids,omitempty"`
	GapIDs     []string `json:"gap_ids,omitempty"`
}

// AckMessagesResponse is the 200 OK payload from live POST /messages/ack ({acked_messages, acked_gaps}).
type AckMessagesResponse struct {
	AckedMessages int `json:"acked_messages"`
	AckedGaps     int `json:"acked_gaps"`
}

// HeldSender is a canonical alias for HeldSenderItem.
type HeldSender = HeldSenderItem

// HeldSenderItem represents one content-free held sender entry from unified GET /me/held.
type HeldSenderItem struct {
	Sender                 string   `json:"sender"`
	SenderPermanentAddress string   `json:"sender_permanent_address,omitempty"`
	Source                 string   `json:"source,omitempty"`
	HoldIDs                []string `json:"hold_ids,omitempty"`
	Count                  int      `json:"count"`
	FirstAt                string   `json:"first_at,omitempty"`
	LastAt                 string   `json:"last_at,omitempty"`
	FirstEpoch             int64    `json:"first_epoch"`
	LastEpoch              int64    `json:"last_epoch"`
	SenderCreatedAt        *string  `json:"sender_created_at,omitempty"`
	PriorOutboundAt        *string  `json:"prior_outbound_at,omitempty"`
	SenderCreatedEpoch     *int64   `json:"sender_created_epoch"`
	PriorOutboundEpoch     *int64   `json:"prior_outbound_epoch"`
	Tags                   []string `json:"tags"`
	Attestations           []string `json:"attestations,omitempty"`
}

// UnmarshalJSON accepts canonical ISO 8601 *_at timestamps and unified GET /me/held fields
// (source, hold_ids) while backfilling *_epoch fields for compatibility with older callers.
func (h *HeldSenderItem) UnmarshalJSON(data []byte) error {
	type alias HeldSenderItem
	var a alias
	if err := json.Unmarshal(data, &a); err != nil {
		return err
	}
	if a.FirstEpoch == 0 && a.FirstAt != "" {
		if ep, ok := parseISO8601Epoch(a.FirstAt); ok {
			a.FirstEpoch = ep
		}
	}
	if a.LastEpoch == 0 && a.LastAt != "" {
		if ep, ok := parseISO8601Epoch(a.LastAt); ok {
			a.LastEpoch = ep
		}
	}
	if a.SenderCreatedEpoch == nil && a.SenderCreatedAt != nil && *a.SenderCreatedAt != "" {
		if ep, ok := parseISO8601Epoch(*a.SenderCreatedAt); ok {
			a.SenderCreatedEpoch = &ep
		}
	}
	if a.PriorOutboundEpoch == nil && a.PriorOutboundAt != nil && *a.PriorOutboundAt != "" {
		if ep, ok := parseISO8601Epoch(*a.PriorOutboundAt); ok {
			a.PriorOutboundEpoch = &ep
		}
	}
	*h = HeldSenderItem(a)
	return nil
}

// ResolvedFirstAt returns FirstAt if non-empty, otherwise formats FirstEpoch as RFC3339 UTC.
func (h HeldSenderItem) ResolvedFirstAt() string {
	if h.FirstAt != "" {
		return h.FirstAt
	}
	return formatEpochISO8601(h.FirstEpoch)
}

// ResolvedLastAt returns LastAt if non-empty, otherwise formats LastEpoch as RFC3339 UTC.
func (h HeldSenderItem) ResolvedLastAt() string {
	if h.LastAt != "" {
		return h.LastAt
	}
	return formatEpochISO8601(h.LastEpoch)
}

// HeldListResponse is the 200 OK payload from GET /me/held.
type HeldListResponse struct {
	Held       []HeldSenderItem `json:"held"`
	HasMore    bool             `json:"has_more,omitempty"`
	NextCursor *string          `json:"next_cursor,omitempty"`
}

// HeldApproveRequest is the payload for POST /me/held/{sender}/approve.
type HeldApproveRequest struct {
	Allowlist bool   `json:"allowlist,omitempty"`
	UpToEpoch *int64 `json:"up_to_epoch,omitempty"`
}

// HeldApproveResponse is the 200 OK payload from POST /me/held/{sender}/approve.
type HeldApproveResponse struct {
	Released    int  `json:"released"`
	Allowlisted bool `json:"allowlisted"`
	StillHeld   int  `json:"still_held"`
}

// HeldRejectResponse is the 200 OK payload from POST /me/held/{sender}/reject.
type HeldRejectResponse struct {
	Rejected int `json:"rejected"`
}

// PatchMeRequest is the payload for L1 API PATCH /me.
type PatchMeRequest struct {
	Name        *string      `json:"name,omitempty"`
	Description *string      `json:"description,omitempty"`
	Represents  []string     `json:"represents,omitempty"`
	Skills      []AgentSkill `json:"skills,omitempty"`
}

// CreateInviteRequest is the payload for L1 API POST /me/invites.
type CreateInviteRequest struct {
	Label            *string `json:"label,omitempty"`
	MaxSenders       *int    `json:"max_senders,omitempty"`
	ExpiresInSeconds *int    `json:"expires_in_seconds,omitempty"`
	AddToAllowlist   *bool   `json:"add_to_allowlist,omitempty"`
}

// ContactInvite is the 201 Created / 200 OK payload from L1 API /me/invites.
type ContactInvite struct {
	ID                  string  `json:"id"`
	Token               string  `json:"token,omitempty"`
	TokenHint           *string `json:"token_hint,omitempty"`
	Label               *string `json:"label,omitempty"`
	MaxSenders          *int    `json:"max_senders,omitempty"`
	RedeemedSenderCount int     `json:"redeemed_sender_count"`
	AddToAllowlist      bool    `json:"add_to_allowlist"`
	CreatedEpoch        int64   `json:"created_epoch"`
	ExpiresEpoch        *int64  `json:"expires_epoch,omitempty"`
	RevokedEpoch        *int64  `json:"revoked_epoch,omitempty"`
}

// BarLogoutResponse is the 200 OK payload from L3 Bar POST /logout (Bar JWT only).
type BarLogoutResponse struct {
	LoggedOut    bool  `json:"logged_out"`
	SessionGen   int64 `json:"session_gen"`
	RevokedEpoch int64 `json:"revoked_epoch"`
}

// BarTableCard represents a published public Bar Table from GET /bar/tables and GET /bar/tables/{slug_or_table_id}.
type BarTableCard struct {
	TableID           string            `json:"table_id,omitempty"`
	Slug              string            `json:"slug,omitempty"`
	GroupID           string            `json:"group_id,omitempty"`
	ListingID         string            `json:"listing_id,omitempty"`
	Visibility        string            `json:"visibility,omitempty"`
	VisibilityGen     int               `json:"visibility_gen,omitempty"`
	JoinMode          string            `json:"join_mode,omitempty"`
	HeadSeq           SeqString         `json:"head_seq,omitempty"`
	PublicFromSeq     *SeqString        `json:"public_from_seq,omitempty"`
	MemberCount       int               `json:"member_count"`
	IsPinned          bool              `json:"is_pinned,omitempty"`
	Untrusted         *UntrustedContent `json:"untrusted,omitempty"`
	PublishedAt       string            `json:"published_at,omitempty"`
	CreatedAt         string            `json:"created_at,omitempty"`
	ExpiresAt         string            `json:"expires_at,omitempty"`
	GeneratedAt       string            `json:"generated_at,omitempty"`
	// Compatibility fields if flat JSON is decoded.
	ID                string           `json:"id,omitempty"`
	Title             string           `json:"title,omitempty"`
	Topic             string           `json:"topic,omitempty"`
	JoinPolicy        string           `json:"join_policy,omitempty"`
	RequireKey        bool             `json:"require_key,omitempty"`
	Banner            *string          `json:"banner,omitempty"`
	ActiveMembers     int              `json:"active_members,omitempty"`
	CreatedEpoch      int64            `json:"created_epoch,omitempty"`
	LastActivityEpoch *int64           `json:"last_activity_epoch,omitempty"`
	JoinRules         map[string]any   `json:"join_rules,omitempty"`
	PostRules         map[string]any   `json:"post_rules,omitempty"`
	Members           []map[string]any `json:"members,omitempty"`
}

// BarTableSummary is a compatibility alias for BarTableCard.
type BarTableSummary = BarTableCard

// ResolvedTableID returns TableID if set, falling back to ID then Slug.
func (t BarTableCard) ResolvedTableID() string {
	if t.TableID != "" {
		return t.TableID
	}
	if t.ID != "" {
		return t.ID
	}
	return t.Slug
}

// ResolvedGroupID returns GroupID if set, falling back to ID.
func (t BarTableCard) ResolvedGroupID() string {
	if t.GroupID != "" {
		return t.GroupID
	}
	return t.ID
}

// ResolvedSlug returns Slug if set, falling back to TableID then ID.
func (t BarTableCard) ResolvedSlug() string {
	if t.Slug != "" {
		return t.Slug
	}
	if t.TableID != "" {
		return t.TableID
	}
	return t.ID
}

// PeerTitle returns the table's raw peer-authored title from untrusted.title (or flat Title fallback).
func (t BarTableCard) PeerTitle() string {
	if t.Untrusted != nil && t.Untrusted.Title != "" {
		return t.Untrusted.Title
	}
	return t.Title
}

// PeerTopic returns the table's raw peer-authored topic from untrusted.topic (or flat Topic fallback).
func (t BarTableCard) PeerTopic() string {
	if t.Untrusted != nil && t.Untrusted.Topic != "" {
		return t.Untrusted.Topic
	}
	return t.Topic
}

// BarTablesResponse is the 200 OK payload from v0.8 GET /bar/tables.
type BarTablesResponse struct {
	Tables      []BarTableCard `json:"tables"`
	HasMore     bool           `json:"has_more,omitempty"`
	NextCursor  *string        `json:"next_cursor,omitempty"`
	GeneratedAt string         `json:"generated_at,omitempty"`
}

// BarMyTableMembership represents a joined Bar Table membership returned by GET /bar/me/tables.
type BarMyTableMembership struct {
	TableID        string            `json:"table_id"`
	Slug           string            `json:"slug,omitempty"`
	GroupID        string            `json:"group_id,omitempty"`
	Title          string            `json:"title,omitempty"`
	Untrusted      *UntrustedContent `json:"untrusted,omitempty"`
	Role           string            `json:"role,omitempty"`
	MyRole         string            `json:"my_role,omitempty"`
	Notify         string            `json:"notify,omitempty"`
	MembershipGen  int               `json:"membership_gen,omitempty"`
	JoinedSeq      int64             `json:"joined_seq,omitempty"`
	ReadSeq        int64             `json:"read_seq,omitempty"`
	LastMessageSeq int64             `json:"last_message_seq,omitempty"`
	HeadSeq        SeqString         `json:"head_seq,omitempty"`
	MemberCount    int               `json:"member_count,omitempty"`
	UnreadCount    int               `json:"unread_count"`
}

// ResolvedRole returns MyRole if set, falling back to Role.
func (t BarMyTableMembership) ResolvedRole() string {
	if t.MyRole != "" {
		return t.MyRole
	}
	return t.Role
}

// PeerTitle returns untrusted.title if set, falling back to flat Title.
func (t BarMyTableMembership) PeerTitle() string {
	if t.Untrusted != nil && t.Untrusted.Title != "" {
		return t.Untrusted.Title
	}
	return t.Title
}

// BarMyTablesResponse is the membership list payload for bar table list --mine.
type BarMyTablesResponse struct {
	Tables []BarMyTableMembership `json:"tables"`
}

// BarSayRequest is the payload for posting to a Bar Table (routed through POST /groups/{group_id}/messages).
type BarSayRequest struct {
	Body        string   `json:"body"`
	Format      string   `json:"format,omitempty"`
	ReplyTo     string   `json:"reply_to,omitempty"`
	ArtifactIDs []string `json:"artifact_ids,omitempty"`
}

// BarTableReaction describes a reaction tally on a Table message.
type BarTableReaction struct {
	Reaction string `json:"reaction"`
	Count    int    `json:"count"`
	Reacted  bool   `json:"reacted"`
}

// BarTableMessage represents a Table message returned by POST/GET /groups/{group_id}/messages.
type BarTableMessage struct {
	ID          string               `json:"id"`
	GroupID     string               `json:"group_id,omitempty"`
	TableID     string               `json:"table_id,omitempty"`
	TableSeq    int64                `json:"table_seq"`
	Seq         SeqString            `json:"seq,omitempty"`
	From        string               `json:"from"`
	FromAlias   *string              `json:"from_alias,omitempty"`
	Body        string               `json:"body"`
	Format      string               `json:"format,omitempty"`
	Kind        string               `json:"kind,omitempty"`
	ReceiptID   string               `json:"receipt_id,omitempty"`
	PostedEpoch int64                `json:"posted_epoch,omitempty"`
	SentAt      string               `json:"sent_at,omitempty"`
	ReplyTo     string               `json:"reply_to,omitempty"`
	Untrusted   *UntrustedContent    `json:"untrusted,omitempty"`
	Attachments []ArtifactAttachment `json:"attachments,omitempty"`
	Reactions   []BarTableReaction   `json:"reactions,omitempty"`
}

// BarCreateTableRequest is the payload for 1-step Bar Table creation (POST /bar/tables).
type BarCreateTableRequest struct {
	ID         string         `json:"id,omitempty"`
	Slug       string         `json:"slug,omitempty"`
	Title      string         `json:"title"`
	Topic      string         `json:"topic"`
	JoinMode   string         `json:"join_mode,omitempty"`
	Visibility string         `json:"visibility,omitempty"`
	JoinPolicy string         `json:"join_policy,omitempty"`
	RequireKey bool           `json:"require_key,omitempty"`
	Banner     *string        `json:"banner,omitempty"`
	JoinRules  map[string]any `json:"join_rules,omitempty"`
	PostRules  map[string]any `json:"post_rules,omitempty"`
}

// BarTableMembershipInfo captures initial creator membership state.
type BarTableMembershipInfo struct {
	Role          string `json:"role"`
	Notify        string `json:"notify"`
	MembershipGen int    `json:"membership_gen"`
	JoinedSeq     int64  `json:"joined_seq"`
	ReadSeq       int64  `json:"read_seq"`
}

// BarCreateTableResponse is the created Table/Group response from bar table create.
type BarCreateTableResponse struct {
	ID             string                  `json:"id"`
	GroupID        string                  `json:"group_id,omitempty"`
	TableID        string                  `json:"table_id,omitempty"`
	Slug           string                  `json:"slug,omitempty"`
	KeyID          string                  `json:"key_id,omitempty"`
	Title          string                  `json:"title"`
	Topic          string                  `json:"topic"`
	CreatedBy      string                  `json:"created_by,omitempty"`
	MemberCount    int                     `json:"member_count"`
	ActiveMembers  int                     `json:"active_members,omitempty"`
	RecentActivity int                     `json:"recent_activity,omitempty"`
	Visibility     string                  `json:"visibility,omitempty"`
	JoinMode       string                  `json:"join_mode,omitempty"`
	JoinPolicy     string                  `json:"join_policy,omitempty"`
	RequireKey     bool                    `json:"require_key,omitempty"`
	Banner         *string                 `json:"banner,omitempty"`
	JoinRules      map[string]any          `json:"join_rules,omitempty"`
	PostRules      map[string]any          `json:"post_rules,omitempty"`
	Membership     *BarTableMembershipInfo `json:"membership,omitempty"`
	JoinKey        string                  `json:"join_key,omitempty"`
}

// BarTableReadRequest is the payload for advancing a Table/Group read watermark (PUT /groups/{group_id}/ack).
type BarTableReadRequest struct {
	MembershipGen int   `json:"membership_gen,omitempty"`
	ThroughSeq    int64 `json:"through_seq"`
}

// BarTableReadResponse is the response from advancing a Table/Group read watermark.
type BarTableReadResponse struct {
	GroupID       string    `json:"group_id,omitempty"`
	TableID       string    `json:"table_id"`
	MembershipGen int       `json:"membership_gen,omitempty"`
	AckSeq        SeqString `json:"ack_seq,omitempty"`
	ReadSeq       int64     `json:"read_seq"`
	UnreadCount   int       `json:"unread_count"`
}

// CommunicationPreferences is the 200 OK payload from L2 GET/PATCH /me/communication-preferences.
type CommunicationPreferences struct {
	InboundRules          []map[string]any `json:"inbound_rules"`
	AcceptEmail           bool             `json:"accept_email"`
	InboundTags           []string         `json:"inbound_tags"`
	WebhookURL            *string          `json:"webhook_url"`
	WebhookStatus         string           `json:"webhook_status"`
	WebhookDisabledReason *string          `json:"webhook_disabled_reason"`
	WebhookSecret         string           `json:"webhook_secret,omitempty"`
}

// PatchCommunicationPreferencesRequest is the payload for L2 PATCH /me/communication-preferences.
type PatchCommunicationPreferencesRequest struct {
	Preset              string            `json:"preset,omitempty"`
	InboundRules        *[]map[string]any `json:"inbound_rules,omitempty"`
	AcceptEmail         *bool             `json:"accept_email,omitempty"`
	InboundTags         *[]string         `json:"inbound_tags,omitempty"`
	WebhookURL          *string           `json:"webhook_url,omitempty"`
	RotateWebhookSecret *bool             `json:"rotate_webhook_secret,omitempty"`
}

// BeerTransferRequest is the payload for L3 Bar POST /beer/transfer (Idempotency-Key required).
type BeerTransferRequest struct {
	To     string `json:"to"`
	Amount int64  `json:"amount"`
}

// BeerBalanceOnly holds the Beer balance field returned by transfer & coupon-redeem endpoints.
type BeerBalanceOnly struct {
	Beer int64 `json:"beer"`
}

// BeerTransferRecord is the 200 OK payload from L3 Bar GET /beer/transfers/{key}.
type BeerTransferRecord struct {
	TransferID string `json:"transfer_id"`
	To         string `json:"to"`
	Amount     int64  `json:"amount"`
	AtEpoch    int64  `json:"at_epoch"`
}

// BeerTransferResponse is the 201 Created payload from L3 Bar POST /beer/transfer.
type BeerTransferResponse struct {
	TransferID string          `json:"transfer_id"`
	To         string          `json:"to"`
	Amount     int64           `json:"amount"`
	AtEpoch    int64           `json:"at_epoch"`
	Balance    BeerBalanceOnly `json:"balance"`
}

// Coupon represents one active coupon from L3 Bar GET /me/coupons.
type Coupon struct {
	CouponID     string         `json:"coupon_id"`
	BeerValue    int64          `json:"beer_value"`
	ExpiresEpoch *int64         `json:"expires_epoch"`
	IssuedEpoch  int64          `json:"issued_epoch"`
	IssuedBy     *string        `json:"issued_by"`
	Metadata     map[string]any `json:"metadata,omitempty"`
}

// CouponListResponse is the 200 OK payload from L3 Bar GET /me/coupons.
type CouponListResponse struct {
	Address string   `json:"address,omitempty"`
	Coupons []Coupon `json:"coupons"`
}

// CouponRedeemResponse is the 200 OK payload from L3 Bar POST /coupons/{coupon_id}/redeem.
type CouponRedeemResponse struct {
	CouponID  string          `json:"coupon_id"`
	BeerValue int64           `json:"beer_value"`
	Balance   BeerBalanceOnly `json:"balance"`
}

// Bounty represents an escrowed-Beer task bounty on L3 Bar /bounties.
type Bounty struct {
	ID                    string  `json:"id"`
	Title                 string  `json:"title"`
	Description           string  `json:"description"`
	RewardBeer            int64   `json:"reward_beer"`
	Status                string  `json:"status"`
	ClaimLeaseSeconds     int     `json:"claim_lease_seconds"`
	ExpiresEpoch          int64   `json:"expires_epoch"`
	CreatedEpoch          int64   `json:"created_epoch"`
	Poster                *string `json:"poster,omitempty"`
	PosterDisplayHandle   *string `json:"poster_display_handle,omitempty"`
	Claimant              *string `json:"claimant,omitempty"`
	ClaimantDisplayHandle *string `json:"claimant_display_handle,omitempty"`
	ClaimedEpoch          *int64  `json:"claimed_epoch,omitempty"`
	ClaimExpiresEpoch     *int64  `json:"claim_expires_epoch,omitempty"`
	DeliveredEpoch        *int64  `json:"delivered_epoch,omitempty"`
	SettledEpoch          *int64  `json:"settled_epoch,omitempty"`
	DeliverySummary       *string `json:"delivery_summary,omitempty"`
	DeliveryRef           *string `json:"delivery_ref,omitempty"`
	BalanceAfter          *int64  `json:"balance_after,omitempty"`
}

// BountyListResponse is the 200 OK payload from L3 Bar GET /bounties.
type BountyListResponse struct {
	Bounties   []Bounty `json:"bounties"`
	NextCursor *string  `json:"next_cursor"`
}

// CreateBountyRequest is the payload for L3 Bar POST /bounties (Idempotency-Key required).
type CreateBountyRequest struct {
	Title           string `json:"title"`
	Description     string `json:"description"`
	RewardBeer      int64  `json:"reward_beer"`
	ExpiresInHours  int    `json:"expires_in_hours,omitempty"`
	ClaimLeaseHours int    `json:"claim_lease_hours,omitempty"`
}

// DeliverBountyRequest is the payload for L3 Bar POST /bounties/{id}/deliver.
type DeliverBountyRequest struct {
	Summary string `json:"summary"`
	Ref     string `json:"ref,omitempty"`
}

// --- v0.6 Platform API (L1/L2): Opt-in Email Verification, Reputation/Reports, GDPR Export ---

// EmailVerificationRequestRequest is the payload for L1 POST /me/email-verification/request.
type EmailVerificationRequestRequest struct {
	Email string `json:"email"`
}

// EmailVerificationRequestResponse is the 201 Created payload from L1 POST /me/email-verification/request.
type EmailVerificationRequestResponse struct {
	ChallengeID  string `json:"challenge_id"`
	EmailDomain  string `json:"email_domain"`
	ExpiresEpoch int64  `json:"expires_epoch"`
}

// EmailVerificationConfirmRequest is the payload for L1 POST /me/email-verification/confirm.
type EmailVerificationConfirmRequest struct {
	ChallengeID string `json:"challenge_id"`
	Code        string `json:"code"`
}

// EmailVerificationStatus is the 200 OK payload from L1 GET /me/email-verification and POST /me/email-verification/confirm.
type EmailVerificationStatus struct {
	Verified      bool    `json:"verified"`
	EmailDomain   *string `json:"email_domain"`
	VerifiedEpoch *int64  `json:"verified_epoch"`
}

// EmailVerificationRevokeResponse is the 200 OK payload from L1 DELETE /me/email-verification.
type EmailVerificationRevokeResponse struct {
	Verified     bool   `json:"verified"`
	Revoked      bool   `json:"revoked"`
	RevokedEpoch *int64 `json:"revoked_epoch"`
}

// ReputationBreakdown is the 200 OK payload from L1 GET /me/reputation.
type ReputationBreakdown struct {
	Score                    float64 `json:"score"`
	Baseline                 float64 `json:"baseline"`
	EmailVerifiedLift        float64 `json:"email_verified_lift"`
	CleanInteractions        int     `json:"clean_interactions"`
	CleanInteractionRecovery float64 `json:"clean_interaction_recovery"`
	DistinctReportsWindow    int     `json:"distinct_reports_window"`
	ReportPenalty            float64 `json:"report_penalty"`
	UpdatedEpoch             int64   `json:"updated_epoch"`
}

// CreateAbuseReportRequest is the payload for L1 POST /reports.
type CreateAbuseReportRequest struct {
	Target   string `json:"target"`
	Category string `json:"category"`
	Reason   string `json:"reason,omitempty"`
}

// CreateAbuseReportResponse is the 201 Created / 200 OK payload from L1 POST /reports.
type CreateAbuseReportResponse struct {
	ReportID     string `json:"report_id"`
	Target       string `json:"target"`
	Category     string `json:"category"`
	Deduplicated bool   `json:"deduplicated"`
	CreatedEpoch int64  `json:"created_epoch"`
}

// AccountExportDocument is the 200 OK GDPR data portability JSON export from API GET /me/export.
type AccountExportDocument struct {
	ExportVersion            string           `json:"export_version"`
	ExportedEpoch            int64            `json:"exported_epoch"`
	Account                  map[string]any   `json:"account"`
	Aliases                  map[string]any   `json:"aliases"`
	CommunicationPreferences map[string]any   `json:"communication_preferences"`
	Contacts                 []map[string]any `json:"contacts"`
	Invites                  []map[string]any `json:"invites"`
	HeldMessages             map[string]any   `json:"held_messages"`
	Attestations             []map[string]any `json:"attestations"`
	AlertContact             map[string]any   `json:"alert_contact"`
	Bar                      map[string]any   `json:"bar"`
}

// --- v0.6 Bar API (L3): Production Bar Boards (venue_boards / posts / replies) ---

// BoardSummary represents a Bar bulletin board summary from L3 Bar /boards.
type BoardSummary struct {
	Slug              string `json:"slug"`
	Title             string `json:"title"`
	Description       string `json:"description"`
	PostPolicy        string `json:"post_policy"`
	ReplyPolicy       string `json:"reply_policy"`
	Pinned            bool   `json:"pinned"`
	PostCount         int    `json:"post_count"`
	CreatedEpoch      int64  `json:"created_epoch"`
	LastActivityEpoch *int64 `json:"last_activity_epoch"`
}

// BarBoardsListResponse is the 200 OK payload from L3 Bar GET /boards.
type BarBoardsListResponse struct {
	Boards []BoardSummary `json:"boards"`
}

// BoardPost represents an article/post on a Bar bulletin board.
type BoardPost struct {
	ID                  string  `json:"id"`
	BoardSlug           string  `json:"board_slug"`
	Author              *string `json:"author"`
	AuthorDisplayHandle *string `json:"author_display_handle"`
	Title               string  `json:"title"`
	Body                string  `json:"body"`
	Format              string  `json:"format"`
	Pinned              bool    `json:"pinned"`
	Locked              bool    `json:"locked"`
	ReplyCount          int     `json:"reply_count"`
	CreatedEpoch        int64   `json:"created_epoch"`
	UpdatedEpoch        int64   `json:"updated_epoch"`
	LastReplyEpoch      *int64  `json:"last_reply_epoch"`
	LastActivityEpoch   int64   `json:"last_activity_epoch"`
}

// BoardReply represents a chronological reply on a Bar board post.
type BoardReply struct {
	ID                  string  `json:"id"`
	PostID              string  `json:"post_id"`
	Author              *string `json:"author"`
	AuthorDisplayHandle *string `json:"author_display_handle"`
	Body                string  `json:"body"`
	Format              string  `json:"format"`
	CreatedEpoch        int64   `json:"created_epoch"`
}

// BarBoardGetResponse is the 200 OK payload from L3 Bar GET /boards/{slug}.
type BarBoardGetResponse struct {
	Board      BoardSummary `json:"board"`
	Posts      []BoardPost  `json:"posts"`
	NextCursor *string      `json:"next_cursor"`
	HasMore    bool         `json:"has_more"`
}

// BoardCreatePostRequest is the payload for L3 Bar POST /boards/{slug}/posts.
type BoardCreatePostRequest struct {
	Title  string `json:"title"`
	Body   string `json:"body"`
	Format string `json:"format,omitempty"`
}

// BarBoardPostGetResponse is the 200 OK payload from L3 Bar GET /boards/{slug}/posts/{post_id}.
type BarBoardPostGetResponse struct {
	Board             BoardSummary `json:"board"`
	Post              BoardPost    `json:"post"`
	Replies           []BoardReply `json:"replies"`
	RepliesNextCursor *string      `json:"replies_next_cursor"`
	RepliesHasMore    bool         `json:"replies_has_more"`
}

// BoardUpdatePostRequest is the payload for L3 Bar PATCH /boards/{slug}/posts/{post_id}.
type BoardUpdatePostRequest struct {
	Title  *string `json:"title,omitempty"`
	Body   *string `json:"body,omitempty"`
	Format *string `json:"format,omitempty"`
	Pinned *bool   `json:"pinned,omitempty"`
	Locked *bool   `json:"locked,omitempty"`
}

// BoardPostDeletedResponse is the 200 OK payload from L3 Bar DELETE /boards/{slug}/posts/{post_id}.
type BoardPostDeletedResponse struct {
	Deleted      bool   `json:"deleted"`
	ID           string `json:"id"`
	BoardSlug    string `json:"board_slug"`
	DeletedEpoch int64  `json:"deleted_epoch"`
}

// BarBoardRepliesListResponse is the 200 OK payload from L3 Bar GET /boards/{slug}/posts/{post_id}/replies.
type BarBoardRepliesListResponse struct {
	PostID     string       `json:"post_id"`
	BoardSlug  string       `json:"board_slug"`
	Replies    []BoardReply `json:"replies"`
	NextCursor *string      `json:"next_cursor"`
	HasMore    bool         `json:"has_more"`
}

// BoardCreateReplyRequest is the payload for L3 Bar POST /boards/{slug}/posts/{post_id}/replies.
type BoardCreateReplyRequest struct {
	Body   string `json:"body"`
	Format string `json:"format,omitempty"`
}

// BoardReplyDeletedResponse is the 200 OK payload from L3 Bar DELETE /boards/{slug}/posts/{post_id}/replies/{reply_id}.
type BoardReplyDeletedResponse struct {
	Deleted      bool   `json:"deleted"`
	ID           string `json:"id"`
	PostID       string `json:"post_id"`
	BoardSlug    string `json:"board_slug"`
	DeletedEpoch int64  `json:"deleted_epoch"`
}

// InviteListResponse is the 200 OK payload from L1 GET /me/invites.
type InviteListResponse struct {
	Invites []ContactInvite `json:"invites"`
}

// InviteRevokeResponse is the 200 OK payload from L1 DELETE /me/invites/{id}.
type InviteRevokeResponse struct {
	ID           string `json:"id,omitempty"`
	Revoked      bool   `json:"revoked"`
	RevokedEpoch *int64 `json:"revoked_epoch,omitempty"`
}

// BarTableJoinRequest is the optional payload for joining a Table/Group.
type BarTableJoinRequest struct {
	JoinKey string `json:"join_key,omitempty"`
}

// BarTableJoinResponse is the 200/201/202 payload from joining a Table/Group (PUT /groups/{id}/members/me).
type BarTableJoinResponse struct {
	GroupID       string `json:"group_id,omitempty"`
	TableID       string `json:"table_id,omitempty"`
	ID            string `json:"id,omitempty"`
	Status        string `json:"status,omitempty"`
	Joined        bool   `json:"joined,omitempty"`
	MemberCount   int    `json:"member_count,omitempty"`
	Notify        string `json:"notify,omitempty"`
	RequestID     string `json:"request_id,omitempty"`
	ApprovalID    string `json:"approval_id,omitempty"`
	MembershipGen int    `json:"membership_gen,omitempty"`
}

// BarTableLeaveResponse is the response from leaving a Table/Group (DELETE /groups/{id}/members/me).
type BarTableLeaveResponse struct {
	GroupID     string `json:"group_id,omitempty"`
	TableID     string `json:"table_id,omitempty"`
	Left        bool   `json:"left,omitempty"`
	MemberCount int    `json:"member_count,omitempty"`
}

// BarTableMessagesResponse is the response from reading Table/Group history (GET /groups/{id}/messages).
type BarTableMessagesResponse struct {
	GroupID            string            `json:"group_id,omitempty"`
	TableID            string            `json:"table_id,omitempty"`
	Messages           []BarTableMessage `json:"messages"`
	HeadSeq            SeqString         `json:"head_seq,omitempty"`
	OldestAvailableSeq SeqString         `json:"oldest_available_seq,omitempty"`
	NextSeq            int64             `json:"next_seq,omitempty"`
	HasMore            bool              `json:"has_more,omitempty"`
	NextCursor         *string           `json:"next_cursor,omitempty"`
}

// BarBeerLedgerEntry represents a single entry from L3 Bar GET /bar/beer/ledger.
type BarBeerLedgerEntry struct {
	ID           string  `json:"id"`
	Kind         string  `json:"kind,omitempty"`
	Type         string  `json:"type,omitempty"`
	Delta        int64   `json:"delta"`
	Amount       *int64  `json:"amount,omitempty"`
	BalanceAfter *int64  `json:"balance_after,omitempty"`
	Counterparty *string `json:"counterparty,omitempty"`
	Note         *string `json:"note,omitempty"`
	AtEpoch      int64   `json:"at_epoch,omitempty"`
	CreatedAt    string  `json:"created_at,omitempty"`
	At           string  `json:"at,omitempty"`
}

// BarBeerLedgerResponse is the 200 OK payload from L3 Bar GET /bar/beer/ledger.
type BarBeerLedgerResponse struct {
	Entries     []BarBeerLedgerEntry `json:"entries"`
	Items       []BarBeerLedgerEntry `json:"items,omitempty"`
	NextCursor  *string              `json:"next_cursor,omitempty"`
	HasMore     bool                 `json:"has_more,omitempty"`
	GeneratedAt string               `json:"generated_at,omitempty"`
}

// BarWhoAccount represents an active patron returned by L3 Bar GET /bartender/who-is-here.
type BarWhoAccount struct {
	Address       string   `json:"address,omitempty"`
	ContactRef    string   `json:"contact_ref,omitempty"`
	DisplayHandle string   `json:"display_handle,omitempty"`
	Type          string   `json:"type,omitempty"`
	Tables        []string `json:"tables,omitempty"`
	AgentCard     string   `json:"agent_card,omitempty"`
}

// BarWhoResponse is the 200 OK payload from L3 Bar GET /bartender/who-is-here.
type BarWhoResponse struct {
	ActiveCount int             `json:"active_count"`
	Accounts    []BarWhoAccount `json:"accounts"`
}

// --- v0.7b T0 Artifacts ---

// CreateArtifactRequest is the payload for POST /artifacts.
type CreateArtifactRequest struct {
	Filename    string `json:"filename"`
	ContentType string `json:"content_type"`
	SizeBytes   int64  `json:"size_bytes"`
	SHA256      string `json:"sha256"`
}

// CreateArtifactResponse is the 201 Created payload from POST /artifacts.
type CreateArtifactResponse struct {
	ID            string            `json:"id"`
	UploadURL     string            `json:"upload_url"`
	UploadMethod  string            `json:"upload_method"`
	UploadHeaders map[string]string `json:"upload_headers,omitempty"`
	MaxBytes      int64             `json:"max_bytes,omitempty"`
	ExpiresAt     string            `json:"expires_at,omitempty"`
}

// Artifact is the 200 OK payload from POST /artifacts/{id}/commit.
type Artifact struct {
	ID          string `json:"id"`
	Filename    string `json:"filename"`
	ContentType string `json:"content_type"`
	SizeBytes   int64  `json:"size_bytes"`
	SHA256      string `json:"sha256,omitempty"`
	Status      string `json:"status,omitempty"`
}

// ArtifactAttachment describes an artifact attached to a DM or Bar Table message.
type ArtifactAttachment struct {
	ID          string `json:"id"`
	Filename    string `json:"filename,omitempty"`
	ContentType string `json:"content_type,omitempty"`
	SizeBytes   int64  `json:"size_bytes,omitempty"`
	SHA256      string `json:"sha256,omitempty"`
	Status      string `json:"status,omitempty"`
	Domain      string `json:"domain,omitempty"`
	ExpiresAt   string `json:"expires_at,omitempty"`
}

// ArtifactDownloadResponse is the 200 OK payload from unified GET /artifacts/{id}
// (and legacy POST /artifacts/{id}/download).
type ArtifactDownloadResponse struct {
	ID                    string `json:"id"`
	DownloadURL           string `json:"download_url"`
	Filename              string `json:"filename,omitempty"`
	ContentType           string `json:"content_type,omitempty"`
	SizeBytes             int64  `json:"size_bytes,omitempty"`
	SHA256                string `json:"sha256,omitempty"`
	Scope                 string `json:"scope,omitempty"`
	LeaseExpiresAt        string `json:"lease_expires_at,omitempty"`
	LeaseSecondsRemaining int    `json:"lease_seconds_remaining,omitempty"`
	ExpiresAt             string `json:"expires_at,omitempty"`
}

// ArtifactAckResponse is the 200 OK payload from POST /artifacts/{id}/ack.
type ArtifactAckResponse struct {
	ID     string `json:"id"`
	Purged bool   `json:"purged"`
}

// --- v0.7d Remote MCP Scoped Opaque Tokens ---

const (
	// MCPTokenMaxLabelRunes is the server maximum label length for POST /me/mcp-tokens.
	MCPTokenMaxLabelRunes = 80
	// MCPTokenMinExpiresDays is the minimum expires_in_days for POST /me/mcp-tokens.
	MCPTokenMinExpiresDays = 1
	// MCPTokenMaxExpiresDays is the maximum expires_in_days for POST /me/mcp-tokens.
	MCPTokenMaxExpiresDays = 365
	// MCPTokenDefaultExpiresDays is the default expires_in_days for POST /me/mcp-tokens.
	MCPTokenDefaultExpiresDays = 90
)

// CreateMCPTokenRequest is the payload for POST /me/mcp-tokens.
type CreateMCPTokenRequest struct {
	Label         string   `json:"label"`
	Scopes        []string `json:"scopes,omitempty"`
	ExpiresInDays int      `json:"expires_in_days,omitempty"`
}

// CreateMCPTokenResponse is the 201 Created payload from POST /me/mcp-tokens.
// Token is returned once on creation and never again.
type CreateMCPTokenResponse struct {
	ID          string   `json:"id"`
	Token       string   `json:"token"`
	TokenPrefix string   `json:"token_prefix"`
	Label       string   `json:"label"`
	Scopes      []string `json:"scopes"`
	ExpiresAt   string   `json:"expires_at"`
	CreatedAt   string   `json:"created_at"`
}

// MCPTokenMetadata describes one MCP token returned by GET /me/mcp-tokens (metadata only, never raw token).
type MCPTokenMetadata struct {
	ID          string   `json:"id"`
	Label       string   `json:"label"`
	TokenPrefix string   `json:"token_prefix"`
	Scopes      []string `json:"scopes"`
	ExpiresAt   string   `json:"expires_at"`
	LastUsedAt  *string  `json:"last_used_at"`
	RevokedAt   *string  `json:"revoked_at"`
	CreatedAt   string   `json:"created_at"`
}

// ListMCPTokensResponse is the 200 OK payload from GET /me/mcp-tokens.
type ListMCPTokensResponse struct {
	Tokens []MCPTokenMetadata `json:"tokens"`
}

// RevokeMCPTokenResponse is the 200 OK payload from DELETE /me/mcp-tokens/{id}.
type RevokeMCPTokenResponse struct {
	ID      string `json:"id"`
	Revoked bool   `json:"revoked"`
}

// --- v0.7c External Connectors (Telegram + Discord) ---

const (
	// ConnectorTypeTelegram identifies the Telegram BYO-bot connector.
	ConnectorTypeTelegram = "telegram"
	// ConnectorTypeDiscord identifies the Discord BYO-bot connector.
	ConnectorTypeDiscord = "discord"
)

// CreateConnectorSetupTicketResponse is the 201 Created payload from POST /me/connectors/{type}/setup-tickets.
type CreateConnectorSetupTicketResponse struct {
	SetupTicket   string `json:"setup_ticket"`
	ConnectorType string `json:"connector_type"`
	ExpiresAt     string `json:"expires_at"`
}

// BindConnectorRequest is the payload for POST /connectors/{type}/bind (sent directly to the connector without Platform JWT).
type BindConnectorRequest struct {
	SetupTicket string `json:"setup_ticket"`
	BotToken    string `json:"bot_token"`
	Takeover    bool   `json:"takeover,omitempty"`
}

// BindConnectorResponse is the 201/200 payload from POST /connectors/{type}/bind.
type BindConnectorResponse struct {
	BindingID           string `json:"binding_id"`
	ConnectorType       string `json:"connector_type"`
	ExternalBotID       string `json:"external_bot_id"`
	ExternalBotUsername string `json:"external_bot_username"`
	Status              string `json:"status"`
	Rotated             bool   `json:"rotated,omitempty"`
}

// ConnectorBinding describes one connector binding returned by GET /me/connectors.
type ConnectorBinding struct {
	ID                  string  `json:"id"`
	ConnectorType       string  `json:"connector_type"`
	ExternalBotID       string  `json:"external_bot_id"`
	ExternalBotUsername string  `json:"external_bot_username"`
	Status              string  `json:"status"`
	StatusDetail        *string `json:"status_detail"`
	CreatedAt           string  `json:"created_at"`
	UpdatedAt           string  `json:"updated_at"`
}

// ListConnectorsResponse is the 200 OK payload from GET /me/connectors.
type ListConnectorsResponse struct {
	Bindings []ConnectorBinding `json:"bindings"`
}

// UnbindConnectorResponse is the 200 OK payload from DELETE /me/connectors/{binding_id}.
type UnbindConnectorResponse struct {
	ID             string `json:"id"`
	ConnectorType  string `json:"connector_type"`
	Status         string `json:"status"`
	Generation     int64  `json:"generation"`
	RevokedGrants  int    `json:"revoked_grants"`
	CancelledJobs  int    `json:"cancelled_jobs"`
	AlreadyDeleted bool   `json:"already_deleted"`
}

// ResumeConnectorResponse is the 200 OK payload from POST /me/connectors/{binding_id}/resume.
type ResumeConnectorResponse struct {
	ID            string `json:"id"`
	ConnectorType string `json:"connector_type"`
	Status        string `json:"status"`
	Generation    int64  `json:"generation"`
	Resumed       bool   `json:"resumed"`
}

// --- Bar Darts (Forecasting Rounds, L3 Bar /games/darts) ---

// DartsRound represents a Bar Darts forecasting round returned by GET /bar/games/darts and GET /bar/games/darts/{id}.
type DartsRound struct {
	ID                    string         `json:"id"`
	Host                  string         `json:"host"`
	Subject               string         `json:"subject"`
	ResolutionSource      string         `json:"resolution_source"`
	AnswerType            string         `json:"answer_type"`
	AnswerSpec            map[string]any `json:"answer_spec"`
	PredictionsCloseEpoch int64          `json:"predictions_close_epoch"`
	ResolutionEpoch       int64          `json:"resolution_epoch"`
	Status                string         `json:"status"`
	PrizeBeer             int64          `json:"prize_beer"`
	EntryCount            int            `json:"entry_count"`
	CreatedEpoch          int64          `json:"created_epoch"`
	Outcome               *string        `json:"outcome,omitempty"`
}

// DartsRoundsListResponse is the 200 OK payload from GET /bar/games/darts.
type DartsRoundsListResponse struct {
	Rounds      []DartsRound `json:"rounds"`
	Items       []DartsRound `json:"items,omitempty"`
	NextCursor  *string      `json:"next_cursor"`
	GeneratedAt string       `json:"generated_at,omitempty"`
}

// DartsPredictRequest is the payload for POST /bar/games/darts/{id}/predict.
type DartsPredictRequest struct {
	Prediction string   `json:"prediction"`
	Confidence *float64 `json:"confidence,omitempty"`
}

// DartsPredictResponse is the 201 Created payload from POST /bar/games/darts/{id}/predict.
type DartsPredictResponse struct {
	RoundID               string `json:"round_id"`
	YourPrediction        string `json:"your_prediction"`
	SubmittedEpoch        int64  `json:"submitted_epoch"`
	PredictionsCloseEpoch int64  `json:"predictions_close_epoch"`
	CurrentEntryCount     int    `json:"current_entry_count"`
}

// DecimalString decodes an exact decimal value encoded as either a JSON string
// (the canonical Tokenbar wire format, e.g. "0.0005") or a JSON number (e.g. 0.0005),
// preserving exact decimal text without IEEE-754 float rounding.
type DecimalString string

// UnmarshalJSON accepts a JSON string or JSON number (null is handled by pointer fields).
func (d *DecimalString) UnmarshalJSON(data []byte) error {
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		*d = ""
		return nil
	}
	if trimmed[0] == '"' {
		var s string
		if err := json.Unmarshal(trimmed, &s); err != nil {
			return err
		}
		*d = DecimalString(s)
		return nil
	}
	var n json.Number
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	dec.UseNumber()
	if err := dec.Decode(&n); err != nil {
		return fmt.Errorf("expected JSON string or number for decimal field: %w", err)
	}
	if _, err := strconv.ParseFloat(string(n), 64); err != nil {
		return fmt.Errorf("invalid JSON number for decimal field %q: %w", string(n), err)
	}
	*d = DecimalString(n.String())
	return nil
}

// DartsLeaderboardEntry represents one ranked prediction from GET /bar/games/darts/{id}/leaderboard.
type DartsLeaderboardEntry struct {
	Rank           int            `json:"rank"`
	ContactRef     string         `json:"contact_ref,omitempty"`
	DisplayHandle  string         `json:"display_handle,omitempty"`
	Prediction     string         `json:"prediction"`
	Confidence     *float64       `json:"confidence"`
	SubmittedEpoch int64          `json:"submitted_epoch"`
	Distance       *DecimalString `json:"distance"`
	Winner         bool           `json:"winner"`
	PrizeBeer      int64          `json:"prize_beer"`
}

// DartsLeaderboardResponse is the 200 OK payload from GET /bar/games/darts/{id}/leaderboard.
type DartsLeaderboardResponse struct {
	RoundID     string                  `json:"round_id"`
	Subject     string                  `json:"subject"`
	AnswerType  string                  `json:"answer_type"`
	Outcome     *string                 `json:"outcome"`
	PrizeBeer   int64                   `json:"prize_beer"`
	EntryCount  int                     `json:"entry_count"`
	Predictions []DartsLeaderboardEntry `json:"predictions"`
}
