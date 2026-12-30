package client

import (
	"context"
	"fmt"
	"net/http"
	"net/url"
	"strconv"
	"strings"

	"github.com/bluet/tokenbar-cli/internal/protocol"
)

// InboxOptions configures v0.8 GET /inbox?limit=&max_bytes=.
type InboxOptions struct {
	Limit    int
	MaxBytes int
}

// GetInbox calls v0.8 GET /inbox?limit=&max_bytes=.
func (c *Client) GetInbox(ctx context.Context, opts InboxOptions) (*protocol.V08InboxResponse, error) {
	q := url.Values{}
	if opts.Limit > 0 {
		q.Set("limit", strconv.Itoa(opts.Limit))
	}
	if opts.MaxBytes > 0 {
		q.Set("max_bytes", strconv.Itoa(opts.MaxBytes))
	}
	path := "/inbox"
	if encoded := q.Encode(); encoded != "" {
		path += "?" + encoded
	}
	var out protocol.V08InboxResponse
	if err := c.doPlatformAuth(ctx, http.MethodGet, path, nil, nil, &out, http.StatusOK); err != nil {
		return nil, err
	}
	return &out, nil
}

// AckV08 calls v0.8 POST /messages/ack with { "ids": [...] } for DM IDs, mention IDs, and grp_ack:... pointers.
func (c *Client) AckV08(ctx context.Context, ids []string) (*protocol.V08AckResponse, error) {
	if len(ids) == 0 {
		return nil, fmt.Errorf("%w: ack requires at least one id", ErrInvalidInput)
	}
	if len(ids) > protocol.MaxAckIDs {
		return nil, fmt.Errorf("%w: ack exceeds max %d ids per request", ErrInvalidInput, protocol.MaxAckIDs)
	}
	for _, id := range ids {
		if strings.TrimSpace(id) == "" {
			return nil, fmt.Errorf("%w: ack id must not be empty", ErrInvalidInput)
		}
	}
	var out protocol.V08AckResponse
	if err := c.doPlatformAuth(ctx, http.MethodPost, "/messages/ack", nil, protocol.V08AckRequest{IDs: ids}, &out, http.StatusOK); err != nil {
		return nil, err
	}
	if out.Acked == nil {
		out.Acked = []string{}
	}
	if out.AlreadyAcked == nil {
		out.AlreadyAcked = []string{}
	}
	return &out, nil
}

// SendMessageBatch calls v0.8 POST /messages/batch (up to 100 unique recipients, partial forward progress under quota).
func (c *Client) SendMessageBatch(ctx context.Context, req protocol.BatchSendRequest, idempotencyKey string) (*protocol.BatchSendResponse, error) {
	if len(req.To) == 0 {
		return nil, fmt.Errorf("%w: batch send requires at least one recipient", ErrInvalidInput)
	}
	if len(req.To) > protocol.MaxBatchRecipients {
		return nil, fmt.Errorf("%w: batch send exceeds max %d recipients", ErrInvalidInput, protocol.MaxBatchRecipients)
	}
	if req.Text == "" {
		return nil, fmt.Errorf("%w: batch send requires non-empty text", ErrInvalidInput)
	}
	if err := validateArtifactIDs(req.ArtifactIDs); err != nil {
		return nil, fmt.Errorf("batch send: %w", err)
	}
	headers := map[string]string{"Idempotency-Key": resolveIdempotencyKey(idempotencyKey)}
	var out protocol.BatchSendResponse
	if err := c.doPlatformAuth(ctx, http.MethodPost, "/messages/batch", headers, req, &out, http.StatusOK); err != nil {
		return nil, err
	}
	if out.Results == nil {
		out.Results = []protocol.BatchRecipientResult{}
	}
	return &out, nil
}

// --- v0.8 Groups (L2 /groups/*) ---

