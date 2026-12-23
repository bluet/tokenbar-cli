package store

import (
	"bytes"
	"database/sql"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/bluet/tokenbar-cli/internal/protocol"
)

func TestMigrateSQLiteDBRefusesBusyWALAndCorruptFallback(t *testing.T) {
	// 1. When VACUUM INTO fails and an active WAL reader blocks wal_checkpoint(TRUNCATE) (busy != 0),
	// AutoMigrate MUST fail cleanly and NOT write profiles/default/credentials.json sentinel.
	t.Run("busy_wal_refuses_raw_copy", func(t *testing.T) {
		home := t.TempDir()
		legacyDir := filepath.Join(home, ".tokenbar-core")
		if err := SaveCredentials(filepath.Join(legacyDir, "credentials.json"), Credentials{
			Origin:      protocol.DefaultAPIOrigin,
			Address:     "wal-busy@id.tokenbar.me",
			MasterToken: "tbk_wal_busy_000000000000000000001",
		}); err != nil {
			t.Fatalf("SaveCredentials: %v", err)
		}

		st, err := OpenSQLiteStore(legacyDir)
		if err != nil {
			t.Fatalf("OpenSQLiteStore: %v", err)
		}
		defer st.Close()
		if _, err := st.PersistMessage(protocol.InboxItem{
			ID: "msg_wal_1", InboxSeq: 1, From: "peer@id.tokenbar.me", Body: "uncheckpointed",
			Format: "text", Kind: "message", PostedEpoch: 1766192500,
		}); err != nil {
			t.Fatalf("PersistMessage: %v", err)
		}

		// Hold an active read transaction on the WAL DB so PRAGMA wal_checkpoint(TRUNCATE) returns busy=1.
		readerDB, err := sql.Open("sqlite", st.DBPath())
		if err != nil {
			t.Fatalf("open readerDB: %v", err)
		}
		defer readerDB.Close()
		tx, err := readerDB.Begin()
		if err != nil {
			t.Fatalf("begin reader tx: %v", err)
		}
		defer tx.Rollback()
		var cnt int
		if err := tx.QueryRow("SELECT COUNT(*) FROM messages").Scan(&cnt); err != nil {
			t.Fatalf("reader query: %v", err)
		}

		// Write another message while reader holds the old WAL snapshot so WAL cannot be truncated.
		if _, err := st.PersistMessage(protocol.InboxItem{
			ID: "msg_wal_2", InboxSeq: 2, From: "peer@id.tokenbar.me", Body: "active wal frame",
			Format: "text", Kind: "message", PostedEpoch: 1766192501,
		}); err != nil {
			t.Fatalf("PersistMessage 2: %v", err)
		}

		origHook := migrateVacuumHook
		migrateVacuumHook = func(_ *sql.DB, _ string) error {
			return errors.New("simulated VACUUM INTO failure")
		}
		defer func() { migrateVacuumHook = origHook }()

		var stderr bytes.Buffer
		res, err := AutoMigrate(home, &stderr)
		if err == nil {
			t.Fatalf("expected AutoMigrate to fail when VACUUM INTO fails and WAL is busy, got res=%+v", res)
		}

		// Neither credentials.json completion sentinel nor state.db may exist in profiles/default!
		defaultDir := filepath.Join(home, ".tokenbar", "profiles", "default")
		if _, statErr := os.Lstat(filepath.Join(defaultDir, "credentials.json")); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("credentials.json sentinel was written despite failed WAL migration: statErr=%v", statErr)
		}
		if _, statErr := os.Lstat(filepath.Join(defaultDir, sqliteDBFilename)); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("state.db was written despite failed WAL migration: statErr=%v", statErr)
		}
	})

	// 2. When VACUUM INTO fails on a corrupt DB file, integrity check fails and sentinel is NOT written.
	t.Run("corrupt_db_fails_integrity_check", func(t *testing.T) {
		home := t.TempDir()
		legacyDir := filepath.Join(home, ".tokenbar-core")
		if err := SaveCredentials(filepath.Join(legacyDir, "credentials.json"), Credentials{
			Origin:      protocol.DefaultAPIOrigin,
			Address:     "corrupt@id.tokenbar.me",
			MasterToken: "tbk_corrupt_0000000000000000000001",
		}); err != nil {
			t.Fatalf("SaveCredentials: %v", err)
		}
		if err := WritePrivateFileAtomic(filepath.Join(legacyDir, sqliteDBFilename), []byte("this-is-not-a-valid-sqlite-database-file")); err != nil {
			t.Fatalf("write corrupt db: %v", err)
		}

		var stderr bytes.Buffer
		if _, err := AutoMigrate(home, &stderr); err == nil {
			t.Fatal("expected AutoMigrate to refuse corrupt legacy state.db")
		}
		defaultCreds := filepath.Join(home, ".tokenbar", "profiles", "default", "credentials.json")
		if _, statErr := os.Lstat(defaultCreds); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("credentials.json sentinel was written despite corrupt DB: statErr=%v", statErr)
		}
	})

	// 3. When VACUUM INTO fails on an idle DB where wal_checkpoint(TRUNCATE) succeeds (busy=0)
	// and integrity_check returns "ok", fallback succeeds cleanly with 0600 permissions.
	t.Run("clean_checkpoint_fallback_succeeds", func(t *testing.T) {
		home := t.TempDir()
		legacyDir := filepath.Join(home, ".tokenbar-core")
		if err := SaveCredentials(filepath.Join(legacyDir, "credentials.json"), Credentials{
			Origin:      protocol.DefaultAPIOrigin,
			Address:     "clean-fb@id.tokenbar.me",
			MasterToken: "tbk_clean_fb_000000000000000000001",
		}); err != nil {
			t.Fatalf("SaveCredentials: %v", err)
		}
		st, err := OpenSQLiteStore(legacyDir)
		if err != nil {
			t.Fatalf("OpenSQLiteStore: %v", err)
		}
		if _, err := st.PersistMessage(protocol.InboxItem{
			ID: "msg_fb_1", InboxSeq: 7, From: "peer@id.tokenbar.me", Body: "checkpointed ok",
			Format: "text", Kind: "message", PostedEpoch: 1766192500,
		}); err != nil {
			t.Fatalf("PersistMessage: %v", err)
		}
		_ = st.Close()

		origHook := migrateVacuumHook
		migrateVacuumHook = func(_ *sql.DB, _ string) error {
			return errors.New("simulated VACUUM INTO unsupported")
		}
		defer func() { migrateVacuumHook = origHook }()

		var stderr bytes.Buffer
		res, err := AutoMigrate(home, &stderr)
		if err != nil || res == nil || !res.Migrated || !res.DBMigrated {
			t.Fatalf("expected clean fallback migration to succeed, got res=%+v err=%v", res, err)
		}
		migratedStore, err := OpenSQLiteStore(filepath.Join(home, ".tokenbar", "profiles", "default"))
		if err != nil {
			t.Fatalf("OpenSQLiteStore migrated: %v", err)
		}
		defer migratedStore.Close()
		if !migratedStore.HasMessage("msg_fb_1") {
			t.Fatal("fallback migration lost msg_fb_1")
		}
	})
}
