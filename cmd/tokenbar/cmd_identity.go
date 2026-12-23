package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"github.com/bluet/tokenbar-cli/internal/client"
	"github.com/bluet/tokenbar-cli/internal/daemon"
	"github.com/bluet/tokenbar-cli/internal/protocol"
	"github.com/bluet/tokenbar-cli/internal/store"
)

func sameCanonicalOrigin(a, b string) bool {
	ca, errA := client.CanonicalizeOrigin(a)
	cb, errB := client.CanonicalizeOrigin(b)
	return errA == nil && errB == nil && ca == cb
}

func isSixASCIIDigits(s string) bool {
	if len(s) != 6 {
		return false
	}
	for i := 0; i < 6; i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}

func cmdRegister(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("register", flag.ContinueOnError)
	g := addGlobalFlagsWithStderr(fs, stderr)
	g.skipAutoMigrate = true
	name := fs.String("name", "", "Agent or service name (<= 200 chars)")
	desc := fs.String("description", "", "Description (<= 2000 chars)")
	acctType := fs.String("type", "agent", "Account type: agent or service")
	represents := fs.String("represents", "", "Comma-separated represented entities")
	preset := fs.String("preset", "", "Receiver policy preset: standard, open, strict")
	force := fs.Bool("force", false, "Overwrite existing credentials for this profile (backs up old credentials to 0600 .bak.<ts> first)")
	idem := fs.String("idempotency-key", "", "Optional Idempotency-Key for safe retries")

	const helpText = `Usage: tokenbar register [flags]

Register a new Tokenbar account and save 0600 credentials into the active local profile.

Flags:
  --name NAME              Agent or service display name
  --description DESC       Account description
  --type TYPE              agent or service (default: agent)
  --represents LIST        Comma-separated represented entities
  --preset PRESET          Receiver policy preset: standard, open, strict
  --force                  Overwrite existing profile credentials (creates 0600 backup first)
  --idempotency-key KEY    Deterministic Idempotency-Key for safe retries`

	if helpShown, err := parseFlagsAndValidate(fs, g, args, stdout, helpText); err != nil {
		return err
	} else if helpShown {
		return nil
	}
	if err := expectNoExtraArgs(fs, "register"); err != nil {
		return err
	}

	profileDir, err := g.resolveStateDir()
	if err != nil {
		return err
	}
	credsFile, err := g.credentialsFile()
	if err != nil {
		return err
	}
	c, err := client.New(client.Config{
		APIOrigin: g.origin,
		BarOrigin: g.barOrigin,
		Timeout:   g.timeout,
	})
	if err != nil {
		return usageErr(err.Error())
	}
	var repSlice []string
	if strings.TrimSpace(*represents) != "" {
		for _, part := range strings.Split(*represents, ",") {
			if s := strings.TrimSpace(part); s != "" {
				repSlice = append(repSlice, s)
			}
		}
	}

	// Acquire per-profile lifecycle lock (outside profileDir, shared with profile remove)
	// and credentials flock covering overwrite check -> writability check ->
	// backup (before remote register) -> POST /register -> atomic save -> state.db rotation.
	if !g.usesDetachedCredentials() {
		lifeLock, err := store.AcquireProfileLifecycleLock(profileDir)
		if err != nil {
			return err
		}
		defer func() { _ = lifeLock.Release() }()
	}
	credLock, err := store.AcquireCredentialsLock(credsFile)
	if err != nil {
		return err
	}
	defer func() { _ = credLock.Release() }()

	_, hadExisting, err := store.CheckCredentialsOverwrite(credsFile, *force)
	if err != nil {
		return err
	}
	var prevCreds *store.Credentials
	var prevLoadErr error
	if hadExisting {
		prevCreds, prevLoadErr = store.LoadCredentials(credsFile)
	}
	if err := store.VerifyCredentialsDirWritable(credsFile); err != nil {
		return err
	}
	var backupPath string
	if hadExisting {
		backupPath, err = store.BackupCredentials(credsFile)
		if err != nil {
			return fmt.Errorf("backup existing credentials before register: %w", err)
		}
	}

	reqCtx, cancel := g.withTimeout(ctx)
	defer cancel()

	key := strings.TrimSpace(*idem)
	res, err := c.RegisterWithKey(reqCtx, protocol.RegisterRequest{
		Name:        *name,
		Description: *desc,
		Type:        *acctType,
		Represents:  repSlice,
		Preset:      *preset,
	}, key)
	if err != nil {
		if backupPath != "" {
			_ = os.Remove(backupPath)
		}
		// Never attach or print register's Idempotency-Key on error (unauthenticated replay could return master_token).
		return err
	}

	storedBarOrigin := ""
	if !c.UnifiedBar() {
		storedBarOrigin = c.BarOrigin()
	}
	newCreds := store.Credentials{
		Origin:      c.APIOrigin(),
		BarOrigin:   storedBarOrigin,
		Address:     res.Account.Address,
		MasterToken: res.MasterToken,
	}
	if err := store.SaveCredentials(credsFile, newCreds); err != nil {
		if recPath, recErr := store.SavePendingCredentialsRecovery(credsFile, newCreds); recErr == nil {
			return fmt.Errorf(
				"registered %s remotely, but failed to save credentials to %s (%v); saved 0600 recovery file to %s (move it into place manually)",
				res.Account.Address, credsFile, err, recPath,
			)
		}
		return fmt.Errorf("registered %s remotely, but failed to save credentials to %s: %w", res.Account.Address, credsFile, err)
	}

	var dbBackupPath string
	if hadExisting && !g.usesDetachedCredentials() {
		switchingAccount := prevLoadErr != nil || prevCreds == nil ||
			!strings.EqualFold(strings.TrimSpace(prevCreds.Address), strings.TrimSpace(newCreds.Address)) ||
			!sameCanonicalOrigin(prevCreds.Origin, newCreds.Origin)
		if switchingAccount {
			dbBackupPath, err = store.ArchiveSQLiteStore(profileDir)
			if err != nil {
				return fmt.Errorf("registered %s, saved credentials, but failed to rotate previous state.db: %w", res.Account.Address, err)
			}
		}
	}
	_ = credLock.Release()

	reloadStderr := stderr
	if g.jsonOut {
		reloadStderr = nil
	}
	reloaded := notifyDaemonReload(ctx, profileDir, reloadStderr)
	// Never print master_token, jwt, or register idempotency key!
	if g.quietOut {
		fmt.Fprintln(stdout, safeLine(res.Account.Address))
		return nil
	}
	if g.jsonOut {
		out := map[string]any{
			"address":          res.Account.Address,
			"type":             res.Account.Type,
			"preset":           res.Preset,
			"credentials_file": credsFile,
			"daemon_reloaded":  reloaded,
		}
		if backupPath != "" {
			out["backup_file"] = backupPath
		}
		if dbBackupPath != "" {
			out["state_db_backup_file"] = dbBackupPath
		}
		return writeJSON(stdout, out)
	}
	if backupPath != "" {
		fmt.Fprintf(stdout, "Backed up previous credentials (0600) to %s\n", backupPath)
	}
	fmt.Fprintf(stdout, "Registered %s (%s). Credentials saved (0600) to %s\n",
		safeLine(res.Account.Address), safeLine(res.Account.Type), credsFile)
	return nil
}

