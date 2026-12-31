package store_test

import (
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/bluet/tokenbar-cli/internal/protocol"
	"github.com/bluet/tokenbar-cli/internal/store"
)

func TestCredentialsPermissionsAndRoundTrip(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "nested-state")
	credsPath := filepath.Join(dir, "credentials.json")

	// Missing file returns (nil, nil).
	got, err := store.LoadCredentials(credsPath)
	if err != nil || got != nil {
		t.Fatalf("expected (nil, nil) for missing creds, got (%+v, %v)", got, err)
	}

	want := store.Credentials{
		Origin:      "https://tokenbar.me",
		BarOrigin:   "https://bar.tokenbar.io",
		Address:     "tb-amber-fox-7k2m@id.tokenbar.me",
		MasterToken: "tbk_live_SYNTHETIC00000000000000000000001",
	}
	if err := store.SaveCredentials(credsPath, want); err != nil {
		t.Fatalf("SaveCredentials: %v", err)
	}

	dirInfo, err := os.Stat(dir)
	if err != nil {
		t.Fatalf("stat dir: %v", err)
	}
	if runtime.GOOS != "windows" && dirInfo.Mode().Perm() != 0o700 {
		t.Errorf("dir perm = %o, want 0700", dirInfo.Mode().Perm())
	}

	fileInfo, err := os.Stat(credsPath)
	if err != nil {
		t.Fatalf("stat file: %v", err)
	}
	if runtime.GOOS != "windows" && fileInfo.Mode().Perm() != 0o600 {
		t.Errorf("credentials file perm = %o, want 0600", fileInfo.Mode().Perm())
	}

	loaded, err := store.LoadCredentials(credsPath)
	if err != nil {
		t.Fatalf("LoadCredentials: %v", err)
	}
	if *loaded != want {
		t.Fatalf("loaded = %+v, want %+v", *loaded, want)
	}

	// Malformed credentials file must not leak content in error.
	badPath := filepath.Join(dir, "bad.json")
	_ = os.WriteFile(badPath, []byte(`{"master_token":"tbk_live_SECRET_LEAK_TEST"`), 0o600)
	if _, err := store.LoadCredentials(badPath); err == nil || strings.Contains(err.Error(), "SECRET_LEAK_TEST") {
		t.Fatalf("expected sanitized parse error, got: %v", err)
	}
}

func TestLoadCredentialsLegacyWithoutOrigin(t *testing.T) {
	dir := t.TempDir()

	// Legacy v0.5 credentials: {address, master_token, created_at} without origin.
	legacyPath := filepath.Join(dir, "legacy-v05.json")
	legacyJSON := `{"address":"tb-legacy-fox@id.tokenbar.me","master_token":"tbk_legacy_0000000000000000000001","created_at":"2026-01-15T00:00:00Z"}` + "\n"
	if err := os.WriteFile(legacyPath, []byte(legacyJSON), 0o600); err != nil {
		t.Fatalf("write legacy creds: %v", err)
	}
	loaded, err := store.LoadCredentials(legacyPath)
	if err != nil {
		t.Fatalf("LoadCredentials(legacy without origin): %v", err)
	}
	if loaded == nil {
		t.Fatal("expected non-nil legacy credentials")
	}
	if loaded.Origin != protocol.DefaultAPIOrigin {
		t.Fatalf("legacy Origin = %q, want %q", loaded.Origin, protocol.DefaultAPIOrigin)
	}
	if !loaded.OriginDefault {
		t.Fatal("expected OriginDefault=true for legacy file omitting origin")
	}
	if loaded.Address != "tb-legacy-fox@id.tokenbar.me" || loaded.MasterToken != "tbk_legacy_0000000000000000000001" {
		t.Fatalf("unexpected legacy credentials fields: %+v", loaded)
	}

	// Legacy file with empty origin string also defaults cleanly.
	emptyOriginPath := filepath.Join(dir, "legacy-empty-origin.json")
	if err := os.WriteFile(emptyOriginPath, []byte(`{"origin":"","address":"tb-empty@id.tokenbar.me","master_token":"tbk_empty_0000000000000000000002"}`), 0o600); err != nil {
		t.Fatalf("write empty-origin creds: %v", err)
	}
	loadedEmpty, err := store.LoadCredentials(emptyOriginPath)
	if err != nil {
		t.Fatalf("LoadCredentials(empty origin): %v", err)
	}
	if loadedEmpty.Origin != protocol.DefaultAPIOrigin || !loadedEmpty.OriginDefault {
		t.Fatalf("expected default origin with OriginDefault=true, got %+v", loadedEmpty)
	}

	// Explicit origin keeps OriginDefault=false.
	modernPath := filepath.Join(dir, "modern.json")
	if err := os.WriteFile(modernPath, []byte(`{"origin":"https://tokenbar.me","address":"tb-modern@id.tokenbar.me","master_token":"tbk_modern_000000000000000000003"}`), 0o600); err != nil {
		t.Fatalf("write modern creds: %v", err)
	}
	loadedModern, err := store.LoadCredentials(modernPath)
	if err != nil {
		t.Fatalf("LoadCredentials(modern): %v", err)
	}
	if loadedModern.OriginDefault {
		t.Fatalf("expected OriginDefault=false when origin is explicitly present, got %+v", loadedModern)
	}

	// Missing address or master_token must still fail closed without leaking secrets.
	missingAddrPath := filepath.Join(dir, "missing-addr.json")
	_ = os.WriteFile(missingAddrPath, []byte(`{"master_token":"tbk_SECRET_SHOULD_NOT_LEAK_123"}`), 0o600)
	if _, err := store.LoadCredentials(missingAddrPath); err == nil || strings.Contains(err.Error(), "SECRET_SHOULD_NOT_LEAK") {
		t.Fatalf("expected error without secret leak for missing address, got: %v", err)
	}
}

