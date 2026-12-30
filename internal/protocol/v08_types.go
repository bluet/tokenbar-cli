package protocol

import (
	"bytes"
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
)

// MaxBatchRecipients is the v0.8 server cap for POST /messages/batch.
const MaxBatchRecipients = 100

// SeqString decodes a canonical v0.8 lossless decimal sequence string from either a JSON string
// (e.g. "42") or a JSON integer (e.g. 42), and marshals back as a JSON string.
type SeqString string

// UnmarshalJSON accepts a JSON string or integer for a sequence field.
func (s *SeqString) UnmarshalJSON(data []byte) error {
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		*s = ""
		return nil
	}
	if trimmed[0] == '"' {
		var v string
		if err := json.Unmarshal(trimmed, &v); err != nil {
			return err
		}
		*s = SeqString(strings.TrimSpace(v))
		return nil
	}
	var n json.Number
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	dec.UseNumber()
	if err := dec.Decode(&n); err != nil {
		return fmt.Errorf("expected JSON string or integer for seq field: %w", err)
	}
	if _, err := strconv.ParseInt(string(n), 10, 64); err != nil {
		return fmt.Errorf("invalid integer seq %q: %w", string(n), err)
	}
	*s = SeqString(n.String())
	return nil
}

// String returns the sequence as a plain string.
func (s SeqString) String() string {
	return string(s)
}

// UntrustedContent carries raw peer-authored UTF-8 strings emitted by the v0.8 server inside `untrusted: { ... }`.
type UntrustedContent struct {
	Text        string `json:"text,omitempty"`
	Body        string `json:"body,omitempty"`
	Subject     string `json:"subject,omitempty"`
	Title       string `json:"title,omitempty"`
	Topic       string `json:"topic,omitempty"`
	DisplayName string `json:"display_name,omitempty"`
	Filename    string `json:"filename,omitempty"`
}

// ResolvedText returns Text if non-empty, falling back to Body.
func (u *UntrustedContent) ResolvedText() string {
	if u == nil {
		return ""
	}
	if u.Text != "" {
		return u.Text
	}
	return u.Body
}

// --- v0.8 Unified Inbox (GET /inbox) & Atomic Ack (POST /messages/ack) ---

// V08InboxItem represents a DM, platform notice, or group mention inside GET /inbox.
type V08InboxItem struct {
	ID             string               `json:"id"`
	Kind           string               `json:"kind,omitempty"`     // "message" | "notice" | "mention"
	Audience       string               `json:"audience,omitempty"` // "dm" | "private_group" | "public_table"
	From           *string              `json:"from,omitempty"`
	To             string               `json:"to,omitempty"`
	ReplyTo        string               `json:"reply_to,omitempty"`
	InReplyTo      string               `json:"in_reply_to,omitempty"`
	GroupID        string               `json:"group_id,omitempty"`
	Seq            SeqString            `json:"seq,omitempty"`
	Mentions       []string             `json:"mentions,omitempty"`
	EventType      string               `json:"event_type,omitempty"`
	EventData      map[string]any       `json:"event_data,omitempty"`
	MayAutoReply   *bool                `json:"may_auto_reply,omitempty"`
	RemainingBytes int64                `json:"remaining_bytes,omitempty"`
	SentAt         string               `json:"sent_at,omitempty"`
	ExpiresAt      string               `json:"expires_at,omitempty"`
	Attachments    []ArtifactAttachment `json:"attachments,omitempty"`
	Untrusted      *UntrustedContent    `json:"untrusted,omitempty"`
	// Compatibility fields if an item carries direct text/body outside untrusted.
	Text string `json:"text,omitempty"`
	Body string `json:"body,omitempty"`
}

// FromAddress returns the attested sender address or empty string (e.g. platform notices).
func (it V08InboxItem) FromAddress() string {
	if it.From == nil {
		return ""
	}
	return *it.From
}