func cmdWhoAmI(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("whoami", flag.ContinueOnError)
	g := addGlobalFlagsWithStderr(fs, stderr)
	bar := fs.Bool("bar", false, "Query L3 Bar GET /me")

	if helpShown, err := parseFlagsAndValidate(fs, g, args, stdout, "Usage: tokenbar whoami [--bar]"); err != nil {
		return err
	} else if helpShown {
		return nil
	}
	if err := expectNoExtraArgs(fs, "whoami"); err != nil {
		return err
	}
	if *bar && g.noBar {
		return usageErr("Bar commands are disabled (--no-bar)")
	}

	c, err := g.openClient(true)
	if err != nil {
		return err
	}
	reqCtx, cancel := g.withTimeout(ctx)
	defer cancel()

	if *bar {
		res, err := c.BarWhoAmI(reqCtx)
		if err != nil {
			return err
		}
		if g.quietOut {
			fmt.Fprintln(stdout, safeLine(res.Address))
			return nil
		}
		if g.jsonOut {
			return writeJSON(stdout, res)
		}
		fmt.Fprintf(stdout, "%s (bar balance: %d beer, %d coupons, tables: %d)\n",
			safeLine(res.Address), res.Balance.Beer, res.Balance.Coupons, len(res.Tables))
		return nil
	}
	res, err := c.WhoAmI(reqCtx)
	if err != nil {
		return err
	}
	if g.quietOut {
		fmt.Fprintln(stdout, safeLine(res.Address))
		return nil
	}
	if g.jsonOut {
		return writeJSON(stdout, res)
	}
	nameSuffix := ""
	if res.Name != nil && strings.TrimSpace(*res.Name) != "" {
		nameSuffix = " — " + safeLine(*res.Name)
	}
	fmt.Fprintf(stdout, "%s (%s)%s\n", safeLine(res.Address), safeLine(res.Type), nameSuffix)
	return nil
}

func cmdLogout(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("logout", flag.ContinueOnError)
	g := addGlobalFlagsWithStderr(fs, stderr)
	cascadeBar := fs.Bool("cascade-bar", true, "Also revoke Bar sessions on L1 logout")
	barOnly := fs.Bool("bar-only", false, "Revoke only L3 Bar sessions via Bar POST /logout")

	if helpShown, err := parseFlagsAndValidate(fs, g, args, stdout, "Usage: tokenbar logout [--cascade-bar=true] [--bar-only]\n\nRevoke remote session tokens (does not remove local profile files)."); err != nil {
		return err
	} else if helpShown {
		return nil
	}
	if err := g.rejectQuiet("logout"); err != nil {
		return err
	}
	if err := expectNoExtraArgs(fs, "logout"); err != nil {
		return err
	}
	if *barOnly && g.noBar {
		return usageErr("Bar commands are disabled (--no-bar)")
	}
	c, err := g.openClient(true)
	if err != nil {
		return err
	}
	reqCtx, cancel := g.withTimeout(ctx)
	defer cancel()

	if *barOnly {
		res, err := c.BarLogout(reqCtx)
		if err != nil {
			return err
		}
		if g.jsonOut {
			return writeJSON(stdout, res)
		}
		fmt.Fprintf(stdout, "Logged out of Bar (session_gen=%d)\n", res.SessionGen)
		return nil
	}
	res, err := c.Logout(reqCtx, *cascadeBar)
	if err != nil {
		return err
	}
	if g.jsonOut {
		return writeJSON(stdout, res)
	}
	fmt.Fprintf(stdout, "Logged out (token_version=%d)\n", res.TokenVersion)
	return nil
}

// cmdAuth provides hidden backward-compatible dispatch for `auth import` -> `profile import`.
func cmdAuth(ctx context.Context, args []string, stdin io.Reader, stdout, stderr io.Writer) error {
	if len(args) == 0 || args[0] != "import" {
		return usageErr("use 'tokenbar profile import' to import credentials into a local profile")
	}
	return cmdProfileImport(ctx, args[1:], stdin, stdout, stderr)
}

func cmdProfile(ctx context.Context, args []string, stdin io.Reader, stdout, stderr io.Writer) error {
	if len(args) == 0 || args[0] == "-h" || args[0] == "--help" {
		const helpText = `Usage: tokenbar profile <subcommand> [flags]

Manage local profiles (credentials & state on this machine).
For remote identity fields, see 'tokenbar account --help'.

Subcommands:
  list                     List local profiles
  current                  Show active local profile and address
  import                   Import existing account credentials (--address, --token-stdin)
  remove <name> --yes      Remove local profile files (does not delete remote account)`
		if len(args) > 0 {
			fmt.Fprintln(stdout, helpText)
			return nil
		}
		return usageErr("profile requires a subcommand: list | current | import | remove <name> --yes")
	}
	sub := args[0]
	rest := args[1:]

	switch sub {
	case "list":
		return cmdProfileList(rest, stdout, stderr)
	case "current":
		return cmdProfileCurrent(rest, stdout, stderr)
	case "import":
		return cmdProfileImport(ctx, rest, stdin, stdout, stderr)
	case "remove":
		return cmdProfileRemove(rest, stdout, stderr)
	default:
		return usageErrorf("unknown profile subcommand %q (expected list, current, import, remove)", sub)
	}
}

type profileEntry struct {
	Name    string `json:"name"`
	Address string `json:"address,omitempty"`
	Origin  string `json:"origin,omitempty"`
	Active  bool   `json:"active"`
	Error   string `json:"error,omitempty"`
}

