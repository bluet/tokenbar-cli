package main

import (
	"context"
	"flag"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"

	"github.com/bluet/tokenbar-cli/internal/client"
	"github.com/bluet/tokenbar-cli/internal/protocol"
	"github.com/bluet/tokenbar-cli/internal/sanitize"
)

func cmdContact(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	args, showHelp := resolveGroupHelp(args)
	if len(args) == 0 || showHelp {
		const helpText = `Usage: tokenbar contact <subcommand> [options] [argv]

Manage unified peer contact policies (/me/contacts) and shareable contact codes (tbc_*).

Subcommands:
  list                       List contact policies (--dm, --groups, --blocked)
  set [options] <address>    Set or update a peer policy (--dm, --groups, --blocked)
  remove <address>           Remove a peer policy row
  code list|create|revoke    Manage shareable D49 contact codes (tbc_*)

Run 'tokenbar contact <subcommand> help' (or -h / --help) for subcommand options.`
		if showHelp {
			fmt.Fprintln(stdout, helpText)
			return nil
		}
		return usageErr("contact requires a subcommand: list | set <address> | remove <address> | code list|create|revoke")
	}
	sub := args[0]
	rest := args[1:]

	switch sub {
	case "list":
		return cmdContactList(ctx, rest, stdout, stderr)
	case "set":
		return cmdContactSet(ctx, rest, stdout, stderr)
	case "remove":
		return cmdContactRemove(ctx, rest, stdout, stderr)
	case "code":
		return cmdContactCode(ctx, rest, stdout, stderr)
	default:
		return usageErrorf("unknown contact subcommand %q (expected list, set, remove, code)", sub)
	}
}

func cmdContactList(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("contact list", flag.ContinueOnError)
	g := addGlobalFlagsWithStderr(fs, stderr)
	dm := fs.String("dm", "", "Filter by DM policy: accept, hold, or refuse")
	groups := fs.String("groups", "", "Filter by group policy: accept, hold, or refuse")
	blocked := fs.Bool("blocked", false, "Filter by blocked status (pass --blocked or --blocked=false)")
	limit := fs.Int("limit", 100, "Max contacts")
	fs.IntVar(limit, "n", 100, "Shorthand for --limit")
	cursor := fs.String("cursor", "", "Pagination cursor")

	if helpShown, err := parseFlagsAndValidate(fs, g, args, stdout, "Usage: tokenbar contact list [--dm accept|hold|refuse] [--groups accept|hold|refuse] [--blocked[=bool]] [--limit N] [--cursor C]"); err != nil {
		return err
	} else if helpShown {
		return nil
	}
	if err := expectNoExtraArgs(fs, "contact list"); err != nil {
		return err
	}
	var blockedPtr *bool
	fs.Visit(func(f *flag.Flag) {
		if f.Name == "blocked" {
			v := *blocked
			blockedPtr = &v
		}
	})

	c, err := g.openClient(true)
	if err != nil {
		return err
	}
	reqCtx, cancel := g.withTimeout(ctx)
	defer cancel()
	res, err := c.ListContacts(reqCtx, client.ListContactsOptions{
		DM:      *dm,
		Groups:  *groups,
		Blocked: blockedPtr,
		Limit:   *limit,
		Cursor:  *cursor,
	})
	if err != nil {
		return err
	}
	contacts := res.AllContacts()
	if contacts == nil {
		contacts = []protocol.ContactPolicy{}
	}
	if g.quietOut {
		for _, ct := range contacts {
			fmt.Fprintln(stdout, safeLine(ct.Address))
		}
		return nil
	}
	if g.jsonOut {
		return writeJSON(stdout, map[string]any{
			"items":        contacts,
			"next_cursor":  res.NextCursor,
			"generated_at": res.GeneratedAt,
		})
	}
	if len(contacts) == 0 {
		fmt.Fprintln(stdout, "No contacts found.")
		return nil
	}
	for _, ct := range contacts {
		fmt.Fprintf(stdout, "%s\tdm=%s\tgroups=%s\tblocked=%t\n",
			safeLine(ct.Address), safeLine(ct.DM), safeLine(ct.Groups), ct.Blocked)
	}
	return nil
}

