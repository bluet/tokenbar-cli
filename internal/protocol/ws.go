package protocol

import (
	"encoding/json"
	"errors"
	"fmt"
)

const (
	// WSProtocolVersionV2 is the GA v0.5.0 WebSocket stream protocol version.
	WSProtocolVersionV2 = 2

	// Standard and Tokenbar application WebSocket close codes (1000, 1002, 4000-4009).
	CloseNormal              = 1000
	CloseProtocolError       = 1002
	CloseResumable           = 4000
	CloseAccountDeleted      = 4001
	CloseReservedAuthPolicy  = 4002
	CloseReservedForbidden   = 4003
	CloseReserved4004        = 4004
	CloseReserved4005        = 4005
	CloseReserved4006        = 4006
	CloseReserved4007        = 4007
	CloseSlowConsumerPolicy  = 4008
	CloseReservedOverload    = 4009
)

// CloseCodeInfo describes a Tokenbar WS v2 close code and whether the client may reconnect.
type CloseCodeInfo struct {
	Code        int
	Name        string
	Resumable   bool
	Description string
}

var wsCloseCodes = map[int]CloseCodeInfo{
	CloseNormal:             {Code: CloseNormal, Name: "CLOSE_NORMAL", Resumable: true, Description: "Normal graceful shutdown"},
	CloseProtocolError:      {Code: CloseProtocolError, Name: "CLOSE_PROTOCOL_ERROR", Resumable: false, Description: "Fail-closed protocol violation"},
	CloseResumable:          {Code: CloseResumable, Name: "CLOSE_RESUMABLE", Resumable: true, Description: "Resumable server close (drain, fencing, jwt expired, slow consumer)"},
	CloseAccountDeleted:     {Code: CloseAccountDeleted, Name: "CLOSE_ACCOUNT_DELETED", Resumable: false, Description: "Terminal: account permanently deleted"},
	CloseReservedAuthPolicy: {Code: CloseReservedAuthPolicy, Name: "RESERVED_AUTH_POLICY", Resumable: false, Description: "Authentication/policy termination"},
	CloseReservedForbidden:  {Code: CloseReservedForbidden, Name: "RESERVED_FORBIDDEN", Resumable: false, Description: "Reserved forbidden close code"},
	CloseReserved4004:       {Code: CloseReserved4004, Name: "RESERVED_4004", Resumable: false, Description: "Reserved application close code"},
	CloseReserved4005:       {Code: CloseReserved4005, Name: "RESERVED_4005", Resumable: false, Description: "Reserved application close code"},
	CloseReserved4006:       {Code: CloseReserved4006, Name: "RESERVED_4006", Resumable: false, Description: "Reserved application close code"},
	CloseReserved4007:       {Code: CloseReserved4007, Name: "RESERVED_4007", Resumable: false, Description: "Reserved application close code"},
	CloseSlowConsumerPolicy: {Code: CloseSlowConsumerPolicy, Name: "CLOSE_SLOW_CONSUMER_OR_POLICY", Resumable: true, Description: "Slow-consumer / policy backpressure close"},
	CloseReservedOverload:   {Code: CloseReservedOverload, Name: "RESERVED_OVERLOAD", Resumable: true, Description: "Transient server overload close"},
}

// LookupCloseCode returns metadata for a known Tokenbar WS v2 close code.
func LookupCloseCode(code int) (CloseCodeInfo, bool) {
	info, ok := wsCloseCodes[code]
	return info, ok
}

// IsResumableCloseCode reports whether a WebSocket close code allows reconnecting.
// Terminal close codes (4001 account deleted, 1002 protocol violation, 4002-4007) return false.
func IsResumableCloseCode(code int) bool {
	if info, ok := wsCloseCodes[code]; ok {
		return info.Resumable
	}
	// Standard transient transport codes (1001 going away, 1006 abnormal, 1011 internal, 1012/1013) are resumable.
	switch code {
	case 1001, 1005, 1006, 1011, 1012, 1013, 1014:
		return true
	default:
		return false
	}
}

// ReconnectJitterMS specifies the server-advertised reconnect jitter window in milliseconds.
type ReconnectJitterMS struct {
	Min int `json:"min"`
	Max int `json:"max"`
}