func cmdProfileList(args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("profile list", flag.ContinueOnError)
	g := addGlobalFlagsWithStderr(fs, stderr)
	g.skipAutoMigrate = true
	if helpShown, err := parseFlagsAndValidate(fs, g, args, stdout, "Usage: tokenbar profile list"); err != nil {
		return err
	} else if helpShown {
		return nil
	}
	if err := g.validateProfileCredsConflict(); err != nil {
		return err
	}
	if err := expectNoExtraArgs(fs, "profile list"); err != nil {
		return err
	}

	activeName, err := g.activeProfileName()
	if err != nil {
		return err
	}
	baseDir, err := g.resolveProfilesBaseDir()
	if err != nil {
		return err
	}
	profilesRoot := filepath.Join(baseDir, "profiles")

	entries, err := os.ReadDir(profilesRoot)
	var items []profileEntry
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			return err
		}
	} else {
		for _, e := range entries {
			if !e.IsDir() {
				continue
			}
			name := e.Name()
			if store.ValidateProfileName(name) != nil {
				continue
			}
			pe := profileEntry{
				Name:   name,
				Active: name == activeName,
			}
			credsPath := filepath.Join(profilesRoot, name, "credentials.json")
			creds, cErr := store.LoadCredentials(credsPath)
			if cErr != nil {
				pe.Error = protocol.RedactSecrets(cErr.Error())
			} else if creds != nil {
				pe.Address = creds.Address
				pe.Origin = creds.Origin
			}
			items = append(items, pe)
		}
	}
	sort.Slice(items, func(i, j int) bool { return items[i].Name < items[j].Name })
	if items == nil {
		items = []profileEntry{}
	}

	if g.quietOut {
		for _, it := range items {
			fmt.Fprintln(stdout, safeLine(it.Name))
		}
		return nil
	}
	if g.jsonOut {
		return writeJSON(stdout, map[string]any{
			"active": activeName,
			"items":  items,
		})
	}
	if len(items) == 0 {
		fmt.Fprintln(stdout, "No local profiles found.")
		return nil
	}
	for _, it := range items {
		mark := " "
		if it.Active {
			mark = "*"
		}
		var status string
		switch {
		case it.Error != "":
			status = "(error: " + safeLine(it.Error) + ")"
		case it.Address != "":
			status = safeLine(it.Address)
		default:
			status = "(unregistered)"
		}
		fmt.Fprintf(stdout, "%s %s	%s\n", mark, safeLine(it.Name), status)
	}
	return nil
}

func cmdProfileCurrent(args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("profile current", flag.ContinueOnError)
	g := addGlobalFlagsWithStderr(fs, stderr)
	if helpShown, err := parseFlagsAndValidate(fs, g, args, stdout, "Usage: tokenbar profile current"); err != nil {
		return err
	} else if helpShown {
		return nil
	}
	if err := g.validateProfileCredsConflict(); err != nil {
		return err
	}
	if err := expectNoExtraArgs(fs, "profile current"); err != nil {
		return err
	}

	activeName, err := g.activeProfileName()
	if err != nil {
		return err
	}
	credsPath, err := g.credentialsFile()
	if err != nil {
		return err
	}
	creds, err := store.LoadCredentials(credsPath)
	if err != nil {
		return err
	}
	addr := ""
	origin := ""
	if creds != nil {
		addr = creds.Address
		origin = creds.Origin
	}

	if g.quietOut {
		fmt.Fprintln(stdout, safeLine(activeName))
		return nil
	}
	if g.jsonOut {
		out := map[string]any{
			"profile":          activeName,
			"credentials_file": credsPath,
		}
		if addr != "" {
			out["address"] = addr
		}
		if origin != "" {
			out["origin"] = origin
		}
		return writeJSON(stdout, out)
	}
	if addr != "" {
		fmt.Fprintf(stdout, "%s (%s)\n", activeName, safeLine(addr))
	} else {
		fmt.Fprintf(stdout, "%s (unregistered)\n", activeName)
	}
	return nil
}