func cmdContactSet(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("contact set", flag.ContinueOnError)
	g := addGlobalFlagsWithStderr(fs, stderr)
	dm := fs.String("dm", "", "DM policy: accept, hold, or refuse")
	groups := fs.String("groups", "", "Group policy: accept, hold, or refuse")
	blocked := fs.Bool("blocked", false, "Block or unblock peer (--blocked or --blocked=false)")
	idem := fs.String("idempotency-key", "", "Optional Idempotency-Key")

	if helpShown, err := parseFlagsAndValidate(fs, g, args, stdout, "Usage: tokenbar contact set [--dm accept|hold|refuse] [--groups accept|hold|refuse] [--blocked[=bool]] <address>"); err != nil {
		return err
	} else if helpShown {
		return nil
	}
	if err := expectExactArgs(fs, "contact set", 1, "<address>"); err != nil {
		return err
	}
	req := protocol.SetContactRequest{
		DM:     *dm,
		Groups: *groups,
	}
	fs.Visit(func(f *flag.Flag) {
		if f.Name == "blocked" {
			v := *blocked
			req.Blocked = &v
		}
	})
	if strings.TrimSpace(req.DM) == "" && strings.TrimSpace(req.Groups) == "" && req.Blocked == nil {
		return usageErr("contact set requires at least one of --dm, --groups, or --blocked")
	}

	addr := fs.Arg(0)
	c, err := g.openClient(true)
	if err != nil {
		return err
	}
	reqCtx, cancel := g.withTimeout(ctx)
	defer cancel()
	res, status, err := c.SetContact(reqCtx, addr, req, *idem)
	if err != nil {
		return withIdempotencyKey(err, *idem)
	}
	if g.quietOut {
		if status == http.StatusAccepted && res.ApprovalID != "" {
			fmt.Fprintln(stdout, safeLine(res.ApprovalID))
		} else {
			fmt.Fprintln(stdout, safeLine(res.Address))
		}
		return nil
	}
	if g.jsonOut {
		return writeJSON(stdout, res)
	}
	if status == http.StatusAccepted || res.Status == "awaiting_person" {
		fmt.Fprintf(stdout, "Awaiting person approval for contact %s (approval_id=%s, expires_at=%s)\n",
			safeLine(addr), safeLine(res.ApprovalID), safeLine(res.ExpiresAt))
		return nil
	}
	fmt.Fprintf(stdout, "Updated contact %s (dm=%s, groups=%s, blocked=%t)\n",
		safeLine(res.Address), safeLine(res.DM), safeLine(res.Groups), res.Blocked)
	return nil
}

func cmdContactRemove(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("contact remove", flag.ContinueOnError)
	g := addGlobalFlagsWithStderr(fs, stderr)
	if helpShown, err := parseFlagsAndValidate(fs, g, args, stdout, "Usage: tokenbar contact remove <address>"); err != nil {
		return err
	} else if helpShown {
		return nil
	}
	if err := expectExactArgs(fs, "contact remove", 1, "<address>"); err != nil {
		return err
	}
	addr := fs.Arg(0)
	c, err := g.openClient(true)
	if err != nil {
		return err
	}
	reqCtx, cancel := g.withTimeout(ctx)
	defer cancel()
	if err := c.RemoveContact(reqCtx, addr); err != nil {
		return err
	}
	if g.quietOut {
		fmt.Fprintln(stdout, safeLine(addr))
		return nil
	}
	if g.jsonOut {
		return writeJSON(stdout, map[string]any{"address": addr, "removed": true})
	}
	fmt.Fprintf(stdout, "Removed contact %s\n", safeLine(addr))
	return nil
}

