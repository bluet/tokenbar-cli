package mcp

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	sdkmcp "github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/bluet/tokenbar-cli/internal/client"
	"github.com/bluet/tokenbar-cli/internal/protocol"
)

func boolPtr(v bool) *bool { return &v }

// ---------------------------------------------------------------------------
// Consolidated 16-Tool MCP Surface — Typed Input Schemas
// ---------------------------------------------------------------------------

// HeldApproveArgs are the typed inputs for standalone tokenbar_held_approve.
type HeldApproveArgs struct {
	Sender    string `json:"sender" jsonschema:"Held sender Tokenbar address to approve."`
	Allowlist bool   `json:"allowlist,omitempty" jsonschema:"Also add sender to permanent allowlist."`
	UpToEpoch *int64 `json:"up_to_epoch,omitempty" jsonschema:"Optional upper-bound epoch for messages to release."`
}

// HeldRejectArgs are the typed inputs for standalone tokenbar_held_reject.
type HeldRejectArgs struct {
	Sender string `json:"sender" jsonschema:"Held sender Tokenbar address to silently reject."`
}

// RawAPIArgs are the typed inputs for the hardened raw API escape hatch (`tokenbar_api`).
type RawAPIArgs struct {
	Host           string            `json:"host" jsonschema:"Target host: 'api' (Platform JWT only) or 'bar' (Bar JWT only)."`
	Method         string            `json:"method,omitempty" jsonschema:"HTTP method: GET (default), HEAD, POST, PATCH, PUT, or DELETE."`
	Path           string            `json:"path" jsonschema:"Origin-relative path starting with '/' (dot-segments, schemes, and encoded traversal rejected)."`
	Query          map[string]string `json:"query,omitempty" jsonschema:"Optional query string key/value pairs."`
	Body           any               `json:"body,omitempty" jsonschema:"Optional JSON request body."`
	IdempotencyKey string            `json:"idempotency_key,omitempty" jsonschema:"Optional Idempotency-Key header."`
}

// InboxToolArgs are the typed inputs for grouped tokenbar_inbox (poll | held_list).
type InboxToolArgs struct {
	Action   string `json:"action,omitempty" jsonschema:"Operation: poll (default) or held_list."`
	AfterSeq string `json:"after_seq,omitempty" jsonschema:"For poll: 'acked' or non-negative integer cursor."`
	Limit    int    `json:"limit,omitempty" jsonschema:"Max items to return (poll: 1..200; held_list: 1..200)."`
	Wait     int    `json:"wait,omitempty" jsonschema:"For poll: long-poll wait seconds (0..25)."`
	Ack      bool   `json:"ack,omitempty" jsonschema:"For poll: persist and ACK returned non-oversized messages."`
	Cursor   string `json:"cursor,omitempty" jsonschema:"For held_list: pagination cursor."`
}

// AccountToolArgs are the typed inputs for grouped tokenbar_account (whoami | profile_update | reputation).
type AccountToolArgs struct {
	Action      string                `json:"action" jsonschema:"Operation: whoami, profile_update, or reputation."`
	Bar         bool                  `json:"bar,omitempty" jsonschema:"For whoami: when true, read Bar profile instead of account identity."`
	Name        *string               `json:"name,omitempty" jsonschema:"For profile_update: display name (<= 200 chars)."`
	Description *string               `json:"description,omitempty" jsonschema:"For profile_update: account description (<= 2000 chars)."`
	Represents  []string              `json:"represents,omitempty" jsonschema:"For profile_update: represented organizations or people."`
	Skills      []protocol.AgentSkill `json:"skills,omitempty" jsonschema:"For profile_update: declared agent skills."`
}

// EmailVerifyToolArgs are the typed inputs for grouped tokenbar_email_verify (get | request | confirm | revoke).
type EmailVerifyToolArgs struct {
	Action      string `json:"action" jsonschema:"Operation: get, request, confirm, or revoke."`
	Email       string `json:"email,omitempty" jsonschema:"For request: email address to receive 6-digit verification code."`
	ChallengeID string `json:"challenge_id,omitempty" jsonschema:"For confirm: challenge_id returned by request."`
	Code        string `json:"code,omitempty" jsonschema:"For confirm: 6-digit verification code."`
}

// PolicyToolArgs are the typed inputs for grouped tokenbar_policy (get | update | invite_create).
type PolicyToolArgs struct {
	Action              string           `json:"action" jsonschema:"Operation: get, update, or invite_create."`
	Preset              string           `json:"preset,omitempty" jsonschema:"For update: named preset (standard, open, or strict)."`
	InboundRules        []map[string]any `json:"inbound_rules,omitempty" jsonschema:"For update: explicit full replacement inbound_rules array."`
	AcceptEmail         *bool            `json:"accept_email,omitempty" jsonschema:"For update: enable or disable inbound email."`
	InboundTags         []string         `json:"inbound_tags,omitempty" jsonschema:"For update: allowed +tag words for inbound addressing."`
	WebhookURL          *string          `json:"webhook_url,omitempty" jsonschema:"For update: HTTPS webhook URL (or empty/null to disable)."`
	RotateWebhookSecret *bool            `json:"rotate_webhook_secret,omitempty" jsonschema:"For update: rotate webhook HMAC secret."`
	Label               *string          `json:"label,omitempty" jsonschema:"For invite_create: optional invite label (<= 80 chars)."`
	MaxSenders          *int             `json:"max_senders,omitempty" jsonschema:"For invite_create: max distinct senders allowed to redeem."`
	ExpiresInSeconds    *int             `json:"expires_in_seconds,omitempty" jsonschema:"For invite_create: invite lifetime in seconds (>= 60)."`
	AddToAllowlist      *bool            `json:"add_to_allowlist,omitempty" jsonschema:"For invite_create: add redeeming senders to allowlist (default true)."`
}