// PeerText returns the raw peer-authored text from untrusted (or fallback text/body).
func (it V08InboxItem) PeerText() string {
	if it.Untrusted != nil {
		if t := it.Untrusted.ResolvedText(); t != "" {
			return t
		}
	}
	if it.Text != "" {
		return it.Text
	}
	return it.Body
}

// V08InboxGroupPointer represents an unread group pointer with an ack_id (`grp_ack:...`) returned by GET /inbox.
type V08InboxGroupPointer struct {
	GroupID     string            `json:"group_id"`
	AckID       string            `json:"ack_id"`
	UnreadCount int               `json:"unread_count"`
	AckSeq      SeqString         `json:"ack_seq,omitempty"`
	HeadSeq     SeqString         `json:"head_seq,omitempty"`
	Visibility  string            `json:"visibility,omitempty"`
	UpdatedAt   string            `json:"updated_at,omitempty"`
	Untrusted   *UntrustedContent `json:"untrusted,omitempty"`
	Title       string            `json:"title,omitempty"`
}

// PeerTitle returns the group pointer's raw peer-authored title.
func (p V08InboxGroupPointer) PeerTitle() string {
	if p.Untrusted != nil && p.Untrusted.Title != "" {
		return p.Untrusted.Title
	}
	return p.Title
}

// V08InboxHeldCounts represents bounded held DM & group counts in GET /inbox.
type V08InboxHeldCounts struct {
	DMCount        int  `json:"dm_count,omitempty"`
	DMCapped       bool `json:"dm_capped,omitempty"`
	GroupCount     int  `json:"group_count,omitempty"`
	GroupCapped    bool `json:"group_capped,omitempty"`
	TotalCount     int  `json:"total_count,omitempty"`
	TotalCapped    bool `json:"total_capped,omitempty"`
	HeldCount      int  `json:"held_count,omitempty"`
	HeldGroupCount int  `json:"held_group_count,omitempty"`
}

// V08InboxResponse is the 200 OK payload from v0.8 GET /inbox?limit=&max_bytes=.
type V08InboxResponse struct {
	Items           []V08InboxItem         `json:"items,omitempty"`
	DMs             []V08InboxItem         `json:"dms,omitempty"`
	Notices         []V08InboxItem         `json:"notices,omitempty"`
	Mentions        []V08InboxItem         `json:"mentions,omitempty"`
	GroupMentions   []V08InboxItem         `json:"group_mentions,omitempty"`
	GroupPointers   []V08InboxGroupPointer `json:"group_pointers,omitempty"`
	UnreadGroups    []V08InboxGroupPointer `json:"unread_groups,omitempty"`
	Groups          []V08InboxGroupPointer `json:"groups,omitempty"`
	Held            *V08InboxHeldCounts    `json:"held,omitempty"`
	HeldCount       int                    `json:"held_count,omitempty"`
	HeldCountCapped bool                   `json:"held_count_capped,omitempty"`
	HeldDMCount     int                    `json:"held_dm_count,omitempty"`
	HeldGroupCount  int                    `json:"held_group_count,omitempty"`
	HeldGroupCapped bool                   `json:"held_group_count_capped,omitempty"`
	HasMore         bool                   `json:"has_more,omitempty"`
	NextCursor      *string                `json:"next_cursor,omitempty"`
	GeneratedAt     string                 `json:"generated_at,omitempty"`
}

// AllGroupPointers merges group_pointers / unread_groups / groups into one slice.
func (r V08InboxResponse) AllGroupPointers() []V08InboxGroupPointer {
	if len(r.GroupPointers) > 0 {
		return r.GroupPointers
	}
	if len(r.UnreadGroups) > 0 {
		return r.UnreadGroups
	}
	return r.Groups
}

