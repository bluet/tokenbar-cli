package store

import (
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"github.com/bluet/tokenbar-cli/internal/protocol"
)

// ErrMigrationConflict indicates two legacy credential files hold conflicting Tokenbar identities or tokens.
var ErrMigrationConflict = errors.New("automatic migration refused due to conflicting legacy identities")

// MigrationConflictError details two legacy credential sources that cannot be merged automatically.
type MigrationConflictError struct {
	FirstPath     string
	FirstAddress  string
	SecondPath    string
	SecondAddress string
}

func (e *MigrationConflictError) Error() string {
	if strings.EqualFold(e.FirstAddress, e.SecondAddress) {
		return fmt.Sprintf(
			"%s: found two legacy credentials for %s with conflicting master tokens and identical timestamps:\n"+
				"  1. %s\n"+
				"  2. %s\n"+
				"Refusing to guess. Import the active master token explicitly, e.g.:\n"+
				"  tokenbar auth import --profile default --address %s --master-token-stdin",
			ErrMigrationConflict.Error(),
			e.FirstAddress,
			e.FirstPath,
			e.SecondPath,
			e.FirstAddress,
		)
	}
	return fmt.Sprintf(
		"%s: found two legacy credentials with different addresses:\n"+
			"  1. %s (%s)\n"+
			"  2. %s (%s)\n"+
			"Refusing to guess or merge. Import each into separate profiles, e.g.:\n"+
			"  tokenbar auth import --profile default --address %s --master-token-stdin\n"+
			"  tokenbar auth import --profile secondary --address %s --master-token-stdin",
		ErrMigrationConflict.Error(),
		e.FirstPath, e.FirstAddress,
		e.SecondPath, e.SecondAddress,
		e.FirstAddress, e.SecondAddress,
	)
}

func (e *MigrationConflictError) Unwrap() error { return ErrMigrationConflict }

// MigrationResult describes a completed automatic migration from a legacy location into profiles/default.
type MigrationResult struct {
	Migrated    bool
	SourceDir   string
	SourceCreds string
	DestDir     string
	DestCreds   string
	Address     string
	DBMigrated  bool
}

type legacyCandidate struct {
	dir       string
	credsPath string
	dbPath    string
	creds     *Credentials
	modUnix   int64
	hasDB     bool
	dbModUnix int64
}

// migrateVacuumHook is an optional test hook overriding VACUUM INTO execution in migrateSQLiteDB.
var migrateVacuumHook func(db *sql.DB, tmpPath string) error

