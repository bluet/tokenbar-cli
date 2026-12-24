package client

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"

	"github.com/bluet/tokenbar-cli/internal/protocol"
)

const (
	maxConnectorBotTokenBytes    = 4096
	maxConnectorSetupTicketBytes = 512
)

// AllowedConnectorTypes lists the supported v0.7c external messaging connectors.
var AllowedConnectorTypes = []string{
	protocol.ConnectorTypeTelegram,
	protocol.ConnectorTypeDiscord,
}

// ValidateConnectorType checks that connectorType is "telegram" or "discord" and returns its lowercase canonical form.
func ValidateConnectorType(connectorType string) (string, error) {
	if hasControlChars(connectorType) {
		return "", fmt.Errorf("%w: connector type contains control character", ErrInvalidInput)
	}
	ct := strings.ToLower(strings.TrimSpace(connectorType))
	if ct == "" {
		return "", fmt.Errorf("%w: connector type is required (allowed: %s)", ErrInvalidInput, strings.Join(AllowedConnectorTypes, ", "))
	}
	switch ct {
	case protocol.ConnectorTypeTelegram, protocol.ConnectorTypeDiscord:
		return ct, nil
	default:
		return "", fmt.Errorf("%w: unsupported connector type %q (allowed: %s)", ErrInvalidInput, ct, strings.Join(AllowedConnectorTypes, ", "))
	}
}

// ValidateConnectorBindingID validates a connector binding ID path segment before sending a request.
func ValidateConnectorBindingID(id string) (string, error) {
	return validatePathSegment("binding_id", id)
}

// ValidateConnectorSetupTicket checks that a setup ticket is non-empty, starts with "cst_",
// and contains no whitespace or control characters. Never echoes the ticket in error messages.
func ValidateConnectorSetupTicket(ticket string) (string, error) {
	trimmed := strings.TrimSpace(ticket)
	if trimmed == "" {
		return "", fmt.Errorf("%w: connector setup ticket is required", ErrInvalidInput)
	}
	if len(trimmed) > maxConnectorSetupTicketBytes {
		return "", fmt.Errorf("%w: connector setup ticket exceeds %d bytes", ErrInvalidInput, maxConnectorSetupTicketBytes)
	}
	for _, r := range trimmed {
		if r <= 0x20 || r == 0x7f {
			return "", fmt.Errorf("%w: connector setup ticket contains whitespace or control characters", ErrInvalidInput)
		}
	}
	if !strings.HasPrefix(trimmed, "cst_") {
		return "", fmt.Errorf("%w: connector setup ticket must start with cst_", ErrInvalidInput)
	}
	return trimmed, nil
}

// ValidateConnectorBotToken checks that a bot token is non-empty, bounded, and free of
// whitespace or control characters. Never echoes the bot token in error messages.
func ValidateConnectorBotToken(connectorType, botToken string) (string, error) {
	if _, err := ValidateConnectorType(connectorType); err != nil {
		return "", err
	}
	trimmed := strings.TrimSpace(botToken)
	if trimmed == "" {
		return "", fmt.Errorf("%w: bot token is required", ErrInvalidInput)
	}
	if len(trimmed) > maxConnectorBotTokenBytes {
		return "", fmt.Errorf("%w: bot token exceeds %d bytes", ErrInvalidInput, maxConnectorBotTokenBytes)
	}
	for _, r := range trimmed {
		if r <= 0x20 || r == 0x7f {
			return "", fmt.Errorf("%w: bot token contains whitespace or control characters", ErrInvalidInput)
		}
	}
	return trimmed, nil
}

// scrubConnectorError ensures raw bot tokens and setup tickets are redacted from any
// structured error returned by a connector bind call.
func scrubConnectorError(err error, secrets ...string) error {
	if err == nil {
		return nil
	}
	var apiErr *APIError
	if errors.As(err, &apiErr) {
		cp := *apiErr
		cp.Problem.Title = protocol.RedactSecrets(cp.Problem.Title, secrets...)
		cp.Problem.Detail = protocol.RedactSecrets(cp.Problem.Detail, secrets...)
		cp.Problem.Instance = protocol.RedactSecrets(cp.Problem.Instance, secrets...)
		cp.Problem.Reason = protocol.RedactSecrets(cp.Problem.Reason, secrets...)
		return &cp
	}
	var netErr *NetworkError
	if errors.As(err, &netErr) {
		cp := *netErr
		cp.Message = protocol.RedactSecrets(cp.Message, secrets...)
		return &cp
	}
	return fmt.Errorf("%s", protocol.RedactSecrets(err.Error(), secrets...))
}

// CreateConnectorSetupTicket mints a single-use short-lived setup ticket via
// POST /me/connectors/{type}/setup-tickets (Platform JWT required).
func (c *Client) CreateConnectorSetupTicket(ctx context.Context, connectorType string) (*protocol.CreateConnectorSetupTicketResponse, error) {
	ct, err := ValidateConnectorType(connectorType)
	if err != nil {
		return nil, err
	}
	path := "/me/connectors/" + ct + "/setup-tickets"
	var out protocol.CreateConnectorSetupTicketResponse
	if err := c.doPlatformAuth(ctx, http.MethodPost, path, nil, nil, &out, http.StatusCreated, http.StatusOK); err != nil {
		return nil, err
	}
	if _, err := ValidateConnectorSetupTicket(out.SetupTicket); err != nil {
		return nil, fmt.Errorf("create connector setup ticket (%s): server returned invalid setup_ticket", ct)
	}
	if out.ConnectorType == "" {
		out.ConnectorType = ct
	}
	return &out, nil
}

