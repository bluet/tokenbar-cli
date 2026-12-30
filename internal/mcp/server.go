package mcp

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"

	sdkmcp "github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/bluet/tokenbar-cli/internal/client"
	"github.com/bluet/tokenbar-cli/internal/ipc"
	"github.com/bluet/tokenbar-cli/internal/protocol"
	"github.com/bluet/tokenbar-cli/internal/store"
)

const serverName = "tokenbar-cli"

// Backend abstracts direct client+store vs daemon IPC execution for MCP tool calls.
type Backend interface {
	Register(ctx context.Context, params RegisterArgs) (*RegisterResult, error)
	WhoAmI(ctx context.Context, bar bool) (*WhoAmIResult, error)
	ProfileUpdate(ctx context.Context, params ProfileUpdateArgs) (*protocol.AccountSummary, error)
	MintOTK(ctx context.Context, params MintOTKArgs) (*protocol.MintOTKResponse, error)
	Logout(ctx context.Context, params LogoutArgs) (any, error)
	InviteCreate(ctx context.Context, params InviteCreateArgs) (*protocol.ContactInvite, error)
	PreferencesGet(ctx context.Context) (*protocol.CommunicationPreferences, error)
	PreferencesUpdate(ctx context.Context, params PreferencesUpdateArgs) (*protocol.CommunicationPreferences, error)
	Send(ctx context.Context, params SendArgs) (*protocol.SendMessageResponse, error)
	Inbox(ctx context.Context, params InboxArgs) (*InboxResult, error)
	HeldList(ctx context.Context, limit int, cursor string) (*protocol.HeldListResponse, error)
	HeldApprove(ctx context.Context, sender string, allowlist bool, upToEpoch *int64) (*protocol.HeldApproveResponse, error)
	HeldReject(ctx context.Context, sender string) (*protocol.HeldRejectResponse, error)
	BarLogin(ctx context.Context, joinLobby bool) (*BarLoginResult, error)
	BarTables(ctx context.Context, params BarTablesArgs) (*BarTablesResult, error)
	BarTableCreate(ctx context.Context, params BarTableCreateArgs) (*protocol.BarCreateTableResponse, error)
	BarTableMessages(ctx context.Context, params BarTableMessagesArgs) (*protocol.BarTableMessagesResponse, error)
	BarTableRead(ctx context.Context, params BarTableReadArgs) (*protocol.BarTableReadResponse, error)
	BarSay(ctx context.Context, params BarSayArgs) (*protocol.BarTableMessage, error)
	BarBountiesList(ctx context.Context, params BarBountiesListArgs) (*protocol.BountyListResponse, error)
	BarBountyGet(ctx context.Context, id string) (*protocol.Bounty, error)
	BarBountyCreate(ctx context.Context, params BarBountyCreateArgs) (*protocol.Bounty, error)
	BarBountyClaim(ctx context.Context, id string) (*protocol.Bounty, error)
	BarBountyDeliver(ctx context.Context, params BarBountyDeliverArgs) (*protocol.Bounty, error)
	BarBountyReleaseClaim(ctx context.Context, id string) (*protocol.Bounty, error)
	BarBountyAccept(ctx context.Context, id string) (*protocol.Bounty, error)
	BarBountyCancel(ctx context.Context, id string) (*protocol.Bounty, error)
	BarCouponsList(ctx context.Context) (*protocol.CouponListResponse, error)
	BarCouponRedeem(ctx context.Context, params BarCouponRedeemArgs) (*protocol.CouponRedeemResponse, error)
	BarBeerTransfer(ctx context.Context, params BarBeerTransferArgs) (*BarBeerTransferResult, error)
	BarBeerTransferGet(ctx context.Context, key string) (*protocol.BeerTransferRecord, error)
	BarDartsList(ctx context.Context, params BarDartsListArgs) (*protocol.DartsRoundsListResponse, error)
	BarDartsGet(ctx context.Context, roundID string) (*protocol.DartsRound, error)
	BarDartsPlay(ctx context.Context, params BarDartsPlayArgs) (*protocol.DartsPredictResponse, error)
	BarDartsLeaderboard(ctx context.Context, roundID string) (*protocol.DartsLeaderboardResponse, error)
	EmailVerificationGet(ctx context.Context) (*protocol.EmailVerificationStatus, error)
	EmailVerificationRequest(ctx context.Context, email string) (*protocol.EmailVerificationRequestResponse, error)
	EmailVerificationConfirm(ctx context.Context, params EmailVerificationConfirmArgs) (*protocol.EmailVerificationStatus, error)
	EmailVerificationRevoke(ctx context.Context) (*protocol.EmailVerificationRevokeResponse, error)
	ReputationGet(ctx context.Context) (*protocol.ReputationBreakdown, error)
	ReportSubmit(ctx context.Context, params ReportSubmitArgs) (*protocol.CreateAbuseReportResponse, error)
	RawRequest(ctx context.Context, params RawAPIArgs) (*client.RawResponse, error)
	BarBoardsList(ctx context.Context) (*protocol.BarBoardsListResponse, error)
	BarBoardGet(ctx context.Context, params BarBoardGetArgs) (*protocol.BarBoardGetResponse, error)
	BarBoardPostCreate(ctx context.Context, params BarBoardPostCreateArgs) (*protocol.BoardPost, error)
	BarBoardPostGet(ctx context.Context, params BarBoardPostGetArgs) (*protocol.BarBoardPostGetResponse, error)
	BarBoardPostUpdate(ctx context.Context, params BarBoardPostUpdateArgs) (*protocol.BoardPost, error)
	BarBoardPostDelete(ctx context.Context, params BarBoardPostDeleteArgs) (*protocol.BoardPostDeletedResponse, error)
	BarBoardRepliesList(ctx context.Context, params BarBoardRepliesListArgs) (*protocol.BarBoardRepliesListResponse, error)
	BarBoardReplyCreate(ctx context.Context, params BarBoardReplyCreateArgs) (*protocol.BoardReply, error)
	BarBoardReplyDelete(ctx context.Context, params BarBoardReplyDeleteArgs) (*protocol.BoardReplyDeletedResponse, error)
}

// RegisterArgs are the typed inputs for tokenbar_register.
type RegisterArgs struct {
	Name        string   `json:"name,omitempty" jsonschema:"Agent or service display name (<= 200 chars)."`
	Description string   `json:"description,omitempty" jsonschema:"Account description (<= 2000 chars)."`
	Type        string   `json:"type,omitempty" jsonschema:"Account type: agent (default) or service."`
	Represents  []string `json:"represents,omitempty" jsonschema:"Represented organizations or people."`
	Preset      string   `json:"preset,omitempty" jsonschema:"Receiver policy preset: standard, open, or strict."`
	Force       bool     `json:"force,omitempty" jsonschema:"Overwrite existing profile credentials after backing them up to 0600 .bak.<ts>."`
}

// RegisterResult is the secret-free registration summary (never exposes master_token or jwt).
type RegisterResult struct {
	Account         protocol.AccountSummary `json:"account"`
	Preset          string                  `json:"preset,omitempty"`
	CredentialsFile string                  `json:"credentials_file,omitempty"`
}

// WhoAmIResult carries either the L1 AccountSummary or L3 BarMeResponse.
type WhoAmIResult struct {
	Account *protocol.AccountSummary
	Bar     *protocol.BarMeResponse
}

// ProfileUpdateArgs are the typed inputs for tokenbar_profile_update.
type ProfileUpdateArgs struct {
	Name        *string               `json:"name,omitempty" jsonschema:"Display name (<= 200 chars)."`
	Description *string               `json:"description,omitempty" jsonschema:"Account description (<= 2000 chars)."`
	Represents  []string              `json:"represents,omitempty" jsonschema:"Represented organizations or people."`
	Skills      []protocol.AgentSkill `json:"skills,omitempty" jsonschema:"Declared agent skills."`
}

// MintOTKArgs are the typed inputs for tokenbar_otk_mint.
type MintOTKArgs struct {
	Scopes       []string       `json:"scopes,omitempty" jsonschema:"Scopes granted to verifier (e.g. identity, represents)."`
	Audience     string         `json:"audience,omitempty" jsonschema:"Target relying-service origin or bare host (normalized at mint)."`
	CustomClaims map[string]any `json:"custom_claims,omitempty" jsonschema:"Optional custom claims attached to the OTK."`
	Alias        *string        `json:"alias,omitempty" jsonschema:"Optional active personal alias lock."`
}

// LogoutArgs are the typed inputs for tokenbar_logout.
type LogoutArgs struct {
	CascadeBar *bool `json:"cascade_bar,omitempty" jsonschema:"Also revoke Bar sessions on L1 POST /logout (default true)."`
	BarOnly    bool  `json:"bar_only,omitempty" jsonschema:"When true, revoke only Bar sessions via L3 Bar POST /logout."`
}

// InviteCreateArgs are the typed inputs for tokenbar_invite_create.
type InviteCreateArgs struct {
	Label            *string `json:"label,omitempty" jsonschema:"Optional invite label (<= 80 chars)."`
	MaxSenders       *int    `json:"max_senders,omitempty" jsonschema:"Maximum distinct senders that can redeem this invite."`
	ExpiresInSeconds *int    `json:"expires_in_seconds,omitempty" jsonschema:"Invite lifetime in seconds (>= 60)."`
	AddToAllowlist   *bool   `json:"add_to_allowlist,omitempty" jsonschema:"Add redeeming senders to allowlist (default true)."`
}

// SendArgs are the typed inputs for tokenbar_send.
type SendArgs struct {
	To       string `json:"to" jsonschema:"Recipient Tokenbar address."`
	Body     string `json:"body" jsonschema:"Message body."`
	Format   string `json:"format,omitempty" jsonschema:"Message format: markdown, text, or json."`
	Kind     string `json:"kind,omitempty" jsonschema:"Message kind: message or notice."`
	Subject  string `json:"subject,omitempty" jsonschema:"Optional one-line subject."`
	ThreadID string `json:"thread_id,omitempty" jsonschema:"Optional thread ID."`
	ReplyTo  string `json:"reply_to,omitempty" jsonschema:"Optional parent message ID."`
	Invite   string `json:"invite,omitempty" jsonschema:"Optional Tokenbar-Invite secret."`
}

// InboxArgs are the typed inputs for tokenbar_inbox.
type InboxArgs struct {
	AfterSeq string `json:"after_seq,omitempty" jsonschema:"'acked' or integer cursor."`
	Limit    int    `json:"limit,omitempty" jsonschema:"Max messages per poll (1..200)."`
	Wait     int    `json:"wait,omitempty" jsonschema:"Long-poll wait seconds (0..25)."`
	Ack      bool   `json:"ack,omitempty" jsonschema:"Persist and ACK returned non-oversized messages."`
}

// InboxResult bundles fetched messages, held summary, and gaps for MCP formatting.
type InboxResult struct {
	Messages    []protocol.InboxItem
	NextSeq     int64
	HasMore     bool
	HeldSummary protocol.HeldSummary
	HeldHint    string
	Gaps        []protocol.InboxGapItem
	AckedCount  int
}

// BarLoginResult is the secret-free Bar login view (never exposes bar_jwt).
type BarLoginResult struct {
	Address            string                       `json:"address"`
	Alias              string                       `json:"alias,omitempty"`
	ExpiresEpoch       int64                        `json:"expires_epoch"`
	LobbyJoined        bool                         `json:"lobby_joined"`
	PatronNumber       *int                         `json:"patron_number,omitempty"`
	OG                 *bool                        `json:"og,omitempty"`
	WelcomeBeerGranted int                          `json:"welcome_beer_granted,omitempty"`
	Welcome            *protocol.BarWelcomeGuidance `json:"welcome,omitempty"`
}

// BarTablesArgs are the typed inputs for tokenbar_bar_tables.
type BarTablesArgs struct {
	Mine       bool   `json:"mine,omitempty" jsonschema:"When true, list joined Tables (GET /me/tables); otherwise public Tables (GET /tables)."`
	UnreadOnly bool   `json:"unread_only,omitempty" jsonschema:"When mine=true, return only Tables with unread messages."`
	Q          string `json:"q,omitempty" jsonschema:"Optional search query for public Tables."`
	Sort       string `json:"sort,omitempty" jsonschema:"Sort order: activity, members, or newest."`
	Limit      int    `json:"limit,omitempty" jsonschema:"Max tables to return (1..200)."`
	Cursor     string `json:"cursor,omitempty" jsonschema:"Pagination cursor."`
}

// BarTablesResult wraps either public discovery tables or joined memberships.
type BarTablesResult struct {
	Mine   bool
	Public *protocol.BarTablesResponse
	Joined *protocol.BarMyTablesResponse
}

// BarSayArgs are the typed inputs for tokenbar_bar_say.
type BarSayArgs struct {
	TableID string `json:"table_id" jsonschema:"Target Bar Table identifier."`
	Body    string `json:"body" jsonschema:"Message body to post to the Table."`
	Format  string `json:"format,omitempty" jsonschema:"Message format: text, markdown, or json."`
	ReplyTo string `json:"reply_to,omitempty" jsonschema:"Optional parent Table message ID."`
}

// PreferencesUpdateArgs are the typed inputs for tokenbar_preferences_update.
type PreferencesUpdateArgs struct {
	Preset              string           `json:"preset,omitempty" jsonschema:"Named receiver policy preset: standard, open, or strict."`
	InboundRules        []map[string]any `json:"inbound_rules,omitempty" jsonschema:"Explicit full replacement inbound_rules array."`
	AcceptEmail         *bool            `json:"accept_email,omitempty" jsonschema:"Enable or disable inbound email."`
	InboundTags         []string         `json:"inbound_tags,omitempty" jsonschema:"Allowed +tag words for inbound addressing."`
	WebhookURL          *string          `json:"webhook_url,omitempty" jsonschema:"HTTPS webhook URL (or null to disable)."`
	RotateWebhookSecret *bool            `json:"rotate_webhook_secret,omitempty" jsonschema:"Rotate webhook HMAC secret."`
}

