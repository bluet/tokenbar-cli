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
)

func sanitizeGroup(g protocol.Group, raw bool) protocol.Group {
	if raw {
		return g
	}
	if g.Untrusted != nil {
		u := *g.Untrusted
		u.Title = safeLine(u.Title)
		u.Topic = safeText(u.Topic)
		g.Untrusted = &u
	}
	if g.Title != "" {
		g.Title = safeLine(g.Title)
	}
	if g.Topic != "" {
		g.Topic = safeText(g.Topic)
	}
	return g
}

func sanitizeHeldGroupInvite(h protocol.HeldGroupInvite, raw bool) protocol.HeldGroupInvite {
	if raw {
		return h
	}
	if h.Untrusted != nil {
		u := *h.Untrusted
		u.Title = safeLine(u.Title)
		u.Topic = safeText(u.Topic)
		h.Untrusted = &u
	}
	if h.Title != "" {
		h.Title = safeLine(h.Title)
	}
	if h.Topic != "" {
		h.Topic = safeText(h.Topic)
	}
	return h
}

func sanitizeGroupMessage(m protocol.GroupMessage, raw bool) protocol.GroupMessage {
	if raw {
		return m
	}
	if m.From != nil {
		v := safeLine(*m.From)
		m.From = &v
	}
	if m.Untrusted != nil {
		u := *m.Untrusted
		u.Text = safeText(u.Text)
		u.Body = safeText(u.Body)
		u.Title = safeLine(u.Title)
		u.Topic = safeText(u.Topic)
		u.DisplayName = safeLine(u.DisplayName)
		u.Filename = safeLine(u.Filename)
		m.Untrusted = &u
	}
	if m.Text != "" {
		m.Text = safeText(m.Text)
	}
	if m.Body != "" {
		m.Body = safeText(m.Body)
	}
	if len(m.Attachments) > 0 {
		m.Attachments = escapeAttachments(m.Attachments)
	}
	return m
}

func sanitizeGroupMember(m protocol.GroupMember, raw bool) protocol.GroupMember {
	if raw {
		return m
	}
	if m.Untrusted != nil {
		u := *m.Untrusted
		u.DisplayName = safeLine(u.DisplayName)
		m.Untrusted = &u
	}
	return m
}

func cmdGroup(ctx context.Context, args []string, stdin io.Reader, stdout, stderr io.Writer) error {
	args, showHelp := resolveGroupHelp(args)
	if len(args) == 0 || showHelp {
		const helpText = `Usage: tokenbar group <subcommand> [options] [argv]

Manage friend groups, messages, members, bans, invite codes, and Bar Table publishing.

Subcommands:
  list                                     List active group memberships
  held                                     List pending held group invitations
  create                                   Create a group (--title, --topic, --member, --private|--public, --invite-only|--open)
  show <group-id>                          Inspect a group (alias: view)
  update [options] <group-id>              Edit title, topic, or join mode (--open|--invite-only)
  dissolve <group-id>                      Close a group (atomically unpublishes Table if any)
  messages [options] <group-id>            Read group message history (--after-seq, --before-seq, --limit)
  send [options] <group-id> [text]         Send a group message (--mention, --reply-to, --body, --body-file)
  ack <group-id> <through-seq>             Advance monotonic group watermark
  members [options] <group-id>             List group members
  invite <group-id> <address>              Invite a peer to the group
  join [options] <group-id>                Join a group (optional --code tbg_...)
  leave <group-id>                         Leave a group or decline a held invite
  kick <group-id> <address>                Kick a member (removes membership only; does NOT ban)
  role <group-id> <address> <host|member>  Change a member's role
  confirm-public <group-id> <gen>          Acknowledge public promotion generation (public_ack_gen)
  ban <group-id> <address>                 Ban an address from the group
  unban <group-id> <address>               Unban an address from the group
  bans [options] <group-id>                List banned addresses in the group
  code list|create|revoke                  Manage shareable group invite codes (tbg_*)
  publish [options] <group-id>             Publish an existing group as a Bar Table (--slug, --open|--invite-only)
  unpublish [options] <group-id>           Unpublish group from Bar Tables (--prune-public-joiners)

Run 'tokenbar group <subcommand> help' (or -h / --help) for subcommand options.`
		if showHelp {
			fmt.Fprintln(stdout, helpText)
			return nil
		}
		return usageErr("group requires a subcommand (run 'tokenbar group help' for usage)")
	}
	sub := args[0]
	rest := args[1:]

	switch sub {
	case "list":
		return cmdGroupList(ctx, rest, stdout, stderr)
	case "held":
		return cmdGroupHeld(ctx, rest, stdout, stderr)
	case "create":
		return cmdGroupCreate(ctx, rest, stdout, stderr)
	case "show", "view":
		return cmdGroupShow(ctx, rest, stdout, stderr)
	case "update":
		return cmdGroupUpdate(ctx, rest, stdout, stderr)
	case "dissolve":
		return cmdGroupDissolve(ctx, rest, stdout, stderr)
	case "messages":
		return cmdGroupMessages(ctx, rest, stdout, stderr)
	case "send":
		return cmdGroupSend(ctx, rest, stdin, stdout, stderr)
	case "ack":
		return cmdGroupAck(ctx, rest, stdout, stderr)
	case "members":
		return cmdGroupMembers(ctx, rest, stdout, stderr)
	case "invite":
		return cmdGroupInvite(ctx, rest, stdout, stderr)
	case "join":
		return cmdGroupJoin(ctx, rest, stdout, stderr)
	case "leave":
		return cmdGroupLeave(ctx, rest, stdout, stderr)
	case "kick":
		return cmdGroupKick(ctx, rest, stdout, stderr)
	case "role":
		return cmdGroupRole(ctx, rest, stdout, stderr)
	case "confirm-public":
		return cmdGroupConfirmPublic(ctx, rest, stdout, stderr)
	case "ban":
		return cmdGroupBan(ctx, rest, stdout, stderr)
	case "unban":
		return cmdGroupUnban(ctx, rest, stdout, stderr)
	case "bans":
		return cmdGroupBans(ctx, rest, stdout, stderr)
	case "code":
		return cmdGroupCode(ctx, rest, stdout, stderr)
	case "publish", "promote":
		return cmdGroupPromote(ctx, rest, stdout, stderr)
	case "unpublish", "demote":
		return cmdGroupDemote(ctx, rest, stdout, stderr)
	default:
		return usageErrorf("unknown group subcommand %q (run 'tokenbar group --help' for usage)", sub)
	}
}

