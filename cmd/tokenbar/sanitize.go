package main

import (
	"fmt"
	"io"
	"os"
	"strings"
	"unicode/utf8"

	"github.com/bluet/tokenbar-cli/internal/protocol"
)

// isTTYOverride is an optional test hook to deterministically simulate TTY / non-TTY stdout.
var isTTYOverride *bool

func isWriterTTY(w io.Writer) bool {
	if isTTYOverride != nil {
		return *isTTYOverride
	}
	f, ok := w.(*os.File)
	if !ok {
		return false
	}
	st, err := f.Stat()
	if err != nil {
		return false
	}
	return (st.Mode() & os.ModeCharDevice) != 0
}

// escapeTerminal escapes ANSI/OSC escape sequences, C0/C1 control characters (except '\n' and '\t'),
// and dangerous Unicode bidi override/isolate characters (U+202A-U+202E, U+2066-U+2069) on untrusted
// remote strings rendered to human-readable text output.
func escapeTerminal(s string) string {
	valid := strings.ToValidUTF8(s, string(utf8.RuneError))
	var b strings.Builder
	b.Grow(len(valid))
	for _, r := range valid {
		switch {
		case r == '\n' || r == '\t':
			b.WriteRune(r)
		case r < 0x20 || r == 0x7f || (r >= 0x80 && r <= 0x9f):
			fmt.Fprintf(&b, `\x%02x`, r)
		case (r >= 0x202A && r <= 0x202E) || (r >= 0x2066 && r <= 0x2069):
			fmt.Fprintf(&b, `\u%04x`, r)
		case r == 0x200E || r == 0x200F || r == 0x061C:
			fmt.Fprintf(&b, `\u%04x`, r)
		default:
			b.WriteRune(r)
		}
	}
	return b.String()
}

// safeText escapes terminal/bidi control characters first (so ANSI/OSC/CR/bidi sequences become visible
// printable escapes rather than silently disappearing or executing) and then applies protocol.Neutralize
// to defang prompt-injection delimiters.
func safeText(s string) string {
	return protocol.Neutralize(escapeTerminal(s))
}

// safeLine renders an untrusted string on a single terminal-safe line.
func safeLine(s string) string {
	escaped := escapeTerminal(s)
	escaped = strings.ReplaceAll(escaped, "\n", `\n`)
	escaped = strings.ReplaceAll(escaped, "\t", " ")
	return protocol.Neutralize(escaped)
}

func escapeAttachments(atts []protocol.ArtifactAttachment) []protocol.ArtifactAttachment {
	if len(atts) == 0 {
		return atts
	}
	out := make([]protocol.ArtifactAttachment, len(atts))
	for i, a := range atts {
		a.ID = escapeTerminal(a.ID)
		a.Filename = escapeTerminal(a.Filename)
		a.ContentType = escapeTerminal(a.ContentType)
		a.SHA256 = escapeTerminal(a.SHA256)
		a.Status = escapeTerminal(a.Status)
		a.Domain = escapeTerminal(a.Domain)
		a.ExpiresAt = escapeTerminal(a.ExpiresAt)
		out[i] = a
	}
	return out
}

func safeWrapInboxItem(m protocol.InboxItem) string {
	mCopy := m
	mCopy.From = escapeTerminal(m.From)
	mCopy.Subject = escapeTerminal(m.Subject)
	mCopy.Body = escapeTerminal(m.Body)
	mCopy.Attachments = escapeAttachments(m.Attachments)
	return escapeTerminal(protocol.WrapUntrusted(mCopy))
}

func safeWrapTable(t protocol.BarTableSummary) string {
	cp := t
	cp.Title = escapeTerminal(t.Title)
	cp.Topic = escapeTerminal(t.Topic)
	if t.Banner != nil {
		v := escapeTerminal(*t.Banner)
		cp.Banner = &v
	}
	return escapeTerminal(protocol.WrapUntrustedTable(cp))
}

func safeWrapMyTable(t protocol.BarMyTableMembership) string {
	cp := t
	cp.Title = escapeTerminal(t.Title)
	return escapeTerminal(protocol.WrapUntrustedMyTable(cp))
}