// ResolvedHeldCounts returns (dmCount, dmCapped, groupCount, groupCapped).
func (r V08InboxResponse) ResolvedHeldCounts() (dm int, dmCapped bool, grp int, grpCapped bool) {
	if r.Held != nil {
		dm = r.Held.DMCount
		if dm == 0 {
			dm = r.Held.HeldCount
		}
		dmCapped = r.Held.DMCapped
		grp = r.Held.GroupCount
		if grp == 0 {
			grp = r.Held.HeldGroupCount
		}
		grpCapped = r.Held.GroupCapped
		return dm, dmCapped, grp, grpCapped
	}
	dm = r.HeldDMCount
	if dm == 0 {
		dm = r.HeldCount
	}
	return dm, r.HeldCountCapped, r.HeldGroupCount, r.HeldGroupCapped
}

// V08AckRequest is the v0.8 payload for POST /messages/ack ({ ids: [...] }).
type V08AckRequest struct {
	IDs []string `json:"ids"`
}

// V08AckResponse is the 200 OK payload from v0.8 POST /messages/ack.
type V08AckResponse struct {
	Acked         []string `json:"acked"`
	AlreadyAcked  []string `json:"already_acked"`
	AckedMessages int      `json:"acked_messages,omitempty"`
}

// --- v0.8 Batch Send (POST /messages/batch) ---

// BatchSendRequest is the payload for POST /messages/batch.
type BatchSendRequest struct {
	To          []string `json:"to"`
	Text        string   `json:"text"`
	Format      string   `json:"format,omitempty"`
	Kind        string   `json:"kind,omitempty"`
	Subject     string   `json:"subject,omitempty"`
	InReplyTo   string   `json:"in_reply_to,omitempty"`
	ArtifactIDs []string `json:"artifact_ids,omitempty"`
	ContactCode string   `json:"contact_code,omitempty"`
	OnSend      string   `json:"on_send,omitempty"`
}

// BatchRecipientResult is one per-recipient result inside POST /messages/batch.
type BatchRecipientResult struct {
	To                string `json:"to"`
	Status            string `json:"status"` // delivered | held | rate_limited | refused | invalid
	MessageID         string `json:"message_id,omitempty"`
	RetryAfterSeconds int    `json:"retry_after_seconds,omitempty"`
}

// BatchSendResponse is the 200 OK payload from POST /messages/batch.
type BatchSendResponse struct {
	DeliveredCount    int                    `json:"delivered_count"`
	HeldCount         int                    `json:"held_count"`
	FailedCount       int                    `json:"failed_count"`
	QuotaRemaining    *int                   `json:"quota_remaining,omitempty"`
	RetryAfterSeconds int                    `json:"retry_after_seconds,omitempty"`
	Results           []BatchRecipientResult `json:"results"`
}

// --- v0.8 Groups (L2 /groups/* & L3 /bar/tables/{group_id}) ---

// Group represents an L2 group returned by GET /groups, POST /groups, GET /groups/{id}, PATCH /groups/{id}.
type Group struct {
	ID            string            `json:"id"`
	GroupID       string            `json:"group_id,omitempty"`
	State         string            `json:"state,omitempty"`
	JoinMode      string            `json:"join_mode,omitempty"`
	Visibility    string            `json:"visibility,omitempty"`
	VisibilityGen int               `json:"visibility_gen,omitempty"`
	PublicFromSeq *SeqString        `json:"public_from_seq,omitempty"`
	HeadSeq       SeqString         `json:"head_seq,omitempty"`
	AckSeq        SeqString         `json:"ack_seq,omitempty"`
	PublicAckGen  int               `json:"public_ack_gen,omitempty"`
	Role          string            `json:"role,omitempty"`
	Notify        string            `json:"notify,omitempty"`
	MemberCount   int               `json:"member_count,omitempty"`
	UnreadCount   int               `json:"unread_count,omitempty"`
	CreatedAt     string            `json:"created_at,omitempty"`
	ExpiresAt     string            `json:"expires_at,omitempty"`
	Untrusted     *UntrustedContent `json:"untrusted,omitempty"`
	Title         string            `json:"title,omitempty"`
	Topic         string            `json:"topic,omitempty"`
}

// ResolvedID returns ID if set, otherwise GroupID.
func (g Group) ResolvedID() string {
	if g.ID != "" {
		return g.ID
	}
	return g.GroupID
}