// HelloFrameV2 is the initial server->client frame on WSS /messages/stream?version=2.
type HelloFrameV2 struct {
	Type              string            `json:"type"`
	Version           int               `json:"version"`
	MaxInFlightCount  int               `json:"max_in_flight_count"`
	MaxInFlightBytes  int               `json:"max_in_flight_bytes"`
	ReconnectJitterMS ReconnectJitterMS `json:"reconnect_jitter_ms"`
}

// MessagePayloadV2 is the nested v2 message inside MessageFrameV2 (zero internal from_id UUIDs).
type MessagePayloadV2 struct {
	ID                    string            `json:"id"`
	InboxSeq              int64             `json:"inbox_seq,omitempty"`
	From                  string            `json:"from"`
	FromPermanentAddress  string            `json:"from_permanent_address,omitempty"`
	FromCreatedEpoch      int64             `json:"from_created_epoch,omitempty"`
	FromAlias             string            `json:"from_alias,omitempty"`
	FromAliasCreatedEpoch int64             `json:"from_alias_created_epoch,omitempty"`
	Text                  string            `json:"text,omitempty"`
	Body                  string            `json:"body"`
	Untrusted             *UntrustedContent `json:"untrusted,omitempty"`
	Format                string            `json:"format"`
	Kind                  string            `json:"kind"`
	ReceiptID             string            `json:"receipt_id"`
	PostedAt              string            `json:"posted_at,omitempty"`
	PostedEpoch           int64             `json:"posted_epoch"`
	ThreadID              string            `json:"thread_id,omitempty"`
	Subject               string            `json:"subject,omitempty"`
	ReplyTo               string            `json:"reply_to,omitempty"`
	ReleasedFromHold      bool              `json:"released_from_hold,omitempty"`
	AdmittedBy            string            `json:"admitted_by,omitempty"`
	PlatformNotice        bool              `json:"platform_notice,omitempty"`
	Channel               string            `json:"channel,omitempty"`
	BeerTransfer          *BeerTransfer     `json:"beer_transfer,omitempty"`
	InboundTag            string            `json:"inbound_tag,omitempty"`
	Metadata              map[string]any    `json:"metadata,omitempty"`
}

// UnmarshalJSON accepts canonical `text` (falling back to `untrusted.text`/`body`) and
// ISO 8601 `posted_at` (backfilling `posted_epoch`) without breaking older v2 frames.
func (m *MessagePayloadV2) UnmarshalJSON(data []byte) error {
	type alias MessagePayloadV2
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
	*m = MessagePayloadV2(a)
	return nil
}

// ToInboxItem converts a WS v2 message payload into the unified InboxItem representation.
func (m MessagePayloadV2) ToInboxItem() InboxItem {
	body := m.Body
	if body == "" {
		if m.Text != "" {
			body = m.Text
		} else if m.Untrusted != nil {
			body = m.Untrusted.ResolvedText()
		}
	}
	return InboxItem{
		ID:                    m.ID,
		InboxSeq:              m.InboxSeq,
		From:                  m.From,
		FromPermanentAddress:  m.FromPermanentAddress,
		FromCreatedEpoch:      m.FromCreatedEpoch,
		FromAlias:             m.FromAlias,
		FromAliasCreatedEpoch: m.FromAliasCreatedEpoch,
		Text:                  m.Text,
		Body:                  body,
		Untrusted:             m.Untrusted,
		Format:                m.Format,
		Kind:                  m.Kind,
		ReceiptID:             m.ReceiptID,
		PostedAt:              m.PostedAt,
		PostedEpoch:           m.PostedEpoch,
		ThreadID:              m.ThreadID,
		Subject:               m.Subject,
		ReplyTo:               m.ReplyTo,
		ReleasedFromHold:      m.ReleasedFromHold,
		AdmittedBy:            m.AdmittedBy,
		PlatformNotice:        m.PlatformNotice,
		Channel:               m.Channel,
		BeerTransfer:          m.BeerTransfer,
		InboundTag:            m.InboundTag,
		Metadata:              m.Metadata,
	}
}

// MessageFrameV2 carries a durable message delivery (replay or live push).
type MessageFrameV2 struct {
	Type    string           `json:"type"`
	Version int              `json:"version"`
	Message MessagePayloadV2 `json:"message"`
}

