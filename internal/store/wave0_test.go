package store_test

import (
	"bytes"
	"errors"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/bluet/tokenbar-cli/internal/protocol"
	"github.com/bluet/tokenbar-cli/internal/store"
)

func TestProfileNameValidationAndPrecedence(t *testing.T) {
	valid := []string{"default", "work", "a", "0", "agent_01", "prod-eu-1", strings.Repeat("a", 32)}
	for _, name := range valid {
		if err := store.ValidateProfileName(name); err != nil {
			t.Errorf("ValidateProfileName(%q) unexpected error: %v", name, err)
		}
	}

	invalid := []string{
		"",
		".",
		"..",
		"../evil",
		"foo/bar",
		`foo\bar`,
		"Work",
		"-leading-dash",
		"_leading_under",
		"has space",
		"bad.dot",
		strings.Repeat("a", 33),
		"a\nb",
	}
	for _, name := range invalid {
		if err := store.ValidateProfileName(name); !errors.Is(err, store.ErrInvalidProfileName) {
			t.Errorf("ValidateProfileName(%q) = %v, want ErrInvalidProfileName", name, err)
		}
	}

	// Precedence: --profile flag > TOKENBAR_PROFILE env > "default".
	if got, err := store.ResolveProfileName("flagprof", true, "envprof"); err != nil || got != "flagprof" {
		t.Fatalf("flag precedence failed: got=(%q, %v), want flagprof", got, err)
	}
	if got, err := store.ResolveProfileName("", false, "envprof"); err != nil || got != "envprof" {
		t.Fatalf("env precedence failed: got=(%q, %v), want envprof", got, err)
	}
	if got, err := store.ResolveProfileName("", false, ""); err != nil || got != "default" {
		t.Fatalf("default precedence failed: got=(%q, %v), want default", got, err)
	}
	if _, err := store.ResolveProfileName("../escape", true, "envprof"); !errors.Is(err, store.ErrInvalidProfileName) {
		t.Fatalf("expected invalid flag profile to fail, got: %v", err)
	}

	base := filepath.Join(t.TempDir(), ".tokenbar")
	dir, err := store.ProfileDir(base, "work")
	if err != nil {
		t.Fatalf("ProfileDir: %v", err)
	}
	if dir != filepath.Join(base, "profiles", "work") {
		t.Fatalf("ProfileDir = %q, want %q", dir, filepath.Join(base, "profiles", "work"))
	}
}