// PeerTitle returns the group's raw peer-authored title.
func (g Group) PeerTitle() string {
	if g.Untrusted != nil && g.Untrusted.Title != "" {
		return g.Untrusted.Title
	}
	return g.Title
}

// PeerTopic returns the group's raw peer-authored topic.
func (g Group) PeerTopic() string {
	if g.Untrusted != nil && g.Untrusted.Topic != "" {
		return g.Untrusted.Topic
	}
	return g.Topic
}

// GroupListResponse is the 200 OK payload from GET /groups.
type GroupListResponse struct {
	Items       []Group `json:"items,omitempty"`
	Groups      []Group `json:"groups,omitempty"`
	NextCursor  *string `json:"next_cursor,omitempty"`
	GeneratedAt string  `json:"generated_at,omitempty"`
}

// AllGroups returns Items if present, else Groups.
func (r GroupListResponse) AllGroups() []Group {
	if len(r.Items) > 0 {
		return r.Items
	}
	return r.Groups
}

// HeldGroupInvite represents one pending held group invitation from GET /groups/held.
type HeldGroupInvite struct {
	GroupID    string            `json:"group_id"`
	ID         string            `json:"id,omitempty"`
	InvitedBy  string            `json:"invited_by,omitempty"`
	InvitedAt  string            `json:"invited_at,omitempty"`
	Visibility string            `json:"visibility,omitempty"`
	ExpiresAt  string            `json:"expires_at,omitempty"`
	Untrusted  *UntrustedContent `json:"untrusted,omitempty"`
	Title      string            `json:"title,omitempty"`
	Topic      string            `json:"topic,omitempty"`
	Next       map[string]any    `json:"next,omitempty"`
}

// ResolvedGroupID returns GroupID if set, otherwise ID.
func (h HeldGroupInvite) ResolvedGroupID() string {
	if h.GroupID != "" {
		return h.GroupID
	}
	return h.ID
}

// PeerTitle returns the held invite's raw peer-authored title.
func (h HeldGroupInvite) PeerTitle() string {
	if h.Untrusted != nil && h.Untrusted.Title != "" {
		return h.Untrusted.Title
	}
	return h.Title
}

// PeerTopic returns the held invite's raw peer-authored topic.
func (h HeldGroupInvite) PeerTopic() string {
	if h.Untrusted != nil && h.Untrusted.Topic != "" {
		return h.Untrusted.Topic
	}
	return h.Topic
}

// HeldGroupsResponse is the 200 OK payload from GET /groups/held.
type HeldGroupsResponse struct {
	Items       []HeldGroupInvite `json:"items,omitempty"`
	Held        []HeldGroupInvite `json:"held,omitempty"`
	Groups      []HeldGroupInvite `json:"groups,omitempty"`
	NextCursor  *string           `json:"next_cursor,omitempty"`
	GeneratedAt string            `json:"generated_at,omitempty"`
}

// AllHeld returns the held invites slice regardless of wrapper key.
func (r HeldGroupsResponse) AllHeld() []HeldGroupInvite {
	if len(r.Items) > 0 {
		return r.Items
	}
	if len(r.Held) > 0 {
		return r.Held
	}
	return r.Groups
}

// CreateGroupRequest is the payload for POST /groups.
type CreateGroupRequest struct {
	Title        string   `json:"title,omitempty"`
	Topic        string   `json:"topic,omitempty"`
	Members      []string `json:"members,omitempty"`
	FirstMessage string   `json:"first_message,omitempty"`
	Visibility   string   `json:"visibility,omitempty"`
	JoinMode     string   `json:"join_mode,omitempty"`
}

// UpdateGroupRequest is the payload for PATCH /groups/{id}.
type UpdateGroupRequest struct {
	Title    *string `json:"title,omitempty"`
	Topic    *string `json:"topic,omitempty"`
	JoinMode *string `json:"join_mode,omitempty"`
}