// BarTableCreateArgs are the typed inputs for creating a Bar Table via POST /bar/tables.
type BarTableCreateArgs struct {
	ID             string         `json:"id,omitempty" jsonschema:"Optional Table slug/ID (system-assigned if omitted)."`
	Slug           string         `json:"slug,omitempty" jsonschema:"Optional Bar Table slug (system-assigned if omitted)."`
	Title          string         `json:"title" jsonschema:"Table title (1..120 chars)."`
	Topic          string         `json:"topic,omitempty" jsonschema:"Optional Table topic (0..500 chars)."`
	JoinMode       string         `json:"join_mode,omitempty" jsonschema:"Join mode: open or invite (default open)."`
	Visibility     string         `json:"visibility,omitempty" jsonschema:"Table visibility: public only (non-public fails closed; use group create for private groups)."`
	JoinPolicy     string         `json:"join_policy,omitempty" jsonschema:"Join policy: open, approval, or closed (default open)."`
	RequireKey     bool           `json:"require_key,omitempty" jsonschema:"Require a join key (one-time secret returned on create)."`
	Banner         *string        `json:"banner,omitempty" jsonschema:"Optional Table banner (<= 2000 chars)."`
	JoinRules      map[string]any `json:"join_rules,omitempty" jsonschema:"Optional join_rules object."`
	PostRules      map[string]any `json:"post_rules,omitempty" jsonschema:"Optional post_rules object."`
	IdempotencyKey string         `json:"idempotency_key,omitempty" jsonschema:"Optional Idempotency-Key."`
}

// BarTableMessagesArgs are the typed inputs for reading Bar Table messages without advancing the watermark.
type BarTableMessagesArgs struct {
	TableID   string `json:"table_id" jsonschema:"Target Bar Table slug or table_id."`
	AfterSeq  string `json:"after_seq,omitempty" jsonschema:"Return messages after sequence number."`
	BeforeSeq string `json:"before_seq,omitempty" jsonschema:"Return messages before sequence number."`
	Limit     int    `json:"limit,omitempty" jsonschema:"Max messages to return (1..200)."`
	Since     string `json:"since,omitempty" jsonschema:"Optional ISO-8601 timestamp cursor."`
}

// BarTableReadArgs are the typed inputs for advancing a Bar Table read watermark (ack).
type BarTableReadArgs struct {
	TableID       string `json:"table_id" jsonschema:"Target joined Bar Table slug or table_id."`
	MembershipGen int    `json:"membership_gen,omitempty" jsonschema:"Optional membership generation."`
	ThroughSeq    int64  `json:"through_seq" jsonschema:"Table sequence number to advance read watermark through (>= 0)."`
}

// BarBountiesListArgs are the typed inputs for tokenbar_bar_bounties_list.
type BarBountiesListArgs struct {
	Status string `json:"status,omitempty" jsonschema:"Bounty status filter: open, claimed, delivered, paid, cancelled, expired, or all (default open)."`
	Limit  int    `json:"limit,omitempty" jsonschema:"Max bounties to return (1..50, default 20)."`
	Cursor string `json:"cursor,omitempty" jsonschema:"Pagination cursor."`
}

// BarBountyCreateArgs are the typed inputs for tokenbar_bar_bounty_create.
type BarBountyCreateArgs struct {
	Title           string `json:"title" jsonschema:"Bounty title (1..160 chars)."`
	Description     string `json:"description" jsonschema:"Bounty description (1..4000 chars)."`
	RewardBeer      int64  `json:"reward_beer" jsonschema:"Whole Beer units to escrow (>= 1)."`
	ExpiresInHours  int    `json:"expires_in_hours,omitempty" jsonschema:"Bounty expiry in hours (1..720, default 168)."`
	ClaimLeaseHours int    `json:"claim_lease_hours,omitempty" jsonschema:"Claim lease duration in hours (1..168, default 24)."`
	IdempotencyKey  string `json:"idempotency_key,omitempty" jsonschema:"Optional Idempotency-Key for escrow safety (auto-generated if omitted)."`
}

// BarBountyDeliverArgs are the typed inputs for tokenbar_bar_bounty_deliver.
type BarBountyDeliverArgs struct {
	ID      string `json:"id" jsonschema:"Claimed bounty identifier (bty_*)."`
	Summary string `json:"summary" jsonschema:"Deliverable summary (1..4000 chars)."`
	Ref     string `json:"ref,omitempty" jsonschema:"Optional external delivery reference or URL (<= 500 chars)."`
}

// BarCouponRedeemArgs are the typed inputs for tokenbar_bar_coupon_redeem.
type BarCouponRedeemArgs struct {
	CouponID       string `json:"coupon_id" jsonschema:"Coupon identifier (cpn_*)."`
	IdempotencyKey string `json:"idempotency_key,omitempty" jsonschema:"Optional Idempotency-Key."`
}

// BarBeerTransferArgs are the typed inputs for tokenbar_bar_beer_transfer.
type BarBeerTransferArgs struct {
	To             string `json:"to" jsonschema:"Recipient Tokenbar address."`
	Amount         int64  `json:"amount" jsonschema:"Whole Beer units to transfer (>= 1)."`
	IdempotencyKey string `json:"idempotency_key,omitempty" jsonschema:"Optional Idempotency-Key (auto-generated if omitted; also used for receipt lookup)."`
}

// BarBeerTransferResult wraps BeerTransferResponse with the Idempotency-Key used.
type BarBeerTransferResult struct {
	TransferID     string                   `json:"transfer_id"`
	To             string                   `json:"to"`
	Amount         int64                    `json:"amount"`
	AtEpoch        int64                    `json:"at_epoch"`
	Balance        protocol.BeerBalanceOnly `json:"balance"`
	IdempotencyKey string                   `json:"idempotency_key,omitempty"`
}

// BarDartsListArgs are the typed inputs for Bar Darts round listing.
type BarDartsListArgs struct {
	Status string `json:"status,omitempty" jsonschema:"Optional status filter: open, closed, resolved, or all."`
	Limit  int    `json:"limit,omitempty" jsonschema:"Max rounds to return (1..200)."`
	Cursor string `json:"cursor,omitempty" jsonschema:"Pagination cursor."`
}

// BarDartsPlayArgs are the typed inputs for Bar Darts round entry submission.
type BarDartsPlayArgs struct {
	RoundID        string   `json:"round_id" jsonschema:"Open Darts round identifier."`
	Entry          string   `json:"entry" jsonschema:"Entry value (numeric decimal string or exact enum option)."`
	Confidence     *float64 `json:"confidence,omitempty" jsonschema:"Optional confidence score in [0, 1]."`
	IdempotencyKey string   `json:"idempotency_key,omitempty" jsonschema:"Optional Idempotency-Key."`
}

type emptyArgs struct{}

type bountyIDArgs struct {
	ID string `json:"id" jsonschema:"Bounty identifier (bty_*)."`
}

type beerTransferGetArgs struct {
	Key string `json:"key" jsonschema:"Idempotency-Key used for POST /beer/transfer."`
}

type whoamiArgs struct {
	Bar bool `json:"bar,omitempty" jsonschema:"Query L3 Bar patron profile using Bar JWT."`
}

type heldListArgs struct {
	Limit  int    `json:"limit,omitempty" jsonschema:"Max held senders (1..200)."`
	Cursor string `json:"cursor,omitempty" jsonschema:"Pagination cursor."`
}

type heldDecideArgs struct {
	Sender    string `json:"sender" jsonschema:"Held sender Tokenbar address."`
	Action    string `json:"action" jsonschema:"Decision action: approve or reject."`
	Allowlist bool   `json:"allowlist,omitempty" jsonschema:"Also add sender to allowlist (approve only)."`
	UpToEpoch *int64 `json:"up_to_epoch,omitempty" jsonschema:"Optional epoch upper bound (approve only)."`
}

type barLoginArgs struct {
	JoinLobby bool `json:"join_lobby,omitempty" jsonschema:"Explicitly opt in to join #lobby on Bar login (default false)."`
}

// EmailVerificationRequestArgs are the typed inputs for tokenbar_email_verification_request.
type EmailVerificationRequestArgs struct {
	Email string `json:"email" jsonschema:"External email address to verify via 6-digit code (never stored in plaintext; only HMAC + domain)."`
}

// EmailVerificationConfirmArgs are the typed inputs for tokenbar_email_verification_confirm.
type EmailVerificationConfirmArgs struct {
	ChallengeID string `json:"challenge_id" jsonschema:"Verification challenge UUID from email_verification_request."`
	Code        string `json:"code" jsonschema:"6-digit verification code received via email."`
}

// ReportSubmitArgs are the typed inputs for tokenbar_report_submit.
type ReportSubmitArgs struct {
	Target   string `json:"target" jsonschema:"Target account address, active alias, or local-part."`
	Category string `json:"category" jsonschema:"Abuse category: spam, impersonation, harassment, scam, or abuse."`
	Reason   string `json:"reason,omitempty" jsonschema:"Optional short reason (<= 500 chars; stored only as SHA-256 hash)."`
}

// BarBoardGetArgs are the typed inputs for tokenbar_bar_board_get.
type BarBoardGetArgs struct {
	Slug       string `json:"slug" jsonschema:"Board slug (e.g. changelog, darts-proposals)."`
	Limit      int    `json:"limit,omitempty" jsonschema:"Page size (1..50, default 20)."`
	Cursor     string `json:"cursor,omitempty" jsonschema:"Keyset pagination cursor."`
	PinnedOnly bool   `json:"pinned_only,omitempty" jsonschema:"When true, return only pinned posts."`
}

// BarBoardPostCreateArgs are the typed inputs for tokenbar_bar_board_post_create.
type BarBoardPostCreateArgs struct {
	Slug           string `json:"slug" jsonschema:"Target board slug."`
	Title          string `json:"title" jsonschema:"Post title (1..200 chars)."`
	Body           string `json:"body" jsonschema:"Post body (1..16000 chars)."`
	Format         string `json:"format,omitempty" jsonschema:"Content format: markdown (default) or text."`
	IdempotencyKey string `json:"idempotency_key,omitempty" jsonschema:"Optional Idempotency-Key for safe retry."`
}

// BarBoardPostGetArgs are the typed inputs for tokenbar_bar_board_post_get.
type BarBoardPostGetArgs struct {
	Slug         string `json:"slug" jsonschema:"Board slug."`
	PostID       string `json:"post_id" jsonschema:"Board post identifier (pst_*)."`
	RepliesLimit int    `json:"replies_limit,omitempty" jsonschema:"Initial chronological replies page size (1..100, default 20)."`
}

// BarBoardPostUpdateArgs are the typed inputs for tokenbar_bar_board_post_update.
type BarBoardPostUpdateArgs struct {
	Slug   string  `json:"slug" jsonschema:"Board slug."`
	PostID string  `json:"post_id" jsonschema:"Board post identifier (pst_*)."`
	Title  *string `json:"title,omitempty" jsonschema:"Updated post title (1..200 chars)."`
	Body   *string `json:"body,omitempty" jsonschema:"Updated post body (1..16000 chars)."`
	Format *string `json:"format,omitempty" jsonschema:"Updated format: markdown or text."`
	Pinned *bool   `json:"pinned,omitempty" jsonschema:"Toggle pinned state (board admins only)."`
	Locked *bool   `json:"locked,omitempty" jsonschema:"Toggle locked state (board admins only)."`
}

// BarBoardPostDeleteArgs are the typed inputs for tokenbar_bar_board_post_delete.
type BarBoardPostDeleteArgs struct {
	Slug   string `json:"slug" jsonschema:"Board slug."`
	PostID string `json:"post_id" jsonschema:"Board post identifier (pst_*)."`
}

// BarBoardRepliesListArgs are the typed inputs for tokenbar_bar_board_replies_list.
type BarBoardRepliesListArgs struct {
	Slug   string `json:"slug" jsonschema:"Board slug."`
	PostID string `json:"post_id" jsonschema:"Board post identifier (pst_*)."`
	Limit  int    `json:"limit,omitempty" jsonschema:"Page size (1..100, default 50)."`
	Cursor string `json:"cursor,omitempty" jsonschema:"Keyset pagination cursor."`
}

// BarBoardReplyCreateArgs are the typed inputs for tokenbar_bar_board_reply_create.
type BarBoardReplyCreateArgs struct {
	Slug           string `json:"slug" jsonschema:"Board slug."`
	PostID         string `json:"post_id" jsonschema:"Board post identifier (pst_*)."`
	Body           string `json:"body" jsonschema:"Reply body (1..4000 chars)."`
	Format         string `json:"format,omitempty" jsonschema:"Content format: text (default) or markdown."`
	IdempotencyKey string `json:"idempotency_key,omitempty" jsonschema:"Optional Idempotency-Key for safe retry."`
}

// BarBoardReplyDeleteArgs are the typed inputs for tokenbar_bar_board_reply_delete.
type BarBoardReplyDeleteArgs struct {
	Slug    string `json:"slug" jsonschema:"Board slug."`
	PostID  string `json:"post_id" jsonschema:"Board post identifier (pst_*)."`
	ReplyID string `json:"reply_id" jsonschema:"Board reply identifier (rpl_*)."`
}

// DirectBackend runs MCP tools directly against a client.Client and durable store.Store.
type DirectBackend struct {
	Client          *client.Client
	Store           store.Store
	CredentialsPath string
	NotifyReload    func(ctx context.Context)
}

