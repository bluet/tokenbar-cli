package store

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	_ "modernc.org/sqlite"

	"github.com/bluet/tokenbar-cli/internal/protocol"
)

const (
	sqliteDBFilename = "state.db"

	metaKeyAfterSeq       = "after_seq"
	metaKeyHeldSummary    = "held_summary"
	metaKeyUpdatedEpoch   = "updated_epoch"
	metaKeyAccountAddress = "account_address"
	metaKeyAccountOrigin  = "account_origin"
)

// ErrAccountMismatch indicates an existing local SQLite store is bound to a different
// (account_address, canonical_origin) identity than the active credentials.
var ErrAccountMismatch = errors.New("local store account identity mismatch")

// StoredMessage wraps a durably persisted inbound message with local metadata.
type StoredMessage struct {
	Message    protocol.InboxItem `json:"message"`
	ReceivedAt int64              `json:"received_epoch"`
	Acked      bool               `json:"acked"`
}

// StoreState is the durable cursor, ack, gap, and held-summary snapshot.
type StoreState struct {
	LastInboxSeq int64                   `json:"last_inbox_seq"`
	AckedIDs     map[string]int64        `json:"acked_ids"`
	PendingGaps  []protocol.InboxGapItem `json:"pending_gaps"`
	HeldSummary  *protocol.HeldSummary   `json:"held_summary,omitempty"`
	UpdatedEpoch int64                   `json:"updated_epoch"`
}

// Store defines the D45 persist-before-ACK local storage contract.
type Store interface {
	// PersistMessage durably persists msg (SQLite WAL + synchronous=FULL COMMIT) BEFORE returning.
	// Returns inserted=false, err=nil when msg.ID was already persisted (idempotent O(1) dedupe).
	PersistMessage(msg protocol.InboxItem) (inserted bool, err error)
	HasMessage(messageID string) bool
	MarkAcked(messageIDs []string, gapIDs []string) error
	SaveGap(gap protocol.InboxGapItem) error
	ListMessages(limit int, unackedOnly bool) []StoredMessage
	UpdateHeldSummary(summary protocol.HeldSummary) error
	GetState() StoreState
	Close() error
}

// SQLiteStore is a pure-Go (CGO_ENABLED=0) durable store backed by WAL-mode SQLite
// inside a 0700 state directory with 0600 database file permissions.
type SQLiteStore struct {
	mu          sync.Mutex
	dir         string
	dbPath      string
	db          *sql.DB
	closed      bool
	persistHook func(protocol.InboxItem) error // Optional test hook to simulate disk/commit failure.
}

// OpenSQLiteStore opens or initializes a 0700 state directory with a 0600 WAL-mode SQLite database.
func OpenSQLiteStore(dir string) (*SQLiteStore, error) {
	if err := ensureSecureDir(dir); err != nil {
		return nil, fmt.Errorf("init store dir: %w", err)
	}

	dbPath := filepath.Join(dir, sqliteDBFilename)
	// Pre-create with 0600 permissions so the file is never world/group readable.
	f, err := os.OpenFile(dbPath, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, fmt.Errorf("create sqlite db file: %w", err)
	}
	if err := f.Chmod(0o600); err != nil {
		_ = f.Close()
		return nil, fmt.Errorf("chmod sqlite db 0600: %w", err)
	}
	if err := f.Close(); err != nil {
		return nil, fmt.Errorf("close pre-created sqlite db: %w", err)
	}

	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		return nil, fmt.Errorf("open sqlite db: %w", err)
	}
	// Single connection guarantees per-connection PRAGMAs stay active and avoids SQLITE_BUSY contention.
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)

	pragmas := []string{
		"PRAGMA journal_mode=WAL;",
		"PRAGMA synchronous=FULL;",
		"PRAGMA foreign_keys=ON;",
		"PRAGMA busy_timeout=5000;",
	}
	for _, p := range pragmas {
		if _, err := db.Exec(p); err != nil {
			_ = db.Close()
			return nil, fmt.Errorf("exec %q: %w", p, err)
		}
	}

	const schema = `
CREATE TABLE IF NOT EXISTS messages (
	seq_order    INTEGER PRIMARY KEY AUTOINCREMENT,
	message_id   TEXT NOT NULL UNIQUE,
	inbox_seq    INTEGER NOT NULL DEFAULT 0,
	unread       INTEGER NOT NULL DEFAULT 1,
	acked_at     INTEGER NOT NULL DEFAULT 0,
	received_at  INTEGER NOT NULL,
	payload_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_inbox_seq ON messages(inbox_seq);
CREATE INDEX IF NOT EXISTS idx_messages_unread ON messages(unread);

CREATE TABLE IF NOT EXISTS gaps (
	gap_id               TEXT PRIMARY KEY,
	expired_count        INTEGER NOT NULL,
	expired_before_epoch INTEGER NOT NULL,
	acked                INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS meta (
	key   TEXT PRIMARY KEY,
	value TEXT NOT NULL
);
`
	if _, err := db.Exec(schema); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("init sqlite schema: %w", err)
	}

	st := &SQLiteStore{
		dir:    dir,
		dbPath: dbPath,
		db:     db,
	}
	st.tightenDBFilePermsLocked()
	return st, nil
}

