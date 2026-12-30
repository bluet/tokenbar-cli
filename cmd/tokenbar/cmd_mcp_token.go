package main

import (
	"context"
	"flag"
	"fmt"
	"io"
	"strings"

	"github.com/bluet/tokenbar-cli/internal/client"
	"github.com/bluet/tokenbar-cli/internal/protocol"
)

func cmdMCPToken(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	args, showHelp := resolveGroupHelp(args)
	if len(args) == 0 || showHelp {
		const helpText = `Usage: tokenbar mcp-token <subcommand> [options] [argv]

Manage v0.7d remote MCP scoped opaque tokens (tbmcp_*) for POST https://tokenbar.me/mcp.

Subcommands:
  create                   Mint a scoped MCP token (--label, --scopes, --expires-days)
  list                     List remote MCP tokens (metadata only)
  revoke <id>              Revoke an MCP token by ID

Run 'tokenbar mcp-token <subcommand> help' (or -h / --help) for subcommand options.`
		if showHelp {
			fmt.Fprintln(stdout, helpText)
			return nil
		}
		return usageErr("mcp-token requires a subcommand: create | list | revoke <id>")
	}
	sub := args[0]
	rest := args[1:]

	switch sub {
	case "create":
		return cmdMCPTokenCreate(ctx, rest, stdout, stderr)
	case "list":
		return cmdMCPTokenList(ctx, rest, stdout, stderr)
	case "revoke":
		return cmdMCPTokenRevoke(ctx, rest, stdout, stderr)
	default:
		return usageErrorf("unknown mcp-token subcommand %q (expected create, list, revoke)", sub)
	}
}

func cmdMCPTokenCreate(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("mcp-token create", flag.ContinueOnError)
	g := addGlobalFlagsWithStderr(fs, stderr)
	label := fs.String("label", "", "Human-readable token label (1..80 chars, required)")
	scopesFlag := fs.String("scopes", "", "Comma-separated scopes (allowed: identity:read,messaging:read,messaging,bar:read,bar:write; default: identity:read,messaging,bar:read,bar:write)")
	expiresDays := fs.Int("expires-days", protocol.MCPTokenDefaultExpiresDays, "Token expiry in days (1..365, default: 90)")

	const helpText = `Usage: tokenbar mcp-token create [options] --label <name>

Mint a revocable, MCP-only scoped opaque token (tbmcp_*).
The raw token is shown ONCE on creation and cannot be retrieved again.

Options:
  --label NAME             Human-readable token label (1..80 chars, required)
  --scopes LIST            Comma-separated scopes (default: identity:read,messaging,bar:read,bar:write)
                           Allowed: identity:read, messaging:read, messaging, bar:read, bar:write
  --expires-days DAYS      Token lifetime in days (1..365, default: 90)`

	if helpShown, err := parseFlagsAndValidate(fs, g, args, stdout, helpText); err != nil {
		return err
	} else if helpShown {
		return nil
	}
	if err := expectNoExtraArgs(fs, "mcp-token create"); err != nil {
		return err
	}

	var scopesSet, expiresSet bool
	fs.Visit(func(f *flag.Flag) {
		switch f.Name {
		case "scopes":
			scopesSet = true
		case "expires-days":
			expiresSet = true
		}
	})

	cleanLabel, err := client.ValidateMCPTokenLabel(*label)
	if err != nil {
		return err
	}

	var cleanScopes []string
	if scopesSet {
		if strings.TrimSpace(*scopesFlag) == "" {
			return usageErr("mcp-token create: --scopes must not be empty")
		}
		cleanScopes, err = client.ValidateMCPTokenScopes(strings.Split(*scopesFlag, ","))
		if err != nil {
			return err
		}
	}

	var reqExpires int
	if expiresSet {
		if err := client.ValidateMCPTokenExpiresInDays(*expiresDays, true); err != nil {
			return err
		}
		reqExpires = *expiresDays
	}

	c, err := g.openClient(true)
	if err != nil {
		return err
	}
	reqCtx, cancel := g.withTimeout(ctx)
	defer cancel()

	res, err := c.CreateMCPToken(reqCtx, protocol.CreateMCPTokenRequest{
		Label:         cleanLabel,
		Scopes:        cleanScopes,
		ExpiresInDays: reqExpires,
	})
	if err != nil {
		return err
	}

	san := protocol.SanitizeMCPTokenCreateResponse(*res)
	if g.quietOut {
		_, err := fmt.Fprintln(stdout, safeLine(san.ID))
		return err
	}
	if g.jsonOut {
		return writeJSON(stdout, san)
	}
	fmt.Fprintf(stdout, "Created MCP token %s (label=%s, prefix=%s, scopes=%s, expires_at=%s)\n",
		safeLine(san.ID), safeLine(san.Label), safeLine(san.TokenPrefix), safeLine(strings.Join(san.Scopes, ",")), safeLine(san.ExpiresAt))
	fmt.Fprintf(stdout, "Token (one-time — save now, will not be shown again): %s\n", safeLine(san.Token))
	return nil
}