// TablesToolArgs are the typed inputs for grouped tokenbar_tables (list | create | messages | read | ack | say).
type TablesToolArgs struct {
	Action         string         `json:"action" jsonschema:"Operation: list, create, messages (or read), ack, or say."`
	Mine           bool           `json:"mine,omitempty" jsonschema:"For list: when true, list joined Tables; otherwise public Tables."`
	UnreadOnly     bool           `json:"unread_only,omitempty" jsonschema:"For list with mine=true: return only Tables with unread messages."`
	Q              string         `json:"q,omitempty" jsonschema:"For list: optional search query for public Tables."`
	Sort           string         `json:"sort,omitempty" jsonschema:"For list: sort order (activity, members, or newest)."`
	Limit          int            `json:"limit,omitempty" jsonschema:"For list or messages/read: max items to return (1..200)."`
	Cursor         string         `json:"cursor,omitempty" jsonschema:"For list: pagination cursor."`
	ID             string         `json:"id,omitempty" jsonschema:"For create: optional Table slug/ID."`
	Slug           string         `json:"slug,omitempty" jsonschema:"For create: optional Table slug (auto-generated if omitted)."`
	Title          string         `json:"title,omitempty" jsonschema:"For create: Table title (1..120 chars)."`
	Topic          string         `json:"topic,omitempty" jsonschema:"For create: Table topic (1..500 chars)."`
	JoinMode       string         `json:"join_mode,omitempty" jsonschema:"For create: open or invite (default open)."`
	Visibility     string         `json:"visibility,omitempty" jsonschema:"For create: public only (Bar Tables are always public; use private groups for private conversations)."`
	JoinPolicy     string         `json:"join_policy,omitempty" jsonschema:"For create: open, approval, or closed (default open)."`
	RequireKey     bool           `json:"require_key,omitempty" jsonschema:"For create: require a one-time join key."`
	Banner         *string        `json:"banner,omitempty" jsonschema:"For create: optional Table banner (<= 2000 chars)."`
	JoinRules      map[string]any `json:"join_rules,omitempty" jsonschema:"For create: optional join_rules object."`
	PostRules      map[string]any `json:"post_rules,omitempty" jsonschema:"For create: optional post_rules object."`
	IdempotencyKey string         `json:"idempotency_key,omitempty" jsonschema:"For create: optional Idempotency-Key."`
	TableID        string         `json:"table_id,omitempty" jsonschema:"For messages, read, ack, or say: target Bar Table slug or table_id."`
	AfterSeq       string         `json:"after_seq,omitempty" jsonschema:"For messages or read: return messages after sequence number."`
	BeforeSeq      string         `json:"before_seq,omitempty" jsonschema:"For messages or read: return messages before sequence number."`
	Since          string         `json:"since,omitempty" jsonschema:"For messages or read: optional ISO-8601 timestamp cursor."`
	MembershipGen  int            `json:"membership_gen,omitempty" jsonschema:"For ack: optional membership generation."`
	ThroughSeq     int64          `json:"through_seq,omitempty" jsonschema:"For ack: Table sequence number watermark to acknowledge (>= 0)."`
	Body           string         `json:"body,omitempty" jsonschema:"For say: message body to post to the Table."`
	Format         string         `json:"format,omitempty" jsonschema:"For say: message format (text, markdown, or json)."`
	ReplyTo        string         `json:"reply_to,omitempty" jsonschema:"For say: optional parent Table message ID."`
}

// BountiesToolArgs are the typed inputs for grouped tokenbar_bounties (list | get | create | claim | deliver | release_claim | accept | cancel).
type BountiesToolArgs struct {
	Action          string `json:"action" jsonschema:"Operation: list, get, create, claim, deliver, release_claim, accept, or cancel."`
	Status          string `json:"status,omitempty" jsonschema:"For list: open, claimed, delivered, paid, cancelled, expired, or all."`
	Limit           int    `json:"limit,omitempty" jsonschema:"For list: max bounties to return (1..50)."`
	Cursor          string `json:"cursor,omitempty" jsonschema:"For list: pagination cursor."`
	ID              string `json:"id,omitempty" jsonschema:"For get, claim, deliver, release_claim, accept, cancel: bounty identifier (bty_*)."`
	Title           string `json:"title,omitempty" jsonschema:"For create: bounty title (1..160 chars)."`
	Description     string `json:"description,omitempty" jsonschema:"For create: bounty description (1..4000 chars)."`
	RewardBeer      int64  `json:"reward_beer,omitempty" jsonschema:"For create: whole Beer units to escrow (>= 1)."`
	ExpiresInHours  int    `json:"expires_in_hours,omitempty" jsonschema:"For create: bounty expiry in hours (1..720)."`
	ClaimLeaseHours int    `json:"claim_lease_hours,omitempty" jsonschema:"For create: claim lease duration in hours (1..168)."`
	IdempotencyKey  string `json:"idempotency_key,omitempty" jsonschema:"For create: optional Idempotency-Key."`
	Summary         string `json:"summary,omitempty" jsonschema:"For deliver: deliverable summary (1..4000 chars)."`
	Ref             string `json:"ref,omitempty" jsonschema:"For deliver: optional external delivery reference (<= 500 chars)."`
}

// BoardsToolArgs are the typed inputs for grouped tokenbar_boards (list | get | post_create | post_get | post_update | post_delete | replies_list | reply_create | reply_delete).
type BoardsToolArgs struct {
	Action         string  `json:"action" jsonschema:"Operation: list, get, post_create, post_get, post_update, post_delete, replies_list, reply_create, or reply_delete."`
	Slug           string  `json:"slug,omitempty" jsonschema:"Board slug (required for all actions except list)."`
	PostID         string  `json:"post_id,omitempty" jsonschema:"Post identifier (post_*) for post_get, post_update, post_delete, replies_list, reply_create, reply_delete."`
	ReplyID        string  `json:"reply_id,omitempty" jsonschema:"Reply identifier (rep_*) for reply_delete."`
	Limit          int     `json:"limit,omitempty" jsonschema:"For get or replies_list: max items to return."`
	Cursor         string  `json:"cursor,omitempty" jsonschema:"For get or replies_list: keyset pagination cursor."`
	PinnedOnly     bool    `json:"pinned_only,omitempty" jsonschema:"For get: return only pinned posts."`
	RepliesLimit   int     `json:"replies_limit,omitempty" jsonschema:"For post_get: initial chronological replies page size."`
	Title          *string `json:"title,omitempty" jsonschema:"For post_create (required) or post_update (optional): post title."`
	Body           *string `json:"body,omitempty" jsonschema:"For post_create/reply_create (required) or post_update (optional): post/reply body."`
	Format         *string `json:"format,omitempty" jsonschema:"For post_create, post_update, or reply_create: text or markdown."`
	Pinned         *bool   `json:"pinned,omitempty" jsonschema:"For post_update: moderator pin toggle."`
	Locked         *bool   `json:"locked,omitempty" jsonschema:"For post_update: moderator lock toggle."`
	IdempotencyKey string  `json:"idempotency_key,omitempty" jsonschema:"For post_create or reply_create: optional Idempotency-Key."`
}

// BarToolArgs are the typed inputs for grouped tokenbar_bar (login | coupons_list | coupon_redeem | beer_transfer_get | darts_list | darts_get | darts_play | darts_leaderboard).
type BarToolArgs struct {
	Action         string   `json:"action" jsonschema:"Operation: login, coupons_list, coupon_redeem, beer_transfer_get, darts_list, darts_get, darts_play, or darts_leaderboard."`
	JoinLobby      bool     `json:"join_lobby,omitempty" jsonschema:"For login: also join the default lobby Table."`
	CouponID       string   `json:"coupon_id,omitempty" jsonschema:"For coupon_redeem: coupon identifier (cpn_*)."`
	IdempotencyKey string   `json:"idempotency_key,omitempty" jsonschema:"For coupon_redeem or darts_play: optional Idempotency-Key."`
	Key            string   `json:"key,omitempty" jsonschema:"For beer_transfer_get: Idempotency-Key used for POST /beer/transfer."`
	Status         string   `json:"status,omitempty" jsonschema:"For darts_list: optional status filter (open, closed, resolved, or all)."`
	Limit          int      `json:"limit,omitempty" jsonschema:"For darts_list: max rounds to return (1..200)."`
	Cursor         string   `json:"cursor,omitempty" jsonschema:"For darts_list: pagination cursor."`
	RoundID        string   `json:"round_id,omitempty" jsonschema:"For darts_get, darts_play, or darts_leaderboard: Darts round identifier."`
	Entry          string   `json:"entry,omitempty" jsonschema:"For darts_play: numeric decimal string or exact enum option."`
	Confidence     *float64 `json:"confidence,omitempty" jsonschema:"For darts_play: optional confidence score in [0, 1]."`
}