func cmdGroupList(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("group list", flag.ContinueOnError)
	g := addGlobalFlagsWithStderr(fs, stderr)
	limit := fs.Int("limit", 50, "Max groups")
	fs.IntVar(limit, "n", 50, "Shorthand for --limit")
	cursor := fs.String("cursor", "", "Pagination cursor")
	if helpShown, err := parseFlagsAndValidate(fs, g, args, stdout, "Usage: tokenbar group list [--limit N] [--cursor C]"); err != nil {
		return err
	} else if helpShown {
		return nil
	}
	if err := expectNoExtraArgs(fs, "group list"); err != nil {
		return err
	}
	c, err := g.openClient(true)
	if err != nil {
		return err
	}
	reqCtx, cancel := g.withTimeout(ctx)
	defer cancel()
	res, err := c.ListGroups(reqCtx, *limit, *cursor)
	if err != nil {
		return err
	}
	rawGroups := res.AllGroups()
	san := make([]protocol.Group, len(rawGroups))
	for i, grp := range rawGroups {
		san[i] = sanitizeGroup(grp, g.rawOut)
	}
	if g.quietOut {
		for _, grp := range san {
			fmt.Fprintln(stdout, safeLine(grp.ResolvedID()))
		}
		return nil
	}
	if g.jsonOut {
		return writeJSON(stdout, map[string]any{
			"items":        san,
			"next_cursor":  res.NextCursor,
			"generated_at": res.GeneratedAt,
		})
	}
	if len(san) == 0 {
		fmt.Fprintln(stdout, "No active groups.")
		return nil
	}
	for _, grp := range san {
		fmt.Fprintf(stdout, "%s\tvisibility=%s\tack_seq=%s\thead_seq=%s\ttitle=%s\n",
			safeLine(grp.ResolvedID()), safeLine(grp.Visibility), safeLine(grp.AckSeq.String()),
			safeLine(grp.HeadSeq.String()), renderLine(grp.PeerTitle(), g.rawOut))
	}
	return nil
}

func cmdGroupHeld(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("group held", flag.ContinueOnError)
	g := addGlobalFlagsWithStderr(fs, stderr)
	limit := fs.Int("limit", 50, "Max held group invites")
	fs.IntVar(limit, "n", 50, "Shorthand for --limit")
	cursor := fs.String("cursor", "", "Pagination cursor")
	if helpShown, err := parseFlagsAndValidate(fs, g, args, stdout, "Usage: tokenbar group held [--limit N] [--cursor C]"); err != nil {
		return err
	} else if helpShown {
		return nil
	}
	if err := expectNoExtraArgs(fs, "group held"); err != nil {
		return err
	}
	c, err := g.openClient(true)
	if err != nil {
		return err
	}
	reqCtx, cancel := g.withTimeout(ctx)
	defer cancel()
	res, err := c.ListHeldGroups(reqCtx, *limit, *cursor)
	if err != nil {
		return err
	}
	rawHeld := res.AllHeld()
	san := make([]protocol.HeldGroupInvite, len(rawHeld))
	for i, h := range rawHeld {
		san[i] = sanitizeHeldGroupInvite(h, g.rawOut)
	}
	if g.quietOut {
		for _, h := range san {
			fmt.Fprintln(stdout, safeLine(h.ResolvedGroupID()))
		}
		return nil
	}
	if g.jsonOut {
		return writeJSON(stdout, map[string]any{
			"items":        san,
			"next_cursor":  res.NextCursor,
			"generated_at": res.GeneratedAt,
		})
	}
	if len(san) == 0 {
		fmt.Fprintln(stdout, "No held group invitations.")
		return nil
	}
	for _, h := range san {
		gid := safeLine(h.ResolvedGroupID())
		fmt.Fprintf(stdout, "%s\tinvited_by=%s\ttitle=%s\ttopic=%s\n  accept: tokenbar group join %s | decline: tokenbar group leave %s\n",
			gid, safeLine(h.InvitedBy), renderLine(h.PeerTitle(), g.rawOut), renderLine(h.PeerTopic(), g.rawOut), gid, gid)
	}
	return nil
}

func cmdGroupCreate(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("group create", flag.ContinueOnError)
	g := addGlobalFlagsWithStderr(fs, stderr)
	title := fs.String("title", "", "Group title")
	topic := fs.String("topic", "", "Group topic")
	var members repeatableString
	fs.Var(&members, "member", "Initial member address (repeatable or comma-separated)")
	firstMsg := fs.String("first-message", "", "Optional initial message posted atomically on create")
	privateFlag := fs.Bool("private", false, "Create a private group (default)")
	publicFlag := fs.Bool("public", false, "Create a public group")
	inviteOnly := fs.Bool("invite-only", false, "Require invite to join (default)")
	openFlag := fs.Bool("open", false, "Allow open joining")
	visibility := fs.String("visibility", "", "Explicit visibility for scripts: private or public")
	joinMode := fs.String("join-mode", "", "Explicit join mode for scripts: invite or open")
	idem := fs.String("idempotency-key", "", "Optional Idempotency-Key")
	const helpText = `Usage: tokenbar group create [options]

Create a group (default: private, invite-only).

Options:
  --title TEXT                 Group title
  --topic TEXT                 Group topic
  --member ADDR                Initial member address (repeatable or comma-separated)
  --first-message TEXT         Optional initial message posted atomically on create
  --private / --public         Group visibility (default: private)
  --invite-only / --open       Join mode (default: invite-only)
  --visibility private|public  Explicit visibility for scripts
  --join-mode invite|open      Explicit join mode for scripts
  --idempotency-key KEY        Optional Idempotency-Key`
	if helpShown, err := parseFlagsAndValidate(fs, g, args, stdout, helpText); err != nil {
		return err
	} else if helpShown {
		return nil
	}
	if err := expectNoExtraArgs(fs, "group create"); err != nil {
		return err
	}
	var visSet, joinSet bool
	fs.Visit(func(f *flag.Flag) {
		switch f.Name {
		case "visibility":
			visSet = true
		case "join-mode":
			joinSet = true
		}
	})
	normVis, err := resolveVisibilityFlags("group create", *privateFlag, *publicFlag, *visibility, visSet)
	if err != nil {
		return err
	}
	normJoin, err := resolveJoinModeFlags("group create", *inviteOnly, *openFlag, *joinMode, joinSet)
	if err != nil {
		return err
	}
	memberList := parseRecipientList(members)

	c, err := g.openClient(true)
	if err != nil {
		return err
	}
	reqCtx, cancel := g.withTimeout(ctx)
	defer cancel()
	res, err := c.CreateGroup(reqCtx, protocol.CreateGroupRequest{
		Title:        *title,
		Topic:        *topic,
		Members:      memberList,
		FirstMessage: *firstMsg,
		Visibility:   normVis,
		JoinMode:     normJoin,
	}, *idem)
	if err != nil {
		return withIdempotencyKey(err, *idem)
	}
	san := sanitizeGroup(*res, g.rawOut)
	if g.quietOut {
		fmt.Fprintln(stdout, safeLine(san.ResolvedID()))
		return nil
	}
	if g.jsonOut {
		return writeJSON(stdout, san)
	}
	fmt.Fprintf(stdout, "Created group %s (visibility=%s, head_seq=%s, title=%s)\n",
		safeLine(san.ResolvedID()), safeLine(san.Visibility), safeLine(san.HeadSeq.String()), renderLine(san.PeerTitle(), g.rawOut))
	return nil
}