func cmdContactCode(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	args, showHelp := resolveGroupHelp(args)
	if len(args) == 0 || showHelp {
		const helpText = `Usage: tokenbar contact code <subcommand> [options] [argv]

Subcommands:
  list                     List shareable contact codes
  create                   Create a contact code (--max-uses, --expires-seconds, --grant-groups)
  revoke <code-id>         Revoke a contact code

Run 'tokenbar contact code <subcommand> help' (or -h / --help) for subcommand options.`
		if showHelp {
			fmt.Fprintln(stdout, helpText)
			return nil
		}
		return usageErr("contact code requires a subcommand: list | create | revoke <code-id>")
	}
	sub := args[0]
	rest := args[1:]

	switch sub {
	case "list":
		fs := flag.NewFlagSet("contact code list", flag.ContinueOnError)
		g := addGlobalFlagsWithStderr(fs, stderr)
		if helpShown, err := parseFlagsAndValidate(fs, g, rest, stdout, "Usage: tokenbar contact code list"); err != nil {
			return err
		} else if helpShown {
			return nil
		}
		if err := expectNoExtraArgs(fs, "contact code list"); err != nil {
			return err
		}
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		reqCtx, cancel := g.withTimeout(ctx)
		defer cancel()
		res, err := c.ListContactCodes(reqCtx)
		if err != nil {
			return err
		}
		codes := res.AllCodes()
		if codes == nil {
			codes = []protocol.ContactCode{}
		}
		if g.quietOut {
			for _, cd := range codes {
				fmt.Fprintln(stdout, safeLine(cd.ResolvedID()))
			}
			return nil
		}
		if g.jsonOut {
			return writeJSON(stdout, map[string]any{
				"items":        codes,
				"next_cursor":  res.NextCursor,
				"generated_at": res.GeneratedAt,
			})
		}
		if len(codes) == 0 {
			fmt.Fprintln(stdout, "No contact codes.")
			return nil
		}
		for _, cd := range codes {
			rem := "-"
			if cd.UsesRemaining != nil {
				rem = strconv.Itoa(*cd.UsesRemaining)
			}
			fmt.Fprintf(stdout, "%s\tuses_remaining=%s\tgrant_groups=%t\texpires_at=%s\n",
				safeLine(cd.ResolvedID()), rem, cd.GrantGroups, safeLine(cd.ExpiresAt))
		}
		return nil

	case "create":
		fs := flag.NewFlagSet("contact code create", flag.ContinueOnError)
		g := addGlobalFlagsWithStderr(fs, stderr)
		maxUses := fs.Int("max-uses", 0, "Maximum number of uses")
		expSec := fs.Int("expires-seconds", 0, "Expiry duration in seconds")
		expInSec := fs.Int("expires-in-seconds", 0, "Alias for --expires-seconds")
		grantGroups := fs.Bool("grant-groups", false, "Also grant group invite acceptance on redemption")
		idem := fs.String("idempotency-key", "", "Optional Idempotency-Key")
		if helpShown, err := parseFlagsAndValidate(fs, g, rest, stdout, "Usage: tokenbar contact code create [--max-uses N] [--expires-seconds SEC] [--grant-groups]"); err != nil {
			return err
		} else if helpShown {
			return nil
		}
		if err := expectNoExtraArgs(fs, "contact code create"); err != nil {
			return err
		}
		req := protocol.CreateContactCodeRequest{}
		if *maxUses > 0 {
			v := *maxUses
			req.MaxUses = &v
		}
		exp := *expSec
		if exp == 0 {
			exp = *expInSec
		}
		if exp > 0 {
			v := exp
			req.ExpiresInSeconds = &v
		}
		fs.Visit(func(f *flag.Flag) {
			if f.Name == "grant-groups" {
				v := *grantGroups
				req.GrantGroups = &v
			}
		})
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		reqCtx, cancel := g.withTimeout(ctx)
		defer cancel()
		res, status, err := c.CreateContactCode(reqCtx, req, *idem)
		if err != nil {
			return withIdempotencyKey(err, *idem)
		}
		if g.quietOut {
			if status == http.StatusAccepted && res.ApprovalID != "" {
				fmt.Fprintln(stdout, safeLine(res.ApprovalID))
			} else if res.Code != "" {
				fmt.Fprintln(stdout, safeLine(res.Code))
			} else {
				fmt.Fprintln(stdout, safeLine(res.ResolvedID()))
			}
			return nil
		}
		if g.jsonOut {
			return writeJSON(stdout, res)
		}
		if status == http.StatusAccepted || res.Status == "awaiting_person" {
			fmt.Fprintf(stdout, "Awaiting person approval for contact code (approval_id=%s, expires_at=%s)\n",
				safeLine(res.ApprovalID), safeLine(res.ExpiresAt))
			return nil
		}
		fmt.Fprintf(stdout, "Created contact code %s: code=%s share_url=%s\n",
			safeLine(res.ResolvedID()), safeLine(res.Code), safeLine(res.ShareURL))
		return nil

	case "revoke":
		fs := flag.NewFlagSet("contact code revoke", flag.ContinueOnError)
		g := addGlobalFlagsWithStderr(fs, stderr)
		if helpShown, err := parseFlagsAndValidate(fs, g, rest, stdout, "Usage: tokenbar contact code revoke <code-id>"); err != nil {
			return err
		} else if helpShown {
			return nil
		}
		if err := expectExactArgs(fs, "contact code revoke", 1, "<code-id>"); err != nil {
			return err
		}
		cid := fs.Arg(0)
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		reqCtx, cancel := g.withTimeout(ctx)
		defer cancel()
		if err := c.RevokeContactCode(reqCtx, cid); err != nil {
			return err
		}
		if g.quietOut {
			fmt.Fprintln(stdout, safeLine(cid))
			return nil
		}
		if g.jsonOut {
			return writeJSON(stdout, map[string]any{"code_id": cid, "revoked": true})
		}
		fmt.Fprintf(stdout, "Revoked contact code %s\n", safeLine(cid))
		return nil

	default:
		return usageErrorf("unknown contact code subcommand %q (expected list, create, revoke)", sub)
	}
}