func TestSQLiteStoreDurabilityPragmasDedupeAndPermissions(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "state")
	st, err := store.OpenSQLiteStore(dir)
	if err != nil {
		t.Fatalf("OpenSQLiteStore: %v", err)
	}

	// Verify WAL mode, synchronous=FULL (2), foreign_keys=ON (1).
	jm, syncMode, fk, err := st.Pragmas()
	if err != nil {
		t.Fatalf("Pragmas: %v", err)
	}
	if strings.ToLower(jm) != "wal" {
		t.Errorf("journal_mode = %q, want wal", jm)
	}
	if syncMode != 2 {
		t.Errorf("synchronous = %d, want 2 (FULL)", syncMode)
	}
	if fk != 1 {
		t.Errorf("foreign_keys = %d, want 1 (ON)", fk)
	}

	msg := protocol.InboxItem{
		ID:          "msg_001",
		InboxSeq:    10,
		From:        "tb-amber-fox@id.tokenbar.me",
		Body:        "hello",
		Format:      "markdown",
		Kind:        "message",
		PostedEpoch: 1766192500,
		ReceiptID:   "rcpt_001",
	}

	// Simulate D45 persist failure: transaction must roll back and NOT mark message present.
	st.SetPersistHook(func(protocol.InboxItem) error {
		return errors.New("simulated disk full")
	})
	if inserted, err := st.PersistMessage(msg); err == nil || inserted {
		t.Fatalf("expected persist error, got inserted=%t err=%v", inserted, err)
	}
	if st.HasMessage(msg.ID) {
		t.Fatal("failed PersistMessage must not commit message to SQLite")
	}

	// Clear hook and persist cleanly.
	st.SetPersistHook(nil)
	inserted, err := st.PersistMessage(msg)
	if err != nil || !inserted {
		t.Fatalf("PersistMessage: inserted=%t err=%v", inserted, err)
	}
	if !st.HasMessage(msg.ID) {
		t.Fatal("expected HasMessage(msg_001) == true")
	}

	// Redelivery dedupes idempotently via UNIQUE message_id.
	inserted2, err := st.PersistMessage(msg)
	if err != nil || inserted2 {
		t.Fatalf("redelivery should dedupe: inserted=%t err=%v", inserted2, err)
	}

	// Unacked filter before MarkAcked.
	if unacked := st.ListMessages(10, true); len(unacked) != 1 || unacked[0].Acked {
		t.Fatalf("expected 1 unread/unacked message before MarkAcked, got %+v", unacked)
	}

	// Oversized placeholder must be rejected.
	if _, err := st.PersistMessage(protocol.InboxItem{
		ID:               "msg_big",
		Type:             "oversized_message",
		OversizedMessage: true,
		SizeBytes:        8192,
	}); err == nil {
		t.Fatal("expected oversized_message placeholder persistence to fail")
	}

	// Save gaps + capped 99+ held summary + mark one gap & message acked.
	if err := st.SaveGap(protocol.InboxGapItem{GapID: "gap_1", ExpiredCount: 3, ExpiredBeforeEpoch: 1765587600}); err != nil {
		t.Fatalf("SaveGap(gap_1): %v", err)
	}
	if err := st.SaveGap(protocol.InboxGapItem{GapID: "gap_1", ExpiredCount: 3, ExpiredBeforeEpoch: 1765587600}); err != nil {
		t.Fatalf("SaveGap(duplicate gap_1): %v", err)
	}
	if err := st.SaveGap(protocol.InboxGapItem{GapID: "gap_2", ExpiredCount: 5, ExpiredBeforeEpoch: 1765588000}); err != nil {
		t.Fatalf("SaveGap(gap_2): %v", err)
	}
	if err := st.UpdateHeldSummary(protocol.HeldSummary{
		HeldCount:             99,
		HeldCountCapped:       true,
		HeldSenderCount:       99,
		HeldSenderCountCapped: true,
		HeldPendingSeq:        150,
		HeldLatestEpoch:       1766192600,
		WebhookStatus:         "none",
	}); err != nil {
		t.Fatalf("UpdateHeldSummary: %v", err)
	}
	if err := st.MarkAcked([]string{msg.ID}, []string{"gap_1"}); err != nil {
		t.Fatalf("MarkAcked: %v", err)
	}

	// Verify 0700 dir and 0600 SQLite DB file.
	if runtime.GOOS != "windows" {
		if info, err := os.Stat(dir); err != nil || info.Mode().Perm() != 0o700 {
			t.Errorf("store dir perm = %o (err=%v), want 0700", info.Mode().Perm(), err)
		}
		if info, err := os.Stat(st.DBPath()); err != nil || info.Mode().Perm() != 0o600 {
			t.Errorf("state.db perm = %o (err=%v), want 0600", info.Mode().Perm(), err)
		}
	}
	if err := st.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}

	// Reopen and verify durable reload from SQLite.
	reopened, err := store.OpenSQLiteStore(dir)
	if err != nil {
		t.Fatalf("reopen SQLiteStore: %v", err)
	}
	defer reopened.Close()

	if !reopened.HasMessage(msg.ID) {
		t.Fatal("reopened SQLiteStore lost persisted message")
	}
	msgs := reopened.ListMessages(10, false)
	if len(msgs) != 1 || !msgs[0].Acked || msgs[0].Message.Body != "hello" {
		t.Fatalf("unexpected reopened messages: %+v", msgs)
	}
	if unacked := reopened.ListMessages(10, true); len(unacked) != 0 {
		t.Fatalf("expected 0 unread messages after MarkAcked, got %d", len(unacked))
	}
	state := reopened.GetState()
	if state.LastInboxSeq != 10 {
		t.Fatalf("LastInboxSeq = %d, want 10", state.LastInboxSeq)
	}
	if len(state.PendingGaps) != 1 || state.PendingGaps[0].GapID != "gap_2" {
		t.Fatalf("unexpected reopened pending gaps: %+v", state.PendingGaps)
	}
	if _, ok := state.AckedIDs[msg.ID]; !ok {
		t.Fatalf("expected %s in AckedIDs, got %+v", msg.ID, state.AckedIDs)
	}
	if state.HeldSummary == nil ||
		!state.HeldSummary.HeldCountCapped ||
		!state.HeldSummary.HeldSenderCountCapped ||
		state.HeldSummary.HeldCountDisplay != "99+" ||
		state.HeldSummary.HeldSenderCountDisplay != "99+" {
		t.Fatalf("unexpected reopened held summary: %+v", state.HeldSummary)
	}
}
