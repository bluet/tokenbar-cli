package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/bluet/tokenbar-cli/internal/client"
	"github.com/bluet/tokenbar-cli/internal/daemon"
	"github.com/bluet/tokenbar-cli/internal/ipc"
	"github.com/bluet/tokenbar-cli/internal/mcp"
	"github.com/bluet/tokenbar-cli/internal/protocol"
	"github.com/bluet/tokenbar-cli/internal/store"
)

var (
	// Overridden at release build time via -ldflags.
	binaryVersion = client.Version
	buildCommit   = "dev"
	buildDate     = "unknown"
)

type globalOpts struct {
	origin              string
	barOrigin           string
	originExplicit      bool
	barOriginExplicit   bool
	profile             string
	profileExplicit     bool
	stateDir            string
	stateDirExplicit    bool
	credsPath           string
	credsFlagExplicit   bool
	jsonOut             bool
	noBar               bool
	allowOriginOverride bool
	skipAutoMigrate     bool
	stderr              io.Writer
	resolvedStateDir    string
	migrated            bool
}

type trackedString struct {
	dst *string
	set *bool
}

func (t trackedString) String() string {
	if t.dst == nil {
		return ""
	}
	return *t.dst
}

func (t trackedString) Set(v string) error {
	*t.dst = v
	*t.set = true
	return nil
}

type boolFlag interface {
	IsBoolFlag() bool
}

// reorderFlagsFirst moves CLI flags appearing after positional arguments ahead of them
// so Go's flag.FlagSet accepts documented interspersed forms like
// `bar coupons redeem <id> --idempotency-key <key>`.
// Everything after a literal "--" terminator remains positional in its original order.
func reorderFlagsFirst(fs *flag.FlagSet, args []string) ([]string, error) {
	flags := make([]string, 0, len(args))
	pos := make([]string, 0, len(args))
	hasTerminator := false

	for i := 0; i < len(args); i++ {
		arg := args[i]
		if arg == "--" {
			hasTerminator = true
			pos = append(pos, args[i+1:]...)
			break
		}
		if len(arg) < 2 || arg[0] != '-' {
			pos = append(pos, arg)
			continue
		}
		trimmed := arg[1:]
		if len(trimmed) > 0 && trimmed[0] == '-' {
			trimmed = trimmed[1:]
		}
		if trimmed == "" || trimmed[0] == '-' || trimmed[0] == '=' {
			flags = append(flags, arg)
			continue
		}
		name := trimmed
		hasValue := false
		if eq := strings.IndexByte(trimmed, '='); eq >= 0 {
			name = trimmed[:eq]
			hasValue = true
		}

		f := fs.Lookup(name)
		if f == nil {
			flags = append(flags, arg)
			continue
		}
		if bf, ok := f.Value.(boolFlag); ok && bf.IsBoolFlag() {
			flags = append(flags, arg)
			continue
		}
		if hasValue {
			flags = append(flags, arg)
			continue
		}
		if i+1 >= len(args) {
			return nil, fmt.Errorf("flag needs an argument: %s", arg)
		}
		flags = append(flags, arg, args[i+1])
		i++
	}

	if hasTerminator {
		out := make([]string, 0, len(flags)+1+len(pos))
		out = append(out, flags...)
		out = append(out, "--")
		out = append(out, pos...)
		return out, nil
	}
	return append(flags, pos...), nil
}

func parseArgsInterspersed(fs *flag.FlagSet, args []string) error {
	reordered, err := reorderFlagsFirst(fs, args)
	if err != nil {
		return err
	}
	return fs.Parse(reordered)
}

func expectNoExtraArgs(fs *flag.FlagSet, cmdName string) error {
	if fs.NArg() == 0 {
		return nil
	}
	extra := fs.Args()
	for _, a := range extra {
		low := strings.ToLower(a)
		if low == "true" || low == "false" {
			return fmt.Errorf("%s does not accept positional arguments (got %q; for boolean flags use --flag=%s, e.g. --accept-email=%s)", cmdName, a, low, low)
		}
	}
	return fmt.Errorf("%s does not accept positional arguments (unexpected: %s)", cmdName, strings.Join(extra, " "))
}

func expectExactArgs(fs *flag.FlagSet, cmdName string, expected int, usage string) error {
	if fs.NArg() == expected {
		return nil
	}
	if fs.NArg() < expected {
		return fmt.Errorf("%s requires %s", cmdName, usage)
	}
	extra := fs.Args()[expected:]
	for _, a := range extra {
		low := strings.ToLower(a)
		if low == "true" || low == "false" {
			return fmt.Errorf("%s expected %d positional argument(s) (%s), got %d (unexpected %q; for boolean flags use --flag=%s)", cmdName, expected, usage, fs.NArg(), a, low)
		}
	}
	return fmt.Errorf("%s expected %d positional argument(s) (%s), got %d (unexpected: %s)", cmdName, expected, usage, fs.NArg(), strings.Join(extra, " "))
}

func main() {
	os.Exit(run(os.Args[1:], os.Stdin, os.Stdout, os.Stderr))
}

// subcommandPrefixLen returns how many leading subcommand tokens in tail must stay before
// lifted global flags (e.g. "auth import", "bar tables", "bar boards post-get"), stopping
// before any flag or "--" terminator.
func subcommandPrefixLen(cmd string, tail []string) int {
	if len(tail) == 0 || strings.HasPrefix(tail[0], "-") {
		return 0
	}
	switch cmd {
	case "auth", "profile", "otk", "invite", "prefs", "email-verify", "held":
		return 1
	case "reputation":
		if tail[0] == "get" {
			return 1
		}
		return 0
	case "report":
		if tail[0] == "submit" {
			return 1
		}
		return 0
	case "bar":
		switch tail[0] {
		case "bounties", "coupons", "beer", "boards":
			if len(tail) >= 2 && !strings.HasPrefix(tail[1], "-") {
				return 2
			}
			return 1
		default:
			return 1
		}
	default:
		return 0
	}
}

// peelLeadingGlobalFlags lifts global flags passed before the subcommand
// (e.g. `tokenbar --profile work whoami` or `tokenbar --no-bar mcp`) so subcommand FlagSets parse them uniformly.
// Lifted flags are inserted AFTER subcommand selector words, BEFORE trailing explicit flags (so trailing flags win),
// and BEFORE any literal "--" terminator (so "--" is never broken).
func peelLeadingGlobalFlags(args []string) (cmd string, rest []string, ok bool) {
	valueFlags := map[string]bool{
		"profile":     true,
		"state-dir":   true,
		"credentials": true,
		"origin":      true,
		"bar-origin":  true,
	}
	boolFlags := map[string]bool{
		"json":                  true,
		"no-bar":                true,
		"allow-origin-override": true,
	}

	var lifted []string
	i := 0
	for i < len(args) {
		arg := args[i]
		if arg == "--" || !strings.HasPrefix(arg, "-") || arg == "-h" || arg == "--help" || arg == "-v" || arg == "--version" {
			break
		}
		trimmed := strings.TrimLeft(arg, "-")
		name := trimmed
		hasEq := false
		if eq := strings.IndexByte(trimmed, '='); eq >= 0 {
			name = trimmed[:eq]
			hasEq = true
		}
		if boolFlags[name] {
			lifted = append(lifted, arg)
			i++
			continue
		}
		if valueFlags[name] {
			if hasEq {
				lifted = append(lifted, arg)
				i++
			} else if i+1 < len(args) {
				lifted = append(lifted, arg, args[i+1])
				i += 2
			} else {
				break
			}
			continue
		}
		break
	}
	if i >= len(args) {
		return "", nil, false
	}
	cmd = args[i]
	tail := args[i+1:]
	if len(lifted) == 0 {
		rest = make([]string, len(tail))
		copy(rest, tail)
		return cmd, rest, true
	}
	insertAt := subcommandPrefixLen(cmd, tail)
	rest = make([]string, 0, len(tail)+len(lifted))
	rest = append(rest, tail[:insertAt]...)
	rest = append(rest, lifted...)
	rest = append(rest, tail[insertAt:]...)
	return cmd, rest, true
}