// AutoMigrate checks for legacy ~/.tokenbar-core/credentials.json and v0.5 ~/.tokenbar/credentials.json
// under homeDir. Under a global ~/.tokenbar/.migrate.lock flock, if ~/.tokenbar/profiles/default/credentials.json
// does not exist and exactly one legacy identity exists, it atomically copies credentials (0600) and cleanly
// snapshots state.db (0600) into profiles/default/, keeps legacy backups at 0600, and writes a one-line notice to stderr.
// If two legacy sources exist with different addresses, migration is refused cleanly with MigrationConflictError.
func AutoMigrate(homeDir string, stderr io.Writer) (*MigrationResult, error) {
	homeDir = strings.TrimSpace(homeDir)
	if homeDir == "" {
		return nil, nil
	}

	baseDir := filepath.Join(homeDir, ".tokenbar")
	defaultDir := filepath.Join(baseDir, "profiles", DefaultProfileName)
	defaultCreds := filepath.Join(defaultDir, "credentials.json")

	// Fast path: default profile already migrated/initialized.
	if fileExists(defaultCreds) {
		return nil, nil
	}

	legacyCoreDir := filepath.Join(homeDir, ".tokenbar-core")
	legacyCoreCreds := filepath.Join(legacyCoreDir, "credentials.json")
	legacyV05Creds := filepath.Join(baseDir, "credentials.json")

	// Fast path: fresh install with no legacy credentials anywhere.
	if !fileExists(legacyCoreCreds) && !fileExists(legacyV05Creds) {
		return nil, nil
	}

	if err := EnsureSecureDir(baseDir); err != nil {
		return nil, fmt.Errorf("prepare %s for migration: %w", baseDir, err)
	}

	lockPath := filepath.Join(baseDir, ".migrate.lock")
	lockFile, err := os.OpenFile(lockPath, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, fmt.Errorf("open migration lock %s: %w", lockPath, err)
	}
	_ = lockFile.Chmod(0o600)
	if err := flockExclusiveBlocking(lockFile); err != nil {
		_ = lockFile.Close()
		return nil, fmt.Errorf("acquire migration lock %s: %w", lockPath, err)
	}
	defer func() {
		flockUnlock(lockFile)
		_ = lockFile.Close()
	}()

	// Re-check inside exclusive flock: a racing process may have completed migration.
	if fileExists(defaultCreds) {
		return nil, nil
	}

	var found []legacyCandidate
	for _, src := range []struct {
		dir       string
		credsPath string
	}{
		{dir: legacyCoreDir, credsPath: legacyCoreCreds},
		{dir: baseDir, credsPath: legacyV05Creds},
	} {
		st, err := os.Lstat(src.credsPath)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			return nil, fmt.Errorf("stat legacy credentials %s: %w", src.credsPath, err)
		}
		if st.Mode()&os.ModeSymlink != 0 || st.IsDir() {
			return nil, fmt.Errorf("refused legacy credentials at %s (symlink or directory)", src.credsPath)
		}
		creds, err := LoadCredentials(src.credsPath)
		if err != nil {
			return nil, fmt.Errorf("load legacy credentials %s: %w", src.credsPath, err)
		}
		if creds == nil {
			continue
		}
		dbPath := filepath.Join(src.dir, sqliteDBFilename)
		hasDB := false
		var dbModUnix int64
		if dbSt, dbErr := os.Lstat(dbPath); dbErr == nil && !dbSt.IsDir() && dbSt.Mode()&os.ModeSymlink == 0 {
			hasDB = true
			dbModUnix = dbSt.ModTime().UnixNano()
		}
		found = append(found, legacyCandidate{
			dir:       src.dir,
			credsPath: src.credsPath,
			dbPath:    dbPath,
			creds:     creds,
			modUnix:   st.ModTime().UnixNano(),
			hasDB:     hasDB,
			dbModUnix: dbModUnix,
		})
	}

	if len(found) == 0 {
		return nil, nil
	}

	selected := found[0]
	var dbCand *legacyCandidate
	if found[0].hasDB {
		dbCand = &found[0]
	}
	if len(found) == 2 {
		addr1 := strings.TrimSpace(found[0].creds.Address)
		addr2 := strings.TrimSpace(found[1].creds.Address)
		if !strings.EqualFold(addr1, addr2) {
			return nil, &MigrationConflictError{
				FirstPath:     found[0].credsPath,
				FirstAddress:  addr1,
				SecondPath:    found[1].credsPath,
				SecondAddress: addr2,
			}
		}
		// Same address present in both legacy locations:
		// Pick credentials strictly by newest mtime (never let an older state.db override a rotated master_token).
		// If timestamps tie while master_tokens differ, refuse to silently guess.
		if found[1].modUnix > found[0].modUnix {
			selected = found[1]
		} else if found[0].modUnix == found[1].modUnix && found[0].creds.MasterToken != found[1].creds.MasterToken {
			return nil, &MigrationConflictError{
				FirstPath:     found[0].credsPath,
				FirstAddress:  addr1,
				SecondPath:    found[1].credsPath,
				SecondAddress: addr2,
			}
		}
		// Pick state.db independently: prefer whichever has state.db, or newer DB mtime if both exist.
		if found[0].hasDB && found[1].hasDB {
			if found[1].dbModUnix > found[0].dbModUnix || (found[1].dbModUnix == found[0].dbModUnix && selected.credsPath == found[1].credsPath) {
				dbCand = &found[1]
			} else {
				dbCand = &found[0]
			}
		} else if found[1].hasDB {
			dbCand = &found[1]
		}
	}

	if err := EnsureSecureDir(filepath.Join(baseDir, "profiles")); err != nil {
		return nil, fmt.Errorf("create profiles dir: %w", err)
	}
	if err := EnsureSecureDir(defaultDir); err != nil {
		return nil, fmt.Errorf("create default profile dir: %w", err)
	}

	// Copy SQLite DB BEFORE writing credentials.json (credentials.json acts as the atomic completion sentinel).
	dbMigrated := false
	if dbCand != nil {
		dstDB := filepath.Join(defaultDir, sqliteDBFilename)
		if !fileExists(dstDB) {
			if err := migrateSQLiteDB(dbCand.dbPath, dstDB); err != nil {
				return nil, fmt.Errorf("migrate state.db from %s: %w", dbCand.dbPath, err)
			}
			dbMigrated = true
		}
		_ = os.Chmod(dbCand.dbPath, 0o600)
	}

	// Upgrade legacy default split-host credentials (tokenbar.me + bar.tokenbar.io) seamlessly to ADR-001 single-origin.
	migratedCreds := *selected.creds
	origTrim := strings.TrimRight(strings.TrimSpace(migratedCreds.Origin), "/")
	barTrim := strings.TrimRight(strings.TrimSpace(migratedCreds.BarOrigin), "/")
	if strings.EqualFold(origTrim, protocol.DefaultAPIOrigin) && strings.EqualFold(barTrim, protocol.DefaultBarOrigin) {
		migratedCreds.BarOrigin = ""
	}

	if err := SaveCredentials(defaultCreds, migratedCreds); err != nil {
		return nil, fmt.Errorf("save migrated credentials to %s: %w", defaultCreds, err)
	}

	// Keep legacy backup(s) intact with strict 0600 permissions.
	for _, cand := range found {
		_ = os.Chmod(cand.credsPath, 0o600)
	}

	res := &MigrationResult{
		Migrated:    true,
		SourceDir:   selected.dir,
		SourceCreds: selected.credsPath,
		DestDir:     defaultDir,
		DestCreds:   defaultCreds,
		Address:     migratedCreds.Address,
		DBMigrated:  dbMigrated,
	}
	if stderr != nil {
		fmt.Fprintf(stderr, "tokenbar: migrated profile default (%s) from %s to %s (legacy backup kept at 0600)\n",
			res.Address, res.SourceCreds, res.DestCreds)
	}
	return res, nil
}