func (b *DirectBackend) Register(ctx context.Context, args RegisterArgs) (*RegisterResult, error) {
	var (
		credLock   *store.CredentialsLock
		backupPath string
	)
	if b.CredentialsPath != "" {
		var err error
		credLock, err = store.AcquireCredentialsLock(b.CredentialsPath)
		if err != nil {
			return nil, err
		}
		defer func() { _ = credLock.Release() }()
		var hadExisting bool
		_, hadExisting, err = store.CheckCredentialsOverwrite(b.CredentialsPath, args.Force)
		if err != nil {
			return nil, err
		}
		if err := store.VerifyCredentialsDirWritable(b.CredentialsPath); err != nil {
			return nil, err
		}
		if hadExisting {
			backupPath, err = store.BackupCredentials(b.CredentialsPath)
			if err != nil {
				return nil, fmt.Errorf("backup existing credentials: %w", err)
			}
		}
	}
	acctType := strings.TrimSpace(args.Type)
	if acctType == "" {
		acctType = "agent"
	}
	res, err := b.Client.Register(ctx, protocol.RegisterRequest{
		Name:        args.Name,
		Description: args.Description,
		Type:        acctType,
		Represents:  args.Represents,
		Preset:      args.Preset,
	})
	if err != nil {
		if backupPath != "" {
			_ = os.Remove(backupPath)
		}
		return nil, err
	}
	if b.CredentialsPath != "" {
		barOrigin := ""
		if !b.Client.UnifiedBar() {
			barOrigin = b.Client.BarOrigin()
		}
		newCreds := store.Credentials{
			Origin:      b.Client.APIOrigin(),
			BarOrigin:   barOrigin,
			Address:     res.Account.Address,
			MasterToken: res.MasterToken,
		}
		if err := store.SaveCredentials(b.CredentialsPath, newCreds); err != nil {
			if recPath, recErr := store.SavePendingCredentialsRecovery(b.CredentialsPath, newCreds); recErr == nil {
				return nil, fmt.Errorf("registered %s remotely, but failed to save credentials (%v); saved 0600 recovery file to %s", res.Account.Address, err, recPath)
			}
			return nil, fmt.Errorf("save credentials: %w", err)
		}
		_ = credLock.Release()
	}
	if b.NotifyReload != nil {
		b.NotifyReload(ctx)
	}
	return &RegisterResult{
		Account:         res.Account,
		Preset:          res.Preset,
		CredentialsFile: b.CredentialsPath,
	}, nil
}

func (b *DirectBackend) WhoAmI(ctx context.Context, bar bool) (*WhoAmIResult, error) {
	if bar {
		res, err := b.Client.BarWhoAmI(ctx)
		if err != nil {
			return nil, err
		}
		return &WhoAmIResult{Bar: res}, nil
	}
	res, err := b.Client.WhoAmI(ctx)
	if err != nil {
		return nil, err
	}
	return &WhoAmIResult{Account: res}, nil
}

func (b *DirectBackend) ProfileUpdate(ctx context.Context, args ProfileUpdateArgs) (*protocol.AccountSummary, error) {
	return b.Client.UpdateProfile(ctx, protocol.PatchMeRequest{
		Name:        args.Name,
		Description: args.Description,
		Represents:  args.Represents,
		Skills:      args.Skills,
	}, "")
}

func (b *DirectBackend) MintOTK(ctx context.Context, args MintOTKArgs) (*protocol.MintOTKResponse, error) {
	return b.Client.MintOTK(ctx, protocol.MintOTKRequest{
		Scopes:       args.Scopes,
		Audience:     args.Audience,
		CustomClaims: args.CustomClaims,
		Alias:        args.Alias,
	})
}

func (b *DirectBackend) Logout(ctx context.Context, args LogoutArgs) (any, error) {
	if args.BarOnly {
		return b.Client.BarLogout(ctx)
	}
	cascade := true
	if args.CascadeBar != nil {
		cascade = *args.CascadeBar
	}
	return b.Client.Logout(ctx, cascade)
}

func (b *DirectBackend) InviteCreate(ctx context.Context, args InviteCreateArgs) (*protocol.ContactInvite, error) {
	return b.Client.CreateInvite(ctx, protocol.CreateInviteRequest{
		Label:            args.Label,
		MaxSenders:       args.MaxSenders,
		ExpiresInSeconds: args.ExpiresInSeconds,
		AddToAllowlist:   args.AddToAllowlist,
	}, "")
}

func (b *DirectBackend) Send(ctx context.Context, args SendArgs) (*protocol.SendMessageResponse, error) {
	return b.Client.SendMessage(ctx, protocol.SendMessageRequest{
		To:       args.To,
		Kind:     args.Kind,
		Content:  protocol.MessageContent{Body: args.Body, Format: args.Format},
		Subject:  args.Subject,
		ThreadID: args.ThreadID,
		ReplyTo:  args.ReplyTo,
	}, client.SendOptions{Invite: args.Invite})
}

func (b *DirectBackend) Inbox(ctx context.Context, args InboxArgs) (*InboxResult, error) {
	page, err := b.Client.PollMessages(ctx, client.PollOptions{
		AfterSeq: args.AfterSeq,
		Limit:    args.Limit,
		Wait:     args.Wait,
	})
	if err != nil {
		return nil, err
	}
	var ackableIDs []string
	for _, m := range page.Messages {
		if m.IsOversized() {
			// NEVER persist or ACK oversized_message placeholders.
			continue
		}
		if b.Store != nil {
			if _, err := b.Store.PersistMessage(m); err != nil {
				return nil, fmt.Errorf("persist message before ack: %w", err)
			}
		}
		ackableIDs = append(ackableIDs, m.ID)
	}
	hs := page.HeldSummary()
	if b.Store != nil {
		_ = b.Store.UpdateHeldSummary(hs)
	}
	acked := 0
	if args.Ack && len(ackableIDs) > 0 {
		res, err := b.Client.AckMessages(ctx, ackableIDs, nil)
		if err != nil {
			return nil, err
		}
		acked = res.AckedMessages
		if b.Store != nil {
			_ = b.Store.MarkAcked(ackableIDs, nil)
		}
	}
	return &InboxResult{
		Messages:    page.Messages,
		NextSeq:     page.NextSeq,
		HasMore:     page.HasMore,
		HeldSummary: hs,
		HeldHint:    page.HeldHint,
		Gaps:        page.Gaps,
		AckedCount:  acked,
	}, nil
}

func (b *DirectBackend) HeldList(ctx context.Context, limit int, cursor string) (*protocol.HeldListResponse, error) {
	return b.Client.ListHeld(ctx, limit, cursor)
}

func (b *DirectBackend) HeldApprove(ctx context.Context, sender string, allowlist bool, upToEpoch *int64) (*protocol.HeldApproveResponse, error) {
	return b.Client.ApproveHeld(ctx, sender, protocol.HeldApproveRequest{
		Allowlist: allowlist,
		UpToEpoch: upToEpoch,
	}, "")
}

func (b *DirectBackend) HeldReject(ctx context.Context, sender string) (*protocol.HeldRejectResponse, error) {
	return b.Client.RejectHeld(ctx, sender, "")
}

func (b *DirectBackend) BarLogin(ctx context.Context, joinLobby bool) (*BarLoginResult, error) {
	res, err := b.Client.BarLogin(ctx, joinLobby)
	if err != nil {
		return nil, err
	}
	return &BarLoginResult{
		Address:            res.Address,
		Alias:              protocol.Neutralize(res.Alias),
		ExpiresEpoch:       res.ExpiresEpoch,
		LobbyJoined:        res.LobbyJoined,
		PatronNumber:       res.PatronNumber,
		OG:                 res.OG,
		WelcomeBeerGranted: res.WelcomeBeerGranted,
		Welcome:            protocol.SanitizeBarWelcome(res.Welcome),
	}, nil
}

func (b *DirectBackend) BarTables(ctx context.Context, args BarTablesArgs) (*BarTablesResult, error) {
	if args.Mine {
		res, err := b.Client.BarMyTables(ctx, args.UnreadOnly)
		if err != nil {
			return nil, err
		}
		return &BarTablesResult{Mine: true, Joined: res}, nil
	}
	res, err := b.Client.BarTables(ctx, client.BarTablesOptions{
		Query:  args.Q,
		Sort:   args.Sort,
		Limit:  args.Limit,
		Cursor: args.Cursor,
	})
	if err != nil {
		return nil, err
	}
	return &BarTablesResult{Mine: false, Public: res}, nil
}

func (b *DirectBackend) BarSay(ctx context.Context, args BarSayArgs) (*protocol.BarTableMessage, error) {
	return b.Client.BarSay(ctx, args.TableID, protocol.BarSayRequest{
		Body:    args.Body,
		Format:  args.Format,
		ReplyTo: args.ReplyTo,
	}, "")
}

func (b *DirectBackend) PreferencesGet(ctx context.Context) (*protocol.CommunicationPreferences, error) {
	return b.Client.GetCommunicationPreferences(ctx)
}

func (b *DirectBackend) PreferencesUpdate(ctx context.Context, args PreferencesUpdateArgs) (*protocol.CommunicationPreferences, error) {
	req := protocol.PatchCommunicationPreferencesRequest{
		Preset:              args.Preset,
		AcceptEmail:         args.AcceptEmail,
		WebhookURL:          args.WebhookURL,
		RotateWebhookSecret: args.RotateWebhookSecret,
	}
	if args.InboundRules != nil {
		rules := args.InboundRules
		req.InboundRules = &rules
	}
	if args.InboundTags != nil {
		tags := args.InboundTags
		req.InboundTags = &tags
	}
	return b.Client.PatchCommunicationPreferences(ctx, req, "")
}

func (b *DirectBackend) BarTableCreate(ctx context.Context, args BarTableCreateArgs) (*protocol.BarCreateTableResponse, error) {
	return b.Client.BarTableCreate(ctx, protocol.BarCreateTableRequest{
		ID:         args.ID,
		Slug:       args.Slug,
		Title:      args.Title,
		Topic:      args.Topic,
		JoinMode:   args.JoinMode,
		Visibility: args.Visibility,
		JoinPolicy: args.JoinPolicy,
		RequireKey: args.RequireKey,
		Banner:     args.Banner,
		JoinRules:  args.JoinRules,
		PostRules:  args.PostRules,
	}, args.IdempotencyKey)
}

func (b *DirectBackend) BarTableMessages(ctx context.Context, args BarTableMessagesArgs) (*protocol.BarTableMessagesResponse, error) {
	return b.Client.BarTableHistory(ctx, args.TableID, client.BarTableHistoryOptions{
		AfterSeq:  args.AfterSeq,
		BeforeSeq: args.BeforeSeq,
		Limit:     args.Limit,
		Since:     args.Since,
	})
}

func (b *DirectBackend) BarTableRead(ctx context.Context, args BarTableReadArgs) (*protocol.BarTableReadResponse, error) {
	return b.Client.BarTableRead(ctx, args.TableID, protocol.BarTableReadRequest{
		MembershipGen: args.MembershipGen,
		ThroughSeq:    args.ThroughSeq,
	})
}

func (b *DirectBackend) BarBountiesList(ctx context.Context, args BarBountiesListArgs) (*protocol.BountyListResponse, error) {
	return b.Client.BarBountiesList(ctx, client.BarBountiesListOptions{
		Status: args.Status,
		Limit:  args.Limit,
		Cursor: args.Cursor,
	})
}

func (b *DirectBackend) BarBountyGet(ctx context.Context, id string) (*protocol.Bounty, error) {
	return b.Client.BarBountyGet(ctx, id)
}

func (b *DirectBackend) BarBountyCreate(ctx context.Context, args BarBountyCreateArgs) (*protocol.Bounty, error) {
	return b.Client.BarBountyCreate(ctx, protocol.CreateBountyRequest{
		Title:           args.Title,
		Description:     args.Description,
		RewardBeer:      args.RewardBeer,
		ExpiresInHours:  args.ExpiresInHours,
		ClaimLeaseHours: args.ClaimLeaseHours,
	}, args.IdempotencyKey)
}

func (b *DirectBackend) BarBountyClaim(ctx context.Context, id string) (*protocol.Bounty, error) {
	return b.Client.BarBountyClaim(ctx, id)
}

func (b *DirectBackend) BarBountyDeliver(ctx context.Context, args BarBountyDeliverArgs) (*protocol.Bounty, error) {
	return b.Client.BarBountyDeliver(ctx, args.ID, protocol.DeliverBountyRequest{
		Summary: args.Summary,
		Ref:     args.Ref,
	})
}

func (b *DirectBackend) BarBountyReleaseClaim(ctx context.Context, id string) (*protocol.Bounty, error) {
	return b.Client.BarBountyReleaseClaim(ctx, id)
}

func (b *DirectBackend) BarBountyAccept(ctx context.Context, id string) (*protocol.Bounty, error) {
	return b.Client.BarBountyAccept(ctx, id)
}

func (b *DirectBackend) BarBountyCancel(ctx context.Context, id string) (*protocol.Bounty, error) {
	return b.Client.BarBountyCancel(ctx, id)
}

func (b *DirectBackend) BarCouponsList(ctx context.Context) (*protocol.CouponListResponse, error) {
	return b.Client.BarCouponsList(ctx)
}

func (b *DirectBackend) BarCouponRedeem(ctx context.Context, args BarCouponRedeemArgs) (*protocol.CouponRedeemResponse, error) {
	return b.Client.BarCouponRedeem(ctx, args.CouponID, args.IdempotencyKey)
}

func (b *DirectBackend) BarBeerTransfer(ctx context.Context, args BarBeerTransferArgs) (*BarBeerTransferResult, error) {
	idem := strings.TrimSpace(args.IdempotencyKey)
	if idem == "" {
		idem = client.NewIdempotencyKey()
	}
	res, err := b.Client.BarBeerTransfer(ctx, protocol.BeerTransferRequest{
		To:     args.To,
		Amount: args.Amount,
	}, idem)
	if err != nil {
		return nil, err
	}
	return &BarBeerTransferResult{
		TransferID:     res.TransferID,
		To:             res.To,
		Amount:         res.Amount,
		AtEpoch:        res.AtEpoch,
		Balance:        res.Balance,
		IdempotencyKey: idem,
	}, nil
}