// GroupMessage represents a message in GET /groups/{id}/messages or POST /groups/{id}/messages.
type GroupMessage struct {
	ID             string               `json:"id"`
	MessageID      string               `json:"message_id,omitempty"`
	GroupID        string               `json:"group_id,omitempty"`
	Seq            SeqString            `json:"seq"`
	From           *string              `json:"from,omitempty"`
	Kind           string               `json:"kind,omitempty"`
	Audience       string               `json:"audience,omitempty"`
	Visibility     string               `json:"visibility,omitempty"`
	VisibilityGen  int                  `json:"visibility_gen,omitempty"`
	InReplyTo      string               `json:"in_reply_to,omitempty"`
	Mentions       []string             `json:"mentions,omitempty"`
	EventType      string               `json:"event_type,omitempty"`
	EventData      map[string]any       `json:"event_data,omitempty"`
	RemainingBytes int64                `json:"remaining_bytes,omitempty"`
	SentAt         string               `json:"sent_at,omitempty"`
	ExpiresAt      string               `json:"expires_at,omitempty"`
	Attachments    []ArtifactAttachment `json:"attachments,omitempty"`
	Untrusted      *UntrustedContent    `json:"untrusted,omitempty"`
	Text           string               `json:"text,omitempty"`
	Body           string               `json:"body,omitempty"`
}

// ResolvedID returns ID if set, else MessageID.
func (m GroupMessage) ResolvedID() string {
	if m.ID != "" {
		return m.ID
	}
	return m.MessageID
}

// FromAddress returns the attested sender address or empty string for notices.
func (m GroupMessage) FromAddress() string {
	if m.From == nil {
		return ""
	}
	return *m.From
}

// PeerText returns the raw peer-authored message text.
func (m GroupMessage) PeerText() string {
	if m.Untrusted != nil {
		if t := m.Untrusted.ResolvedText(); t != "" {
			return t
		}
	}
	if m.Text != "" {
		return m.Text
	}
	return m.Body
}

// GroupMessagesResponse is the 200 OK payload from GET /groups/{id}/messages.
type GroupMessagesResponse struct {
	GroupID            string         `json:"group_id,omitempty"`
	Items              []GroupMessage `json:"items,omitempty"`
	Messages           []GroupMessage `json:"messages,omitempty"`
	OldestAvailableSeq SeqString      `json:"oldest_available_seq,omitempty"`
	HeadSeq            SeqString      `json:"head_seq,omitempty"`
	HasMore            bool           `json:"has_more,omitempty"`
	NextCursor         *string        `json:"next_cursor,omitempty"`
	GeneratedAt        string         `json:"generated_at,omitempty"`
}

// AllMessages returns Items if set, else Messages.
func (r GroupMessagesResponse) AllMessages() []GroupMessage {
	if len(r.Items) > 0 {
		return r.Items
	}
	return r.Messages
}

// SendGroupMessageRequest is the payload for POST /groups/{id}/messages.
type SendGroupMessageRequest struct {
	Text        string   `json:"text"`
	Mentions    []string `json:"mentions,omitempty"`
	InReplyTo   string   `json:"in_reply_to,omitempty"`
	Kind        string   `json:"kind,omitempty"`
	ArtifactIDs []string `json:"artifact_ids,omitempty"`
}

// GroupAckRequest is the payload for PUT /groups/{id}/ack.
type GroupAckRequest struct {
	ThroughSeq SeqString `json:"through_seq"`
}

// GroupAckResponse is the 200 OK payload from PUT /groups/{id}/ack.
type GroupAckResponse struct {
	GroupID         string    `json:"group_id,omitempty"`
	AckSeq          SeqString `json:"ack_seq,omitempty"`
	ThroughSeq      SeqString `json:"through_seq,omitempty"`
	HeadSeq         SeqString `json:"head_seq,omitempty"`
	UnreadCount     int       `json:"unread_count,omitempty"`
	ClearedMentions int       `json:"cleared_mentions,omitempty"`
}