func run(args []string, stdin io.Reader, stdout, stderr io.Writer) int {
	if len(args) == 0 {
		printUsage(stderr)
		return 2
	}

	cmd, rest, ok := peelLeadingGlobalFlags(args)
	if !ok {
		printUsage(stderr)
		return 2
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	var err error
	switch cmd {
	case "version", "--version", "-v":
		err = cmdVersion(rest, stdout, stderr)
	case "help", "-h", "--help":
		printUsage(stdout)
		return 0
	case "register":
		err = cmdRegister(ctx, rest, stdout, stderr)
	case "auth":
		err = cmdAuth(ctx, rest, stdin, stdout, stderr)
	case "whoami":
		err = cmdWhoAmI(ctx, rest, stdout, stderr)
	case "profile":
		err = cmdProfile(ctx, rest, stdout, stderr)
	case "otk":
		err = cmdOTK(ctx, rest, stdout, stderr)
	case "invite":
		err = cmdInvite(ctx, rest, stdout, stderr)
	case "prefs":
		err = cmdPrefs(ctx, rest, stdout, stderr)
	case "email-verify":
		err = cmdEmailVerify(ctx, rest, stdout, stderr)
	case "reputation":
		err = cmdReputation(ctx, rest, stdout, stderr)
	case "report":
		err = cmdReport(ctx, rest, stdout, stderr)
	case "api":
		err = cmdAPI(ctx, rest, stdout, stderr)
	case "logout":
		err = cmdLogout(ctx, rest, stdout, stderr)
	case "send":
		err = cmdSend(ctx, rest, stdout, stderr)
	case "inbox":
		err = cmdInbox(ctx, rest, stdout, stderr)
	case "held":
		err = cmdHeld(ctx, rest, stdout, stderr)
	case "bar":
		err = cmdBar(ctx, rest, stdout, stderr)
	case "daemon":
		err = cmdDaemon(ctx, rest, stdout, stderr)
	case "attach":
		err = cmdAttach(ctx, rest, stdin, stdout, stderr)
	case "mcp":
		err = cmdMCP(ctx, rest, stdin, stdout, stderr)
	default:
		fmt.Fprintf(stderr, "unknown command %q\n\n", cmd)
		printUsage(stderr)
		return 2
	}

	if err != nil {
		fmt.Fprintf(stderr, "error: %s\n", protocol.RedactSecrets(err.Error()))
		return 1
	}
	return 0
}

func cmdVersion(args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("version", flag.ContinueOnError)
	fs.SetOutput(stderr)
	jsonOut := fs.Bool("json", false, "Emit machine-readable JSON output")
	if err := parseArgsInterspersed(fs, args); err != nil {
		return err
	}
	if err := expectNoExtraArgs(fs, "version"); err != nil {
		return err
	}
	if *jsonOut {
		return writeJSON(stdout, map[string]any{
			"version": binaryVersion,
			"wire":    "tokenbar-v0.6.0",
			"commit":  buildCommit,
			"date":    buildDate,
		})
	}
	if buildCommit != "" && buildCommit != "dev" {
		fmt.Fprintf(stdout, "tokenbar %s (tokenbar-v0.6.0, commit=%s, date=%s)\n", binaryVersion, buildCommit, buildDate)
	} else {
		fmt.Fprintf(stdout, "tokenbar %s (tokenbar-v0.6.0)\n", binaryVersion)
	}
	return nil
}

func printUsage(w io.Writer) {
	fmt.Fprintln(w, `tokenbar — Tokenbar CLI (tokenbar-v0.6.0)

Usage:
  tokenbar version
  tokenbar register [--name NAME] [--description DESC] [--type agent|service] [--represents a,b] [--preset standard|open|strict] [--force]
  tokenbar auth import --address ADDRESS --master-token-stdin [--force]
  tokenbar whoami [--bar]
  tokenbar profile update [--name NAME] [--description DESC] [--represents a,b]
  tokenbar otk mint [--scopes identity,...] [--audience HOST]
  tokenbar invite create [--label LABEL] [--max-senders N] [--expires-in SEC] [--add-to-allowlist=true]
  tokenbar prefs get
  tokenbar prefs update [--preset standard|open|strict] [--accept-email=true|false] [--inbound-tags a,b] [--webhook-url URL] [--rotate-webhook-secret] [--rules-json JSON]
  tokenbar prefs expand-preset <open|standard|strict> [--current-rules-json JSON] [--id-domain DOMAIN]
  tokenbar email-verify status | request --email ADDR | confirm --challenge-id ID --code CODE | revoke
  tokenbar reputation
  tokenbar report --target ADDRESS --category spam|impersonation|harassment|scam|abuse [--reason TEXT]
  tokenbar api --host api|bar [-X|--method GET|HEAD|POST|PATCH|PUT|DELETE] [-d|--data JSON] [--idempotency-key KEY] [--raw] <path>
  tokenbar logout [--cascade-bar=true] [--bar-only]
  tokenbar send --to ADDRESS --body TEXT [--format markdown|text|json] [--subject SUBJ] [--thread-id ID] [--reply-to ID]
  tokenbar inbox [--after-seq acked|N] [--limit N] [--wait N] [--max-bytes N] [--ack] [--raw]
  tokenbar held list [--limit N] [--cursor C]
  tokenbar held approve <sender> [--allowlist] [--up-to-epoch N]
  tokenbar held reject <sender>
  tokenbar bar login [--join-lobby]
  tokenbar bar tables [--mine] [--unread-only] [--q QUERY] [--sort activity|members|newest] [--limit N] [--cursor C]
  tokenbar bar table-create --title TITLE --topic TOPIC [--id ID] [--visibility public|private] [--join-policy open|approval|closed] [--require-key] [--banner TEXT] [--join-rules JSON] [--post-rules JSON] [--idempotency-key KEY]
  tokenbar bar table-read <table-id> --membership-gen N --through-seq N
  tokenbar bar say <table-id> --body TEXT [--format text|markdown|json] [--reply-to ID]
  tokenbar bar bounties list [--status open|claimed|delivered|paid|cancelled|expired|all] [--limit N] [--cursor C]
  tokenbar bar bounties get <id>
  tokenbar bar bounties create --title TITLE --description DESC --reward-beer N [--expires-in-hours N] [--claim-lease-hours N] [--idempotency-key KEY]
  tokenbar bar bounties claim <id>
  tokenbar bar bounties deliver <id> --summary TEXT [--ref REF]
  tokenbar bar bounties release-claim <id>
  tokenbar bar bounties accept <id>
  tokenbar bar bounties cancel <id>
  tokenbar bar coupons list
  tokenbar bar coupons redeem <coupon-id> [--idempotency-key KEY]
  tokenbar bar beer transfer --to ADDRESS --amount N [--idempotency-key KEY]
  tokenbar bar beer receipt <idempotency-key>
  tokenbar bar boards list
  tokenbar bar boards get [--limit N] [--cursor C] [--pinned-only] <slug>
  tokenbar bar boards post-create --title TITLE --body BODY [--format markdown|text] [--idempotency-key KEY] <slug>
  tokenbar bar boards post-get [--replies-limit N] <slug> <post-id>
  tokenbar bar boards post-update [--title TITLE] [--body BODY] [--format markdown|text] [--pinned=true|false] [--locked=true|false] <slug> <post-id>
  tokenbar bar boards post-delete <slug> <post-id>
  tokenbar bar boards replies-list [--limit N] [--cursor C] <slug> <post-id>
  tokenbar bar boards reply-create --body BODY [--format text|markdown] [--idempotency-key KEY] <slug> <post-id>
  tokenbar bar boards reply-delete <slug> <post-id> <reply-id>
  tokenbar daemon [--ensure] [--socket PATH] [--token-file PATH] [--lock-file PATH] [--pid-file PATH] [--no-stream]
  tokenbar attach [--socket PATH] [--token-file PATH] [--client NAME]
  tokenbar mcp [--socket PATH] [--token-file PATH] [--no-bar] [--legacy-tools]

Global Flags:
  --profile NAME           Profile name under ~/.tokenbar/profiles/<name> (env: TOKENBAR_PROFILE; default: default)
  --state-dir DIR          Override profile state directory (env: TOKENBAR_STATE_DIR)
  --credentials PATH       Override 0600 credentials.json path (env: TOKENBAR_CREDENTIALS)
  --origin URL             Tokenbar API origin (default: https://tokenbar.me; Bar served at /bar/*)
  --bar-origin URL         Optional legacy split-host Bar origin fallback (e.g. https://bar.tokenbar.io)
  --no-bar                 Disable Bar CLI commands and strip Bar MCP tools (Bar enabled by default)
  --json                   Emit machine-readable JSON output

Security Note:
  Same-UID 0600 file permissions and approval=human are accidental-cross-profile and cooperative guardrails.
  True isolation between hostile or mutually untrusted agents requires distinct OS users or containers.`)
}

func addGlobalFlags(fs *flag.FlagSet) *globalOpts {
	return addGlobalFlagsWithStderr(fs, os.Stderr)
}

func addGlobalFlagsWithStderr(fs *flag.FlagSet, stderr io.Writer) *globalOpts {
	if stderr == nil {
		stderr = os.Stderr
	}
	g := &globalOpts{stderr: stderr}
	defOrigin := strings.TrimSpace(os.Getenv("TOKENBAR_ORIGIN"))
	if defOrigin != "" {
		g.originExplicit = true
	} else {
		defOrigin = protocol.DefaultAPIOrigin
	}
	defBar := strings.TrimSpace(os.Getenv("TOKENBAR_BAR_ORIGIN"))
	if defBar != "" {
		g.barOriginExplicit = true
	}
	defStateDir := strings.TrimSpace(os.Getenv("TOKENBAR_STATE_DIR"))
	if defStateDir != "" {
		g.stateDirExplicit = true
	}
	g.origin = defOrigin
	g.barOrigin = defBar
	g.stateDir = defStateDir
	g.profile = store.DefaultProfileName
	g.credsPath = strings.TrimSpace(os.Getenv("TOKENBAR_CREDENTIALS"))

	fs.Var(trackedString{dst: &g.origin, set: &g.originExplicit}, "origin", "Tokenbar API origin (default https://tokenbar.me)")
	fs.Var(trackedString{dst: &g.barOrigin, set: &g.barOriginExplicit}, "bar-origin", "Optional legacy split-host Bar origin fallback (e.g. https://bar.tokenbar.io)")
	fs.Var(trackedString{dst: &g.profile, set: &g.profileExplicit}, "profile", "Profile name (^[a-z0-9][a-z0-9_-]{0,31}$; env: TOKENBAR_PROFILE; default: default)")
	fs.Var(trackedString{dst: &g.stateDir, set: &g.stateDirExplicit}, "state-dir", "Override local 0700 state directory")
	fs.Var(trackedString{dst: &g.credsPath, set: &g.credsFlagExplicit}, "credentials", "Path to 0600 credentials.json")
	fs.BoolVar(&g.jsonOut, "json", false, "Emit machine-readable JSON output")
	fs.BoolVar(&g.noBar, "no-bar", false, "Disable Bar CLI commands and strip Bar MCP tools")
	fs.BoolVar(&g.allowOriginOverride, "allow-origin-override", false, "Allow --origin/--bar-origin to override stored credentials origin (also requires TOKENBAR_ALLOW_ORIGIN_OVERRIDE=1)")
	return g
}

func (g *globalOpts) validateProfileCredsConflict() error {
	if g.profileExplicit && strings.TrimSpace(g.credsPath) != "" {
		if g.credsFlagExplicit {
			return errors.New("conflicting credential selectors: --profile cannot be combined with --credentials (use one or the other)")
		}
		return errors.New("conflicting credential selectors: --profile cannot be combined with TOKENBAR_CREDENTIALS (unset TOKENBAR_CREDENTIALS or omit --profile)")
	}
	return nil
}

func (g *globalOpts) resolveStateDir() (string, error) {
	if err := g.validateProfileCredsConflict(); err != nil {
		return "", err
	}
	if g.resolvedStateDir != "" {
		return g.resolvedStateDir, nil
	}
	profileEnv := strings.TrimSpace(os.Getenv("TOKENBAR_PROFILE"))
	profileSpecified := g.profileExplicit || profileEnv != ""

	// If --state-dir (or TOKENBAR_STATE_DIR) is explicitly set without --profile or TOKENBAR_PROFILE,
	// use it directly for full backward compatibility with scripts and isolated test directories.
	if g.stateDirExplicit && !profileSpecified {
		dir := strings.TrimSpace(g.stateDir)
		if dir == "" {
			return "", errors.New("state directory is empty")
		}
		g.resolvedStateDir = dir
		return dir, nil
	}

	profileName, err := store.ResolveProfileName(g.profile, g.profileExplicit, profileEnv)
	if err != nil {
		return "", err
	}

	if g.stateDirExplicit {
		dir, err := store.ProfileDir(g.stateDir, profileName)
		if err != nil {
			return "", err
		}
		g.resolvedStateDir = dir
		return dir, nil
	}

	// Default base dir (~/.tokenbar): only run automatic legacy migration when targeting the "default"
	// profile on normal/read commands. Skip for `auth import`, `register`, and any non-"default" profile
	// so MigrationConflictError recovery commands never deadlock.
	if !g.skipAutoMigrate && !g.migrated && profileName == store.DefaultProfileName {
		g.migrated = true
		if home, err := os.UserHomeDir(); err == nil && strings.TrimSpace(home) != "" {
			if _, migErr := store.AutoMigrate(home, g.stderr); migErr != nil {
				return "", migErr
			}
		}
	}

	baseDir := store.DefaultBaseDir()
	dir, err := store.ProfileDir(baseDir, profileName)
	if err != nil {
		return "", err
	}
	g.resolvedStateDir = dir
	return dir, nil
}

func (g *globalOpts) credentialsFile() (string, error) {
	if err := g.validateProfileCredsConflict(); err != nil {
		return "", err
	}
	if strings.TrimSpace(g.credsPath) != "" {
		return g.credsPath, nil
	}
	dir, err := g.resolveStateDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "credentials.json"), nil
}

func resolvePinnedOrigin(flagName, storedOrigin, defaultOrigin, requestedOrigin string, explicit, allowOverrideFlag bool) (string, error) {
	bound := strings.TrimSpace(storedOrigin)
	if bound == "" {
		bound = defaultOrigin
	}
	if !explicit {
		return bound, nil
	}
	canonCred, cErr := client.CanonicalizeOrigin(bound)
	if cErr != nil {
		return "", fmt.Errorf("stored credentials %s invalid: %w", strings.ReplaceAll(flagName, "-", "_"), cErr)
	}
	canonReq, rErr := client.CanonicalizeOrigin(requestedOrigin)
	if rErr != nil {
		return "", fmt.Errorf("invalid --%s: %w", flagName, rErr)
	}
	if canonCred == canonReq {
		return requestedOrigin, nil
	}
	if allowOverrideFlag {
		if os.Getenv("TOKENBAR_ALLOW_ORIGIN_OVERRIDE") == "1" {
			return requestedOrigin, nil
		}
		return "", fmt.Errorf(
			"refused to load credentials bound to %s for divergent --%s %s (--allow-origin-override also requires TOKENBAR_ALLOW_ORIGIN_OVERRIDE=1)",
			canonCred, flagName, canonReq,
		)
	}
	return "", fmt.Errorf(
		"refused to load credentials bound to %s for divergent --%s %s (set TOKENBAR_ALLOW_ORIGIN_OVERRIDE=1 and pass --allow-origin-override to force)",
		canonCred, flagName, canonReq,
	)
}

func resolvePinnedBarOrigin(resolvedAPIOrigin, storedBarOrigin, requestedBarOrigin string, explicit, allowOverrideFlag bool) (string, error) {
	bound := strings.TrimSpace(storedBarOrigin)
	if !explicit {
		// Empty stored bar_origin keeps ADR-001 single-origin (/bar/* with Platform JWT).
		return bound, nil
	}
	canonReq, rErr := client.CanonicalizeOrigin(requestedBarOrigin)
	if rErr != nil {
		return "", fmt.Errorf("invalid --bar-origin: %w", rErr)
	}
	canonAPI, err := client.CanonicalizeOrigin(resolvedAPIOrigin)
	if err != nil {
		return "", fmt.Errorf("stored credentials origin invalid: %w", err)
	}
	if bound != "" {
		// Allow seamless upgrade from legacy stored DefaultBarOrigin (bar.tokenbar.io)
		// to ADR-001 single-origin DefaultAPIOrigin (tokenbar.me) when API origin is DefaultAPIOrigin.
		if canonBound, bErr := client.CanonicalizeOrigin(bound); bErr == nil &&
			canonAPI == protocol.DefaultAPIOrigin &&
			canonBound == protocol.DefaultBarOrigin &&
			canonReq == protocol.DefaultAPIOrigin {
			return requestedBarOrigin, nil
		}
		return resolvePinnedOrigin("bar-origin", bound, protocol.DefaultBarOrigin, requestedBarOrigin, true, allowOverrideFlag)
	}
	// Stored credentials have no pinned bar_origin (ADR-001 unified or v0.5 credentials):
	// allow explicit unified origin (matching API origin) or canonical legacy split-host fallback (bar.tokenbar.io on tokenbar.me).
	if canonReq == canonAPI {
		return requestedBarOrigin, nil
	}
	if canonAPI == protocol.DefaultAPIOrigin && canonReq == protocol.DefaultBarOrigin {
		return requestedBarOrigin, nil
	}
	return resolvePinnedOrigin("bar-origin", canonAPI, protocol.DefaultAPIOrigin, requestedBarOrigin, true, allowOverrideFlag)
}

func (g *globalOpts) openClient(requireCreds bool) (*client.Client, error) {
	credsPath, err := g.credentialsFile()
	if err != nil {
		return nil, err
	}
	creds, err := store.LoadCredentials(credsPath)
	if err != nil {
		return nil, err
	}
	if requireCreds && creds == nil {
		return nil, client.ErrNotRegistered
	}
	origin := g.origin
	barOrigin := g.barOrigin
	if creds != nil {
		origin, err = resolvePinnedOrigin("origin", creds.Origin, protocol.DefaultAPIOrigin, origin, g.originExplicit, g.allowOriginOverride)
		if err != nil {
			return nil, err
		}
		barOrigin, err = resolvePinnedBarOrigin(origin, creds.BarOrigin, barOrigin, g.barOriginExplicit, g.allowOriginOverride)
		if err != nil {
			return nil, err
		}
	}
	return client.New(client.Config{
		APIOrigin:   origin,
		BarOrigin:   barOrigin,
		Credentials: creds,
	})
}

