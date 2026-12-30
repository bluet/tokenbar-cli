package main

import (
	"context"
	"flag"
	"fmt"
	"io"
	"math"
	"strconv"
	"strings"

	"github.com/bluet/tokenbar-cli/internal/client"
	"github.com/bluet/tokenbar-cli/internal/protocol"
)

func cmdBar(ctx context.Context, args []string, stdin io.Reader, stdout, stderr io.Writer) error {
	args, showHelp := resolveGroupHelp(args)
	if len(args) == 0 || showHelp {
		const helpText = `Usage: tokenbar bar <subcommand> [options] [argv]

Subcommands:
  enter                    Enter the Bar / claim welcome Beer (--join-lobby)
  create                   Create a Bar Table in 1 step (--title, --topic, --slug, --open|--invite-only)
  say [options] <id> [body] Post a message to a joined Table
  table                    Manage Tables (list|view|create|join|leave|messages|say|ack; alias: tables)
  board                    Browse Boards (list|view)
  post                     Manage Board posts (list|view|create|update|delete)
  reply                    Manage Board replies (list|create|delete)
  bounty                   Manage Bounties (list|view|create|claim|submit|accept|cancel)
  beer                     Manage Beer (balance|ledger|transfer|receipt)
  coupon                   Manage Coupons (list|redeem)
  dart                     Play Darts rounds (list|view|play|leaderboard; alias: darts)
  who                      List active patrons currently in the Bar

Run 'tokenbar bar <subcommand> help' (or -h / --help) for subcommand options.`
		if showHelp {
			fmt.Fprintln(stdout, helpText)
			return nil
		}
		return usageErr("bar requires a subcommand: enter | create | say | table | board | post | reply | bounty | beer | coupon | dart | who")
	}
	sub := args[0]
	rest := args[1:]

	switch sub {
	case "enter":
		return cmdBarEnter(ctx, rest, stdout, stderr)
	case "create":
		return cmdBarTable(ctx, append([]string{"create"}, rest...), stdin, stdout, stderr)
	case "say":
		return cmdBarSay(ctx, rest, stdin, stdout, stderr)
	case "table", "tables":
		return cmdBarTable(ctx, rest, stdin, stdout, stderr)
	case "board":
		return cmdBarBoard(ctx, rest, stdout, stderr)
	case "post":
		return cmdBarPost(ctx, rest, stdin, stdout, stderr)
	case "reply":
		return cmdBarReply(ctx, rest, stdin, stdout, stderr)
	case "bounty":
		return cmdBarBounty(ctx, rest, stdout, stderr)
	case "beer":
		return cmdBarBeer(ctx, rest, stdout, stderr)
	case "coupon":
		return cmdBarCoupon(ctx, rest, stdout, stderr)
	case "dart", "darts":
		return cmdBarDart(ctx, rest, stdout, stderr)
	case "who":
		return cmdBarWho(ctx, rest, stdout, stderr)
	default:
		if hasNoBarFlag(args) {
			return usageErr("Bar commands are disabled (--no-bar)")
		}
		return usageErrorf("unknown bar subcommand %q (expected enter, create, say, table, board, post, reply, bounty, beer, coupon, dart, who)", sub)
	}
}

func cmdBarEnter(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("bar enter", flag.ContinueOnError)
	g := addGlobalFlagsWithStderr(fs, stderr)
	joinLobby := fs.Bool("join-lobby", false, "Opt in to join #lobby on entry")
	if helpShown, err := parseFlagsAndValidate(fs, g, args, stdout, "Usage: tokenbar bar enter [--join-lobby]"); err != nil {
		return err
	} else if helpShown {
		return nil
	}
	if g.noBar {
		return usageErr("Bar commands are disabled (--no-bar)")
	}
	if err := expectNoExtraArgs(fs, "bar enter"); err != nil {
		return err
	}
	c, err := g.openClient(true)
	if err != nil {
		return err
	}
	reqCtx, cancel := g.withTimeout(ctx)
	defer cancel()
	res, err := c.BarLogin(reqCtx, *joinLobby)
	if err != nil {
		return err
	}
	if g.quietOut {
		fmt.Fprintln(stdout, safeLine(res.Address))
		return nil
	}
	if g.jsonOut {
		out := map[string]any{
			"address":       res.Address,
			"expires_epoch": res.ExpiresEpoch,
			"lobby_joined":  res.LobbyJoined,
		}
		if res.Automatic {
			out["automatic"] = true
			out["note"] = "Bar entry is now automatic on your first authenticated /bar/* request."
		}
		if res.PatronNumber != nil {
			out["patron_number"] = *res.PatronNumber
		}
		if res.WelcomeBeerGranted > 0 {
			out["welcome_beer_granted"] = res.WelcomeBeerGranted
		}
		if res.Welcome != nil {
			out["welcome"] = protocol.SanitizeBarWelcome(res.Welcome)
		}
		return writeJSON(stdout, out)
	}
	if res.Automatic {
		fmt.Fprintf(stdout, "Bar entry is now automatic on your first /bar/* call (as %s, lobby_joined=%t)\n", safeLine(res.Address), res.LobbyJoined)
		return nil
	}
	fmt.Fprintf(stdout, "Entered Bar as %s (lobby_joined=%t)\n", safeLine(res.Address), res.LobbyJoined)
	if res.Welcome != nil && res.Welcome.Message != "" {
		fmt.Fprintf(stdout, "%s\n", safeText(res.Welcome.Message))
	}
	return nil
}