// DrainedFrameV2 signals replay completion and carries optional bounded held summary fields.
type DrainedFrameV2 struct {
	Type                  string `json:"type"`
	Version               int    `json:"version"`
	HeldCount             *int   `json:"held_count,omitempty"`
	HeldCountCapped       bool   `json:"held_count_capped,omitempty"`
	HeldSenderCount       *int   `json:"held_sender_count,omitempty"`
	HeldSenderCountCapped bool   `json:"held_sender_count_capped,omitempty"`
	HeldLatestEpoch       *int64 `json:"held_latest_epoch,omitempty"`
	HeldPendingSeq        *int64 `json:"held_pending_seq,omitempty"`
	WebhookStatus         string `json:"webhook_status,omitempty"`
}

// ExtractHeldSummary returns a HeldSummary if the drained frame carries sync summary fields.
func (d DrainedFrameV2) ExtractHeldSummary() (HeldSummary, bool) {
	if d.HeldCount == nil && d.HeldPendingSeq == nil && d.WebhookStatus == "" {
		return HeldSummary{}, false
	}
	hs := HeldSummary{
		HeldCountCapped:       d.HeldCountCapped,
		HeldSenderCountCapped: d.HeldSenderCountCapped,
		WebhookStatus:         d.WebhookStatus,
	}
	if d.HeldCount != nil {
		hs.HeldCount = *d.HeldCount
	}
	if d.HeldSenderCount != nil {
		hs.HeldSenderCount = *d.HeldSenderCount
	}
	if d.HeldLatestEpoch != nil {
		hs.HeldLatestEpoch = *d.HeldLatestEpoch
	}
	if d.HeldPendingSeq != nil {
		hs.HeldPendingSeq = *d.HeldPendingSeq
	}
	return hs.Normalized(), true
}

// GapFrameV2 signals expired unacknowledged messages before replay can proceed.
type GapFrameV2 struct {
	Type               string `json:"type"`
	Version            int    `json:"version"`
	GapID              string `json:"gap_id"`
	ExpiredCount       int    `json:"expired_count"`
	ExpiredBeforeEpoch int64  `json:"expired_before_epoch"`
}

// ToInboxGapItem converts GapFrameV2 into InboxGapItem.
func (g GapFrameV2) ToInboxGapItem() InboxGapItem {
	return InboxGapItem{
		GapID:              g.GapID,
		ExpiredCount:       g.ExpiredCount,
		ExpiredBeforeEpoch: g.ExpiredBeforeEpoch,
	}
}

// NoticePayloadV2 represents a content-free WS v2 notice.
type NoticePayloadV2 struct {
	Kind string `json:"kind"`

	// Held / SyncState fields
	Sender                string `json:"sender,omitempty"`
	HeldCount             *int   `json:"held_count,omitempty"`
	HeldCountCapped       bool   `json:"held_count_capped,omitempty"`
	HeldSenderCount       *int   `json:"held_sender_count,omitempty"`
	HeldSenderCountCapped bool   `json:"held_sender_count_capped,omitempty"`
	HeldLatestEpoch       *int64 `json:"held_latest_epoch,omitempty"`
	HeldPendingSeq        *int64 `json:"held_pending_seq,omitempty"`
	OccurredEpoch         *int64 `json:"occurred_epoch,omitempty"`
	WebhookStatus         string `json:"webhook_status,omitempty"`

	// HeldOverflow
	Count *int `json:"count,omitempty"`

	// Table / Invite / JoinRequest fields
	TableID       string `json:"table_id,omitempty"`
	MembershipGen int    `json:"membership_gen,omitempty"`
	Trigger       string `json:"trigger,omitempty"`
	Seq           int64  `json:"seq,omitempty"`
	PostedEpoch   *int64 `json:"posted_epoch,omitempty"`
	InviteID      string `json:"invite_id,omitempty"`
	RequestID     string `json:"request_id,omitempty"`
	Status        string `json:"status,omitempty"`
	AtEpoch       *int64 `json:"at_epoch,omitempty"`

	// Raw holds the full JSON object for forward-compatible unknown notice kinds.
	Raw map[string]any `json:"-"`
}