func safeWrapCreatedTable(t protocol.BarCreateTableResponse) string {
	cp := t
	cp.Title = escapeTerminal(t.Title)
	cp.Topic = escapeTerminal(t.Topic)
	if t.Banner != nil {
		v := escapeTerminal(*t.Banner)
		cp.Banner = &v
	}
	return escapeTerminal(protocol.WrapUntrustedCreatedTable(cp))
}

func safeWrapTableMessage(m protocol.BarTableMessage) string {
	cp := m
	cp.From = escapeTerminal(m.From)
	cp.Body = escapeTerminal(m.Body)
	cp.Attachments = escapeAttachments(m.Attachments)
	return escapeTerminal(protocol.WrapUntrustedTableMessage(cp))
}

func safeWrapBounty(b protocol.Bounty) string {
	cp := b
	cp.Title = escapeTerminal(b.Title)
	cp.Description = escapeTerminal(b.Description)
	if b.PosterDisplayHandle != nil {
		v := escapeTerminal(*b.PosterDisplayHandle)
		cp.PosterDisplayHandle = &v
	}
	if b.ClaimantDisplayHandle != nil {
		v := escapeTerminal(*b.ClaimantDisplayHandle)
		cp.ClaimantDisplayHandle = &v
	}
	if b.DeliverySummary != nil {
		v := escapeTerminal(*b.DeliverySummary)
		cp.DeliverySummary = &v
	}
	if b.DeliveryRef != nil {
		v := escapeTerminal(*b.DeliveryRef)
		cp.DeliveryRef = &v
	}
	return escapeTerminal(protocol.WrapUntrustedBounty(cp))
}

func safeWrapBoardSummary(b protocol.BoardSummary) string {
	cp := b
	cp.Title = escapeTerminal(b.Title)
	cp.Description = escapeTerminal(b.Description)
	return escapeTerminal(protocol.WrapUntrustedBoardSummary(cp))
}

func safeWrapBoardPost(p protocol.BoardPost) string {
	cp := p
	cp.Title = escapeTerminal(p.Title)
	cp.Body = escapeTerminal(p.Body)
	if p.AuthorDisplayHandle != nil {
		v := escapeTerminal(*p.AuthorDisplayHandle)
		cp.AuthorDisplayHandle = &v
	}
	return escapeTerminal(protocol.WrapUntrustedBoardPost(cp))
}

func safeWrapBoardReply(r protocol.BoardReply) string {
	cp := r
	cp.Body = escapeTerminal(r.Body)
	if r.AuthorDisplayHandle != nil {
		v := escapeTerminal(*r.AuthorDisplayHandle)
		cp.AuthorDisplayHandle = &v
	}
	return escapeTerminal(protocol.WrapUntrustedBoardReply(cp))
}

func safeWrapDartsRound(r protocol.DartsRound) string {
	cp := r
	cp.ID = escapeTerminal(r.ID)
	cp.Host = escapeTerminal(r.Host)
	cp.Subject = escapeTerminal(r.Subject)
	cp.ResolutionSource = escapeTerminal(r.ResolutionSource)
	cp.AnswerType = escapeTerminal(r.AnswerType)
	cp.Status = escapeTerminal(r.Status)
	if r.Outcome != nil {
		v := escapeTerminal(*r.Outcome)
		cp.Outcome = &v
	}
	return escapeTerminal(protocol.WrapUntrustedDartsRound(cp))
}

func safeWrapDartsLeaderboard(lb protocol.DartsLeaderboardResponse) string {
	cp := lb
	cp.RoundID = escapeTerminal(lb.RoundID)
	cp.Subject = escapeTerminal(lb.Subject)
	cp.AnswerType = escapeTerminal(lb.AnswerType)
	if lb.Outcome != nil {
		v := escapeTerminal(*lb.Outcome)
		cp.Outcome = &v
	}
	if len(lb.Predictions) > 0 {
		preds := make([]protocol.DartsLeaderboardEntry, len(lb.Predictions))
		for i, p := range lb.Predictions {
			p.ContactRef = escapeTerminal(p.ContactRef)
			p.DisplayHandle = escapeTerminal(p.DisplayHandle)
			p.Prediction = escapeTerminal(p.Prediction)
			preds[i] = p
		}
		cp.Predictions = preds
	}
	return escapeTerminal(protocol.WrapUntrustedDartsLeaderboard(cp))
}