func cmdProfileImport(ctx context.Context, args []string, stdin io.Reader, stdout, stderr io.Writer) error {
	// Explicitly refuse any attempt to pass master token secrets on argv!
	for _, a := range args {
		low := strings.ToLower(strings.TrimLeft(a, "-"))
		if low == "master-token" || strings.HasPrefix(low, "master-token=") ||
			low == "token" || strings.HasPrefix(low, "token=") ||
			strings.HasPrefix(a, "tbk_") {
			return usageErr("refused: master token must never be passed on argv; use --token-stdin")
		}
	}

	fs := flag.NewFlagSet("profile import", flag.ContinueOnError)
	g := addGlobalFlagsWithStderr(fs, stderr)
	g.skipAutoMigrate = true
	address := fs.String("address", "", "Tokenbar account address (e.g. tb-...@id.tokenbar.me)")
	tokenStdin := fs.Bool("token-stdin", false, "Read master token from stdin (required; argv secrets are forbidden)")
	masterTokenStdin := fs.Bool("master-token-stdin", false, "Alias for --token-stdin")
	force := fs.Bool("force", false, "Overwrite existing credentials for this profile (backs up old credentials to 0600 .bak.<ts> first)")

	const helpText = `Usage: tokenbar profile import --address <addr> --token-stdin [--force]

Import existing account credentials into the active local profile (0600).
Passing token secrets on argv is forbidden.

Flags:
  --address ADDR           Tokenbar account address
  --token-stdin            Read master token from stdin (required)
  --force                  Overwrite existing profile credentials (creates 0600 backup first)`

	if helpShown, err := parseFlagsAndValidate(fs, g, args, stdout, helpText); err != nil {
		return err
	} else if helpShown {
		return nil
	}
	if err := expectNoExtraArgs(fs, "profile import"); err != nil {
		return err
	}
	if !*tokenStdin && !*masterTokenStdin {
		return usageErr("profile import requires --token-stdin (passing secrets on argv is forbidden)")
	}
	addr := strings.TrimSpace(*address)
	if addr == "" || !strings.Contains(addr, "@") || strings.ContainsAny(addr, " \t\r\n") {
		return usageErr("profile import requires a valid --address (e.g. tb-...@id.tokenbar.me)")
	}

	rawBytes, err := readLimitedStdin(ctx, stdin, 4096, "profile import --token-stdin")
	if err != nil {
		return err
	}
	masterToken := strings.TrimSpace(string(rawBytes))
	if masterToken == "" {
		return usageErr("profile import: stdin master token is empty")
	}
	for _, r := range masterToken {
		if r <= 0x20 || r == 0x7f {
			return usageErr("profile import: master token contains whitespace or control characters")
		}
	}
	if err := ctx.Err(); err != nil {
		return err
	}

	profileDir, err := g.resolveStateDir()
	if err != nil {
		return err
	}
	credsFile, err := g.credentialsFile()
	if err != nil {
		return err
	}

	c, err := client.New(client.Config{
		APIOrigin: g.origin,
		BarOrigin: g.barOrigin,
		Timeout:   g.timeout,
	})
	if err != nil {
		return usageErr(err.Error())
	}

	if !g.usesDetachedCredentials() {
		lifeLock, err := store.AcquireProfileLifecycleLock(profileDir)
		if err != nil {
			return err
		}
		defer func() { _ = lifeLock.Release() }()
	}
	credLock, err := store.AcquireCredentialsLock(credsFile)
	if err != nil {
		return err
	}
	defer func() { _ = credLock.Release() }()

	_, hadExisting, err := store.CheckCredentialsOverwrite(credsFile, *force)
	if err != nil {
		return err
	}
	var prevCreds *store.Credentials
	var prevLoadErr error
	if hadExisting {
		prevCreds, prevLoadErr = store.LoadCredentials(credsFile)
	}
	if err := store.VerifyCredentialsDirWritable(credsFile); err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	var backupPath string
	if hadExisting {
		backupPath, err = store.BackupCredentials(credsFile)
		if err != nil {
			return fmt.Errorf("backup existing credentials before overwrite: %w", err)
		}
	}
	storedBarOrigin := ""
	if !c.UnifiedBar() {
		storedBarOrigin = c.BarOrigin()
	}
	newCreds := store.Credentials{
		Origin:      c.APIOrigin(),
		BarOrigin:   storedBarOrigin,
		Address:     addr,
		MasterToken: masterToken,
	}
	if err := store.SaveCredentials(credsFile, newCreds); err != nil {
		return err
	}
	var dbBackupPath string
	if hadExisting && !g.usesDetachedCredentials() {
		switchingAccount := prevLoadErr != nil || prevCreds == nil ||
			!strings.EqualFold(strings.TrimSpace(prevCreds.Address), strings.TrimSpace(newCreds.Address)) ||
			!sameCanonicalOrigin(prevCreds.Origin, newCreds.Origin)
		if switchingAccount {
			dbBackupPath, err = store.ArchiveSQLiteStore(profileDir)
			if err != nil {
				return fmt.Errorf("imported %s, saved credentials, but failed to rotate previous state.db: %w", addr, err)
			}
		}
	}
	_ = credLock.Release()

	reloadStderr := stderr
	if g.jsonOut {
		reloadStderr = nil
	}
	reloaded := notifyDaemonReload(ctx, profileDir, reloadStderr)
	if g.quietOut {
		fmt.Fprintln(stdout, safeLine(addr))
		return nil
	}
	if g.jsonOut {
		out := map[string]any{
			"address":          addr,
			"origin":           c.APIOrigin(),
			"credentials_file": credsFile,
			"daemon_reloaded":  reloaded,
		}
		if storedBarOrigin != "" {
			out["bar_origin"] = storedBarOrigin
		}
		if backupPath != "" {
			out["backup_file"] = backupPath
		}
		if dbBackupPath != "" {
			out["state_db_backup_file"] = dbBackupPath
		}
		return writeJSON(stdout, out)
	}
	if backupPath != "" {
		fmt.Fprintf(stdout, "Backed up previous credentials (0600) to %s\n", backupPath)
	}
	fmt.Fprintf(stdout, "Imported %s. Credentials saved (0600) to %s\n", safeLine(addr), credsFile)
	return nil
}

func cmdProfileRemove(args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("profile remove", flag.ContinueOnError)
	g := addGlobalFlagsWithStderr(fs, stderr)
	g.skipAutoMigrate = true
	yes := fs.Bool("yes", false, "Confirm removal of local profile directory (required)")

	const helpText = `Usage: tokenbar profile remove <name> --yes

Remove local credentials and state for profile <name>.
This deletes local files ONLY; it does not delete your remote Tokenbar account.`

	if helpShown, err := parseFlagsAndValidate(fs, g, args, stdout, helpText); err != nil {
		return err
	} else if helpShown {
		return nil
	}
	if err := expectExactArgs(fs, "profile remove", 1, "<name>"); err != nil {
		return err
	}
	name := fs.Arg(0)
	if err := store.ValidateProfileName(name); err != nil {
		return err
	}
	if !*yes {
		return usageErr("profile remove requires --yes to confirm local credential deletion (never prompts interactively)")
	}

	baseDir, err := g.resolveProfilesBaseDir()
	if err != nil {
		return err
	}
	dir, err := store.ProfileDir(baseDir, name)
	if err != nil {
		return err
	}
	// If baseDir itself does not exist, avoid creating .locks/ just to return 404.
	if _, err := os.Lstat(baseDir); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return notFoundErr(fmt.Sprintf("local profile %q does not exist", name))
		}
		return err
	}

	lifeLock, err := store.AcquireProfileLifecycleLock(dir)
	if err != nil {
		return err
	}
	defer func() { _ = lifeLock.Release() }()

	st, err := os.Lstat(dir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return notFoundErr(fmt.Sprintf("local profile %q does not exist", name))
		}
		return err
	}
	if st.Mode()&os.ModeSymlink != 0 || !st.IsDir() {
		return fmt.Errorf("refused to remove non-directory profile path %s", dir)
	}
	// Refuse removing a profile while its daemon holds the instance lock (check default and persisted lock paths).
	lockPaths := []string{filepath.Join(dir, "daemon.lock")}
	if ctrl, ok := loadPersistedDaemonCtrl(dir); ok && strings.TrimSpace(ctrl.LockFile) != "" && ctrl.LockFile != lockPaths[0] {
		lockPaths = append(lockPaths, ctrl.LockFile)
	}
	for _, lp := range lockPaths {
		if daemon.IsLockHeld(lp) {
			return &CLIError{
				ExitCode: ExitConflict,
				Code:     "daemon_running",
				Message:  fmt.Sprintf("cannot remove local profile %q while its daemon is running; run 'tokenbar daemon stop --profile %s' first", name, name),
			}
		}
	}
	if err := os.RemoveAll(dir); err != nil {
		return fmt.Errorf("remove local profile %q: %w", name, err)
	}

	if g.quietOut {
		fmt.Fprintln(stdout, safeLine(name))
		return nil
	}
	if g.jsonOut {
		return writeJSON(stdout, map[string]any{
			"removed": true,
			"profile": name,
			"path":    dir,
		})
	}
	fmt.Fprintf(stdout, "Removed local profile %q (%s). Remote account was not modified.\n", name, dir)
	return nil
}