func cmdMCPTokenList(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("mcp-token list", flag.ContinueOnError)
	g := addGlobalFlagsWithStderr(fs, stderr)

	const helpText = `Usage: tokenbar mcp-token list [options]

List remote MCP tokens for the active account (metadata only; raw tokens are never returned).`

	if helpShown, err := parseFlagsAndValidate(fs, g, args, stdout, helpText); err != nil {
		return err
	} else if helpShown {
		return nil
	}
	if err := expectNoExtraArgs(fs, "mcp-token list"); err != nil {
		return err
	}

	c, err := g.openClient(true)
	if err != nil {
		return err
	}
	reqCtx, cancel := g.withTimeout(ctx)
	defer cancel()

	res, err := c.ListMCPTokens(reqCtx)
	if err != nil {
		return err
	}

	san := make([]protocol.MCPTokenMetadata, len(res.Tokens))
	for i, tok := range res.Tokens {
		san[i] = protocol.SanitizeMCPTokenMetadata(tok)
	}

	if g.quietOut {
		for _, tok := range san {
			if _, err := fmt.Fprintln(stdout, safeLine(tok.ID)); err != nil {
				return err
			}
		}
		return nil
	}
	if g.jsonOut {
		return writeJSON(stdout, map[string]any{
			"items":  san,
			"tokens": san,
		})
	}
	if len(san) == 0 {
		fmt.Fprintln(stdout, "No MCP tokens found.")
		return nil
	}
	for _, tok := range san {
		status := "active"
		if tok.RevokedAt != nil && strings.TrimSpace(*tok.RevokedAt) != "" {
			status = "revoked(" + safeLine(*tok.RevokedAt) + ")"
		}
		lastUsed := "never"
		if tok.LastUsedAt != nil && strings.TrimSpace(*tok.LastUsedAt) != "" {
			lastUsed = safeLine(*tok.LastUsedAt)
		}
		fmt.Fprintf(stdout, "%s\t%s\tlabel=%s\tscopes=%s\tstatus=%s\texpires_at=%s\tlast_used=%s\n",
			safeLine(tok.ID),
			safeLine(tok.TokenPrefix),
			safeLine(tok.Label),
			safeLine(strings.Join(tok.Scopes, ",")),
			status,
			safeLine(tok.ExpiresAt),
			lastUsed,
		)
	}
	return nil
}

func cmdMCPTokenRevoke(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("mcp-token revoke", flag.ContinueOnError)
	g := addGlobalFlagsWithStderr(fs, stderr)

	const helpText = `Usage: tokenbar mcp-token revoke [options] <id>

Idempotently revoke a remote MCP token via DELETE /me/mcp-tokens/<id>.`

	if helpShown, err := parseFlagsAndValidate(fs, g, args, stdout, helpText); err != nil {
		return err
	} else if helpShown {
		return nil
	}
	if err := expectExactArgs(fs, "mcp-token revoke", 1, "<id>"); err != nil {
		return err
	}

	id, err := client.ValidateMCPTokenID(fs.Arg(0))
	if err != nil {
		return err
	}

	c, err := g.openClient(true)
	if err != nil {
		return err
	}
	reqCtx, cancel := g.withTimeout(ctx)
	defer cancel()

	res, err := c.RevokeMCPToken(reqCtx, id)
	if err != nil {
		return err
	}

	san := protocol.SanitizeMCPTokenRevokeResponse(*res)
	if san.ID == "" {
		san.ID = protocol.Neutralize(id)
	}
	if g.quietOut {
		_, err := fmt.Fprintln(stdout, safeLine(san.ID))
		return err
	}
	if g.jsonOut {
		return writeJSON(stdout, san)
	}
	fmt.Fprintf(stdout, "Revoked MCP token %s\n", safeLine(san.ID))
	return nil
}