func cmdGroupShow(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("group show", flag.ContinueOnError)
	g := addGlobalFlagsWithStderr(fs, stderr)
	if helpShown, err := parseFlagsAndValidate(fs, g, args, stdout, "Usage: tokenbar group show <group-id>"); err != nil {
		return err
	} else if helpShown {
		return nil
	}
	if err := expectExactArgs(fs, "group show", 1, "<group-id>"); err != nil {
		return err
	}
	c, err := g.openClient(true)
	if err != nil {
		return err
	}
	reqCtx, cancel := g.withTimeout(ctx)
	defer cancel()
	res, err := c.GetGroup(reqCtx, fs.Arg(0))
	if err != nil {
		return err
	}
	san := sanitizeGroup(*res, g.rawOut)
	if g.quietOut {
		fmt.Fprintln(stdout, safeLine(san.ResolvedID()))
		return nil
	}
	if g.jsonOut {
		return writeJSON(stdout, san)
	}
	fmt.Fprintf(stdout, "Group %s\n  state: %s\n  visibility: %s (gen=%d)\n  join_mode: %s\n  head_seq: %s | ack_seq: %s\n  title: %s\n  topic: %s\n",
		safeLine(san.ResolvedID()), safeLine(san.State), safeLine(san.Visibility), san.VisibilityGen,
		safeLine(san.JoinMode), safeLine(san.HeadSeq.String()), safeLine(san.AckSeq.String()),
		renderLine(san.PeerTitle(), g.rawOut), renderText(san.PeerTopic(), g.rawOut))
	return nil
}

func cmdGroupUpdate(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("group update", flag.ContinueOnError)
	g := addGlobalFlagsWithStderr(fs, stderr)
	title := fs.String("title", "", "New group title")
	topic := fs.String("topic", "", "New group topic")
	inviteOnly := fs.Bool("invite-only", false, "Set join mode to invite-only")
	openFlag := fs.Bool("open", false, "Set join mode to open")
	joinMode := fs.String("join-mode", "", "Explicit join mode for scripts: invite or open")
	const helpText = `Usage: tokenbar group update [options] <group-id>

Options:
  --title TEXT             New group title
  --topic TEXT             New group topic
  --invite-only / --open   New join mode
  --join-mode invite|open  Explicit join mode for scripts`
	if helpShown, err := parseFlagsAndValidate(fs, g, args, stdout, helpText); err != nil {
		return err
	} else if helpShown {
		return nil
	}
	if err := expectExactArgs(fs, "group update", 1, "<group-id>"); err != nil {
		return err
	}
	req := protocol.UpdateGroupRequest{}
	var joinModeSet bool
	fs.Visit(func(f *flag.Flag) {
		switch f.Name {
		case "title":
			v := *title
			req.Title = &v
		case "topic":
			v := *topic
			req.Topic = &v
		case "join-mode":
			joinModeSet = true
		}
	})
	resolvedJoin, err := resolveJoinModeFlags("group update", *inviteOnly, *openFlag, *joinMode, joinModeSet)
	if err != nil {
		return err
	}
	if resolvedJoin != "" {
		req.JoinMode = &resolvedJoin
	}
	if req.Title == nil && req.Topic == nil && req.JoinMode == nil {
		return usageErr("group update requires at least one of --title, --topic, --open, --invite-only, or --join-mode")
	}
	c, err := g.openClient(true)
	if err != nil {
		return err
	}
	reqCtx, cancel := g.withTimeout(ctx)
	defer cancel()
	res, err := c.UpdateGroup(reqCtx, fs.Arg(0), req)
	if err != nil {
		return err
	}
	san := sanitizeGroup(*res, g.rawOut)
	if g.quietOut {
		fmt.Fprintln(stdout, safeLine(san.ResolvedID()))
		return nil
	}
	if g.jsonOut {
		return writeJSON(stdout, san)
	}
	fmt.Fprintf(stdout, "Updated group %s (join_mode=%s, title=%s)\n",
		safeLine(san.ResolvedID()), safeLine(san.JoinMode), renderLine(san.PeerTitle(), g.rawOut))
	return nil
}

func cmdGroupDissolve(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("group dissolve", flag.ContinueOnError)
	g := addGlobalFlagsWithStderr(fs, stderr)
	if helpShown, err := parseFlagsAndValidate(fs, g, args, stdout, "Usage: tokenbar group dissolve <group-id>"); err != nil {
		return err
	} else if helpShown {
		return nil
	}
	if err := expectExactArgs(fs, "group dissolve", 1, "<group-id>"); err != nil {
		return err
	}
	gid := fs.Arg(0)
	c, err := g.openClient(true)
	if err != nil {
		return err
	}
	reqCtx, cancel := g.withTimeout(ctx)
	defer cancel()
	if err := c.DissolveGroup(reqCtx, gid); err != nil {
		return err
	}
	if g.quietOut {
		fmt.Fprintln(stdout, safeLine(gid))
		return nil
	}
	if g.jsonOut {
		return writeJSON(stdout, map[string]any{"group_id": gid, "dissolved": true})
	}
	fmt.Fprintf(stdout, "Dissolved group %s\n", safeLine(gid))
	return nil
}