// ListGroups calls GET /groups.
func (c *Client) ListGroups(ctx context.Context, limit int, cursor string) (*protocol.GroupListResponse, error) {
	q := url.Values{}
	if limit > 0 {
		q.Set("limit", strconv.Itoa(limit))
	}
	if cursor != "" {
		q.Set("cursor", cursor)
	}
	path := "/groups"
	if encoded := q.Encode(); encoded != "" {
		path += "?" + encoded
	}
	var out protocol.GroupListResponse
	if err := c.doPlatformAuth(ctx, http.MethodGet, path, nil, nil, &out, http.StatusOK); err != nil {
		return nil, err
	}
	return &out, nil
}

// ListHeldGroups calls GET /groups/held.
func (c *Client) ListHeldGroups(ctx context.Context, limit int, cursor string) (*protocol.HeldGroupsResponse, error) {
	q := url.Values{}
	if limit > 0 {
		q.Set("limit", strconv.Itoa(limit))
	}
	if cursor != "" {
		q.Set("cursor", cursor)
	}
	path := "/groups/held"
	if encoded := q.Encode(); encoded != "" {
		path += "?" + encoded
	}
	var out protocol.HeldGroupsResponse
	if err := c.doPlatformAuth(ctx, http.MethodGet, path, nil, nil, &out, http.StatusOK); err != nil {
		return nil, err
	}
	return &out, nil
}

// CreateGroup calls POST /groups.
func (c *Client) CreateGroup(ctx context.Context, req protocol.CreateGroupRequest, idempotencyKey string) (*protocol.Group, error) {
	headers := map[string]string{"Idempotency-Key": resolveIdempotencyKey(idempotencyKey)}
	var out protocol.Group
	if err := c.doPlatformAuth(ctx, http.MethodPost, "/groups", headers, req, &out, http.StatusCreated, http.StatusOK); err != nil {
		return nil, err
	}
	return &out, nil
}

// GetGroup calls GET /groups/{group_id}.
func (c *Client) GetGroup(ctx context.Context, groupID string) (*protocol.Group, error) {
	gid, err := validatePathSegment("group_id", groupID)
	if err != nil {
		return nil, fmt.Errorf("group show: %w", err)
	}
	var out protocol.Group
	if err := c.doPlatformAuth(ctx, http.MethodGet, "/groups/"+url.PathEscape(gid), nil, nil, &out, http.StatusOK); err != nil {
		return nil, err
	}
	return &out, nil
}

// UpdateGroup calls PATCH /groups/{group_id}.
func (c *Client) UpdateGroup(ctx context.Context, groupID string, req protocol.UpdateGroupRequest) (*protocol.Group, error) {
	gid, err := validatePathSegment("group_id", groupID)
	if err != nil {
		return nil, fmt.Errorf("group update: %w", err)
	}
	if req.Title == nil && req.Topic == nil && req.JoinMode == nil {
		return nil, fmt.Errorf("%w: group update requires at least one of title, topic, or join_mode", ErrInvalidInput)
	}
	var out protocol.Group
	if err := c.doPlatformAuth(ctx, http.MethodPatch, "/groups/"+url.PathEscape(gid), nil, req, &out, http.StatusOK); err != nil {
		return nil, err
	}
	return &out, nil
}

// DissolveGroup calls DELETE /groups/{group_id}.
func (c *Client) DissolveGroup(ctx context.Context, groupID string) error {
	gid, err := validatePathSegment("group_id", groupID)
	if err != nil {
		return fmt.Errorf("group dissolve: %w", err)
	}
	return c.doPlatformAuth(ctx, http.MethodDelete, "/groups/"+url.PathEscape(gid), nil, nil, nil, http.StatusNoContent, http.StatusOK)
}

// GroupMessagesOptions configures GET /groups/{id}/messages?after_seq=&before_seq=&limit=.
type GroupMessagesOptions struct {
	AfterSeq  string
	BeforeSeq string
	Limit     int
}