func migrateSQLiteDB(srcPath, dstPath string) error {
	if err := refuseSymlinkOrDir(srcPath); err != nil {
		return err
	}
	if err := refuseSymlinkOrDir(dstPath); err != nil {
		return err
	}

	db, err := sql.Open("sqlite", srcPath)
	if err != nil {
		return fmt.Errorf("open legacy sqlite db: %w", err)
	}
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)
	_, _ = db.Exec("PRAGMA busy_timeout=5000;")

	// Create a unique non-existent temp file path inside the destination directory for VACUUM INTO.
	var rnd [8]byte
	_, _ = rand.Read(rnd[:])
	tmpPath := filepath.Join(filepath.Dir(dstPath), ".migrate-db-"+hex.EncodeToString(rnd[:])+".tmp")
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()

	// VACUUM INTO creates a clean, consistent, checkpointed single-file snapshot even when WAL frames exist.
	var vacErr error
	if migrateVacuumHook != nil {
		vacErr = migrateVacuumHook(db, tmpPath)
	} else {
		_, vacErr = db.Exec("VACUUM INTO ?", tmpPath)
	}
	if vacErr == nil {
		_ = db.Close()
		if err := verifySQLiteIntegrity(tmpPath); err != nil {
			return fmt.Errorf("migrated sqlite db failed integrity check: %w", err)
		}
		if err := finalizeMigratedDBFile(tmpPath, dstPath); err != nil {
			return err
		}
		cleanup = false
		return nil
	}

	// Strict fallback: require a complete, non-busy WAL TRUNCATE checkpoint AND integrity verification.
	// Never perform an unsafe raw file copy while uncheckpointed WAL frames remain.
	_ = os.Remove(tmpPath)
	var busy, logFrames, checkpointed int
	cpErr := db.QueryRow("PRAGMA wal_checkpoint(TRUNCATE);").Scan(&busy, &logFrames, &checkpointed)
	closeErr := db.Close()
	if cpErr != nil {
		return fmt.Errorf("sqlite VACUUM INTO failed (%v) and wal_checkpoint(TRUNCATE) failed: %w", vacErr, cpErr)
	}
	if busy != 0 || (logFrames > 0 && checkpointed < logFrames) {
		return fmt.Errorf("sqlite VACUUM INTO failed (%v) and wal_checkpoint(TRUNCATE) incomplete (busy=%d, log=%d, checkpointed=%d): refusing unsafe raw copy while WAL is active",
			vacErr, busy, logFrames, checkpointed)
	}
	if closeErr != nil {
		return fmt.Errorf("close legacy sqlite db after checkpoint: %w", closeErr)
	}
	if walSt, walErr := os.Lstat(srcPath + "-wal"); walErr == nil && walSt.Size() > 0 {
		return fmt.Errorf("sqlite VACUUM INTO failed (%v) and non-empty WAL (%d bytes) remains after checkpoint: refusing unsafe raw copy", vacErr, walSt.Size())
	}

	data, err := os.ReadFile(srcPath)
	if err != nil {
		return fmt.Errorf("read legacy sqlite db (after vacuum error %v): %w", vacErr, err)
	}
	if err := WritePrivateFileAtomic(tmpPath, data); err != nil {
		return fmt.Errorf("stage checkpointed sqlite db: %w", err)
	}
	if err := verifySQLiteIntegrity(tmpPath); err != nil {
		return fmt.Errorf("checkpointed sqlite db failed integrity check (after vacuum error %v): %w", vacErr, err)
	}
	if err := finalizeMigratedDBFile(tmpPath, dstPath); err != nil {
		return err
	}
	cleanup = false
	return nil
}