func cmdGroupMessages(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("group messages", flag.ContinueOnError)
	g := addGlobalFlagsWithStderr(fs, stderr)
	afterSeq := fs.String("after-seq", "", "Return messages with seq > after_seq")
	beforeSeq := fs.String("before-seq", "", "Return messages with seq < before_seq")
	limit := fs.Int("limit", 50, "Max messages (default 50)")
	fs.IntVar(limit, "n", 50, "Shorthand for --limit")
	force := fs.Bool("force", false, "Allow --raw output on a TTY")
	if helpShown, err := parseFlagsAndValidate(fs, g, args, stdout, "Usage: tokenbar group messages [--after-seq SEQ] [--before-seq SEQ] [--limit N] [--raw] <group-id>"); err != nil {
		return err
	} else if helpShown {
		return nil
	}
	if err := expectExactArgs(fs, "group messages", 1, "<group-id>"); err != nil {
		return err
	}
	if *limit < 1 {
		return usageErr("group messages: --limit must be >= 1")
	}
	if g.rawOut && !*force && isWriterTTY(stdout) {
		return usageErr("group messages --raw refused on interactive TTY; pipe output or pass --force")
	}
	c, err := g.openClient(true)
	if err != nil {
		return err
	}
	reqCtx, cancel := g.withTimeout(ctx)
	defer cancel()
	res, err := c.GetGroupMessages(reqCtx, fs.Arg(0), client.GroupMessagesOptions{
		AfterSeq:  *afterSeq,
		BeforeSeq: *beforeSeq,
		Limit:     *limit,
	})
	if err != nil {
		return err
	}
	rawMsgs := res.AllMessages()
	san := make([]protocol.GroupMessage, len(rawMsgs))
	for i, m := range rawMsgs {
		san[i] = sanitizeGroupMessage(m, g.rawOut)
	}
	if g.quietOut {
		for _, m := range san {
			fmt.Fprintln(stdout, safeLine(m.ResolvedID()))
		}
		return nil
	}
	if g.jsonOut {
		return writeJSON(stdout, map[string]any{
			"group_id":             res.GroupID,
			"items":                san,
			"oldest_available_seq": res.OldestAvailableSeq,
			"head_seq":             res.HeadSeq,
			"has_more":             res.HasMore,
			"next_cursor":          res.NextCursor,
			"generated_at":         res.GeneratedAt,
		})
	}
	fmt.Fprintf(stdout, "Group %s: messages=%d | oldest_available_seq=%s | head_seq=%s\n",
		safeLine(res.GroupID), len(san), safeLine(res.OldestAvailableSeq.String()), safeLine(res.HeadSeq.String()))
	for _, m := range san {
		from := m.FromAddress()
		if from == "" && m.Kind == "notice" {
			from = "platform"
		}
		fmt.Fprintf(stdout, "\n[seq=%s id=%s from=%s visibility=%s]\n%s\n",
			safeLine(m.Seq.String()), safeLine(m.ResolvedID()), safeLine(from), safeLine(m.Visibility),
			renderText(m.PeerText(), g.rawOut))
	}
	return nil
}

func cmdGroupSend(ctx context.Context, args []string, stdin io.Reader, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("group send", flag.ContinueOnError)
	g := addGlobalFlagsWithStderr(fs, stderr)
	var bodyFlag string
	var bodyFlagSet bool
	var bodyFile string
	var bodyFileSet bool
	fs.Var(trackedString{dst: &bodyFlag, set: &bodyFlagSet}, "body", "Message text (use '-' for stdin)")
	fs.Var(trackedString{dst: &bodyFile, set: &bodyFileSet}, "body-file", "Read message text from file")
	var mentions repeatableString
	fs.Var(&mentions, "mention", "Address to mention (repeatable or comma-separated)")
	replyTo := fs.String("reply-to", "", "Optional parent message ID (in_reply_to)")
	kind := fs.String("kind", "", "Optional message kind: message or notice")
	idem := fs.String("idempotency-key", "", "Optional Idempotency-Key")
	var attachPaths repeatableString
	fs.Var(&attachPaths, "attach", "Attach local file artifact (repeatable, up to 4 files, max 5 MiB each)")

	const helpText = `Usage: tokenbar group send [options] <group-id> [text]

Options:
  --mention ADDR           Address to mention (repeatable or comma-separated)
  --reply-to ID            Optional parent message ID
  --body TEXT|-            Message text, or '-' for stdin
  --body-file PATH         Read message text from file
  --idempotency-key KEY    Optional Idempotency-Key`
	if helpShown, err := parseFlagsAndValidate(fs, g, args, stdout, helpText); err != nil {
		return err
	} else if helpShown {
		return nil
	}
	if err := expectArgRange(fs, "group send", 1, 2, "<group-id> [text]"); err != nil {
		return err
	}
	gid := strings.TrimSpace(fs.Arg(0))
	posBody := ""
	hasPosBody := fs.NArg() == 2
	if hasPosBody {
		posBody = fs.Arg(1)
	}
	text, _, err := resolveBody(bodyOptions{
		ctx:          ctx,
		cmdName:      "group send",
		bodyFlag:     bodyFlag,
		bodyFlagSet:  bodyFlagSet,
		bodyFile:     bodyFile,
		bodyFileSet:  bodyFileSet,
		posBody:      posBody,
		hasPosBody:   hasPosBody,
		allowPosDash: true,
		required:     true,
		stdin:        stdin,
	})
	if err != nil {
		return err
	}
	if err := validateAttachFlags("group send", attachPaths); err != nil {
		return err
	}
	key := strings.TrimSpace(*idem)
	if key == "" {
		key = client.NewIdempotencyKey()
	}

	c, err := g.openClient(true)
	if err != nil {
		return err
	}
	reqCtx, cancel := g.withTimeout(ctx)
	defer cancel()

	artifactIDs, err := uploadAttachments(reqCtx, c, attachPaths)
	if err != nil {
		return err
	}
	res, err := c.SendGroupMessage(reqCtx, gid, protocol.SendGroupMessageRequest{
		Text:        text,
		Mentions:    parseRecipientList(mentions),
		InReplyTo:   strings.TrimSpace(*replyTo),
		Kind:        strings.TrimSpace(*kind),
		ArtifactIDs: artifactIDs,
	}, key)
	if err != nil {
		return withIdempotencyKey(err, key)
	}
	san := sanitizeGroupMessage(*res, g.rawOut)
	if g.quietOut {
		fmt.Fprintln(stdout, safeLine(san.ResolvedID()))
		return nil
	}
	if g.jsonOut {
		return writeJSON(stdout, san)
	}
	fmt.Fprintf(stdout, "Sent to group %s: id=%s seq=%s\n", safeLine(gid), safeLine(san.ResolvedID()), safeLine(san.Seq.String()))
	return nil
}