func TestShortUDSSocketPathBeatsMacOS104ByteLimit(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Unix domain socket daemon is Unix-only")
	}
	// Deeply nested profile directory (>160 bytes) that would blow macOS 104-byte sun_path if socket lived inside it.
	deepProfileDir := filepath.Join(
		t.TempDir(),
		strings.Repeat("very-long-workspace-segment-", 5),
		".tokenbar",
		"profiles",
		"multi-agent-session-profile",
	)
	if len(deepProfileDir) <= 104 {
		t.Fatalf("expected deepProfileDir > 104 bytes, got %d", len(deepProfileDir))
	}

	// 1. With short XDG_RUNTIME_DIR, uses $XDG_RUNTIME_DIR/tokenbar/<sha256[:12]>.sock.
	shortXDG := "/tmp/xdg-tb-test"
	sockXDG, err := store.ProfileSocketPathWithEnv(deepProfileDir, shortXDG, 501)
	if err != nil {
		t.Fatalf("ProfileSocketPathWithEnv(short XDG): %v", err)
	}
	if !strings.HasPrefix(sockXDG, filepath.Join(shortXDG, "tokenbar")+string(os.PathSeparator)) {
		t.Fatalf("expected XDG prefix, got %q", sockXDG)
	}
	if len(sockXDG) > store.MaxUnixSocketPathBytes {
		t.Fatalf("XDG socket path too long (%d > %d): %q", len(sockXDG), store.MaxUnixSocketPathBytes, sockXDG)
	}
	if base := filepath.Base(sockXDG); len(base) != 12+len(".sock") || !strings.HasSuffix(base, ".sock") {
		t.Fatalf("expected <12-hex>.sock filename, got %q", base)
	}

	// 2. With overly long XDG_RUNTIME_DIR, falls back to /tmp/tokenbar-<uid>/<sha256[:12]>.sock.
	longXDG := "/tmp/" + strings.Repeat("x", 110)
	sockFallback, err := store.ProfileSocketPathWithEnv(deepProfileDir, longXDG, 501)
	if err != nil {
		t.Fatalf("ProfileSocketPathWithEnv(long XDG): %v", err)
	}
	if !strings.HasPrefix(sockFallback, "/tmp/tokenbar-501/") {
		t.Fatalf("expected /tmp/tokenbar-501/ fallback, got %q", sockFallback)
	}
	if len(sockFallback) >= 104 {
		t.Fatalf("fallback socket path >= 104 bytes (%d): %q", len(sockFallback), sockFallback)
	}

	// 3. With empty XDG_RUNTIME_DIR, actually bind a real Unix socket for the 180+ byte profileDir.
	realSock, err := store.ProfileSocketPathWithEnv(deepProfileDir, "", os.Geteuid())
	if err != nil {
		t.Fatalf("ProfileSocketPathWithEnv(empty XDG): %v", err)
	}
	if err := store.EnsureRuntimeSocketDir(realSock); err != nil {
		t.Fatalf("EnsureRuntimeSocketDir: %v", err)
	}
	if info, err := os.Stat(filepath.Dir(realSock)); err != nil || info.Mode().Perm() != 0o700 {
		t.Fatalf("runtime socket dir perm = %o (err=%v), want 0700", info.Mode().Perm(), err)
	}
	_ = os.Remove(realSock)
	ln, err := net.Listen("unix", realSock)
	if err != nil {
		t.Fatalf("real net.Listen(unix, %q) failed (len=%d): %v", realSock, len(realSock), err)
	}
	_ = ln.Close()
	_ = os.Remove(realSock)

	// 4. Different profile dirs produce distinct deterministic socket paths.
	otherSock, err := store.ProfileSocketPathWithEnv(deepProfileDir+"-other", "", os.Geteuid())
	if err != nil {
		t.Fatalf("other ProfileSocketPathWithEnv: %v", err)
	}
	if otherSock == realSock {
		t.Fatalf("distinct profile dirs collided on socket path %q", realSock)
	}

	// 5. EnsureRuntimeSocketDir refuses symlinked runtime directory.
	tmpRoot := t.TempDir()
	realDir := filepath.Join(tmpRoot, "real")
	_ = os.MkdirAll(realDir, 0o700)
	symDir := filepath.Join(tmpRoot, "sym")
	if err := os.Symlink(realDir, symDir); err != nil {
		t.Fatalf("Symlink: %v", err)
	}
	if err := store.EnsureRuntimeSocketDir(filepath.Join(symDir, "abc123456789.sock")); err == nil {
		t.Fatal("EnsureRuntimeSocketDir accepted symlinked directory")
	}
}

