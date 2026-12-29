package main

import (
	"io"
	"os"

	"github.com/bluet/tokenbar-cli/internal/protocol"
	"github.com/bluet/tokenbar-cli/internal/sanitize"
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
	return isFileTTY(f)
}

// escapeTerminal escapes ANSI/OSC escape sequences, C0/C1 control characters (except '\n' and '	'),
// dangerous Unicode BiDi override/isolate/mark characters, and invisible Unicode Tag/Variation blocks
// on untrusted remote strings rendered to human-readable text output.
func escapeTerminal(s string) string {
	return sanitize.EscapeTerminal(s)
}

// safeText applies full output-sink neutralization (terminal/BiDi/invisible escapes + LLM delimiter defanging).
func safeText(s string) string {
	return sanitize.Neutralize(s)
}

// safeLine renders an untrusted string on a single terminal-safe line.
func safeLine(s string) string {
	return sanitize.NeutralizeLine(s)
}

// renderText renders peer-authored text neutralized by default, or untouched UTF-8 when raw is true.
func renderText(s string, raw bool) string {
	return sanitize.Text(s, raw)
}

// renderLine renders a single peer-authored line neutralized by default, or untouched UTF-8 when raw is true.
func renderLine(s string, raw bool) string {
	return sanitize.Line(s, raw)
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

func safeWrapTable(t protocol.BarTableCard) string {
	cp := t
	cp.Title = escapeTerminal(t.Title)
	cp.Topic = escapeTerminal(t.Topic)
	if t.Untrusted != nil {
		u := *t.Untrusted
		u.Title = escapeTerminal(u.Title)
		u.Topic = escapeTerminal(u.Topic)
		cp.Untrusted = &u
	}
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