// BindConnectorWithTicket submits {setup_ticket, bot_token, takeover?} directly to
// POST /connectors/{type}/bind WITHOUT a Platform JWT (Caddy routes directly to the
// isolated connector sidecar; setup_ticket is the sole proof of account ownership).
func (c *Client) BindConnectorWithTicket(ctx context.Context, connectorType string, req protocol.BindConnectorRequest) (*protocol.BindConnectorResponse, error) {
	ct, err := ValidateConnectorType(connectorType)
	if err != nil {
		return nil, err
	}
	ticket, err := ValidateConnectorSetupTicket(req.SetupTicket)
	if err != nil {
		return nil, err
	}
	botToken, err := ValidateConnectorBotToken(ct, req.BotToken)
	if err != nil {
		return nil, err
	}

	c.mu.Lock()
	apiOrigin := c.apiOrigin
	c.mu.Unlock()

	payload := protocol.BindConnectorRequest{
		SetupTicket: ticket,
		BotToken:    botToken,
		Takeover:    req.Takeover,
	}
	path := "/connectors/" + ct + "/bind"
	var out protocol.BindConnectorResponse
	// Explicitly pass bearerToken="" so Platform JWT is NEVER transmitted to /connectors/:type/bind.
	if _, _, err := c.doJSON(ctx, apiOrigin, http.MethodPost, path, "", nil, payload, &out, http.StatusCreated, http.StatusOK); err != nil {
		return nil, scrubConnectorError(err, botToken, ticket)
	}
	if out.ConnectorType == "" {
		out.ConnectorType = ct
	}
	return &out, nil
}

// BindConnector performs the complete two-step v0.7c bind flow:
//  1. Validate inputs locally (zero network calls on invalid type/token).
//  2. Mint a single-use setup ticket via POST /me/connectors/{type}/setup-tickets (Platform JWT).
//  3. Submit {setup_ticket, bot_token, takeover?} directly to POST /connectors/{type}/bind (NO Platform JWT).
func (c *Client) BindConnector(ctx context.Context, connectorType, botToken string, takeover bool) (*protocol.BindConnectorResponse, error) {
	ct, err := ValidateConnectorType(connectorType)
	if err != nil {
		return nil, err
	}
	cleanToken, err := ValidateConnectorBotToken(ct, botToken)
	if err != nil {
		return nil, err
	}
	ticket, err := c.CreateConnectorSetupTicket(ctx, ct)
	if err != nil {
		return nil, scrubConnectorError(err, cleanToken)
	}
	return c.BindConnectorWithTicket(ctx, ct, protocol.BindConnectorRequest{
		SetupTicket: ticket.SetupTicket,
		BotToken:    cleanToken,
		Takeover:    takeover,
	})
}

// ListConnectors lists external connector bindings for the active account via GET /me/connectors.
func (c *Client) ListConnectors(ctx context.Context) (*protocol.ListConnectorsResponse, error) {
	var out protocol.ListConnectorsResponse
	if err := c.doPlatformAuth(ctx, http.MethodGet, "/me/connectors", nil, nil, &out, http.StatusOK); err != nil {
		return nil, err
	}
	if out.Bindings == nil {
		out.Bindings = []protocol.ConnectorBinding{}
	}
	return &out, nil
}

// UnbindConnector initiates teardown of a connector binding via DELETE /me/connectors/{binding_id}.
func (c *Client) UnbindConnector(ctx context.Context, bindingID string) (*protocol.UnbindConnectorResponse, error) {
	id, err := ValidateConnectorBindingID(bindingID)
	if err != nil {
		return nil, fmt.Errorf("unbind connector: %w", err)
	}
	path := "/me/connectors/" + url.PathEscape(id)
	var out protocol.UnbindConnectorResponse
	if err := c.doPlatformAuth(ctx, http.MethodDelete, path, nil, nil, &out, http.StatusOK); err != nil {
		return nil, err
	}
	if out.ID == "" {
		out.ID = id
	}
	return &out, nil
}

// ResumeConnector resumes a paused connector binding via POST /me/connectors/{binding_id}/resume.
func (c *Client) ResumeConnector(ctx context.Context, bindingID string) (*protocol.ResumeConnectorResponse, error) {
	id, err := ValidateConnectorBindingID(bindingID)
	if err != nil {
		return nil, fmt.Errorf("resume connector: %w", err)
	}
	path := "/me/connectors/" + url.PathEscape(id) + "/resume"
	var out protocol.ResumeConnectorResponse
	if err := c.doPlatformAuth(ctx, http.MethodPost, path, nil, nil, &out, http.StatusOK); err != nil {
		return nil, err
	}
	if out.ID == "" {
		out.ID = id
	}
	return &out, nil
}