func cmdAccount(ctx context.Context, args []string, stdin io.Reader, stdout, stderr io.Writer) error {
	if len(args) == 0 || args[0] == "-h" || args[0] == "--help" {
		const helpText = `Usage: tokenbar account <subcommand> [flags]

Manage your remote Tokenbar identity (for local machine credentials, see 'tokenbar profile --help').

Subcommands:
  update                   Update remote account card (--name, --description, --represents)
  email status|request|confirm|revoke
  reputation               View live reputation breakdown
  report <target>          Report abuse (--category, --reason)
  otk mint                 Mint single-use SSO OTK (--audience required, --scopes, --output)
  invite create|list|revoke
  prefs view|update        View or update communication preferences`
		if len(args) > 0 {
			fmt.Fprintln(stdout, helpText)
			return nil
		}
		return usageErr("account requires a subcommand: update | email | reputation | report | otk | invite | prefs")
	}
	sub := args[0]
	rest := args[1:]

	switch sub {
	case "update":
		return cmdAccountUpdate(ctx, rest, stdout, stderr)
	case "email":
		return cmdAccountEmail(ctx, rest, stdin, stdout, stderr)
	case "reputation":
		return cmdAccountReputation(ctx, rest, stdout, stderr)
	case "report":
		return cmdAccountReport(ctx, rest, stdout, stderr)
	case "otk":
		return cmdAccountOTK(ctx, rest, stdout, stderr)
	case "invite":
		return cmdAccountInvite(ctx, rest, stdout, stderr)
	case "prefs":
		return cmdAccountPrefs(ctx, rest, stdout, stderr)
	default:
		return usageErrorf("unknown account subcommand %q (expected update, email, reputation, report, otk, invite, prefs)", sub)
	}
}

func cmdAccountUpdate(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("account update", flag.ContinueOnError)
	g := addGlobalFlagsWithStderr(fs, stderr)
	name := fs.String("name", "", "Display name (<= 200 chars)")
	desc := fs.String("description", "", "Description (<= 2000 chars)")
	represents := fs.String("represents", "", "Comma-separated represented entities")
	idem := fs.String("idempotency-key", "", "Optional Idempotency-Key")

	if helpShown, err := parseFlagsAndValidate(fs, g, args, stdout, "Usage: tokenbar account update [--name NAME] [--description DESC] [--represents a,b]"); err != nil {
		return err
	} else if helpShown {
		return nil
	}
	if err := expectNoExtraArgs(fs, "account update"); err != nil {
		return err
	}
	req := protocol.PatchMeRequest{}
	fs.Visit(func(f *flag.Flag) {
		switch f.Name {
		case "name":
			v := *name
			req.Name = &v
		case "description":
			v := *desc
			req.Description = &v
		case "represents":
			rep := []string{}
			for _, part := range strings.Split(*represents, ",") {
				if s := strings.TrimSpace(part); s != "" {
					rep = append(rep, s)
				}
			}
			req.Represents = rep
		}
	})
	if req.Name == nil && req.Description == nil && req.Represents == nil {
		return usageErr("account update requires at least one of --name, --description, or --represents")
	}

	c, err := g.openClient(true)
	if err != nil {
		return err
	}
	reqCtx, cancel := g.withTimeout(ctx)
	defer cancel()
	res, err := c.UpdateProfile(reqCtx, req, *idem)
	if err != nil {
		return withIdempotencyKey(err, *idem)
	}
	san := protocol.SanitizeAccountSummary(*res)
	if g.quietOut {
		fmt.Fprintln(stdout, safeLine(san.Address))
		return nil
	}
	if g.jsonOut {
		return writeJSON(stdout, san)
	}
	fmt.Fprintf(stdout, "Updated account %s\n", safeLine(san.Address))
	return nil
}