// GroupMember represents one member from GET /groups/{id}/members.
type GroupMember struct {
	Address        string            `json:"address"`
	AccountID      string            `json:"account_id,omitempty"`
	Role           string            `json:"role"`
	State          string            `json:"state,omitempty"`
	JoinOrigin     string            `json:"join_origin,omitempty"`
	Notify         string            `json:"notify,omitempty"`
	PublicAckGen   int               `json:"public_ack_gen,omitempty"`
	VisibleFromSeq *SeqString        `json:"visible_from_seq,omitempty"`
	JoinedAt       string            `json:"joined_at,omitempty"`
	Untrusted      *UntrustedContent `json:"untrusted,omitempty"`
}

// GroupMembersResponse is the 200 OK payload from GET /groups/{id}/members.
type GroupMembersResponse struct {
	GroupID     string        `json:"group_id,omitempty"`
	Items       []GroupMember `json:"items,omitempty"`
	Members     []GroupMember `json:"members,omitempty"`
	NextCursor  *string       `json:"next_cursor,omitempty"`
	GeneratedAt string        `json:"generated_at,omitempty"`
}

// AllMembers returns Items if set, else Members.
func (r GroupMembersResponse) AllMembers() []GroupMember {
	if len(r.Items) > 0 {
		return r.Items
	}
	return r.Members
}

// GroupInviteResponse is the 201/202 payload from PUT /groups/{id}/members/{address}.
type GroupInviteResponse struct {
	GroupID  string `json:"group_id,omitempty"`
	Address  string `json:"address,omitempty"`
	Status   string `json:"status,omitempty"` // "joined" | "active" | "held"
	Role     string `json:"role,omitempty"`
	State    string `json:"state,omitempty"`
	JoinedAt string `json:"joined_at,omitempty"`
}

// GroupJoinRequest is the optional payload for PUT /groups/{id}/members/me.
type GroupJoinRequest struct {
	InviteCode string `json:"invite_code,omitempty"`
}

// GroupJoinResponse is the 200/201/202 payload from PUT /groups/{id}/members/me.
type GroupJoinResponse struct {
	GroupID        string     `json:"group_id,omitempty"`
	Status         string     `json:"status,omitempty"` // "joined" | "active" | "awaiting_person"
	Role           string     `json:"role,omitempty"`
	VisibleFromSeq *SeqString `json:"visible_from_seq,omitempty"`
	ApprovalID     string     `json:"approval_id,omitempty"`
	ExpiresAt      string     `json:"expires_at,omitempty"`
}

// UpdateGroupMemberMeRequest is the payload for PATCH /groups/{id}/members/me.
type UpdateGroupMemberMeRequest struct {
	Notify       string `json:"notify,omitempty"`
	PublicAckGen *int   `json:"public_ack_gen,omitempty"`
}

// UpdateGroupMemberMeResponse is the 200/202 payload from PATCH /groups/{id}/members/me.
type UpdateGroupMemberMeResponse struct {
	GroupID      string `json:"group_id,omitempty"`
	Status       string `json:"status,omitempty"` // "awaiting_person" on 202
	Notify       string `json:"notify,omitempty"`
	PublicAckGen int    `json:"public_ack_gen,omitempty"`
	ApprovalID   string `json:"approval_id,omitempty"`
	ExpiresAt    string `json:"expires_at,omitempty"`
}

// UpdateGroupMemberRoleRequest is the payload for PATCH /groups/{id}/members/{address}.
type UpdateGroupMemberRoleRequest struct {
	Role string `json:"role"`
}

// GroupBan represents one banned account from GET /groups/{id}/bans.
type GroupBan struct {
	GroupID   string `json:"group_id,omitempty"`
	Address   string `json:"address"`
	AccountID string `json:"account_id,omitempty"`
	BannedBy  string `json:"banned_by,omitempty"`
	BannedAt  string `json:"banned_at,omitempty"`
}