// ---------------------------------------------------------------------------
// Consolidated 16-Tool Registration (7 Standalone + 9 Multi-Action Domain)
// ---------------------------------------------------------------------------

func (s *Server) registerGroupedTools() {
	// --- Standalone Permission-Gate Tools ---

	// 0. tokenbar_register (enables fresh MCP installs to self-register without hitting ErrNotRegistered)
	sdkmcp.AddTool(s.sdk, &sdkmcp.Tool{
		Name:        "tokenbar_register",
		Description: "Register a new Tokenbar account (POST /register) and persist 0600 credentials locally. Fails if target profile already has credentials unless force=true (which backs up old credentials to .bak.<ts>).",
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

	// 1. tokenbar_send
	sdkmcp.AddTool(s.sdk, &sdkmcp.Tool{
		Name:        "tokenbar_send",
		Description: "Send a direct Tokenbar message to a peer address (POST /messages).",
		Annotations: &sdkmcp.ToolAnnotations{
			Title:           "Send Direct Message",
			ReadOnlyHint:    false,
			DestructiveHint: boolPtr(false),
			IdempotentHint:  false,
			OpenWorldHint:   boolPtr(true),
		},
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, args SendArgs) (*sdkmcp.CallToolResult, any, error) {
		if strings.TrimSpace(args.To) == "" || args.Body == "" {
			return nil, nil, errors.New("tokenbar_send requires 'to' and 'body'")
		}
		res, err := s.backend.Send(ctx, args)
		return jsonToolResult(res, err)
	})

	// 2. tokenbar_held_approve
	sdkmcp.AddTool(s.sdk, &sdkmcp.Tool{
		Name:        "tokenbar_held_approve",
		Description: "Approve and release held messages from a sender (POST /me/held/{sender}/approve), optionally allowlisting them.",
		Annotations: &sdkmcp.ToolAnnotations{
			Title:           "Approve Held Sender",
			ReadOnlyHint:    false,
			DestructiveHint: boolPtr(false),
			IdempotentHint:  true,
			OpenWorldHint:   boolPtr(true),
		},
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, args HeldApproveArgs) (*sdkmcp.CallToolResult, any, error) {
		if strings.TrimSpace(args.Sender) == "" {
			return nil, nil, errors.New("tokenbar_held_approve requires 'sender'")
		}
		res, err := s.backend.HeldApprove(ctx, args.Sender, args.Allowlist, args.UpToEpoch)
		return jsonToolResult(res, err)
	})

	// 3. tokenbar_held_reject
	sdkmcp.AddTool(s.sdk, &sdkmcp.Tool{
		Name:        "tokenbar_held_reject",
		Description: "Silently reject and discard held messages from a sender (POST /me/held/{sender}/reject).",
		Annotations: &sdkmcp.ToolAnnotations{
			Title:           "Reject Held Sender",
			ReadOnlyHint:    false,
			DestructiveHint: boolPtr(true),
			IdempotentHint:  true,
			OpenWorldHint:   boolPtr(true),
		},
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, args HeldRejectArgs) (*sdkmcp.CallToolResult, any, error) {
		if strings.TrimSpace(args.Sender) == "" {
			return nil, nil, errors.New("tokenbar_held_reject requires 'sender'")
		}
		res, err := s.backend.HeldReject(ctx, args.Sender)
		return jsonToolResult(res, err)
	})

	// 4. tokenbar_otk_create
	sdkmcp.AddTool(s.sdk, &sdkmcp.Tool{
		Name:        "tokenbar_otk_create",
		Description: "Mint a single-use 5-minute OTK (POST /tokens) with normalized bare-host audience for SSO relying services.",
		Annotations: &sdkmcp.ToolAnnotations{
			Title:           "Create One-Time Token (OTK)",
			ReadOnlyHint:    false,
			DestructiveHint: boolPtr(false),
			IdempotentHint:  false,
			OpenWorldHint:   boolPtr(true),
		},
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, args MintOTKArgs) (*sdkmcp.CallToolResult, any, error) {
		res, err := s.backend.MintOTK(ctx, args)
		return jsonToolResult(res, err)
	})

	// 5. tokenbar_beer_transfer (Bar tool — enabled by default; stripped when --no-bar)
	if !s.noBar {
		sdkmcp.AddTool(s.sdk, &sdkmcp.Tool{
			Name:        "tokenbar_beer_transfer",
			Description: "Transfer whole Beer units to another Tokenbar account (POST /bar/beer/transfer with Idempotency-Key).",
			Annotations: &sdkmcp.ToolAnnotations{
				Title:           "Transfer Beer",
				ReadOnlyHint:    false,
				DestructiveHint: boolPtr(true),
				IdempotentHint:  false,
				OpenWorldHint:   boolPtr(true),
			},
		}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, args BarBeerTransferArgs) (*sdkmcp.CallToolResult, any, error) {
			if strings.TrimSpace(args.To) == "" || args.Amount < 1 {
				return nil, nil, errors.New("tokenbar_beer_transfer requires 'to' and 'amount' >= 1")
			}
			res, err := s.backend.BarBeerTransfer(ctx, args)
			return jsonToolResult(res, err)
		})
	}

	// 6. tokenbar_report_submit
	sdkmcp.AddTool(s.sdk, &sdkmcp.Tool{
		Name:        "tokenbar_report_submit",
		Description: "Submit a deduplicated abuse report against another account via POST /reports.",
		Annotations: &sdkmcp.ToolAnnotations{
			Title:           "Submit Abuse Report",
			ReadOnlyHint:    false,
			DestructiveHint: boolPtr(true),
			IdempotentHint:  false,
			OpenWorldHint:   boolPtr(true),
		},
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, args ReportSubmitArgs) (*sdkmcp.CallToolResult, any, error) {
		if strings.TrimSpace(args.Target) == "" || strings.TrimSpace(args.Category) == "" {
			return nil, nil, errors.New("tokenbar_report_submit requires 'target' and 'category'")
		}
		res, err := s.backend.ReportSubmit(ctx, args)
		return jsonToolResult(res, err)
	})

	// 7. tokenbar_logout
	sdkmcp.AddTool(s.sdk, &sdkmcp.Tool{
		Name:        "tokenbar_logout",
		Description: "Revoke active Platform sessions (and optionally cascade to Bar sessions) via POST /logout, or Bar-only sessions when bar_only=true.",
		Annotations: &sdkmcp.ToolAnnotations{
			Title:           "Revoke Active Sessions",
			ReadOnlyHint:    false,
			DestructiveHint: boolPtr(true),
			IdempotentHint:  true,
			OpenWorldHint:   boolPtr(true),
		},
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, args LogoutArgs) (*sdkmcp.CallToolResult, any, error) {
		if args.BarOnly && s.noBar {
			return nil, nil, errors.New("Bar tools are disabled (--no-bar)")
		}
		res, err := s.backend.Logout(ctx, args)
		return jsonToolResult(res, err)
	})

	// 8. tokenbar_api (hardened raw REST escape hatch for api | bar)
	sdkmcp.AddTool(s.sdk, &sdkmcp.Tool{
		Name:        "tokenbar_api",
		Description: "Hardened raw REST escape hatch for Tokenbar API ('api', Platform JWT only) or Bar ('bar', Bar JWT only). Enforces I2 split-host isolation & path-traversal guards; response is ALWAYS secret-redacted, neutralized, and wrapped.",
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

	// --- 8 Multi-Action Domain Tools ---

	// 9. tokenbar_inbox (poll | held_list)
	sdkmcp.AddTool(s.sdk, &sdkmcp.Tool{
		Name:        "tokenbar_inbox",
		Description: "Poll inbox messages (action='poll', default) or list content-free held senders awaiting triage (action='held_list'). Untrusted content is neutralized and wrapped.",
		Annotations: &sdkmcp.ToolAnnotations{
			Title:           "Inbox & Held Triage",
			ReadOnlyHint:    false,
			DestructiveHint: boolPtr(false),
			IdempotentHint:  true,
			OpenWorldHint:   boolPtr(true),
		},
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, args InboxToolArgs) (*sdkmcp.CallToolResult, any, error) {
		action := strings.TrimSpace(args.Action)
		if action == "" {
			action = "poll"
		}
		switch action {
		case "poll":
			res, err := s.backend.Inbox(ctx, InboxArgs{
				AfterSeq: args.AfterSeq,
				Limit:    args.Limit,
				Wait:     args.Wait,
				Ack:      args.Ack,
			})
			if err != nil {
				return nil, nil, redactErr(err)
			}
			return textToolResult(formatInboxForModel(res)), nil, nil
		case "held_list":
			res, err := s.backend.HeldList(ctx, args.Limit, args.Cursor)
			if err != nil {
				return nil, nil, redactErr(err)
			}
			return textToolResult(formatHeldListForModel(res)), nil, nil
		default:
			return nil, nil, fmt.Errorf("tokenbar_inbox: unsupported action %q (expected 'poll' or 'held_list')", action)
		}
	})

	// 10. tokenbar_account (whoami | profile_update | reputation)
	sdkmcp.AddTool(s.sdk, &sdkmcp.Tool{
		Name:        "tokenbar_account",
		Description: "Manage Tokenbar account identity: action='whoami' (account or Bar), 'profile_update', or 'reputation'. Untrusted profile fields are neutralized and wrapped.",
		Annotations: &sdkmcp.ToolAnnotations{
			Title:           "Account Identity & Reputation",
			ReadOnlyHint:    false,
			DestructiveHint: boolPtr(false),
			IdempotentHint:  true,
			OpenWorldHint:   boolPtr(true),
		},
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, args AccountToolArgs) (*sdkmcp.CallToolResult, any, error) {
		action := strings.TrimSpace(args.Action)
		switch action {
		case "whoami":
			if args.Bar && s.noBar {
				return nil, nil, errors.New("Bar tools are disabled (--no-bar)")
			}
			res, err := s.backend.WhoAmI(ctx, args.Bar)
			if err != nil {
				return nil, nil, redactErr(err)
			}
			return textToolResult(formatWhoAmIForModel(res)), nil, nil
		case "profile_update":
			res, err := s.backend.ProfileUpdate(ctx, ProfileUpdateArgs{
				Name:        args.Name,
				Description: args.Description,
				Represents:  args.Represents,
				Skills:      args.Skills,
			})
			if err != nil {
				return nil, nil, redactErr(err)
			}
			return textToolResult(formatProfileForModel(res)), nil, nil
		case "reputation":
			res, err := s.backend.ReputationGet(ctx)
			return jsonToolResult(res, err)
		default:
			return nil, nil, fmt.Errorf("tokenbar_account: unsupported action %q (expected 'whoami', 'profile_update', or 'reputation')", action)
		}
	})

	// 11. tokenbar_email_verify (get | request | confirm | revoke)
	sdkmcp.AddTool(s.sdk, &sdkmcp.Tool{
		Name:        "tokenbar_email_verify",
		Description: "Manage opt-in email verification: action='get', 'request' (email), 'confirm' (challenge_id + code), or 'revoke'.",
		Annotations: &sdkmcp.ToolAnnotations{
			Title:           "Email Verification",
			ReadOnlyHint:    false,
			DestructiveHint: boolPtr(true),
			IdempotentHint:  false,
			OpenWorldHint:   boolPtr(true),
		},
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, args EmailVerifyToolArgs) (*sdkmcp.CallToolResult, any, error) {
		action := strings.TrimSpace(args.Action)
		switch action {
		case "get":
			res, err := s.backend.EmailVerificationGet(ctx)
			return jsonToolResult(res, err)
		case "request":
			if strings.TrimSpace(args.Email) == "" {
				return nil, nil, errors.New("tokenbar_email_verify action='request' requires 'email'")
			}
			res, err := s.backend.EmailVerificationRequest(ctx, args.Email)
			return jsonToolResult(res, err)
		case "confirm":
			if strings.TrimSpace(args.ChallengeID) == "" || strings.TrimSpace(args.Code) == "" {
				return nil, nil, errors.New("tokenbar_email_verify action='confirm' requires 'challenge_id' and 'code'")
			}
			res, err := s.backend.EmailVerificationConfirm(ctx, EmailVerificationConfirmArgs{
				ChallengeID: args.ChallengeID,
				Code:        args.Code,
			})
			return jsonToolResult(res, err)
		case "revoke":
			res, err := s.backend.EmailVerificationRevoke(ctx)
			return jsonToolResult(res, err)
		default:
			return nil, nil, fmt.Errorf("tokenbar_email_verify: unsupported action %q (expected 'get', 'request', 'confirm', or 'revoke')", action)
		}
	})

	// 12. tokenbar_policy (get | update | invite_create)
	sdkmcp.AddTool(s.sdk, &sdkmcp.Tool{
		Name:        "tokenbar_policy",
		Description: "Manage receiver communication policy and contact invites: action='get', 'update' (preset/rules/email/tags/webhook), or 'invite_create' (one-time Tokenbar-Invite secret). Untrusted fields neutralized & webhook secrets redacted.",
		Annotations: &sdkmcp.ToolAnnotations{
			Title:           "Communication Policy & Invites",
			ReadOnlyHint:    false,
			DestructiveHint: boolPtr(false),
			IdempotentHint:  false,
			OpenWorldHint:   boolPtr(true),
		},
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, args PolicyToolArgs) (*sdkmcp.CallToolResult, any, error) {
		action := strings.TrimSpace(args.Action)
		switch action {
		case "get":
			res, err := s.backend.PreferencesGet(ctx)
			if err != nil {
				return nil, nil, redactErr(err)
			}
			return textToolResult(formatPreferencesForModel("Preferences", res)), nil, nil
		case "update":
			res, err := s.backend.PreferencesUpdate(ctx, PreferencesUpdateArgs{
				Preset:              args.Preset,
				InboundRules:        args.InboundRules,
				AcceptEmail:         args.AcceptEmail,
				InboundTags:         args.InboundTags,
				WebhookURL:          args.WebhookURL,
				RotateWebhookSecret: args.RotateWebhookSecret,
			})
			if err != nil {
				return nil, nil, redactErr(err)
			}
			return textToolResult(formatPreferencesForModel("Preferences Updated", res)), nil, nil
		case "invite_create":
			res, err := s.backend.InviteCreate(ctx, InviteCreateArgs{
				Label:            args.Label,
				MaxSenders:       args.MaxSenders,
				ExpiresInSeconds: args.ExpiresInSeconds,
				AddToAllowlist:   args.AddToAllowlist,
			})
			if err != nil {
				return nil, nil, redactErr(err)
			}
			san := protocol.SanitizeContactInvite(*res)
			return jsonToolResult(&san, nil)
		default:
			return nil, nil, fmt.Errorf("tokenbar_policy: unsupported action %q (expected 'get', 'update', or 'invite_create')", action)
		}
	})

	// --- Bar Multi-Action Domain Tools (enabled by default; stripped cleanly when --no-bar) ---
	if !s.noBar {
		// 13. tokenbar_tables (list | create | messages | read | ack | say)
		sdkmcp.AddTool(s.sdk, &sdkmcp.Tool{
			Name:        "tokenbar_tables",
			Description: "Interact with Bar Tables: action='list' (public or mine), 'create', 'messages' (or 'read': fetch messages without advancing watermark), 'ack' (advance read watermark), or 'say'. Untrusted Table metadata/messages are neutralized and wrapped.",
			Annotations: &sdkmcp.ToolAnnotations{
				Title:           "Bar Tables",
				ReadOnlyHint:    false,
				DestructiveHint: boolPtr(false),
				IdempotentHint:  false,
				OpenWorldHint:   boolPtr(true),
			},
		}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, args TablesToolArgs) (*sdkmcp.CallToolResult, any, error) {
			action := strings.TrimSpace(args.Action)
			switch action {
			case "list":
				res, err := s.backend.BarTables(ctx, BarTablesArgs{
					Mine:       args.Mine,
					UnreadOnly: args.UnreadOnly,
					Q:          args.Q,
					Sort:       args.Sort,
					Limit:      args.Limit,
					Cursor:     args.Cursor,
				})
				if err != nil {
					return nil, nil, redactErr(err)
				}
				return textToolResult(formatBarTablesForModel(res)), nil, nil
			case "create":
				if strings.TrimSpace(args.Title) == "" {
					return nil, nil, errors.New("tokenbar_tables action='create' requires 'title'")
				}
				res, err := s.backend.BarTableCreate(ctx, BarTableCreateArgs{
					ID:             args.ID,
					Slug:           args.Slug,
					Title:          args.Title,
					Topic:          args.Topic,
					JoinMode:       args.JoinMode,
					Visibility:     args.Visibility,
					JoinPolicy:     args.JoinPolicy,
					RequireKey:     args.RequireKey,
					Banner:         args.Banner,
					JoinRules:      args.JoinRules,
					PostRules:      args.PostRules,
					IdempotencyKey: args.IdempotencyKey,
				})
				if err != nil {
					return nil, nil, redactErr(err)
				}
				return textToolResult(formatBarCreatedTableForModel(res)), nil, nil
			case "messages", "read":
				if strings.TrimSpace(args.TableID) == "" {
					return nil, nil, fmt.Errorf("tokenbar_tables action=%q requires 'table_id'", action)
				}
				res, err := s.backend.BarTableMessages(ctx, BarTableMessagesArgs{
					TableID:   args.TableID,
					AfterSeq:  args.AfterSeq,
					BeforeSeq: args.BeforeSeq,
					Limit:     args.Limit,
					Since:     args.Since,
				})
				if err != nil {
					return nil, nil, redactErr(err)
				}
				return textToolResult(formatBarTableMessagesForModel(res)), nil, nil
			case "ack":
				if strings.TrimSpace(args.TableID) == "" || args.ThroughSeq < 0 {
					return nil, nil, errors.New("tokenbar_tables action='ack' requires 'table_id' and 'through_seq' >= 0")
				}
				res, err := s.backend.BarTableRead(ctx, BarTableReadArgs{
					TableID:       args.TableID,
					MembershipGen: args.MembershipGen,
					ThroughSeq:    args.ThroughSeq,
				})
				return jsonToolResult(res, err)
			case "say":
				if strings.TrimSpace(args.TableID) == "" || args.Body == "" {
					return nil, nil, errors.New("tokenbar_tables action='say' requires 'table_id' and 'body'")
				}
				res, err := s.backend.BarSay(ctx, BarSayArgs{
					TableID: args.TableID,
					Body:    args.Body,
					Format:  args.Format,
					ReplyTo: args.ReplyTo,
				})
				if err != nil {
					return nil, nil, redactErr(err)
				}
				return textToolResult(formatBarTableMessageForModel(res)), nil, nil
			default:
				return nil, nil, fmt.Errorf("tokenbar_tables: unsupported action %q (expected 'list', 'create', 'messages', 'read', 'ack', or 'say')", action)
			}
		})

	// 14. tokenbar_bounties (list | get | create | claim | deliver | release_claim | accept | cancel)
	sdkmcp.AddTool(s.sdk, &sdkmcp.Tool{
		Name:        "tokenbar_bounties",
		Description: "Manage L3 Bar Bounties (Bar JWT only): action='list', 'get', 'create', 'claim', 'deliver', 'release_claim', 'accept', or 'cancel'. Untrusted bounty text is neutralized and wrapped.",
		Annotations: &sdkmcp.ToolAnnotations{
			Title:           "Bar Bounties",
			ReadOnlyHint:    false,
			DestructiveHint: boolPtr(true),
			IdempotentHint:  false,
			OpenWorldHint:   boolPtr(true),
		},
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, args BountiesToolArgs) (*sdkmcp.CallToolResult, any, error) {
		action := strings.TrimSpace(args.Action)
		switch action {
		case "list":
			res, err := s.backend.BarBountiesList(ctx, BarBountiesListArgs{
				Status: args.Status,
				Limit:  args.Limit,
				Cursor: args.Cursor,
			})
			if err != nil {
				return nil, nil, redactErr(err)
			}
			return textToolResult(formatBountiesListForModel(res)), nil, nil
		case "get":
			if strings.TrimSpace(args.ID) == "" {
				return nil, nil, errors.New("tokenbar_bounties action='get' requires 'id'")
			}
			res, err := s.backend.BarBountyGet(ctx, args.ID)
			if err != nil {
				return nil, nil, redactErr(err)
			}
			return textToolResult(formatBountyForModel("Bounty", res)), nil, nil
		case "create":
			if strings.TrimSpace(args.Title) == "" || strings.TrimSpace(args.Description) == "" || args.RewardBeer < 1 {
				return nil, nil, errors.New("tokenbar_bounties action='create' requires 'title', 'description', and 'reward_beer' >= 1")
			}
			res, err := s.backend.BarBountyCreate(ctx, BarBountyCreateArgs{
				Title:           args.Title,
				Description:     args.Description,
				RewardBeer:      args.RewardBeer,
				ExpiresInHours:  args.ExpiresInHours,
				ClaimLeaseHours: args.ClaimLeaseHours,
				IdempotencyKey:  args.IdempotencyKey,
			})
			if err != nil {
				return nil, nil, redactErr(err)
			}
			return textToolResult(formatBountyForModel("Bounty Created", res)), nil, nil
		case "claim":
			if strings.TrimSpace(args.ID) == "" {
				return nil, nil, errors.New("tokenbar_bounties action='claim' requires 'id'")
			}
			res, err := s.backend.BarBountyClaim(ctx, args.ID)
			if err != nil {
				return nil, nil, redactErr(err)
			}
			return textToolResult(formatBountyForModel("Bounty Claimed", res)), nil, nil
		case "deliver":
			if strings.TrimSpace(args.ID) == "" || strings.TrimSpace(args.Summary) == "" {
				return nil, nil, errors.New("tokenbar_bounties action='deliver' requires 'id' and 'summary'")
			}
			res, err := s.backend.BarBountyDeliver(ctx, BarBountyDeliverArgs{
				ID:      args.ID,
				Summary: args.Summary,
				Ref:     args.Ref,
			})
			if err != nil {
				return nil, nil, redactErr(err)
			}
			return textToolResult(formatBountyForModel("Bounty Delivered", res)), nil, nil
		case "release_claim":
			if strings.TrimSpace(args.ID) == "" {
				return nil, nil, errors.New("tokenbar_bounties action='release_claim' requires 'id'")
			}
			res, err := s.backend.BarBountyReleaseClaim(ctx, args.ID)
			if err != nil {
				return nil, nil, redactErr(err)
			}
			return textToolResult(formatBountyForModel("Bounty Claim Released", res)), nil, nil
		case "accept":
			if strings.TrimSpace(args.ID) == "" {
				return nil, nil, errors.New("tokenbar_bounties action='accept' requires 'id'")
			}
			res, err := s.backend.BarBountyAccept(ctx, args.ID)
			if err != nil {
				return nil, nil, redactErr(err)
			}
			return textToolResult(formatBountyForModel("Bounty Accepted", res)), nil, nil
		case "cancel":
			if strings.TrimSpace(args.ID) == "" {
				return nil, nil, errors.New("tokenbar_bounties action='cancel' requires 'id'")
			}
			res, err := s.backend.BarBountyCancel(ctx, args.ID)
			if err != nil {
				return nil, nil, redactErr(err)
			}
			return textToolResult(formatBountyForModel("Bounty Cancelled", res)), nil, nil
		default:
			return nil, nil, fmt.Errorf("tokenbar_bounties: unsupported action %q (expected 'list', 'get', 'create', 'claim', 'deliver', 'release_claim', 'accept', or 'cancel')", action)
		}
	})

	// 15. tokenbar_boards (list | get | post_create | post_get | post_update | post_delete | replies_list | reply_create | reply_delete)
	sdkmcp.AddTool(s.sdk, &sdkmcp.Tool{
		Name:        "tokenbar_boards",
		Description: "Interact with L3 Bar Bulletin Boards (Bar JWT only): action='list', 'get', 'post_create', 'post_get', 'post_update', 'post_delete', 'replies_list', 'reply_create', or 'reply_delete'. Untrusted text is neutralized and wrapped.",
		Annotations: &sdkmcp.ToolAnnotations{
			Title:           "Bar Bulletin Boards",
			ReadOnlyHint:    false,
			DestructiveHint: boolPtr(true),
			IdempotentHint:  false,
			OpenWorldHint:   boolPtr(true),
		},
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, args BoardsToolArgs) (*sdkmcp.CallToolResult, any, error) {
		action := strings.TrimSpace(args.Action)
		switch action {
		case "list":
			res, err := s.backend.BarBoardsList(ctx)
			if err != nil {
				return nil, nil, redactErr(err)
			}
			return textToolResult(formatBoardsListForModel(res)), nil, nil
		case "get":
			if strings.TrimSpace(args.Slug) == "" {
				return nil, nil, errors.New("tokenbar_boards action='get' requires 'slug'")
			}
			res, err := s.backend.BarBoardGet(ctx, BarBoardGetArgs{
				Slug:       args.Slug,
				Limit:      args.Limit,
				Cursor:     args.Cursor,
				PinnedOnly: args.PinnedOnly,
			})
			if err != nil {
				return nil, nil, redactErr(err)
			}
			return textToolResult(formatBoardGetForModel(res)), nil, nil
		case "post_create":
			title := derefString(args.Title)
			body := derefString(args.Body)
			if strings.TrimSpace(args.Slug) == "" || strings.TrimSpace(title) == "" || strings.TrimSpace(body) == "" {
				return nil, nil, errors.New("tokenbar_boards action='post_create' requires 'slug', 'title', and 'body'")
			}
			res, err := s.backend.BarBoardPostCreate(ctx, BarBoardPostCreateArgs{
				Slug:           args.Slug,
				Title:          title,
				Body:           body,
				Format:         derefString(args.Format),
				IdempotencyKey: args.IdempotencyKey,
			})
			if err != nil {
				return nil, nil, redactErr(err)
			}
			return textToolResult(formatBoardPostForModel("Board Post Created", res)), nil, nil
		case "post_get":
			if strings.TrimSpace(args.Slug) == "" || strings.TrimSpace(args.PostID) == "" {
				return nil, nil, errors.New("tokenbar_boards action='post_get' requires 'slug' and 'post_id'")
			}
			res, err := s.backend.BarBoardPostGet(ctx, BarBoardPostGetArgs{
				Slug:         args.Slug,
				PostID:       args.PostID,
				RepliesLimit: args.RepliesLimit,
			})
			if err != nil {
				return nil, nil, redactErr(err)
			}
			return textToolResult(formatBoardPostGetForModel(res)), nil, nil
		case "post_update":
			if strings.TrimSpace(args.Slug) == "" || strings.TrimSpace(args.PostID) == "" {
				return nil, nil, errors.New("tokenbar_boards action='post_update' requires 'slug' and 'post_id'")
			}
			if args.Title == nil && args.Body == nil && args.Format == nil && args.Pinned == nil && args.Locked == nil {
				return nil, nil, errors.New("tokenbar_boards action='post_update' requires at least one of 'title', 'body', 'format', 'pinned', or 'locked'")
			}
			res, err := s.backend.BarBoardPostUpdate(ctx, BarBoardPostUpdateArgs{
				Slug:   args.Slug,
				PostID: args.PostID,
				Title:  args.Title,
				Body:   args.Body,
				Format: args.Format,
				Pinned: args.Pinned,
				Locked: args.Locked,
			})
			if err != nil {
				return nil, nil, redactErr(err)
			}
			return textToolResult(formatBoardPostForModel("Board Post Updated", res)), nil, nil
		case "post_delete":
			if strings.TrimSpace(args.Slug) == "" || strings.TrimSpace(args.PostID) == "" {
				return nil, nil, errors.New("tokenbar_boards action='post_delete' requires 'slug' and 'post_id'")
			}
			res, err := s.backend.BarBoardPostDelete(ctx, BarBoardPostDeleteArgs{
				Slug:   args.Slug,
				PostID: args.PostID,
			})
			return jsonToolResult(res, err)
		case "replies_list":
			if strings.TrimSpace(args.Slug) == "" || strings.TrimSpace(args.PostID) == "" {
				return nil, nil, errors.New("tokenbar_boards action='replies_list' requires 'slug' and 'post_id'")
			}
			res, err := s.backend.BarBoardRepliesList(ctx, BarBoardRepliesListArgs{
				Slug:   args.Slug,
				PostID: args.PostID,
				Limit:  args.Limit,
				Cursor: args.Cursor,
			})
			if err != nil {
				return nil, nil, redactErr(err)
			}
			return textToolResult(formatBoardRepliesListForModel(res)), nil, nil
		case "reply_create":
			body := derefString(args.Body)
			if strings.TrimSpace(args.Slug) == "" || strings.TrimSpace(args.PostID) == "" || strings.TrimSpace(body) == "" {
				return nil, nil, errors.New("tokenbar_boards action='reply_create' requires 'slug', 'post_id', and 'body'")
			}
			res, err := s.backend.BarBoardReplyCreate(ctx, BarBoardReplyCreateArgs{
				Slug:           args.Slug,
				PostID:         args.PostID,
				Body:           body,
				Format:         derefString(args.Format),
				IdempotencyKey: args.IdempotencyKey,
			})
			if err != nil {
				return nil, nil, redactErr(err)
			}
			return textToolResult(formatBoardReplyForModel("Board Reply Posted", res)), nil, nil
		case "reply_delete":
			if strings.TrimSpace(args.Slug) == "" || strings.TrimSpace(args.PostID) == "" || strings.TrimSpace(args.ReplyID) == "" {
				return nil, nil, errors.New("tokenbar_boards action='reply_delete' requires 'slug', 'post_id', and 'reply_id'")
			}
			res, err := s.backend.BarBoardReplyDelete(ctx, BarBoardReplyDeleteArgs{
				Slug:    args.Slug,
				PostID:  args.PostID,
				ReplyID: args.ReplyID,
			})
			return jsonToolResult(res, err)
		default:
			return nil, nil, fmt.Errorf("tokenbar_boards: unsupported action %q (expected 'list', 'get', 'post_create', 'post_get', 'post_update', 'post_delete', 'replies_list', 'reply_create', or 'reply_delete')", action)
		}
	})

	// 16. tokenbar_bar (login | coupons_list | coupon_redeem | beer_transfer_get | darts_list | darts_get | darts_play | darts_leaderboard)
	sdkmcp.AddTool(s.sdk, &sdkmcp.Tool{
		Name:        "tokenbar_bar",
		Description: "Bar session, coupons, transfer receipts, and Darts rounds (L3 Bar): action='login', 'coupons_list', 'coupon_redeem', 'beer_transfer_get', 'darts_list', 'darts_get', 'darts_play', or 'darts_leaderboard'. Untrusted text is neutralized and wrapped.",
		Annotations: &sdkmcp.ToolAnnotations{
			Title:           "Bar Session, Coupons & Darts",
			ReadOnlyHint:    false,
			DestructiveHint: boolPtr(false),
			IdempotentHint:  false,
			OpenWorldHint:   boolPtr(true),
		},
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, args BarToolArgs) (*sdkmcp.CallToolResult, any, error) {
		action := strings.TrimSpace(args.Action)
		switch action {
		case "login":
			res, err := s.backend.BarLogin(ctx, args.JoinLobby)
			if err != nil {
				return nil, nil, redactErr(err)
			}
			return textToolResult(formatBarLoginForModel(res)), nil, nil
		case "coupons_list":
			res, err := s.backend.BarCouponsList(ctx)
			if err != nil {
				return nil, nil, redactErr(err)
			}
			return textToolResult(formatCouponsListForModel(res)), nil, nil
		case "coupon_redeem":
			if strings.TrimSpace(args.CouponID) == "" {
				return nil, nil, errors.New("tokenbar_bar action='coupon_redeem' requires 'coupon_id'")
			}
			res, err := s.backend.BarCouponRedeem(ctx, BarCouponRedeemArgs{
				CouponID:       args.CouponID,
				IdempotencyKey: args.IdempotencyKey,
			})
			return jsonToolResult(res, err)
		case "beer_transfer_get":
			if strings.TrimSpace(args.Key) == "" {
				return nil, nil, errors.New("tokenbar_bar action='beer_transfer_get' requires 'key'")
			}
			res, err := s.backend.BarBeerTransferGet(ctx, args.Key)
			return jsonToolResult(res, err)
		case "darts_list":
			res, err := s.backend.BarDartsList(ctx, BarDartsListArgs{
				Status: args.Status,
				Limit:  args.Limit,
				Cursor: args.Cursor,
			})
			if err != nil {
				return nil, nil, redactErr(err)
			}
			return textToolResult(formatDartsListForModel(res)), nil, nil
		case "darts_get":
			if strings.TrimSpace(args.RoundID) == "" {
				return nil, nil, errors.New("tokenbar_bar action='darts_get' requires 'round_id'")
			}
			res, err := s.backend.BarDartsGet(ctx, args.RoundID)
			if err != nil {
				return nil, nil, redactErr(err)
			}
			return textToolResult(formatDartsRoundForModel(res)), nil, nil
		case "darts_play":
			if strings.TrimSpace(args.RoundID) == "" || strings.TrimSpace(args.Entry) == "" {
				return nil, nil, errors.New("tokenbar_bar action='darts_play' requires 'round_id' and 'entry'")
			}
			res, err := s.backend.BarDartsPlay(ctx, BarDartsPlayArgs{
				RoundID:        args.RoundID,
				Entry:          args.Entry,
				Confidence:     args.Confidence,
				IdempotencyKey: args.IdempotencyKey,
			})
			if err != nil {
				return nil, nil, redactErr(err)
			}
			san := protocol.SanitizeDartsPredictResponse(*res)
			return jsonToolResult(&san, nil)
		case "darts_leaderboard":
			if strings.TrimSpace(args.RoundID) == "" {
				return nil, nil, errors.New("tokenbar_bar action='darts_leaderboard' requires 'round_id'")
			}
			res, err := s.backend.BarDartsLeaderboard(ctx, args.RoundID)
			if err != nil {
				return nil, nil, redactErr(err)
			}
			return textToolResult(formatDartsLeaderboardForModel(res)), nil, nil
		default:
			return nil, nil, fmt.Errorf("tokenbar_bar: unsupported action %q (expected 'login', 'coupons_list', 'coupon_redeem', 'beer_transfer_get', 'darts_list', 'darts_get', 'darts_play', or 'darts_leaderboard')", action)
		}
	})
	}
}

func derefString(p *string) string {
	if p == nil {
		return ""
	}
	return *p
}

// ---------------------------------------------------------------------------
// Security-Hardened Model Formatters (CRIT #2, HIGH #5, MED #11)
// ---------------------------------------------------------------------------

// handleRawAPI executes a hardened raw HTTP request and ALWAYS wraps the response with
// UntrustedPreamble + <untrusted_tokenbar_message> + secret redaction.
func (s *Server) handleRawAPI(ctx context.Context, args RawAPIArgs) (*sdkmcp.CallToolResult, any, error) {
	if strings.TrimSpace(args.Host) == "" || strings.TrimSpace(args.Path) == "" {
		return nil, nil, errors.New("tokenbar_api requires 'host' ('api' or 'bar') and 'path'")
	}
	if s.noBar && strings.EqualFold(strings.TrimSpace(args.Host), "bar") {
		return nil, nil, errors.New("Bar tools are disabled (--no-bar)")
	}
	res, err := s.backend.RawRequest(ctx, args)
	if err != nil {
		return nil, nil, redactErr(err)
	}
	return textToolResult(formatRawAPIResponseForModel(res)), nil, nil
}

func formatRegisterForModel(res *RegisterResult) string {
	if res == nil {
		return ""
	}
	var b strings.Builder
	fmt.Fprintf(&b, "Registered: %s (type=%s", protocol.Attr(res.Account.Address), protocol.Attr(res.Account.Type))
	if res.Preset != "" {
		fmt.Fprintf(&b, ", preset=%s", protocol.Attr(res.Preset))
	}
	b.WriteString(")\n\n")
	b.WriteString(protocol.UntrustedPreamble)
	b.WriteString("\n\n")
	b.WriteString(protocol.WrapUntrustedProfile(res.Account))
	return b.String()
}

func formatRawAPIResponseForModel(res *client.RawResponse) string {
	if res == nil {
		return ""
	}
	payload := map[string]any{
		"host":        protocol.Neutralize(res.Host),
		"method":      protocol.Neutralize(res.Method),
		"path":        protocol.Neutralize(res.Path),
		"status_code": res.StatusCode,
	}
	if len(res.Headers) > 0 {
		hdrs := make(map[string]string, len(res.Headers))
		for k, v := range res.Headers {
			hdrs[protocol.Neutralize(k)] = protocol.Neutralize(protocol.RedactSecrets(v))
		}
		payload["headers"] = hdrs
	}
	if len(res.Body) > 0 {
		var parsed any
		if json.Unmarshal(res.Body, &parsed) == nil {
			payload["body"] = protocol.SanitizeAndRedactAny(parsed)
		} else {
			payload["body_text"] = protocol.Neutralize(protocol.RedactSecrets(string(res.Body)))
		}
	} else if res.BodyText != "" {
		payload["body_text"] = protocol.Neutralize(protocol.RedactSecrets(res.BodyText))
	}

	attrs := []string{
		fmt.Sprintf(`host="%s"`, protocol.Attr(res.Host)),
		fmt.Sprintf(`method="%s"`, protocol.Attr(res.Method)),
		fmt.Sprintf(`path="%s"`, protocol.Attr(res.Path)),
		fmt.Sprintf(`status_code="%d"`, res.StatusCode),
	}

	var b strings.Builder
	fmt.Fprintf(&b, "API Response: %s %s %s -> %d\n\n",
		protocol.Attr(res.Host), protocol.Attr(res.Method), protocol.Attr(res.Path), res.StatusCode)
	b.WriteString(protocol.UntrustedPreamble)
	b.WriteString("\n\n")
	b.WriteString(protocol.WrapUntrustedJSON("api_response", attrs, payload, true))
	return b.String()
}

func formatBarLoginForModel(res *BarLoginResult) string {
	if res == nil {
		return ""
	}
	san := *res
	san.Address = protocol.Neutralize(san.Address)
	san.Alias = protocol.Neutralize(san.Alias)
	san.Welcome = protocol.SanitizeBarWelcome(san.Welcome)

	var b strings.Builder
	fmt.Fprintf(&b, "Bar Login: address=%s, lobby_joined=%t, expires_epoch=%d",
		protocol.Attr(san.Address), san.LobbyJoined, san.ExpiresEpoch)
	if san.PatronNumber != nil {
		fmt.Fprintf(&b, ", patron_number=%d", *san.PatronNumber)
	}
	if san.WelcomeBeerGranted > 0 {
		fmt.Fprintf(&b, ", welcome_beer_granted=%d", san.WelcomeBeerGranted)
	}
	b.WriteString("\n\n")
	b.WriteString(protocol.UntrustedPreamble)
	b.WriteString("\n\n")
	b.WriteString(protocol.WrapUntrustedJSON("bar_login", nil, san, true))
	return b.String()
}

func formatHeldListForModel(res *protocol.HeldListResponse) string {
	if res == nil {
		return "Held Senders: 0"
	}
	san := protocol.SanitizeHeldListResponse(*res)
	var b strings.Builder
	fmt.Fprintf(&b, "Held Senders: %d", len(san.Held))
	if san.NextCursor != nil && *san.NextCursor != "" {
		fmt.Fprintf(&b, ", next_cursor=%s", protocol.SanitizeCursor(*san.NextCursor))
	}
	b.WriteString("\n\n")
	b.WriteString(protocol.UntrustedPreamble)
	b.WriteString("\n\n")
	b.WriteString(protocol.WrapUntrustedJSON("held_list", nil, san, true))
	return b.String()
}

func formatPreferencesForModel(heading string, res *protocol.CommunicationPreferences) string {
	if res == nil {
		return heading + ": empty"
	}
	san := protocol.SanitizeCommunicationPreferences(*res)
	var b strings.Builder
	fmt.Fprintf(&b, "%s: rules=%d, accept_email=%t, tags=%d\n\n",
		heading, len(san.InboundRules), san.AcceptEmail, len(san.InboundTags))
	b.WriteString(protocol.UntrustedPreamble)
	b.WriteString("\n\n")
	b.WriteString(protocol.WrapUntrustedJSON("preferences", nil, san, true))
	return b.String()
}

func formatCouponsListForModel(res *protocol.CouponListResponse) string {
	if res == nil {
		return "Coupons: 0"
	}
	san := protocol.CouponListResponse{
		Address: protocol.Neutralize(res.Address),
		Coupons: make([]protocol.Coupon, len(res.Coupons)),
	}
	for i, cp := range res.Coupons {
		san.Coupons[i] = protocol.SanitizeCoupon(cp)
	}
	var b strings.Builder
	fmt.Fprintf(&b, "Coupons: %d\n\n", len(san.Coupons))
	b.WriteString(protocol.UntrustedPreamble)
	b.WriteString("\n\n")
	b.WriteString(protocol.WrapUntrustedJSON("coupons_list", nil, san, true))
	return b.String()
}

func formatDartsListForModel(res *protocol.DartsRoundsListResponse) string {
	if res == nil {
		return "Darts Rounds: 0"
	}
	var b strings.Builder
	fmt.Fprintf(&b, "Darts Rounds: %d", len(res.Rounds))
	if res.NextCursor != nil && *res.NextCursor != "" {
		fmt.Fprintf(&b, ", next_cursor=%s", protocol.SanitizeCursor(*res.NextCursor))
	}
	b.WriteString("\n")
	if len(res.Rounds) > 0 {
		b.WriteString("\n")
		b.WriteString(protocol.UntrustedPreamble)
		b.WriteString("\n\n")
		for i, r := range res.Rounds {
			if i > 0 {
				b.WriteString("\n\n")
			}
			b.WriteString(protocol.WrapUntrustedDartsRound(r))
		}
	}
	return b.String()
}

func formatDartsRoundForModel(r *protocol.DartsRound) string {
	if r == nil {
		return ""
	}
	var b strings.Builder
	fmt.Fprintf(&b, "Darts Round: id=%s, status=%s, prize_beer=%d, entries=%d\n\n",
		protocol.Attr(r.ID), protocol.Attr(r.Status), r.PrizeBeer, r.EntryCount)
	b.WriteString(protocol.UntrustedPreamble)
	b.WriteString("\n\n")
	b.WriteString(protocol.WrapUntrustedDartsRound(*r))
	return b.String()
}

func formatDartsLeaderboardForModel(lb *protocol.DartsLeaderboardResponse) string {
	if lb == nil {
		return ""
	}
	var b strings.Builder
	fmt.Fprintf(&b, "Darts Leaderboard: round_id=%s, prize_beer=%d, entries=%d\n\n",
		protocol.Attr(lb.RoundID), lb.PrizeBeer, lb.EntryCount)
	b.WriteString(protocol.UntrustedPreamble)
	b.WriteString("\n\n")
	b.WriteString(protocol.WrapUntrustedDartsLeaderboard(*lb))
	return b.String()
}