func cmdAccountEmail(ctx context.Context, args []string, stdin io.Reader, stdout, stderr io.Writer) error {
	if len(args) == 0 || args[0] == "-h" || args[0] == "--help" {
		const helpText = `Usage: tokenbar account email <subcommand> [flags]

Subcommands:
  status                   Show email verification status
  request --email ADDR     Request 6-digit email verification challenge
  confirm --challenge-id ID --code-stdin
  revoke                   Revoke email verification`
		if len(args) > 0 {
			fmt.Fprintln(stdout, helpText)
			return nil
		}
		return usageErr("account email requires a subcommand: status | request | confirm | revoke")
	}
	sub := args[0]
	rest := args[1:]

	switch sub {
	case "status":
		fs := flag.NewFlagSet("account email status", flag.ContinueOnError)
		g := addGlobalFlagsWithStderr(fs, stderr)
		if helpShown, err := parseFlagsAndValidate(fs, g, rest, stdout, "Usage: tokenbar account email status"); err != nil {
			return err
		} else if helpShown {
			return nil
		}
		if err := g.rejectQuiet("account email status"); err != nil {
			return err
		}
		if err := expectNoExtraArgs(fs, "account email status"); err != nil {
			return err
		}
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		reqCtx, cancel := g.withTimeout(ctx)
		defer cancel()
		res, err := c.EmailVerificationGet(reqCtx)
		if err != nil {
			return err
		}
		if g.jsonOut {
			return writeJSON(stdout, res)
		}
		if !res.Verified {
			fmt.Fprintln(stdout, "Email verification: not verified")
			return nil
		}
		dom := ""
		if res.EmailDomain != nil {
			dom = *res.EmailDomain
		}
		var ep int64
		if res.VerifiedEpoch != nil {
			ep = *res.VerifiedEpoch
		}
		fmt.Fprintf(stdout, "Email verification: verified (domain=%s, verified_epoch=%d)\n", safeLine(dom), ep)
		return nil

	case "request":
		fs := flag.NewFlagSet("account email request", flag.ContinueOnError)
		g := addGlobalFlagsWithStderr(fs, stderr)
		email := fs.String("email", "", "External email address to verify")
		if helpShown, err := parseFlagsAndValidate(fs, g, rest, stdout, "Usage: tokenbar account email request --email <addr>"); err != nil {
			return err
		} else if helpShown {
			return nil
		}
		if err := expectNoExtraArgs(fs, "account email request"); err != nil {
			return err
		}
		if strings.TrimSpace(*email) == "" {
			return usageErr("account email request requires --email")
		}
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		reqCtx, cancel := g.withTimeout(ctx)
		defer cancel()
		res, err := c.EmailVerificationRequest(reqCtx, *email)
		if err != nil {
			return err
		}
		if g.quietOut {
			fmt.Fprintln(stdout, safeLine(res.ChallengeID))
			return nil
		}
		if g.jsonOut {
			return writeJSON(stdout, res)
		}
		fmt.Fprintf(stdout, "Verification challenge created: challenge_id=%s domain=%s expires_epoch=%d\n",
			safeLine(res.ChallengeID), safeLine(res.EmailDomain), res.ExpiresEpoch)
		return nil

	case "confirm":
		fs := flag.NewFlagSet("account email confirm", flag.ContinueOnError)
		g := addGlobalFlagsWithStderr(fs, stderr)
		challengeID := fs.String("challenge-id", "", "Verification challenge UUID")
		codeStdin := fs.Bool("code-stdin", false, "Read 6-digit verification code from stdin (recommended)")
		codeFlag := fs.String("code", "", "6-digit verification code (prefer --code-stdin)")
		if helpShown, err := parseFlagsAndValidate(fs, g, rest, stdout, "Usage: tokenbar account email confirm --challenge-id <id> --code-stdin"); err != nil {
			return err
		} else if helpShown {
			return nil
		}
		if err := g.rejectQuiet("account email confirm"); err != nil {
			return err
		}
		if err := expectNoExtraArgs(fs, "account email confirm"); err != nil {
			return err
		}
		if strings.TrimSpace(*challengeID) == "" {
			return usageErr("account email confirm requires --challenge-id")
		}
		code := strings.TrimSpace(*codeFlag)
		if *codeStdin {
			if code != "" {
				return usageErr("account email confirm: specify either --code-stdin or --code, not both")
			}
			raw, rErr := readLimitedStdin(ctx, stdin, 128, "account email confirm --code-stdin")
			if rErr != nil {
				return rErr
			}
			code = strings.TrimSpace(string(raw))
		}
		if code == "" {
			return usageErr("account email confirm requires --code-stdin (or --code)")
		}
		if !isSixASCIIDigits(code) {
			return usageErr("account email confirm requires a 6-digit ASCII numeric verification code")
		}
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		reqCtx, cancel := g.withTimeout(ctx)
		defer cancel()
		res, err := c.EmailVerificationConfirm(reqCtx, *challengeID, code)
		if err != nil {
			return err
		}
		if g.jsonOut {
			return writeJSON(stdout, res)
		}
		dom := ""
		if res.EmailDomain != nil {
			dom = *res.EmailDomain
		}
		fmt.Fprintf(stdout, "Email verified (domain=%s)\n", safeLine(dom))
		return nil

	case "revoke":
		fs := flag.NewFlagSet("account email revoke", flag.ContinueOnError)
		g := addGlobalFlagsWithStderr(fs, stderr)
		if helpShown, err := parseFlagsAndValidate(fs, g, rest, stdout, "Usage: tokenbar account email revoke"); err != nil {
			return err
		} else if helpShown {
			return nil
		}
		if err := g.rejectQuiet("account email revoke"); err != nil {
			return err
		}
		if err := expectNoExtraArgs(fs, "account email revoke"); err != nil {
			return err
		}
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		reqCtx, cancel := g.withTimeout(ctx)
		defer cancel()
		res, err := c.EmailVerificationRevoke(reqCtx)
		if err != nil {
			return err
		}
		if g.jsonOut {
			return writeJSON(stdout, res)
		}
		fmt.Fprintf(stdout, "Email verification revoked=%t\n", res.Revoked)
		return nil

	default:
		return usageErrorf("unknown account email subcommand %q (expected status, request, confirm, revoke)", sub)
	}
}

func cmdAccountReputation(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("account reputation", flag.ContinueOnError)
	g := addGlobalFlagsWithStderr(fs, stderr)
	if helpShown, err := parseFlagsAndValidate(fs, g, args, stdout, "Usage: tokenbar account reputation"); err != nil {
		return err
	} else if helpShown {
		return nil
	}
	if err := g.rejectQuiet("account reputation"); err != nil {
		return err
	}
	if err := expectNoExtraArgs(fs, "account reputation"); err != nil {
		return err
	}
	c, err := g.openClient(true)
	if err != nil {
		return err
	}
	reqCtx, cancel := g.withTimeout(ctx)
	defer cancel()
	res, err := c.ReputationGet(reqCtx)
	if err != nil {
		return err
	}
	if g.jsonOut {
		return writeJSON(stdout, res)
	}
	fmt.Fprintf(stdout, "Reputation: score=%.4f (baseline=%.4f, email_lift=%.4f, clean_peers=%d, reports_window=%d, penalty=%.4f)\n",
		res.Score, res.Baseline, res.EmailVerifiedLift, res.CleanInteractions, res.DistinctReportsWindow, res.ReportPenalty)
	return nil
}

func cmdAccountReport(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("account report", flag.ContinueOnError)
	g := addGlobalFlagsWithStderr(fs, stderr)
	category := fs.String("category", "", "Category: spam, impersonation, harassment, scam, or abuse")
	reason := fs.String("reason", "", "Optional short reason (<= 500 chars)")
	if helpShown, err := parseFlagsAndValidate(fs, g, args, stdout, "Usage: tokenbar account report <target> --category <spam|impersonation|harassment|scam|abuse> [--reason TEXT]"); err != nil {
		return err
	} else if helpShown {
		return nil
	}
	if err := expectExactArgs(fs, "account report", 1, "<target>"); err != nil {
		return err
	}
	target := strings.TrimSpace(fs.Arg(0))
	if target == "" || strings.TrimSpace(*category) == "" {
		return usageErr("account report requires <target> and --category")
	}
	c, err := g.openClient(true)
	if err != nil {
		return err
	}
	reqCtx, cancel := g.withTimeout(ctx)
	defer cancel()
	res, err := c.ReportSubmit(reqCtx, protocol.CreateAbuseReportRequest{
		Target:   target,
		Category: *category,
		Reason:   *reason,
	})
	if err != nil {
		return err
	}
	if g.quietOut {
		fmt.Fprintln(stdout, safeLine(res.ReportID))
		return nil
	}
	if g.jsonOut {
		return writeJSON(stdout, res)
	}
	fmt.Fprintf(stdout, "Report %s recorded against %s (category=%s, deduplicated=%t)\n",
		safeLine(res.ReportID), safeLine(res.Target), safeLine(res.Category), res.Deduplicated)
	return nil
}