func TestAutoMigrateSingleLegacyCoreWithWALAndConcurrency(t *testing.T) {
	home := t.TempDir()
	legacyCoreDir := filepath.Join(home, ".tokenbar-core")
	legacyCreds := filepath.Join(legacyCoreDir, "credentials.json")

	wantCreds := store.Credentials{
		Origin:      "https://tokenbar.me",
		Address:     "tb-amber-fox@id.tokenbar.me",
		MasterToken: "tbk_migrate_test_000000000000000001",
	}
	if err := store.SaveCredentials(legacyCreds, wantCreds); err != nil {
		t.Fatalf("SaveCredentials legacy: %v", err)
	}

	// Populate a live WAL-mode SQLite DB in legacy ~/.tokenbar-core/state.db and leave WAL open while migrating!
	legacyStore, err := store.OpenSQLiteStore(legacyCoreDir)
	if err != nil {
		t.Fatalf("OpenSQLiteStore legacy: %v", err)
	}
	if _, err := legacyStore.PersistMessage(protocol.InboxItem{
		ID:          "msg_mig_1",
		InboxSeq:    42,
		From:        "peer@id.tokenbar.me",
		Body:        "carried across migration",
		Format:      "markdown",
		Kind:        "message",
		PostedEpoch: 1766192500,
	}); err != nil {
		t.Fatalf("PersistMessage legacy: %v", err)
	}
	defer legacyStore.Close()

	// Run 8 concurrent AutoMigrate calls under global ~/.tokenbar/.migrate.lock flock!
	const workers = 8
	var wg sync.WaitGroup
	errs := make([]error, workers)
	results := make([]*store.MigrationResult, workers)
	notices := make([]string, workers)

	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			var buf bytes.Buffer
			res, err := store.AutoMigrate(home, &buf)
			results[idx] = res
			errs[idx] = err
			notices[idx] = buf.String()
		}(i)
	}
	wg.Wait()

	migratedCount := 0
	noticeCount := 0
	for i := 0; i < workers; i++ {
		if errs[i] != nil {
			t.Fatalf("worker[%d] AutoMigrate failed: %v", i, errs[i])
		}
		if results[i] != nil && results[i].Migrated {
			migratedCount++
		}
		if strings.TrimSpace(notices[i]) != "" {
			noticeCount++
			if strings.Count(strings.TrimSpace(notices[i]), "\n") != 0 {
				t.Errorf("expected one-line stderr notice, got: %q", notices[i])
			}
		}
	}
	if migratedCount != 1 || noticeCount != 1 {
		t.Fatalf("expected exactly 1 migrating worker & 1 stderr notice, got migrated=%d notices=%d", migratedCount, noticeCount)
	}

	// Verify migrated credentials & SQLite DB permissions + contents.
	defaultDir := filepath.Join(home, ".tokenbar", "profiles", "default")
	defaultCreds := filepath.Join(defaultDir, "credentials.json")
	gotCreds, err := store.LoadCredentials(defaultCreds)
	if err != nil || gotCreds == nil || *gotCreds != wantCreds {
		t.Fatalf("migrated creds = (%+v, %v), want %+v", gotCreds, err, wantCreds)
	}
	if runtime.GOOS != "windows" {
		if st, err := os.Stat(defaultDir); err != nil || st.Mode().Perm() != 0o700 {
			t.Fatalf("default profile dir perm = %o (err=%v), want 0700", st.Mode().Perm(), err)
		}
		if st, err := os.Stat(defaultCreds); err != nil || st.Mode().Perm() != 0o600 {
			t.Fatalf("default creds perm = %o (err=%v), want 0600", st.Mode().Perm(), err)
		}
		// Legacy backup MUST remain intact at 0600.
		if st, err := os.Stat(legacyCreds); err != nil || st.Mode().Perm() != 0o600 {
			t.Fatalf("legacy backup perm = %o (err=%v), want 0600", st.Mode().Perm(), err)
		}
	}

	migratedStore, err := store.OpenSQLiteStore(defaultDir)
	if err != nil {
		t.Fatalf("OpenSQLiteStore migrated: %v", err)
	}
	defer migratedStore.Close()
	if !migratedStore.HasMessage("msg_mig_1") {
		t.Fatal("migrated SQLite store lost message msg_mig_1 from WAL!")
	}
	if runtime.GOOS != "windows" {
		if st, err := os.Stat(migratedStore.DBPath()); err != nil || st.Mode().Perm() != 0o600 {
			t.Fatalf("migrated state.db perm = %o (err=%v), want 0600", st.Mode().Perm(), err)
		}
	}
}

