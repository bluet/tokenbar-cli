package client

import (
	"context"
	"fmt"
	"net/http"
	"strings"
)

// RemoteMCPProtocolVersion is the canonical Tokenbar Remote MCP protocol version
// sent in the MCP-Protocol-Version header on POST <origin>/mcp.
const RemoteMCPProtocolVersion = "2026-07-28"

// HasCredentials reports whether the client currently holds a configured account address
// and master token for authenticated API / Remote MCP calls.
func (c *Client) HasCredentials() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.creds != nil &&
		strings.TrimSpace(c.creds.Address) != "" &&
		strings.TrimSpace(c.creds.MasterToken) != ""
}

// CallRemoteMCP sends an authenticated JSON-RPC 2.0 request to POST <apiOrigin>/mcp
// following Tokenbar's 2026-07-28 Remote MCP contract.
//
// Transport guarantees:
//   - Pinned APIOrigin only (never follows redirects with credentials; master_token is never sent as Bearer).
//   - Sends Authorization: Bearer <platform_jwt>, MCP-Protocol-Version: 2026-07-28,
//     Content-Type: application/json, Accept: application/json, MCP-Method, and MCP-Tool-Name (for tools/call).
//   - On HTTP 401 (excluding account_deleted / login_failed), invalidates the cached Platform JWT,
//     refreshes it once via POST /login using the profile's master_token, and retries the request once.
//   - NEVER blindly retries on 5xx, non-401 4xx, or network timeouts.
func (c *Client) CallRemoteMCP(ctx context.Context, mcpMethod, toolName string, reqBody any, out any) error {
	method := strings.TrimSpace(mcpMethod)
	if method == "" {
		return fmt.Errorf("%w: remote MCP method is required", ErrInvalidInput)
	}
	headers := map[string]string{
		"MCP-Protocol-Version": RemoteMCPProtocolVersion,
		"MCP-Method":           method,
	}
	if tn := strings.TrimSpace(toolName); tn != "" {
		headers["MCP-Tool-Name"] = tn
	}
	return c.doPlatformAuth(ctx, http.MethodPost, "/mcp", headers, reqBody, out, http.StatusOK)
}