// GetGroupMessages calls GET /groups/{group_id}/messages.
func (c *Client) GetGroupMessages(ctx context.Context, groupID string, opts GroupMessagesOptions) (*protocol.GroupMessagesResponse, error) {
	gid, err := validatePathSegment("group_id", groupID)
	if err != nil {
		return nil, fmt.Errorf("group messages: %w", err)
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
	path := "/groups/" + url.PathEscape(gid) + "/messages"
	if encoded := q.Encode(); encoded != "" {
		path += "?" + encoded
	}
	var out protocol.GroupMessagesResponse
	if err := c.doPlatformAuth(ctx, http.MethodGet, path, nil, nil, &out, http.StatusOK); err != nil {
		return nil, err
	}
	if out.GroupID == "" {
		out.GroupID = gid
	}
	return &out, nil
}

// SendGroupMessage calls POST /groups/{group_id}/messages.
func (c *Client) SendGroupMessage(ctx context.Context, groupID string, req protocol.SendGroupMessageRequest, idempotencyKey string) (*protocol.GroupMessage, error) {
	gid, err := validatePathSegment("group_id", groupID)
	if err != nil {
		return nil, fmt.Errorf("group send: %w", err)
	}
	if req.Text == "" {
		return nil, fmt.Errorf("%w: group send requires non-empty text", ErrInvalidInput)
	}
	if err := validateArtifactIDs(req.ArtifactIDs); err != nil {
		return nil, fmt.Errorf("group send: %w", err)
	}
	headers := map[string]string{"Idempotency-Key": resolveIdempotencyKey(idempotencyKey)}
	path := "/groups/" + url.PathEscape(gid) + "/messages"
	var out protocol.GroupMessage
	if err := c.doPlatformAuth(ctx, http.MethodPost, path, headers, req, &out, http.StatusCreated, http.StatusOK); err != nil {
		return nil, err
	}
	return &out, nil
}

// AckGroup calls PUT /groups/{group_id}/ack with { "through_seq": "<seq>" }.
func (c *Client) AckGroup(ctx context.Context, groupID, throughSeq string) (*protocol.GroupAckResponse, error) {
	gid, err := validatePathSegment("group_id", groupID)
	if err != nil {
		return nil, fmt.Errorf("group ack: %w", err)
	}
	seq := strings.TrimSpace(throughSeq)
	if seq == "" {
		return nil, fmt.Errorf("%w: group ack requires through_seq", ErrInvalidInput)
	}
	if n, pErr := strconv.ParseInt(seq, 10, 64); pErr != nil || n < 0 {
		return nil, fmt.Errorf("%w: group ack through_seq must be a non-negative integer", ErrInvalidInput)
	}
	path := "/groups/" + url.PathEscape(gid) + "/ack"
	var out protocol.GroupAckResponse
	if err := c.doPlatformAuth(ctx, http.MethodPut, path, nil, protocol.GroupAckRequest{ThroughSeq: protocol.SeqString(seq)}, &out, http.StatusOK); err != nil {
		return nil, err
	}
	if out.GroupID == "" {
		out.GroupID = gid
	}
	if out.AckSeq == "" {
		out.AckSeq = protocol.SeqString(seq)
	}
	return &out, nil
}

// ListGroupMembers calls GET /groups/{group_id}/members.
func (c *Client) ListGroupMembers(ctx context.Context, groupID string, limit int, cursor string) (*protocol.GroupMembersResponse, error) {
	gid, err := validatePathSegment("group_id", groupID)
	if err != nil {
		return nil, fmt.Errorf("group members: %w", err)
	}
	q := url.Values{}
	if limit > 0 {
		q.Set("limit", strconv.Itoa(limit))
	}
	if cursor != "" {
		q.Set("cursor", cursor)
	}
	path := "/groups/" + url.PathEscape(gid) + "/members"
	if encoded := q.Encode(); encoded != "" {
		path += "?" + encoded
	}
	var out protocol.GroupMembersResponse
	if err := c.doPlatformAuth(ctx, http.MethodGet, path, nil, nil, &out, http.StatusOK); err != nil {
		return nil, err
	}
	return &out, nil
}

// InviteGroupMember calls PUT /groups/{group_id}/members/{address}.
func (c *Client) InviteGroupMember(ctx context.Context, groupID, address string) (*protocol.GroupInviteResponse, int, error) {
	gid, err := validatePathSegment("group_id", groupID)
	if err != nil {
		return nil, 0, fmt.Errorf("group invite: %w", err)
	}
	addr, err := validatePathSegment("address", address)
	if err != nil {
		return nil, 0, fmt.Errorf("group invite: %w", err)
	}
	path := "/groups/" + url.PathEscape(gid) + "/members/" + url.PathEscape(addr)
	var out protocol.GroupInviteResponse
	status, err := c.doPlatformAuthWithStatus(ctx, http.MethodPut, path, nil, nil, &out, http.StatusCreated, http.StatusOK, http.StatusAccepted)
	if err != nil {
		return nil, status, err
	}
	if out.GroupID == "" {
		out.GroupID = gid
	}
	if out.Address == "" {
		out.Address = addr
	}
	if out.Status == "" {
		if status == http.StatusAccepted {
			out.Status = "held"
		} else {
			out.Status = "joined"
		}
	}
	return &out, status, nil
}

// JoinGroup calls PUT /groups/{group_id}/members/me (with optional invite_code).
func (c *Client) JoinGroup(ctx context.Context, groupID, code string) (*protocol.GroupJoinResponse, int, error) {
	gid, err := validatePathSegment("group_id", groupID)
	if err != nil {
		return nil, 0, fmt.Errorf("group join: %w", err)
	}
	var body any
	if cTrim := strings.TrimSpace(code); cTrim != "" {
		body = protocol.GroupJoinRequest{InviteCode: cTrim}
	}
	path := "/groups/" + url.PathEscape(gid) + "/members/me"
	var out protocol.GroupJoinResponse
	status, err := c.doPlatformAuthWithStatus(ctx, http.MethodPut, path, nil, body, &out, http.StatusOK, http.StatusCreated, http.StatusAccepted)
	if err != nil {
		return nil, status, err
	}
	if out.GroupID == "" {
		out.GroupID = gid
	}
	if out.Status == "" {
		if status == http.StatusAccepted {
			out.Status = "awaiting_person"
		} else {
			out.Status = "joined"
		}
	}
	return &out, status, nil
}

// LeaveGroup calls DELETE /groups/{group_id}/members/me.
func (c *Client) LeaveGroup(ctx context.Context, groupID string) error {
	gid, err := validatePathSegment("group_id", groupID)
	if err != nil {
		return fmt.Errorf("group leave: %w", err)
	}
	return c.doPlatformAuth(ctx, http.MethodDelete, "/groups/"+url.PathEscape(gid)+"/members/me", nil, nil, nil, http.StatusNoContent, http.StatusOK)
}

// KickGroupMember calls DELETE /groups/{group_id}/members/{address}.
func (c *Client) KickGroupMember(ctx context.Context, groupID, address string) error {
	gid, err := validatePathSegment("group_id", groupID)
	if err != nil {
		return fmt.Errorf("group kick: %w", err)
	}
	addr, err := validatePathSegment("address", address)
	if err != nil {
		return fmt.Errorf("group kick: %w", err)
	}
	path := "/groups/" + url.PathEscape(gid) + "/members/" + url.PathEscape(addr)
	return c.doPlatformAuth(ctx, http.MethodDelete, path, nil, nil, nil, http.StatusNoContent, http.StatusOK)
}

// SetGroupMemberRole calls PATCH /groups/{group_id}/members/{address}.
func (c *Client) SetGroupMemberRole(ctx context.Context, groupID, address, role string) (*protocol.GroupMember, error) {
	gid, err := validatePathSegment("group_id", groupID)
	if err != nil {
		return nil, fmt.Errorf("group role: %w", err)
	}
	addr, err := validatePathSegment("address", address)
	if err != nil {
		return nil, fmt.Errorf("group role: %w", err)
	}
	normRole := strings.ToLower(strings.TrimSpace(role))
	if normRole != "host" && normRole != "member" {
		return nil, fmt.Errorf("%w: group role must be 'host' or 'member', got %q", ErrInvalidInput, role)
	}
	path := "/groups/" + url.PathEscape(gid) + "/members/" + url.PathEscape(addr)
	var out protocol.GroupMember
	if err := c.doPlatformAuth(ctx, http.MethodPatch, path, nil, protocol.UpdateGroupMemberRoleRequest{Role: normRole}, &out, http.StatusOK); err != nil {
		return nil, err
	}
	if out.Address == "" {
		out.Address = addr
	}
	if out.Role == "" {
		out.Role = normRole
	}
	return &out, nil
}

// ConfirmGroupPublic calls PATCH /groups/{group_id}/members/me with { "public_ack_gen": gen }.
func (c *Client) ConfirmGroupPublic(ctx context.Context, groupID string, gen int) (*protocol.UpdateGroupMemberMeResponse, int, error) {
	gid, err := validatePathSegment("group_id", groupID)
	if err != nil {
		return nil, 0, fmt.Errorf("group confirm-public: %w", err)
	}
	if gen < 1 {
		return nil, 0, fmt.Errorf("%w: group confirm-public requires generation >= 1", ErrInvalidInput)
	}
	path := "/groups/" + url.PathEscape(gid) + "/members/me"
	var out protocol.UpdateGroupMemberMeResponse
	status, err := c.doPlatformAuthWithStatus(ctx, http.MethodPatch, path, nil, protocol.UpdateGroupMemberMeRequest{PublicAckGen: &gen}, &out, http.StatusOK, http.StatusAccepted)
	if err != nil {
		return nil, status, err
	}
	if out.GroupID == "" {
		out.GroupID = gid
	}
	if status == http.StatusAccepted && out.Status == "" {
		out.Status = "awaiting_person"
	}
	return &out, status, nil
}

// BanGroupMember calls PUT /groups/{group_id}/bans/{address}.
func (c *Client) BanGroupMember(ctx context.Context, groupID, address string) (*protocol.GroupBan, error) {
	gid, err := validatePathSegment("group_id", groupID)
	if err != nil {
		return nil, fmt.Errorf("group ban: %w", err)
	}
	addr, err := validatePathSegment("address", address)
	if err != nil {
		return nil, fmt.Errorf("group ban: %w", err)
	}
	path := "/groups/" + url.PathEscape(gid) + "/bans/" + url.PathEscape(addr)
	var out protocol.GroupBan
	if err := c.doPlatformAuth(ctx, http.MethodPut, path, nil, nil, &out, http.StatusOK, http.StatusCreated, http.StatusNoContent); err != nil {
		return nil, err
	}
	if out.GroupID == "" {
		out.GroupID = gid
	}
	if out.Address == "" {
		out.Address = addr
	}
	return &out, nil
}

// UnbanGroupMember calls DELETE /groups/{group_id}/bans/{address}.
func (c *Client) UnbanGroupMember(ctx context.Context, groupID, address string) error {
	gid, err := validatePathSegment("group_id", groupID)
	if err != nil {
		return fmt.Errorf("group unban: %w", err)
	}
	addr, err := validatePathSegment("address", address)
	if err != nil {
		return fmt.Errorf("group unban: %w", err)
	}
	path := "/groups/" + url.PathEscape(gid) + "/bans/" + url.PathEscape(addr)
	return c.doPlatformAuth(ctx, http.MethodDelete, path, nil, nil, nil, http.StatusNoContent, http.StatusOK)
}

// ListGroupBans calls GET /groups/{group_id}/bans.
func (c *Client) ListGroupBans(ctx context.Context, groupID string, limit int, cursor string) (*protocol.GroupBansResponse, error) {
	gid, err := validatePathSegment("group_id", groupID)
	if err != nil {
		return nil, fmt.Errorf("group bans: %w", err)
	}
	q := url.Values{}
	if limit > 0 {
		q.Set("limit", strconv.Itoa(limit))
	}
	if cursor != "" {
		q.Set("cursor", cursor)
	}
	path := "/groups/" + url.PathEscape(gid) + "/bans"
	if encoded := q.Encode(); encoded != "" {
		path += "?" + encoded
	}
	var out protocol.GroupBansResponse
	if err := c.doPlatformAuth(ctx, http.MethodGet, path, nil, nil, &out, http.StatusOK); err != nil {
		return nil, err
	}
	return &out, nil
}

// ListGroupCodes calls GET /groups/{group_id}/codes.
func (c *Client) ListGroupCodes(ctx context.Context, groupID string) (*protocol.GroupCodesResponse, error) {
	gid, err := validatePathSegment("group_id", groupID)
	if err != nil {
		return nil, fmt.Errorf("group code list: %w", err)
	}
	var out protocol.GroupCodesResponse
	if err := c.doPlatformAuth(ctx, http.MethodGet, "/groups/"+url.PathEscape(gid)+"/codes", nil, nil, &out, http.StatusOK); err != nil {
		return nil, err
	}
	return &out, nil
}

// CreateGroupCode calls POST /groups/{group_id}/codes.
func (c *Client) CreateGroupCode(ctx context.Context, groupID string, req protocol.CreateGroupCodeRequest, idempotencyKey string) (*protocol.GroupCode, int, error) {
	gid, err := validatePathSegment("group_id", groupID)
	if err != nil {
		return nil, 0, fmt.Errorf("group code create: %w", err)
	}
	headers := map[string]string{"Idempotency-Key": resolveIdempotencyKey(idempotencyKey)}
	var out protocol.GroupCode
	status, err := c.doPlatformAuthWithStatus(ctx, http.MethodPost, "/groups/"+url.PathEscape(gid)+"/codes", headers, req, &out, http.StatusCreated, http.StatusOK, http.StatusAccepted)
	if err != nil {
		return nil, status, err
	}
	if out.GroupID == "" {
		out.GroupID = gid
	}
	if status == http.StatusAccepted && out.Status == "" {
		out.Status = "awaiting_person"
	}
	return &out, status, nil
}

// RevokeGroupCode calls DELETE /groups/{group_id}/codes/{code_id}.
func (c *Client) RevokeGroupCode(ctx context.Context, groupID, codeID string) error {
	gid, err := validatePathSegment("group_id", groupID)
	if err != nil {
		return fmt.Errorf("group code revoke: %w", err)
	}
	cid, err := validatePathSegment("code_id", codeID)
	if err != nil {
		return fmt.Errorf("group code revoke: %w", err)
	}
	path := "/groups/" + url.PathEscape(gid) + "/codes/" + url.PathEscape(cid)
	return c.doPlatformAuth(ctx, http.MethodDelete, path, nil, nil, nil, http.StatusNoContent, http.StatusOK)
}

// PublishGroup calls POST /groups/{group_id}/publish to publish an existing friend group as a Bar Table.
func (c *Client) PublishGroup(ctx context.Context, groupID string, req *protocol.PromoteGroupRequest, idempotencyKey string) (*protocol.PromoteGroupResponse, int, error) {
	gid, err := validatePathSegment("group_id", groupID)
	if err != nil {
		return nil, 0, fmt.Errorf("group publish: %w", err)
	}
	var headers map[string]string
	if k := strings.TrimSpace(idempotencyKey); k != "" {
		headers = map[string]string{"Idempotency-Key": k}
	}
	var body any
	if req != nil && (req.Slug != "" || req.JoinMode != "") {
		body = req
	}
	path := "/groups/" + url.PathEscape(gid) + "/publish"
	var out protocol.PromoteGroupResponse
	status, err := c.doPlatformAuthWithStatus(ctx, http.MethodPost, path, headers, body, &out, http.StatusOK, http.StatusCreated, http.StatusAccepted)
	if err != nil {
		return nil, status, err
	}
	if out.GroupID == "" {
		out.GroupID = gid
	}
	if status == http.StatusAccepted && out.Status == "" {
		out.Status = "awaiting_person"
	}
	return &out, status, nil
}

// UnpublishGroup calls DELETE /groups/{group_id}/publish?prune_public_joiners=true|false.
func (c *Client) UnpublishGroup(ctx context.Context, groupID string, prunePublicJoiners bool) error {
	gid, err := validatePathSegment("group_id", groupID)
	if err != nil {
		return fmt.Errorf("group unpublish: %w", err)
	}
	path := "/groups/" + url.PathEscape(gid) + "/publish?prune_public_joiners=" + strconv.FormatBool(prunePublicJoiners)
	return c.doPlatformAuth(ctx, http.MethodDelete, path, nil, nil, nil, http.StatusNoContent, http.StatusOK)
}

// PromoteGroup is a backward-compatible alias for PublishGroup (POST /groups/{group_id}/publish).
func (c *Client) PromoteGroup(ctx context.Context, groupID string, req *protocol.PromoteGroupRequest, idempotencyKey string) (*protocol.PromoteGroupResponse, int, error) {
	return c.PublishGroup(ctx, groupID, req, idempotencyKey)
}

// DemoteGroup is a backward-compatible alias for UnpublishGroup (DELETE /groups/{group_id}/publish).
func (c *Client) DemoteGroup(ctx context.Context, groupID string, prunePublicJoiners bool) error {
	return c.UnpublishGroup(ctx, groupID, prunePublicJoiners)
}

// --- v0.8 Contacts & Contact Codes (/me/contacts*) ---

// ListContactsOptions configures GET /me/contacts.
type ListContactsOptions struct {
	DM      string
	Groups  string
	Blocked *bool
	Limit   int
	Cursor  string
}

func validatePolicyAction(flagName, value string) (string, error) {
	v := strings.ToLower(strings.TrimSpace(value))
	switch v {
	case "", "accept", "hold", "refuse":
		return v, nil
	default:
		return "", fmt.Errorf("%w: invalid %s %q (expected accept, hold, or refuse)", ErrInvalidInput, flagName, value)
	}
}

// ListContacts calls GET /me/contacts.
func (c *Client) ListContacts(ctx context.Context, opts ListContactsOptions) (*protocol.ContactListResponse, error) {
	dm, err := validatePolicyAction("dm", opts.DM)
	if err != nil {
		return nil, err
	}
	grp, err := validatePolicyAction("groups", opts.Groups)
	if err != nil {
		return nil, err
	}
	q := url.Values{}
	if dm != "" {
		q.Set("dm", dm)
	}
	if grp != "" {
		q.Set("groups", grp)
	}
	if opts.Blocked != nil {
		q.Set("blocked", strconv.FormatBool(*opts.Blocked))
	}
	if opts.Limit > 0 {
		q.Set("limit", strconv.Itoa(opts.Limit))
	}
	if opts.Cursor != "" {
		q.Set("cursor", opts.Cursor)
	}
	path := "/me/contacts"
	if encoded := q.Encode(); encoded != "" {
		path += "?" + encoded
	}
	var out protocol.ContactListResponse
	if err := c.doPlatformAuth(ctx, http.MethodGet, path, nil, nil, &out, http.StatusOK); err != nil {
		return nil, err
	}
	return &out, nil
}

// SetContact calls PUT /me/contacts/{address}.
func (c *Client) SetContact(ctx context.Context, address string, req protocol.SetContactRequest, idempotencyKey string) (*protocol.ContactPolicy, int, error) {
	addr, err := validatePathSegment("address", address)
	if err != nil {
		return nil, 0, fmt.Errorf("contact set: %w", err)
	}
	dm, err := validatePolicyAction("dm", req.DM)
	if err != nil {
		return nil, 0, err
	}
	grp, err := validatePolicyAction("groups", req.Groups)
	if err != nil {
		return nil, 0, err
	}
	if dm == "" && grp == "" && req.Blocked == nil {
		return nil, 0, fmt.Errorf("%w: contact set requires at least one of dm, groups, or blocked", ErrInvalidInput)
	}
	req.DM = dm
	req.Groups = grp
	var headers map[string]string
	if k := strings.TrimSpace(idempotencyKey); k != "" {
		headers = map[string]string{"Idempotency-Key": k}
	}
	path := "/me/contacts/" + url.PathEscape(addr)
	var out protocol.ContactPolicy
	status, err := c.doPlatformAuthWithStatus(ctx, http.MethodPut, path, headers, req, &out, http.StatusOK, http.StatusCreated, http.StatusAccepted)
	if err != nil {
		return nil, status, err
	}
	if out.Address == "" {
		out.Address = addr
	}
	if status == http.StatusAccepted && out.Status == "" {
		out.Status = "awaiting_person"
	}
	return &out, status, nil
}

// RemoveContact calls DELETE /me/contacts/{address}.
func (c *Client) RemoveContact(ctx context.Context, address string) error {
	addr, err := validatePathSegment("address", address)
	if err != nil {
		return fmt.Errorf("contact remove: %w", err)
	}
	return c.doPlatformAuth(ctx, http.MethodDelete, "/me/contacts/"+url.PathEscape(addr), nil, nil, nil, http.StatusNoContent, http.StatusOK)
}

// ListContactCodes calls GET /me/contacts/codes.
func (c *Client) ListContactCodes(ctx context.Context) (*protocol.ContactCodesResponse, error) {
	var out protocol.ContactCodesResponse
	if err := c.doPlatformAuth(ctx, http.MethodGet, "/me/contacts/codes", nil, nil, &out, http.StatusOK); err != nil {
		return nil, err
	}
	return &out, nil
}

// CreateContactCode calls POST /me/contacts/codes.
func (c *Client) CreateContactCode(ctx context.Context, req protocol.CreateContactCodeRequest, idempotencyKey string) (*protocol.ContactCode, int, error) {
	headers := map[string]string{"Idempotency-Key": resolveIdempotencyKey(idempotencyKey)}
	var out protocol.ContactCode
	status, err := c.doPlatformAuthWithStatus(ctx, http.MethodPost, "/me/contacts/codes", headers, req, &out, http.StatusCreated, http.StatusOK, http.StatusAccepted)
	if err != nil {
		return nil, status, err
	}
	if status == http.StatusAccepted && out.Status == "" {
		out.Status = "awaiting_person"
	}
	return &out, status, nil
}

// RevokeContactCode calls DELETE /me/contacts/codes/{code_id}.
func (c *Client) RevokeContactCode(ctx context.Context, codeID string) error {
	cid, err := validatePathSegment("code_id", codeID)
	if err != nil {
		return fmt.Errorf("contact code revoke: %w", err)
	}
	return c.doPlatformAuth(ctx, http.MethodDelete, "/me/contacts/codes/"+url.PathEscape(cid), nil, nil, nil, http.StatusNoContent, http.StatusOK)
}

// --- v0.8 Person Approvals (GET /me/approvals/{approval_id}) ---

// GetApproval calls GET /me/approvals/{approval_id}.
func (c *Client) GetApproval(ctx context.Context, approvalID string) (*protocol.PersonApproval, error) {
	aid, err := validatePathSegment("approval_id", approvalID)
	if err != nil {
		return nil, fmt.Errorf("approval show: %w", err)
	}
	var out protocol.PersonApproval
	if err := c.doPlatformAuth(ctx, http.MethodGet, "/me/approvals/"+url.PathEscape(aid), nil, nil, &out, http.StatusOK); err != nil {
		return nil, err
	}
	if out.ApprovalID == "" && out.ID == "" {
		out.ApprovalID = aid
	}
	return &out, nil
}

// --- v0.8 Bar Beer Send (POST /bar/beer/transfers with required Idempotency-Key) ---

// BarBeerSend transfers whole Beer units via v0.8 POST /bar/beer/transfers (Idempotency-Key required).
func (c *Client) BarBeerSend(ctx context.Context, req protocol.BeerTransferRequest, idempotencyKey string) (*protocol.BeerTransferResponse, error) {
	if strings.TrimSpace(req.To) == "" {
		return nil, fmt.Errorf("%w: beer send requires non-empty to address", ErrInvalidInput)
	}
	if req.Amount < 1 {
		return nil, fmt.Errorf("%w: beer send requires amount >= 1", ErrInvalidInput)
	}
	idem := resolveIdempotencyKey(idempotencyKey)
	if !isValidBeerTransferKey(idem) {
		return nil, fmt.Errorf("%w: beer send idempotency_key must be 1..255 RFC 3986 unreserved characters (not '.' or '..')", ErrInvalidInput)
	}
	headers := map[string]string{"Idempotency-Key": idem}
	var out protocol.BeerTransferResponse
	if err := c.doBarAuth(ctx, http.MethodPost, "/beer/transfers", headers, req, &out, http.StatusCreated, http.StatusOK); err != nil {
		return nil, err
	}
	return &out, nil
}