func TestAutoMigrateRefusesConflictingLegacyIdentities(t *testing.T) {
	home := t.TempDir()
	coreCreds := filepath.Join(home, ".tokenbar-core", "credentials.json")
	v05Creds := filepath.Join(home, ".tokenbar", "credentials.json")

	if err := store.SaveCredentials(coreCreds, store.Credentials{
		Origin:      "https://tokenbar.me",
		Address:     "alice@id.tokenbar.me",
		MasterToken: "tbk_conflict_alice_0000000000000001",
	}); err != nil {
		t.Fatalf("save core creds: %v", err)
	}
	if err := store.SaveCredentials(v05Creds, store.Credentials{
		Origin:      "https://tokenbar.me",
		Address:     "bob@id.tokenbar.me",
		MasterToken: "tbk_conflict_bob_000000000000000002",
	}); err != nil {
		t.Fatalf("save v0.5 creds: %v", err)
	}

	var stderr bytes.Buffer
	res, err := store.AutoMigrate(home, &stderr)
	if !errors.Is(err, store.ErrMigrationConflict) {
		t.Fatalf("expected ErrMigrationConflict, got res=%+v err=%v", res, err)
	}
	msg := err.Error()
	for _, want := range []string{"alice@id.tokenbar.me", "bob@id.tokenbar.me", "--profile", "profile import"} {
		if !strings.Contains(msg, want) {
			t.Errorf("conflict error missing %q:\n%s", want, msg)
		}
	}
	// Never leak master tokens in error output.
	if strings.Contains(msg, "tbk_conflict_") {
		t.Fatalf("conflict error leaked master token: %s", msg)
	}
	// profiles/default/credentials.json MUST NOT have been created.
	defaultCreds := filepath.Join(home, ".tokenbar", "profiles", "default", "credentials.json")
	if _, statErr := os.Lstat(defaultCreds); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("expected profiles/default/credentials.json to remain absent on conflict, statErr=%v", statErr)
	}
}

func TestAutoMigrateV05SingleIdentityAndSameAddressDedup(t *testing.T) {
	// 1. Single v0.5 ~/.tokenbar/credentials.json migrates cleanly.
	home1 := t.TempDir()
	v05Path := filepath.Join(home1, ".tokenbar", "credentials.json")
	want := store.Credentials{
		Origin:      "https://tokenbar.me",
		Address:     "v05-agent@id.tokenbar.me",
		MasterToken: "tbk_v05_only_0000000000000000000001",
	}
	if err := store.SaveCredentials(v05Path, want); err != nil {
		t.Fatalf("save v0.5 creds: %v", err)
	}
	var stderr1 bytes.Buffer
	res1, err := store.AutoMigrate(home1, &stderr1)
	if err != nil || res1 == nil || !res1.Migrated {
		t.Fatalf("v0.5 AutoMigrate failed: res=%+v err=%v", res1, err)
	}
	if got, err := store.LoadCredentials(filepath.Join(home1, ".tokenbar", "profiles", "default", "credentials.json")); err != nil || got == nil || *got != want {
		t.Fatalf("migrated v0.5 creds = (%+v, %v), want %+v", got, err, want)
	}

	// 2. Two legacy files holding the SAME address migrate cleanly without conflict.
	home2 := t.TempDir()
	_ = store.SaveCredentials(filepath.Join(home2, ".tokenbar-core", "credentials.json"), want)
	_ = store.SaveCredentials(filepath.Join(home2, ".tokenbar", "credentials.json"), want)
	var stderr2 bytes.Buffer
	res2, err := store.AutoMigrate(home2, &stderr2)
	if err != nil || res2 == nil || !res2.Migrated {
		t.Fatalf("same-address AutoMigrate failed: res=%+v err=%v", res2, err)
	}
}