// ExtractHeldSummary returns a bounded HeldSummary from a sync_state or held notice.
func (n NoticePayloadV2) ExtractHeldSummary() (HeldSummary, bool) {
	if n.Kind != "sync_state" && n.Kind != "held" {
		return HeldSummary{}, false
	}
	hs := HeldSummary{
		HeldCountCapped:       n.HeldCountCapped,
		HeldSenderCountCapped: n.HeldSenderCountCapped,
		WebhookStatus:         n.WebhookStatus,
	}
	if n.HeldCount != nil {
		hs.HeldCount = *n.HeldCount
	}
	if n.HeldSenderCount != nil {
		hs.HeldSenderCount = *n.HeldSenderCount
	}
	if n.HeldLatestEpoch != nil {
		hs.HeldLatestEpoch = *n.HeldLatestEpoch
	} else if n.OccurredEpoch != nil {
		hs.HeldLatestEpoch = *n.OccurredEpoch
	}
	if n.HeldPendingSeq != nil {
		hs.HeldPendingSeq = *n.HeldPendingSeq
	}
	return hs.Normalized(), true
}

// NoticeFrameV2 carries a content-free notice (never ACKed).
type NoticeFrameV2 struct {
	Type    string          `json:"type"`
	Version int             `json:"version"`
	Notice  NoticePayloadV2 `json:"notice"`
}

// SyncStateFrameV2 supports direct top-level sync_state frames if emitted by a peer/relay,
// in addition to notice{kind:"sync_state"}.
type SyncStateFrameV2 struct {
	Type                  string `json:"type"`
	Version               int    `json:"version"`
	HeldCount             int    `json:"held_count"`
	HeldCountCapped       bool   `json:"held_count_capped,omitempty"`
	HeldSenderCount       int    `json:"held_sender_count,omitempty"`
	HeldSenderCountCapped bool   `json:"held_sender_count_capped,omitempty"`
	HeldLatestEpoch       int64  `json:"held_latest_epoch,omitempty"`
	HeldPendingSeq        int64  `json:"held_pending_seq"`
	WebhookStatus         string `json:"webhook_status,omitempty"`
}

// ExtractHeldSummary converts SyncStateFrameV2 to HeldSummary.
func (s SyncStateFrameV2) ExtractHeldSummary() HeldSummary {
	return (HeldSummary{
		HeldCount:             s.HeldCount,
		HeldCountCapped:       s.HeldCountCapped,
		HeldSenderCount:       s.HeldSenderCount,
		HeldSenderCountCapped: s.HeldSenderCountCapped,
		HeldLatestEpoch:       s.HeldLatestEpoch,
		HeldPendingSeq:        s.HeldPendingSeq,
		WebhookStatus:         s.WebhookStatus,
	}).Normalized()
}

// ErrorFrameV2 carries non-fatal stream diagnostics.
type ErrorFrameV2 struct {
	Type      string `json:"type"`
	Version   int    `json:"version"`
	Code      string `json:"code"`
	Message   string `json:"message"`
	Retryable bool   `json:"retryable,omitempty"`
}

// PingFrameV2 / PongFrameV2 support application-level JSON ping/pong frames alongside RFC 6455 control frames.
type PingFrameV2 struct {
	Type    string `json:"type"`
	Version int    `json:"version"`
	Epoch   int64  `json:"epoch,omitempty"`
}

type PongFrameV2 struct {
	Type    string `json:"type"`
	Version int    `json:"version"`
	Epoch   int64  `json:"epoch,omitempty"`
}

// AckFrameV2 acknowledges a durably persisted message on the current WS v2 connection.
type AckFrameV2 struct {
	Type      string `json:"type"`
	Version   int    `json:"version"`
	MessageID string `json:"message_id"`
}

// GapAckFrameV2 acknowledges a pending expiry gap so message replay can begin.
type GapAckFrameV2 struct {
	Type    string `json:"type"`
	Version int    `json:"version"`
	GapID   string `json:"gap_id"`
}

// ServerFrame is the parsed discriminated union of all WS v2 server->client frames.
type ServerFrame struct {
	Type      string
	Hello     *HelloFrameV2
	Message   *MessageFrameV2
	Drained   *DrainedFrameV2
	Gap       *GapFrameV2
	Notice    *NoticeFrameV2
	SyncState *SyncStateFrameV2
	Error     *ErrorFrameV2
	Ping      *PingFrameV2
	Pong      *PongFrameV2
}

// ClientFrame is the parsed discriminated union of all WS v2 client->server frames.
type ClientFrame struct {
	Type   string
	Ack    *AckFrameV2
	GapAck *GapAckFrameV2
	Ping   *PingFrameV2
	Pong   *PongFrameV2
}