func cmdApproval(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	args, showHelp := resolveGroupHelp(args)
	if len(args) == 0 || showHelp {
		const helpText = `Usage: tokenbar approval <subcommand> [options] [argv]

Inspect pending or resolved person-approval requests (GET /me/approvals/:id).

Subcommands:
  show <approval-id>       Show approval request status (alias: view)

Run 'tokenbar approval <subcommand> help' (or -h / --help) for subcommand options.`
		if showHelp {
			fmt.Fprintln(stdout, helpText)
			return nil
		}
		return usageErr("approval requires a subcommand: show <approval-id>")
	}
	sub := args[0]
	rest := args[1:]

	switch sub {
	case "show", "view":
		fs := flag.NewFlagSet("approval show", flag.ContinueOnError)
		g := addGlobalFlagsWithStderr(fs, stderr)
		if helpShown, err := parseFlagsAndValidate(fs, g, rest, stdout, "Usage: tokenbar approval show <approval-id>"); err != nil {
			return err
		} else if helpShown {
			return nil
		}
		if err := expectExactArgs(fs, "approval show", 1, "<approval-id>"); err != nil {
			return err
		}
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		reqCtx, cancel := g.withTimeout(ctx)
		defer cancel()
		res, err := c.GetApproval(reqCtx, fs.Arg(0))
		if err != nil {
			return err
		}
		if !g.rawOut && len(res.Result) > 0 {
			if m, ok := sanitize.Any(res.Result, false).(map[string]any); ok {
				res.Result = m
			}
		}
		if g.quietOut {
			fmt.Fprintln(stdout, safeLine(res.Status))
			return nil
		}
		if g.jsonOut {
			return writeJSON(stdout, res)
		}
		op := res.Operation
		if op == "" {
			op = res.Action
		}
		line := fmt.Sprintf("Approval %s: status=%s", safeLine(res.ResolvedID()), safeLine(res.Status))
		if op != "" {
			line += " operation=" + safeLine(op)
		}
		if res.ExpiresAt != "" {
			line += " expires_at=" + safeLine(res.ExpiresAt)
		}
		if res.ResolvedAt != nil && *res.ResolvedAt != "" {
			line += " resolved_at=" + safeLine(*res.ResolvedAt)
		}
		fmt.Fprintln(stdout, line)
		return nil

	default:
		return usageErrorf("unknown approval subcommand %q (expected show)", sub)
	}
}