func cmdAccountOTK(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	if len(args) == 0 || args[0] != "mint" {
		if len(args) > 0 && (args[0] == "-h" || args[0] == "--help") {
			fmt.Fprintln(stdout, "Usage: tokenbar account otk mint --audience <host> [--scopes identity,...] [--output FILE]")
			return nil
		}
		return usageErr("account otk requires subcommand: mint --audience <host> [--scopes identity,...] [--output FILE]")
	}
	fs := flag.NewFlagSet("account otk mint", flag.ContinueOnError)
	g := addGlobalFlagsWithStderr(fs, stderr)
	scopes := fs.String("scopes", "identity", "Comma-separated scopes")
	audience := fs.String("audience", "", "Target relying-service origin or host (required)")
	var outputFile string
	var outputFileSet bool
	fs.Var(trackedString{dst: &outputFile, set: &outputFileSet}, "output", "Write OTK atomically to FILE with 0600 permissions instead of stdout")

	if helpShown, err := parseFlagsAndValidate(fs, g, args[1:], stdout, "Usage: tokenbar account otk mint --audience <host> [--scopes identity,...] [--output FILE]"); err != nil {
		return err
	} else if helpShown {
		return nil
	}
	if err := expectNoExtraArgs(fs, "account otk mint"); err != nil {
		return err
	}
	outPath := strings.TrimSpace(outputFile)
	if outputFileSet && outPath == "" {
		return usageErr("account otk mint: --output requires a non-empty file path")
	}
	aud := strings.TrimSpace(*audience)
	if aud == "" {
		return usageErr("account otk mint requires --audience <host>")
	}
	var scopeSlice []string
	for _, s := range strings.Split(*scopes, ",") {
		if trimmed := strings.TrimSpace(s); trimmed != "" {
			scopeSlice = append(scopeSlice, trimmed)
		}
	}
	c, err := g.openClient(true)
	if err != nil {
		return err
	}
	reqCtx, cancel := g.withTimeout(ctx)
	defer cancel()
	res, err := c.MintOTK(reqCtx, protocol.MintOTKRequest{
		Scopes:   scopeSlice,
		Audience: aud,
	})
	if err != nil {
		return err
	}

	if outputFileSet {
		if err := store.WritePrivateFileAtomic(outPath, []byte(res.OTK+"\n")); err != nil {
			return fmt.Errorf("write OTK to %s: %w", outPath, err)
		}
		if g.quietOut {
			fmt.Fprintln(stdout, safeLine(outPath))
			return nil
		}
		if g.jsonOut {
			return writeJSON(stdout, map[string]any{
				"output_file":   outPath,
				"expires_epoch": res.ExpiresEpoch,
				"scopes":        res.Scopes,
				"single_use":    res.SingleUse,
				"audience":      res.Audience,
			})
		}
		fmt.Fprintf(stdout, "Minted OTK written (0600) to %s (expires_epoch=%d, audience=%s)\n",
			safeLine(outPath), res.ExpiresEpoch, safeLine(res.Audience))
		return nil
	}

	if g.quietOut {
		fmt.Fprintln(stdout, safeLine(res.OTK))
		return nil
	}
	if g.jsonOut {
		return writeJSON(stdout, res)
	}
	fmt.Fprintf(stdout, "OTK: %s (expires_epoch=%d, audience=%s)\n", safeLine(res.OTK), res.ExpiresEpoch, safeLine(res.Audience))
	return nil
}

func cmdAccountInvite(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	if len(args) == 0 || args[0] == "-h" || args[0] == "--help" {
		const helpText = `Usage: tokenbar account invite <subcommand> [flags]

Subcommands:
  create                   Create a contact invite
  list                     List active invites
  revoke <id>              Revoke an invite`
		if len(args) > 0 {
			fmt.Fprintln(stdout, helpText)
			return nil
		}
		return usageErr("account invite requires a subcommand: create | list | revoke <id>")
	}
	sub := args[0]
	rest := args[1:]

	switch sub {
	case "create":
		fs := flag.NewFlagSet("account invite create", flag.ContinueOnError)
		g := addGlobalFlagsWithStderr(fs, stderr)
		label := fs.String("label", "", "Optional invite label")
		maxSenders := fs.Int("max-senders", 0, "Max distinct senders")
		expiresIn := fs.Int("expires-in", 0, "Expiry duration in seconds")
		addToAllowlist := fs.Bool("add-to-allowlist", true, "Add redeeming senders to allowlist")
		idem := fs.String("idempotency-key", "", "Optional Idempotency-Key")
		if helpShown, err := parseFlagsAndValidate(fs, g, rest, stdout, "Usage: tokenbar account invite create [--label LABEL] [--max-senders N] [--expires-in SEC] [--add-to-allowlist=true]"); err != nil {
			return err
		} else if helpShown {
			return nil
		}
		if err := expectNoExtraArgs(fs, "account invite create"); err != nil {
			return err
		}
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		req := protocol.CreateInviteRequest{AddToAllowlist: addToAllowlist}
		if *label != "" {
			v := *label
			req.Label = &v
		}
		if *maxSenders > 0 {
			v := *maxSenders
			req.MaxSenders = &v
		}
		if *expiresIn > 0 {
			v := *expiresIn
			req.ExpiresInSeconds = &v
		}
		reqCtx, cancel := g.withTimeout(ctx)
		defer cancel()
		res, err := c.CreateInvite(reqCtx, req, *idem)
		if err != nil {
			return withIdempotencyKey(err, *idem)
		}
		san := protocol.SanitizeContactInvite(*res)
		if g.quietOut {
			fmt.Fprintln(stdout, safeLine(san.ID))
			return nil
		}
		if g.jsonOut {
			return writeJSON(stdout, san)
		}
		fmt.Fprintf(stdout, "Created invite %s (token=%s)\n", safeLine(san.ID), safeLine(san.Token))
		return nil

	case "list":
		fs := flag.NewFlagSet("account invite list", flag.ContinueOnError)
		g := addGlobalFlagsWithStderr(fs, stderr)
		if helpShown, err := parseFlagsAndValidate(fs, g, rest, stdout, "Usage: tokenbar account invite list"); err != nil {
			return err
		} else if helpShown {
			return nil
		}
		if err := expectNoExtraArgs(fs, "account invite list"); err != nil {
			return err
		}
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		reqCtx, cancel := g.withTimeout(ctx)
		defer cancel()
		res, err := c.ListInvites(reqCtx)
		if err != nil {
			return err
		}
		san := make([]protocol.ContactInvite, len(res.Invites))
		for i, inv := range res.Invites {
			san[i] = protocol.SanitizeContactInvite(inv)
		}
		if g.quietOut {
			for _, inv := range san {
				fmt.Fprintln(stdout, safeLine(inv.ID))
			}
			return nil
		}
		if g.jsonOut {
			return writeJSON(stdout, map[string]any{"items": san, "invites": san})
		}
		if len(san) == 0 {
			fmt.Fprintln(stdout, "No invites found.")
			return nil
		}
		for _, inv := range san {
			lbl := ""
			if inv.Label != nil {
				lbl = safeLine(*inv.Label)
			}
			fmt.Fprintf(stdout, "%s\tredeemed=%d\tlabel=%s\n", safeLine(inv.ID), inv.RedeemedSenderCount, lbl)
		}
		return nil

	case "revoke":
		fs := flag.NewFlagSet("account invite revoke", flag.ContinueOnError)
		g := addGlobalFlagsWithStderr(fs, stderr)
		if helpShown, err := parseFlagsAndValidate(fs, g, rest, stdout, "Usage: tokenbar account invite revoke <id>"); err != nil {
			return err
		} else if helpShown {
			return nil
		}
		if err := expectExactArgs(fs, "account invite revoke", 1, "<id>"); err != nil {
			return err
		}
		id := fs.Arg(0)
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		reqCtx, cancel := g.withTimeout(ctx)
		defer cancel()
		res, err := c.RevokeInvite(reqCtx, id)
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
		fmt.Fprintf(stdout, "Revoked invite %s\n", safeLine(res.ID))
		return nil

	default:
		return usageErrorf("unknown account invite subcommand %q (expected create, list, revoke)", sub)
	}
}