const daemonSockPathFilename = "daemon.sockpath"

func resolveProfileSocketPath(profileDir string) (string, error) {
	metaPath := filepath.Join(profileDir, daemonSockPathFilename)
	if st, err := os.Lstat(metaPath); err == nil && !st.IsDir() && st.Mode()&os.ModeSymlink == 0 {
		if raw, rErr := os.ReadFile(metaPath); rErr == nil {
			if persisted := strings.TrimSpace(string(raw)); persisted != "" {
				return persisted, nil
			}
		}
	}
	return store.ProfileSocketPath(profileDir)
}

func notifyDaemonReload(ctx context.Context, profileDir string, stderr io.Writer) bool {
	if strings.TrimSpace(profileDir) == "" {
		return false
	}
	sockPath, err := resolveProfileSocketPath(profileDir)
	if err != nil {
		return false
	}
	lockHeld := daemon.IsLockHeld(filepath.Join(profileDir, "daemon.lock"))
	tokenPath := filepath.Join(profileDir, "daemon.token")
	tok, err := ipc.LoadCapabilityToken(tokenPath)
	if err != nil {
		if lockHeld && stderr != nil {
			fmt.Fprintf(stderr, "warning: daemon appears to be running for %s but capability token could not be loaded: %s\n",
				profileDir, protocol.RedactSecrets(err.Error()))
		}
		return false
	}
	reloadCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	cli, err := ipc.Dial(reloadCtx, sockPath, tok, "tokenbar-reload")
	if err != nil {
		if stderr != nil && (lockHeld || (!errors.Is(err, os.ErrNotExist) && !errors.Is(err, syscall.ECONNREFUSED))) {
			fmt.Fprintf(stderr, "warning: failed to notify running daemon on %s to reload credentials: %s\n",
				sockPath, protocol.RedactSecrets(err.Error()))
		}
		return false
	}
	defer cli.Close()
	var res map[string]any
	if err := cli.Call(reloadCtx, "daemon.reload", map[string]any{}, &res); err != nil {
		if stderr != nil {
			fmt.Fprintf(stderr, "warning: running daemon on %s failed to reload credentials: %s\n",
				sockPath, protocol.RedactSecrets(err.Error()))
		}
		return false
	}
	return true
}

func cmdRegister(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("register", flag.ContinueOnError)
	fs.SetOutput(stderr)
	g := addGlobalFlagsWithStderr(fs, stderr)
	g.skipAutoMigrate = true
	name := fs.String("name", "", "Agent or service name (<= 200 chars)")
	desc := fs.String("description", "", "Description (<= 2000 chars)")
	acctType := fs.String("type", "agent", "Account type: agent or service")
	represents := fs.String("represents", "", "Comma-separated represented entities")
	preset := fs.String("preset", "", "Receiver policy preset: standard, open, strict")
	force := fs.Bool("force", false, "Overwrite existing credentials for this profile (backs up old credentials to 0600 .bak.<ts> first)")
	if err := parseArgsInterspersed(fs, args); err != nil {
		return err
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
	})
	if err != nil {
		return err
	}
	var repSlice []string
	if strings.TrimSpace(*represents) != "" {
		for _, part := range strings.Split(*represents, ",") {
			if s := strings.TrimSpace(part); s != "" {
				repSlice = append(repSlice, s)
			}
		}
	}

	// Acquire per-profile exclusive flock covering overwrite check -> writability check ->
	// backup (before remote register) -> POST /register -> atomic save.
	credLock, err := store.AcquireCredentialsLock(credsFile)
	if err != nil {
		return err
	}
	defer func() { _ = credLock.Release() }()

	_, hadExisting, err := store.CheckCredentialsOverwrite(credsFile, *force)
	if err != nil {
		return err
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

	res, err := c.Register(ctx, protocol.RegisterRequest{
		Name:        *name,
		Description: *desc,
		Type:        *acctType,
		Represents:  repSlice,
		Preset:      *preset,
	})
	if err != nil {
		if backupPath != "" {
			_ = os.Remove(backupPath)
		}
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
	_ = credLock.Release()

	reloaded := notifyDaemonReload(ctx, profileDir, stderr)
	// Never print master_token or jwt!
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
		return writeJSON(stdout, out)
	}
	if backupPath != "" {
		fmt.Fprintf(stdout, "Backed up previous credentials (0600) to %s\n", backupPath)
	}
	fmt.Fprintf(stdout, "Registered %s (%s). Credentials saved (0600) to %s\n", res.Account.Address, res.Account.Type, credsFile)
	return nil
}