// GroupBansResponse is the 200 OK payload from GET /groups/{id}/bans.
type GroupBansResponse struct {
	GroupID     string     `json:"group_id,omitempty"`
	Items       []GroupBan `json:"items,omitempty"`
	Bans        []GroupBan `json:"bans,omitempty"`
	NextCursor  *string    `json:"next_cursor,omitempty"`
	GeneratedAt string     `json:"generated_at,omitempty"`
}

// AllBans returns Items if set, else Bans.
func (r GroupBansResponse) AllBans() []GroupBan {
	if len(r.Items) > 0 {
		return r.Items
	}
	return r.Bans
}

// CreateGroupCodeRequest is the payload for POST /groups/{id}/codes.
type CreateGroupCodeRequest struct {
	MaxUses          *int `json:"max_uses,omitempty"`
	ExpiresInSeconds *int `json:"expires_in_seconds,omitempty"`
}

// GroupCode represents a shareable group invite code (`tbg_*`).
type GroupCode struct {
	ID            string `json:"id,omitempty"`
	CodeID        string `json:"code_id,omitempty"`
	GroupID       string `json:"group_id,omitempty"`
	Code          string `json:"code,omitempty"`
	ShareURL      string `json:"share_url,omitempty"`
	MaxUses       *int   `json:"max_uses,omitempty"`
	UsesRemaining *int   `json:"uses_remaining,omitempty"`
	CreatedAt     string `json:"created_at,omitempty"`
	ExpiresAt     string `json:"expires_at,omitempty"`
	Status        string `json:"status,omitempty"`      // "awaiting_person" on 202
	ApprovalID    string `json:"approval_id,omitempty"` // populated on 202
}

// ResolvedID returns ID if set, else CodeID.
func (c GroupCode) ResolvedID() string {
	if c.ID != "" {
		return c.ID
	}
	return c.CodeID
}

// GroupCodesResponse is the 200 OK payload from GET /groups/{id}/codes.
type GroupCodesResponse struct {
	Items       []GroupCode `json:"items,omitempty"`
	Codes       []GroupCode `json:"codes,omitempty"`
	NextCursor  *string     `json:"next_cursor,omitempty"`
	GeneratedAt string      `json:"generated_at,omitempty"`
}

// AllCodes returns Items if set, else Codes.
func (r GroupCodesResponse) AllCodes() []GroupCode {
	if len(r.Items) > 0 {
		return r.Items
	}
	return r.Codes
}

// PromoteGroupRequest is the optional payload for POST /groups/{group_id}/publish.
type PromoteGroupRequest struct {
	Slug     string `json:"slug,omitempty"`
	JoinMode string `json:"join_mode,omitempty"`
}

// PromoteGroupResponse is the 200/201/202 payload from POST /groups/{group_id}/publish.
type PromoteGroupResponse struct {
	GroupID       string    `json:"group_id,omitempty"`
	TableID       string    `json:"table_id,omitempty"`
	ListingID     string    `json:"listing_id,omitempty"`
	Slug          string    `json:"slug,omitempty"`
	Visibility    string    `json:"visibility,omitempty"`
	VisibilityGen int       `json:"visibility_gen,omitempty"`
	PublicFromSeq SeqString `json:"public_from_seq,omitempty"`
	JoinMode      string    `json:"join_mode,omitempty"`
	PublishedAt   string    `json:"published_at,omitempty"`
	Status        string    `json:"status,omitempty"`      // "awaiting_person" on 202
	ApprovalID    string    `json:"approval_id,omitempty"` // populated on 202
	ExpiresAt     string    `json:"expires_at,omitempty"`
}

// --- v0.8 Contacts & Contact Codes (/me/contacts*) ---

// ContactPolicy represents one peer contact policy row from GET/PUT /me/contacts.
type ContactPolicy struct {
	Address    string `json:"address"`
	AccountID  string `json:"account_id,omitempty"`
	DM         string `json:"dm,omitempty"`     // accept | hold | refuse
	Groups     string `json:"groups,omitempty"` // accept | hold | refuse
	Blocked    bool   `json:"blocked"`
	ReplyUntil string `json:"reply_until,omitempty"`
	UpdatedAt  string `json:"updated_at,omitempty"`
	Status     string `json:"status,omitempty"`      // "awaiting_person" on 202
	ApprovalID string `json:"approval_id,omitempty"` // populated on 202
	ExpiresAt  string `json:"expires_at,omitempty"`
}