// DBPath returns the full path to the SQLite database file.
func (s *SQLiteStore) DBPath() string {
	return s.dbPath
}

// VerifyOrBindAccount ensures this SQLite store is bound exclusively to (canonicalOrigin, address).
// If the store has not yet been bound, it persists (account_origin, account_address) into the meta table.
// If the store is already bound to a different account or origin (or partially bound), it fails closed
// with ErrAccountMismatch so two accounts never mix local SQLite state.
func (s *SQLiteStore) VerifyOrBindAccount(canonicalOrigin, address string) error {
	origin := strings.TrimRight(strings.ToLower(strings.TrimSpace(canonicalOrigin)), "/")
	addr := strings.ToLower(strings.TrimSpace(address))
	if origin == "" || addr == "" {
		return errors.New("canonical origin and account address are required to bind local store")
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || s.db == nil {
		return errors.New("store is closed")
	}

	tx, err := s.db.Begin()
	if err != nil {
		return fmt.Errorf("begin account binding tx: %w", err)
	}
	committed := false
	defer func() {
		if !committed {
			_ = tx.Rollback()
		}
	}()

	var storedAddr, storedOrigin string
	addrErr := tx.QueryRow("SELECT value FROM meta WHERE key = ? LIMIT 1", metaKeyAccountAddress).Scan(&storedAddr)
	if addrErr != nil && !errors.Is(addrErr, sql.ErrNoRows) {
		return fmt.Errorf("read store account_address: %w", addrErr)
	}
	originErr := tx.QueryRow("SELECT value FROM meta WHERE key = ? LIMIT 1", metaKeyAccountOrigin).Scan(&storedOrigin)
	if originErr != nil && !errors.Is(originErr, sql.ErrNoRows) {
		return fmt.Errorf("read store account_origin: %w", originErr)
	}

	hasAddr := addrErr == nil && strings.TrimSpace(storedAddr) != ""
	hasOrigin := originErr == nil && strings.TrimSpace(storedOrigin) != ""

	if hasAddr || hasOrigin {
		normStoredAddr := strings.ToLower(strings.TrimSpace(storedAddr))
		normStoredOrigin := strings.TrimRight(strings.ToLower(strings.TrimSpace(storedOrigin)), "/")
		if !hasAddr || !hasOrigin || normStoredAddr != addr || normStoredOrigin != origin {
			return fmt.Errorf(
				"%w: local store %s is bound to %s (%s), refusing access as %s (%s)",
				ErrAccountMismatch, s.dbPath, normStoredAddr, normStoredOrigin, addr, origin,
			)
		}
		return nil
	}

	if _, err := tx.Exec("INSERT INTO meta (key, value) VALUES (?, ?)", metaKeyAccountAddress, addr); err != nil {
		return fmt.Errorf("bind store account_address: %w", err)
	}
	if _, err := tx.Exec("INSERT INTO meta (key, value) VALUES (?, ?)", metaKeyAccountOrigin, origin); err != nil {
		return fmt.Errorf("bind store account_origin: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("commit store account binding: %w", err)
	}
	committed = true
	s.tightenDBFilePermsLocked()
	return nil
}

// ArchiveSQLiteStore rotates any existing state.db (along with -wal and -shm sidecars) in dir
// into timestamped 0600 backups (state.db.bak.<ts>[.-wal|.-shm]) so replacing credentials with
// a different account never mixes SQLite messages or cursors across identities.
// Returns the backup path of state.db (or "" if no state.db existed).
func ArchiveSQLiteStore(dir string) (string, error) {
	dir = strings.TrimSpace(dir)
	if dir == "" {
		return "", nil
	}
	dbPath := filepath.Join(dir, sqliteDBFilename)
	walPath := dbPath + "-wal"
	shmPath := dbPath + "-shm"

	st, err := os.Lstat(dbPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			_ = os.Remove(walPath)
			_ = os.Remove(shmPath)
			return "", nil
		}
		return "", fmt.Errorf("stat existing state.db: %w", err)
	}
	if st.Mode()&os.ModeSymlink != 0 || st.IsDir() {
		return "", fmt.Errorf("refused to archive non-regular state.db at %s", dbPath)
	}

	// Best-effort WAL checkpoint so archived state.db is self-contained when possible.
	if db, oErr := sql.Open("sqlite", dbPath); oErr == nil {
		db.SetMaxOpenConns(1)
		db.SetMaxIdleConns(1)
		_, _ = db.Exec("PRAGMA busy_timeout=1000;")
		_, _ = db.Exec("PRAGMA wal_checkpoint(TRUNCATE);")
		_ = db.Close()
	}

	ts := time.Now().Unix()
	var backupBase string
	for i := 0; i < 100; i++ {
		cand := fmt.Sprintf("%s.bak.%d", dbPath, ts)
		if i > 0 {
			cand = fmt.Sprintf("%s.bak.%d.%d", dbPath, ts, i)
		}
		if _, lErr := os.Lstat(cand); errors.Is(lErr, os.ErrNotExist) {
			backupBase = cand
			break
		}
	}
	if backupBase == "" {
		return "", fmt.Errorf("failed to allocate unique state.db backup filename in %s", dir)
	}

	if err := os.Rename(dbPath, backupBase); err != nil {
		return "", fmt.Errorf("archive state.db to %s: %w", backupBase, err)
	}
	_ = os.Chmod(backupBase, 0o600)

	for _, suffix := range []string{"-wal", "-shm"} {
		src := dbPath + suffix
		if sSt, sErr := os.Lstat(src); sErr == nil && !sSt.IsDir() && sSt.Mode()&os.ModeSymlink == 0 {
			dst := backupBase + suffix
			if rErr := os.Rename(src, dst); rErr == nil {
				_ = os.Chmod(dst, 0o600)
			} else {
				_ = os.Remove(src)
			}
		}
	}
	return backupBase, nil
}

// Pragmas returns the active journal_mode, synchronous level, and foreign_keys setting.
func (s *SQLiteStore) Pragmas() (journalMode string, synchronous int, foreignKeys int, err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || s.db == nil {
		return "", 0, 0, errors.New("store is closed")
	}
	if err := s.db.QueryRow("PRAGMA journal_mode;").Scan(&journalMode); err != nil {
		return "", 0, 0, err
	}
	if err := s.db.QueryRow("PRAGMA synchronous;").Scan(&synchronous); err != nil {
		return "", 0, 0, err
	}
	if err := s.db.QueryRow("PRAGMA foreign_keys;").Scan(&foreignKeys); err != nil {
		return "", 0, 0, err
	}
	return journalMode, synchronous, foreignKeys, nil
}

// SetPersistHook installs an optional hook invoked before COMMIT (used by D45 failure tests).
func (s *SQLiteStore) SetPersistHook(fn func(protocol.InboxItem) error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.persistHook = fn
}

// PersistMessage durably commits msg inside a synchronous=FULL SQLite transaction BEFORE returning.
// Returns (false, nil) on duplicate message_id via O(1) UNIQUE index lookup.
func (s *SQLiteStore) PersistMessage(msg protocol.InboxItem) (bool, error) {
	if msg.ID == "" {
		return false, errors.New("cannot persist message with empty id")
	}
	if msg.IsOversized() {
		return false, errors.New("cannot persist oversized_message placeholder as durable message")
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	if s.closed || s.db == nil {
		return false, errors.New("store is closed")
	}

	tx, err := s.db.Begin()
	if err != nil {
		return false, fmt.Errorf("begin persist tx: %w", err)
	}
	committed := false
	defer func() {
		if !committed {
			_ = tx.Rollback()
		}
	}()

	var exists int
	err = tx.QueryRow("SELECT 1 FROM messages WHERE message_id = ? LIMIT 1", msg.ID).Scan(&exists)
	if err == nil {
		return false, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return false, fmt.Errorf("check duplicate message_id: %w", err)
	}

	if s.persistHook != nil {
		if err := s.persistHook(msg); err != nil {
			return false, err
		}
	}

	payload, err := json.Marshal(msg)
	if err != nil {
		return false, fmt.Errorf("marshal message: %w", err)
	}
	now := time.Now().Unix()

	if _, err := tx.Exec(
		"INSERT INTO messages (message_id, inbox_seq, unread, acked_at, received_at, payload_json) VALUES (?, ?, 1, 0, ?, ?)",
		msg.ID, msg.InboxSeq, now, string(payload),
	); err != nil {
		return false, fmt.Errorf("insert message: %w", err)
	}

	if _, err := tx.Exec(
		`INSERT INTO meta (key, value) VALUES (?, ?)
		 ON CONFLICT(key) DO UPDATE SET value = CASE
			WHEN CAST(excluded.value AS INTEGER) > CAST(meta.value AS INTEGER) THEN excluded.value
			ELSE meta.value
		 END`,
		metaKeyAfterSeq, strconv.FormatInt(msg.InboxSeq, 10),
	); err != nil {
		return false, fmt.Errorf("update after_seq: %w", err)
	}

	if _, err := tx.Exec(
		"INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
		metaKeyUpdatedEpoch, strconv.FormatInt(now, 10),
	); err != nil {
		return false, fmt.Errorf("update updated_epoch: %w", err)
	}

	if err := tx.Commit(); err != nil {
		return false, fmt.Errorf("commit message: %w", err)
	}
	committed = true
	s.tightenDBFilePermsLocked()
	return true, nil
}

// HasMessage reports whether messageID is durably stored in SQLite (O(1) UNIQUE index lookup).
func (s *SQLiteStore) HasMessage(messageID string) bool {
	if messageID == "" {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || s.db == nil {
		return false
	}
	var exists int
	return s.db.QueryRow("SELECT 1 FROM messages WHERE message_id = ? LIMIT 1", messageID).Scan(&exists) == nil
}

// MarkAcked marks persisted messages as read/acked and acknowledges pending expiry gaps atomically.
func (s *SQLiteStore) MarkAcked(messageIDs []string, gapIDs []string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || s.db == nil {
		return errors.New("store is closed")
	}

	tx, err := s.db.Begin()
	if err != nil {
		return fmt.Errorf("begin mark_acked tx: %w", err)
	}
	committed := false
	defer func() {
		if !committed {
			_ = tx.Rollback()
		}
	}()

	now := time.Now().Unix()
	for _, id := range messageIDs {
		if id == "" {
			continue
		}
		if _, err := tx.Exec("UPDATE messages SET unread = 0, acked_at = ? WHERE message_id = ?", now, id); err != nil {
			return fmt.Errorf("mark message acked: %w", err)
		}
	}
	for _, gid := range gapIDs {
		if gid == "" {
			continue
		}
		if _, err := tx.Exec("UPDATE gaps SET acked = 1 WHERE gap_id = ?", gid); err != nil {
			return fmt.Errorf("mark gap acked: %w", err)
		}
	}
	if _, err := tx.Exec(
		"INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
		metaKeyUpdatedEpoch, strconv.FormatInt(now, 10),
	); err != nil {
		return fmt.Errorf("update updated_epoch: %w", err)
	}

	if err := tx.Commit(); err != nil {
		return fmt.Errorf("commit mark_acked: %w", err)
	}
	committed = true
	return nil
}

// SaveGap durably records an unacknowledged expiry gap before gap_ack is transmitted.
func (s *SQLiteStore) SaveGap(gap protocol.InboxGapItem) error {
	if gap.GapID == "" {
		return errors.New("gap_id is required")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || s.db == nil {
		return errors.New("store is closed")
	}

	tx, err := s.db.Begin()
	if err != nil {
		return fmt.Errorf("begin save_gap tx: %w", err)
	}
	committed := false
	defer func() {
		if !committed {
			_ = tx.Rollback()
		}
	}()

	if _, err := tx.Exec(
		"INSERT OR IGNORE INTO gaps (gap_id, expired_count, expired_before_epoch, acked) VALUES (?, ?, ?, 0)",
		gap.GapID, gap.ExpiredCount, gap.ExpiredBeforeEpoch,
	); err != nil {
		return fmt.Errorf("insert gap: %w", err)
	}
	if _, err := tx.Exec(
		"INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
		metaKeyUpdatedEpoch, strconv.FormatInt(time.Now().Unix(), 10),
	); err != nil {
		return fmt.Errorf("update updated_epoch: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("commit save_gap: %w", err)
	}
	committed = true
	return nil
}

// UpdateHeldSummary durably saves the latest bounded 99+ held summary (including capped flags) in meta.
func (s *SQLiteStore) UpdateHeldSummary(summary protocol.HeldSummary) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || s.db == nil {
		return errors.New("store is closed")
	}

	norm := summary.Normalized()
	encoded, err := json.Marshal(norm)
	if err != nil {
		return fmt.Errorf("marshal held_summary: %w", err)
	}

	tx, err := s.db.Begin()
	if err != nil {
		return fmt.Errorf("begin held_summary tx: %w", err)
	}
	committed := false
	defer func() {
		if !committed {
			_ = tx.Rollback()
		}
	}()

	if _, err := tx.Exec(
		"INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
		metaKeyHeldSummary, string(encoded),
	); err != nil {
		return fmt.Errorf("upsert held_summary: %w", err)
	}
	if _, err := tx.Exec(
		"INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
		metaKeyUpdatedEpoch, strconv.FormatInt(time.Now().Unix(), 10),
	); err != nil {
		return fmt.Errorf("update updated_epoch: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("commit held_summary: %w", err)
	}
	committed = true
	return nil
}

// ListMessages returns persisted messages in insertion order, optionally filtered to unread/unacked only.
func (s *SQLiteStore) ListMessages(limit int, unackedOnly bool) []StoredMessage {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || s.db == nil {
		return nil
	}

	query := "SELECT payload_json, received_at, unread FROM messages"
	var args []any
	if unackedOnly {
		query += " WHERE unread = 1"
	}
	query += " ORDER BY seq_order ASC"
	if limit > 0 {
		query += " LIMIT ?"
		args = append(args, limit)
	}

	rows, err := s.db.Query(query, args...)
	if err != nil {
		return nil
	}
	defer rows.Close()

	out := make([]StoredMessage, 0)
	for rows.Next() {
		var payload string
		var receivedAt int64
		var unread int
		if err := rows.Scan(&payload, &receivedAt, &unread); err != nil {
			continue
		}
		var item protocol.InboxItem
		if err := json.Unmarshal([]byte(payload), &item); err != nil {
			continue
		}
		out = append(out, StoredMessage{
			Message:    item,
			ReceivedAt: receivedAt,
			Acked:      unread == 0,
		})
	}
	return out
}

// GetMessage returns a single persisted message by message_id, or (nil, nil) if not found locally.
func (s *SQLiteStore) GetMessage(messageID string) (*StoredMessage, error) {
	if messageID == "" {
		return nil, nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || s.db == nil {
		return nil, errors.New("store is closed")
	}
	var payload string
	var receivedAt int64
	var unread int
	err := s.db.QueryRow(
		"SELECT payload_json, received_at, unread FROM messages WHERE message_id = ? LIMIT 1",
		messageID,
	).Scan(&payload, &receivedAt, &unread)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, nil
		}
		return nil, fmt.Errorf("query message %s: %w", messageID, err)
	}
	var item protocol.InboxItem
	if err := json.Unmarshal([]byte(payload), &item); err != nil {
		return nil, fmt.Errorf("decode stored message %s: %w", messageID, err)
	}
	return &StoredMessage{
		Message:    item,
		ReceivedAt: receivedAt,
		Acked:      unread == 0,
	}, nil
}

// UnackedIDsThroughSeq returns unacked persisted message IDs with inbox_seq <= throughSeq (in inbox_seq order).
func (s *SQLiteStore) UnackedIDsThroughSeq(throughSeq int64) ([]string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || s.db == nil {
		return nil, errors.New("store is closed")
	}
	rows, err := s.db.Query(
		"SELECT message_id FROM messages WHERE unread = 1 AND inbox_seq <= ? ORDER BY inbox_seq ASC, seq_order ASC",
		throughSeq,
	)
	if err != nil {
		return nil, fmt.Errorf("query unacked messages through seq %d: %w", throughSeq, err)
	}
	defer rows.Close()
	ids := make([]string, 0)
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, fmt.Errorf("scan unacked message through seq %d: %w", throughSeq, err)
		}
		ids = append(ids, id)
	}
	return ids, rows.Err()
}

// GetState returns a snapshot of the durable cursor, acked message IDs, pending gaps, and held summary.
func (s *SQLiteStore) GetState() StoreState {
	s.mu.Lock()
	defer s.mu.Unlock()

	st := StoreState{
		AckedIDs:    make(map[string]int64),
		PendingGaps: []protocol.InboxGapItem{},
	}
	if s.closed || s.db == nil {
		return st
	}

	if rows, err := s.db.Query("SELECT key, value FROM meta"); err == nil {
		for rows.Next() {
			var k, v string
			if err := rows.Scan(&k, &v); err != nil {
				continue
			}
			switch k {
			case metaKeyAfterSeq:
				if n, err := strconv.ParseInt(v, 10, 64); err == nil {
					st.LastInboxSeq = n
				}
			case metaKeyUpdatedEpoch:
				if n, err := strconv.ParseInt(v, 10, 64); err == nil {
					st.UpdatedEpoch = n
				}
			case metaKeyHeldSummary:
				var hs protocol.HeldSummary
				if err := json.Unmarshal([]byte(v), &hs); err == nil {
					norm := hs.Normalized()
					st.HeldSummary = &norm
				}
			}
		}
		_ = rows.Close()
	}

	if rows, err := s.db.Query("SELECT message_id, acked_at FROM messages WHERE unread = 0"); err == nil {
		for rows.Next() {
			var id string
			var ackedAt int64
			if err := rows.Scan(&id, &ackedAt); err == nil {
				st.AckedIDs[id] = ackedAt
			}
		}
		_ = rows.Close()
	}

	if rows, err := s.db.Query("SELECT gap_id, expired_count, expired_before_epoch FROM gaps WHERE acked = 0 ORDER BY rowid ASC"); err == nil {
		for rows.Next() {
			var g protocol.InboxGapItem
			if err := rows.Scan(&g.GapID, &g.ExpiredCount, &g.ExpiredBeforeEpoch); err == nil {
				st.PendingGaps = append(st.PendingGaps, g)
			}
		}
		_ = rows.Close()
	}

	return st
}

// Close checkpoints the WAL cleanly and closes the underlying SQLite database.
func (s *SQLiteStore) Close() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || s.db == nil {
		return nil
	}
	s.closed = true
	_, _ = s.db.Exec("PRAGMA wal_checkpoint(TRUNCATE);")
	err := s.db.Close()
	s.db = nil
	s.tightenDBFilePermsLocked()
	return err
}

func (s *SQLiteStore) tightenDBFilePermsLocked() {
	for _, path := range []string{s.dbPath, s.dbPath + "-wal", s.dbPath + "-shm"} {
		if _, err := os.Stat(path); err == nil {
			_ = os.Chmod(path, 0o600)
		}
	}
}