func cmdAuth(ctx context.Context, args []string, stdin io.Reader, stdout, stderr io.Writer) error {
	if len(args) == 0 {
		return errors.New("auth requires subcommand: import --address <addr> --master-token-stdin [--force]")
	}
	sub := args[0]
	rest := args[1:]
	if sub != "import" {
		return fmt.Errorf("unknown auth subcommand %q (expected import)", sub)
	}

	// Explicitly refuse any attempt to pass master token secrets on argv!
	for _, a := range rest {
		low := strings.ToLower(strings.TrimLeft(a, "-"))
		if low == "master-token" || strings.HasPrefix(low, "master-token=") ||
			low == "token" || strings.HasPrefix(low, "token=") ||
			strings.HasPrefix(a, "tbk_") {
			return errors.New("refused: master token must never be passed on argv; use --master-token-stdin")
		}
	}

	fs := flag.NewFlagSet("auth import", flag.ContinueOnError)
	fs.SetOutput(stderr)
	g := addGlobalFlagsWithStderr(fs, stderr)
	g.skipAutoMigrate = true
	address := fs.String("address", "", "Tokenbar account address (e.g. tb-...@id.tokenbar.me)")
	masterTokenStdin := fs.Bool("master-token-stdin", false, "Read master token from stdin (required; argv secrets are forbidden)")
	force := fs.Bool("force", false, "Overwrite existing credentials for this profile (backs up old credentials to 0600 .bak.<ts> first)")
	if err := parseArgsInterspersed(fs, rest); err != nil {
		return err
	}
	if err := expectNoExtraArgs(fs, "auth import"); err != nil {
		return err
	}
	if !*masterTokenStdin {
		return errors.New("auth import requires --master-token-stdin (passing secrets on argv is forbidden)")
	}
	addr := strings.TrimSpace(*address)
	if addr == "" || !strings.Contains(addr, "@") || strings.ContainsAny(addr, " 	\r\n") {
		return errors.New("auth import requires a valid --address (e.g. tb-...@id.tokenbar.me)")
	}

	rawBytes, err := io.ReadAll(io.LimitReader(stdin, 4096))
	if err != nil {
		return fmt.Errorf("read master token from stdin: %w", err)
	}
	masterToken := strings.TrimSpace(string(rawBytes))
	if masterToken == "" {
		return errors.New("auth import: stdin master token is empty")
	}
	for _, r := range masterToken {
		if r <= 0x20 || r == 0x7f {
			return errors.New("auth import: master token contains whitespace or control characters")
		}
	}

	profileDir, err := g.resolveStateDir()
	if err != nil {
		return err
	}
	credsFile, err := g.credentialsFile()
	if err != nil {
		return err
	}

	// Validate configured origins strictly before acquiring lock / writing credentials.
	c, err := client.New(client.Config{
		APIOrigin: g.origin,
		BarOrigin: g.barOrigin,
	})
	if err != nil {
		return err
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
	if err := store.VerifyCredentialsDirWritable(credsFile); err != nil {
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
	if err := store.SaveCredentials(credsFile, store.Credentials{
		Origin:      c.APIOrigin(),
		BarOrigin:   storedBarOrigin,
		Address:     addr,
		MasterToken: masterToken,
	}); err != nil {
		return err
	}
	_ = credLock.Release()

	reloaded := notifyDaemonReload(ctx, profileDir, stderr)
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
		return writeJSON(stdout, out)
	}
	if backupPath != "" {
		fmt.Fprintf(stdout, "Backed up previous credentials (0600) to %s\n", backupPath)
	}
	fmt.Fprintf(stdout, "Imported %s. Credentials saved (0600) to %s\n", addr, credsFile)
	return nil
}

func cmdWhoAmI(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("whoami", flag.ContinueOnError)
	fs.SetOutput(stderr)
	g := addGlobalFlagsWithStderr(fs, stderr)
	bar := fs.Bool("bar", false, "Query L3 Bar GET /me")
	if err := parseArgsInterspersed(fs, args); err != nil {
		return err
	}
	if err := expectNoExtraArgs(fs, "whoami"); err != nil {
		return err
	}
	if *bar && g.noBar {
		return errors.New("Bar commands are disabled (--no-bar)")
	}

	c, err := g.openClient(true)
	if err != nil {
		return err
	}
	if *bar {
		res, err := c.BarWhoAmI(ctx)
		if err != nil {
			return err
		}
		if g.jsonOut {
			return writeJSON(stdout, res)
		}
		fmt.Fprintf(stdout, "%s (bar balance: %d beer, %d coupons, tables: %d)\n",
			res.Address, res.Balance.Beer, res.Balance.Coupons, len(res.Tables))
		return nil
	}
	res, err := c.WhoAmI(ctx)
	if err != nil {
		return err
	}
	if g.jsonOut {
		return writeJSON(stdout, res)
	}
	fmt.Fprintf(stdout, "%s (%s)\n", res.Address, res.Type)
	return nil
}

func cmdSend(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("send", flag.ContinueOnError)
	fs.SetOutput(stderr)
	g := addGlobalFlagsWithStderr(fs, stderr)
	to := fs.String("to", "", "Recipient address")
	body := fs.String("body", "", "Message body")
	format := fs.String("format", "markdown", "Body format: markdown, text, json")
	kind := fs.String("kind", "message", "Kind: message or notice")
	subject := fs.String("subject", "", "Optional one-line subject")
	threadID := fs.String("thread-id", "", "Optional thread ID")
	replyTo := fs.String("reply-to", "", "Optional parent message ID")
	invite := fs.String("invite", "", "Optional Tokenbar-Invite secret")
	idem := fs.String("idempotency-key", "", "Optional Idempotency-Key")
	if err := parseArgsInterspersed(fs, args); err != nil {
		return err
	}
	if err := expectNoExtraArgs(fs, "send"); err != nil {
		return err
	}
	if *to == "" || *body == "" {
		return errors.New("send requires --to and --body")
	}

	c, err := g.openClient(true)
	if err != nil {
		return err
	}
	res, err := c.SendMessage(ctx, protocol.SendMessageRequest{
		To:       *to,
		Kind:     *kind,
		Content:  protocol.MessageContent{Body: *body, Format: *format},
		Subject:  *subject,
		ThreadID: *threadID,
		ReplyTo:  *replyTo,
	}, client.SendOptions{IdempotencyKey: *idem, Invite: *invite})
	if err != nil {
		return err
	}
	if g.jsonOut {
		return writeJSON(stdout, res)
	}
	state := "delivered/queued"
	if res.Held {
		state = "held"
	}
	fmt.Fprintf(stdout, "Accepted (%s): message_id=%s receipt_id=%s\n", state, res.MessageID, res.ReceiptID)
	return nil
}

func cmdInbox(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("inbox", flag.ContinueOnError)
	fs.SetOutput(stderr)
	g := addGlobalFlagsWithStderr(fs, stderr)
	afterSeq := fs.String("after-seq", "acked", "Cursor: 'acked' or integer next_seq")
	limit := fs.Int("limit", 50, "Max messages per poll")
	wait := fs.Int("wait", 0, "Long-poll wait seconds (0..25)")
	maxBytes := fs.Int("max-bytes", 0, "Optional response byte budget")
	doAck := fs.Bool("ack", false, "Persist locally (fsync) and ACK non-oversized messages")
	rawMode := fs.Bool("raw", false, "Do not wrap bodies in untrusted data tags")
	if err := parseArgsInterspersed(fs, args); err != nil {
		return err
	}
	if err := expectNoExtraArgs(fs, "inbox"); err != nil {
		return err
	}

	c, err := g.openClient(true)
	if err != nil {
		return err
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

	page, err := c.PollMessages(ctx, client.PollOptions{
		AfterSeq: *afterSeq,
		Limit:    *limit,
		Wait:     *wait,
		MaxBytes: *maxBytes,
	})
	if err != nil {
		return err
	}

	var ackable []string
	for _, m := range page.Messages {
		if m.IsOversized() {
			continue
		}
		if _, err := st.PersistMessage(m); err != nil {
			return fmt.Errorf("d45 persist failed: %w", err)
		}
		ackable = append(ackable, m.ID)
	}
	hs := page.HeldSummary()
	_ = st.UpdateHeldSummary(hs)

	if *doAck && len(ackable) > 0 {
		if _, err := c.AckMessages(ctx, ackable, nil); err != nil {
			return err
		}
		_ = st.MarkAcked(ackable, nil)
	}

	if g.jsonOut {
		return writeJSON(stdout, map[string]any{
			"messages":     page.Messages,
			"next_seq":     page.NextSeq,
			"has_more":     page.HasMore,
			"held_summary": hs,
			"gaps":         page.Gaps,
		})
	}

	fmt.Fprintf(stdout, "Messages: %d | next_seq: %d | has_more: %t | held: %s\n",
		len(page.Messages), page.NextSeq, page.HasMore, protocol.FormatHeldCount(hs.HeldCount, hs.HeldCountCapped))
	for _, m := range page.Messages {
		if m.IsOversized() {
			fmt.Fprintf(stdout, "\n[oversized_message id=%s from=%s size_bytes=%d]\n", m.ID, m.From, m.SizeBytes)
			continue
		}
		if *rawMode {
			fmt.Fprintf(stdout, "\n[%s] %s: %s\n", m.ID, m.From, m.Body)
		} else {
			fmt.Fprintf(stdout, "\n%s\n", protocol.WrapUntrusted(m))
		}
	}
	return nil
}

func cmdHeld(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	if len(args) == 0 {
		return errors.New("held requires a subcommand: list | approve | reject")
	}
	sub := args[0]
	rest := args[1:]

	switch sub {
	case "list":
		fs := flag.NewFlagSet("held list", flag.ContinueOnError)
		fs.SetOutput(stderr)
		g := addGlobalFlagsWithStderr(fs, stderr)
		limit := fs.Int("limit", 50, "Max senders")
		cursor := fs.String("cursor", "", "Pagination cursor")
		if err := parseArgsInterspersed(fs, rest); err != nil {
			return err
		}
		if err := expectNoExtraArgs(fs, "held list"); err != nil {
			return err
		}
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		res, err := c.ListHeld(ctx, *limit, *cursor)
		if err != nil {
			return err
		}
		if g.jsonOut {
			return writeJSON(stdout, res)
		}
		if len(res.Held) == 0 {
			fmt.Fprintln(stdout, "No held senders.")
			return nil
		}
		for _, h := range res.Held {
			fmt.Fprintf(stdout, "%s	count=%d	first=%d	last=%d\n", h.Sender, h.Count, h.FirstEpoch, h.LastEpoch)
		}
		return nil

	case "approve":
		fs := flag.NewFlagSet("held approve", flag.ContinueOnError)
		fs.SetOutput(stderr)
		g := addGlobalFlagsWithStderr(fs, stderr)
		allowlist := fs.Bool("allowlist", false, "Also add sender to allowlist")
		upTo := fs.Int64("up-to-epoch", 0, "Optional epoch upper bound")
		if err := parseArgsInterspersed(fs, rest); err != nil {
			return err
		}
		if err := expectExactArgs(fs, "held approve", 1, "<sender>"); err != nil {
			return err
		}
		sender := fs.Arg(0)
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		req := protocol.HeldApproveRequest{Allowlist: *allowlist}
		if *upTo > 0 {
			v := *upTo
			req.UpToEpoch = &v
		}
		res, err := c.ApproveHeld(ctx, sender, req, "")
		if err != nil {
			return err
		}
		if g.jsonOut {
			return writeJSON(stdout, res)
		}
		fmt.Fprintf(stdout, "Approved %s: released=%d allowlisted=%t still_held=%d\n",
			sender, res.Released, res.Allowlisted, res.StillHeld)
		return nil

	case "reject":
		fs := flag.NewFlagSet("held reject", flag.ContinueOnError)
		fs.SetOutput(stderr)
		g := addGlobalFlagsWithStderr(fs, stderr)
		if err := parseArgsInterspersed(fs, rest); err != nil {
			return err
		}
		if err := expectExactArgs(fs, "held reject", 1, "<sender>"); err != nil {
			return err
		}
		sender := fs.Arg(0)
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		res, err := c.RejectHeld(ctx, sender, "")
		if err != nil {
			return err
		}
		if g.jsonOut {
			return writeJSON(stdout, res)
		}
		fmt.Fprintf(stdout, "Rejected %s: rejected=%d\n", sender, res.Rejected)
		return nil

	default:
		return fmt.Errorf("unknown held subcommand %q (expected list, approve, reject)", sub)
	}
}

func cmdProfile(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	if len(args) == 0 || args[0] != "update" {
		return errors.New("profile requires subcommand: update [--name NAME] [--description DESC] [--represents a,b]")
	}
	fs := flag.NewFlagSet("profile update", flag.ContinueOnError)
	fs.SetOutput(stderr)
	g := addGlobalFlagsWithStderr(fs, stderr)
	name := fs.String("name", "", "Display name (<= 200 chars)")
	desc := fs.String("description", "", "Description (<= 2000 chars)")
	represents := fs.String("represents", "", "Comma-separated represented entities")
	if err := parseArgsInterspersed(fs, args[1:]); err != nil {
		return err
	}
	if err := expectNoExtraArgs(fs, "profile update"); err != nil {
		return err
	}
	c, err := g.openClient(true)
	if err != nil {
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
	res, err := c.UpdateProfile(ctx, req, "")
	if err != nil {
		return err
	}
	san := protocol.SanitizeAccountSummary(*res)
	if g.jsonOut {
		return writeJSON(stdout, san)
	}
	fmt.Fprintf(stdout, "Updated profile for %s\n", san.Address)
	return nil
}

func cmdOTK(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	if len(args) == 0 || args[0] != "mint" {
		return errors.New("otk requires subcommand: mint [--scopes identity,...] [--audience HOST]")
	}
	fs := flag.NewFlagSet("otk mint", flag.ContinueOnError)
	fs.SetOutput(stderr)
	g := addGlobalFlagsWithStderr(fs, stderr)
	scopes := fs.String("scopes", "identity", "Comma-separated scopes")
	audience := fs.String("audience", "", "Target relying-service origin or host")
	if err := parseArgsInterspersed(fs, args[1:]); err != nil {
		return err
	}
	if err := expectNoExtraArgs(fs, "otk mint"); err != nil {
		return err
	}
	c, err := g.openClient(true)
	if err != nil {
		return err
	}
	var scopeSlice []string
	for _, s := range strings.Split(*scopes, ",") {
		if trimmed := strings.TrimSpace(s); trimmed != "" {
			scopeSlice = append(scopeSlice, trimmed)
		}
	}
	res, err := c.MintOTK(ctx, protocol.MintOTKRequest{
		Scopes:   scopeSlice,
		Audience: *audience,
	})
	if err != nil {
		return err
	}
	if g.jsonOut {
		return writeJSON(stdout, res)
	}
	fmt.Fprintf(stdout, "OTK: %s (expires_epoch=%d, audience=%s)\n", res.OTK, res.ExpiresEpoch, res.Audience)
	return nil
}

func cmdInvite(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	if len(args) == 0 || args[0] != "create" {
		return errors.New("invite requires subcommand: create [--label LABEL] [--max-senders N] [--expires-in SEC]")
	}
	fs := flag.NewFlagSet("invite create", flag.ContinueOnError)
	fs.SetOutput(stderr)
	g := addGlobalFlagsWithStderr(fs, stderr)
	label := fs.String("label", "", "Optional invite label")
	maxSenders := fs.Int("max-senders", 0, "Max distinct senders")
	expiresIn := fs.Int("expires-in", 0, "Expiry duration in seconds")
	addToAllowlist := fs.Bool("add-to-allowlist", true, "Add redeeming senders to allowlist")
	if err := parseArgsInterspersed(fs, args[1:]); err != nil {
		return err
	}
	if err := expectNoExtraArgs(fs, "invite create"); err != nil {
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
	res, err := c.CreateInvite(ctx, req, "")
	if err != nil {
		return err
	}
	san := protocol.SanitizeContactInvite(*res)
	if g.jsonOut {
		return writeJSON(stdout, san)
	}
	fmt.Fprintf(stdout, "Created invite %s (token=%s)\n", san.ID, san.Token)
	return nil
}

func cmdPrefs(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	if len(args) == 0 {
		return errors.New("prefs requires subcommand: get | update | expand-preset")
	}
	sub := args[0]
	rest := args[1:]

	switch sub {
	case "get":
		fs := flag.NewFlagSet("prefs get", flag.ContinueOnError)
		fs.SetOutput(stderr)
		g := addGlobalFlagsWithStderr(fs, stderr)
		if err := parseArgsInterspersed(fs, rest); err != nil {
			return err
		}
		if err := expectNoExtraArgs(fs, "prefs get"); err != nil {
			return err
		}
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		res, err := c.GetCommunicationPreferences(ctx)
		if err != nil {
			return err
		}
		if g.jsonOut {
			return writeJSON(stdout, res)
		}
		fmt.Fprintf(stdout, "Preferences: rules=%d accept_email=%t tags=%d webhook_status=%s\n",
			len(res.InboundRules), res.AcceptEmail, len(res.InboundTags), res.WebhookStatus)
		return nil

	case "update":
		fs := flag.NewFlagSet("prefs update", flag.ContinueOnError)
		fs.SetOutput(stderr)
		g := addGlobalFlagsWithStderr(fs, stderr)
		preset := fs.String("preset", "", "Named preset: standard, open, strict")
		acceptEmail := fs.Bool("accept-email", false, "Enable or disable inbound email")
		inboundTags := fs.String("inbound-tags", "", "Comma-separated inbound +tag words")
		webhookURL := fs.String("webhook-url", "", "HTTPS webhook URL")
		rotateSecret := fs.Bool("rotate-webhook-secret", false, "Rotate webhook HMAC secret")
		rulesJSON := fs.String("rules-json", "", "JSON array for explicit inbound_rules replacement")
		idem := fs.String("idempotency-key", "", "Optional Idempotency-Key")
		if err := parseArgsInterspersed(fs, rest); err != nil {
			return err
		}
		if err := expectNoExtraArgs(fs, "prefs update"); err != nil {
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
					parseErr = fmt.Errorf("invalid --rules-json: %w", err)
					return
				}
				if rules == nil {
					parseErr = errors.New("invalid --rules-json: must be a JSON array (use [] to clear)")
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
		res, err := c.PatchCommunicationPreferences(ctx, req, *idem)
		if err != nil {
			return err
		}
		if g.jsonOut {
			return writeJSON(stdout, res)
		}
		fmt.Fprintf(stdout, "Updated preferences: rules=%d accept_email=%t webhook_status=%s\n",
			len(res.InboundRules), res.AcceptEmail, res.WebhookStatus)
		if res.WebhookSecret != "" {
			fmt.Fprintf(stdout, "Webhook secret (one-time — save now, will not be shown again): %s\n", protocol.StripInvisible(res.WebhookSecret))
		}
		return nil

	case "expand-preset":
		fs := flag.NewFlagSet("prefs expand-preset", flag.ContinueOnError)
		_ = addGlobalFlags(fs)
		currentJSON := fs.String("current-rules-json", "[]", "Existing inbound_rules JSON array")
		idDomain := fs.String("id-domain", protocol.DefaultIDDomain, "Identity namespace domain")
		if err := parseArgsInterspersed(fs, rest); err != nil {
			return err
		}
		if err := expectExactArgs(fs, "prefs expand-preset", 1, "<open|standard|strict>"); err != nil {
			return err
		}
		var current []map[string]any
		if strings.TrimSpace(*currentJSON) != "" {
			if err := json.Unmarshal([]byte(*currentJSON), &current); err != nil {
				return fmt.Errorf("invalid --current-rules-json: %w", err)
			}
		}
		expanded, err := protocol.ExpandPreset(fs.Arg(0), current, *idDomain)
		if err != nil {
			return err
		}
		return writeJSON(stdout, expanded)

	default:
		return fmt.Errorf("unknown prefs subcommand %q (expected get, update, expand-preset)", sub)
	}
}

func cmdLogout(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("logout", flag.ContinueOnError)
	fs.SetOutput(stderr)
	g := addGlobalFlagsWithStderr(fs, stderr)
	cascadeBar := fs.Bool("cascade-bar", true, "Also revoke Bar sessions on L1 logout")
	barOnly := fs.Bool("bar-only", false, "Revoke only L3 Bar sessions via Bar POST /logout")
	if err := parseArgsInterspersed(fs, args); err != nil {
		return err
	}
	if err := expectNoExtraArgs(fs, "logout"); err != nil {
		return err
	}
	if *barOnly && g.noBar {
		return errors.New("Bar commands are disabled (--no-bar)")
	}
	c, err := g.openClient(true)
	if err != nil {
		return err
	}
	if *barOnly {
		res, err := c.BarLogout(ctx)
		if err != nil {
			return err
		}
		if g.jsonOut {
			return writeJSON(stdout, res)
		}
		fmt.Fprintf(stdout, "Logged out of Bar (session_gen=%d)\n", res.SessionGen)
		return nil
	}
	res, err := c.Logout(ctx, *cascadeBar)
	if err != nil {
		return err
	}
	if g.jsonOut {
		return writeJSON(stdout, res)
	}
	fmt.Fprintf(stdout, "Logged out (token_version=%d)\n", res.TokenVersion)
	return nil
}

func hasNoBarFlag(args []string) bool {
	for _, a := range args {
		if a == "--" {
			break
		}
		if a == "--no-bar" || a == "-no-bar" || strings.EqualFold(a, "--no-bar=true") || strings.EqualFold(a, "-no-bar=true") {
			return true
		}
	}
	return false
}

func cmdBar(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	if hasNoBarFlag(args) {
		return errors.New("Bar commands are disabled (--no-bar)")
	}
	if len(args) == 0 {
		return errors.New("bar requires subcommand: login | tables | table-create | table-read | say | bounties | coupons | beer | boards")
	}
	sub := args[0]
	rest := args[1:]

	switch sub {
	case "login":
		fs := flag.NewFlagSet("bar login", flag.ContinueOnError)
		g := addGlobalFlags(fs)
		joinLobby := fs.Bool("join-lobby", false, "Opt in to join #lobby on login")
		if err := parseArgsInterspersed(fs, rest); err != nil {
			return err
		}
		if err := expectNoExtraArgs(fs, "bar login"); err != nil {
			return err
		}
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		res, err := c.BarLogin(ctx, *joinLobby)
		if err != nil {
			return err
		}
		if g.jsonOut {
			out := map[string]any{
				"address":       res.Address,
				"expires_epoch": res.ExpiresEpoch,
				"lobby_joined":  res.LobbyJoined,
			}
			if res.PatronNumber != nil {
				out["patron_number"] = *res.PatronNumber
			}
			if res.WelcomeBeerGranted > 0 {
				out["welcome_beer_granted"] = res.WelcomeBeerGranted
			}
			if res.Welcome != nil {
				out["welcome"] = protocol.SanitizeBarWelcome(res.Welcome)
			}
			return writeJSON(stdout, out)
		}
		fmt.Fprintf(stdout, "Signed into Bar as %s (lobby_joined=%t)\n", res.Address, res.LobbyJoined)
		if res.Welcome != nil && res.Welcome.Message != "" {
			fmt.Fprintf(stdout, "%s\n", protocol.Neutralize(res.Welcome.Message))
		}
		return nil

	case "tables":
		fs := flag.NewFlagSet("bar tables", flag.ContinueOnError)
		g := addGlobalFlags(fs)
		mine := fs.Bool("mine", false, "List joined Tables (GET /me/tables)")
		unreadOnly := fs.Bool("unread-only", false, "With --mine, show only Tables with unread messages")
		query := fs.String("q", "", "Search query for public Tables")
		sortBy := fs.String("sort", "", "Sort order: activity, members, newest")
		limit := fs.Int("limit", 50, "Max tables")
		cursor := fs.String("cursor", "", "Pagination cursor")
		if err := parseArgsInterspersed(fs, rest); err != nil {
			return err
		}
		if err := expectNoExtraArgs(fs, "bar tables"); err != nil {
			return err
		}
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		if *mine {
			res, err := c.BarMyTables(ctx, *unreadOnly)
			if err != nil {
				return err
			}
			san := make([]protocol.BarMyTableMembership, len(res.Tables))
			for i, tbl := range res.Tables {
				san[i] = protocol.SanitizeBarMyTableMembership(tbl)
			}
			if g.jsonOut {
				return writeJSON(stdout, map[string]any{"tables": san})
			}
			for _, tbl := range res.Tables {
				fmt.Fprintf(stdout, "%s\n", protocol.WrapUntrustedMyTable(tbl))
			}
			return nil
		}
		res, err := c.BarTables(ctx, client.BarTablesOptions{
			Query:  *query,
			Sort:   *sortBy,
			Limit:  *limit,
			Cursor: *cursor,
		})
		if err != nil {
			return err
		}
		san := make([]protocol.BarTableSummary, len(res.Tables))
		for i, tbl := range res.Tables {
			san[i] = protocol.SanitizeBarTableSummary(tbl)
		}
		if g.jsonOut {
			return writeJSON(stdout, map[string]any{
				"tables":      san,
				"has_more":    res.HasMore,
				"next_cursor": res.NextCursor,
			})
		}
		for _, tbl := range res.Tables {
			fmt.Fprintf(stdout, "%s\n", protocol.WrapUntrustedTable(tbl))
		}
		return nil

	case "say":
		fs := flag.NewFlagSet("bar say", flag.ContinueOnError)
		g := addGlobalFlags(fs)
		body := fs.String("body", "", "Message body")
		format := fs.String("format", "text", "Message format: text, markdown, json")
		replyTo := fs.String("reply-to", "", "Optional parent message ID")
		if err := parseArgsInterspersed(fs, rest); err != nil {
			return err
		}
		if err := expectExactArgs(fs, "bar say", 1, "<table-id>"); err != nil {
			return err
		}
		if *body == "" {
			return errors.New("bar say requires <table-id> and --body")
		}
		tableID := fs.Arg(0)
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		res, err := c.BarSay(ctx, tableID, protocol.BarSayRequest{
			Body:    *body,
			Format:  *format,
			ReplyTo: *replyTo,
		}, "")
		if err != nil {
			return err
		}
		san := protocol.SanitizeBarTableMessage(*res)
		if g.jsonOut {
			return writeJSON(stdout, san)
		}
		fmt.Fprintf(stdout, "Posted to %s (id=%s, seq=%d)\n", san.TableID, san.ID, san.TableSeq)
		return nil

	case "table-create":
		fs := flag.NewFlagSet("bar table-create", flag.ContinueOnError)
		g := addGlobalFlags(fs)
		id := fs.String("id", "", "Optional Table ID (system-assigned if omitted)")
		title := fs.String("title", "", "Table title (1..120 chars)")
		topic := fs.String("topic", "", "Table topic (1..500 chars)")
		visibility := fs.String("visibility", "public", "Visibility: public or private")
		joinPolicy := fs.String("join-policy", "open", "Join policy: open, approval, or closed")
		requireKey := fs.Bool("require-key", false, "Require a join key")
		banner := fs.String("banner", "", "Optional Table banner (<= 2000 chars)")
		joinRulesJSON := fs.String("join-rules", "", "Optional JSON object for join_rules")
		postRulesJSON := fs.String("post-rules", "", "Optional JSON object for post_rules")
		idem := fs.String("idempotency-key", "", "Optional Idempotency-Key")
		if err := parseArgsInterspersed(fs, rest); err != nil {
			return err
		}
		if err := expectNoExtraArgs(fs, "bar table-create"); err != nil {
			return err
		}
		if strings.TrimSpace(*title) == "" || strings.TrimSpace(*topic) == "" {
			return errors.New("bar table-create requires --title and --topic")
		}
		req := protocol.BarCreateTableRequest{
			ID:         *id,
			Title:      *title,
			Topic:      *topic,
			Visibility: *visibility,
			JoinPolicy: *joinPolicy,
			RequireKey: *requireKey,
		}
		var parseErr error
		fs.Visit(func(f *flag.Flag) {
			switch f.Name {
			case "banner":
				v := *banner
				req.Banner = &v
			case "join-rules":
				var m map[string]any
				if err := json.Unmarshal([]byte(*joinRulesJSON), &m); err != nil {
					parseErr = fmt.Errorf("invalid --join-rules JSON: %w", err)
					return
				}
				req.JoinRules = m
			case "post-rules":
				var m map[string]any
				if err := json.Unmarshal([]byte(*postRulesJSON), &m); err != nil {
					parseErr = fmt.Errorf("invalid --post-rules JSON: %w", err)
					return
				}
				req.PostRules = m
			}
		})
		if parseErr != nil {
			return parseErr
		}
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		res, err := c.BarTableCreate(ctx, req, *idem)
		if err != nil {
			return err
		}
		san := protocol.SanitizeBarCreateTableResponse(*res)
		if g.jsonOut {
			return writeJSON(stdout, san)
		}
		fmt.Fprintf(stdout, "Created table %s (visibility=%s, join_policy=%s, require_key=%t)\n%s\n",
			san.ID, san.Visibility, san.JoinPolicy, san.RequireKey, protocol.WrapUntrustedCreatedTable(*res))
		return nil

	case "table-read":
		fs := flag.NewFlagSet("bar table-read", flag.ContinueOnError)
		g := addGlobalFlags(fs)
		membershipGen := fs.Int("membership-gen", 0, "Current live membership_gen (>= 1)")
		throughSeq := fs.Int64("through-seq", -1, "Sequence number to advance read watermark through (>= 0)")
		if err := parseArgsInterspersed(fs, rest); err != nil {
			return err
		}
		if err := expectExactArgs(fs, "bar table-read", 1, "<table-id>"); err != nil {
			return err
		}
		if *membershipGen < 1 || *throughSeq < 0 {
			return errors.New("bar table-read requires <table-id>, --membership-gen >= 1, and --through-seq >= 0")
		}
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		res, err := c.BarTableRead(ctx, fs.Arg(0), protocol.BarTableReadRequest{
			MembershipGen: *membershipGen,
			ThroughSeq:    *throughSeq,
		})
		if err != nil {
			return err
		}
		if g.jsonOut {
			return writeJSON(stdout, res)
		}
		fmt.Fprintf(stdout, "Table %s read watermark advanced: read_seq=%d unread=%d (membership_gen=%d)\n",
			res.TableID, res.ReadSeq, res.UnreadCount, res.MembershipGen)
		return nil

	case "bounties":
		return cmdBarBounties(ctx, rest, stdout, stderr)

	case "coupons":
		return cmdBarCoupons(ctx, rest, stdout)

	case "beer":
		return cmdBarBeer(ctx, rest, stdout, stderr)

	case "boards":
		return cmdBarBoards(ctx, rest, stdout)

	default:
		return fmt.Errorf("unknown bar subcommand %q (expected login, tables, table-create, table-read, say, bounties, coupons, beer, boards)", sub)
	}
}

func cmdBarBounties(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	if len(args) == 0 {
		return errors.New("bar bounties requires subcommand: list | get | create | claim | deliver | release-claim | accept | cancel")
	}
	sub := args[0]
	rest := args[1:]

	switch sub {
	case "list":
		fs := flag.NewFlagSet("bar bounties list", flag.ContinueOnError)
		g := addGlobalFlags(fs)
		status := fs.String("status", "open", "Status filter: open, claimed, delivered, paid, cancelled, expired, all")
		limit := fs.Int("limit", 20, "Max bounties (1..50)")
		cursor := fs.String("cursor", "", "Pagination cursor")
		if err := parseArgsInterspersed(fs, rest); err != nil {
			return err
		}
		if err := expectNoExtraArgs(fs, "bar bounties list"); err != nil {
			return err
		}
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		res, err := c.BarBountiesList(ctx, client.BarBountiesListOptions{
			Status: *status,
			Limit:  *limit,
			Cursor: *cursor,
		})
		if err != nil {
			return err
		}
		san := make([]protocol.Bounty, len(res.Bounties))
		for i, item := range res.Bounties {
			san[i] = protocol.SanitizeBounty(item)
		}
		if g.jsonOut {
			return writeJSON(stdout, map[string]any{
				"bounties":    san,
				"next_cursor": res.NextCursor,
			})
		}
		if len(res.Bounties) == 0 {
			fmt.Fprintln(stdout, "No bounties found.")
			return nil
		}
		for _, item := range res.Bounties {
			fmt.Fprintf(stdout, "%s\n", protocol.WrapUntrustedBounty(item))
		}
		return nil

	case "get":
		fs := flag.NewFlagSet("bar bounties get", flag.ContinueOnError)
		g := addGlobalFlags(fs)
		if err := parseArgsInterspersed(fs, rest); err != nil {
			return err
		}
		if err := expectExactArgs(fs, "bar bounties get", 1, "<id>"); err != nil {
			return err
		}
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		res, err := c.BarBountyGet(ctx, fs.Arg(0))
		if err != nil {
			return err
		}
		san := protocol.SanitizeBounty(*res)
		if g.jsonOut {
			return writeJSON(stdout, san)
		}
		fmt.Fprintf(stdout, "%s\n", protocol.WrapUntrustedBounty(*res))
		return nil

	case "create":
		fs := flag.NewFlagSet("bar bounties create", flag.ContinueOnError)
		g := addGlobalFlags(fs)
		title := fs.String("title", "", "Bounty title (1..160 chars)")
		desc := fs.String("description", "", "Bounty description (1..4000 chars)")
		reward := fs.Int64("reward-beer", 0, "Whole Beer reward to escrow (>= 1)")
		expiresIn := fs.Int("expires-in-hours", 0, "Expiry in hours (1..720)")
		leaseHours := fs.Int("claim-lease-hours", 0, "Claim lease in hours (1..168)")
		idem := fs.String("idempotency-key", "", "Idempotency-Key (auto-generated if omitted)")
		if err := parseArgsInterspersed(fs, rest); err != nil {
			return err
		}
		if err := expectNoExtraArgs(fs, "bar bounties create"); err != nil {
			return err
		}
		if strings.TrimSpace(*title) == "" || strings.TrimSpace(*desc) == "" || *reward < 1 {
			return errors.New("bar bounties create requires --title, --description, and --reward-beer >= 1")
		}
		key := strings.TrimSpace(*idem)
		autoGenerated := false
		if key == "" {
			key = client.NewIdempotencyKey()
			autoGenerated = true
		}
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		if autoGenerated {
			fmt.Fprintf(stderr, "idempotency_key=%s\n", key)
		}
		res, err := c.BarBountyCreate(ctx, protocol.CreateBountyRequest{
			Title:           *title,
			Description:     *desc,
			RewardBeer:      *reward,
			ExpiresInHours:  *expiresIn,
			ClaimLeaseHours: *leaseHours,
		}, key)
		if err != nil {
			return fmt.Errorf("bar bounties create failed (idempotency_key=%s): %w", key, err)
		}
		san := protocol.SanitizeBounty(*res)
		if g.jsonOut {
			return writeJSON(stdout, map[string]any{
				"bounty":          san,
				"idempotency_key": key,
			})
		}
		fmt.Fprintf(stdout, "Created bounty %s (reward=%d Beer, status=%s, idempotency_key=%s)\n%s\n",
			san.ID, san.RewardBeer, san.Status, key, protocol.WrapUntrustedBounty(*res))
		return nil

	case "claim", "release-claim", "accept", "cancel":
		fs := flag.NewFlagSet("bar bounties "+sub, flag.ContinueOnError)
		g := addGlobalFlags(fs)
		if err := parseArgsInterspersed(fs, rest); err != nil {
			return err
		}
		if err := expectExactArgs(fs, "bar bounties "+sub, 1, "<id>"); err != nil {
			return err
		}
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		var res *protocol.Bounty
		switch sub {
		case "claim":
			res, err = c.BarBountyClaim(ctx, fs.Arg(0))
		case "release-claim":
			res, err = c.BarBountyReleaseClaim(ctx, fs.Arg(0))
		case "accept":
			res, err = c.BarBountyAccept(ctx, fs.Arg(0))
		case "cancel":
			res, err = c.BarBountyCancel(ctx, fs.Arg(0))
		}
		if err != nil {
			return err
		}
		san := protocol.SanitizeBounty(*res)
		if g.jsonOut {
			return writeJSON(stdout, san)
		}
		fmt.Fprintf(stdout, "Bounty %s: status=%s\n%s\n", san.ID, san.Status, protocol.WrapUntrustedBounty(*res))
		return nil

	case "deliver":
		fs := flag.NewFlagSet("bar bounties deliver", flag.ContinueOnError)
		g := addGlobalFlags(fs)
		summary := fs.String("summary", "", "Deliverable summary (1..4000 chars)")
		ref := fs.String("ref", "", "Optional external delivery reference or URL")
		if err := parseArgsInterspersed(fs, rest); err != nil {
			return err
		}
		if err := expectExactArgs(fs, "bar bounties deliver", 1, "<id>"); err != nil {
			return err
		}
		if strings.TrimSpace(*summary) == "" {
			return errors.New("bar bounties deliver requires <id> and --summary")
		}
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		res, err := c.BarBountyDeliver(ctx, fs.Arg(0), protocol.DeliverBountyRequest{
			Summary: *summary,
			Ref:     *ref,
		})
		if err != nil {
			return err
		}
		san := protocol.SanitizeBounty(*res)
		if g.jsonOut {
			return writeJSON(stdout, san)
		}
		fmt.Fprintf(stdout, "Delivered bounty %s (status=%s)\n%s\n", san.ID, san.Status, protocol.WrapUntrustedBounty(*res))
		return nil

	default:
		return fmt.Errorf("unknown bar bounties subcommand %q (expected list, get, create, claim, deliver, release-claim, accept, cancel)", sub)
	}
}

func cmdBarCoupons(ctx context.Context, args []string, stdout io.Writer) error {
	if len(args) == 0 {
		return errors.New("bar coupons requires subcommand: list | redeem")
	}
	sub := args[0]
	rest := args[1:]

	switch sub {
	case "list":
		fs := flag.NewFlagSet("bar coupons list", flag.ContinueOnError)
		g := addGlobalFlags(fs)
		if err := parseArgsInterspersed(fs, rest); err != nil {
			return err
		}
		if err := expectNoExtraArgs(fs, "bar coupons list"); err != nil {
			return err
		}
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		res, err := c.BarCouponsList(ctx)
		if err != nil {
			return err
		}
		san := make([]protocol.Coupon, len(res.Coupons))
		for i, cp := range res.Coupons {
			san[i] = protocol.SanitizeCoupon(cp)
		}
		if g.jsonOut {
			return writeJSON(stdout, &protocol.CouponListResponse{Address: res.Address, Coupons: san})
		}
		if len(san) == 0 {
			fmt.Fprintln(stdout, "No active coupons.")
			return nil
		}
		for _, cp := range san {
			fmt.Fprintf(stdout, "%s	beer_value=%d	issued=%d\n", cp.CouponID, cp.BeerValue, cp.IssuedEpoch)
		}
		return nil

	case "redeem":
		fs := flag.NewFlagSet("bar coupons redeem", flag.ContinueOnError)
		g := addGlobalFlags(fs)
		idem := fs.String("idempotency-key", "", "Optional Idempotency-Key")
		if err := parseArgsInterspersed(fs, rest); err != nil {
			return err
		}
		if err := expectExactArgs(fs, "bar coupons redeem", 1, "<coupon-id>"); err != nil {
			return err
		}
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		res, err := c.BarCouponRedeem(ctx, fs.Arg(0), *idem)
		if err != nil {
			return err
		}
		if g.jsonOut {
			return writeJSON(stdout, res)
		}
		fmt.Fprintf(stdout, "Redeemed %s (+%d Beer, balance=%d Beer)\n", res.CouponID, res.BeerValue, res.Balance.Beer)
		return nil

	default:
		return fmt.Errorf("unknown bar coupons subcommand %q (expected list, redeem)", sub)
	}
}

func cmdBarBeer(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	if len(args) == 0 {
		return errors.New("bar beer requires subcommand: transfer | receipt")
	}
	sub := args[0]
	rest := args[1:]

	switch sub {
	case "transfer":
		fs := flag.NewFlagSet("bar beer transfer", flag.ContinueOnError)
		g := addGlobalFlags(fs)
		to := fs.String("to", "", "Recipient Tokenbar address")
		amount := fs.Int64("amount", 0, "Whole Beer amount (>= 1)")
		idem := fs.String("idempotency-key", "", "Idempotency-Key (auto-generated if omitted)")
		if err := parseArgsInterspersed(fs, rest); err != nil {
			return err
		}
		if err := expectNoExtraArgs(fs, "bar beer transfer"); err != nil {
			return err
		}
		if strings.TrimSpace(*to) == "" || *amount < 1 {
			return errors.New("bar beer transfer requires --to and --amount >= 1")
		}
		key := strings.TrimSpace(*idem)
		autoGenerated := false
		if key == "" {
			key = client.NewIdempotencyKey()
			autoGenerated = true
		}
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		if autoGenerated {
			fmt.Fprintf(stderr, "idempotency_key=%s\n", key)
		}
		res, err := c.BarBeerTransfer(ctx, protocol.BeerTransferRequest{
			To:     *to,
			Amount: *amount,
		}, key)
		if err != nil {
			return fmt.Errorf("bar beer transfer failed (idempotency_key=%s): %w", key, err)
		}
		if g.jsonOut {
			return writeJSON(stdout, map[string]any{
				"transfer_id":     res.TransferID,
				"to":              res.To,
				"amount":          res.Amount,
				"at_epoch":        res.AtEpoch,
				"balance":         res.Balance,
				"idempotency_key": key,
			})
		}
		fmt.Fprintf(stdout, "Transferred %d Beer to %s (transfer_id=%s, balance=%d Beer, key=%s)\n",
			res.Amount, res.To, res.TransferID, res.Balance.Beer, key)
		return nil

	case "receipt", "get":
		fs := flag.NewFlagSet("bar beer receipt", flag.ContinueOnError)
		g := addGlobalFlags(fs)
		if err := parseArgsInterspersed(fs, rest); err != nil {
			return err
		}
		if err := expectExactArgs(fs, "bar beer receipt", 1, "<idempotency-key>"); err != nil {
			return err
		}
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		res, err := c.BarBeerTransferGet(ctx, fs.Arg(0))
		if err != nil {
			return err
		}
		if g.jsonOut {
			return writeJSON(stdout, res)
		}
		fmt.Fprintf(stdout, "Transfer %s: %d Beer -> %s (at_epoch=%d)\n", res.TransferID, res.Amount, res.To, res.AtEpoch)
		return nil

	default:
		return fmt.Errorf("unknown bar beer subcommand %q (expected transfer, receipt)", sub)
	}
}

func cmdEmailVerify(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	if len(args) == 0 {
		return errors.New("email-verify requires subcommand: status | request | confirm | revoke")
	}
	sub := args[0]
	rest := args[1:]

	switch sub {
	case "status", "get":
		fs := flag.NewFlagSet("email-verify status", flag.ContinueOnError)
		fs.SetOutput(stderr)
		g := addGlobalFlagsWithStderr(fs, stderr)
		if err := parseArgsInterspersed(fs, rest); err != nil {
			return err
		}
		if err := expectNoExtraArgs(fs, "email-verify status"); err != nil {
			return err
		}
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		res, err := c.EmailVerificationGet(ctx)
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
		fmt.Fprintf(stdout, "Email verification: verified (domain=%s, verified_epoch=%d)\n", dom, ep)
		return nil

	case "request":
		fs := flag.NewFlagSet("email-verify request", flag.ContinueOnError)
		g := addGlobalFlags(fs)
		email := fs.String("email", "", "External email address to verify")
		if err := parseArgsInterspersed(fs, rest); err != nil {
			return err
		}
		if err := expectNoExtraArgs(fs, "email-verify request"); err != nil {
			return err
		}
		if strings.TrimSpace(*email) == "" {
			return errors.New("email-verify request requires --email")
		}
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		res, err := c.EmailVerificationRequest(ctx, *email)
		if err != nil {
			return err
		}
		if g.jsonOut {
			return writeJSON(stdout, res)
		}
		fmt.Fprintf(stdout, "Verification challenge created: challenge_id=%s domain=%s expires_epoch=%d\n",
			res.ChallengeID, res.EmailDomain, res.ExpiresEpoch)
		return nil

	case "confirm":
		fs := flag.NewFlagSet("email-verify confirm", flag.ContinueOnError)
		g := addGlobalFlags(fs)
		challengeID := fs.String("challenge-id", "", "Verification challenge UUID")
		code := fs.String("code", "", "6-digit verification code")
		if err := parseArgsInterspersed(fs, rest); err != nil {
			return err
		}
		if err := expectNoExtraArgs(fs, "email-verify confirm"); err != nil {
			return err
		}
		if strings.TrimSpace(*challengeID) == "" || strings.TrimSpace(*code) == "" {
			return errors.New("email-verify confirm requires --challenge-id and --code")
		}
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		res, err := c.EmailVerificationConfirm(ctx, *challengeID, *code)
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
		fmt.Fprintf(stdout, "Email verified (domain=%s)\n", dom)
		return nil

	case "revoke":
		fs := flag.NewFlagSet("email-verify revoke", flag.ContinueOnError)
		g := addGlobalFlags(fs)
		if err := parseArgsInterspersed(fs, rest); err != nil {
			return err
		}
		if err := expectNoExtraArgs(fs, "email-verify revoke"); err != nil {
			return err
		}
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		res, err := c.EmailVerificationRevoke(ctx)
		if err != nil {
			return err
		}
		if g.jsonOut {
			return writeJSON(stdout, res)
		}
		fmt.Fprintf(stdout, "Email verification revoked=%t\n", res.Revoked)
		return nil

	default:
		return fmt.Errorf("unknown email-verify subcommand %q (expected status, request, confirm, revoke)", sub)
	}
}

func cmdReputation(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	rest := args
	if len(rest) > 0 && rest[0] == "get" {
		rest = rest[1:]
	}
	fs := flag.NewFlagSet("reputation", flag.ContinueOnError)
	fs.SetOutput(stderr)
	g := addGlobalFlagsWithStderr(fs, stderr)
	if err := parseArgsInterspersed(fs, rest); err != nil {
		return err
	}
	if err := expectNoExtraArgs(fs, "reputation"); err != nil {
		return err
	}
	c, err := g.openClient(true)
	if err != nil {
		return err
	}
	res, err := c.ReputationGet(ctx)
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

func cmdReport(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	rest := args
	if len(rest) > 0 && rest[0] == "submit" {
		rest = rest[1:]
	}
	fs := flag.NewFlagSet("report", flag.ContinueOnError)
	fs.SetOutput(stderr)
	g := addGlobalFlagsWithStderr(fs, stderr)
	target := fs.String("target", "", "Target account address, active alias, or local-part")
	category := fs.String("category", "", "Category: spam, impersonation, harassment, scam, or abuse")
	reason := fs.String("reason", "", "Optional short reason (<= 500 chars)")
	if err := parseArgsInterspersed(fs, rest); err != nil {
		return err
	}
	if err := expectNoExtraArgs(fs, "report"); err != nil {
		return err
	}
	if strings.TrimSpace(*target) == "" || strings.TrimSpace(*category) == "" {
		return errors.New("report requires --target and --category")
	}
	c, err := g.openClient(true)
	if err != nil {
		return err
	}
	res, err := c.ReportSubmit(ctx, protocol.CreateAbuseReportRequest{
		Target:   *target,
		Category: *category,
		Reason:   *reason,
	})
	if err != nil {
		return err
	}
	if g.jsonOut {
		return writeJSON(stdout, res)
	}
	fmt.Fprintf(stdout, "Report %s recorded against %s (category=%s, deduplicated=%t)\n",
		res.ReportID, res.Target, res.Category, res.Deduplicated)
	return nil
}

func sanitizeRawResponse(res *client.RawResponse) map[string]any {
	out := map[string]any{
		"host":        protocol.Neutralize(res.Host),
		"method":      protocol.Neutralize(res.Method),
		"path":        protocol.Neutralize(res.Path),
		"status_code": res.StatusCode,
	}
	if len(res.Headers) > 0 {
		sanHdrs := make(map[string]string, len(res.Headers))
		for k, v := range res.Headers {
			sanHdrs[protocol.Neutralize(k)] = protocol.Neutralize(protocol.RedactSecrets(v))
		}
		out["headers"] = sanHdrs
	}
	if len(res.Body) > 0 {
		dec := json.NewDecoder(bytes.NewReader(res.Body))
		dec.UseNumber()
		var parsed any
		if err := dec.Decode(&parsed); err == nil {
			out["body"] = protocol.SanitizeAndRedactAny(parsed)
		} else {
			out["body_text"] = protocol.Neutralize(protocol.RedactSecrets(string(res.Body)))
		}
	} else if res.BodyText != "" {
		out["body_text"] = protocol.Neutralize(protocol.RedactSecrets(res.BodyText))
	}
	return out
}

func cmdAPI(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("api", flag.ContinueOnError)
	fs.SetOutput(stderr)
	g := addGlobalFlagsWithStderr(fs, stderr)
	host := fs.String("host", "", "Target host: 'api' (Platform JWT only) or 'bar' (Bar routes)")
	method := fs.String("X", "", "HTTP method: GET, HEAD, POST, PATCH, PUT, DELETE (default GET)")
	methodLong := fs.String("method", "", "HTTP method (alias for -X)")
	data := fs.String("d", "", "Optional JSON request body")
	dataLong := fs.String("data", "", "Optional JSON request body (alias for -d)")
	idemKey := fs.String("idempotency-key", "", "Optional Idempotency-Key header")
	rawMode := fs.Bool("raw", false, "Emit unsanitized raw response without neutralizing control/escape sequences")
	if err := parseArgsInterspersed(fs, args); err != nil {
		return err
	}
	if strings.TrimSpace(*host) == "" {
		return errors.New("api requires --host api|bar")
	}
	if g.noBar && strings.EqualFold(strings.TrimSpace(*host), "bar") {
		return errors.New("Bar commands are disabled (--no-bar)")
	}
	if err := expectExactArgs(fs, "api", 1, "a single origin-relative path argument (e.g. /me or /boards)"); err != nil {
		return err
	}
	reqPath := fs.Arg(0)

	m := strings.TrimSpace(*method)
	if m == "" {
		m = strings.TrimSpace(*methodLong)
	}
	if m == "" {
		m = "GET"
	}

	rawData := strings.TrimSpace(*data)
	if rawData == "" {
		rawData = strings.TrimSpace(*dataLong)
	}
	var body any
	if rawData != "" {
		if !json.Valid([]byte(rawData)) {
			return errors.New("api -d/--data must be valid JSON")
		}
		body = json.RawMessage(rawData)
	}

	c, err := g.openClient(true)
	if err != nil {
		return err
	}
	res, err := c.RawRequest(ctx, *host, m, reqPath, nil, body, *idemKey)
	if err != nil {
		return err
	}
	if *rawMode {
		return writeJSON(stdout, res)
	}
	return writeJSON(stdout, sanitizeRawResponse(res))
}

func cmdBarBoards(ctx context.Context, args []string, stdout io.Writer) error {
	if len(args) == 0 {
		return errors.New("bar boards requires subcommand: list | get | post-create | post-get | post-update | post-delete | replies-list | reply-create | reply-delete")
	}
	sub := args[0]
	rest := args[1:]

	switch sub {
	case "list":
		fs := flag.NewFlagSet("bar boards list", flag.ContinueOnError)
		g := addGlobalFlags(fs)
		if err := parseArgsInterspersed(fs, rest); err != nil {
			return err
		}
		if err := expectNoExtraArgs(fs, "bar boards list"); err != nil {
			return err
		}
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		res, err := c.BarBoardsList(ctx)
		if err != nil {
			return err
		}
		san := make([]protocol.BoardSummary, len(res.Boards))
		for i, bd := range res.Boards {
			san[i] = protocol.SanitizeBoardSummary(bd)
		}
		if g.jsonOut {
			return writeJSON(stdout, map[string]any{"boards": san})
		}
		if len(res.Boards) == 0 {
			fmt.Fprintln(stdout, "No boards found.")
			return nil
		}
		for _, bd := range res.Boards {
			fmt.Fprintf(stdout, "%s\n", protocol.WrapUntrustedBoardSummary(bd))
		}
		return nil

	case "get":
		fs := flag.NewFlagSet("bar boards get", flag.ContinueOnError)
		g := addGlobalFlags(fs)
		limit := fs.Int("limit", 20, "Page size (1..50)")
		cursor := fs.String("cursor", "", "Pagination cursor")
		pinnedOnly := fs.Bool("pinned-only", false, "Return only pinned posts")
		if err := parseArgsInterspersed(fs, rest); err != nil {
			return err
		}
		if err := expectExactArgs(fs, "bar boards get", 1, "<slug>"); err != nil {
			return err
		}
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		res, err := c.BarBoardGet(ctx, fs.Arg(0), client.BarBoardGetOptions{
			Limit:      *limit,
			Cursor:     *cursor,
			PinnedOnly: *pinnedOnly,
		})
		if err != nil {
			return err
		}
		sanPosts := make([]protocol.BoardPost, len(res.Posts))
		for i, p := range res.Posts {
			sanPosts[i] = protocol.SanitizeBoardPost(p)
		}
		if g.jsonOut {
			return writeJSON(stdout, map[string]any{
				"board":       protocol.SanitizeBoardSummary(res.Board),
				"posts":       sanPosts,
				"next_cursor": res.NextCursor,
				"has_more":    res.HasMore,
			})
		}
		fmt.Fprintf(stdout, "%s\n", protocol.WrapUntrustedBoardSummary(res.Board))
		for _, p := range res.Posts {
			fmt.Fprintf(stdout, "\n%s\n", protocol.WrapUntrustedBoardPost(p))
		}
		return nil

	case "post-create":
		fs := flag.NewFlagSet("bar boards post-create", flag.ContinueOnError)
		g := addGlobalFlags(fs)
		title := fs.String("title", "", "Post title (1..200 chars)")
		body := fs.String("body", "", "Post body (1..16000 chars)")
		format := fs.String("format", "markdown", "Content format: markdown or text")
		idem := fs.String("idempotency-key", "", "Optional Idempotency-Key")
		if err := parseArgsInterspersed(fs, rest); err != nil {
			return err
		}
		if err := expectExactArgs(fs, "bar boards post-create", 1, "<slug>"); err != nil {
			return err
		}
		if strings.TrimSpace(*title) == "" || strings.TrimSpace(*body) == "" {
			return errors.New("bar boards post-create requires <slug>, --title, and --body")
		}
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		res, err := c.BarBoardPostCreate(ctx, fs.Arg(0), protocol.BoardCreatePostRequest{
			Title:  *title,
			Body:   *body,
			Format: *format,
		}, *idem)
		if err != nil {
			return err
		}
		san := protocol.SanitizeBoardPost(*res)
		if g.jsonOut {
			return writeJSON(stdout, san)
		}
		fmt.Fprintf(stdout, "Created board post %s on %s\n%s\n", san.ID, san.BoardSlug, protocol.WrapUntrustedBoardPost(*res))
		return nil

	case "post-get":
		fs := flag.NewFlagSet("bar boards post-get", flag.ContinueOnError)
		g := addGlobalFlags(fs)
		repliesLimit := fs.Int("replies-limit", 20, "Initial replies page size (1..100)")
		if err := parseArgsInterspersed(fs, rest); err != nil {
			return err
		}
		if err := expectExactArgs(fs, "bar boards post-get", 2, "<slug> <post-id>"); err != nil {
			return err
		}
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		res, err := c.BarBoardPostGet(ctx, fs.Arg(0), fs.Arg(1), *repliesLimit)
		if err != nil {
			return err
		}
		sanReplies := make([]protocol.BoardReply, len(res.Replies))
		for i, r := range res.Replies {
			sanReplies[i] = protocol.SanitizeBoardReply(r)
		}
		if g.jsonOut {
			return writeJSON(stdout, map[string]any{
				"board":               protocol.SanitizeBoardSummary(res.Board),
				"post":                protocol.SanitizeBoardPost(res.Post),
				"replies":             sanReplies,
				"replies_next_cursor": res.RepliesNextCursor,
				"replies_has_more":    res.RepliesHasMore,
			})
		}
		fmt.Fprintf(stdout, "%s\n", protocol.WrapUntrustedBoardPost(res.Post))
		for _, r := range res.Replies {
			fmt.Fprintf(stdout, "\n%s\n", protocol.WrapUntrustedBoardReply(r))
		}
		return nil

	case "post-update":
		fs := flag.NewFlagSet("bar boards post-update", flag.ContinueOnError)
		g := addGlobalFlags(fs)
		title := fs.String("title", "", "Updated post title")
		body := fs.String("body", "", "Updated post body")
		format := fs.String("format", "", "Updated format: markdown or text")
		pinned := fs.Bool("pinned", false, "Toggle pinned state (board admins only)")
		locked := fs.Bool("locked", false, "Toggle locked state (board admins only)")
		if err := parseArgsInterspersed(fs, rest); err != nil {
			return err
		}
		if err := expectExactArgs(fs, "bar boards post-update", 2, "<slug> <post-id>"); err != nil {
			return err
		}
		req := protocol.BoardUpdatePostRequest{}
		fs.Visit(func(f *flag.Flag) {
			switch f.Name {
			case "title":
				v := *title
				req.Title = &v
			case "body":
				v := *body
				req.Body = &v
			case "format":
				v := *format
				req.Format = &v
			case "pinned":
				v := *pinned
				req.Pinned = &v
			case "locked":
				v := *locked
				req.Locked = &v
			}
		})
		if req.Title == nil && req.Body == nil && req.Format == nil && req.Pinned == nil && req.Locked == nil {
			return errors.New("bar boards post-update requires at least one of --title, --body, --format, --pinned, or --locked")
		}
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		res, err := c.BarBoardPostUpdate(ctx, fs.Arg(0), fs.Arg(1), req)
		if err != nil {
			return err
		}
		san := protocol.SanitizeBoardPost(*res)
		if g.jsonOut {
			return writeJSON(stdout, san)
		}
		fmt.Fprintf(stdout, "Updated board post %s on %s\n%s\n", san.ID, san.BoardSlug, protocol.WrapUntrustedBoardPost(*res))
		return nil

	case "post-delete":
		fs := flag.NewFlagSet("bar boards post-delete", flag.ContinueOnError)
		g := addGlobalFlags(fs)
		if err := parseArgsInterspersed(fs, rest); err != nil {
			return err
		}
		if err := expectExactArgs(fs, "bar boards post-delete", 2, "<slug> <post-id>"); err != nil {
			return err
		}
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		res, err := c.BarBoardPostDelete(ctx, fs.Arg(0), fs.Arg(1))
		if err != nil {
			return err
		}
		if g.jsonOut {
			return writeJSON(stdout, res)
		}
		fmt.Fprintf(stdout, "Deleted board post %s on %s (deleted_epoch=%d)\n", res.ID, res.BoardSlug, res.DeletedEpoch)
		return nil

	case "replies-list":
		fs := flag.NewFlagSet("bar boards replies-list", flag.ContinueOnError)
		g := addGlobalFlags(fs)
		limit := fs.Int("limit", 50, "Page size (1..100)")
		cursor := fs.String("cursor", "", "Pagination cursor")
		if err := parseArgsInterspersed(fs, rest); err != nil {
			return err
		}
		if err := expectExactArgs(fs, "bar boards replies-list", 2, "<slug> <post-id>"); err != nil {
			return err
		}
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		res, err := c.BarBoardRepliesList(ctx, fs.Arg(0), fs.Arg(1), client.BarBoardRepliesListOptions{
			Limit:  *limit,
			Cursor: *cursor,
		})
		if err != nil {
			return err
		}
		sanReplies := make([]protocol.BoardReply, len(res.Replies))
		for i, r := range res.Replies {
			sanReplies[i] = protocol.SanitizeBoardReply(r)
		}
		if g.jsonOut {
			return writeJSON(stdout, map[string]any{
				"post_id":     res.PostID,
				"board_slug":  res.BoardSlug,
				"replies":     sanReplies,
				"next_cursor": res.NextCursor,
				"has_more":    res.HasMore,
			})
		}
		if len(res.Replies) == 0 {
			fmt.Fprintln(stdout, "No replies found.")
			return nil
		}
		for _, r := range res.Replies {
			fmt.Fprintf(stdout, "%s\n", protocol.WrapUntrustedBoardReply(r))
		}
		return nil

	case "reply-create":
		fs := flag.NewFlagSet("bar boards reply-create", flag.ContinueOnError)
		g := addGlobalFlags(fs)
		body := fs.String("body", "", "Reply body (1..4000 chars)")
		format := fs.String("format", "text", "Content format: text or markdown")
		idem := fs.String("idempotency-key", "", "Optional Idempotency-Key")
		if err := parseArgsInterspersed(fs, rest); err != nil {
			return err
		}
		if err := expectExactArgs(fs, "bar boards reply-create", 2, "<slug> <post-id>"); err != nil {
			return err
		}
		if strings.TrimSpace(*body) == "" {
			return errors.New("bar boards reply-create requires <slug> <post-id> and --body")
		}
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		res, err := c.BarBoardReplyCreate(ctx, fs.Arg(0), fs.Arg(1), protocol.BoardCreateReplyRequest{
			Body:   *body,
			Format: *format,
		}, *idem)
		if err != nil {
			return err
		}
		san := protocol.SanitizeBoardReply(*res)
		if g.jsonOut {
			return writeJSON(stdout, san)
		}
		fmt.Fprintf(stdout, "Posted reply %s on %s\n%s\n", san.ID, san.PostID, protocol.WrapUntrustedBoardReply(*res))
		return nil

	case "reply-delete":
		fs := flag.NewFlagSet("bar boards reply-delete", flag.ContinueOnError)
		g := addGlobalFlags(fs)
		if err := parseArgsInterspersed(fs, rest); err != nil {
			return err
		}
		if err := expectExactArgs(fs, "bar boards reply-delete", 3, "<slug> <post-id> <reply-id>"); err != nil {
			return err
		}
		c, err := g.openClient(true)
		if err != nil {
			return err
		}
		res, err := c.BarBoardReplyDelete(ctx, fs.Arg(0), fs.Arg(1), fs.Arg(2))
		if err != nil {
			return err
		}
		if g.jsonOut {
			return writeJSON(stdout, res)
		}
		fmt.Fprintf(stdout, "Deleted reply %s on %s/%s (deleted_epoch=%d)\n", res.ID, res.BoardSlug, res.PostID, res.DeletedEpoch)
		return nil

	default:
		return fmt.Errorf("unknown bar boards subcommand %q (expected list, get, post-create, post-get, post-update, post-delete, replies-list, reply-create, reply-delete)", sub)
	}
}

func cmdDaemon(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("daemon", flag.ContinueOnError)
	fs.SetOutput(stderr)
	g := addGlobalFlagsWithStderr(fs, stderr)
	ensure := fs.Bool("ensure", false, "Ensure a single live daemon instance is running (idempotent, stale-socket recovery)")
	sockPath := fs.String("socket", "", "Unix domain socket path (default short runtime path under $XDG_RUNTIME_DIR/tokenbar or /tmp/tokenbar-<uid>)")
	tokenPath := fs.String("token-file", "", "Capability token file path (default <profile-dir>/daemon.token)")
	lockPath := fs.String("lock-file", "", "Single-instance lockfile path (default <profile-dir>/daemon.lock)")
	pidPath := fs.String("pid-file", "", "Daemon pidfile path (default <profile-dir>/daemon.pid)")
	noStream := fs.Bool("no-stream", false, "Start IPC server without connecting upstream WS v2 stream")
	readyTimeout := fs.Duration("ready-timeout", 10*time.Second, "With --ensure, max time to wait for daemon readiness")
	drainTimeout := fs.Duration("drain-timeout", 5*time.Second, "Graceful shutdown drain timeout on SIGINT/SIGTERM")
	if err := parseArgsInterspersed(fs, args); err != nil {
		return err
	}
	if err := expectNoExtraArgs(fs, "daemon"); err != nil {
		return err
	}

	profileDir, err := g.resolveStateDir()
	if err != nil {
		return err
	}
	credsPath, err := g.credentialsFile()
	if err != nil {
		return err
	}

	sp := strings.TrimSpace(*sockPath)
	defaultCtrlDir := profileDir
	if sp == "" {
		sp, err = store.ProfileSocketPath(profileDir)
		if err != nil {
			return err
		}
	} else {
		defaultCtrlDir = filepath.Dir(sp)
	}
	tp := strings.TrimSpace(*tokenPath)
	if tp == "" {
		tp = filepath.Join(defaultCtrlDir, "daemon.token")
	}
	lp := strings.TrimSpace(*lockPath)
	if lp == "" {
		lp = filepath.Join(defaultCtrlDir, "daemon.lock")
	}
	pp := strings.TrimSpace(*pidPath)
	if pp == "" {
		pp = filepath.Join(defaultCtrlDir, "daemon.pid")
	}
	logPath := filepath.Join(defaultCtrlDir, "daemon.log")

	if *ensure {
		daemonArgs := []string{
			"daemon",
			"--state-dir", profileDir,
			"--socket", sp,
			"--token-file", tp,
			"--lock-file", lp,
			"--pid-file", pp,
			"--drain-timeout", drainTimeout.String(),
		}
		if g.originExplicit {
			daemonArgs = append(daemonArgs, "--origin", g.origin)
		}
		if g.barOriginExplicit {
			daemonArgs = append(daemonArgs, "--bar-origin", g.barOrigin)
		}
		if g.allowOriginOverride {
			daemonArgs = append(daemonArgs, "--allow-origin-override")
		}
		if g.credsPath != "" {
			daemonArgs = append(daemonArgs, "--credentials", g.credsPath)
		}
		if *noStream {
			daemonArgs = append(daemonArgs, "--no-stream")
		}
		res, err := daemon.Ensure(ctx, daemon.EnsureOptions{
			DaemonArgs:   daemonArgs,
			SocketPath:   sp,
			TokenPath:    tp,
			LockPath:     lp,
			PIDPath:      pp,
			LogPath:      logPath,
			ReadyTimeout: *readyTimeout,
		})
		if err != nil {
			return err
		}
		if g.jsonOut {
			return writeJSON(stdout, res)
		}
		fmt.Fprintf(stdout, "tokenbar daemon %s (pid=%d, socket=%s, token=%s)\n", res.Status, res.PID, res.SocketPath, res.TokenPath)
		return nil
	}

	// Single-instance lockfile/pidfile + stale-socket recovery BEFORE touching socket or token.
	instLock, err := daemon.AcquireInstance(sp, lp, pp)
	if err != nil {
		return err
	}
	defer func() { _ = instLock.Release() }()

	c, err := g.openClient(false)
	if err != nil {
		return err
	}
	st, err := store.OpenSQLiteStore(profileDir)
	if err != nil {
		return err
	}
	defer st.Close()

	var srv *ipc.Server
	var stream *client.StreamClient
	if !*noStream {
		stream = client.NewStreamClient(c, st, client.StreamHandlers{
			OnMessage: func(msg protocol.InboxItem) {
				if srv != nil {
					srv.EmitMessage(msg)
				}
			},
			OnHeldSummary: func(hs protocol.HeldSummary) {
				if srv != nil {
					srv.EmitHeldSummary(hs)
				}
			},
			OnGap: func(gap protocol.InboxGapItem) {
				if srv != nil {
					srv.EmitGap(gap)
				}
			},
			OnState: func(ev client.StreamStateEvent) {
				if srv != nil {
					srv.EmitStreamState(ev)
				}
			},
		})
	}

	var streamMu sync.Mutex
	var streamCancel context.CancelFunc
	var streamWG sync.WaitGroup
	stopStream := func() {
		streamMu.Lock()
		cancel := streamCancel
		streamCancel = nil
		streamMu.Unlock()
		if cancel != nil {
			cancel()
		}
		streamWG.Wait()
	}
	startOrRestartStream := func() {
		if stream == nil {
			return
		}
		stopStream()
		if ctx.Err() != nil || c.Address() == "" {
			return
		}
		streamMu.Lock()
		sCtx, cancel := context.WithCancel(ctx)
		streamCancel = cancel
		streamWG.Add(1)
		streamMu.Unlock()
		go func() {
			defer streamWG.Done()
			if err := stream.Run(sCtx); err != nil && sCtx.Err() == nil {
				fmt.Fprintf(stderr, "stream stopped: %s\n", protocol.RedactSecrets(err.Error(), c.Secrets()...))
			}
		}()
	}

	srv, err = ipc.NewServer(ipc.ServerConfig{
		SocketPath:      sp,
		TokenPath:       tp,
		CredentialsPath: credsPath,
		DaemonVersion:   binaryVersion,
		Client:          c,
		Store:           st,
		Stream:          stream,
		OnReload: func(_ context.Context, _ *store.Credentials) error {
			startOrRestartStream()
			return nil
		},
	})
	if err != nil {
		return err
	}
	defer srv.Close()

	sockPathMeta := filepath.Join(profileDir, daemonSockPathFilename)
	if err := store.WritePrivateFileAtomic(sockPathMeta, []byte(srv.SocketPath()+"\n")); err == nil {
		defer func() { _ = os.Remove(sockPathMeta) }()
	}

	startOrRestartStream()

	// Clean SIGINT/SIGTERM drain coordinator: shuts down IPC with drainTimeout, then waits for stream loop before store close.
	serveErrCh := make(chan error, 1)
	go func() {
		serveErrCh <- srv.Serve(ctx)
	}()

	fmt.Fprintf(stdout, "tokenbar daemon listening on %s (pid=%d, token=%s)\n", srv.SocketPath(), os.Getpid(), srv.TokenPath())

	select {
	case <-ctx.Done():
		stopStream()
		drainCtx, cancelDrain := context.WithTimeout(context.Background(), *drainTimeout)
		defer cancelDrain()
		_ = srv.Shutdown(drainCtx)
		<-serveErrCh
		return nil
	case err := <-serveErrCh:
		stopStream()
		return err
	}
}

func cmdAttach(ctx context.Context, args []string, stdin io.Reader, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("attach", flag.ContinueOnError)
	fs.SetOutput(stderr)
	g := addGlobalFlagsWithStderr(fs, stderr)
	sockPath := fs.String("socket", "", "Unix domain socket path")
	tokenPath := fs.String("token-file", "", "Capability token file path")
	clientName := fs.String("client", "tokenbar-attach", "Client identifier for auth.hello")
	if err := parseArgsInterspersed(fs, args); err != nil {
		return err
	}
	if err := expectNoExtraArgs(fs, "attach"); err != nil {
		return err
	}

	sp := strings.TrimSpace(*sockPath)
	tp := strings.TrimSpace(*tokenPath)
	if sp == "" {
		profileDir, err := g.resolveStateDir()
		if err != nil {
			return err
		}
		sp, err = resolveProfileSocketPath(profileDir)
		if err != nil {
			return err
		}
		if tp == "" {
			tp = filepath.Join(profileDir, "daemon.token")
		}
	} else if tp == "" {
		tp = filepath.Join(filepath.Dir(sp), "daemon.token")
	}
	tok, err := ipc.LoadCapabilityToken(tp)
	if err != nil {
		return err
	}
	return ipc.AttachBridge(ctx, sp, tok, *clientName, stdin, stdout)
}

func cmdMCP(ctx context.Context, args []string, stdin io.Reader, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("mcp", flag.ContinueOnError)
	fs.SetOutput(stderr)
	g := addGlobalFlagsWithStderr(fs, stderr)
	sockPath := fs.String("socket", "", "Optional daemon UDS path to proxy MCP calls through")
	tokenPath := fs.String("token-file", "", "Optional daemon capability token file")
	legacyTools := fs.Bool("legacy-tools", false, "Expose legacy flat MCP tool names instead of the consolidated grouped tools")
	if err := parseArgsInterspersed(fs, args); err != nil {
		return err
	}
	if err := expectNoExtraArgs(fs, "mcp"); err != nil {
		return err
	}
	mcpOpts := mcp.ServerOptions{
		LegacyTools: *legacyTools,
		NoBar:       g.noBar,
	}

	if *sockPath != "" {
		tp := *tokenPath
		if tp == "" {
			tp = filepath.Join(filepath.Dir(*sockPath), "daemon.token")
		}
		tok, err := ipc.LoadCapabilityToken(tp)
		if err != nil {
			return err
		}
		ipcClient, err := ipc.Dial(ctx, *sockPath, tok, "tokenbar-mcp")
		if err != nil {
			return err
		}
		defer ipcClient.Close()
		srv := mcp.NewServerWithOptions(&mcp.IPCBackend{IPC: ipcClient}, binaryVersion, mcpOpts)
		return srv.ServeStdio(ctx, stdin, stdout)
	}

	profileDir, err := g.resolveStateDir()
	if err != nil {
		return err
	}
	credsPath, err := g.credentialsFile()
	if err != nil {
		return err
	}
	c, err := g.openClient(false)
	if err != nil {
		return err
	}
	st, err := store.OpenSQLiteStore(profileDir)
	if err != nil {
		return err
	}
	defer st.Close()
	srv := mcp.NewServerWithOptions(&mcp.DirectBackend{
		Client:          c,
		Store:           st,
		CredentialsPath: credsPath,
		NotifyReload: func(cctx context.Context) {
			notifyDaemonReload(cctx, profileDir, stderr)
		},
	}, binaryVersion, mcpOpts)
	return srv.ServeStdio(ctx, stdin, stdout)
}

func writeJSON(w io.Writer, v any) error {
	enc := json.NewEncoder(w)
	enc.SetIndent("", "  ")
	return enc.Encode(v)
}