func TestProfileSocketPathRelativeXDGAndSymlinkNormalization(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Unix domain socket daemon is Unix-only")
	}
	// 1. Relative XDG_RUNTIME_DIR MUST be ignored and fall back to /tmp/tokenbar-<uid>/...
	profDir := filepath.Join(t.TempDir(), "profiles", "work")
	for _, relXDG := range []string{"relative/runtime", "./run", "../run"} {
		sock, err := store.ProfileSocketPathWithEnv(profDir, relXDG, 501)
		if err != nil {
			t.Fatalf("ProfileSocketPathWithEnv(%q): %v", relXDG, err)
		}
		if !strings.HasPrefix(sock, "/tmp/tokenbar-501/") {
			t.Fatalf("relative XDG_RUNTIME_DIR %q was not ignored: got %q", relXDG, sock)
		}
	}

	// 2. Symlinked profileDir vs real profileDir produce identical socket hashes (both existing and non-existing leaf).
	root := t.TempDir()
	realBase := filepath.Join(root, "real-base")
	if err := os.MkdirAll(filepath.Join(realBase, "existing"), 0o700); err != nil {
		t.Fatalf("MkdirAll: %v", err)
	}
	symBase := filepath.Join(root, "sym-base")
	if err := os.Symlink(realBase, symBase); err != nil {
		t.Fatalf("Symlink: %v", err)
	}

	sRealExist, err := store.ProfileSocketPathWithEnv(filepath.Join(realBase, "existing"), "", 501)
	if err != nil {
		t.Fatalf("real existing: %v", err)
	}
	sSymExist, err := store.ProfileSocketPathWithEnv(filepath.Join(symBase, "existing"), "", 501)
	if err != nil {
		t.Fatalf("sym existing: %v", err)
	}
	if sRealExist != sSymExist {
		t.Fatalf("existing symlink mismatch: real=%q sym=%q", sRealExist, sSymExist)
	}

	sRealFuture, err := store.ProfileSocketPathWithEnv(filepath.Join(realBase, "future", "profile"), "", 501)
	if err != nil {
		t.Fatalf("real future: %v", err)
	}
	sSymFuture, err := store.ProfileSocketPathWithEnv(filepath.Join(symBase, "future", "profile"), "", 501)
	if err != nil {
		t.Fatalf("sym future: %v", err)
	}
	if sRealFuture != sSymFuture {
		t.Fatalf("non-existing leaf symlink mismatch: real=%q sym=%q", sRealFuture, sSymFuture)
	}
}