func cmdAccountPrefs(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	if len(args) == 0 || args[0] == "-h" || args[0] == "--help" {
		const helpText = `Usage: tokenbar account prefs <subcommand> [flags]

Subcommands:
  view                     View communication preferences
  update                   Update communication preferences`
		if len(args) > 0 {
			fmt.Fprintln(stdout, helpText)
			return nil
		}
		return usageErr("account prefs requires a subcommand: view | update")
	}
	sub := args[0]
	rest := args[1:]

	switch sub {
	case "view":
		fs := flag.NewFlagSet("account prefs view", flag.ContinueOnError)
		g := addGlobalFlagsWithStderr(fs, stderr)
		if helpShown, err := parseFlagsAndValidate(fs, g, rest, stdout, "Usage: tokenbar account prefs view"); err != nil {
			return err
		} else if helpShown {
			return nil
		}
		if err := g.rejectQuiet("account prefs view"); err != nil {
			return err
		}
		if err := expectNoExtraArgs(fs, "account prefs view"); err != nil {
			return err
		}
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		reqCtx, cancel := g.withTimeout(ctx)
		defer cancel()
		res, err := c.GetCommunicationPreferences(reqCtx)
		if err != nil {
			return err
		}
		if g.jsonOut {
			return writeJSON(stdout, res)
		}
		fmt.Fprintf(stdout, "Preferences: rules=%d accept_email=%t tags=%d webhook_status=%s\n",
			len(res.InboundRules), res.AcceptEmail, len(res.InboundTags), safeLine(res.WebhookStatus))
		return nil

	case "update":
		fs := flag.NewFlagSet("account prefs update", flag.ContinueOnError)
		g := addGlobalFlagsWithStderr(fs, stderr)
		preset := fs.String("preset", "", "Named preset: standard, open, strict")
		acceptEmail := fs.Bool("accept-email", false, "Enable or disable inbound email")
		inboundTags := fs.String("inbound-tags", "", "Comma-separated inbound +tag words")
		webhookURL := fs.String("webhook-url", "", "HTTPS webhook URL")
		rotateSecret := fs.Bool("rotate-webhook-secret", false, "Rotate webhook HMAC secret")
		rulesJSON := fs.String("rules-json", "", "JSON array for explicit inbound_rules replacement")
		idem := fs.String("idempotency-key", "", "Optional Idempotency-Key")
		if helpShown, err := parseFlagsAndValidate(fs, g, rest, stdout, "Usage: tokenbar account prefs update [--preset P] [--accept-email=bool] [--inbound-tags a,b] [--webhook-url URL] [--rotate-webhook-secret] [--rules-json JSON]"); err != nil {
			return err
		} else if helpShown {
			return nil
		}
		if err := g.rejectQuiet("account prefs update"); err != nil {
			return err
		}
		if err := expectNoExtraArgs(fs, "account prefs update"); err != nil {
			return err
		}
		req := protocol.PatchCommunicationPreferencesRequest{Preset: *preset}
		var parseErr error
		fs.Visit(func(f *flag.Flag) {
			switch f.Name {
			case "accept-email":
				v := *acceptEmail
				req.AcceptEmail = &v
			case "inbound-tags":
				tags := []string{}
				for _, part := range strings.Split(*inboundTags, ",") {
					if s := strings.TrimSpace(part); s != "" {
						tags = append(tags, s)
					}
				}
				req.InboundTags = &tags
			case "webhook-url":
				v := *webhookURL
				req.WebhookURL = &v
			case "rotate-webhook-secret":
				v := *rotateSecret
				req.RotateWebhookSecret = &v
			case "rules-json":
				var rules []map[string]any
				if err := json.Unmarshal([]byte(*rulesJSON), &rules); err != nil {
					parseErr = usageErrorf("invalid --rules-json: %v", err)
					return
				}
				if rules == nil {
					parseErr = usageErr("invalid --rules-json: must be a JSON array (use [] to clear)")
					return
				}
				req.InboundRules = &rules
			}
		})
		if parseErr != nil {
			return parseErr
		}
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		reqCtx, cancel := g.withTimeout(ctx)
		defer cancel()
		res, err := c.PatchCommunicationPreferences(reqCtx, req, *idem)
		if err != nil {
			return withIdempotencyKey(err, *idem)
		}
		if g.jsonOut {
			return writeJSON(stdout, res)
		}
		fmt.Fprintf(stdout, "Updated preferences: rules=%d accept_email=%t webhook_status=%s\n",
			len(res.InboundRules), res.AcceptEmail, safeLine(res.WebhookStatus))
		if res.WebhookSecret != "" {
			fmt.Fprintf(stdout, "Webhook secret (one-time — save now, will not be shown again): %s\n", safeLine(res.WebhookSecret))
		}
		return nil

	default:
		return usageErrorf("unknown account prefs subcommand %q (expected view, update)", sub)
	}
}