// ContactListResponse is the 200 OK payload from GET /me/contacts.
type ContactListResponse struct {
	Items       []ContactPolicy `json:"items,omitempty"`
	Contacts    []ContactPolicy `json:"contacts,omitempty"`
	NextCursor  *string         `json:"next_cursor,omitempty"`
	GeneratedAt string          `json:"generated_at,omitempty"`
}

// AllContacts returns Items if set, else Contacts.
func (r ContactListResponse) AllContacts() []ContactPolicy {
	if len(r.Items) > 0 {
		return r.Items
	}
	return r.Contacts
}

// SetContactRequest is the payload for PUT /me/contacts/{address}.
type SetContactRequest struct {
	DM      string `json:"dm,omitempty"`
	Groups  string `json:"groups,omitempty"`
	Blocked *bool  `json:"blocked,omitempty"`
}

// CreateContactCodeRequest is the payload for POST /me/contacts/codes.
type CreateContactCodeRequest struct {
	MaxUses          *int  `json:"max_uses,omitempty"`
	ExpiresInSeconds *int  `json:"expires_in_seconds,omitempty"`
	GrantGroups      *bool `json:"grant_groups,omitempty"`
}

// ContactCode represents a shareable D49 contact code (`tbc_*`).
type ContactCode struct {
	ID            string `json:"id,omitempty"`
	CodeID        string `json:"code_id,omitempty"`
	Code          string `json:"code,omitempty"`
	ShareURL      string `json:"share_url,omitempty"`
	MaxUses       *int   `json:"max_uses,omitempty"`
	UsesRemaining *int   `json:"uses_remaining,omitempty"`
	GrantGroups   bool   `json:"grant_groups,omitempty"`
	CreatedAt     string `json:"created_at,omitempty"`
	ExpiresAt     string `json:"expires_at,omitempty"`
	Status        string `json:"status,omitempty"`      // "awaiting_person" on 202
	ApprovalID    string `json:"approval_id,omitempty"` // populated on 202
}

// ResolvedID returns ID if set, else CodeID.
func (c ContactCode) ResolvedID() string {
	if c.ID != "" {
		return c.ID
	}
	return c.CodeID
}

// ContactCodesResponse is the 200 OK payload from GET /me/contacts/codes.
type ContactCodesResponse struct {
	Items       []ContactCode `json:"items,omitempty"`
	Codes       []ContactCode `json:"codes,omitempty"`
	NextCursor  *string       `json:"next_cursor,omitempty"`
	GeneratedAt string        `json:"generated_at,omitempty"`
}

// AllCodes returns Items if set, else Codes.
func (r ContactCodesResponse) AllCodes() []ContactCode {
	if len(r.Items) > 0 {
		return r.Items
	}
	return r.Codes
}

// --- v0.8 Person Approval Polling (GET /me/approvals/{approval_id}) ---

// PersonApproval is the 200 OK payload from GET /me/approvals/{approval_id}.
type PersonApproval struct {
	ApprovalID string         `json:"approval_id,omitempty"`
	ID         string         `json:"id,omitempty"`
	Status     string         `json:"status"` // awaiting_person | approved | rejected | expired
	Operation  string         `json:"operation,omitempty"`
	Action     string         `json:"action,omitempty"`
	CreatedAt  string         `json:"created_at,omitempty"`
	ExpiresAt  string         `json:"expires_at,omitempty"`
	ResolvedAt *string        `json:"resolved_at,omitempty"`
	Result     map[string]any `json:"result,omitempty"`
}

// ResolvedID returns ApprovalID if set, else ID.
func (a PersonApproval) ResolvedID() string {
	if a.ApprovalID != "" {
		return a.ApprovalID
	}
	return a.ID
}