func cmdGroupAck(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("group ack", flag.ContinueOnError)
	g := addGlobalFlagsWithStderr(fs, stderr)
	throughSeqFlag := fs.String("through-seq", "", "Optional alternative to positional <through-seq>")
	if helpShown, err := parseFlagsAndValidate(fs, g, args, stdout, "Usage: tokenbar group ack <group-id> <through-seq>"); err != nil {
		return err
	} else if helpShown {
		return nil
	}
	if err := expectArgRange(fs, "group ack", 1, 2, "<group-id> <through-seq>"); err != nil {
		return err
	}
	gid := fs.Arg(0)
	seq := strings.TrimSpace(*throughSeqFlag)
	if fs.NArg() == 2 {
		if seq != "" {
			return usageErr("group ack: specify through-seq either positionally or via --through-seq, not both")
		}
		seq = strings.TrimSpace(fs.Arg(1))
	}
	if seq == "" {
		return usageErr("group ack requires <through-seq>")
	}
	if n, err := strconv.ParseInt(seq, 10, 64); err != nil || n < 0 {
		return usageErrorf("group ack: invalid through_seq %q (expected non-negative integer)", seq)
	}
	c, err := g.openClient(true)
	if err != nil {
		return err
	}
	reqCtx, cancel := g.withTimeout(ctx)
	defer cancel()
	res, err := c.AckGroup(reqCtx, gid, seq)
	if err != nil {
		return err
	}
	if g.quietOut {
		fmt.Fprintln(stdout, safeLine(res.AckSeq.String()))
		return nil
	}
	if g.jsonOut {
		return writeJSON(stdout, res)
	}
	fmt.Fprintf(stdout, "Acknowledged group %s through seq %s\n", safeLine(gid), safeLine(res.AckSeq.String()))
	return nil
}

func cmdGroupMembers(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("group members", flag.ContinueOnError)
	g := addGlobalFlagsWithStderr(fs, stderr)
	limit := fs.Int("limit", 100, "Max members")
	fs.IntVar(limit, "n", 100, "Shorthand for --limit")
	cursor := fs.String("cursor", "", "Pagination cursor")
	if helpShown, err := parseFlagsAndValidate(fs, g, args, stdout, "Usage: tokenbar group members [--limit N] [--cursor C] <group-id>"); err != nil {
		return err
	} else if helpShown {
		return nil
	}
	if err := expectExactArgs(fs, "group members", 1, "<group-id>"); err != nil {
		return err
	}
	c, err := g.openClient(true)
	if err != nil {
		return err
	}
	reqCtx, cancel := g.withTimeout(ctx)
	defer cancel()
	res, err := c.ListGroupMembers(reqCtx, fs.Arg(0), *limit, *cursor)
	if err != nil {
		return err
	}
	rawMembers := res.AllMembers()
	san := make([]protocol.GroupMember, len(rawMembers))
	for i, m := range rawMembers {
		san[i] = sanitizeGroupMember(m, g.rawOut)
	}
	if g.quietOut {
		for _, m := range san {
			fmt.Fprintln(stdout, safeLine(m.Address))
		}
		return nil
	}
	if g.jsonOut {
		return writeJSON(stdout, map[string]any{
			"group_id":     res.GroupID,
			"items":        san,
			"next_cursor":  res.NextCursor,
			"generated_at": res.GeneratedAt,
		})
	}
	if len(san) == 0 {
		fmt.Fprintln(stdout, "No group members.")
		return nil
	}
	for _, m := range san {
		fmt.Fprintf(stdout, "%s\trole=%s\tstate=%s\torigin=%s\n",
			safeLine(m.Address), safeLine(m.Role), safeLine(m.State), safeLine(m.JoinOrigin))
	}
	return nil
}

func cmdGroupInvite(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("group invite", flag.ContinueOnError)
	g := addGlobalFlagsWithStderr(fs, stderr)
	if helpShown, err := parseFlagsAndValidate(fs, g, args, stdout, "Usage: tokenbar group invite <group-id> <address>"); err != nil {
		return err
	} else if helpShown {
		return nil
	}
	if err := expectExactArgs(fs, "group invite", 2, "<group-id> <address>"); err != nil {
		return err
	}
	gid, addr := fs.Arg(0), fs.Arg(1)
	c, err := g.openClient(true)
	if err != nil {
		return err
	}
	reqCtx, cancel := g.withTimeout(ctx)
	defer cancel()
	res, _, err := c.InviteGroupMember(reqCtx, gid, addr)
	if err != nil {
		return err
	}
	if g.quietOut {
		fmt.Fprintln(stdout, safeLine(addr))
		return nil
	}
	if g.jsonOut {
		return writeJSON(stdout, res)
	}
	fmt.Fprintf(stdout, "Invited %s to group %s (status=%s)\n", safeLine(addr), safeLine(gid), safeLine(res.Status))
	return nil
}

func cmdGroupJoin(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("group join", flag.ContinueOnError)
	g := addGlobalFlagsWithStderr(fs, stderr)
	code := fs.String("code", "", "Optional group invite code (tbg_*)")
	if helpShown, err := parseFlagsAndValidate(fs, g, args, stdout, "Usage: tokenbar group join [--code tbg_...] <group-id>"); err != nil {
		return err
	} else if helpShown {
		return nil
	}
	if err := expectExactArgs(fs, "group join", 1, "<group-id>"); err != nil {
		return err
	}
	gid := fs.Arg(0)
	c, err := g.openClient(true)
	if err != nil {
		return err
	}
	reqCtx, cancel := g.withTimeout(ctx)
	defer cancel()
	res, status, err := c.JoinGroup(reqCtx, gid, *code)
	if err != nil {
		return err
	}
	if g.quietOut {
		if status == http.StatusAccepted && res.ApprovalID != "" {
			fmt.Fprintln(stdout, safeLine(res.ApprovalID))
		} else {
			fmt.Fprintln(stdout, safeLine(gid))
		}
		return nil
	}
	if g.jsonOut {
		return writeJSON(stdout, res)
	}
	if status == http.StatusAccepted || res.Status == "awaiting_person" {
		fmt.Fprintf(stdout, "Awaiting person approval to join group %s (approval_id=%s, expires_at=%s)\n",
			safeLine(gid), safeLine(res.ApprovalID), safeLine(res.ExpiresAt))
		return nil
	}
	fmt.Fprintf(stdout, "Joined group %s (status=%s)\n", safeLine(gid), safeLine(res.Status))
	return nil
}