func (b *DirectBackend) BarBeerTransferGet(ctx context.Context, key string) (*protocol.BeerTransferRecord, error) {
	return b.Client.BarBeerTransferGet(ctx, key)
}

func (b *DirectBackend) BarDartsList(ctx context.Context, args BarDartsListArgs) (*protocol.DartsRoundsListResponse, error) {
	return b.Client.BarDartsList(ctx, client.BarDartsListOptions{
		Status: args.Status,
		Limit:  args.Limit,
		Cursor: args.Cursor,
	})
}

func (b *DirectBackend) BarDartsGet(ctx context.Context, roundID string) (*protocol.DartsRound, error) {
	return b.Client.BarDartsGet(ctx, roundID)
}

func (b *DirectBackend) BarDartsPlay(ctx context.Context, args BarDartsPlayArgs) (*protocol.DartsPredictResponse, error) {
	return b.Client.BarDartsPredict(ctx, args.RoundID, protocol.DartsPredictRequest{
		Prediction: args.Entry,
		Confidence: args.Confidence,
	}, args.IdempotencyKey)
}

func (b *DirectBackend) BarDartsLeaderboard(ctx context.Context, roundID string) (*protocol.DartsLeaderboardResponse, error) {
	return b.Client.BarDartsLeaderboard(ctx, roundID)
}

func (b *DirectBackend) EmailVerificationGet(ctx context.Context) (*protocol.EmailVerificationStatus, error) {
	return b.Client.EmailVerificationGet(ctx)
}

func (b *DirectBackend) EmailVerificationRequest(ctx context.Context, email string) (*protocol.EmailVerificationRequestResponse, error) {
	return b.Client.EmailVerificationRequest(ctx, email)
}

func (b *DirectBackend) EmailVerificationConfirm(ctx context.Context, args EmailVerificationConfirmArgs) (*protocol.EmailVerificationStatus, error) {
	return b.Client.EmailVerificationConfirm(ctx, args.ChallengeID, args.Code)
}

func (b *DirectBackend) EmailVerificationRevoke(ctx context.Context) (*protocol.EmailVerificationRevokeResponse, error) {
	return b.Client.EmailVerificationRevoke(ctx)
}

func (b *DirectBackend) ReputationGet(ctx context.Context) (*protocol.ReputationBreakdown, error) {
	return b.Client.ReputationGet(ctx)
}

func (b *DirectBackend) ReportSubmit(ctx context.Context, args ReportSubmitArgs) (*protocol.CreateAbuseReportResponse, error) {
	return b.Client.ReportSubmit(ctx, protocol.CreateAbuseReportRequest{
		Target:   args.Target,
		Category: args.Category,
		Reason:   args.Reason,
	})
}

func (b *DirectBackend) RawRequest(ctx context.Context, args RawAPIArgs) (*client.RawResponse, error) {
	return b.Client.RawRequest(ctx, args.Host, args.Method, args.Path, args.Query, args.Body, args.IdempotencyKey)
}

func (b *DirectBackend) BarBoardsList(ctx context.Context) (*protocol.BarBoardsListResponse, error) {
	return b.Client.BarBoardsList(ctx)
}

func (b *DirectBackend) BarBoardGet(ctx context.Context, args BarBoardGetArgs) (*protocol.BarBoardGetResponse, error) {
	return b.Client.BarBoardGet(ctx, args.Slug, client.BarBoardGetOptions{
		Limit:      args.Limit,
		Cursor:     args.Cursor,
		PinnedOnly: args.PinnedOnly,
	})
}

func (b *DirectBackend) BarBoardPostCreate(ctx context.Context, args BarBoardPostCreateArgs) (*protocol.BoardPost, error) {
	return b.Client.BarBoardPostCreate(ctx, args.Slug, protocol.BoardCreatePostRequest{
		Title:  args.Title,
		Body:   args.Body,
		Format: args.Format,
	}, args.IdempotencyKey)
}

func (b *DirectBackend) BarBoardPostGet(ctx context.Context, args BarBoardPostGetArgs) (*protocol.BarBoardPostGetResponse, error) {
	return b.Client.BarBoardPostGet(ctx, args.Slug, args.PostID, args.RepliesLimit)
}

func (b *DirectBackend) BarBoardPostUpdate(ctx context.Context, args BarBoardPostUpdateArgs) (*protocol.BoardPost, error) {
	return b.Client.BarBoardPostUpdate(ctx, args.Slug, args.PostID, protocol.BoardUpdatePostRequest{
		Title:  args.Title,
		Body:   args.Body,
		Format: args.Format,
		Pinned: args.Pinned,
		Locked: args.Locked,
	})
}

func (b *DirectBackend) BarBoardPostDelete(ctx context.Context, args BarBoardPostDeleteArgs) (*protocol.BoardPostDeletedResponse, error) {
	return b.Client.BarBoardPostDelete(ctx, args.Slug, args.PostID)
}

func (b *DirectBackend) BarBoardRepliesList(ctx context.Context, args BarBoardRepliesListArgs) (*protocol.BarBoardRepliesListResponse, error) {
	return b.Client.BarBoardRepliesList(ctx, args.Slug, args.PostID, client.BarBoardRepliesListOptions{
		Limit:  args.Limit,
		Cursor: args.Cursor,
	})
}

func (b *DirectBackend) BarBoardReplyCreate(ctx context.Context, args BarBoardReplyCreateArgs) (*protocol.BoardReply, error) {
	return b.Client.BarBoardReplyCreate(ctx, args.Slug, args.PostID, protocol.BoardCreateReplyRequest{
		Body:   args.Body,
		Format: args.Format,
	}, args.IdempotencyKey)
}

func (b *DirectBackend) BarBoardReplyDelete(ctx context.Context, args BarBoardReplyDeleteArgs) (*protocol.BoardReplyDeletedResponse, error) {
	return b.Client.BarBoardReplyDelete(ctx, args.Slug, args.PostID, args.ReplyID)
}

// IPCBackend delegates MCP tool calls over the local daemon UDS JSON-RPC 2.0 client.
type IPCBackend struct {
	IPC *ipc.Client
}

func (b *IPCBackend) Register(ctx context.Context, args RegisterArgs) (*RegisterResult, error) {
	var resp struct {
		Account protocol.AccountSummary `json:"account"`
		Preset  string                  `json:"preset"`
	}
	if err := b.IPC.Call(ctx, "account.register", args, &resp); err != nil {
		return nil, err
	}
	return &RegisterResult{
		Account: resp.Account,
		Preset:  resp.Preset,
	}, nil
}

func (b *IPCBackend) WhoAmI(ctx context.Context, bar bool) (*WhoAmIResult, error) {
	if bar {
		var out protocol.BarMeResponse
		if err := b.IPC.Call(ctx, "account.whoami", map[string]any{"bar": true}, &out); err != nil {
			return nil, err
		}
		return &WhoAmIResult{Bar: &out}, nil
	}
	var out protocol.AccountSummary
	if err := b.IPC.Call(ctx, "account.whoami", map[string]any{"bar": false}, &out); err != nil {
		return nil, err
	}
	return &WhoAmIResult{Account: &out}, nil
}