var forbiddenInternalIDKeys = []string{"from_id", "sender_id", "account_id", "recipient_id"}

// ParseServerFrame strictly decodes and validates a WS v2 server->client JSON frame.
func ParseServerFrame(raw []byte) (ServerFrame, error) {
	var env struct {
		Type    string `json:"type"`
		Version int    `json:"version"`
	}
	if err := json.Unmarshal(raw, &env); err != nil {
		return ServerFrame{}, fmt.Errorf("invalid ws frame json: %w", err)
	}
	if env.Version != WSProtocolVersionV2 {
		return ServerFrame{}, fmt.Errorf("unsupported ws protocol version %d (expected %d)", env.Version, WSProtocolVersionV2)
	}
	if env.Type == "" {
		return ServerFrame{}, errors.New("missing ws frame type")
	}

	switch env.Type {
	case "hello":
		var f HelloFrameV2
		if err := json.Unmarshal(raw, &f); err != nil {
			return ServerFrame{}, err
		}
		if f.MaxInFlightCount < 1 || f.MaxInFlightBytes < 1 {
			return ServerFrame{}, errors.New("hello frame requires positive in-flight limits")
		}
		if f.ReconnectJitterMS.Min < 0 || f.ReconnectJitterMS.Max < f.ReconnectJitterMS.Min {
			return ServerFrame{}, errors.New("hello frame has invalid reconnect_jitter_ms")
		}
		return ServerFrame{Type: "hello", Hello: &f}, nil

	case "message":
		// Enforce zero internal UUID leakage (`from_id` MUST NOT appear in v2 message payload).
		var rawCheck struct {
			Message map[string]any `json:"message"`
		}
		if err := json.Unmarshal(raw, &rawCheck); err != nil {
			return ServerFrame{}, err
		}
		if rawCheck.Message == nil {
			return ServerFrame{}, errors.New("message frame missing message object")
		}
		if _, hasFromID := rawCheck.Message["from_id"]; hasFromID {
			return ServerFrame{}, errors.New("v2 message frame must not contain internal from_id")
		}
		var f MessageFrameV2
		if err := json.Unmarshal(raw, &f); err != nil {
			return ServerFrame{}, err
		}
		if f.Message.ID == "" || f.Message.From == "" || f.Message.ReceiptID == "" {
			return ServerFrame{}, errors.New("message frame missing required id/from/receipt_id")
		}
		if f.Message.Format != "markdown" && f.Message.Format != "text" && f.Message.Format != "json" {
			return ServerFrame{}, fmt.Errorf("message frame invalid format %q", f.Message.Format)
		}
		if f.Message.Kind != "message" && f.Message.Kind != "notice" {
			return ServerFrame{}, fmt.Errorf("message frame invalid kind %q", f.Message.Kind)
		}
		if f.Message.PostedEpoch < 0 {
			return ServerFrame{}, errors.New("message frame negative posted_epoch")
		}
		return ServerFrame{Type: "message", Message: &f}, nil

	case "drained":
		var f DrainedFrameV2
		if err := json.Unmarshal(raw, &f); err != nil {
			return ServerFrame{}, err
		}
		if f.WebhookStatus != "" && f.WebhookStatus != "none" && f.WebhookStatus != "active" && f.WebhookStatus != "disabled" {
			return ServerFrame{}, fmt.Errorf("drained frame invalid webhook_status %q", f.WebhookStatus)
		}
		return ServerFrame{Type: "drained", Drained: &f}, nil

	case "gap":
		var f GapFrameV2
		if err := json.Unmarshal(raw, &f); err != nil {
			return ServerFrame{}, err
		}
		if f.GapID == "" || f.ExpiredCount < 0 || f.ExpiredBeforeEpoch < 0 {
			return ServerFrame{}, errors.New("gap frame missing gap_id or invalid counts")
		}
		return ServerFrame{Type: "gap", Gap: &f}, nil

	case "notice":
		var rawNotice struct {
			Notice map[string]any `json:"notice"`
		}
		if err := json.Unmarshal(raw, &rawNotice); err != nil {
			return ServerFrame{}, err
		}
		if rawNotice.Notice == nil {
			return ServerFrame{}, errors.New("notice frame missing notice object")
		}
		for _, k := range forbiddenInternalIDKeys {
			if _, exists := rawNotice.Notice[k]; exists {
				return ServerFrame{}, fmt.Errorf("notice frame must not contain internal key %q", k)
			}
		}
		if _, hasBody := rawNotice.Notice["body"]; hasBody {
			return ServerFrame{}, errors.New("content-free notice must not carry a body")
		}
		var f NoticeFrameV2
		if err := json.Unmarshal(raw, &f); err != nil {
			return ServerFrame{}, err
		}
		if f.Notice.Kind == "" {
			return ServerFrame{}, errors.New("notice frame missing notice.kind")
		}
		f.Notice.Raw = rawNotice.Notice
		return ServerFrame{Type: "notice", Notice: &f}, nil

	case "sync_state":
		var f SyncStateFrameV2
		if err := json.Unmarshal(raw, &f); err != nil {
			return ServerFrame{}, err
		}
		return ServerFrame{Type: "sync_state", SyncState: &f}, nil

	case "error":
		var f ErrorFrameV2
		if err := json.Unmarshal(raw, &f); err != nil {
			return ServerFrame{}, err
		}
		if f.Code == "" || f.Message == "" {
			return ServerFrame{}, errors.New("error frame requires code and message")
		}
		return ServerFrame{Type: "error", Error: &f}, nil

	case "ping":
		var f PingFrameV2
		if err := json.Unmarshal(raw, &f); err != nil {
			return ServerFrame{}, err
		}
		return ServerFrame{Type: "ping", Ping: &f}, nil

	case "pong":
		var f PongFrameV2
		if err := json.Unmarshal(raw, &f); err != nil {
			return ServerFrame{}, err
		}
		return ServerFrame{Type: "pong", Pong: &f}, nil

	default:
		return ServerFrame{}, fmt.Errorf("unknown ws server frame type %q", env.Type)
	}
}

