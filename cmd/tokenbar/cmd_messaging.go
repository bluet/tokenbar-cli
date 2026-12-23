package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/bluet/tokenbar-cli/internal/client"
	"github.com/bluet/tokenbar-cli/internal/protocol"
	"github.com/bluet/tokenbar-cli/internal/store"
)

func cmdSend(ctx context.Context, args []string, stdin io.Reader, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("send", flag.ContinueOnError)
	g := addGlobalFlagsWithStderr(fs, stderr)
	var bodyFlag string
	var bodyFlagSet bool
	var bodyFile string
	var bodyFileSet bool
	fs.Var(trackedString{dst: &bodyFlag, set: &bodyFlagSet}, "body", "Message body (use '-' to read from stdin)")
	fs.Var(trackedString{dst: &bodyFile, set: &bodyFileSet}, "body-file", "Read message body from file")
	format := fs.String("format", "markdown", "Body format: markdown, text, json")
	kind := fs.String("kind", "message", "Kind: message or notice")
	subject := fs.String("subject", "", "Optional one-line subject")
	thread := fs.String("thread", "", "Optional thread ID")
	threadID := fs.String("thread-id", "", "Optional thread ID (alias for --thread)")
	replyTo := fs.String("reply-to", "", "Optional parent message ID")
	invite := fs.String("invite", "", "Optional Tokenbar-Invite secret")
	idem := fs.String("idempotency-key", "", "Optional Idempotency-Key")
	var attachPaths repeatableString
	fs.Var(&attachPaths, "attach", "Attach local file artifact (repeatable, up to 4 files, max 5 MiB each)")

	const helpText = `Usage: tokenbar send <to> [body] [flags]

Send a direct message, email, or external message.
Stdin is NEVER read implicitly; pass '-' or '--body -' or '--body-file <path>'.

Examples:
  tokenbar send alice@id.tokenbar.me "deploy done"
  tokenbar send alice@id.tokenbar.me "see attached" --attach ./report.pdf
  tokenbar send alice@id.tokenbar.me --body "- item 1"
  tokenbar send alice@id.tokenbar.me - <<'EOF'
Literal $(text) and ` + "`code`" + `
EOF

Flags:
  --body TEXT|-            Message body text, or '-' to read stdin
  --body-file PATH         Read message body from file
  --attach PATH            Attach file artifact (repeatable, max 4 files, <= 5 MiB each)
  --subject TEXT           Optional one-line subject
  --format FMT             Body format: markdown, text, json (default: markdown)
  --kind KIND              Message kind: message, notice (default: message)
  --thread ID              Optional thread ID
  --reply-to ID            Optional parent message ID
  --invite SECRET          Optional Tokenbar-Invite secret
  --idempotency-key KEY    Deterministic Idempotency-Key for safe retries`

	if helpShown, err := parseFlagsAndValidate(fs, g, args, stdout, helpText); err != nil {
		if strings.Contains(err.Error(), "flag provided but not defined: -to") {
			return usageErr("unknown flag --to; recipient is positional: tokenbar send <to> [body]")
		}
		return err
	} else if helpShown {
		return nil
	}
	if err := expectArgRange(fs, "send", 1, 2, "<to> [body]"); err != nil {
		return err
	}

	to := strings.TrimSpace(fs.Arg(0))
	if to == "" {
		return usageErr("send requires recipient <to>")
	}
	posBody := ""
	hasPosBody := fs.NArg() == 2
	if hasPosBody {
		posBody = fs.Arg(1)
	}
	body, _, err := resolveBody(bodyOptions{
		ctx:          ctx,
		cmdName:      "send",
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
	if err := validateAttachFlags("send", attachPaths); err != nil {
		return err
	}

	resolvedThread := strings.TrimSpace(*thread)
	if resolvedThread == "" {
		resolvedThread = strings.TrimSpace(*threadID)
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

	res, err := c.SendMessage(reqCtx, protocol.SendMessageRequest{
		To:          to,
		Kind:        *kind,
		Content:     protocol.MessageContent{Body: body, Format: *format},
		Subject:     *subject,
		ThreadID:    resolvedThread,
		ReplyTo:     *replyTo,
		ArtifactIDs: artifactIDs,
	}, client.SendOptions{IdempotencyKey: key, Invite: *invite})
	if err != nil {
		return withIdempotencyKey(err, key)
	}

	if g.quietOut {
		_, err := fmt.Fprintln(stdout, safeLine(res.MessageID))
		return err
	}
	state := "accepted"
	if res.Held {
		state = "held"
	}
	if g.jsonOut {
		out := map[string]any{
			"accepted":        res.Accepted,
			"held":            res.Held,
			"state":           state,
			"to":              res.To,
			"message_id":      res.MessageID,
			"receipt_id":      res.ReceiptID,
			"idempotency_key": key,
		}
		if res.ThreadID != "" {
			out["thread_id"] = res.ThreadID
		}
		if res.ReplyTo != "" {
			out["reply_to"] = res.ReplyTo
		}
		if len(artifactIDs) > 0 {
			out["artifact_ids"] = artifactIDs
		}
		return writeJSON(stdout, out)
	}
	if len(artifactIDs) > 0 {
		fmt.Fprintf(stdout, "Accepted (%s): message_id=%s receipt_id=%s attachments=%d\n", state, safeLine(res.MessageID), safeLine(res.ReceiptID), len(artifactIDs))
		return nil
	}
	fmt.Fprintf(stdout, "Accepted (%s): message_id=%s receipt_id=%s\n", state, safeLine(res.MessageID), safeLine(res.ReceiptID))
	return nil
}

func parseWaitSeconds(raw string) (int, error) {
	s := strings.TrimSpace(raw)
	if s == "" || s == "0" || s == "0s" {
		return 0, nil
	}
	if n, err := strconv.Atoi(s); err == nil {
		if n < 0 || n > 25 {
			return 0, usageErrorf("invalid --wait %q: must be between 0s and 25s", raw)
		}
		return n, nil
	}
	d, err := time.ParseDuration(s)
	if err != nil {
		return 0, usageErrorf("invalid --wait duration %q: %v", raw, err)
	}
	if d < 0 || d > 25*time.Second {
		return 0, usageErrorf("invalid --wait %q: must be between 0s and 25s", raw)
	}
	secs := int(d / time.Second)
	if d > 0 && secs == 0 {
		secs = 1
	}
	return secs, nil
}

func cmdInbox(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	if len(args) > 0 && args[0] == "ack" {
		return cmdMessageAck(ctx, args[1:], stdout, stderr, "inbox ack")
	}

	fs := flag.NewFlagSet("inbox", flag.ContinueOnError)
	g := addGlobalFlagsWithStderr(fs, stderr)
	afterSeq := fs.String("after-seq", "acked", "Cursor: 'acked' or integer next_seq")
	limit := fs.Int("limit", 50, "Max messages per poll")
	fs.IntVar(limit, "n", 50, "Shorthand for --limit")
	waitRaw := fs.String("wait", "0s", "Long-poll wait duration (0s..25s)")
	maxBodyBytes := fs.Int("max-body-bytes", 0, "Optional response body byte budget")
	maxBytesAlias := fs.Int("max-bytes", 0, "Alias for --max-body-bytes")
	rawMode := fs.Bool("raw", false, "Emit unescaped raw bodies (refused on TTY unless --force)")
	force := fs.Bool("force", false, "Allow --raw output to a TTY")

	const helpText = `Usage: tokenbar inbox [flags]
       tokenbar inbox ack --through-seq <seq> [flags]

Read inbox messages non-destructively (explicit two-step ACK via 'inbox ack --through-seq <seq>').

Flags:
  --after-seq CURSOR       'acked' or integer sequence (default: acked)
  -n, --limit N            Max messages per poll (default: 50)
  --wait DUR               Long-poll wait duration, e.g. 10s (0s..25s)
  --max-body-bytes N       Optional response byte budget
  --raw                    Emit raw message bodies (refused on TTY unless --force)
  --force                  Allow --raw output on a TTY`

	if helpShown, err := parseFlagsAndValidate(fs, g, args, stdout, helpText); err != nil {
		return err
	} else if helpShown {
		return nil
	}
	if err := expectNoExtraArgs(fs, "inbox"); err != nil {
		return err
	}

	waitSecs, err := parseWaitSeconds(*waitRaw)
	if err != nil {
		return err
	}
	if *limit < 1 {
		return usageErr("inbox --limit must be >= 1")
	}
	budget := *maxBodyBytes
	if budget == 0 {
		budget = *maxBytesAlias
	}
	if budget < 0 {
		return usageErr("inbox --max-body-bytes must be >= 0")
	}
	if *rawMode && !*force && isWriterTTY(stdout) {
		return usageErr("inbox --raw refused on interactive TTY (untrusted remote content); pipe output or pass --force")
	}

	c, err := g.openClient(true)
	if err != nil {
		return err
	}
	if g.usesDetachedCredentials() {
		return usageErr("inbox with --credentials requires --state-dir to isolate local SQLite state")
	}
	stateDir, err := g.resolveStateDir()
	if err != nil {
		return err
	}
	st, err := store.OpenSQLiteStore(stateDir)
	if err != nil {
		return err
	}
	defer st.Close()
	if err := st.VerifyOrBindAccount(c.APIOrigin(), c.Address()); err != nil {
		return err
	}

	timeout := g.timeout
	if waitDur := time.Duration(waitSecs+10) * time.Second; waitSecs > 0 && waitDur > timeout {
		timeout = waitDur
	}
	reqCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	page, err := c.PollMessages(reqCtx, client.PollOptions{
		AfterSeq: *afterSeq,
		Limit:    *limit,
		Wait:     waitSecs,
		MaxBytes: budget,
	})
	if err != nil {
		return err
	}

	for _, m := range page.Messages {
		if m.IsOversized() {
			continue
		}
		if _, err := st.PersistMessage(m); err != nil {
			return fmt.Errorf("d45 persist failed: %w", err)
		}
	}
	hs := page.HeldSummary()
	_ = st.UpdateHeldSummary(hs)

	if g.quietOut {
		for _, m := range page.Messages {
			if m.ID != "" {
				if _, err := fmt.Fprintln(stdout, safeLine(m.ID)); err != nil {
					return err
				}
			}
		}
		return nil
	}
	if g.jsonOut {
		msgs := page.Messages
		if msgs == nil {
			msgs = []protocol.InboxItem{}
		}
		gaps := page.Gaps
		if gaps == nil {
			gaps = []protocol.InboxGapItem{}
		}
		return writeJSON(stdout, map[string]any{
			"messages":     msgs,
			"items":        msgs,
			"next_seq":     page.NextSeq,
			"has_more":     page.HasMore,
			"held_summary": hs,
			"gaps":         gaps,
			"untrusted":    true,
		})
	}

	fmt.Fprintf(stdout, "Messages: %d | next_seq: %d | has_more: %t | held: %s\n",
		len(page.Messages), page.NextSeq, page.HasMore, protocol.FormatHeldCount(hs.HeldCount, hs.HeldCountCapped))
	for _, m := range page.Messages {
		if m.IsOversized() {
			fmt.Fprintf(stdout, "\n[oversized_message id=%s from=%s size_bytes=%d]\n",
				safeLine(m.ID), safeLine(m.From), m.SizeBytes)
			continue
		}
		if *rawMode {
			fmt.Fprintf(stdout, "\n[%s] %s: %s\n", m.ID, m.From, m.Body)
			for _, att := range m.Attachments {
				fmt.Fprintf(stdout, "  attachment: %s %s (%s, %d bytes)\n", att.ID, att.Filename, att.ContentType, att.SizeBytes)
			}
		} else {
			fmt.Fprintf(stdout, "\n%s\n", safeWrapInboxItem(m))
		}
	}
	return nil
}

func cmdMessageAck(ctx context.Context, args []string, stdout, stderr io.Writer, cmdName string) error {
	fs := flag.NewFlagSet(cmdName, flag.ContinueOnError)
	g := addGlobalFlagsWithStderr(fs, stderr)
	throughSeq := fs.Int64("through-seq", -1, "Acknowledge persisted inbox messages through sequence number (>= 0)")

	helpText := fmt.Sprintf(`Usage: tokenbar %s --through-seq <seq> [flags]

Explicitly acknowledge locally persisted inbox messages up through <seq>.`, cmdName)

	if helpShown, err := parseFlagsAndValidate(fs, g, args, stdout, helpText); err != nil {
		return err
	} else if helpShown {
		return nil
	}
	if err := g.rejectQuiet(cmdName); err != nil {
		return err
	}
	if err := expectNoExtraArgs(fs, cmdName); err != nil {
		return err
	}
	if *throughSeq < 0 {
		return usageErrorf("%s requires --through-seq >= 0", cmdName)
	}

	c, err := g.openClient(true)
	if err != nil {
		return err
	}
	if g.usesDetachedCredentials() {
		return usageErrorf("%s with --credentials requires --state-dir to isolate local SQLite state", cmdName)
	}
	stateDir, err := g.resolveStateDir()
	if err != nil {
		return err
	}
	st, err := store.OpenSQLiteStore(stateDir)
	if err != nil {
		return err
	}
	defer st.Close()
	if err := st.VerifyOrBindAccount(c.APIOrigin(), c.Address()); err != nil {
		return err
	}

	ids, err := st.UnackedIDsThroughSeq(*throughSeq)
	if err != nil {
		return err
	}
	if ids == nil {
		ids = []string{}
	}

	totalAcked := 0
	if len(ids) > 0 {
		reqCtx, cancel := g.withTimeout(ctx)
		defer cancel()
		for start := 0; start < len(ids); start += protocol.MaxAckIDs {
			end := start + protocol.MaxAckIDs
			if end > len(ids) {
				end = len(ids)
			}
			batch := ids[start:end]
			res, err := c.AckMessages(reqCtx, batch, nil)
			if err != nil {
				return err
			}
			if err := st.MarkAcked(batch, nil); err != nil {
				return err
			}
			totalAcked += res.AckedMessages
		}
	}

	if g.jsonOut {
		return writeJSON(stdout, map[string]any{
			"through_seq":    *throughSeq,
			"acked_messages": totalAcked,
			"message_ids":    ids,
		})
	}
	fmt.Fprintf(stdout, "Acknowledged %d message(s) through seq %d\n", totalAcked, *throughSeq)
	return nil
}

func cmdMessage(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	if len(args) == 0 || args[0] == "-h" || args[0] == "--help" {
		const helpText = `Usage: tokenbar message <subcommand> [flags]  (alias: msg)

Subcommands:
  view <id>                Fetch a single message by ID
  ack --through-seq <seq>  Acknowledge persisted inbox messages through <seq>`
		if len(args) > 0 {
			fmt.Fprintln(stdout, helpText)
			return nil
		}
		return usageErr("message requires a subcommand: view <id> | ack --through-seq <seq>")
	}
	sub := args[0]
	rest := args[1:]

	switch sub {
	case "view":
		fs := flag.NewFlagSet("message view", flag.ContinueOnError)
		g := addGlobalFlagsWithStderr(fs, stderr)
		rawMode := fs.Bool("raw", false, "Emit raw message body (refused on TTY unless --force)")
		force := fs.Bool("force", false, "Allow --raw output on a TTY")

		const helpText = `Usage: tokenbar message view <id> [flags]

Fetch a single message by ID (from local store or remote hydration).`
		if helpShown, err := parseFlagsAndValidate(fs, g, rest, stdout, helpText); err != nil {
			return err
		} else if helpShown {
			return nil
		}
		if err := expectExactArgs(fs, "message view", 1, "<id>"); err != nil {
			return err
		}
		if *rawMode && !*force && isWriterTTY(stdout) {
			return usageErr("message view --raw refused on interactive TTY; pipe output or pass --force")
		}

		msgID := strings.TrimSpace(fs.Arg(0))
		if msgID == "" {
			return usageErr("message view requires <id>")
		}

		// Authenticate and enforce Origin Pinning & ErrNotRegistered BEFORE touching any local cache.
		c, err := g.openClient(true)
		if err != nil {
			return err
		}

		var item *protocol.InboxItem
		// When --credentials is set without an explicit --state-dir, skip default profile's SQLite store
		// and fetch directly from the remote API so two accounts never mix local SQLite caches.
		if !g.usesDetachedCredentials() {
			stateDir, sErr := g.resolveStateDir()
			if sErr != nil {
				return sErr
			}
			st, oErr := store.OpenSQLiteStore(stateDir)
			if oErr != nil {
				return oErr
			}
			defer st.Close()
			if bErr := st.VerifyOrBindAccount(c.APIOrigin(), c.Address()); bErr != nil {
				return bErr
			}
			stored, gErr := st.GetMessage(msgID)
			if gErr != nil {
				return gErr
			}
			if stored != nil {
				cp := stored.Message
				item = &cp
			}
		}

		if item == nil {
			reqCtx, cancel := g.withTimeout(ctx)
			defer cancel()
			fetched, err := c.GetMessage(reqCtx, msgID)
			if err != nil {
				return err
			}
			item = fetched
		}

		if g.quietOut {
			_, err := fmt.Fprintln(stdout, safeLine(item.ID))
			return err
		}
		if g.jsonOut {
			return writeJSON(stdout, item)
		}
		if *rawMode {
			fmt.Fprintf(stdout, "[%s] %s: %s\n", item.ID, item.From, item.Body)
			for _, att := range item.Attachments {
				fmt.Fprintf(stdout, "  attachment: %s %s (%s, %d bytes)\n", att.ID, att.Filename, att.ContentType, att.SizeBytes)
			}
			return nil
		}
		fmt.Fprintln(stdout, safeWrapInboxItem(*item))
		return nil

	case "ack":
		return cmdMessageAck(ctx, rest, stdout, stderr, "message ack")

	default:
		return usageErrorf("unknown message subcommand %q (expected view, ack)", sub)
	}
}

func cmdStream(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("stream", flag.ContinueOnError)
	g := addGlobalFlagsWithStderr(fs, stderr)
	eventsFilter := fs.String("events", "", "Comma-separated event types to emit (message,held_summary,gap,state)")

	const helpText = `Usage: tokenbar stream [flags]

Stream live NDJSON events to stdout (one JSON object per line).
Explicit ACK only: stream does not support --auto-ack.

Flags:
  --timeout DUR            Stop streaming cleanly after duration (e.g. 60s)
  --events LIST            Comma-separated event filter (message,held_summary,gap,state)`

	if helpShown, err := parseFlagsAndValidate(fs, g, args, stdout, helpText); err != nil {
		return err
	} else if helpShown {
		return nil
	}
	if err := g.rejectQuiet("stream"); err != nil {
		return err
	}
	if err := expectNoExtraArgs(fs, "stream"); err != nil {
		return err
	}

	allowed := map[string]bool{}
	if strings.TrimSpace(*eventsFilter) != "" {
		for _, part := range strings.Split(*eventsFilter, ",") {
			p := strings.ToLower(strings.TrimSpace(part))
			if p == "" {
				continue
			}
			switch p {
			case "message", "held_summary", "held", "gap", "state":
				if p == "held" {
					p = "held_summary"
				}
				allowed[p] = true
			default:
				return usageErrorf("stream: unknown event type %q (expected message, held_summary, gap, state)", p)
			}
		}
	}

	// Keep single-request HTTP client timeout at defaultCLITimeout (30s) rather than stream's --timeout.
	c, err := g.openClientWithTimeout(true, defaultCLITimeout)
	if err != nil {
		return err
	}
	if g.usesDetachedCredentials() {
		return usageErr("stream with --credentials requires --state-dir to isolate local SQLite state")
	}
	stateDir, err := g.resolveStateDir()
	if err != nil {
		return err
	}
	st, err := store.OpenSQLiteStore(stateDir)
	if err != nil {
		return err
	}
	defer st.Close()
	if err := st.VerifyOrBindAccount(c.APIOrigin(), c.Address()); err != nil {
		return err
	}

	var streamCtx context.Context
	var cancel context.CancelFunc
	if g.timeoutExplicit && g.timeout > 0 {
		streamCtx, cancel = context.WithTimeout(ctx, g.timeout)
	} else {
		streamCtx, cancel = context.WithCancel(ctx)
	}
	defer cancel()

	var writeMu sync.Mutex
	var writeErr error
	recordWriteErr := func(wErr error) {
		if wErr != nil && writeErr == nil {
			writeErr = wErr
			cancel()
		}
	}
	emit := func(event string, data any) {
		if len(allowed) > 0 && !allowed[event] {
			return
		}
		line, mErr := json.Marshal(map[string]any{
			"event": event,
			"data":  data,
		})
		writeMu.Lock()
		if writeErr != nil {
			writeMu.Unlock()
			return
		}
		if mErr != nil {
			recordWriteErr(fmt.Errorf("stream encode %s event: %w", event, mErr))
			writeMu.Unlock()
			return
		}
		payload := append(line, '\n')
		n, wErr := stdout.Write(payload)
		if wErr != nil {
			recordWriteErr(fmt.Errorf("stream write stdout: %w", wErr))
		} else if n != len(payload) {
			recordWriteErr(fmt.Errorf("stream write stdout: %w", io.ErrShortWrite))
		}
		writeMu.Unlock()
	}

	sc := client.NewStreamClient(c, st, client.StreamHandlers{
		OnMessage:     func(msg protocol.InboxItem) { emit("message", msg) },
		OnHeldSummary: func(hs protocol.HeldSummary) { emit("held_summary", hs) },
		OnGap:         func(gap protocol.InboxGapItem) { emit("gap", gap) },
		OnState:       func(ev client.StreamStateEvent) { emit("state", ev) },
	})

	err = sc.Run(streamCtx)
	writeMu.Lock()
	wErr := writeErr
	writeMu.Unlock()
	if wErr != nil {
		return wErr
	}
	if err != nil {
		if errors.Is(ctx.Err(), context.Canceled) {
			return nil
		}
		if g.timeoutExplicit && errors.Is(streamCtx.Err(), context.DeadlineExceeded) {
			return nil
		}
		return err
	}
	return nil
}

func cmdHeld(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	if len(args) == 0 || args[0] == "-h" || args[0] == "--help" {
		const helpText = `Usage: tokenbar held <subcommand> [flags]

Subcommands:
  list                     List held stranger senders
  approve <sender>         Approve held sender (--allowlist, --up-to-epoch N)
  reject <sender>          Reject held sender`
		if len(args) > 0 {
			fmt.Fprintln(stdout, helpText)
			return nil
		}
		return usageErr("held requires a subcommand: list | approve <sender> | reject <sender>")
	}
	sub := args[0]
	rest := args[1:]

	switch sub {
	case "list":
		fs := flag.NewFlagSet("held list", flag.ContinueOnError)
		g := addGlobalFlagsWithStderr(fs, stderr)
		limit := fs.Int("limit", 50, "Max senders")
		fs.IntVar(limit, "n", 50, "Shorthand for --limit")
		cursor := fs.String("cursor", "", "Pagination cursor")
		if helpShown, err := parseFlagsAndValidate(fs, g, rest, stdout, "Usage: tokenbar held list [--limit N] [--cursor C]"); err != nil {
			return err
		} else if helpShown {
			return nil
		}
		if err := expectNoExtraArgs(fs, "held list"); err != nil {
			return err
		}
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		reqCtx, cancel := g.withTimeout(ctx)
		defer cancel()
		res, err := c.ListHeld(reqCtx, *limit, *cursor)
		if err != nil {
			return err
		}
		if g.quietOut {
			for _, h := range res.Held {
				fmt.Fprintln(stdout, safeLine(h.Sender))
			}
			return nil
		}
		if g.jsonOut {
			items := res.Held
			if items == nil {
				items = []protocol.HeldSenderItem{}
			}
			return writeJSON(stdout, map[string]any{
				"items":       items,
				"held":        items,
				"has_more":    res.HasMore,
				"next_cursor": res.NextCursor,
			})
		}
		if len(res.Held) == 0 {
			fmt.Fprintln(stdout, "No held senders.")
			return nil
		}
		for _, h := range res.Held {
			fmt.Fprintf(stdout, "%s\tcount=%d\tfirst=%d\tlast=%d\n", safeLine(h.Sender), h.Count, h.FirstEpoch, h.LastEpoch)
		}
		return nil

	case "approve":
		fs := flag.NewFlagSet("held approve", flag.ContinueOnError)
		g := addGlobalFlagsWithStderr(fs, stderr)
		allowlist := fs.Bool("allowlist", false, "Also add sender to allowlist")
		upTo := fs.Int64("up-to-epoch", 0, "Optional epoch upper bound")
		idem := fs.String("idempotency-key", "", "Optional Idempotency-Key")
		if helpShown, err := parseFlagsAndValidate(fs, g, rest, stdout, "Usage: tokenbar held approve <sender> [--allowlist] [--up-to-epoch N]"); err != nil {
			return err
		} else if helpShown {
			return nil
		}
		if err := expectExactArgs(fs, "held approve", 1, "<sender>"); err != nil {
			return err
		}
		var upToExplicit bool
		fs.Visit(func(f *flag.Flag) {
			if f.Name == "up-to-epoch" {
				upToExplicit = true
			}
		})
		if upToExplicit && *upTo <= 0 {
			return usageErr("held approve: --up-to-epoch must be > 0")
		}
		sender := fs.Arg(0)
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		req := protocol.HeldApproveRequest{Allowlist: *allowlist}
		if upToExplicit {
			v := *upTo
			req.UpToEpoch = &v
		}
		reqCtx, cancel := g.withTimeout(ctx)
		defer cancel()
		res, err := c.ApproveHeld(reqCtx, sender, req, *idem)
		if err != nil {
			return withIdempotencyKey(err, *idem)
		}
		if g.quietOut {
			fmt.Fprintln(stdout, safeLine(sender))
			return nil
		}
		if g.jsonOut {
			return writeJSON(stdout, res)
		}
		fmt.Fprintf(stdout, "Approved %s: released=%d allowlisted=%t still_held=%d\n",
			safeLine(sender), res.Released, res.Allowlisted, res.StillHeld)
		return nil

	case "reject":
		fs := flag.NewFlagSet("held reject", flag.ContinueOnError)
		g := addGlobalFlagsWithStderr(fs, stderr)
		idem := fs.String("idempotency-key", "", "Optional Idempotency-Key")
		if helpShown, err := parseFlagsAndValidate(fs, g, rest, stdout, "Usage: tokenbar held reject <sender>"); err != nil {
			return err
		} else if helpShown {
			return nil
		}
		if err := expectExactArgs(fs, "held reject", 1, "<sender>"); err != nil {
			return err
		}
		sender := fs.Arg(0)
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		reqCtx, cancel := g.withTimeout(ctx)
		defer cancel()
		res, err := c.RejectHeld(reqCtx, sender, *idem)
		if err != nil {
			return withIdempotencyKey(err, *idem)
		}
		if g.quietOut {
			fmt.Fprintln(stdout, safeLine(sender))
			return nil
		}
		if g.jsonOut {
			return writeJSON(stdout, res)
		}
		fmt.Fprintf(stdout, "Rejected %s: rejected=%d\n", safeLine(sender), res.Rejected)
		return nil

	default:
		return usageErrorf("unknown held subcommand %q (expected list, approve, reject)", sub)
	}
}