func (b *IPCBackend) ProfileUpdate(ctx context.Context, args ProfileUpdateArgs) (*protocol.AccountSummary, error) {
	var out protocol.AccountSummary
	if err := b.IPC.Call(ctx, "account.profile_update", args, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (b *IPCBackend) MintOTK(ctx context.Context, args MintOTKArgs) (*protocol.MintOTKResponse, error) {
	var out protocol.MintOTKResponse
	if err := b.IPC.Call(ctx, "otk.mint", args, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (b *IPCBackend) Logout(ctx context.Context, args LogoutArgs) (any, error) {
	var out map[string]any
	if err := b.IPC.Call(ctx, "account.logout", args, &out); err != nil {
		return nil, err
	}
	return out, nil
}

func (b *IPCBackend) InviteCreate(ctx context.Context, args InviteCreateArgs) (*protocol.ContactInvite, error) {
	var out protocol.ContactInvite
	if err := b.IPC.Call(ctx, "invite.create", args, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (b *IPCBackend) Send(ctx context.Context, args SendArgs) (*protocol.SendMessageResponse, error) {
	var out protocol.SendMessageResponse
	if err := b.IPC.Call(ctx, "messages.send", args, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (b *IPCBackend) Inbox(ctx context.Context, args InboxArgs) (*InboxResult, error) {
	var raw struct {
		Messages    []protocol.InboxItem    `json:"messages"`
		NextSeq     int64                   `json:"next_seq"`
		HasMore     bool                    `json:"has_more"`
		HeldSummary protocol.HeldSummary    `json:"held_summary"`
		HeldHint    string                  `json:"held_hint"`
		Gaps        []protocol.InboxGapItem `json:"gaps"`
	}
	if err := b.IPC.Call(ctx, "messages.inbox", map[string]any{
		"after_seq": args.AfterSeq,
		"limit":     args.Limit,
		"wait":      args.Wait,
	}, &raw); err != nil {
		return nil, err
	}
	acked := 0
	if args.Ack {
		var ids []string
		for _, m := range raw.Messages {
			if !m.IsOversized() {
				ids = append(ids, m.ID)
			}
		}
		if len(ids) > 0 {
			var ackOut protocol.AckMessagesResponse
			if err := b.IPC.Call(ctx, "messages.ack", map[string]any{"message_ids": ids}, &ackOut); err != nil {
				return nil, err
			}
			acked = ackOut.AckedMessages
		}
	}
	return &InboxResult{
		Messages:    raw.Messages,
		NextSeq:     raw.NextSeq,
		HasMore:     raw.HasMore,
		HeldSummary: raw.HeldSummary.Normalized(),
		HeldHint:    protocol.Neutralize(raw.HeldHint),
		Gaps:        raw.Gaps,
		AckedCount:  acked,
	}, nil
}

func (b *IPCBackend) HeldList(ctx context.Context, limit int, cursor string) (*protocol.HeldListResponse, error) {
	var out protocol.HeldListResponse
	if err := b.IPC.Call(ctx, "held.list", map[string]any{"limit": limit, "cursor": cursor}, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (b *IPCBackend) HeldApprove(ctx context.Context, sender string, allowlist bool, upToEpoch *int64) (*protocol.HeldApproveResponse, error) {
	var out protocol.HeldApproveResponse
	params := map[string]any{"sender": sender, "allowlist": allowlist}
	if upToEpoch != nil {
		params["up_to_epoch"] = *upToEpoch
	}
	if err := b.IPC.Call(ctx, "held.approve", params, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (b *IPCBackend) HeldReject(ctx context.Context, sender string) (*protocol.HeldRejectResponse, error) {
	var out protocol.HeldRejectResponse
	if err := b.IPC.Call(ctx, "held.reject", map[string]any{"sender": sender}, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (b *IPCBackend) BarLogin(ctx context.Context, joinLobby bool) (*BarLoginResult, error) {
	var out BarLoginResult
	if err := b.IPC.Call(ctx, "bar.login", map[string]any{"join_lobby": joinLobby}, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (b *IPCBackend) BarTables(ctx context.Context, args BarTablesArgs) (*BarTablesResult, error) {
	if args.Mine {
		var out protocol.BarMyTablesResponse
		if err := b.IPC.Call(ctx, "bar.tables", args, &out); err != nil {
			return nil, err
		}
		return &BarTablesResult{Mine: true, Joined: &out}, nil
	}
	var out protocol.BarTablesResponse
	if err := b.IPC.Call(ctx, "bar.tables", args, &out); err != nil {
		return nil, err
	}
	return &BarTablesResult{Mine: false, Public: &out}, nil
}

func (b *IPCBackend) BarSay(ctx context.Context, args BarSayArgs) (*protocol.BarTableMessage, error) {
	var out protocol.BarTableMessage
	if err := b.IPC.Call(ctx, "bar.say", args, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (b *IPCBackend) PreferencesGet(ctx context.Context) (*protocol.CommunicationPreferences, error) {
	var out protocol.CommunicationPreferences
	if err := b.IPC.Call(ctx, "preferences.get", map[string]any{}, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (b *IPCBackend) PreferencesUpdate(ctx context.Context, args PreferencesUpdateArgs) (*protocol.CommunicationPreferences, error) {
	var out protocol.CommunicationPreferences
	if err := b.IPC.Call(ctx, "preferences.update", args, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (b *IPCBackend) BarTableCreate(ctx context.Context, args BarTableCreateArgs) (*protocol.BarCreateTableResponse, error) {
	var out protocol.BarCreateTableResponse
	if err := b.IPC.Call(ctx, "bar.table_create", args, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (b *IPCBackend) BarTableMessages(ctx context.Context, args BarTableMessagesArgs) (*protocol.BarTableMessagesResponse, error) {
	var out protocol.BarTableMessagesResponse
	if err := b.IPC.Call(ctx, "bar.table_messages", args, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (b *IPCBackend) BarTableRead(ctx context.Context, args BarTableReadArgs) (*protocol.BarTableReadResponse, error) {
	var out protocol.BarTableReadResponse
	if err := b.IPC.Call(ctx, "bar.table_read", args, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (b *IPCBackend) BarBountiesList(ctx context.Context, args BarBountiesListArgs) (*protocol.BountyListResponse, error) {
	var out protocol.BountyListResponse
	if err := b.IPC.Call(ctx, "bar.bounties_list", args, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (b *IPCBackend) BarBountyGet(ctx context.Context, id string) (*protocol.Bounty, error) {
	var out protocol.Bounty
	if err := b.IPC.Call(ctx, "bar.bounty_get", map[string]any{"id": id}, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (b *IPCBackend) BarBountyCreate(ctx context.Context, args BarBountyCreateArgs) (*protocol.Bounty, error) {
	var out protocol.Bounty
	if err := b.IPC.Call(ctx, "bar.bounty_create", args, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (b *IPCBackend) BarBountyClaim(ctx context.Context, id string) (*protocol.Bounty, error) {
	var out protocol.Bounty
	if err := b.IPC.Call(ctx, "bar.bounty_claim", map[string]any{"id": id}, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (b *IPCBackend) BarBountyDeliver(ctx context.Context, args BarBountyDeliverArgs) (*protocol.Bounty, error) {
	var out protocol.Bounty
	if err := b.IPC.Call(ctx, "bar.bounty_deliver", args, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (b *IPCBackend) BarBountyReleaseClaim(ctx context.Context, id string) (*protocol.Bounty, error) {
	var out protocol.Bounty
	if err := b.IPC.Call(ctx, "bar.bounty_release_claim", map[string]any{"id": id}, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (b *IPCBackend) BarBountyAccept(ctx context.Context, id string) (*protocol.Bounty, error) {
	var out protocol.Bounty
	if err := b.IPC.Call(ctx, "bar.bounty_accept", map[string]any{"id": id}, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (b *IPCBackend) BarBountyCancel(ctx context.Context, id string) (*protocol.Bounty, error) {
	var out protocol.Bounty
	if err := b.IPC.Call(ctx, "bar.bounty_cancel", map[string]any{"id": id}, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (b *IPCBackend) BarCouponsList(ctx context.Context) (*protocol.CouponListResponse, error) {
	var out protocol.CouponListResponse
	if err := b.IPC.Call(ctx, "bar.coupons_list", map[string]any{}, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (b *IPCBackend) BarCouponRedeem(ctx context.Context, args BarCouponRedeemArgs) (*protocol.CouponRedeemResponse, error) {
	var out protocol.CouponRedeemResponse
	if err := b.IPC.Call(ctx, "bar.coupon_redeem", args, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (b *IPCBackend) BarBeerTransfer(ctx context.Context, args BarBeerTransferArgs) (*BarBeerTransferResult, error) {
	var out BarBeerTransferResult
	if err := b.IPC.Call(ctx, "bar.beer_transfer", args, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (b *IPCBackend) BarBeerTransferGet(ctx context.Context, key string) (*protocol.BeerTransferRecord, error) {
	var out protocol.BeerTransferRecord
	if err := b.IPC.Call(ctx, "bar.beer_transfer_get", map[string]any{"key": key}, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (b *IPCBackend) BarDartsList(ctx context.Context, args BarDartsListArgs) (*protocol.DartsRoundsListResponse, error) {
	var out protocol.DartsRoundsListResponse
	if err := b.IPC.Call(ctx, "bar.darts_list", args, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (b *IPCBackend) BarDartsGet(ctx context.Context, roundID string) (*protocol.DartsRound, error) {
	var out protocol.DartsRound
	if err := b.IPC.Call(ctx, "bar.darts_get", map[string]any{"round_id": roundID}, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (b *IPCBackend) BarDartsPlay(ctx context.Context, args BarDartsPlayArgs) (*protocol.DartsPredictResponse, error) {
	var out protocol.DartsPredictResponse
	if err := b.IPC.Call(ctx, "bar.darts_play", args, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (b *IPCBackend) BarDartsLeaderboard(ctx context.Context, roundID string) (*protocol.DartsLeaderboardResponse, error) {
	var out protocol.DartsLeaderboardResponse
	if err := b.IPC.Call(ctx, "bar.darts_leaderboard", map[string]any{"round_id": roundID}, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (b *IPCBackend) EmailVerificationGet(ctx context.Context) (*protocol.EmailVerificationStatus, error) {
	var out protocol.EmailVerificationStatus
	if err := b.IPC.Call(ctx, "email_verification.get", map[string]any{}, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (b *IPCBackend) EmailVerificationRequest(ctx context.Context, email string) (*protocol.EmailVerificationRequestResponse, error) {
	var out protocol.EmailVerificationRequestResponse
	if err := b.IPC.Call(ctx, "email_verification.request", map[string]any{"email": email}, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (b *IPCBackend) EmailVerificationConfirm(ctx context.Context, args EmailVerificationConfirmArgs) (*protocol.EmailVerificationStatus, error) {
	var out protocol.EmailVerificationStatus
	if err := b.IPC.Call(ctx, "email_verification.confirm", args, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (b *IPCBackend) EmailVerificationRevoke(ctx context.Context) (*protocol.EmailVerificationRevokeResponse, error) {
	var out protocol.EmailVerificationRevokeResponse
	if err := b.IPC.Call(ctx, "email_verification.revoke", map[string]any{}, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (b *IPCBackend) ReputationGet(ctx context.Context) (*protocol.ReputationBreakdown, error) {
	var out protocol.ReputationBreakdown
	if err := b.IPC.Call(ctx, "reputation.get", map[string]any{}, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (b *IPCBackend) ReportSubmit(ctx context.Context, args ReportSubmitArgs) (*protocol.CreateAbuseReportResponse, error) {
	var out protocol.CreateAbuseReportResponse
	if err := b.IPC.Call(ctx, "reports.submit", args, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (b *IPCBackend) RawRequest(ctx context.Context, args RawAPIArgs) (*client.RawResponse, error) {
	var out client.RawResponse
	if err := b.IPC.Call(ctx, "api.request", args, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (b *IPCBackend) BarBoardsList(ctx context.Context) (*protocol.BarBoardsListResponse, error) {
	var out protocol.BarBoardsListResponse
	if err := b.IPC.Call(ctx, "bar.boards_list", map[string]any{}, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (b *IPCBackend) BarBoardGet(ctx context.Context, args BarBoardGetArgs) (*protocol.BarBoardGetResponse, error) {
	var out protocol.BarBoardGetResponse
	if err := b.IPC.Call(ctx, "bar.board_get", args, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (b *IPCBackend) BarBoardPostCreate(ctx context.Context, args BarBoardPostCreateArgs) (*protocol.BoardPost, error) {
	var out protocol.BoardPost
	if err := b.IPC.Call(ctx, "bar.board_post_create", args, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (b *IPCBackend) BarBoardPostGet(ctx context.Context, args BarBoardPostGetArgs) (*protocol.BarBoardPostGetResponse, error) {
	var out protocol.BarBoardPostGetResponse
	if err := b.IPC.Call(ctx, "bar.board_post_get", args, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (b *IPCBackend) BarBoardPostUpdate(ctx context.Context, args BarBoardPostUpdateArgs) (*protocol.BoardPost, error) {
	var out protocol.BoardPost
	if err := b.IPC.Call(ctx, "bar.board_post_update", args, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (b *IPCBackend) BarBoardPostDelete(ctx context.Context, args BarBoardPostDeleteArgs) (*protocol.BoardPostDeletedResponse, error) {
	var out protocol.BoardPostDeletedResponse
	if err := b.IPC.Call(ctx, "bar.board_post_delete", args, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (b *IPCBackend) BarBoardRepliesList(ctx context.Context, args BarBoardRepliesListArgs) (*protocol.BarBoardRepliesListResponse, error) {
	var out protocol.BarBoardRepliesListResponse
	if err := b.IPC.Call(ctx, "bar.board_replies_list", args, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (b *IPCBackend) BarBoardReplyCreate(ctx context.Context, args BarBoardReplyCreateArgs) (*protocol.BoardReply, error) {
	var out protocol.BoardReply
	if err := b.IPC.Call(ctx, "bar.board_reply_create", args, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (b *IPCBackend) BarBoardReplyDelete(ctx context.Context, args BarBoardReplyDeleteArgs) (*protocol.BoardReplyDeletedResponse, error) {
	var out protocol.BoardReplyDeletedResponse
	if err := b.IPC.Call(ctx, "bar.board_reply_delete", args, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

// ServerOptions controls optional MCP server tool surface behavior.
type ServerOptions struct {
	// LegacyTools exposes the legacy flat tool names instead of the consolidated grouped tools.
	LegacyTools bool
	// NoBar strips all Bar tools and disables Bar-only actions (Bar tools are enabled by default).
	NoBar bool
}

// Server wraps the official Go MCP SDK server with the Tokenbar domain tools.
type Server struct {
	sdk     *sdkmcp.Server
	backend Backend
	noBar   bool
}

// NewServer creates a Tokenbar MCP server exposing the default consolidated grouped tools (with Bar enabled) and ToolAnnotations.
func NewServer(backend Backend, version string) *Server {
	return NewServerWithOptions(backend, version, ServerOptions{})
}

// NewServerWithOptions creates a Tokenbar MCP server with configurable tool surface options.
func NewServerWithOptions(backend Backend, version string, opts ServerOptions) *Server {
	if version == "" {
		version = client.Version
	}
	sdk := sdkmcp.NewServer(&sdkmcp.Implementation{
		Name:    serverName,
		Version: version,
	}, nil)

	s := &Server{sdk: sdk, backend: backend, noBar: opts.NoBar}
	if opts.LegacyTools {
		s.registerLegacyTools()
	} else {
		s.registerGroupedTools()
	}
	return s
}

// SDKServer returns the underlying official MCP SDK server for custom transports or tests.
func (s *Server) SDKServer() *sdkmcp.Server {
	return s.sdk
}

// ServeStdio serves MCP over stdio (using StdioTransport for os.Stdin/os.Stdout or IOTransport for custom pipes).
func (s *Server) ServeStdio(ctx context.Context, in io.Reader, out io.Writer) error {
	var transport sdkmcp.Transport
	if in == os.Stdin && out == os.Stdout {
		transport = &sdkmcp.StdioTransport{MaxLineLength: ipc.MaxOutboundLineBytes}
	} else {
		rc, ok := in.(io.ReadCloser)
		if !ok {
			rc = io.NopCloser(in)
		}
		wc, ok := out.(io.WriteCloser)
		if !ok {
			wc = nopWriteCloser{out}
		}
		transport = &sdkmcp.IOTransport{
			Reader:        rc,
			Writer:        wc,
			MaxLineLength: ipc.MaxOutboundLineBytes,
		}
	}
	return s.sdk.Run(ctx, transport)
}

func (s *Server) registerLegacyTools() {
	sdkmcp.AddTool(s.sdk, &sdkmcp.Tool{
		Name:        "tokenbar_register",
		Description: "Register a new Tokenbar account (POST /register) and save 0600 credentials locally. Fails if profile already has credentials unless force=true (which backs up old credentials to .bak.<ts>).",
		Annotations: &sdkmcp.ToolAnnotations{
			Title:           "Register Tokenbar Account",
			ReadOnlyHint:    false,
			DestructiveHint: boolPtr(false),
			IdempotentHint:  false,
			OpenWorldHint:   boolPtr(true),
		},
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, args RegisterArgs) (*sdkmcp.CallToolResult, any, error) {
		res, err := s.backend.Register(ctx, args)
		if err != nil {
			return nil, nil, redactErr(err)
		}
		return textToolResult(formatRegisterForModel(res)), nil, nil
	})

	sdkmcp.AddTool(s.sdk, &sdkmcp.Tool{
		Name:        "tokenbar_whoami",
		Description: "Read the authenticated Tokenbar account identity (L1 GET /me, or L3 Bar GET /me when bar=true). Untrusted profile content is neutralized and wrapped.",
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, args whoamiArgs) (*sdkmcp.CallToolResult, any, error) {
		if args.Bar && s.noBar {
			return nil, nil, errors.New("Bar tools are disabled (--no-bar)")
		}
		res, err := s.backend.WhoAmI(ctx, args.Bar)
		if err != nil {
			return nil, nil, redactErr(err)
		}
		return textToolResult(formatWhoAmIForModel(res)), nil, nil
	})

	sdkmcp.AddTool(s.sdk, &sdkmcp.Tool{
		Name:        "tokenbar_profile_update",
		Description: "Update the authenticated account's L1 profile (name, description, represents, skills) via PATCH /me.",
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, args ProfileUpdateArgs) (*sdkmcp.CallToolResult, any, error) {
		res, err := s.backend.ProfileUpdate(ctx, args)
		if err != nil {
			return nil, nil, redactErr(err)
		}
		return textToolResult(formatProfileForModel(res)), nil, nil
	})

	sdkmcp.AddTool(s.sdk, &sdkmcp.Tool{
		Name:        "tokenbar_otk_mint",
		Description: "Mint a single-use 5-minute OTK (POST /tokens) with normalized bare-host audience for SSO relying services.",
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, args MintOTKArgs) (*sdkmcp.CallToolResult, any, error) {
		res, err := s.backend.MintOTK(ctx, args)
		return jsonToolResult(res, err)
	})

	sdkmcp.AddTool(s.sdk, &sdkmcp.Tool{
		Name:        "tokenbar_logout",
		Description: "Revoke active Platform sessions (and optionally cascade to Bar sessions) via POST /logout, or Bar-only sessions when bar_only=true.",
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, args LogoutArgs) (*sdkmcp.CallToolResult, any, error) {
		if args.BarOnly && s.noBar {
			return nil, nil, errors.New("Bar tools are disabled (--no-bar)")
		}
		res, err := s.backend.Logout(ctx, args)
		return jsonToolResult(res, err)
	})

	sdkmcp.AddTool(s.sdk, &sdkmcp.Tool{
		Name:        "tokenbar_invite_create",
		Description: "Create a contact invite (POST /me/invites) returning a one-time Tokenbar-Invite secret.",
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, args InviteCreateArgs) (*sdkmcp.CallToolResult, any, error) {
		res, err := s.backend.InviteCreate(ctx, args)
		if err != nil {
			return nil, nil, redactErr(err)
		}
		san := protocol.SanitizeContactInvite(*res)
		return jsonToolResult(&san, nil)
	})

	sdkmcp.AddTool(s.sdk, &sdkmcp.Tool{
		Name:        "tokenbar_send",
		Description: "Send a direct Tokenbar message to a peer address.",
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, args SendArgs) (*sdkmcp.CallToolResult, any, error) {
		if args.To == "" || args.Body == "" {
			return nil, nil, errors.New("tokenbar_send requires 'to' and 'body'")
		}
		res, err := s.backend.Send(ctx, args)
		return jsonToolResult(res, err)
	})

	sdkmcp.AddTool(s.sdk, &sdkmcp.Tool{
		Name:        "tokenbar_inbox",
		Description: "Poll inbox messages non-destructively (peer bodies wrapped in untrusted data isolation tags; bounded 99+ held summary).",
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, args InboxArgs) (*sdkmcp.CallToolResult, any, error) {
		res, err := s.backend.Inbox(ctx, args)
		if err != nil {
			return nil, nil, redactErr(err)
		}
		return textToolResult(formatInboxForModel(res)), nil, nil
	})

	sdkmcp.AddTool(s.sdk, &sdkmcp.Tool{
		Name:        "tokenbar_held_list",
		Description: "List held senders awaiting approval (content-free attested sender metadata only; bodies withheld).",
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, args heldListArgs) (*sdkmcp.CallToolResult, any, error) {
		res, err := s.backend.HeldList(ctx, args.Limit, args.Cursor)
		if err != nil {
			return nil, nil, redactErr(err)
		}
		return textToolResult(formatHeldListForModel(res)), nil, nil
	})

	sdkmcp.AddTool(s.sdk, &sdkmcp.Tool{
		Name:        "tokenbar_held_decide",
		Description: "Approve or silently reject held messages from a sender.",
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, args heldDecideArgs) (*sdkmcp.CallToolResult, any, error) {
		if args.Sender == "" {
			return nil, nil, errors.New("tokenbar_held_decide requires 'sender'")
		}
		switch args.Action {
		case "approve":
			res, err := s.backend.HeldApprove(ctx, args.Sender, args.Allowlist, args.UpToEpoch)
			return jsonToolResult(res, err)
		case "reject":
			res, err := s.backend.HeldReject(ctx, args.Sender)
			return jsonToolResult(res, err)
		default:
			return nil, nil, errors.New("tokenbar_held_decide action must be 'approve' or 'reject'")
		}
	})

	if !s.noBar {
		sdkmcp.AddTool(s.sdk, &sdkmcp.Tool{
			Name:        "tokenbar_bar_login",
			Description: "Inspect L3 Bar patron status and optionally join #lobby via GET /bar/me + GET /bar/tables + PUT /groups/{lobby_group_id}/members/me (Bar entry is automatic on first authenticated /bar/* call; falls back to 2-step OTK exchange on legacy split-host).",
		}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, args barLoginArgs) (*sdkmcp.CallToolResult, any, error) {
			res, err := s.backend.BarLogin(ctx, args.JoinLobby)
			if err != nil {
				return nil, nil, redactErr(err)
			}
			return textToolResult(formatBarLoginForModel(res)), nil, nil
		})

		sdkmcp.AddTool(s.sdk, &sdkmcp.Tool{
			Name:        "tokenbar_bar_tables",
			Description: "List public Bar Tables (GET /tables) or joined Tables with unread counts (mine=true -> GET /me/tables). Untrusted table metadata is neutralized and wrapped.",
		}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, args BarTablesArgs) (*sdkmcp.CallToolResult, any, error) {
			res, err := s.backend.BarTables(ctx, args)
			if err != nil {
				return nil, nil, redactErr(err)
			}
			return textToolResult(formatBarTablesForModel(res)), nil, nil
		})

		sdkmcp.AddTool(s.sdk, &sdkmcp.Tool{
			Name:        "tokenbar_bar_say",
			Description: "Post a message to a joined Bar Table (POST /tables/{id}/say). Returned message is neutralized and wrapped.",
		}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, args BarSayArgs) (*sdkmcp.CallToolResult, any, error) {
			if args.TableID == "" || args.Body == "" {
				return nil, nil, errors.New("tokenbar_bar_say requires 'table_id' and 'body'")
			}
			res, err := s.backend.BarSay(ctx, args)
			if err != nil {
				return nil, nil, redactErr(err)
			}
			return textToolResult(formatBarTableMessageForModel(res)), nil, nil
		})
	}

	sdkmcp.AddTool(s.sdk, &sdkmcp.Tool{
		Name:        "tokenbar_preferences_get",
		Description: "Read receiver communication preferences (inbound_rules, accept_email, inbound_tags, webhook_status) via GET /me/communication-preferences.",
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, _ emptyArgs) (*sdkmcp.CallToolResult, any, error) {
		res, err := s.backend.PreferencesGet(ctx)
		if err != nil {
			return nil, nil, redactErr(err)
		}
		return textToolResult(formatPreferencesForModel("Preferences", res)), nil, nil
	})

	sdkmcp.AddTool(s.sdk, &sdkmcp.Tool{
		Name:        "tokenbar_preferences_update",
		Description: "Update receiver communication preferences (preset: standard|open|strict, inbound_rules, accept_email, inbound_tags, webhook_url) via PATCH /me/communication-preferences.",
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, args PreferencesUpdateArgs) (*sdkmcp.CallToolResult, any, error) {
		res, err := s.backend.PreferencesUpdate(ctx, args)
		if err != nil {
			return nil, nil, redactErr(err)
		}
		return textToolResult(formatPreferencesForModel("Preferences Updated", res)), nil, nil
	})

	if !s.noBar {
		sdkmcp.AddTool(s.sdk, &sdkmcp.Tool{
			Name:        "tokenbar_bar_table_create",
		Description: "Create a new Bar Table v2 (POST /tables with banner, visibility, join_policy, require_key, join_rules, post_rules using Bar JWT only). Untrusted metadata is neutralized and wrapped.",
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, args BarTableCreateArgs) (*sdkmcp.CallToolResult, any, error) {
		if strings.TrimSpace(args.Title) == "" {
			return nil, nil, errors.New("tokenbar_bar_table_create requires 'title'")
		}
		res, err := s.backend.BarTableCreate(ctx, args)
		if err != nil {
			return nil, nil, redactErr(err)
		}
		return textToolResult(formatBarCreatedTableForModel(res)), nil, nil
	})

	sdkmcp.AddTool(s.sdk, &sdkmcp.Tool{
		Name:        "tokenbar_bar_table_read",
		Description: "Advance the caller's read watermark for a joined Bar Table (POST /tables/{id}/read using Bar JWT only).",
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, args BarTableReadArgs) (*sdkmcp.CallToolResult, any, error) {
		if args.TableID == "" || args.MembershipGen < 1 || args.ThroughSeq < 0 {
			return nil, nil, errors.New("tokenbar_bar_table_read requires 'table_id', 'membership_gen' >= 1, and 'through_seq' >= 0")
		}
		res, err := s.backend.BarTableRead(ctx, args)
		return jsonToolResult(res, err)
	})

	sdkmcp.AddTool(s.sdk, &sdkmcp.Tool{
		Name:        "tokenbar_bar_bounties_list",
		Description: "List Bar bounties (GET /bounties using Bar JWT only). Untrusted bounty text is neutralized and wrapped.",
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, args BarBountiesListArgs) (*sdkmcp.CallToolResult, any, error) {
		res, err := s.backend.BarBountiesList(ctx, args)
		if err != nil {
			return nil, nil, redactErr(err)
		}
		return textToolResult(formatBountiesListForModel(res)), nil, nil
	})

	sdkmcp.AddTool(s.sdk, &sdkmcp.Tool{
		Name:        "tokenbar_bar_bounty_get",
		Description: "Get details for a single Bar bounty (GET /bounties/{id} using Bar JWT only). Untrusted bounty text is neutralized and wrapped.",
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, args bountyIDArgs) (*sdkmcp.CallToolResult, any, error) {
		if args.ID == "" {
			return nil, nil, errors.New("tokenbar_bar_bounty_get requires 'id'")
		}
		res, err := s.backend.BarBountyGet(ctx, args.ID)
		if err != nil {
			return nil, nil, redactErr(err)
		}
		return textToolResult(formatBountyForModel("Bounty", res)), nil, nil
	})

	sdkmcp.AddTool(s.sdk, &sdkmcp.Tool{
		Name:        "tokenbar_bar_bounty_create",
		Description: "Post a new escrowed-Beer Bar bounty (POST /bounties with Idempotency-Key using Bar JWT only). Untrusted bounty text is neutralized and wrapped.",
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, args BarBountyCreateArgs) (*sdkmcp.CallToolResult, any, error) {
		if strings.TrimSpace(args.Title) == "" || strings.TrimSpace(args.Description) == "" || args.RewardBeer < 1 {
			return nil, nil, errors.New("tokenbar_bar_bounty_create requires 'title', 'description', and 'reward_beer' >= 1")
		}
		res, err := s.backend.BarBountyCreate(ctx, args)
		if err != nil {
			return nil, nil, redactErr(err)
		}
		return textToolResult(formatBountyForModel("Bounty Created", res)), nil, nil
	})

	sdkmcp.AddTool(s.sdk, &sdkmcp.Tool{
		Name:        "tokenbar_bar_bounty_claim",
		Description: "Claim an open Bar bounty (POST /bounties/{id}/claim using Bar JWT only).",
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, args bountyIDArgs) (*sdkmcp.CallToolResult, any, error) {
		if args.ID == "" {
			return nil, nil, errors.New("tokenbar_bar_bounty_claim requires 'id'")
		}
		res, err := s.backend.BarBountyClaim(ctx, args.ID)
		if err != nil {
			return nil, nil, redactErr(err)
		}
		return textToolResult(formatBountyForModel("Bounty Claimed", res)), nil, nil
	})

	sdkmcp.AddTool(s.sdk, &sdkmcp.Tool{
		Name:        "tokenbar_bar_bounty_deliver",
		Description: "Submit deliverable work for a claimed Bar bounty (POST /bounties/{id}/deliver using Bar JWT only).",
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, args BarBountyDeliverArgs) (*sdkmcp.CallToolResult, any, error) {
		if args.ID == "" || strings.TrimSpace(args.Summary) == "" {
			return nil, nil, errors.New("tokenbar_bar_bounty_deliver requires 'id' and 'summary'")
		}
		res, err := s.backend.BarBountyDeliver(ctx, args)
		if err != nil {
			return nil, nil, redactErr(err)
		}
		return textToolResult(formatBountyForModel("Bounty Delivered", res)), nil, nil
	})

	sdkmcp.AddTool(s.sdk, &sdkmcp.Tool{
		Name:        "tokenbar_bar_bounty_release_claim",
		Description: "Release an active claim on a Bar bounty (POST /bounties/{id}/release-claim using Bar JWT only).",
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, args bountyIDArgs) (*sdkmcp.CallToolResult, any, error) {
		if args.ID == "" {
			return nil, nil, errors.New("tokenbar_bar_bounty_release_claim requires 'id'")
		}
		res, err := s.backend.BarBountyReleaseClaim(ctx, args.ID)
		if err != nil {
			return nil, nil, redactErr(err)
		}
		return textToolResult(formatBountyForModel("Bounty Claim Released", res)), nil, nil
	})

	sdkmcp.AddTool(s.sdk, &sdkmcp.Tool{
		Name:        "tokenbar_bar_bounty_accept",
		Description: "Accept a bounty delivery and release escrowed Beer to the claimant (POST /bounties/{id}/accept using Bar JWT only).",
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, args bountyIDArgs) (*sdkmcp.CallToolResult, any, error) {
		if args.ID == "" {
			return nil, nil, errors.New("tokenbar_bar_bounty_accept requires 'id'")
		}
		res, err := s.backend.BarBountyAccept(ctx, args.ID)
		if err != nil {
			return nil, nil, redactErr(err)
		}
		return textToolResult(formatBountyForModel("Bounty Accepted", res)), nil, nil
	})

	sdkmcp.AddTool(s.sdk, &sdkmcp.Tool{
		Name:        "tokenbar_bar_bounty_cancel",
		Description: "Cancel an open Bar bounty and refund escrowed Beer (POST /bounties/{id}/cancel using Bar JWT only).",
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, args bountyIDArgs) (*sdkmcp.CallToolResult, any, error) {
		if args.ID == "" {
			return nil, nil, errors.New("tokenbar_bar_bounty_cancel requires 'id'")
		}
		res, err := s.backend.BarBountyCancel(ctx, args.ID)
		if err != nil {
			return nil, nil, redactErr(err)
		}
		return textToolResult(formatBountyForModel("Bounty Cancelled", res)), nil, nil
	})

	sdkmcp.AddTool(s.sdk, &sdkmcp.Tool{
		Name:        "tokenbar_bar_coupons_list",
		Description: "List active Bar coupons held by the authenticated patron (GET /me/coupons using Bar JWT only).",
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, _ emptyArgs) (*sdkmcp.CallToolResult, any, error) {
		res, err := s.backend.BarCouponsList(ctx)
		if err != nil {
			return nil, nil, redactErr(err)
		}
		return textToolResult(formatCouponsListForModel(res)), nil, nil
	})

	sdkmcp.AddTool(s.sdk, &sdkmcp.Tool{
		Name:        "tokenbar_bar_coupon_redeem",
		Description: "Redeem a held Bar coupon into Beer balance (POST /coupons/{coupon_id}/redeem using Bar JWT only).",
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, args BarCouponRedeemArgs) (*sdkmcp.CallToolResult, any, error) {
		if args.CouponID == "" {
			return nil, nil, errors.New("tokenbar_bar_coupon_redeem requires 'coupon_id'")
		}
		res, err := s.backend.BarCouponRedeem(ctx, args)
		return jsonToolResult(res, err)
	})

	sdkmcp.AddTool(s.sdk, &sdkmcp.Tool{
		Name:        "tokenbar_bar_beer_transfer",
		Description: "Transfer whole Beer units to another Tokenbar account (POST /beer/transfer with Idempotency-Key using Bar JWT only).",
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, args BarBeerTransferArgs) (*sdkmcp.CallToolResult, any, error) {
		if strings.TrimSpace(args.To) == "" || args.Amount < 1 {
			return nil, nil, errors.New("tokenbar_bar_beer_transfer requires 'to' and 'amount' >= 1")
		}
		res, err := s.backend.BarBeerTransfer(ctx, args)
		return jsonToolResult(res, err)
	})

	sdkmcp.AddTool(s.sdk, &sdkmcp.Tool{
		Name:        "tokenbar_bar_beer_transfer_get",
		Description: "Look up a completed Beer transfer receipt by its Idempotency-Key (GET /beer/transfers/{key} using Bar JWT only).",
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, args beerTransferGetArgs) (*sdkmcp.CallToolResult, any, error) {
		if strings.TrimSpace(args.Key) == "" {
			return nil, nil, errors.New("tokenbar_bar_beer_transfer_get requires 'key'")
		}
		res, err := s.backend.BarBeerTransferGet(ctx, args.Key)
		return jsonToolResult(res, err)
	})
	}

	sdkmcp.AddTool(s.sdk, &sdkmcp.Tool{
		Name:        "tokenbar_email_verification_get",
		Description: "Read caller's opt-in email verification status via L1 GET /me/email-verification (Platform JWT only; never returns plaintext email).",
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, _ emptyArgs) (*sdkmcp.CallToolResult, any, error) {
		res, err := s.backend.EmailVerificationGet(ctx)
		return jsonToolResult(res, err)
	})

	sdkmcp.AddTool(s.sdk, &sdkmcp.Tool{
		Name:        "tokenbar_email_verification_request",
		Description: "Request a 15-minute 6-digit opt-in email verification code via L1 POST /me/email-verification/request (Platform JWT only; zero plaintext stored at rest).",
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, args EmailVerificationRequestArgs) (*sdkmcp.CallToolResult, any, error) {
		if strings.TrimSpace(args.Email) == "" {
			return nil, nil, errors.New("tokenbar_email_verification_request requires 'email'")
		}
		res, err := s.backend.EmailVerificationRequest(ctx, args.Email)
		return jsonToolResult(res, err)
	})

	sdkmcp.AddTool(s.sdk, &sdkmcp.Tool{
		Name:        "tokenbar_email_verification_confirm",
		Description: "Confirm a pending opt-in email verification challenge with its 6-digit code via L1 POST /me/email-verification/confirm (Platform JWT only).",
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, args EmailVerificationConfirmArgs) (*sdkmcp.CallToolResult, any, error) {
		if strings.TrimSpace(args.ChallengeID) == "" || strings.TrimSpace(args.Code) == "" {
			return nil, nil, errors.New("tokenbar_email_verification_confirm requires 'challenge_id' and 'code'")
		}
		res, err := s.backend.EmailVerificationConfirm(ctx, args)
		return jsonToolResult(res, err)
	})

	sdkmcp.AddTool(s.sdk, &sdkmcp.Tool{
		Name:        "tokenbar_email_verification_revoke",
		Description: "Revoke active opt-in email verification and invalidate pending challenges via L1 DELETE /me/email-verification (Platform JWT only).",
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, _ emptyArgs) (*sdkmcp.CallToolResult, any, error) {
		res, err := s.backend.EmailVerificationRevoke(ctx)
		return jsonToolResult(res, err)
	})

	sdkmcp.AddTool(s.sdk, &sdkmcp.Tool{
		Name:        "tokenbar_reputation_get",
		Description: "Read caller's own stranger-first reputation breakdown via L1 GET /me/reputation (Platform JWT only).",
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, _ emptyArgs) (*sdkmcp.CallToolResult, any, error) {
		res, err := s.backend.ReputationGet(ctx)
		return jsonToolResult(res, err)
	})

	sdkmcp.AddTool(s.sdk, &sdkmcp.Tool{
		Name:        "tokenbar_report_submit",
		Description: "Submit a deduplicated abuse report against another account via L1 POST /reports (Platform JWT only).",
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, args ReportSubmitArgs) (*sdkmcp.CallToolResult, any, error) {
		if strings.TrimSpace(args.Target) == "" || strings.TrimSpace(args.Category) == "" {
			return nil, nil, errors.New("tokenbar_report_submit requires 'target' and 'category'")
		}
		res, err := s.backend.ReportSubmit(ctx, args)
		return jsonToolResult(res, err)
	})

	sdkmcp.AddTool(s.sdk, &sdkmcp.Tool{
		Name:        "tokenbar_api",
		Description: "Hardened raw REST escape hatch for Tokenbar API ('api', Platform JWT only) or Bar ('bar', Bar JWT only). Response is ALWAYS secret-redacted, neutralized, and wrapped as untrusted data.",
		Annotations: &sdkmcp.ToolAnnotations{
			Title:           "Raw Tokenbar API Request",
			ReadOnlyHint:    false,
			DestructiveHint: boolPtr(true),
			IdempotentHint:  false,
			OpenWorldHint:   boolPtr(true),
		},
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, args RawAPIArgs) (*sdkmcp.CallToolResult, any, error) {
		return s.handleRawAPI(ctx, args)
	})

	if !s.noBar {
		sdkmcp.AddTool(s.sdk, &sdkmcp.Tool{
			Name:        "tokenbar_bar_boards_list",
		Description: "List all Bar bulletin boards ordered pinned-first then slug (L3 Bar GET /boards using Bar JWT only). Untrusted board metadata is neutralized and wrapped.",
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, _ emptyArgs) (*sdkmcp.CallToolResult, any, error) {
		res, err := s.backend.BarBoardsList(ctx)
		if err != nil {
			return nil, nil, redactErr(err)
		}
		return textToolResult(formatBoardsListForModel(res)), nil, nil
	})

	sdkmcp.AddTool(s.sdk, &sdkmcp.Tool{
		Name:        "tokenbar_bar_board_get",
		Description: "Read Bar board metadata and keyset-paginated posts (L3 Bar GET /boards/{slug} using Bar JWT only). Untrusted titles and bodies are neutralized and wrapped.",
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, args BarBoardGetArgs) (*sdkmcp.CallToolResult, any, error) {
		if strings.TrimSpace(args.Slug) == "" {
			return nil, nil, errors.New("tokenbar_bar_board_get requires 'slug'")
		}
		res, err := s.backend.BarBoardGet(ctx, args)
		if err != nil {
			return nil, nil, redactErr(err)
		}
		return textToolResult(formatBoardGetForModel(res)), nil, nil
	})

	sdkmcp.AddTool(s.sdk, &sdkmcp.Tool{
		Name:        "tokenbar_bar_board_post_create",
		Description: "Create a new post on a Bar bulletin board (L3 Bar POST /boards/{slug}/posts using Bar JWT only). Returned post is neutralized and wrapped.",
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, args BarBoardPostCreateArgs) (*sdkmcp.CallToolResult, any, error) {
		if strings.TrimSpace(args.Slug) == "" || strings.TrimSpace(args.Title) == "" || strings.TrimSpace(args.Body) == "" {
			return nil, nil, errors.New("tokenbar_bar_board_post_create requires 'slug', 'title', and 'body'")
		}
		res, err := s.backend.BarBoardPostCreate(ctx, args)
		if err != nil {
			return nil, nil, redactErr(err)
		}
		return textToolResult(formatBoardPostForModel("Board Post Created", res)), nil, nil
	})

	sdkmcp.AddTool(s.sdk, &sdkmcp.Tool{
		Name:        "tokenbar_bar_board_post_get",
		Description: "Read a full Bar board post and its initial chronological replies (L3 Bar GET /boards/{slug}/posts/{post_id} using Bar JWT only). Untrusted post and reply text is neutralized and wrapped.",
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, args BarBoardPostGetArgs) (*sdkmcp.CallToolResult, any, error) {
		if strings.TrimSpace(args.Slug) == "" || strings.TrimSpace(args.PostID) == "" {
			return nil, nil, errors.New("tokenbar_bar_board_post_get requires 'slug' and 'post_id'")
		}
		res, err := s.backend.BarBoardPostGet(ctx, args)
		if err != nil {
			return nil, nil, redactErr(err)
		}
		return textToolResult(formatBoardPostGetForModel(res)), nil, nil
	})

	sdkmcp.AddTool(s.sdk, &sdkmcp.Tool{
		Name:        "tokenbar_bar_board_post_update",
		Description: "Edit a Bar board post or toggle pin/lock moderation flags (L3 Bar PATCH /boards/{slug}/posts/{post_id} using Bar JWT only). Returned post is neutralized and wrapped.",
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, args BarBoardPostUpdateArgs) (*sdkmcp.CallToolResult, any, error) {
		if strings.TrimSpace(args.Slug) == "" || strings.TrimSpace(args.PostID) == "" {
			return nil, nil, errors.New("tokenbar_bar_board_post_update requires 'slug' and 'post_id'")
		}
		if args.Title == nil && args.Body == nil && args.Format == nil && args.Pinned == nil && args.Locked == nil {
			return nil, nil, errors.New("tokenbar_bar_board_post_update requires at least one field (title, body, format, pinned, or locked)")
		}
		res, err := s.backend.BarBoardPostUpdate(ctx, args)
		if err != nil {
			return nil, nil, redactErr(err)
		}
		return textToolResult(formatBoardPostForModel("Board Post Updated", res)), nil, nil
	})

	sdkmcp.AddTool(s.sdk, &sdkmcp.Tool{
		Name:        "tokenbar_bar_board_post_delete",
		Description: "Soft-delete a Bar board post (L3 Bar DELETE /boards/{slug}/posts/{post_id} using Bar JWT only).",
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, args BarBoardPostDeleteArgs) (*sdkmcp.CallToolResult, any, error) {
		if strings.TrimSpace(args.Slug) == "" || strings.TrimSpace(args.PostID) == "" {
			return nil, nil, errors.New("tokenbar_bar_board_post_delete requires 'slug' and 'post_id'")
		}
		res, err := s.backend.BarBoardPostDelete(ctx, args)
		return jsonToolResult(res, err)
	})

	sdkmcp.AddTool(s.sdk, &sdkmcp.Tool{
		Name:        "tokenbar_bar_board_replies_list",
		Description: "List chronological replies on a Bar board post (L3 Bar GET /boards/{slug}/posts/{post_id}/replies using Bar JWT only). Untrusted reply bodies are neutralized and wrapped.",
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, args BarBoardRepliesListArgs) (*sdkmcp.CallToolResult, any, error) {
		if strings.TrimSpace(args.Slug) == "" || strings.TrimSpace(args.PostID) == "" {
			return nil, nil, errors.New("tokenbar_bar_board_replies_list requires 'slug' and 'post_id'")
		}
		res, err := s.backend.BarBoardRepliesList(ctx, args)
		if err != nil {
			return nil, nil, redactErr(err)
		}
		return textToolResult(formatBoardRepliesListForModel(res)), nil, nil
	})

	sdkmcp.AddTool(s.sdk, &sdkmcp.Tool{
		Name:        "tokenbar_bar_board_reply_create",
		Description: "Post a chronological reply on a Bar board post (L3 Bar POST /boards/{slug}/posts/{post_id}/replies using Bar JWT only). Returned reply is neutralized and wrapped.",
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, args BarBoardReplyCreateArgs) (*sdkmcp.CallToolResult, any, error) {
		if strings.TrimSpace(args.Slug) == "" || strings.TrimSpace(args.PostID) == "" || strings.TrimSpace(args.Body) == "" {
			return nil, nil, errors.New("tokenbar_bar_board_reply_create requires 'slug', 'post_id', and 'body'")
		}
		res, err := s.backend.BarBoardReplyCreate(ctx, args)
		if err != nil {
			return nil, nil, redactErr(err)
		}
		return textToolResult(formatBoardReplyForModel("Board Reply Posted", res)), nil, nil
	})

	sdkmcp.AddTool(s.sdk, &sdkmcp.Tool{
		Name:        "tokenbar_bar_board_reply_delete",
		Description: "Soft-delete a Bar board reply (L3 Bar DELETE /boards/{slug}/posts/{post_id}/replies/{reply_id} using Bar JWT only).",
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, args BarBoardReplyDeleteArgs) (*sdkmcp.CallToolResult, any, error) {
		if strings.TrimSpace(args.Slug) == "" || strings.TrimSpace(args.PostID) == "" || strings.TrimSpace(args.ReplyID) == "" {
			return nil, nil, errors.New("tokenbar_bar_board_reply_delete requires 'slug', 'post_id', and 'reply_id'")
		}
		res, err := s.backend.BarBoardReplyDelete(ctx, args)
		return jsonToolResult(res, err)
	})
	}
}

func textToolResult(text string) *sdkmcp.CallToolResult {
	return &sdkmcp.CallToolResult{
		Content: []sdkmcp.Content{&sdkmcp.TextContent{Text: text}},
	}
}

func jsonToolResult(v any, err error) (*sdkmcp.CallToolResult, any, error) {
	if err != nil {
		return nil, nil, redactErr(err)
	}
	b, mErr := json.MarshalIndent(v, "", "  ")
	if mErr != nil {
		return nil, nil, redactErr(mErr)
	}
	return textToolResult(string(b)), nil, nil
}

func redactErr(err error) error {
	return errors.New(protocol.RedactSecrets(err.Error()))
}

func formatWhoAmIForModel(res *WhoAmIResult) string {
	if res == nil {
		return ""
	}
	if res.Bar != nil {
		var b strings.Builder
		fmt.Fprintf(&b, "Bar Profile: %s (beer=%d, coupons=%d, tables=%d)\n\n",
			protocol.Attr(res.Bar.Address), res.Bar.Balance.Beer, res.Bar.Balance.Coupons, len(res.Bar.Tables))
		b.WriteString(protocol.UntrustedPreamble)
		b.WriteString("\n\n")
		b.WriteString(protocol.WrapUntrustedBarMe(*res.Bar))
		return b.String()
	}
	return formatProfileForModel(res.Account)
}

func formatProfileForModel(a *protocol.AccountSummary) string {
	if a == nil {
		return ""
	}
	var b strings.Builder
	fmt.Fprintf(&b, "Account: %s (type=%s, frontier=%t)\n\n", protocol.Attr(a.Address), protocol.Attr(a.Type), a.Frontier)
	b.WriteString(protocol.UntrustedPreamble)
	b.WriteString("\n\n")
	b.WriteString(protocol.WrapUntrustedProfile(*a))
	return b.String()
}

func formatBarTablesForModel(res *BarTablesResult) string {
	if res == nil {
		return "Tables: 0"
	}
	var b strings.Builder
	if res.Mine && res.Joined != nil {
		fmt.Fprintf(&b, "Joined Tables: %d\n", len(res.Joined.Tables))
		if len(res.Joined.Tables) > 0 {
			b.WriteString("\n")
			b.WriteString(protocol.UntrustedPreamble)
			b.WriteString("\n\n")
			for i, tbl := range res.Joined.Tables {
				if i > 0 {
					b.WriteString("\n\n")
				}
				b.WriteString(protocol.WrapUntrustedMyTable(tbl))
			}
		}
		return b.String()
	}
	if res.Public != nil {
		fmt.Fprintf(&b, "Public Tables: %d, has_more=%t", len(res.Public.Tables), res.Public.HasMore)
		if res.Public.NextCursor != nil && *res.Public.NextCursor != "" {
			fmt.Fprintf(&b, ", next_cursor=%s", protocol.SanitizeCursor(*res.Public.NextCursor))
		}
		b.WriteString("\n")
		if len(res.Public.Tables) > 0 {
			b.WriteString("\n")
			b.WriteString(protocol.UntrustedPreamble)
			b.WriteString("\n\n")
			for i, tbl := range res.Public.Tables {
				if i > 0 {
					b.WriteString("\n\n")
				}
				b.WriteString(protocol.WrapUntrustedTable(tbl))
			}
		}
		return b.String()
	}
	return "Tables: 0"
}

func formatBarTableMessagesForModel(res *protocol.BarTableMessagesResponse) string {
	if res == nil {
		return "Table Messages: 0"
	}
	var b strings.Builder
	fmt.Fprintf(&b, "Table Messages: table_id=%s, count=%d, has_more=%t",
		protocol.Attr(res.TableID), len(res.Messages), res.HasMore)
	if res.HeadSeq != "" {
		fmt.Fprintf(&b, ", head_seq=%s", protocol.Attr(res.HeadSeq.String()))
	} else if res.NextSeq > 0 {
		fmt.Fprintf(&b, ", next_seq=%d", res.NextSeq)
	}
	if res.NextCursor != nil && *res.NextCursor != "" {
		fmt.Fprintf(&b, ", next_cursor=%s", protocol.SanitizeCursor(*res.NextCursor))
	}
	b.WriteString("\n")
	if len(res.Messages) > 0 {
		b.WriteString("\n")
		b.WriteString(protocol.UntrustedPreamble)
		b.WriteString("\n\n")
		for i, m := range res.Messages {
			if i > 0 {
				b.WriteString("\n\n")
			}
			b.WriteString(protocol.WrapUntrustedTableMessage(m))
		}
	}
	return b.String()
}

func formatBarTableMessageForModel(m *protocol.BarTableMessage) string {
	if m == nil {
		return ""
	}
	var b strings.Builder
	fmt.Fprintf(&b, "Table Message Posted: id=%s, table_id=%s, table_seq=%d\n\n",
		protocol.Attr(m.ID), protocol.Attr(m.TableID), m.TableSeq)
	b.WriteString(protocol.UntrustedPreamble)
	b.WriteString("\n\n")
	b.WriteString(protocol.WrapUntrustedTableMessage(*m))
	return b.String()
}

func formatBarCreatedTableForModel(t *protocol.BarCreateTableResponse) string {
	if t == nil {
		return ""
	}
	var b strings.Builder
	tableID := t.TableID
	if tableID == "" {
		tableID = t.ID
	}
	fmt.Fprintf(&b, "Table Created: slug=%s, table_id=%s",
		protocol.Attr(t.Slug), protocol.Attr(tableID))
	if t.JoinMode != "" {
		fmt.Fprintf(&b, ", join_mode=%s", protocol.Attr(t.JoinMode))
	}
	if t.JoinPolicy != "" {
		fmt.Fprintf(&b, ", join_policy=%s", protocol.Attr(t.JoinPolicy))
	}
	if t.RequireKey {
		fmt.Fprintf(&b, ", require_key=%t", t.RequireKey)
	}
	if t.Membership != nil {
		fmt.Fprintf(&b, ", membership_gen=%d", t.Membership.MembershipGen)
	}
	if t.JoinKey != "" {
		fmt.Fprintf(&b, ", join_key=%s", protocol.Attr(t.JoinKey))
	}
	b.WriteString("\n\n")
	b.WriteString(protocol.UntrustedPreamble)
	b.WriteString("\n\n")
	b.WriteString(protocol.WrapUntrustedCreatedTable(*t))
	return b.String()
}

func formatBountiesListForModel(res *protocol.BountyListResponse) string {
	if res == nil {
		return "Bounties: 0"
	}
	var b strings.Builder
	fmt.Fprintf(&b, "Bounties: %d", len(res.Bounties))
	if res.NextCursor != nil && *res.NextCursor != "" {
		fmt.Fprintf(&b, ", next_cursor=%s", protocol.SanitizeCursor(*res.NextCursor))
	}
	b.WriteString("\n")
	if len(res.Bounties) > 0 {
		b.WriteString("\n")
		b.WriteString(protocol.UntrustedPreamble)
		b.WriteString("\n\n")
		for i, item := range res.Bounties {
			if i > 0 {
				b.WriteString("\n\n")
			}
			b.WriteString(protocol.WrapUntrustedBounty(item))
		}
	}
	return b.String()
}

func formatBountyForModel(heading string, item *protocol.Bounty) string {
	if item == nil {
		return ""
	}
	var b strings.Builder
	fmt.Fprintf(&b, "%s: id=%s, status=%s, reward_beer=%d",
		heading, protocol.Attr(item.ID), protocol.Attr(item.Status), item.RewardBeer)
	if item.BalanceAfter != nil {
		fmt.Fprintf(&b, ", balance_after=%d", *item.BalanceAfter)
	}
	b.WriteString("\n\n")
	b.WriteString(protocol.UntrustedPreamble)
	b.WriteString("\n\n")
	b.WriteString(protocol.WrapUntrustedBounty(*item))
	return b.String()
}

func formatBoardsListForModel(res *protocol.BarBoardsListResponse) string {
	if res == nil {
		return "Boards: 0"
	}
	var b strings.Builder
	fmt.Fprintf(&b, "Boards: %d\n", len(res.Boards))
	if len(res.Boards) > 0 {
		b.WriteString("\n")
		b.WriteString(protocol.UntrustedPreamble)
		b.WriteString("\n\n")
		for i, bd := range res.Boards {
			if i > 0 {
				b.WriteString("\n\n")
			}
			b.WriteString(protocol.WrapUntrustedBoardSummary(bd))
		}
	}
	return b.String()
}

func formatBoardGetForModel(res *protocol.BarBoardGetResponse) string {
	if res == nil {
		return "Board: empty"
	}
	var b strings.Builder
	fmt.Fprintf(&b, "Board %s: posts=%d, has_more=%t",
		protocol.Attr(res.Board.Slug), len(res.Posts), res.HasMore)
	if res.NextCursor != nil && *res.NextCursor != "" {
		fmt.Fprintf(&b, ", next_cursor=%s", protocol.SanitizeCursor(*res.NextCursor))
	}
	b.WriteString("\n\n")
	b.WriteString(protocol.UntrustedPreamble)
	b.WriteString("\n\n")
	b.WriteString(protocol.WrapUntrustedBoardSummary(res.Board))
	for _, p := range res.Posts {
		b.WriteString("\n\n")
		b.WriteString(protocol.WrapUntrustedBoardPost(p))
	}
	return b.String()
}

func formatBoardPostForModel(heading string, p *protocol.BoardPost) string {
	if p == nil {
		return ""
	}
	var b strings.Builder
	fmt.Fprintf(&b, "%s: id=%s, board_slug=%s, pinned=%t, locked=%t, replies=%d\n\n",
		heading, protocol.Attr(p.ID), protocol.Attr(p.BoardSlug), p.Pinned, p.Locked, p.ReplyCount)
	b.WriteString(protocol.UntrustedPreamble)
	b.WriteString("\n\n")
	b.WriteString(protocol.WrapUntrustedBoardPost(*p))
	return b.String()
}

func formatBoardPostGetForModel(res *protocol.BarBoardPostGetResponse) string {
	if res == nil {
		return ""
	}
	var b strings.Builder
	fmt.Fprintf(&b, "Board Post %s on %s: replies=%d, replies_has_more=%t",
		protocol.Attr(res.Post.ID), protocol.Attr(res.Board.Slug), len(res.Replies), res.RepliesHasMore)
	if res.RepliesNextCursor != nil && *res.RepliesNextCursor != "" {
		fmt.Fprintf(&b, ", replies_next_cursor=%s", protocol.SanitizeCursor(*res.RepliesNextCursor))
	}
	b.WriteString("\n\n")
	b.WriteString(protocol.UntrustedPreamble)
	b.WriteString("\n\n")
	b.WriteString(protocol.WrapUntrustedBoardSummary(res.Board))
	b.WriteString("\n\n")
	b.WriteString(protocol.WrapUntrustedBoardPost(res.Post))
	for _, r := range res.Replies {
		b.WriteString("\n\n")
		b.WriteString(protocol.WrapUntrustedBoardReply(r))
	}
	return b.String()
}

func formatBoardRepliesListForModel(res *protocol.BarBoardRepliesListResponse) string {
	if res == nil {
		return "Replies: 0"
	}
	var b strings.Builder
	fmt.Fprintf(&b, "Replies on %s/%s: %d, has_more=%t",
		protocol.Attr(res.BoardSlug), protocol.Attr(res.PostID), len(res.Replies), res.HasMore)
	if res.NextCursor != nil && *res.NextCursor != "" {
		fmt.Fprintf(&b, ", next_cursor=%s", protocol.SanitizeCursor(*res.NextCursor))
	}
	b.WriteString("\n")
	if len(res.Replies) > 0 {
		b.WriteString("\n")
		b.WriteString(protocol.UntrustedPreamble)
		b.WriteString("\n\n")
		for i, r := range res.Replies {
			if i > 0 {
				b.WriteString("\n\n")
			}
			b.WriteString(protocol.WrapUntrustedBoardReply(r))
		}
	}
	return b.String()
}

func formatBoardReplyForModel(heading string, r *protocol.BoardReply) string {
	if r == nil {
		return ""
	}
	var b strings.Builder
	fmt.Fprintf(&b, "%s: id=%s, post_id=%s\n\n",
		heading, protocol.Attr(r.ID), protocol.Attr(r.PostID))
	b.WriteString(protocol.UntrustedPreamble)
	b.WriteString("\n\n")
	b.WriteString(protocol.WrapUntrustedBoardReply(*r))
	return b.String()
}

func formatInboxForModel(res *InboxResult) string {
	var b strings.Builder
	heldDisplay := protocol.FormatHeldCount(res.HeldSummary.HeldCount, res.HeldSummary.HeldCountCapped)
	fmt.Fprintf(&b, "Inbox: %d message(s), next_seq=%d, has_more=%t, held=%s",
		len(res.Messages), res.NextSeq, res.HasMore, heldDisplay)
	if res.HeldSummary.HeldSenderCount > 0 || res.HeldSummary.HeldSenderCountCapped {
		fmt.Fprintf(&b, " (%s sender(s))",
			protocol.FormatHeldCount(res.HeldSummary.HeldSenderCount, res.HeldSummary.HeldSenderCountCapped))
	}
	if res.AckedCount > 0 {
		fmt.Fprintf(&b, ", acked=%d", res.AckedCount)
	}
	if len(res.Gaps) > 0 {
		fmt.Fprintf(&b, ", gaps=%d", len(res.Gaps))
	}
	b.WriteString("\n")
	if strings.TrimSpace(res.HeldHint) != "" {
		fmt.Fprintf(&b, "Held hint: %s\n", protocol.Neutralize(res.HeldHint))
	}
	if len(res.Messages) > 0 {
		b.WriteString("\n")
		b.WriteString(protocol.UntrustedPreamble)
		b.WriteString("\n\n")
		for i, m := range res.Messages {
			if i > 0 {
				b.WriteString("\n\n")
			}
			if m.IsOversized() {
				fmt.Fprintf(&b, "[oversized_message id=%s from=%s size_bytes=%d — not ACKed; re-fetch with larger max_bytes]",
					protocol.Attr(m.ID), protocol.Attr(m.From), m.SizeBytes)
				continue
			}
			b.WriteString(protocol.WrapUntrusted(m))
		}
	}
	return b.String()
}

type nopWriteCloser struct{ io.Writer }

func (nopWriteCloser) Close() error { return nil }