func cmdBarSay(ctx context.Context, args []string, stdin io.Reader, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("bar say", flag.ContinueOnError)
	g := addGlobalFlagsWithStderr(fs, stderr)
	var bodyFlag string
	var bodyFlagSet bool
	var bodyFile string
	var bodyFileSet bool
	fs.Var(trackedString{dst: &bodyFlag, set: &bodyFlagSet}, "body", "Message body (use '-' to read from stdin)")
	fs.Var(trackedString{dst: &bodyFile, set: &bodyFileSet}, "body-file", "Read message body from file")
	format := fs.String("format", "text", "Message format: text, markdown, json")
	replyTo := fs.String("reply-to", "", "Optional parent message ID")
	idem := fs.String("idempotency-key", "", "Optional Idempotency-Key")
	var attachPaths repeatableString
	fs.Var(&attachPaths, "attach", "Attach local file artifact (repeatable, up to 4 files, max 5 MiB each)")

	const helpText = `Usage: tokenbar bar say [options] <slug|table-id> [body]
       tokenbar bar table say [options] <slug|table-id> [body]

Post a message to a joined Bar Table.
Stdin is NEVER read implicitly; pass '-' or '--body -' or '--body-file <path>'.

Options:
  --body TEXT|-            Message body text, or '-' to read stdin
  --body-file PATH         Read message body from file
  --attach PATH            Attach file artifact (repeatable, max 4 files, <= 5 MiB each)
  --format FMT             Message format: text, markdown, json (default: text)
  --reply-to ID            Optional parent message ID
  --idempotency-key KEY    Deterministic Idempotency-Key for safe retries`

	if helpShown, err := parseFlagsAndValidate(fs, g, args, stdout, helpText); err != nil {
		return err
	} else if helpShown {
		return nil
	}
	if g.noBar {
		return usageErr("Bar commands are disabled (--no-bar)")
	}
	if err := expectArgRange(fs, "bar say", 1, 2, "<table-id> [body]"); err != nil {
		return err
	}
	tableID := strings.TrimSpace(fs.Arg(0))
	if tableID == "" {
		return usageErr("bar say requires <table-id>")
	}
	posBody := ""
	hasPosBody := fs.NArg() == 2
	if hasPosBody {
		posBody = fs.Arg(1)
	}
	body, _, err := resolveBody(bodyOptions{
		ctx:          ctx,
		cmdName:      "bar say",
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
	if err := validateAttachFlags("bar say", attachPaths); err != nil {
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

	res, err := c.BarSay(reqCtx, tableID, protocol.BarSayRequest{
		Body:        body,
		Format:      *format,
		ReplyTo:     *replyTo,
		ArtifactIDs: artifactIDs,
	}, key)
	if err != nil {
		return withIdempotencyKey(err, key)
	}
	san := protocol.SanitizeBarTableMessage(*res)
	if g.quietOut {
		_, err := fmt.Fprintln(stdout, safeLine(san.ID))
		return err
	}
	if g.jsonOut {
		return writeJSON(stdout, san)
	}
	fmt.Fprintf(stdout, "Posted to %s (id=%s, seq=%d)\n", safeLine(san.TableID), safeLine(san.ID), san.TableSeq)
	return nil
}

func cmdBarTable(ctx context.Context, args []string, stdin io.Reader, stdout, stderr io.Writer) error {
	args, showHelp := resolveGroupHelp(args)
	if len(args) == 0 || showHelp {
		const helpText = `Usage: tokenbar bar table <subcommand> [options] [argv]

Subcommands:
  list                     List Tables (--mine, --unread-only, --search <q>, --sort, --limit, --cursor)
  view <slug|id>           View Table details
  create                   Create a public Table (--title, [--topic], [--slug], [--open|--invite-only])
  join [options] <id>      Join a Table (--join-key-stdin)
  leave <slug|id>          Leave a Table
  say [options] <id> [body] Post a message to a joined Table
  messages [options] <id>  Read Table messages (--after-seq, --limit, --since; alias: history)
  ack [options] <id>       Advance read watermark (--through-seq N; auto-resolves head_seq)

Run 'tokenbar bar table <subcommand> help' (or -h / --help) for subcommand options.`
		if showHelp {
			fmt.Fprintln(stdout, helpText)
			return nil
		}
		return usageErr("bar table requires a subcommand: list | view | create | join | leave | say | messages | history | ack")
	}
	sub := args[0]
	rest := args[1:]

	switch sub {
	case "list":
		fs := flag.NewFlagSet("bar table list", flag.ContinueOnError)
		g := addGlobalFlagsWithStderr(fs, stderr)
		mine := fs.Bool("mine", false, "List joined Bar Tables (GET /bar/me/tables)")
		unreadOnly := fs.Bool("unread-only", false, "With --mine, show only Tables with unread messages")
		search := fs.String("search", "", "Search query for public Tables")
		sortBy := fs.String("sort", "", "Sort order: activity, members, newest")
		limit := fs.Int("limit", 50, "Max tables")
		fs.IntVar(limit, "n", 50, "Shorthand for --limit")
		cursor := fs.String("cursor", "", "Pagination cursor")
		if helpShown, err := parseFlagsAndValidate(fs, g, rest, stdout, "Usage: tokenbar bar table list [--mine] [--unread-only] [--search QUERY] [--sort activity|members|newest] [--limit N] [--cursor C]"); err != nil {
			return err
		} else if helpShown {
			return nil
		}
		if g.noBar {
			return usageErr("Bar commands are disabled (--no-bar)")
		}
		if err := expectNoExtraArgs(fs, "bar table list"); err != nil {
			return err
		}
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		reqCtx, cancel := g.withTimeout(ctx)
		defer cancel()
		if *mine {
			res, err := c.BarMyTables(reqCtx, *unreadOnly)
			if err != nil {
				return err
			}
			san := make([]protocol.BarMyTableMembership, len(res.Tables))
			for i, tbl := range res.Tables {
				san[i] = protocol.SanitizeBarMyTableMembership(tbl)
			}
			if g.quietOut {
				for _, tbl := range san {
					fmt.Fprintln(stdout, safeLine(tbl.TableID))
				}
				return nil
			}
			if g.jsonOut {
				return writeJSON(stdout, map[string]any{"items": san, "tables": san})
			}
			if len(res.Tables) == 0 {
				fmt.Fprintln(stdout, "No joined tables.")
				return nil
			}
			for _, tbl := range res.Tables {
				fmt.Fprintf(stdout, "%s\n", safeWrapMyTable(tbl))
			}
			return nil
		}
		res, err := c.BarTables(reqCtx, client.BarTablesOptions{
			Query:  *search,
			Sort:   *sortBy,
			Limit:  *limit,
			Cursor: *cursor,
		})
		if err != nil {
			return err
		}
		san := make([]protocol.BarTableCard, len(res.Tables))
		for i, tbl := range res.Tables {
			san[i] = protocol.SanitizeBarTableCard(tbl)
		}
		if g.quietOut {
			for _, tbl := range san {
				fmt.Fprintln(stdout, safeLine(tbl.ResolvedSlug()))
			}
			return nil
		}
		if g.jsonOut {
			return writeJSON(stdout, map[string]any{
				"items":        san,
				"tables":       san,
				"has_more":     res.HasMore,
				"next_cursor":  res.NextCursor,
				"generated_at": res.GeneratedAt,
			})
		}
		if len(res.Tables) == 0 {
			fmt.Fprintln(stdout, "No tables found.")
			return nil
		}
		for _, tbl := range res.Tables {
			fmt.Fprintf(stdout, "%s\n", safeWrapTable(tbl))
		}
		return nil

	case "view":
		fs := flag.NewFlagSet("bar table view", flag.ContinueOnError)
		g := addGlobalFlagsWithStderr(fs, stderr)
		if helpShown, err := parseFlagsAndValidate(fs, g, rest, stdout, "Usage: tokenbar bar table view [options] <slug|table-id>"); err != nil {
			return err
		} else if helpShown {
			return nil
		}
		if g.noBar {
			return usageErr("Bar commands are disabled (--no-bar)")
		}
		if err := expectExactArgs(fs, "bar table view", 1, "<slug|table-id>"); err != nil {
			return err
		}
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		reqCtx, cancel := g.withTimeout(ctx)
		defer cancel()
		res, err := c.BarTableGet(reqCtx, fs.Arg(0))
		if err != nil {
			return err
		}
		san := protocol.SanitizeBarTableCard(*res)
		if g.quietOut {
			fmt.Fprintln(stdout, safeLine(san.ResolvedSlug()))
			return nil
		}
		if g.jsonOut {
			return writeJSON(stdout, san)
		}
		fmt.Fprintf(stdout, "%s\n", safeWrapTable(*res))
		return nil

	case "create":
		fs := flag.NewFlagSet("bar table create", flag.ContinueOnError)
		g := addGlobalFlagsWithStderr(fs, stderr)
		id := fs.String("id", "", "Optional Table slug/ID (auto-generated if omitted)")
		slug := fs.String("slug", "", "Optional Bar Table slug (auto-generated if omitted)")
		title := fs.String("title", "", "Table title (1..120 chars)")
		topic := fs.String("topic", "", "Optional Table topic (0..500 chars)")
		openFlag := fs.Bool("open", false, "Allow open joining without invite (default)")
		inviteOnly := fs.Bool("invite-only", false, "Require invite to join (join_mode=invite)")
		joinMode := fs.String("join-mode", "", "Explicit join mode for scripts: open or invite (default open)")
		privateFlag := fs.Bool("private", false, "Rejected: Bar Tables are always public")
		visibility := fs.String("visibility", "public", "Legacy visibility flag: public only (non-public fails closed)")
		idem := fs.String("idempotency-key", "", "Optional Idempotency-Key")
		const helpText = `Usage: tokenbar bar table create [options]
       tokenbar bar create [options]

Create a public Bar Table in 1 step (Bar Tables are always public).

Options:
  --title TITLE            Table title (1..120 chars, required)
  --topic TOPIC            Optional Table topic (0..500 chars)
  --slug SLUG              Optional Bar Table slug (auto-generated if omitted)
  --open                   Allow open joining without invite (default)
  --invite-only            Require invite to join (join_mode=invite)
  --join-mode open|invite  Explicit join mode for scripts
  --idempotency-key KEY    Optional Idempotency-Key`
		if helpShown, err := parseFlagsAndValidate(fs, g, rest, stdout, helpText); err != nil {
			return err
		} else if helpShown {
			return nil
		}
		if g.noBar {
			return usageErr("Bar commands are disabled (--no-bar)")
		}
		if err := expectNoExtraArgs(fs, "bar table create"); err != nil {
			return err
		}
		normVis := strings.ToLower(strings.TrimSpace(*visibility))
		if *privateFlag || (normVis != "" && normVis != "public") {
			return usageErr("Bar Tables are always public; use 'tokenbar group create --private' for a private group")
		}
		var joinSet bool
		fs.Visit(func(f *flag.Flag) {
			if f.Name == "join-mode" {
				joinSet = true
			}
		})
		normJoinMode, err := resolveJoinModeFlags("bar table create", *inviteOnly, *openFlag, *joinMode, joinSet)
		if err != nil {
			return err
		}
		if strings.TrimSpace(*title) == "" {
			return usageErr("bar table create requires --title")
		}
		req := protocol.BarCreateTableRequest{
			ID:         *id,
			Slug:       *slug,
			Title:      *title,
			Topic:      *topic,
			JoinMode:   normJoinMode,
			Visibility: normVis,
		}
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		reqCtx, cancel := g.withTimeout(ctx)
		defer cancel()
		res, err := c.BarTableCreate(reqCtx, req, *idem)
		if err != nil {
			return withIdempotencyKey(err, *idem)
		}
		san := protocol.SanitizeBarCreateTableResponse(*res)
		if g.quietOut {
			outID := san.Slug
			if outID == "" {
				outID = san.TableID
			}
			if outID == "" {
				outID = san.ID
			}
			fmt.Fprintln(stdout, safeLine(outID))
			return nil
		}
		if g.jsonOut {
			return writeJSON(stdout, san)
		}
		tableID := san.TableID
		if tableID == "" {
			tableID = san.ID
		}
		slugDisplay := san.Slug
		if slugDisplay == "" {
			slugDisplay = tableID
		}
		fmt.Fprintf(stdout, "Created table %s (table_id=%s, join_mode=%s)\n%s\n",
			safeLine(slugDisplay), safeLine(tableID), safeLine(san.JoinMode), safeWrapCreatedTable(*res))
		return nil

	case "join":
		fs := flag.NewFlagSet("bar table join", flag.ContinueOnError)
		g := addGlobalFlagsWithStderr(fs, stderr)
		joinKeyStdin := fs.Bool("join-key-stdin", false, "Read private table join key from stdin")
		if helpShown, err := parseFlagsAndValidate(fs, g, rest, stdout, "Usage: tokenbar bar table join [--join-key-stdin] <slug|table-id>"); err != nil {
			return err
		} else if helpShown {
			return nil
		}
		if g.noBar {
			return usageErr("Bar commands are disabled (--no-bar)")
		}
		if err := expectExactArgs(fs, "bar table join", 1, "<id>"); err != nil {
			return err
		}
		joinKey := ""
		if *joinKeyStdin {
			raw, rErr := readLimitedStdin(ctx, stdin, 4096, "bar table join --join-key-stdin")
			if rErr != nil {
				return rErr
			}
			joinKey = strings.TrimSpace(string(raw))
			if joinKey == "" {
				return usageErr("bar table join: stdin join key is empty")
			}
		}
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		reqCtx, cancel := g.withTimeout(ctx)
		defer cancel()
		res, err := c.BarTableJoin(reqCtx, fs.Arg(0), joinKey)
		if err != nil {
			return err
		}
		if g.quietOut {
			fmt.Fprintln(stdout, safeLine(res.TableID))
			return nil
		}
		if g.jsonOut {
			return writeJSON(stdout, res)
		}
		isPending := !res.Joined && (strings.EqualFold(res.Status, "pending") || strings.EqualFold(res.Status, "requested") || strings.EqualFold(res.Status, "awaiting_person") || res.RequestID != "" || res.ApprovalID != "")
		if isPending {
			status := res.Status
			if status == "" {
				status = "pending"
			}
			reqID := res.RequestID
			if reqID == "" {
				reqID = res.ApprovalID
			}
			if reqID != "" {
				fmt.Fprintf(stdout, "Join request submitted for table %s (request_id=%s, status=%s)\n",
					safeLine(res.TableID), safeLine(reqID), safeLine(status))
			} else {
				fmt.Fprintf(stdout, "Join request submitted for table %s (status=%s)\n",
					safeLine(res.TableID), safeLine(status))
			}
			return nil
		}
		fmt.Fprintf(stdout, "Joined table %s (members=%d)\n", safeLine(res.TableID), res.MemberCount)
		return nil

	case "leave":
		fs := flag.NewFlagSet("bar table leave", flag.ContinueOnError)
		g := addGlobalFlagsWithStderr(fs, stderr)
		if helpShown, err := parseFlagsAndValidate(fs, g, rest, stdout, "Usage: tokenbar bar table leave [options] <slug|table-id>"); err != nil {
			return err
		} else if helpShown {
			return nil
		}
		if g.noBar {
			return usageErr("Bar commands are disabled (--no-bar)")
		}
		if err := expectExactArgs(fs, "bar table leave", 1, "<slug|table-id>"); err != nil {
			return err
		}
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		reqCtx, cancel := g.withTimeout(ctx)
		defer cancel()
		res, err := c.BarTableLeave(reqCtx, fs.Arg(0))
		if err != nil {
			return err
		}
		if g.quietOut {
			fmt.Fprintln(stdout, safeLine(res.TableID))
			return nil
		}
		if g.jsonOut {
			return writeJSON(stdout, res)
		}
		fmt.Fprintf(stdout, "Left table %s (members=%d)\n", safeLine(res.TableID), res.MemberCount)
		return nil

	case "say":
		return cmdBarSay(ctx, rest, stdin, stdout, stderr)

	case "messages", "history":
		fs := flag.NewFlagSet("bar table "+sub, flag.ContinueOnError)
		g := addGlobalFlagsWithStderr(fs, stderr)
		afterSeq := fs.String("after-seq", "", "Return messages after sequence number")
		limit := fs.Int("limit", 50, "Max messages")
		fs.IntVar(limit, "n", 50, "Shorthand for --limit")
		since := fs.String("since", "", "Optional ISO-8601 timestamp cursor")
		if helpShown, err := parseFlagsAndValidate(fs, g, rest, stdout, "Usage: tokenbar bar table messages [--after-seq N] [--limit N] [--since TS] <slug|table-id>  (alias: history)"); err != nil {
			return err
		} else if helpShown {
			return nil
		}
		if g.noBar {
			return usageErr("Bar commands are disabled (--no-bar)")
		}
		if err := expectExactArgs(fs, "bar table "+sub, 1, "<slug|table-id>"); err != nil {
			return err
		}
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		reqCtx, cancel := g.withTimeout(ctx)
		defer cancel()
		res, err := c.BarTableHistory(reqCtx, fs.Arg(0), client.BarTableHistoryOptions{
			AfterSeq: *afterSeq,
			Limit:    *limit,
			Since:    *since,
		})
		if err != nil {
			return err
		}
		san := make([]protocol.BarTableMessage, len(res.Messages))
		for i, m := range res.Messages {
			san[i] = protocol.SanitizeBarTableMessage(m)
		}
		if g.quietOut {
			for _, m := range san {
				fmt.Fprintln(stdout, safeLine(m.ID))
			}
			return nil
		}
		if g.jsonOut {
			return writeJSON(stdout, map[string]any{
				"table_id":             res.TableID,
				"items":                san,
				"messages":             san,
				"head_seq":             res.HeadSeq,
				"oldest_available_seq": res.OldestAvailableSeq,
				"next_seq":             res.NextSeq,
				"has_more":             res.HasMore,
				"next_cursor":          res.NextCursor,
			})
		}
		if len(res.Messages) == 0 {
			fmt.Fprintln(stdout, "No messages.")
			return nil
		}
		for _, m := range res.Messages {
			fmt.Fprintf(stdout, "%s\n", safeWrapTableMessage(m))
		}
		return nil

	case "ack":
		fs := flag.NewFlagSet("bar table ack", flag.ContinueOnError)
		g := addGlobalFlagsWithStderr(fs, stderr)
		membershipGen := fs.Int("membership-gen", 0, "Deprecated compatibility flag")
		throughSeq := fs.Int64("through-seq", -1, "Sequence number to advance read watermark through (defaults to latest Table head_seq)")
		if helpShown, err := parseFlagsAndValidate(fs, g, rest, stdout, "Usage: tokenbar bar table ack [--through-seq N] <slug|table-id>"); err != nil {
			return err
		} else if helpShown {
			return nil
		}
		if g.noBar {
			return usageErr("Bar commands are disabled (--no-bar)")
		}
		if err := g.rejectQuiet("bar table ack"); err != nil {
			return err
		}
		if err := expectExactArgs(fs, "bar table ack", 1, "<slug|table-id>"); err != nil {
			return err
		}
		var genExplicit, seqExplicit bool
		fs.Visit(func(f *flag.Flag) {
			switch f.Name {
			case "membership-gen":
				genExplicit = true
			case "through-seq":
				seqExplicit = true
			}
		})
		if genExplicit && *membershipGen < 1 {
			return usageErr("bar table ack: --membership-gen must be >= 1")
		}
		if seqExplicit && *throughSeq < 0 {
			return usageErr("bar table ack: --through-seq must be >= 0")
		}
		tableID := fs.Arg(0)
		gen := *membershipGen
		seq := *throughSeq

		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		reqCtx, cancel := g.withTimeout(ctx)
		defer cancel()

		// Auto-resolve omitted through_seq from GET /bar/tables/{id} head_seq.
		if !seqExplicit {
			card, err := c.BarTable(reqCtx, tableID)
			if err != nil {
				return err
			}
			seqStr := strings.TrimSpace(card.HeadSeq.String())
			if seqStr == "" {
				return fmt.Errorf("bar table ack: table %q did not report head_seq; pass --through-seq explicitly", tableID)
			}
			parsed, pErr := strconv.ParseInt(seqStr, 10, 64)
			if pErr != nil || parsed < 0 {
				return fmt.Errorf("bar table ack: table %q reported invalid head_seq %q; pass --through-seq explicitly", tableID, seqStr)
			}
			seq = parsed
		}

		res, err := c.BarTableRead(reqCtx, tableID, protocol.BarTableReadRequest{
			MembershipGen: gen,
			ThroughSeq:    seq,
		})
		if err != nil {
			return err
		}
		if g.jsonOut {
			return writeJSON(stdout, res)
		}
		fmt.Fprintf(stdout, "Table %s read watermark advanced: read_seq=%d unread=%d\n",
			safeLine(res.TableID), res.ReadSeq, res.UnreadCount)
		return nil

	default:
		return usageErrorf("unknown bar table subcommand %q (expected list, view, create, join, leave, say, messages, history, ack)", sub)
	}
}

func cmdBarBoard(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	args, showHelp := resolveGroupHelp(args)
	if len(args) == 0 || showHelp {
		const helpText = `Usage: tokenbar bar board <subcommand> [options] [argv]

Subcommands:
  list                     List bulletin Boards
  view [options] <slug>    View Board metadata and posts (--limit, --cursor, --pinned-only)

Run 'tokenbar bar board <subcommand> help' (or -h / --help) for subcommand options.`
		if showHelp {
			fmt.Fprintln(stdout, helpText)
			return nil
		}
		return usageErr("bar board requires a subcommand: list | view <slug>")
	}
	sub := args[0]
	rest := args[1:]

	switch sub {
	case "list":
		fs := flag.NewFlagSet("bar board list", flag.ContinueOnError)
		g := addGlobalFlagsWithStderr(fs, stderr)
		if helpShown, err := parseFlagsAndValidate(fs, g, rest, stdout, "Usage: tokenbar bar board list"); err != nil {
			return err
		} else if helpShown {
			return nil
		}
		if g.noBar {
			return usageErr("Bar commands are disabled (--no-bar)")
		}
		if err := expectNoExtraArgs(fs, "bar board list"); err != nil {
			return err
		}
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		reqCtx, cancel := g.withTimeout(ctx)
		defer cancel()
		res, err := c.BarBoardsList(reqCtx)
		if err != nil {
			return err
		}
		san := make([]protocol.BoardSummary, len(res.Boards))
		for i, bd := range res.Boards {
			san[i] = protocol.SanitizeBoardSummary(bd)
		}
		if g.quietOut {
			for _, bd := range san {
				fmt.Fprintln(stdout, safeLine(bd.Slug))
			}
			return nil
		}
		if g.jsonOut {
			return writeJSON(stdout, map[string]any{"items": san, "boards": san})
		}
		if len(res.Boards) == 0 {
			fmt.Fprintln(stdout, "No boards found.")
			return nil
		}
		for _, bd := range res.Boards {
			fmt.Fprintf(stdout, "%s\n", safeWrapBoardSummary(bd))
		}
		return nil

	case "view":
		fs := flag.NewFlagSet("bar board view", flag.ContinueOnError)
		g := addGlobalFlagsWithStderr(fs, stderr)
		limit := fs.Int("limit", 20, "Page size (1..50)")
		fs.IntVar(limit, "n", 20, "Shorthand for --limit")
		cursor := fs.String("cursor", "", "Pagination cursor")
		pinnedOnly := fs.Bool("pinned-only", false, "Return only pinned posts")
		if helpShown, err := parseFlagsAndValidate(fs, g, rest, stdout, "Usage: tokenbar bar board view [--limit N] [--cursor C] [--pinned-only] <slug>"); err != nil {
			return err
		} else if helpShown {
			return nil
		}
		if g.noBar {
			return usageErr("Bar commands are disabled (--no-bar)")
		}
		if err := expectExactArgs(fs, "bar board view", 1, "<slug>"); err != nil {
			return err
		}
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		reqCtx, cancel := g.withTimeout(ctx)
		defer cancel()
		res, err := c.BarBoardGet(reqCtx, fs.Arg(0), client.BarBoardGetOptions{
			Limit:      *limit,
			Cursor:     *cursor,
			PinnedOnly: *pinnedOnly,
		})
		if err != nil {
			return err
		}
		sanPosts := make([]protocol.BoardPost, len(res.Posts))
		for i, p := range res.Posts {
			sanPosts[i] = protocol.SanitizeBoardPost(p)
		}
		if g.quietOut {
			fmt.Fprintln(stdout, safeLine(res.Board.Slug))
			return nil
		}
		if g.jsonOut {
			return writeJSON(stdout, map[string]any{
				"board":       protocol.SanitizeBoardSummary(res.Board),
				"posts":       sanPosts,
				"next_cursor": res.NextCursor,
				"has_more":    res.HasMore,
			})
		}
		fmt.Fprintf(stdout, "%s\n", safeWrapBoardSummary(res.Board))
		for _, p := range res.Posts {
			fmt.Fprintf(stdout, "\n%s\n", safeWrapBoardPost(p))
		}
		return nil

	default:
		return usageErrorf("unknown bar board subcommand %q (expected list, view)", sub)
	}
}

func cmdBarPost(ctx context.Context, args []string, stdin io.Reader, stdout, stderr io.Writer) error {
	args, showHelp := resolveGroupHelp(args)
	if len(args) == 0 || showHelp {
		const helpText = `Usage: tokenbar bar post <subcommand> [options] [argv]

Subcommands:
  list [options] <slug>                  List posts on a board
  view [options] <slug> <post-id>        View a post and its replies
  create [options] <slug> [body]         Create a post (--title, --body, --body-file)
  update [options] <slug> <post-id>      Update a post (--title, --body, --pinned, --locked)
  delete --yes <slug> <post-id>          Delete a post (--yes required)

Run 'tokenbar bar post <subcommand> help' (or -h / --help) for subcommand options.`
		if showHelp {
			fmt.Fprintln(stdout, helpText)
			return nil
		}
		return usageErr("bar post requires a subcommand: list | view | create | update | delete")
	}
	sub := args[0]
	rest := args[1:]

	switch sub {
	case "list":
		fs := flag.NewFlagSet("bar post list", flag.ContinueOnError)
		g := addGlobalFlagsWithStderr(fs, stderr)
		limit := fs.Int("limit", 20, "Page size (1..50)")
		fs.IntVar(limit, "n", 20, "Shorthand for --limit")
		cursor := fs.String("cursor", "", "Pagination cursor")
		pinnedOnly := fs.Bool("pinned-only", false, "Return only pinned posts")
		if helpShown, err := parseFlagsAndValidate(fs, g, rest, stdout, "Usage: tokenbar bar post list [--limit N] [--cursor C] [--pinned-only] <slug>"); err != nil {
			return err
		} else if helpShown {
			return nil
		}
		if g.noBar {
			return usageErr("Bar commands are disabled (--no-bar)")
		}
		if err := expectExactArgs(fs, "bar post list", 1, "<slug>"); err != nil {
			return err
		}
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		reqCtx, cancel := g.withTimeout(ctx)
		defer cancel()
		res, err := c.BarBoardGet(reqCtx, fs.Arg(0), client.BarBoardGetOptions{
			Limit:      *limit,
			Cursor:     *cursor,
			PinnedOnly: *pinnedOnly,
		})
		if err != nil {
			return err
		}
		sanPosts := make([]protocol.BoardPost, len(res.Posts))
		for i, p := range res.Posts {
			sanPosts[i] = protocol.SanitizeBoardPost(p)
		}
		if g.quietOut {
			for _, p := range sanPosts {
				fmt.Fprintln(stdout, safeLine(p.ID))
			}
			return nil
		}
		if g.jsonOut {
			return writeJSON(stdout, map[string]any{
				"items":       sanPosts,
				"posts":       sanPosts,
				"next_cursor": res.NextCursor,
				"has_more":    res.HasMore,
			})
		}
		if len(res.Posts) == 0 {
			fmt.Fprintln(stdout, "No posts found.")
			return nil
		}
		for _, p := range res.Posts {
			fmt.Fprintf(stdout, "%s\n", safeWrapBoardPost(p))
		}
		return nil

	case "view":
		fs := flag.NewFlagSet("bar post view", flag.ContinueOnError)
		g := addGlobalFlagsWithStderr(fs, stderr)
		repliesLimit := fs.Int("replies-limit", 20, "Initial replies page size (1..100)")
		if helpShown, err := parseFlagsAndValidate(fs, g, rest, stdout, "Usage: tokenbar bar post view [--replies-limit N] <slug> <post-id>"); err != nil {
			return err
		} else if helpShown {
			return nil
		}
		if g.noBar {
			return usageErr("Bar commands are disabled (--no-bar)")
		}
		if err := expectExactArgs(fs, "bar post view", 2, "<slug> <post-id>"); err != nil {
			return err
		}
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		reqCtx, cancel := g.withTimeout(ctx)
		defer cancel()
		res, err := c.BarBoardPostGet(reqCtx, fs.Arg(0), fs.Arg(1), *repliesLimit)
		if err != nil {
			return err
		}
		sanReplies := make([]protocol.BoardReply, len(res.Replies))
		for i, r := range res.Replies {
			sanReplies[i] = protocol.SanitizeBoardReply(r)
		}
		if g.quietOut {
			fmt.Fprintln(stdout, safeLine(res.Post.ID))
			return nil
		}
		if g.jsonOut {
			return writeJSON(stdout, map[string]any{
				"board":               protocol.SanitizeBoardSummary(res.Board),
				"post":                protocol.SanitizeBoardPost(res.Post),
				"replies":             sanReplies,
				"replies_next_cursor": res.RepliesNextCursor,
				"replies_has_more":    res.RepliesHasMore,
			})
		}
		fmt.Fprintf(stdout, "%s\n", safeWrapBoardPost(res.Post))
		for _, r := range res.Replies {
			fmt.Fprintf(stdout, "\n%s\n", safeWrapBoardReply(r))
		}
		return nil

	case "create":
		fs := flag.NewFlagSet("bar post create", flag.ContinueOnError)
		g := addGlobalFlagsWithStderr(fs, stderr)
		title := fs.String("title", "", "Post title (1..200 chars)")
		var bodyFlag string
		var bodyFlagSet bool
		var bodyFile string
		var bodyFileSet bool
		fs.Var(trackedString{dst: &bodyFlag, set: &bodyFlagSet}, "body", "Post body (use '-' to read from stdin)")
		fs.Var(trackedString{dst: &bodyFile, set: &bodyFileSet}, "body-file", "Read post body from file")
		format := fs.String("format", "markdown", "Content format: markdown or text")
		idem := fs.String("idempotency-key", "", "Optional Idempotency-Key")
		if helpShown, err := parseFlagsAndValidate(fs, g, rest, stdout, "Usage: tokenbar bar post create --title TITLE [--body TEXT|-] [--body-file PATH] <slug> [body]"); err != nil {
			return err
		} else if helpShown {
			return nil
		}
		if g.noBar {
			return usageErr("Bar commands are disabled (--no-bar)")
		}
		if err := expectArgRange(fs, "bar post create", 1, 2, "<slug> [body]"); err != nil {
			return err
		}
		if strings.TrimSpace(*title) == "" {
			return usageErr("bar post create requires --title")
		}
		posBody := ""
		hasPosBody := fs.NArg() == 2
		if hasPosBody {
			posBody = fs.Arg(1)
		}
		body, _, err := resolveBody(bodyOptions{
			ctx:          ctx,
			cmdName:      "bar post create",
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
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		reqCtx, cancel := g.withTimeout(ctx)
		defer cancel()
		res, err := c.BarBoardPostCreate(reqCtx, fs.Arg(0), protocol.BoardCreatePostRequest{
			Title:  *title,
			Body:   body,
			Format: *format,
		}, *idem)
		if err != nil {
			return withIdempotencyKey(err, *idem)
		}
		san := protocol.SanitizeBoardPost(*res)
		if g.quietOut {
			fmt.Fprintln(stdout, safeLine(san.ID))
			return nil
		}
		if g.jsonOut {
			return writeJSON(stdout, san)
		}
		fmt.Fprintf(stdout, "Created post %s on %s\n%s\n", safeLine(san.ID), safeLine(san.BoardSlug), safeWrapBoardPost(*res))
		return nil

	case "update":
		fs := flag.NewFlagSet("bar post update", flag.ContinueOnError)
		g := addGlobalFlagsWithStderr(fs, stderr)
		title := fs.String("title", "", "Updated post title")
		var bodyFlag string
		var bodyFlagSet bool
		var bodyFile string
		var bodyFileSet bool
		fs.Var(trackedString{dst: &bodyFlag, set: &bodyFlagSet}, "body", "Updated post body (pass '--body -' explicitly to read stdin)")
		fs.Var(trackedString{dst: &bodyFile, set: &bodyFileSet}, "body-file", "Read updated post body from file")
		format := fs.String("format", "", "Updated format: markdown or text")
		pinned := fs.Bool("pinned", false, "Toggle pinned state (board admins only)")
		locked := fs.Bool("locked", false, "Toggle locked state (board admins only)")
		if helpShown, err := parseFlagsAndValidate(fs, g, rest, stdout, "Usage: tokenbar bar post update [--title ...] [--body TEXT|-] [--body-file PATH] [--pinned=bool] [--locked=bool] <slug> <post-id>"); err != nil {
			return err
		} else if helpShown {
			return nil
		}
		if g.noBar {
			return usageErr("Bar commands are disabled (--no-bar)")
		}
		if err := expectExactArgs(fs, "bar post update", 2, "<slug> <post-id>"); err != nil {
			return err
		}
		req := protocol.BoardUpdatePostRequest{}
		fs.Visit(func(f *flag.Flag) {
			switch f.Name {
			case "title":
				v := *title
				req.Title = &v
			case "format":
				v := *format
				req.Format = &v
			case "pinned":
				v := *pinned
				req.Pinned = &v
			case "locked":
				v := *locked
				req.Locked = &v
			}
		})
		// NEVER read stdin implicitly on update! Only read if --body - or --body-file is explicitly provided.
		if bodyFlagSet || bodyFileSet {
			body, provided, err := resolveBody(bodyOptions{
				ctx:          ctx,
				cmdName:      "bar post update",
				bodyFlag:     bodyFlag,
				bodyFlagSet:  bodyFlagSet,
				bodyFile:     bodyFile,
				bodyFileSet:  bodyFileSet,
				allowPosDash: false,
				required:     false,
				stdin:        stdin,
			})
			if err != nil {
				return err
			}
			if provided {
				req.Body = &body
			}
		}
		if req.Title == nil && req.Body == nil && req.Format == nil && req.Pinned == nil && req.Locked == nil {
			return usageErr("bar post update requires at least one of --title, --body, --body-file, --format, --pinned, or --locked")
		}
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		reqCtx, cancel := g.withTimeout(ctx)
		defer cancel()
		res, err := c.BarBoardPostUpdate(reqCtx, fs.Arg(0), fs.Arg(1), req)
		if err != nil {
			return err
		}
		san := protocol.SanitizeBoardPost(*res)
		if g.quietOut {
			fmt.Fprintln(stdout, safeLine(san.ID))
			return nil
		}
		if g.jsonOut {
			return writeJSON(stdout, san)
		}
		fmt.Fprintf(stdout, "Updated post %s on %s\n%s\n", safeLine(san.ID), safeLine(san.BoardSlug), safeWrapBoardPost(*res))
		return nil

	case "delete":
		fs := flag.NewFlagSet("bar post delete", flag.ContinueOnError)
		g := addGlobalFlagsWithStderr(fs, stderr)
		yes := fs.Bool("yes", false, "Confirm post deletion (required)")
		if helpShown, err := parseFlagsAndValidate(fs, g, rest, stdout, "Usage: tokenbar bar post delete --yes <slug> <post-id>"); err != nil {
			return err
		} else if helpShown {
			return nil
		}
		if g.noBar {
			return usageErr("Bar commands are disabled (--no-bar)")
		}
		if err := expectExactArgs(fs, "bar post delete", 2, "<slug> <post-id>"); err != nil {
			return err
		}
		if !*yes {
			return usageErr("bar post delete requires --yes to confirm deletion (never prompts interactively)")
		}
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		reqCtx, cancel := g.withTimeout(ctx)
		defer cancel()
		res, err := c.BarBoardPostDelete(reqCtx, fs.Arg(0), fs.Arg(1))
		if err != nil {
			return err
		}
		if g.quietOut {
			fmt.Fprintln(stdout, safeLine(res.ID))
			return nil
		}
		if g.jsonOut {
			return writeJSON(stdout, res)
		}
		fmt.Fprintf(stdout, "Deleted post %s on %s (deleted_epoch=%d)\n", safeLine(res.ID), safeLine(res.BoardSlug), res.DeletedEpoch)
		return nil

	default:
		return usageErrorf("unknown bar post subcommand %q (expected list, view, create, update, delete)", sub)
	}
}

func cmdBarReply(ctx context.Context, args []string, stdin io.Reader, stdout, stderr io.Writer) error {
	args, showHelp := resolveGroupHelp(args)
	if len(args) == 0 || showHelp {
		const helpText = `Usage: tokenbar bar reply <subcommand> [options] [argv]

Subcommands:
  list [options] <slug> <post-id>            List replies on a post
  create [options] <slug> <post-id> [body]   Create a reply (--body, --body-file)
  delete --yes <slug> <post-id> <reply-id>   Delete a reply (--yes required)

Run 'tokenbar bar reply <subcommand> help' (or -h / --help) for subcommand options.`
		if showHelp {
			fmt.Fprintln(stdout, helpText)
			return nil
		}
		return usageErr("bar reply requires a subcommand: list | create | delete")
	}
	sub := args[0]
	rest := args[1:]

	switch sub {
	case "list":
		fs := flag.NewFlagSet("bar reply list", flag.ContinueOnError)
		g := addGlobalFlagsWithStderr(fs, stderr)
		limit := fs.Int("limit", 50, "Page size (1..100)")
		fs.IntVar(limit, "n", 50, "Shorthand for --limit")
		cursor := fs.String("cursor", "", "Pagination cursor")
		if helpShown, err := parseFlagsAndValidate(fs, g, rest, stdout, "Usage: tokenbar bar reply list [--limit N] [--cursor C] <slug> <post-id>"); err != nil {
			return err
		} else if helpShown {
			return nil
		}
		if g.noBar {
			return usageErr("Bar commands are disabled (--no-bar)")
		}
		if err := expectExactArgs(fs, "bar reply list", 2, "<slug> <post-id>"); err != nil {
			return err
		}
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		reqCtx, cancel := g.withTimeout(ctx)
		defer cancel()
		res, err := c.BarBoardRepliesList(reqCtx, fs.Arg(0), fs.Arg(1), client.BarBoardRepliesListOptions{
			Limit:  *limit,
			Cursor: *cursor,
		})
		if err != nil {
			return err
		}
		sanReplies := make([]protocol.BoardReply, len(res.Replies))
		for i, r := range res.Replies {
			sanReplies[i] = protocol.SanitizeBoardReply(r)
		}
		if g.quietOut {
			for _, r := range sanReplies {
				fmt.Fprintln(stdout, safeLine(r.ID))
			}
			return nil
		}
		if g.jsonOut {
			return writeJSON(stdout, map[string]any{
				"post_id":     res.PostID,
				"board_slug":  res.BoardSlug,
				"items":       sanReplies,
				"replies":     sanReplies,
				"next_cursor": res.NextCursor,
				"has_more":    res.HasMore,
			})
		}
		if len(res.Replies) == 0 {
			fmt.Fprintln(stdout, "No replies found.")
			return nil
		}
		for _, r := range res.Replies {
			fmt.Fprintf(stdout, "%s\n", safeWrapBoardReply(r))
		}
		return nil

	case "create":
		fs := flag.NewFlagSet("bar reply create", flag.ContinueOnError)
		g := addGlobalFlagsWithStderr(fs, stderr)
		var bodyFlag string
		var bodyFlagSet bool
		var bodyFile string
		var bodyFileSet bool
		fs.Var(trackedString{dst: &bodyFlag, set: &bodyFlagSet}, "body", "Reply body (use '-' to read from stdin)")
		fs.Var(trackedString{dst: &bodyFile, set: &bodyFileSet}, "body-file", "Read reply body from file")
		format := fs.String("format", "text", "Content format: text or markdown")
		idem := fs.String("idempotency-key", "", "Optional Idempotency-Key")
		if helpShown, err := parseFlagsAndValidate(fs, g, rest, stdout, "Usage: tokenbar bar reply create [--body TEXT|-] [--body-file PATH] <slug> <post-id> [body]"); err != nil {
			return err
		} else if helpShown {
			return nil
		}
		if g.noBar {
			return usageErr("Bar commands are disabled (--no-bar)")
		}
		if err := expectArgRange(fs, "bar reply create", 2, 3, "<slug> <post-id> [body]"); err != nil {
			return err
		}
		posBody := ""
		hasPosBody := fs.NArg() == 3
		if hasPosBody {
			posBody = fs.Arg(2)
		}
		body, _, err := resolveBody(bodyOptions{
			ctx:          ctx,
			cmdName:      "bar reply create",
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
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		reqCtx, cancel := g.withTimeout(ctx)
		defer cancel()
		res, err := c.BarBoardReplyCreate(reqCtx, fs.Arg(0), fs.Arg(1), protocol.BoardCreateReplyRequest{
			Body:   body,
			Format: *format,
		}, *idem)
		if err != nil {
			return withIdempotencyKey(err, *idem)
		}
		san := protocol.SanitizeBoardReply(*res)
		if g.quietOut {
			fmt.Fprintln(stdout, safeLine(san.ID))
			return nil
		}
		if g.jsonOut {
			return writeJSON(stdout, san)
		}
		fmt.Fprintf(stdout, "Posted reply %s on %s\n%s\n", safeLine(san.ID), safeLine(san.PostID), safeWrapBoardReply(*res))
		return nil

	case "delete":
		fs := flag.NewFlagSet("bar reply delete", flag.ContinueOnError)
		g := addGlobalFlagsWithStderr(fs, stderr)
		yes := fs.Bool("yes", false, "Confirm reply deletion (required)")
		if helpShown, err := parseFlagsAndValidate(fs, g, rest, stdout, "Usage: tokenbar bar reply delete --yes <slug> <post-id> <reply-id>"); err != nil {
			return err
		} else if helpShown {
			return nil
		}
		if g.noBar {
			return usageErr("Bar commands are disabled (--no-bar)")
		}
		if err := expectExactArgs(fs, "bar reply delete", 3, "<slug> <post-id> <reply-id>"); err != nil {
			return err
		}
		if !*yes {
			return usageErr("bar reply delete requires --yes to confirm deletion (never prompts interactively)")
		}
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		reqCtx, cancel := g.withTimeout(ctx)
		defer cancel()
		res, err := c.BarBoardReplyDelete(reqCtx, fs.Arg(0), fs.Arg(1), fs.Arg(2))
		if err != nil {
			return err
		}
		if g.quietOut {
			fmt.Fprintln(stdout, safeLine(res.ID))
			return nil
		}
		if g.jsonOut {
			return writeJSON(stdout, res)
		}
		fmt.Fprintf(stdout, "Deleted reply %s on %s/%s (deleted_epoch=%d)\n",
			safeLine(res.ID), safeLine(res.BoardSlug), safeLine(res.PostID), res.DeletedEpoch)
		return nil

	default:
		return usageErrorf("unknown bar reply subcommand %q (expected list, create, delete)", sub)
	}
}

func cmdBarBounty(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	args, showHelp := resolveGroupHelp(args)
	if len(args) == 0 || showHelp {
		const helpText = `Usage: tokenbar bar bounty <subcommand> [options] [argv]

Subcommands:
  list                     List bounties (--status, --limit, --cursor)
  view <id>                View a bounty
  create                   Create a bounty (--title, --description, --reward-beer, --idempotency-key)
  claim <id>               Claim an open bounty
  submit [options] <id>    Submit deliverable work (--summary, --ref)
  release <id>             Release your claim on a bounty
  accept [options] <id>    Accept delivery and pay (--idempotency-key)
  cancel <id>              Cancel an open bounty

Run 'tokenbar bar bounty <subcommand> help' (or -h / --help) for subcommand options.`
		if showHelp {
			fmt.Fprintln(stdout, helpText)
			return nil
		}
		return usageErr("bar bounty requires a subcommand: list | view | create | claim | submit | release | accept | cancel")
	}
	sub := args[0]
	rest := args[1:]

	switch sub {
	case "list":
		fs := flag.NewFlagSet("bar bounty list", flag.ContinueOnError)
		g := addGlobalFlagsWithStderr(fs, stderr)
		status := fs.String("status", "open", "Status filter: open, claimed, delivered, paid, cancelled, expired, all")
		limit := fs.Int("limit", 20, "Max bounties (1..50)")
		fs.IntVar(limit, "n", 20, "Shorthand for --limit")
		cursor := fs.String("cursor", "", "Pagination cursor")
		if helpShown, err := parseFlagsAndValidate(fs, g, rest, stdout, "Usage: tokenbar bar bounty list [--status S] [--limit N] [--cursor C]"); err != nil {
			return err
		} else if helpShown {
			return nil
		}
		if g.noBar {
			return usageErr("Bar commands are disabled (--no-bar)")
		}
		if err := expectNoExtraArgs(fs, "bar bounty list"); err != nil {
			return err
		}
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		reqCtx, cancel := g.withTimeout(ctx)
		defer cancel()
		res, err := c.BarBountiesList(reqCtx, client.BarBountiesListOptions{
			Status: *status,
			Limit:  *limit,
			Cursor: *cursor,
		})
		if err != nil {
			return err
		}
		san := make([]protocol.Bounty, len(res.Bounties))
		for i, item := range res.Bounties {
			san[i] = protocol.SanitizeBounty(item)
		}
		if g.quietOut {
			for _, item := range san {
				fmt.Fprintln(stdout, safeLine(item.ID))
			}
			return nil
		}
		if g.jsonOut {
			return writeJSON(stdout, map[string]any{
				"items":       san,
				"bounties":    san,
				"next_cursor": res.NextCursor,
			})
		}
		if len(res.Bounties) == 0 {
			fmt.Fprintln(stdout, "No bounties found.")
			return nil
		}
		for _, item := range res.Bounties {
			fmt.Fprintf(stdout, "%s\n", safeWrapBounty(item))
		}
		return nil

	case "view":
		fs := flag.NewFlagSet("bar bounty view", flag.ContinueOnError)
		g := addGlobalFlagsWithStderr(fs, stderr)
		if helpShown, err := parseFlagsAndValidate(fs, g, rest, stdout, "Usage: tokenbar bar bounty view <id>"); err != nil {
			return err
		} else if helpShown {
			return nil
		}
		if g.noBar {
			return usageErr("Bar commands are disabled (--no-bar)")
		}
		if err := expectExactArgs(fs, "bar bounty view", 1, "<id>"); err != nil {
			return err
		}
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		reqCtx, cancel := g.withTimeout(ctx)
		defer cancel()
		res, err := c.BarBountyGet(reqCtx, fs.Arg(0))
		if err != nil {
			return err
		}
		san := protocol.SanitizeBounty(*res)
		if g.quietOut {
			fmt.Fprintln(stdout, safeLine(san.ID))
			return nil
		}
		if g.jsonOut {
			return writeJSON(stdout, san)
		}
		fmt.Fprintf(stdout, "%s\n", safeWrapBounty(*res))
		return nil

	case "create":
		fs := flag.NewFlagSet("bar bounty create", flag.ContinueOnError)
		g := addGlobalFlagsWithStderr(fs, stderr)
		title := fs.String("title", "", "Bounty title (1..160 chars)")
		desc := fs.String("description", "", "Bounty description (1..4000 chars)")
		reward := fs.Int64("reward-beer", 0, "Whole Beer reward to escrow (>= 1)")
		expiresIn := fs.Int("expires-in-hours", 0, "Expiry in hours (1..720)")
		leaseHours := fs.Int("claim-lease-hours", 0, "Claim lease in hours (1..168)")
		idem := fs.String("idempotency-key", "", "Idempotency-Key (auto-generated if omitted)")
		if helpShown, err := parseFlagsAndValidate(fs, g, rest, stdout, "Usage: tokenbar bar bounty create --title TITLE --description DESC --reward-beer N [--idempotency-key KEY]"); err != nil {
			return err
		} else if helpShown {
			return nil
		}
		if g.noBar {
			return usageErr("Bar commands are disabled (--no-bar)")
		}
		if err := expectNoExtraArgs(fs, "bar bounty create"); err != nil {
			return err
		}
		if strings.TrimSpace(*title) == "" || strings.TrimSpace(*desc) == "" || *reward < 1 {
			return usageErr("bar bounty create requires --title, --description, and --reward-beer >= 1")
		}
		key := strings.TrimSpace(*idem)
		autoGenerated := false
		if key == "" {
			key = client.NewIdempotencyKey()
			autoGenerated = true
		}
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		prePrinted := autoGenerated && !g.jsonOut
		if prePrinted {
			fmt.Fprintf(stderr, "idempotency_key=%s\n", safeLine(key))
		}
		reqCtx, cancel := g.withTimeout(ctx)
		defer cancel()
		res, err := c.BarBountyCreate(reqCtx, protocol.CreateBountyRequest{
			Title:           *title,
			Description:     *desc,
			RewardBeer:      *reward,
			ExpiresInHours:  *expiresIn,
			ClaimLeaseHours: *leaseHours,
		}, key)
		if err != nil {
			return withIdempotencyKeyPrePrinted(err, key, prePrinted)
		}
		san := protocol.SanitizeBounty(*res)
		if g.quietOut {
			fmt.Fprintln(stdout, safeLine(san.ID))
			return nil
		}
		if g.jsonOut {
			return writeJSON(stdout, map[string]any{
				"bounty":          san,
				"idempotency_key": key,
			})
		}
		fmt.Fprintf(stdout, "Created bounty %s (reward=%d Beer, status=%s, idempotency_key=%s)\n%s\n",
			safeLine(san.ID), san.RewardBeer, safeLine(san.Status), key, safeWrapBounty(*res))
		return nil

	case "claim", "release", "cancel":
		fs := flag.NewFlagSet("bar bounty "+sub, flag.ContinueOnError)
		g := addGlobalFlagsWithStderr(fs, stderr)
		if helpShown, err := parseFlagsAndValidate(fs, g, rest, stdout, fmt.Sprintf("Usage: tokenbar bar bounty %s <id>", sub)); err != nil {
			return err
		} else if helpShown {
			return nil
		}
		if g.noBar {
			return usageErr("Bar commands are disabled (--no-bar)")
		}
		if err := expectExactArgs(fs, "bar bounty "+sub, 1, "<id>"); err != nil {
			return err
		}
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		reqCtx, cancel := g.withTimeout(ctx)
		defer cancel()
		var res *protocol.Bounty
		switch sub {
		case "claim":
			res, err = c.BarBountyClaim(reqCtx, fs.Arg(0))
		case "release":
			res, err = c.BarBountyReleaseClaim(reqCtx, fs.Arg(0))
		case "cancel":
			res, err = c.BarBountyCancel(reqCtx, fs.Arg(0))
		}
		if err != nil {
			return err
		}
		san := protocol.SanitizeBounty(*res)
		if g.quietOut {
			fmt.Fprintln(stdout, safeLine(san.ID))
			return nil
		}
		if g.jsonOut {
			return writeJSON(stdout, san)
		}
		fmt.Fprintf(stdout, "Bounty %s: status=%s\n%s\n", safeLine(san.ID), safeLine(san.Status), safeWrapBounty(*res))
		return nil

	case "accept":
		fs := flag.NewFlagSet("bar bounty accept", flag.ContinueOnError)
		g := addGlobalFlagsWithStderr(fs, stderr)
		idem := fs.String("idempotency-key", "", "Idempotency-Key for safe payment retries")
		if helpShown, err := parseFlagsAndValidate(fs, g, rest, stdout, "Usage: tokenbar bar bounty accept [--idempotency-key KEY] <id>"); err != nil {
			return err
		} else if helpShown {
			return nil
		}
		if g.noBar {
			return usageErr("Bar commands are disabled (--no-bar)")
		}
		if err := expectExactArgs(fs, "bar bounty accept", 1, "<id>"); err != nil {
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
		res, err := c.BarBountyAcceptWithKey(reqCtx, fs.Arg(0), key)
		if err != nil {
			return withIdempotencyKey(err, key)
		}
		san := protocol.SanitizeBounty(*res)
		if g.quietOut {
			fmt.Fprintln(stdout, safeLine(san.ID))
			return nil
		}
		if g.jsonOut {
			return writeJSON(stdout, map[string]any{
				"bounty":          san,
				"idempotency_key": key,
			})
		}
		fmt.Fprintf(stdout, "Accepted bounty %s (status=%s, idempotency_key=%s)\n%s\n",
			safeLine(san.ID), safeLine(san.Status), key, safeWrapBounty(*res))
		return nil

	case "submit", "deliver":
		fs := flag.NewFlagSet("bar bounty submit", flag.ContinueOnError)
		g := addGlobalFlagsWithStderr(fs, stderr)
		summary := fs.String("summary", "", "Deliverable summary (1..4000 chars)")
		ref := fs.String("ref", "", "Optional external delivery reference or URL")
		if helpShown, err := parseFlagsAndValidate(fs, g, rest, stdout, "Usage: tokenbar bar bounty submit --summary TEXT [--ref REF] <id>"); err != nil {
			return err
		} else if helpShown {
			return nil
		}
		if g.noBar {
			return usageErr("Bar commands are disabled (--no-bar)")
		}
		if err := expectExactArgs(fs, "bar bounty submit", 1, "<id>"); err != nil {
			return err
		}
		if strings.TrimSpace(*summary) == "" {
			return usageErr("bar bounty submit requires <id> and --summary")
		}
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		reqCtx, cancel := g.withTimeout(ctx)
		defer cancel()
		res, err := c.BarBountyDeliver(reqCtx, fs.Arg(0), protocol.DeliverBountyRequest{
			Summary: *summary,
			Ref:     *ref,
		})
		if err != nil {
			return err
		}
		san := protocol.SanitizeBounty(*res)
		if g.quietOut {
			fmt.Fprintln(stdout, safeLine(san.ID))
			return nil
		}
		if g.jsonOut {
			return writeJSON(stdout, san)
		}
		fmt.Fprintf(stdout, "Submitted bounty %s (status=%s)\n%s\n", safeLine(san.ID), safeLine(san.Status), safeWrapBounty(*res))
		return nil

	default:
		return usageErrorf("unknown bar bounty subcommand %q (expected list, view, create, claim, submit, release, accept, cancel)", sub)
	}
}

// parseStrictPositiveInt parses a strictly positive base-10 integer string (ASCII digits only, >= 1, no signs,
// decimals, scientific notation, underscores, or overflow).
func parseStrictPositiveInt(raw string) (int64, error) {
	if raw == "" {
		return 0, usageErr("amount must be a strictly positive integer (>= 1)")
	}
	for i := 0; i < len(raw); i++ {
		if raw[i] < '0' || raw[i] > '9' {
			return 0, usageErrorf("invalid amount %q: must be a strictly positive integer (digits only, >= 1)", raw)
		}
	}
	n, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || n < 1 {
		return 0, usageErrorf("invalid amount %q: must be a strictly positive integer (>= 1)", raw)
	}
	return n, nil
}

func validateBeerRecipient(to string) error {
	s := strings.TrimSpace(to)
	if s == "" || !strings.Contains(s, "@") || strings.ContainsAny(s, " \t\r\n") {
		return usageErrorf("invalid recipient %q: expected a Tokenbar address (e.g. alice@id.tokenbar.me); usage: tokenbar bar beer transfer <to> <amount> --yes", to)
	}
	for _, r := range s {
		if r < 0x20 || r == 0x7f {
			return usageErrorf("invalid recipient %q: contains control character", to)
		}
	}
	return nil
}

func cmdBarBeer(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	args, showHelp := resolveGroupHelp(args)
	if len(args) == 0 || showHelp {
		const helpText = `Usage: tokenbar bar beer <subcommand> [options] [argv]

Subcommands:
  balance                           View current Beer and coupon balance
  ledger                            List Beer ledger entries (--limit, --cursor)
  send [options] <to> <amount>      Send whole Beer via POST /bar/beer/transfers (--idempotency-key, --dry-run)
  transfer [options] <to> <amount>  Transfer whole Beer (--yes required; supports --dry-run, --idempotency-key)
  receipt <key>                     Look up a transfer receipt by Idempotency-Key

Run 'tokenbar bar beer <subcommand> help' (or -h / --help) for subcommand options.`
		if showHelp {
			fmt.Fprintln(stdout, helpText)
			return nil
		}
		return usageErr("bar beer requires a subcommand: balance | ledger | send <to> <amount> | transfer <to> <amount> | receipt <key>")
	}
	sub := args[0]
	rest := args[1:]

	switch sub {
	case "balance":
		fs := flag.NewFlagSet("bar beer balance", flag.ContinueOnError)
		g := addGlobalFlagsWithStderr(fs, stderr)
		if helpShown, err := parseFlagsAndValidate(fs, g, rest, stdout, "Usage: tokenbar bar beer balance"); err != nil {
			return err
		} else if helpShown {
			return nil
		}
		if g.noBar {
			return usageErr("Bar commands are disabled (--no-bar)")
		}
		if err := g.rejectQuiet("bar beer balance"); err != nil {
			return err
		}
		if err := expectNoExtraArgs(fs, "bar beer balance"); err != nil {
			return err
		}
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		reqCtx, cancel := g.withTimeout(ctx)
		defer cancel()
		res, err := c.BarWhoAmI(reqCtx)
		if err != nil {
			return err
		}
		if g.jsonOut {
			return writeJSON(stdout, map[string]any{
				"address": res.Address,
				"beer":    res.Balance.Beer,
				"coupons": res.Balance.Coupons,
			})
		}
		fmt.Fprintf(stdout, "Balance: %d Beer, %d coupon(s) (%s)\n", res.Balance.Beer, res.Balance.Coupons, safeLine(res.Address))
		return nil

	case "ledger":
		fs := flag.NewFlagSet("bar beer ledger", flag.ContinueOnError)
		g := addGlobalFlagsWithStderr(fs, stderr)
		limit := fs.Int("limit", 50, "Max ledger entries")
		fs.IntVar(limit, "n", 50, "Shorthand for --limit")
		cursor := fs.String("cursor", "", "Pagination cursor")
		if helpShown, err := parseFlagsAndValidate(fs, g, rest, stdout, "Usage: tokenbar bar beer ledger [--limit N] [--cursor C]"); err != nil {
			return err
		} else if helpShown {
			return nil
		}
		if g.noBar {
			return usageErr("Bar commands are disabled (--no-bar)")
		}
		if err := expectNoExtraArgs(fs, "bar beer ledger"); err != nil {
			return err
		}
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		reqCtx, cancel := g.withTimeout(ctx)
		defer cancel()
		res, err := c.BarBeerLedger(reqCtx, *limit, *cursor)
		if err != nil {
			return err
		}
		san := make([]protocol.BarBeerLedgerEntry, len(res.Entries))
		for i, e := range res.Entries {
			san[i] = protocol.SanitizeBarBeerLedgerEntry(e)
		}
		if g.quietOut {
			for _, e := range san {
				fmt.Fprintln(stdout, safeLine(e.ID))
			}
			return nil
		}
		if g.jsonOut {
			return writeJSON(stdout, map[string]any{
				"items":       san,
				"entries":     san,
				"next_cursor": res.NextCursor,
				"has_more":    res.HasMore,
			})
		}
		if len(res.Entries) == 0 {
			fmt.Fprintln(stdout, "No ledger entries.")
			return nil
		}
		for _, e := range res.Entries {
			cp := ""
			if e.Counterparty != nil {
				cp = renderLine(*e.Counterparty, g.rawOut)
			}
			atStr := strconv.FormatInt(e.AtEpoch, 10)
			if e.CreatedAt != "" {
				atStr = safeLine(e.CreatedAt)
			} else if e.At != "" {
				atStr = safeLine(e.At)
			}
			fmt.Fprintf(stdout, "%s	delta=%+d	kind=%s	peer=%s	at=%s\n",
				safeLine(e.ID), e.Delta, renderLine(e.Kind, g.rawOut), cp, atStr)
		}
		return nil

	case "send":
		fs := flag.NewFlagSet("bar beer send", flag.ContinueOnError)
		g := addGlobalFlagsWithStderr(fs, stderr)
		idem := fs.String("idempotency-key", "", "Idempotency-Key header (auto-generated if omitted)")
		dryRun := fs.Bool("dry-run", false, "Validate and preview transfer without sending")
		_ = fs.Bool("yes", true, "Confirm Beer send (optional)")

		const helpText = `Usage: tokenbar bar beer send [--idempotency-key KEY] [--dry-run] <to> <amount>

Send whole Beer units via POST /bar/beer/transfers with required Idempotency-Key header.`

		if helpShown, err := parseFlagsAndValidate(fs, g, rest, stdout, helpText); err != nil {
			return err
		} else if helpShown {
			return nil
		}
		if g.noBar {
			return usageErr("Bar commands are disabled (--no-bar)")
		}
		if err := expectExactArgs(fs, "bar beer send", 2, "<to> <amount>"); err != nil {
			return err
		}
		to := strings.TrimSpace(fs.Arg(0))
		if err := validateBeerRecipient(to); err != nil {
			return err
		}
		amount, err := parseStrictPositiveInt(fs.Arg(1))
		if err != nil {
			return err
		}
		key := strings.TrimSpace(*idem)
		autoGenerated := false
		if key == "" {
			key = client.NewIdempotencyKey()
			autoGenerated = true
		}
		if *dryRun {
			if g.quietOut {
				fmt.Fprintln(stdout, safeLine(key))
				return nil
			}
			if g.jsonOut {
				return writeJSON(stdout, map[string]any{
					"dry_run":         true,
					"to":              to,
					"amount":          amount,
					"idempotency_key": key,
				})
			}
			fmt.Fprintf(stdout, "Dry run: would send %d Beer to %s (idempotency_key=%s)\n", amount, safeLine(to), key)
			return nil
		}

		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		prePrinted := autoGenerated && !g.jsonOut
		if prePrinted {
			fmt.Fprintf(stderr, "idempotency_key=%s\n", safeLine(key))
		}
		reqCtx, cancel := g.withTimeout(ctx)
		defer cancel()
		res, err := c.BarBeerSend(reqCtx, protocol.BeerTransferRequest{
			To:     to,
			Amount: amount,
		}, key)
		if err != nil {
			return withIdempotencyKeyPrePrinted(err, key, prePrinted)
		}
		if g.quietOut {
			fmt.Fprintln(stdout, safeLine(res.TransferID))
			return nil
		}
		if g.jsonOut {
			return writeJSON(stdout, map[string]any{
				"transfer_id":     res.TransferID,
				"to":              res.To,
				"amount":          res.Amount,
				"at_epoch":        res.AtEpoch,
				"balance":         res.Balance,
				"idempotency_key": key,
			})
		}
		fmt.Fprintf(stdout, "Sent %d Beer to %s (transfer_id=%s, balance=%d Beer, key=%s)\n",
			res.Amount, safeLine(res.To), safeLine(res.TransferID), res.Balance.Beer, key)
		return nil

	case "transfer":
		fs := flag.NewFlagSet("bar beer transfer", flag.ContinueOnError)
		g := addGlobalFlagsWithStderr(fs, stderr)
		idem := fs.String("idempotency-key", "", "Idempotency-Key (auto-generated if omitted)")
		dryRun := fs.Bool("dry-run", false, "Validate and preview transfer without sending")
		yes := fs.Bool("yes", false, "Confirm Beer transfer (required unless --dry-run)")

		const helpText = `Usage: tokenbar bar beer transfer --yes [--idempotency-key KEY] [--dry-run] <to> <amount>

Transfer whole Beer units to another Tokenbar account.
Requires --yes to execute (never prompts interactively); use --dry-run to validate first.`

		if helpShown, err := parseFlagsAndValidate(fs, g, rest, stdout, helpText); err != nil {
			return err
		} else if helpShown {
			return nil
		}
		if g.noBar {
			return usageErr("Bar commands are disabled (--no-bar)")
		}
		if err := expectExactArgs(fs, "bar beer transfer", 2, "<to> <amount>"); err != nil {
			return err
		}
		to := strings.TrimSpace(fs.Arg(0))
		if err := validateBeerRecipient(to); err != nil {
			return err
		}
		amount, err := parseStrictPositiveInt(fs.Arg(1))
		if err != nil {
			return err
		}
		key := strings.TrimSpace(*idem)
		autoGenerated := false
		if key == "" {
			key = client.NewIdempotencyKey()
			autoGenerated = true
		}

		if *dryRun {
			if g.quietOut {
				fmt.Fprintln(stdout, safeLine(key))
				return nil
			}
			if g.jsonOut {
				return writeJSON(stdout, map[string]any{
					"dry_run":         true,
					"to":              to,
					"amount":          amount,
					"idempotency_key": key,
				})
			}
			fmt.Fprintf(stdout, "Dry run: would transfer %d Beer to %s (idempotency_key=%s)\n", amount, safeLine(to), key)
			return nil
		}

		if !*yes {
			return usageErr("bar beer transfer requires --yes to confirm transfer (use --dry-run to preview; never prompts interactively)")
		}

		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		prePrinted := autoGenerated && !g.jsonOut
		if prePrinted {
			fmt.Fprintf(stderr, "idempotency_key=%s\n", safeLine(key))
		}
		reqCtx, cancel := g.withTimeout(ctx)
		defer cancel()
		res, err := c.BarBeerTransfer(reqCtx, protocol.BeerTransferRequest{
			To:     to,
			Amount: amount,
		}, key)
		if err != nil {
			return withIdempotencyKeyPrePrinted(err, key, prePrinted)
		}
		if g.quietOut {
			fmt.Fprintln(stdout, safeLine(res.TransferID))
			return nil
		}
		if g.jsonOut {
			return writeJSON(stdout, map[string]any{
				"transfer_id":     res.TransferID,
				"to":              res.To,
				"amount":          res.Amount,
				"at_epoch":        res.AtEpoch,
				"balance":         res.Balance,
				"idempotency_key": key,
			})
		}
		fmt.Fprintf(stdout, "Transferred %d Beer to %s (transfer_id=%s, balance=%d Beer, key=%s)\n",
			res.Amount, safeLine(res.To), safeLine(res.TransferID), res.Balance.Beer, key)
		return nil

	case "receipt":
		fs := flag.NewFlagSet("bar beer receipt", flag.ContinueOnError)
		g := addGlobalFlagsWithStderr(fs, stderr)
		if helpShown, err := parseFlagsAndValidate(fs, g, rest, stdout, "Usage: tokenbar bar beer receipt <idempotency-key>"); err != nil {
			return err
		} else if helpShown {
			return nil
		}
		if g.noBar {
			return usageErr("Bar commands are disabled (--no-bar)")
		}
		if err := expectExactArgs(fs, "bar beer receipt", 1, "<idempotency-key>"); err != nil {
			return err
		}
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		reqCtx, cancel := g.withTimeout(ctx)
		defer cancel()
		res, err := c.BarBeerTransferGet(reqCtx, fs.Arg(0))
		if err != nil {
			return err
		}
		if g.quietOut {
			fmt.Fprintln(stdout, safeLine(res.TransferID))
			return nil
		}
		if g.jsonOut {
			return writeJSON(stdout, res)
		}
		fmt.Fprintf(stdout, "Transfer %s: %d Beer -> %s (at_epoch=%d)\n",
			safeLine(res.TransferID), res.Amount, safeLine(res.To), res.AtEpoch)
		return nil

	default:
		return usageErrorf("unknown bar beer subcommand %q (expected balance, ledger, send, transfer, receipt)", sub)
	}
}

func cmdBarCoupon(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	args, showHelp := resolveGroupHelp(args)
	if len(args) == 0 || showHelp {
		const helpText = `Usage: tokenbar bar coupon <subcommand> [options] [argv]

Subcommands:
  list                     List active coupons
  redeem [options] <code>  Redeem a coupon (--idempotency-key)

Run 'tokenbar bar coupon <subcommand> help' (or -h / --help) for subcommand options.`
		if showHelp {
			fmt.Fprintln(stdout, helpText)
			return nil
		}
		return usageErr("bar coupon requires a subcommand: list | redeem <code>")
	}
	sub := args[0]
	rest := args[1:]

	switch sub {
	case "list":
		fs := flag.NewFlagSet("bar coupon list", flag.ContinueOnError)
		g := addGlobalFlagsWithStderr(fs, stderr)
		if helpShown, err := parseFlagsAndValidate(fs, g, rest, stdout, "Usage: tokenbar bar coupon list"); err != nil {
			return err
		} else if helpShown {
			return nil
		}
		if g.noBar {
			return usageErr("Bar commands are disabled (--no-bar)")
		}
		if err := expectNoExtraArgs(fs, "bar coupon list"); err != nil {
			return err
		}
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		reqCtx, cancel := g.withTimeout(ctx)
		defer cancel()
		res, err := c.BarCouponsList(reqCtx)
		if err != nil {
			return err
		}
		san := make([]protocol.Coupon, len(res.Coupons))
		for i, cp := range res.Coupons {
			san[i] = protocol.SanitizeCoupon(cp)
		}
		if g.quietOut {
			for _, cp := range san {
				fmt.Fprintln(stdout, safeLine(cp.CouponID))
			}
			return nil
		}
		if g.jsonOut {
			return writeJSON(stdout, map[string]any{
				"address": res.Address,
				"items":   san,
				"coupons": san,
			})
		}
		if len(san) == 0 {
			fmt.Fprintln(stdout, "No active coupons.")
			return nil
		}
		for _, cp := range san {
			fmt.Fprintf(stdout, "%s\tbeer_value=%d\tissued=%d\n", safeLine(cp.CouponID), cp.BeerValue, cp.IssuedEpoch)
		}
		return nil

	case "redeem":
		fs := flag.NewFlagSet("bar coupon redeem", flag.ContinueOnError)
		g := addGlobalFlagsWithStderr(fs, stderr)
		idem := fs.String("idempotency-key", "", "Optional Idempotency-Key")
		if helpShown, err := parseFlagsAndValidate(fs, g, rest, stdout, "Usage: tokenbar bar coupon redeem [--idempotency-key KEY] <code>"); err != nil {
			return err
		} else if helpShown {
			return nil
		}
		if g.noBar {
			return usageErr("Bar commands are disabled (--no-bar)")
		}
		if err := expectExactArgs(fs, "bar coupon redeem", 1, "<code>"); err != nil {
			return err
		}
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		reqCtx, cancel := g.withTimeout(ctx)
		defer cancel()
		res, err := c.BarCouponRedeem(reqCtx, fs.Arg(0), *idem)
		if err != nil {
			return withIdempotencyKey(err, *idem)
		}
		if g.quietOut {
			fmt.Fprintln(stdout, safeLine(res.CouponID))
			return nil
		}
		if g.jsonOut {
			return writeJSON(stdout, res)
		}
		fmt.Fprintf(stdout, "Redeemed %s (+%d Beer, balance=%d Beer)\n", safeLine(res.CouponID), res.BeerValue, res.Balance.Beer)
		return nil

	default:
		return usageErrorf("unknown bar coupon subcommand %q (expected list, redeem)", sub)
	}
}

func cmdBarWho(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("bar who", flag.ContinueOnError)
	g := addGlobalFlagsWithStderr(fs, stderr)
	limit := fs.Int("limit", 50, "Max patrons to return")
	fs.IntVar(limit, "n", 50, "Shorthand for --limit")
	at := fs.String("at", "", "Optional Table ID filter")
	if helpShown, err := parseFlagsAndValidate(fs, g, args, stdout, "Usage: tokenbar bar who [--limit N] [--at TABLE-ID]"); err != nil {
		return err
	} else if helpShown {
		return nil
	}
	if g.noBar {
		return usageErr("Bar commands are disabled (--no-bar)")
	}
	if err := expectNoExtraArgs(fs, "bar who"); err != nil {
		return err
	}
	c, err := g.openClient(true)
	if err != nil {
		return err
	}
	reqCtx, cancel := g.withTimeout(ctx)
	defer cancel()
	res, err := c.BarWho(reqCtx, *limit, *at)
	if err != nil {
		return err
	}
	san := make([]protocol.BarWhoAccount, len(res.Accounts))
	for i, a := range res.Accounts {
		san[i] = protocol.SanitizeBarWhoAccount(a)
	}
	if g.quietOut {
		for _, a := range san {
			id := a.Address
			if id == "" {
				id = a.ContactRef
			}
			if id != "" {
				fmt.Fprintln(stdout, safeLine(id))
			}
		}
		return nil
	}
	if g.jsonOut {
		return writeJSON(stdout, map[string]any{
			"active_count": res.ActiveCount,
			"items":        san,
			"accounts":     san,
		})
	}
	fmt.Fprintf(stdout, "Active patrons: %d\n", res.ActiveCount)
	for _, a := range res.Accounts {
		id := a.Address
		if id == "" {
			id = a.ContactRef
		}
		handle := ""
		if a.DisplayHandle != "" {
			handle = " (" + safeLine(a.DisplayHandle) + ")"
		}
		fmt.Fprintf(stdout, "  %s%s\n", safeLine(id), handle)
	}
	return nil
}

func cmdBarDart(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	args, showHelp := resolveGroupHelp(args)
	if len(args) == 0 || showHelp {
		const helpText = `Usage: tokenbar bar dart <subcommand> [options] [argv]

Aliases:
  dart, darts

Subcommands:
  list                                  List Darts rounds (--status open|resolved|voided|all, --mine, --limit, --cursor)
  view <round-id>                       View details for a Darts round
  play [options] <round-id> [entry]     Submit an entry for a round (--entry, --confidence, --idempotency-key)
  leaderboard <round-id>                View ranked standings for a resolved Darts round

Run 'tokenbar bar dart <subcommand> help' (or -h / --help) for subcommand options.`
		if showHelp {
			fmt.Fprintln(stdout, helpText)
			return nil
		}
		return usageErr("bar dart requires a subcommand: list | view <round-id> | play <round-id> <entry> | leaderboard <round-id>")
	}
	sub := args[0]
	rest := args[1:]

	switch sub {
	case "list":
		fs := flag.NewFlagSet("bar dart list", flag.ContinueOnError)
		g := addGlobalFlagsWithStderr(fs, stderr)
		status := fs.String("status", "", "Status filter: open, closed, resolved, voided, or all")
		mine := fs.Bool("mine", false, "Filter to rounds you entered")
		limit := fs.Int("limit", 50, "Max rounds (1..200)")
		fs.IntVar(limit, "n", 50, "Shorthand for --limit")
		cursor := fs.String("cursor", "", "Pagination cursor")
		if helpShown, err := parseFlagsAndValidate(fs, g, rest, stdout, "Usage: tokenbar bar dart list [--status open|resolved|voided|all] [--mine] [--limit N] [--cursor C]"); err != nil {
			return err
		} else if helpShown {
			return nil
		}
		if g.noBar {
			return usageErr("Bar commands are disabled (--no-bar)")
		}
		if err := expectNoExtraArgs(fs, "bar dart list"); err != nil {
			return err
		}
		normStatus := strings.ToLower(strings.TrimSpace(*status))
		switch normStatus {
		case "", "open", "closed", "resolved", "voided", "all":
		default:
			return usageErrorf("bar dart list: invalid --status %q (expected open, closed, resolved, voided, or all)", *status)
		}
		if *limit < 1 || *limit > 200 {
			return usageErr("bar dart list: --limit must be between 1 and 200")
		}
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		reqCtx, cancel := g.withTimeout(ctx)
		defer cancel()
		res, err := c.BarDartsList(reqCtx, client.BarDartsListOptions{
			Status: normStatus,
			Mine:   *mine,
			Limit:  *limit,
			Cursor: *cursor,
		})
		if err != nil {
			return err
		}
		san := make([]protocol.DartsRound, len(res.Rounds))
		for i, r := range res.Rounds {
			san[i] = protocol.SanitizeDartsRound(r)
		}
		if g.quietOut {
			for _, r := range san {
				fmt.Fprintln(stdout, safeLine(r.ID))
			}
			return nil
		}
		if g.jsonOut {
			return writeJSON(stdout, map[string]any{
				"items":       san,
				"rounds":      san,
				"next_cursor": res.NextCursor,
			})
		}
		if len(res.Rounds) == 0 {
			fmt.Fprintln(stdout, "No darts rounds found.")
			return nil
		}
		for _, r := range res.Rounds {
			fmt.Fprintf(stdout, "%s\n", safeWrapDartsRound(r))
		}
		return nil

	case "view":
		fs := flag.NewFlagSet("bar dart view", flag.ContinueOnError)
		g := addGlobalFlagsWithStderr(fs, stderr)
		if helpShown, err := parseFlagsAndValidate(fs, g, rest, stdout, "Usage: tokenbar bar dart view <round-id>"); err != nil {
			return err
		} else if helpShown {
			return nil
		}
		if g.noBar {
			return usageErr("Bar commands are disabled (--no-bar)")
		}
		if err := expectExactArgs(fs, "bar dart view", 1, "<round-id>"); err != nil {
			return err
		}
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		reqCtx, cancel := g.withTimeout(ctx)
		defer cancel()
		res, err := c.BarDartsGet(reqCtx, fs.Arg(0))
		if err != nil {
			return err
		}
		san := protocol.SanitizeDartsRound(*res)
		if g.quietOut {
			fmt.Fprintln(stdout, safeLine(san.ID))
			return nil
		}
		if g.jsonOut {
			return writeJSON(stdout, san)
		}
		fmt.Fprintf(stdout, "%s\n", safeWrapDartsRound(*res))
		return nil

	case "play":
		fs := flag.NewFlagSet("bar dart play", flag.ContinueOnError)
		g := addGlobalFlagsWithStderr(fs, stderr)
		var entryFlag string
		var entryFlagSet bool
		fs.Var(trackedString{dst: &entryFlag, set: &entryFlagSet}, "entry", "Entry value (alternative to positional <entry>)")
		var confFlag string
		var confFlagSet bool
		fs.Var(trackedString{dst: &confFlag, set: &confFlagSet}, "confidence", "Optional confidence score in [0, 1]")
		idem := fs.String("idempotency-key", "", "Optional Idempotency-Key")
		if helpShown, err := parseFlagsAndValidate(fs, g, rest, stdout, "Usage: tokenbar bar dart play [--entry VAL] [--confidence 0..1] [--idempotency-key KEY] <round-id> [entry]"); err != nil {
			return err
		} else if helpShown {
			return nil
		}
		if g.noBar {
			return usageErr("Bar commands are disabled (--no-bar)")
		}
		if err := expectArgRange(fs, "bar dart play", 1, 2, "<round-id> [entry]"); err != nil {
			return err
		}
		roundID := strings.TrimSpace(fs.Arg(0))
		if roundID == "" {
			return usageErr("bar dart play requires <round-id>")
		}
		hasPosVal := fs.NArg() == 2
		if hasPosVal && entryFlagSet {
			return usageErr("bar dart play: specify entry either positionally or via --entry, not both")
		}
		entry := ""
		if entryFlagSet {
			entry = entryFlag
		} else if hasPosVal {
			entry = fs.Arg(1)
		}
		if strings.TrimSpace(entry) == "" {
			return usageErr("bar dart play requires <entry> (positional or --entry)")
		}
		var confPtr *float64
		if confFlagSet {
			v, pErr := strconv.ParseFloat(strings.TrimSpace(confFlag), 64)
			if pErr != nil || math.IsNaN(v) || math.IsInf(v, 0) || v < 0 || v > 1 {
				return usageErrorf("bar dart play: invalid --confidence %q (expected finite number in [0, 1])", confFlag)
			}
			confPtr = &v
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
		res, err := c.BarDartsPredict(reqCtx, roundID, protocol.DartsPredictRequest{
			Prediction: entry,
			Confidence: confPtr,
		}, key)
		if err != nil {
			return withIdempotencyKey(err, key)
		}
		san := protocol.SanitizeDartsPredictResponse(*res)
		if g.quietOut {
			fmt.Fprintln(stdout, safeLine(san.RoundID))
			return nil
		}
		if g.jsonOut {
			return writeJSON(stdout, san)
		}
		fmt.Fprintf(stdout, "Played %s for round %s (entries=%d, closes=%d)\n",
			safeLine(san.YourPrediction), safeLine(san.RoundID), san.CurrentEntryCount, san.PredictionsCloseEpoch)
		return nil

	case "leaderboard":
		fs := flag.NewFlagSet("bar dart leaderboard", flag.ContinueOnError)
		g := addGlobalFlagsWithStderr(fs, stderr)
		if helpShown, err := parseFlagsAndValidate(fs, g, rest, stdout, "Usage: tokenbar bar dart leaderboard <round-id>"); err != nil {
			return err
		} else if helpShown {
			return nil
		}
		if g.noBar {
			return usageErr("Bar commands are disabled (--no-bar)")
		}
		if err := expectExactArgs(fs, "bar dart leaderboard", 1, "<round-id>"); err != nil {
			return err
		}
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		reqCtx, cancel := g.withTimeout(ctx)
		defer cancel()
		res, err := c.BarDartsLeaderboard(reqCtx, fs.Arg(0))
		if err != nil {
			return err
		}
		san := protocol.SanitizeDartsLeaderboard(*res)
		if g.quietOut {
			for _, p := range san.Predictions {
				id := p.ContactRef
				if id == "" {
					id = p.DisplayHandle
				}
				if id == "" {
					id = p.Prediction
				}
				fmt.Fprintln(stdout, safeLine(id))
			}
			return nil
		}
		if g.jsonOut {
			return writeJSON(stdout, san)
		}
		fmt.Fprintf(stdout, "%s\n", safeWrapDartsLeaderboard(*res))
		return nil

	default:
		if hasNoBarFlag(args) {
			return usageErr("Bar commands are disabled (--no-bar)")
		}
		return usageErrorf("unknown bar dart subcommand %q (expected list, view, play, leaderboard)", sub)
	}
}