func TestAutoMigrateBarOriginUpgradeAndNewestMtimeTokenWins(t *testing.T) {
	// 1. Legacy Origin=DefaultAPIOrigin && BarOrigin=DefaultBarOrigin clears BarOrigin to "" (ADR-001 upgrade).
	home := t.TempDir()
	legacyPath := filepath.Join(home, ".tokenbar-core", "credentials.json")
	if err := store.SaveCredentials(legacyPath, store.Credentials{
		Origin:      protocol.DefaultAPIOrigin,
		BarOrigin:   protocol.DefaultBarOrigin,
		Address:     "legacy-upgrade@id.tokenbar.me",
		MasterToken: "tbk_legacy_bar_upgrade_00000000001",
	}); err != nil {
		t.Fatalf("SaveCredentials: %v", err)
	}
	var stderr bytes.Buffer
	res, err := store.AutoMigrate(home, &stderr)
	if err != nil || res == nil || !res.Migrated {
		t.Fatalf("AutoMigrate legacy bar upgrade failed: res=%+v err=%v", res, err)
	}
	got, err := store.LoadCredentials(filepath.Join(home, ".tokenbar", "profiles", "default", "credentials.json"))
	if err != nil || got == nil {
		t.Fatalf("LoadCredentials migrated: (%+v, %v)", got, err)
	}
	if got.Origin != protocol.DefaultAPIOrigin || got.BarOrigin != "" {
		t.Fatalf("expected migrated BarOrigin cleared to \"\" for ADR-001 upgrade, got %+v", got)
	}

	// 2. Older ~/.tokenbar-core (with state.db + old token) vs newer ~/.tokenbar (no state.db + rotated token):
	// MUST pick rotated token by newest mtime (NOT let older hasDB override!) AND still migrate state.db!
	home2 := t.TempDir()
	oldCoreDir := filepath.Join(home2, ".tokenbar-core")
	oldCoreCreds := filepath.Join(oldCoreDir, "credentials.json")
	newV05Creds := filepath.Join(home2, ".tokenbar", "credentials.json")
	if err := store.SaveCredentials(oldCoreCreds, store.Credentials{
		Origin:      protocol.DefaultAPIOrigin,
		BarOrigin:   protocol.DefaultBarOrigin,
		Address:     "rotated@id.tokenbar.me",
		MasterToken: "tbk_old_revoked_000000000000000001",
	}); err != nil {
		t.Fatalf("save old core creds: %v", err)
	}
	oldDB, err := store.OpenSQLiteStore(oldCoreDir)
	if err != nil {
		t.Fatalf("OpenSQLiteStore old core: %v", err)
	}
	_, _ = oldDB.PersistMessage(protocol.InboxItem{
		ID: "msg_preserved_db", InboxSeq: 3, From: "peer@id.tokenbar.me", Body: "keep db",
		Format: "text", Kind: "message", PostedEpoch: 1766192500,
	})
	_ = oldDB.Close()

	if err := store.SaveCredentials(newV05Creds, store.Credentials{
		Origin:      protocol.DefaultAPIOrigin,
		Address:     "rotated@id.tokenbar.me",
		MasterToken: "tbk_rotated_live_00000000000000002",
	}); err != nil {
		t.Fatalf("save new v0.5 creds: %v", err)
	}
	// Make oldCoreCreds explicitly older than newV05Creds.
	older := time.Now().Add(-2 * time.Hour)
	newer := time.Now().Add(-1 * time.Minute)
	if err := os.Chtimes(oldCoreCreds, older, older); err != nil {
		t.Fatalf("Chtimes old: %v", err)
	}
	if err := os.Chtimes(newV05Creds, newer, newer); err != nil {
		t.Fatalf("Chtimes new: %v", err)
	}

	var stderr2 bytes.Buffer
	res2, err := store.AutoMigrate(home2, &stderr2)
	if err != nil || res2 == nil || !res2.Migrated || !res2.DBMigrated {
		t.Fatalf("AutoMigrate rotated token failed: res=%+v err=%v", res2, err)
	}
	got2, err := store.LoadCredentials(filepath.Join(home2, ".tokenbar", "profiles", "default", "credentials.json"))
	if err != nil || got2 == nil {
		t.Fatalf("LoadCredentials rotated: (%+v, %v)", got2, err)
	}
	if got2.MasterToken != "tbk_rotated_live_00000000000000002" {
		t.Fatalf("older hasDB overrode rotated master_token! got=%q", got2.MasterToken)
	}
	st2, err := store.OpenSQLiteStore(filepath.Join(home2, ".tokenbar", "profiles", "default"))
	if err != nil {
		t.Fatalf("OpenSQLiteStore rotated: %v", err)
	}
	defer st2.Close()
	if !st2.HasMessage("msg_preserved_db") {
		t.Fatal("expected state.db from older dir to still be preserved alongside newer credentials")
	}

	// 3. Equal mtime with same address and DIFFERENT master_tokens MUST refuse with ErrMigrationConflict (never guess or leak token).
	home3 := t.TempDir()
	c1 := filepath.Join(home3, ".tokenbar-core", "credentials.json")
	c2 := filepath.Join(home3, ".tokenbar", "credentials.json")
	_ = store.SaveCredentials(c1, store.Credentials{
		Origin: protocol.DefaultAPIOrigin, Address: "tie@id.tokenbar.me", MasterToken: "tbk_tie_token_one_000000000000001",
	})
	_ = store.SaveCredentials(c2, store.Credentials{
		Origin: protocol.DefaultAPIOrigin, Address: "tie@id.tokenbar.me", MasterToken: "tbk_tie_token_two_000000000000002",
	})
	sameTime := time.Now().Add(-10 * time.Minute).Truncate(time.Second)
	_ = os.Chtimes(c1, sameTime, sameTime)
	_ = os.Chtimes(c2, sameTime, sameTime)

	var stderr3 bytes.Buffer
	if _, err := store.AutoMigrate(home3, &stderr3); !errors.Is(err, store.ErrMigrationConflict) {
		t.Fatalf("expected ErrMigrationConflict on tied mtime with differing master_tokens, got: %v", err)
	} else if strings.Contains(err.Error(), "tbk_tie_") {
		t.Fatalf("tied-mtime conflict error leaked master token: %s", err.Error())
	}
}