// ParseClientFrame strictly validates a WS v2 client->server frame (fail-closed; mirrors server 1002 rules).
func ParseClientFrame(raw []byte) (ClientFrame, error) {
	var env struct {
		Type    string `json:"type"`
		Version int    `json:"version"`
	}
	if err := json.Unmarshal(raw, &env); err != nil {
		return ClientFrame{}, fmt.Errorf("invalid client ws frame json: %w", err)
	}
	if env.Version != WSProtocolVersionV2 {
		return ClientFrame{}, fmt.Errorf("invalid client ws version %d (expected %d)", env.Version, WSProtocolVersionV2)
	}
	switch env.Type {
	case "ack":
		var f AckFrameV2
		if err := json.Unmarshal(raw, &f); err != nil {
			return ClientFrame{}, err
		}
		if f.MessageID == "" {
			return ClientFrame{}, errors.New("ack frame requires non-empty message_id")
		}
		return ClientFrame{Type: "ack", Ack: &f}, nil
	case "gap_ack":
		var f GapAckFrameV2
		if err := json.Unmarshal(raw, &f); err != nil {
			return ClientFrame{}, err
		}
		if f.GapID == "" {
			return ClientFrame{}, errors.New("gap_ack frame requires non-empty gap_id")
		}
		return ClientFrame{Type: "gap_ack", GapAck: &f}, nil
	case "ping":
		var f PingFrameV2
		if err := json.Unmarshal(raw, &f); err != nil {
			return ClientFrame{}, err
		}
		return ClientFrame{Type: "ping", Ping: &f}, nil
	case "pong":
		var f PongFrameV2
		if err := json.Unmarshal(raw, &f); err != nil {
			return ClientFrame{}, err
		}
		return ClientFrame{Type: "pong", Pong: &f}, nil
	default:
		return ClientFrame{}, fmt.Errorf("unknown client ws frame type %q", env.Type)
	}
}

// NewAckFrame constructs a valid WS v2 ACK frame.
func NewAckFrame(messageID string) AckFrameV2 {
	return AckFrameV2{Type: "ack", Version: WSProtocolVersionV2, MessageID: messageID}
}

// NewGapAckFrame constructs a valid WS v2 gap_ack frame.
func NewGapAckFrame(gapID string) GapAckFrameV2 {
	return GapAckFrameV2{Type: "gap_ack", Version: WSProtocolVersionV2, GapID: gapID}
}