func verifySQLiteIntegrity(dbPath string) error {
	checkDB, err := sql.Open("sqlite", dbPath)
	if err != nil {
		return fmt.Errorf("open staged sqlite db for integrity check: %w", err)
	}
	defer checkDB.Close()
	checkDB.SetMaxOpenConns(1)
	checkDB.SetMaxIdleConns(1)

	var result string
	if err := checkDB.QueryRow("PRAGMA integrity_check;").Scan(&result); err != nil {
		return fmt.Errorf("PRAGMA integrity_check: %w", err)
	}
	if !strings.EqualFold(strings.TrimSpace(result), "ok") {
		return fmt.Errorf("PRAGMA integrity_check returned %q", result)
	}
	return nil
}

func finalizeMigratedDBFile(tmpPath, dstPath string) error {
	if err := os.Chmod(tmpPath, 0o600); err != nil {
		return err
	}
	if f, err := os.Open(tmpPath); err == nil {
		_ = f.Sync()
		_ = f.Close()
	}
	if err := os.Rename(tmpPath, dstPath); err != nil {
		return err
	}
	if err := os.Chmod(dstPath, 0o600); err != nil {
		return err
	}
	if d, err := os.Open(filepath.Dir(dstPath)); err == nil {
		_ = d.Sync()
		_ = d.Close()
	}
	return nil
}

func fileExists(path string) bool {
	_, err := os.Lstat(path)
	return err == nil
}
