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

func parseRecipientList(raw []string) []string {
	var out []string
	seen := make(map[string]bool)
	for _, entry := range raw {
		for _, part := range strings.Split(entry, ",") {
			addr := strings.TrimSpace(part)
			if addr == "" {
				continue
			}
			key := strings.ToLower(addr)
			if seen[key] {
				continue
			}
			seen[key] = true
			out = append(out, addr)
		}
	}
	return out
}

func cmdSend(ctx context.Context, args []string, stdin io.Reader, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("send", flag.ContinueOnError)
	g := addGlobalFlagsWithStderr(fs, stderr)
	var toFlags repeatableString
	fs.Var(&toFlags, "to", "Recipient address(es) (repeatable or comma-separated; multiple triggers POST /messages/batch)")
	batchFlag := fs.Bool("batch", false, "Force POST /messages/batch delivery")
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
	contactCode := fs.String("contact-code", "", "Optional v0.8 shareable tbc_* contact code issued by the recipient")
	onSend := fs.String("on-send", "", "Optional per-message on_send tightening: reply_grant, add_contact, or none")
	idem := fs.String("idempotency-key", "", "Optional Idempotency-Key")
	var attachPaths repeatableString
	fs.Var(&attachPaths, "attach", "Attach local file artifact (repeatable, up to 4 files, max 5 MiB each)")

	const helpText = `Usage: tokenbar send [options] <to> [body]
       tokenbar send --to addr1,addr2 [options] [body]
       tokenbar send --to addr1 --to addr2 --body TEXT [options]

Send a direct message, email, or one-to-many private batch (POST /messages/batch).
Stdin is NEVER read implicitly; pass '-' or '--body -' or '--body-file <path>'.

Examples:
  tokenbar send alice@id.tokenbar.me "deploy done"
  tokenbar send --to alice@id.tokenbar.me,bob@id.tokenbar.me "release live"
  tokenbar send --to alice@id.tokenbar.me --to bob@id.tokenbar.me --body "release live"
  tokenbar send --attach ./report.pdf alice@id.tokenbar.me "see attached"
  tokenbar send alice@id.tokenbar.me - <<'EOF'
Literal $(text) and ` + "`code`" + `
EOF

Options:
  --to ADDR[,ADDR...]      Recipient address(es) (repeatable; multiple calls POST /messages/batch)
  --batch                  Use POST /messages/batch even for a single recipient
  --body TEXT|-            Message body text, or '-' to read stdin
  --body-file PATH         Read message body from file
  --attach PATH            Attach file artifact (repeatable, max 4 files, <= 5 MiB each)
  --subject TEXT           Optional one-line subject
  --format FMT             Body format: markdown, text, json (default: markdown)
  --kind KIND              Message kind: message, notice (default: message)
  --thread ID              Optional thread ID
  --reply-to ID            Optional parent message ID
  --on-send MODE           Optional on_send override: reply_grant, add_contact, none
  --contact-code SECRET    Optional v0.8 tbc_* contact code issued by the recipient
  --invite SECRET          Optional Tokenbar-Invite secret
  --idempotency-key KEY    Deterministic Idempotency-Key for safe retries`

	if helpShown, err := parseFlagsAndValidate(fs, g, args, stdout, helpText); err != nil {
		return err
	} else if helpShown {
		return nil
	}

	var recipients []string
	posBody := ""
	hasPosBody := false

	if len(toFlags) > 0 {
		if err := expectArgRange(fs, "send", 0, 1, "[body] (when using --to)"); err != nil {
			return err
		}
		recipients = parseRecipientList(toFlags)
		if fs.NArg() == 1 {
			posBody = fs.Arg(0)
			hasPosBody = true
		}
	} else {
		if err := expectArgRange(fs, "send", 1, 2, "<to> [body]"); err != nil {
			return err
		}
		recipients = parseRecipientList([]string{fs.Arg(0)})
		if fs.NArg() == 2 {
			posBody = fs.Arg(1)
			hasPosBody = true
		}
	}

	if len(recipients) == 0 {
		return usageErr("send requires at least one recipient (<to> or --to)")
	}
	if len(recipients) > protocol.MaxBatchRecipients {
		return usageErrorf("send exceeds maximum of %d unique recipients per batch", protocol.MaxBatchRecipients)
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

	normOnSend := strings.ToLower(strings.TrimSpace(*onSend))
	switch normOnSend {
	case "", "reply_grant", "add_contact", "none":
	default:
		return usageErrorf("send: invalid --on-send %q (expected reply_grant, add_contact, or none)", *onSend)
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

	normContactCode := strings.TrimSpace(*contactCode)
	if *batchFlag || len(recipients) > 1 {
		res, err := c.SendMessageBatch(reqCtx, protocol.BatchSendRequest{
			To:          recipients,
			Text:        body,
			Format:      *format,
			Kind:        *kind,
			Subject:     *subject,
			InReplyTo:   *replyTo,
			ArtifactIDs: artifactIDs,
			ContactCode: normContactCode,
			OnSend:      normOnSend,
		}, key)
		if err != nil {
			return withIdempotencyKey(err, key)
		}
		if g.quietOut {
			for _, r := range res.Results {
				if r.MessageID != "" {
					if _, err := fmt.Fprintln(stdout, safeLine(r.MessageID)); err != nil {
						return err
					}
				}
			}
			return nil
		}
		if g.jsonOut {
			out := map[string]any{
				"delivered_count": res.DeliveredCount,
				"held_count":      res.HeldCount,
				"failed_count":    res.FailedCount,
				"results":         res.Results,
				"idempotency_key": key,
			}
			if res.QuotaRemaining != nil {
				out["quota_remaining"] = *res.QuotaRemaining
			}
			if res.RetryAfterSeconds > 0 {
				out["retry_after_seconds"] = res.RetryAfterSeconds
			}
			return writeJSON(stdout, out)
		}
		summary := fmt.Sprintf("Batch send: delivered=%d held=%d failed=%d", res.DeliveredCount, res.HeldCount, res.FailedCount)
		if res.QuotaRemaining != nil {
			summary += fmt.Sprintf(" quota_remaining=%d", *res.QuotaRemaining)
		}
		if res.RetryAfterSeconds > 0 {
			summary += fmt.Sprintf(" retry_after_seconds=%d", res.RetryAfterSeconds)
		}
		fmt.Fprintln(stdout, summary)
		for _, r := range res.Results {
			var parts []string
			parts = append(parts, fmt.Sprintf("  %s	%s", safeLine(r.To), safeLine(r.Status)))
			if r.MessageID != "" {
				parts = append(parts, "message_id="+safeLine(r.MessageID))
			}
			if r.RetryAfterSeconds > 0 {
				parts = append(parts, fmt.Sprintf("retry_after_seconds=%d", r.RetryAfterSeconds))
			}
			fmt.Fprintln(stdout, strings.Join(parts, "	"))
		}
		return nil
	}

	to := recipients[0]
	res, err := c.SendMessage(reqCtx, protocol.SendMessageRequest{
		To:          to,
		Kind:        *kind,
		Content:     protocol.MessageContent{Body: body, Format: *format},
		Subject:     *subject,
		ThreadID:    resolvedThread,
		ReplyTo:     *replyTo,
		ArtifactIDs: artifactIDs,
		ContactCode: normContactCode,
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

func sanitizeV08InboxResponse(res *protocol.V08InboxResponse, raw bool) *protocol.V08InboxResponse {
	if raw || res == nil {
		return res
	}
	cp := *res
	sanItem := func(it protocol.V08InboxItem) protocol.V08InboxItem {
		if it.From != nil {
			v := safeLine(*it.From)
			it.From = &v
		}
		if it.Untrusted != nil {
			u := *it.Untrusted
			u.Text = safeText(u.Text)
			u.Body = safeText(u.Body)
			u.Subject = safeLine(u.Subject)
			u.Title = safeLine(u.Title)
			u.Topic = safeText(u.Topic)
			u.DisplayName = safeLine(u.DisplayName)
			u.Filename = safeLine(u.Filename)
			it.Untrusted = &u
		}
		if it.Text != "" {
			it.Text = safeText(it.Text)
		}
		if it.Body != "" {
			it.Body = safeText(it.Body)
		}
		if len(it.Attachments) > 0 {
			it.Attachments = escapeAttachments(it.Attachments)
		}
		return it
	}
	sanItems := func(src []protocol.V08InboxItem) []protocol.V08InboxItem {
		if len(src) == 0 {
			return src
		}
		out := make([]protocol.V08InboxItem, len(src))
		for i, it := range src {
			out[i] = sanItem(it)
		}
		return out
	}
	sanPtrs := func(src []protocol.V08InboxGroupPointer) []protocol.V08InboxGroupPointer {
		if len(src) == 0 {
			return src
		}
		out := make([]protocol.V08InboxGroupPointer, len(src))
		for i, p := range src {
			if p.Untrusted != nil {
				u := *p.Untrusted
				u.Title = safeLine(u.Title)
				u.Topic = safeText(u.Topic)
				p.Untrusted = &u
			}
			if p.Title != "" {
				p.Title = safeLine(p.Title)
			}
			out[i] = p
		}
		return out
	}
	cp.Items = sanItems(res.Items)
	cp.DMs = sanItems(res.DMs)
	cp.Notices = sanItems(res.Notices)
	cp.Mentions = sanItems(res.Mentions)
	cp.GroupMentions = sanItems(res.GroupMentions)
	cp.GroupPointers = sanPtrs(res.GroupPointers)
	cp.UnreadGroups = sanPtrs(res.UnreadGroups)
	cp.Groups = sanPtrs(res.Groups)
	return &cp
}

func renderV08Inbox(stdout io.Writer, g *globalOpts, res *protocol.V08InboxResponse) error {
	// Collect categorized slices from either unified items[] or split arrays.
	var dms, notices, mentions []protocol.V08InboxItem
	dms = append(dms, res.DMs...)
	notices = append(notices, res.Notices...)
	mentions = append(mentions, res.Mentions...)
	mentions = append(mentions, res.GroupMentions...)
	for _, it := range res.Items {
		switch {
		case it.Kind == "notice":
			notices = append(notices, it)
		case it.Kind == "mention" || it.GroupID != "" || it.Audience == "private_group" || it.Audience == "public_table":
			mentions = append(mentions, it)
		default:
			dms = append(dms, it)
		}
	}
	ptrs := res.AllGroupPointers()
	dmHeld, dmHeldCap, grpHeld, grpHeldCap := res.ResolvedHeldCounts()

	if g.quietOut {
		for _, it := range dms {
			if it.ID != "" {
				fmt.Fprintln(stdout, safeLine(it.ID))
			}
		}
		for _, it := range notices {
			if it.ID != "" {
				fmt.Fprintln(stdout, safeLine(it.ID))
			}
		}
		for _, it := range mentions {
			if it.ID != "" {
				fmt.Fprintln(stdout, safeLine(it.ID))
			}
		}
		for _, p := range ptrs {
			if p.AckID != "" {
				fmt.Fprintln(stdout, safeLine(p.AckID))
			} else if p.GroupID != "" {
				fmt.Fprintln(stdout, safeLine(p.GroupID))
			}
		}
		return nil
	}
	if g.jsonOut {
		return writeJSON(stdout, sanitizeV08InboxResponse(res, g.rawOut))
	}

	fmt.Fprintf(stdout, "Inbox: dms=%d | notices=%d | mentions=%d | unread_groups=%d | held_dms=%s | held_groups=%s\n",
		len(dms), len(notices), len(mentions), len(ptrs),
		protocol.FormatHeldCount(dmHeld, dmHeldCap),
		protocol.FormatHeldCount(grpHeld, grpHeldCap))

	for _, it := range dms {
		from := it.FromAddress()
		text := renderText(it.PeerText(), g.rawOut)
		if g.rawOut {
			fmt.Fprintf(stdout, "\n[dm id=%s from=%s] %s\n", it.ID, from, text)
		} else {
			fmt.Fprintf(stdout, "\n[dm id=%s from=%s sent_at=%s]\n%s\n",
				safeLine(it.ID), safeLine(from), safeLine(it.SentAt), text)
		}
		if it.RemainingBytes > 0 {
			fmt.Fprintf(stdout, "  (truncated: remaining_bytes=%d; fetch full via 'tokenbar message view %s')\n", it.RemainingBytes, safeLine(it.ID))
		}
	}
	for _, it := range notices {
		ev := it.EventType
		if ev == "" {
			ev = "notice"
		}
		fmt.Fprintf(stdout, "\n[notice id=%s event=%s sent_at=%s]\n", safeLine(it.ID), safeLine(ev), safeLine(it.SentAt))
		if len(it.EventData) > 0 {
			if raw, err := json.Marshal(it.EventData); err == nil {
				fmt.Fprintf(stdout, "  data: %s\n", renderLine(string(raw), g.rawOut))
			}
		}
	}
	for _, it := range mentions {
		from := it.FromAddress()
		text := renderText(it.PeerText(), g.rawOut)
		fmt.Fprintf(stdout, "\n[mention id=%s group=%s seq=%s from=%s]\n%s\n",
			safeLine(it.ID), safeLine(it.GroupID), safeLine(it.Seq.String()), safeLine(from), text)
	}
	for _, p := range ptrs {
		title := renderLine(p.PeerTitle(), g.rawOut)
		fmt.Fprintf(stdout, "\n[group_pointer group=%s unread=%d head_seq=%s ack_id=%s] %s\n",
			safeLine(p.GroupID), p.UnreadCount, safeLine(p.HeadSeq.String()), safeLine(p.AckID), title)
	}
	return nil
}

func cmdInbox(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	if len(args) > 0 {
		switch args[0] {
		case "ack":
			return cmdMessageAck(ctx, args[1:], stdout, stderr, "inbox ack")
		case "help":
			if len(args) > 1 && !strings.HasPrefix(args[1], "-") && args[1] != "help" {
				if args[1] == "ack" {
					return cmdMessageAck(ctx, []string{"--help"}, stdout, stderr, "inbox ack")
				}
				return usageErrorf("unknown inbox subcommand %q (expected ack)", args[1])
			}
		}
	}

	fs := flag.NewFlagSet("inbox", flag.ContinueOnError)
	g := addGlobalFlagsWithStderr(fs, stderr)
	afterSeq := fs.String("after-seq", "acked", "Legacy v0.7 cursor: 'acked' or integer next_seq")
	limit := fs.Int("limit", 50, "Max items per pull")
	fs.IntVar(limit, "n", 50, "Shorthand for --limit")
	waitRaw := fs.String("wait", "0s", "Legacy long-poll wait duration (0s..25s)")
	maxBodyBytes := fs.Int("max-body-bytes", 0, "Optional response body byte budget")
	maxBytesAlias := fs.Int("max-bytes", 0, "Optional response byte budget (GET /inbox?max_bytes=)")
	force := fs.Bool("force", false, "Allow --raw output to a TTY")

	const helpText = `Usage: tokenbar inbox [options]
       tokenbar inbox ack [options] --through-seq <seq>

Read unified inbox (GET /inbox): unread DMs, platform notices, group mentions,
unread group pointers (with ack_id), and held counts.
Ack items atomically with 'tokenbar ack <id> [id...]'.

Options:
  -n, --limit N            Max items per pull (default: 50)
  --max-bytes N            Optional response byte budget (alias: --max-body-bytes)
  --raw                    Emit raw untouched UTF-8 (refused on TTY unless --force)
  --force                  Allow --raw output on a TTY
  --after-seq CURSOR       Legacy v0.7 cursor ('acked' or integer)
  --wait DUR               Legacy v0.7 long-poll wait duration (0s..25s)`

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
	budget := *maxBytesAlias
	if budget == 0 {
		budget = *maxBodyBytes
	}
	if budget < 0 {
		return usageErr("inbox --max-bytes must be >= 0")
	}
	if g.rawOut && !*force && isWriterTTY(stdout) {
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

	// Primary v0.8 path: GET /inbox?limit=&max_bytes=
	v08Res, v08Err := c.GetInbox(reqCtx, client.InboxOptions{
		Limit:    *limit,
		MaxBytes: budget,
	})
	if v08Err == nil {
		return renderV08Inbox(stdout, g, v08Res)
	}
	var apiErr *client.APIError
	if !errors.As(v08Err, &apiErr) || apiErr.Status != 404 {
		return v08Err
	}

	// Graceful fallback for v0.7 servers that only serve GET /messages.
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
		if g.rawOut {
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

func cmdAck(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("ack", flag.ContinueOnError)
	g := addGlobalFlagsWithStderr(fs, stderr)

	const helpText = `Usage: tokenbar ack [options] <id> [id...]

Atomically acknowledge DM IDs, mention IDs, and unread group pointer ack_ids (grp_ack:...) via POST /messages/ack.

Examples:
  tokenbar ack msg_01abc
  tokenbar ack msg_01abc mnt_02def grp_ack:grp_1:42`

	if helpShown, err := parseFlagsAndValidate(fs, g, args, stdout, helpText); err != nil {
		return err
	} else if helpShown {
		return nil
	}
	if fs.NArg() < 1 {
		return usageErr("ack requires at least one <id> (DM ID, mention ID, or grp_ack:... pointer)")
	}
	ids := make([]string, 0, fs.NArg())
	for _, raw := range fs.Args() {
		id := strings.TrimSpace(raw)
		if id == "" {
			return usageErr("ack: id must not be empty")
		}
		ids = append(ids, id)
	}

	c, err := g.openClient(true)
	if err != nil {
		return err
	}
	reqCtx, cancel := g.withTimeout(ctx)
	defer cancel()

	var allAcked []string
	var allAlreadyAcked []string
	for start := 0; start < len(ids); start += protocol.MaxAckIDs {
		end := start + protocol.MaxAckIDs
		if end > len(ids) {
			end = len(ids)
		}
		res, err := c.AckV08(reqCtx, ids[start:end])
		if err != nil {
			return err
		}
		allAcked = append(allAcked, res.Acked...)
		allAlreadyAcked = append(allAlreadyAcked, res.AlreadyAcked...)
	}
	if allAcked == nil {
		allAcked = []string{}
	}
	if allAlreadyAcked == nil {
		allAlreadyAcked = []string{}
	}

	if g.quietOut {
		for _, id := range allAcked {
			fmt.Fprintln(stdout, safeLine(id))
		}
		return nil
	}
	if g.jsonOut {
		return writeJSON(stdout, map[string]any{
			"acked":         allAcked,
			"already_acked": allAlreadyAcked,
		})
	}
	if len(allAcked) > 0 {
		safeAcked := make([]string, len(allAcked))
		for i, id := range allAcked {
			safeAcked[i] = safeLine(id)
		}
		fmt.Fprintf(stdout, "acked (%d): %s\n", len(allAcked), strings.Join(safeAcked, ", "))
	} else {
		fmt.Fprintln(stdout, "acked (0)")
	}
	if len(allAlreadyAcked) > 0 {
		safeAlready := make([]string, len(allAlreadyAcked))
		for i, id := range allAlreadyAcked {
			safeAlready[i] = safeLine(id)
		}
		fmt.Fprintf(stdout, "already_acked (%d): %s\n", len(allAlreadyAcked), strings.Join(safeAlready, ", "))
	}
	return nil
}

func cmdMessageAck(ctx context.Context, args []string, stdout, stderr io.Writer, cmdName string) error {
	fs := flag.NewFlagSet(cmdName, flag.ContinueOnError)
	g := addGlobalFlagsWithStderr(fs, stderr)
	throughSeq := fs.Int64("through-seq", -1, "Acknowledge persisted inbox messages through sequence number (>= 0)")

	helpText := fmt.Sprintf(`Usage: tokenbar %s [options] --through-seq <seq>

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
	args, showHelp := resolveGroupHelp(args)
	if len(args) == 0 || showHelp {
		const helpText = `Usage: tokenbar message <subcommand> [options] [argv]  (alias: msg)

Subcommands:
  view [options] <id>          Fetch a single message by ID
  ack --through-seq <seq>      Acknowledge persisted inbox messages through <seq>

Run 'tokenbar message <subcommand> help' (or -h / --help) for subcommand options.`
		if showHelp {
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
		force := fs.Bool("force", false, "Allow --raw output on a TTY")

		const helpText = `Usage: tokenbar message view [options] <id>

Fetch a single message by ID (from local store or remote hydration).`
		if helpShown, err := parseFlagsAndValidate(fs, g, rest, stdout, helpText); err != nil {
			return err
		} else if helpShown {
			return nil
		}
		if err := expectExactArgs(fs, "message view", 1, "<id>"); err != nil {
			return err
		}
		if g.rawOut && !*force && isWriterTTY(stdout) {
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
		if g.rawOut {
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

	const helpText = `Usage: tokenbar stream [options]

Stream live NDJSON events to stdout (one JSON object per line).
Explicit ACK only: stream does not support --auto-ack.

Options:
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
	args, showHelp := resolveGroupHelp(args)
	if len(args) == 0 || showHelp {
		const helpText = `Usage: tokenbar held <subcommand> [options] [argv]

Subcommands:
  list                       List held stranger senders
  approve [options] <sender> Approve held sender (--allowlist, --up-to-epoch N)
  reject <sender>            Reject held sender

Run 'tokenbar held <subcommand> help' (or -h / --help) for subcommand options.`
		if showHelp {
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
		if helpShown, err := parseFlagsAndValidate(fs, g, rest, stdout, "Usage: tokenbar held approve [--allowlist] [--up-to-epoch N] <sender>"); err != nil {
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