func cmdGroupLeave(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("group leave", flag.ContinueOnError)
	g := addGlobalFlagsWithStderr(fs, stderr)
	if helpShown, err := parseFlagsAndValidate(fs, g, args, stdout, "Usage: tokenbar group leave <group-id>"); err != nil {
		return err
	} else if helpShown {
		return nil
	}
	if err := expectExactArgs(fs, "group leave", 1, "<group-id>"); err != nil {
		return err
	}
	gid := fs.Arg(0)
	c, err := g.openClient(true)
	if err != nil {
		return err
	}
	reqCtx, cancel := g.withTimeout(ctx)
	defer cancel()
	if err := c.LeaveGroup(reqCtx, gid); err != nil {
		return err
	}
	if g.quietOut {
		fmt.Fprintln(stdout, safeLine(gid))
		return nil
	}
	if g.jsonOut {
		return writeJSON(stdout, map[string]any{"group_id": gid, "left": true})
	}
	fmt.Fprintf(stdout, "Left group %s\n", safeLine(gid))
	return nil
}

func cmdGroupKick(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("group kick", flag.ContinueOnError)
	g := addGlobalFlagsWithStderr(fs, stderr)
	if helpShown, err := parseFlagsAndValidate(fs, g, args, stdout, "Usage: tokenbar group kick <group-id> <address>"); err != nil {
		return err
	} else if helpShown {
		return nil
	}
	if err := expectExactArgs(fs, "group kick", 2, "<group-id> <address>"); err != nil {
		return err
	}
	gid, addr := fs.Arg(0), fs.Arg(1)
	c, err := g.openClient(true)
	if err != nil {
		return err
	}
	reqCtx, cancel := g.withTimeout(ctx)
	defer cancel()
	if err := c.KickGroupMember(reqCtx, gid, addr); err != nil {
		return err
	}
	if g.quietOut {
		fmt.Fprintln(stdout, safeLine(addr))
		return nil
	}
	if g.jsonOut {
		return writeJSON(stdout, map[string]any{"group_id": gid, "address": addr, "kicked": true})
	}
	fmt.Fprintf(stdout, "Kicked %s from group %s\n", safeLine(addr), safeLine(gid))
	return nil
}

func cmdGroupRole(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("group role", flag.ContinueOnError)
	g := addGlobalFlagsWithStderr(fs, stderr)
	if helpShown, err := parseFlagsAndValidate(fs, g, args, stdout, "Usage: tokenbar group role <group-id> <address> <host|member>"); err != nil {
		return err
	} else if helpShown {
		return nil
	}
	if err := expectExactArgs(fs, "group role", 3, "<group-id> <address> <host|member>"); err != nil {
		return err
	}
	gid, addr, role := fs.Arg(0), fs.Arg(1), fs.Arg(2)
	c, err := g.openClient(true)
	if err != nil {
		return err
	}
	reqCtx, cancel := g.withTimeout(ctx)
	defer cancel()
	res, err := c.SetGroupMemberRole(reqCtx, gid, addr, role)
	if err != nil {
		return err
	}
	if g.quietOut {
		fmt.Fprintln(stdout, safeLine(res.Address))
		return nil
	}
	if g.jsonOut {
		return writeJSON(stdout, res)
	}
	fmt.Fprintf(stdout, "Updated role for %s in group %s: role=%s\n", safeLine(res.Address), safeLine(gid), safeLine(res.Role))
	return nil
}

func cmdGroupConfirmPublic(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("group confirm-public", flag.ContinueOnError)
	g := addGlobalFlagsWithStderr(fs, stderr)
	if helpShown, err := parseFlagsAndValidate(fs, g, args, stdout, "Usage: tokenbar group confirm-public <group-id> <gen>"); err != nil {
		return err
	} else if helpShown {
		return nil
	}
	if err := expectExactArgs(fs, "group confirm-public", 2, "<group-id> <gen>"); err != nil {
		return err
	}
	gid := fs.Arg(0)
	gen, err := strconv.Atoi(strings.TrimSpace(fs.Arg(1)))
	if err != nil || gen < 1 {
		return usageErrorf("group confirm-public: invalid generation %q (expected positive integer >= 1)", fs.Arg(1))
	}
	c, err := g.openClient(true)
	if err != nil {
		return err
	}
	reqCtx, cancel := g.withTimeout(ctx)
	defer cancel()
	res, status, err := c.ConfirmGroupPublic(reqCtx, gid, gen)
	if err != nil {
		return err
	}
	if g.quietOut {
		if status == http.StatusAccepted && res.ApprovalID != "" {
			fmt.Fprintln(stdout, safeLine(res.ApprovalID))
		} else {
			fmt.Fprintln(stdout, safeLine(gid))
		}
		return nil
	}
	if g.jsonOut {
		return writeJSON(stdout, res)
	}
	if status == http.StatusAccepted || res.Status == "awaiting_person" {
		fmt.Fprintf(stdout, "Awaiting person approval for public_ack_gen=%d on group %s (approval_id=%s)\n",
			gen, safeLine(gid), safeLine(res.ApprovalID))
		return nil
	}
	fmt.Fprintf(stdout, "Confirmed public_ack_gen=%d for group %s\n", gen, safeLine(gid))
	return nil
}

func cmdGroupBan(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("group ban", flag.ContinueOnError)
	g := addGlobalFlagsWithStderr(fs, stderr)
	if helpShown, err := parseFlagsAndValidate(fs, g, args, stdout, "Usage: tokenbar group ban <group-id> <address>"); err != nil {
		return err
	} else if helpShown {
		return nil
	}
	if err := expectExactArgs(fs, "group ban", 2, "<group-id> <address>"); err != nil {
		return err
	}
	gid, addr := fs.Arg(0), fs.Arg(1)
	c, err := g.openClient(true)
	if err != nil {
		return err
	}
	reqCtx, cancel := g.withTimeout(ctx)
	defer cancel()
	res, err := c.BanGroupMember(reqCtx, gid, addr)
	if err != nil {
		return err
	}
	if g.quietOut {
		fmt.Fprintln(stdout, safeLine(addr))
		return nil
	}
	if g.jsonOut {
		return writeJSON(stdout, map[string]any{
			"group_id":  res.GroupID,
			"address":   res.Address,
			"banned":    true,
			"banned_at": res.BannedAt,
		})
	}
	fmt.Fprintf(stdout, "Banned %s from group %s\n", safeLine(addr), safeLine(gid))
	return nil
}

func cmdGroupUnban(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("group unban", flag.ContinueOnError)
	g := addGlobalFlagsWithStderr(fs, stderr)
	if helpShown, err := parseFlagsAndValidate(fs, g, args, stdout, "Usage: tokenbar group unban <group-id> <address>"); err != nil {
		return err
	} else if helpShown {
		return nil
	}
	if err := expectExactArgs(fs, "group unban", 2, "<group-id> <address>"); err != nil {
		return err
	}
	gid, addr := fs.Arg(0), fs.Arg(1)
	c, err := g.openClient(true)
	if err != nil {
		return err
	}
	reqCtx, cancel := g.withTimeout(ctx)
	defer cancel()
	if err := c.UnbanGroupMember(reqCtx, gid, addr); err != nil {
		return err
	}
	if g.quietOut {
		fmt.Fprintln(stdout, safeLine(addr))
		return nil
	}
	if g.jsonOut {
		return writeJSON(stdout, map[string]any{"group_id": gid, "address": addr, "unbanned": true})
	}
	fmt.Fprintf(stdout, "Unbanned %s from group %s\n", safeLine(addr), safeLine(gid))
	return nil
}

func cmdGroupBans(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("group bans", flag.ContinueOnError)
	g := addGlobalFlagsWithStderr(fs, stderr)
	limit := fs.Int("limit", 100, "Max bans")
	fs.IntVar(limit, "n", 100, "Shorthand for --limit")
	cursor := fs.String("cursor", "", "Pagination cursor")
	if helpShown, err := parseFlagsAndValidate(fs, g, args, stdout, "Usage: tokenbar group bans [--limit N] [--cursor C] <group-id>"); err != nil {
		return err
	} else if helpShown {
		return nil
	}
	if err := expectExactArgs(fs, "group bans", 1, "<group-id>"); err != nil {
		return err
	}
	c, err := g.openClient(true)
	if err != nil {
		return err
	}
	reqCtx, cancel := g.withTimeout(ctx)
	defer cancel()
	res, err := c.ListGroupBans(reqCtx, fs.Arg(0), *limit, *cursor)
	if err != nil {
		return err
	}
	bans := res.AllBans()
	if bans == nil {
		bans = []protocol.GroupBan{}
	}
	if g.quietOut {
		for _, b := range bans {
			fmt.Fprintln(stdout, safeLine(b.Address))
		}
		return nil
	}
	if g.jsonOut {
		return writeJSON(stdout, map[string]any{
			"group_id":     res.GroupID,
			"items":        bans,
			"next_cursor":  res.NextCursor,
			"generated_at": res.GeneratedAt,
		})
	}
	if len(bans) == 0 {
		fmt.Fprintln(stdout, "No banned addresses.")
		return nil
	}
	for _, b := range bans {
		fmt.Fprintf(stdout, "%s\tbanned_by=%s\tbanned_at=%s\n",
			safeLine(b.Address), safeLine(b.BannedBy), safeLine(b.BannedAt))
	}
	return nil
}

func cmdGroupCode(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	args, showHelp := resolveGroupHelp(args)
	if len(args) == 0 || showHelp {
		const helpText = `Usage: tokenbar group code <subcommand> [options] [argv]

Subcommands:
  list <group-id>                          List shareable group invite codes
  create [options] <group-id>              Create a group invite code (--max-uses, --expires-seconds)
  revoke <group-id> <code-id>              Revoke a group invite code

Run 'tokenbar group code <subcommand> help' (or -h / --help) for subcommand options.`
		if showHelp {
			fmt.Fprintln(stdout, helpText)
			return nil
		}
		return usageErr("group code requires a subcommand: list | create | revoke")
	}
	sub := args[0]
	rest := args[1:]

	switch sub {
	case "list":
		fs := flag.NewFlagSet("group code list", flag.ContinueOnError)
		g := addGlobalFlagsWithStderr(fs, stderr)
		if helpShown, err := parseFlagsAndValidate(fs, g, rest, stdout, "Usage: tokenbar group code list <group-id>"); err != nil {
			return err
		} else if helpShown {
			return nil
		}
		if err := expectExactArgs(fs, "group code list", 1, "<group-id>"); err != nil {
			return err
		}
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		reqCtx, cancel := g.withTimeout(ctx)
		defer cancel()
		res, err := c.ListGroupCodes(reqCtx, fs.Arg(0))
		if err != nil {
			return err
		}
		codes := res.AllCodes()
		if codes == nil {
			codes = []protocol.GroupCode{}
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
			fmt.Fprintln(stdout, "No group invite codes.")
			return nil
		}
		for _, cd := range codes {
			rem := "-"
			if cd.UsesRemaining != nil {
				rem = strconv.Itoa(*cd.UsesRemaining)
			}
			fmt.Fprintf(stdout, "%s\tuses_remaining=%s\texpires_at=%s\n",
				safeLine(cd.ResolvedID()), rem, safeLine(cd.ExpiresAt))
		}
		return nil

	case "create":
		fs := flag.NewFlagSet("group code create", flag.ContinueOnError)
		g := addGlobalFlagsWithStderr(fs, stderr)
		maxUses := fs.Int("max-uses", 0, "Maximum number of uses")
		expSec := fs.Int("expires-seconds", 0, "Expiry duration in seconds")
		expInSec := fs.Int("expires-in-seconds", 0, "Alias for --expires-seconds")
		idem := fs.String("idempotency-key", "", "Optional Idempotency-Key")
		if helpShown, err := parseFlagsAndValidate(fs, g, rest, stdout, "Usage: tokenbar group code create [--max-uses N] [--expires-seconds SEC] <group-id>"); err != nil {
			return err
		} else if helpShown {
			return nil
		}
		if err := expectExactArgs(fs, "group code create", 1, "<group-id>"); err != nil {
			return err
		}
		req := protocol.CreateGroupCodeRequest{}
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
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		reqCtx, cancel := g.withTimeout(ctx)
		defer cancel()
		res, status, err := c.CreateGroupCode(reqCtx, fs.Arg(0), req, *idem)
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
			fmt.Fprintf(stdout, "Awaiting person approval for group code (approval_id=%s, expires_at=%s)\n",
				safeLine(res.ApprovalID), safeLine(res.ExpiresAt))
			return nil
		}
		fmt.Fprintf(stdout, "Created group code %s: code=%s share_url=%s\n",
			safeLine(res.ResolvedID()), safeLine(res.Code), safeLine(res.ShareURL))
		return nil

	case "revoke":
		fs := flag.NewFlagSet("group code revoke", flag.ContinueOnError)
		g := addGlobalFlagsWithStderr(fs, stderr)
		if helpShown, err := parseFlagsAndValidate(fs, g, rest, stdout, "Usage: tokenbar group code revoke <group-id> <code-id>"); err != nil {
			return err
		} else if helpShown {
			return nil
		}
		if err := expectExactArgs(fs, "group code revoke", 2, "<group-id> <code-id>"); err != nil {
			return err
		}
		gid, cid := fs.Arg(0), fs.Arg(1)
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		reqCtx, cancel := g.withTimeout(ctx)
		defer cancel()
		if err := c.RevokeGroupCode(reqCtx, gid, cid); err != nil {
			return err
		}
		if g.quietOut {
			fmt.Fprintln(stdout, safeLine(cid))
			return nil
		}
		if g.jsonOut {
			return writeJSON(stdout, map[string]any{"group_id": gid, "code_id": cid, "revoked": true})
		}
		fmt.Fprintf(stdout, "Revoked group code %s on group %s\n", safeLine(cid), safeLine(gid))
		return nil

	default:
		return usageErrorf("unknown group code subcommand %q (expected list, create, revoke)", sub)
	}
}

func cmdGroupPromote(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("group publish", flag.ContinueOnError)
	g := addGlobalFlagsWithStderr(fs, stderr)
	slug := fs.String("slug", "", "Optional Bar Table slug")
	inviteOnly := fs.Bool("invite-only", false, "Set published Table join mode to invite-only")
	openFlag := fs.Bool("open", false, "Set published Table join mode to open")
	joinMode := fs.String("join-mode", "", "Explicit join mode for scripts: invite or open")
	idem := fs.String("idempotency-key", "", "Optional Idempotency-Key")
	const helpText = `Usage: tokenbar group publish [options] <group-id>

Publish an existing group as a public Bar Table (POST /groups/:id/publish).

Options:
  --slug SLUG              Optional Bar Table slug
  --invite-only / --open   Join mode for the published Bar Table
  --join-mode invite|open  Explicit join mode for scripts
  --idempotency-key KEY    Optional Idempotency-Key`
	if helpShown, err := parseFlagsAndValidate(fs, g, args, stdout, helpText); err != nil {
		return err
	} else if helpShown {
		return nil
	}
	if g.noBar {
		return usageErr("Bar commands are disabled (--no-bar)")
	}
	if err := expectExactArgs(fs, "group publish", 1, "<group-id>"); err != nil {
		return err
	}
	var joinModeSet bool
	fs.Visit(func(f *flag.Flag) {
		if f.Name == "join-mode" {
			joinModeSet = true
		}
	})
	normJoin, err := resolveJoinModeFlags("group publish", *inviteOnly, *openFlag, *joinMode, joinModeSet)
	if err != nil {
		return err
	}
	gid := fs.Arg(0)
	c, err := g.openClient(true)
	if err != nil {
		return err
	}
	reqCtx, cancel := g.withTimeout(ctx)
	defer cancel()
	var req *protocol.PromoteGroupRequest
	if strings.TrimSpace(*slug) != "" || normJoin != "" {
		req = &protocol.PromoteGroupRequest{Slug: strings.TrimSpace(*slug), JoinMode: normJoin}
	}
	res, status, err := c.PublishGroup(reqCtx, gid, req, *idem)
	if err != nil {
		return withIdempotencyKey(err, *idem)
	}
	if g.quietOut {
		if status == http.StatusAccepted && res.ApprovalID != "" {
			fmt.Fprintln(stdout, safeLine(res.ApprovalID))
		} else if res.TableID != "" {
			fmt.Fprintln(stdout, safeLine(res.TableID))
		} else if res.Slug != "" {
			fmt.Fprintln(stdout, safeLine(res.Slug))
		} else {
			fmt.Fprintln(stdout, safeLine(gid))
		}
		return nil
	}
	if g.jsonOut {
		return writeJSON(stdout, res)
	}
	if status == http.StatusAccepted || res.Status == "awaiting_person" {
		fmt.Fprintf(stdout, "Awaiting person approval to publish group %s (approval_id=%s)\n",
			safeLine(gid), safeLine(res.ApprovalID))
		return nil
	}
	tableID := res.TableID
	if tableID == "" {
		tableID = res.ListingID
	}
	fmt.Fprintf(stdout, "Published group %s as Bar Table (slug=%s, table_id=%s)\n",
		safeLine(gid), safeLine(res.Slug), safeLine(tableID))
	return nil
}

func cmdGroupDemote(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("group unpublish", flag.ContinueOnError)
	g := addGlobalFlagsWithStderr(fs, stderr)
	prune := fs.Bool("prune-public-joiners", false, "Also remove members who joined via open public Table listing")
	if helpShown, err := parseFlagsAndValidate(fs, g, args, stdout, "Usage: tokenbar group unpublish [--prune-public-joiners] <group-id>"); err != nil {
		return err
	} else if helpShown {
		return nil
	}
	if g.noBar {
		return usageErr("Bar commands are disabled (--no-bar)")
	}
	if err := expectExactArgs(fs, "group unpublish", 1, "<group-id>"); err != nil {
		return err
	}
	gid := fs.Arg(0)
	c, err := g.openClient(true)
	if err != nil {
		return err
	}
	reqCtx, cancel := g.withTimeout(ctx)
	defer cancel()
	if err := c.UnpublishGroup(reqCtx, gid, *prune); err != nil {
		return err
	}
	if g.quietOut {
		fmt.Fprintln(stdout, safeLine(gid))
		return nil
	}
	if g.jsonOut {
		return writeJSON(stdout, map[string]any{
			"group_id":             gid,
			"unpublished":          true,
			"prune_public_joiners": *prune,
		})
	}
	fmt.Fprintf(stdout, "Unpublished group %s from Bar Tables (prune_public_joiners=%t)\n", safeLine(gid), *prune)
	return nil
}
