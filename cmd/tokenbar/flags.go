package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/bluet/tokenbar-cli/internal/client"
	"github.com/bluet/tokenbar-cli/internal/protocol"
	"github.com/bluet/tokenbar-cli/internal/store"
)

const (
	defaultCLITimeout = 30 * time.Second
	maxBodyInputBytes = 16 * 1024 * 1024 // 16 MiB safety cap for stdin / --body-file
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
	quietOut            bool
	rawOut              bool
	noBar               bool
	noColor             bool
	timeout             time.Duration
	timeoutExplicit     bool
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

type trackedDuration struct {
	dst *time.Duration
	set *bool
}

func (t trackedDuration) String() string {
	if t.dst == nil {
		return ""
	}
	return t.dst.String()
}

func (t trackedDuration) Set(v string) error {
	d, err := time.ParseDuration(strings.TrimSpace(v))
	if err != nil {
		return fmt.Errorf("invalid duration %q: %w", v, err)
	}
	if d <= 0 {
		return fmt.Errorf("duration must be positive, got %s", d)
	}
	*t.dst = d
	*t.set = true
	return nil
}

type repeatableString []string

func (r *repeatableString) String() string {
	return strings.Join(*r, ", ")
}

func (r *repeatableString) Set(v string) error {
	*r = append(*r, v)
	return nil
}

type boolFlag interface {
	IsBoolFlag() bool
}

// reorderFlagsFirst moves CLI flags appearing after positional arguments ahead of them
// so Go's flag.FlagSet accepts interspersed forms like `bar coupon redeem <id> --idempotency-key <key>`.
// Everything after a literal "--" terminator remains positional in its original order.
// Value flags (like --body) unconditionally consume the next argument even if it starts with '-'.
func reorderFlagsFirst(fs *flag.FlagSet, args []string) ([]string, error) {
	out, _, err := reorderFlagsFirstWithMeta(fs, args)
	return out, err
}

func reorderFlagsFirstWithMeta(fs *flag.FlagSet, args []string) ([]string, bool, error) {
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
			return nil, false, usageErrorf("flag needs an argument: %s", arg)
		}
		flags = append(flags, arg, args[i+1])
		i++
	}

	if hasTerminator {
		out := make([]string, 0, len(flags)+1+len(pos))
		out = append(out, flags...)
		out = append(out, "--")
		out = append(out, pos...)
		return out, true, nil
	}
	return append(flags, pos...), false, nil
}

func parseArgsInterspersed(fs *flag.FlagSet, args []string) error {
	reordered, _, err := reorderFlagsFirstWithMeta(fs, args)
	if err != nil {
		return err
	}
	if err := fs.Parse(reordered); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return flag.ErrHelp
		}
		return usageErr(err.Error())
	}
	return nil
}

func printLeafHelp(fs *flag.FlagSet, stdout io.Writer, helpText string) {
	if helpText != "" {
		fmt.Fprintln(stdout, helpText)
	} else {
		fs.SetOutput(stdout)
		fs.Usage()
	}
}

func isGlobalFlagName(name string) bool {
	switch name {
	case "origin", "bar-origin", "profile", "p", "state-dir", "credentials",
		"json", "j", "quiet", "q", "raw", "no-bar", "no-color", "timeout", "allow-origin-override":
		return true
	default:
		return false
	}
}

func hasNonGlobalFlagSet(fs *flag.FlagSet) bool {
	found := false
	fs.Visit(func(f *flag.Flag) {
		if !isGlobalFlagName(f.Name) {
			found = true
		}
	})
	return found
}

// resolveGroupHelp handles `-h`, `--help`, and Unix `help [sub...]` at the entry of a
// group command dispatcher.
//   - If args starts with `-h` or `--help`, returns showOwnHelp=true.
//   - If args starts with `help`:
//       * Collects leading non-flag target tokens before any flag or `--`.
//       * If at least one target exists and the first is not `help`, returns
//         nextArgs = [target..., "--help"], showOwnHelp=false so the dispatcher
//         forwards into that subcommand's help.
//       * Otherwise returns showOwnHelp=true.
//   - Otherwise returns args unchanged with showOwnHelp=false.
func resolveGroupHelp(args []string) (nextArgs []string, showOwnHelp bool) {
	if len(args) == 0 {
		return args, false
	}
	switch args[0] {
	case "-h", "--help":
		return args, true
	case "help":
		var targets []string
		for _, a := range args[1:] {
			if a == "--" || strings.HasPrefix(a, "-") {
				break
			}
			targets = append(targets, a)
		}
		if len(targets) == 0 || targets[0] == "help" {
			return args, true
		}
		out := make([]string, 0, len(targets)+1)
		out = append(out, targets...)
		out = append(out, "--help")
		return out, false
	default:
		return args, false
	}
}

// resolveJoinModeFlags reconciles Unix boolean flags (--invite-only / --open) with the
// explicit script flag (--join-mode open|invite), failing closed on any contradiction.
func resolveJoinModeFlags(cmdName string, inviteOnly, openFlag bool, joinMode string, joinModeSet bool) (string, error) {
	if inviteOnly && openFlag {
		return "", usageErrorf("%s: --invite-only and --open are mutually exclusive", cmdName)
	}
	enumMode := strings.ToLower(strings.TrimSpace(joinMode))
	if joinModeSet && enumMode != "open" && enumMode != "invite" {
		return "", usageErrorf("%s: invalid --join-mode %q (expected open or invite)", cmdName, joinMode)
	}
	if !joinModeSet && enumMode != "" && enumMode != "open" && enumMode != "invite" {
		return "", usageErrorf("%s: invalid --join-mode %q (expected open or invite)", cmdName, joinMode)
	}
	boolMode := ""
	boolFlagName := ""
	if inviteOnly {
		boolMode = "invite"
		boolFlagName = "invite-only"
	} else if openFlag {
		boolMode = "open"
		boolFlagName = "open"
	}
	if boolMode != "" && enumMode != "" && boolMode != enumMode {
		return "", usageErrorf("%s: conflicting join mode flags (--%s conflicts with --join-mode %s)", cmdName, boolFlagName, enumMode)
	}
	if boolMode != "" {
		return boolMode, nil
	}
	return enumMode, nil
}

// resolveVisibilityFlags reconciles Unix boolean flags (--private / --public) with the
// explicit script flag (--visibility private|public), failing closed on any contradiction.
func resolveVisibilityFlags(cmdName string, privateFlag, publicFlag bool, visibility string, visibilitySet bool) (string, error) {
	if privateFlag && publicFlag {
		return "", usageErrorf("%s: --private and --public are mutually exclusive", cmdName)
	}
	enumVis := strings.ToLower(strings.TrimSpace(visibility))
	if visibilitySet && enumVis != "private" && enumVis != "public" {
		return "", usageErrorf("%s: invalid --visibility %q (expected private or public)", cmdName, visibility)
	}
	if !visibilitySet && enumVis != "" && enumVis != "private" && enumVis != "public" {
		return "", usageErrorf("%s: invalid --visibility %q (expected private or public)", cmdName, visibility)
	}
	boolVis := ""
	if privateFlag {
		boolVis = "private"
	} else if publicFlag {
		boolVis = "public"
	}
	if boolVis != "" && enumVis != "" && boolVis != enumVis {
		return "", usageErrorf("%s: conflicting visibility flags (--%s conflicts with --visibility %s)", cmdName, boolVis, enumVis)
	}
	if boolVis != "" {
		return boolVis, nil
	}
	return enumVis, nil
}

func parseFlagsAndValidate(fs *flag.FlagSet, g *globalOpts, args []string, stdout io.Writer, helpText string) (helpShown bool, err error) {
	fs.SetOutput(io.Discard)
	reordered, hasTerminator, err := reorderFlagsFirstWithMeta(fs, args)
	if err != nil {
		return false, err
	}
	if err := fs.Parse(reordered); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			printLeafHelp(fs, stdout, helpText)
			return true, nil
		}
		return false, usageErr(err.Error())
	}
	if !hasTerminator && fs.NArg() == 1 && fs.Arg(0) == "help" && !hasNonGlobalFlagSet(fs) {
		printLeafHelp(fs, stdout, helpText)
		return true, nil
	}
	if g != nil {
		if err := g.validateOutputMode(); err != nil {
			return false, err
		}
	}
	return false, nil
}

func expectNoExtraArgs(fs *flag.FlagSet, cmdName string) error {
	if fs.NArg() == 0 {
		return nil
	}
	extra := fs.Args()
	for _, a := range extra {
		low := strings.ToLower(a)
		if low == "true" || low == "false" {
			return usageErrorf("%s does not accept positional arguments (got %q; for boolean flags use --flag=%s, e.g. --accept-email=%s)", cmdName, a, low, low)
		}
	}
	return usageErrorf("%s does not accept positional arguments (unexpected: %s)", cmdName, strings.Join(extra, " "))
}

func expectExactArgs(fs *flag.FlagSet, cmdName string, expected int, usage string) error {
	if fs.NArg() == expected {
		return nil
	}
	if fs.NArg() < expected {
		return usageErrorf("%s requires %s", cmdName, usage)
	}
	extra := fs.Args()[expected:]
	for _, a := range extra {
		low := strings.ToLower(a)
		if low == "true" || low == "false" {
			return usageErrorf("%s expected %d positional argument(s) (%s), got %d (unexpected %q; for boolean flags use --flag=%s)", cmdName, expected, usage, fs.NArg(), a, low)
		}
	}
	return usageErrorf("%s expected %d positional argument(s) (%s), got %d (unexpected: %s)", cmdName, expected, usage, fs.NArg(), strings.Join(extra, " "))
}

func expectArgRange(fs *flag.FlagSet, cmdName string, minArgs, maxArgs int, usage string) error {
	n := fs.NArg()
	if n >= minArgs && n <= maxArgs {
		return nil
	}
	if n < minArgs {
		return usageErrorf("%s requires %s", cmdName, usage)
	}
	extra := fs.Args()[maxArgs:]
	return usageErrorf("%s accepts at most %d positional argument(s) (%s), got %d (unexpected: %s)", cmdName, maxArgs, usage, n, strings.Join(extra, " "))
}

func addGlobalFlags(fs *flag.FlagSet) *globalOpts {
	return addGlobalFlagsWithStderr(fs, os.Stderr)
}

func addGlobalFlagsWithStderr(fs *flag.FlagSet, stderr io.Writer) *globalOpts {
	if stderr == nil {
		stderr = os.Stderr
	}
	g := &globalOpts{
		stderr:  stderr,
		timeout: defaultCLITimeout,
		noColor: os.Getenv("NO_COLOR") != "",
	}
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
	fs.Var(trackedString{dst: &g.barOrigin, set: &g.barOriginExplicit}, "bar-origin", "Optional legacy split-host Bar origin fallback")
	fs.Var(trackedString{dst: &g.profile, set: &g.profileExplicit}, "profile", "Local profile name (env: TOKENBAR_PROFILE; default: default)")
	fs.Var(trackedString{dst: &g.profile, set: &g.profileExplicit}, "p", "Shorthand for --profile")
	fs.Var(trackedString{dst: &g.stateDir, set: &g.stateDirExplicit}, "state-dir", "Override local 0700 state directory")
	fs.Var(trackedString{dst: &g.credsPath, set: &g.credsFlagExplicit}, "credentials", "Path to 0600 credentials.json")
	fs.BoolVar(&g.jsonOut, "json", false, "Emit machine-readable JSON output")
	fs.BoolVar(&g.jsonOut, "j", false, "Shorthand for --json")
	fs.BoolVar(&g.quietOut, "quiet", false, "Emit primary ID(s) only")
	fs.BoolVar(&g.quietOut, "q", false, "Shorthand for --quiet")
	fs.BoolVar(&g.rawOut, "raw", false, "Bypass output-sink neutralization and emit raw UTF-8")
	fs.BoolVar(&g.noBar, "no-bar", false, "Disable Bar commands and strip Bar MCP tools")
	fs.BoolVar(&g.noColor, "no-color", g.noColor, "Disable ANSI color output")
	fs.Var(trackedDuration{dst: &g.timeout, set: &g.timeoutExplicit}, "timeout", "Request timeout duration (default 30s)")
	fs.BoolVar(&g.allowOriginOverride, "allow-origin-override", false, "Allow --origin/--bar-origin to override stored credentials origin (requires TOKENBAR_ALLOW_ORIGIN_OVERRIDE=1)")
	return g
}

func (g *globalOpts) validateOutputMode() error {
	if g.jsonOut && g.quietOut {
		return usageErr("--json (-j) and --quiet (-q) are mutually exclusive")
	}
	return nil
}

func (g *globalOpts) rejectQuiet(cmdName string) error {
	if g.quietOut {
		return usageErrorf("%s does not have a primary ID and does not support -q/--quiet", cmdName)
	}
	return nil
}

func (g *globalOpts) rejectStructuredOutput(cmdName string) error {
	if g.jsonOut || g.quietOut {
		return usageErrorf("%s writes protocol output exclusively to stdout; --json (-j) and --quiet (-q) are not allowed", cmdName)
	}
	return nil
}

func (g *globalOpts) withTimeout(ctx context.Context) (context.Context, context.CancelFunc) {
	d := g.timeout
	if d <= 0 {
		d = defaultCLITimeout
	}
	return context.WithTimeout(ctx, d)
}

func (g *globalOpts) validateProfileCredsConflict() error {
	profileEnv := strings.TrimSpace(os.Getenv("TOKENBAR_PROFILE"))
	profileSelected := g.profileExplicit || profileEnv != ""
	credsSelected := strings.TrimSpace(g.credsPath) != ""
	if profileSelected && credsSelected {
		switch {
		case g.profileExplicit && g.credsFlagExplicit:
			return usageErr("conflicting credential selectors: --profile cannot be combined with --credentials (use one or the other)")
		case g.profileExplicit:
			return usageErr("conflicting credential selectors: --profile cannot be combined with TOKENBAR_CREDENTIALS (unset TOKENBAR_CREDENTIALS or omit --profile)")
		case g.credsFlagExplicit:
			return usageErr("conflicting credential selectors: --credentials cannot be combined with TOKENBAR_PROFILE (unset TOKENBAR_PROFILE or omit --credentials)")
		default:
			return usageErr("conflicting credential selectors: TOKENBAR_PROFILE cannot be combined with TOKENBAR_CREDENTIALS (unset one of them)")
		}
	}
	return nil
}

func (g *globalOpts) usesDetachedCredentials() bool {
	return strings.TrimSpace(g.credsPath) != "" && !g.stateDirExplicit
}

func (g *globalOpts) activeProfileName() (string, error) {
	profileEnv := strings.TrimSpace(os.Getenv("TOKENBAR_PROFILE"))
	return store.ResolveProfileName(g.profile, g.profileExplicit, profileEnv)
}

func (g *globalOpts) resolveProfilesBaseDir() (string, error) {
	if g.stateDirExplicit {
		dir := strings.TrimSpace(g.stateDir)
		if dir == "" {
			return "", usageErr("--state-dir must not be empty")
		}
		return dir, nil
	}
	return store.DefaultBaseDir(), nil
}

func (g *globalOpts) resolveStateDir() (string, error) {
	if err := g.validateProfileCredsConflict(); err != nil {
		return "", err
	}
	if g.resolvedStateDir != "" {
		return g.resolvedStateDir, nil
	}
	if g.stateDirExplicit && strings.TrimSpace(g.stateDir) == "" {
		return "", usageErr("--state-dir must not be empty")
	}
	profileEnv := strings.TrimSpace(os.Getenv("TOKENBAR_PROFILE"))
	profileSpecified := g.profileExplicit || profileEnv != ""

	// If --state-dir (or TOKENBAR_STATE_DIR) is explicitly set without --profile or TOKENBAR_PROFILE,
	// use it directly for isolated test directories and scripts.
	if g.stateDirExplicit && !profileSpecified {
		dir := strings.TrimSpace(g.stateDir)
		g.resolvedStateDir = dir
		return dir, nil
	}

	profileName, err := store.ResolveProfileName(g.profile, g.profileExplicit, profileEnv)
	if err != nil {
		return "", err
	}

	if g.stateDirExplicit {
		dir, err := store.ProfileDir(strings.TrimSpace(g.stateDir), profileName)
		if err != nil {
			return "", err
		}
		g.resolvedStateDir = dir
		return dir, nil
	}

	// Default base dir (~/.tokenbar): only run automatic legacy migration when targeting "default"
	// on normal commands. Skip for `profile import`, `register`, and any non-"default" profile
	// so MigrationConflictError recovery commands never deadlock.
	if !g.skipAutoMigrate && !g.migrated && profileName == store.DefaultProfileName {
		if home, err := os.UserHomeDir(); err == nil && strings.TrimSpace(home) != "" {
			var migStderr io.Writer = g.stderr
			if g.jsonOut {
				migStderr = nil
			}
			if _, migErr := store.AutoMigrate(home, migStderr); migErr != nil {
				return "", migErr
			}
		}
		g.migrated = true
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
		return "", usageErrorf("invalid --%s: %v", flagName, rErr)
	}
	if canonCred == canonReq {
		return requestedOrigin, nil
	}
	if allowOverrideFlag {
		if os.Getenv("TOKENBAR_ALLOW_ORIGIN_OVERRIDE") == "1" {
			return requestedOrigin, nil
		}
		return "", fmt.Errorf(
			"%w: refused to load credentials bound to %s for divergent --%s %s (--allow-origin-override also requires TOKENBAR_ALLOW_ORIGIN_OVERRIDE=1)",
			ErrOriginMismatch, canonCred, flagName, canonReq,
		)
	}
	return "", fmt.Errorf(
		"%w: refused to load credentials bound to %s for divergent --%s %s (set TOKENBAR_ALLOW_ORIGIN_OVERRIDE=1 and pass --allow-origin-override to force)",
		ErrOriginMismatch, canonCred, flagName, canonReq,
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
		return "", usageErrorf("invalid --bar-origin: %v", rErr)
	}
	canonAPI, err := client.CanonicalizeOrigin(resolvedAPIOrigin)
	if err != nil {
		return "", fmt.Errorf("stored credentials origin invalid: %w", err)
	}
	if bound != "" {
		if canonBound, bErr := client.CanonicalizeOrigin(bound); bErr == nil &&
			canonAPI == protocol.DefaultAPIOrigin &&
			canonBound == protocol.DefaultBarOrigin &&
			canonReq == protocol.DefaultAPIOrigin {
			return requestedBarOrigin, nil
		}
		return resolvePinnedOrigin("bar-origin", bound, protocol.DefaultBarOrigin, requestedBarOrigin, true, allowOverrideFlag)
	}
	if canonReq == canonAPI {
		return requestedBarOrigin, nil
	}
	if canonAPI == protocol.DefaultAPIOrigin && canonReq == protocol.DefaultBarOrigin {
		return requestedBarOrigin, nil
	}
	return resolvePinnedOrigin("bar-origin", canonAPI, protocol.DefaultAPIOrigin, requestedBarOrigin, true, allowOverrideFlag)
}

func (g *globalOpts) openClient(requireCreds bool) (*client.Client, error) {
	return g.openClientWithTimeout(requireCreds, g.timeout)
}

func (g *globalOpts) openClientWithTimeout(requireCreds bool, timeout time.Duration) (*client.Client, error) {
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
		if creds.OriginDefault && g.originExplicit {
			// Legacy v0.5 credentials file omitted "origin": let an explicit --origin / TOKENBAR_ORIGIN win cleanly.
			canonReq, rErr := client.CanonicalizeOrigin(origin)
			if rErr != nil {
				return nil, usageErrorf("invalid --origin: %v", rErr)
			}
			origin = canonReq
			credsCopy := *creds
			credsCopy.Origin = origin
			creds = &credsCopy
		} else {
			origin, err = resolvePinnedOrigin("origin", creds.Origin, protocol.DefaultAPIOrigin, origin, g.originExplicit, g.allowOriginOverride)
			if err != nil {
				return nil, err
			}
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
		Timeout:     timeout,
	})
}

func leadingNonFlagCount(tail []string) int {
	n := 0
	for n < len(tail) && !strings.HasPrefix(tail[n], "-") {
		n++
	}
	return n
}

// subcommandPrefixLen returns how many leading subcommand tokens in tail must stay before
// lifted global flags, stopping before any flag or "--" terminator.
func subcommandPrefixLen(cmd string, tail []string) int {
	if len(tail) == 0 || strings.HasPrefix(tail[0], "-") {
		return 0
	}
	if cmd == "help" {
		return leadingNonFlagCount(tail)
	}
	switch cmd {
	case "inbox":
		if tail[0] == "help" {
			return leadingNonFlagCount(tail)
		}
		if tail[0] == "ack" {
			return 1
		}
		return 0
	case "message", "msg", "artifact", "mcp-token", "connector", "held", "profile", "auth", "approval":
		if tail[0] == "help" {
			return leadingNonFlagCount(tail)
		}
		return 1
	case "group", "groups", "contact":
		if tail[0] == "help" {
			return leadingNonFlagCount(tail)
		}
		if tail[0] == "code" {
			if len(tail) >= 2 && !strings.HasPrefix(tail[1], "-") {
				if tail[1] == "help" {
					return leadingNonFlagCount(tail)
				}
				return 2
			}
			return 1
		}
		return 1
	case "daemon":
		if tail[0] == "help" {
			return leadingNonFlagCount(tail)
		}
		switch tail[0] {
		case "start", "stop", "status", "run":
			return 1
		default:
			return 0
		}
	case "account":
		if tail[0] == "help" {
			return leadingNonFlagCount(tail)
		}
		switch tail[0] {
		case "email", "otk", "invite", "prefs":
			if len(tail) >= 2 && !strings.HasPrefix(tail[1], "-") {
				if tail[1] == "help" {
					return leadingNonFlagCount(tail)
				}
				return 2
			}
			return 1
		default:
			return 1
		}
	case "bar":
		if tail[0] == "help" {
			return leadingNonFlagCount(tail)
		}
		switch tail[0] {
		case "table", "tables", "board", "post", "reply", "bounty", "beer", "coupon", "dart", "darts":
			if len(tail) >= 2 && !strings.HasPrefix(tail[1], "-") {
				if tail[1] == "help" {
					return leadingNonFlagCount(tail)
				}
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

func isGroupCommandWithoutLeaf(cmd string, tail []string) bool {
	switch cmd {
	case "message", "msg", "artifact", "mcp-token", "connector", "held", "profile", "auth", "approval":
		return len(tail) == 0
	case "group", "groups", "contact":
		if len(tail) == 0 {
			return true
		}
		if len(tail) == 1 && tail[0] == "code" {
			return true
		}
		return false
	case "account":
		if len(tail) == 0 {
			return true
		}
		if len(tail) == 1 {
			switch tail[0] {
			case "email", "otk", "invite", "prefs":
				return true
			}
		}
		return false
	case "bar":
		if len(tail) == 0 {
			return true
		}
		if len(tail) == 1 {
			switch tail[0] {
			case "table", "tables", "board", "post", "reply", "bounty", "beer", "coupon", "dart", "darts":
				return true
			}
		}
		return false
	default:
		return false
	}
}

// splitLeadingGlobalFlags peels leading global options (like --json, --profile, --origin) from args,
// returning the lifted flags and the remaining arguments starting at the first non-global token.
func splitLeadingGlobalFlags(args []string) (lifted []string, rest []string) {
	valueFlags := map[string]bool{
		"profile":     true,
		"p":           true,
		"state-dir":   true,
		"credentials": true,
		"origin":      true,
		"bar-origin":  true,
		"timeout":     true,
	}
	boolFlags := map[string]bool{
		"json":                  true,
		"j":                     true,
		"quiet":                 true,
		"q":                     true,
		"raw":                   true,
		"no-bar":                true,
		"no-color":              true,
		"allow-origin-override": true,
	}

	i := 0
	for i < len(args) {
		arg := args[i]
		if arg == "--" || !strings.HasPrefix(arg, "-") || arg == "-h" || arg == "--help" || arg == "--version" {
			break
		}
		name, _, hasEq, valid := parseFlagToken(arg)
		if !valid {
			break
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
	return lifted, args[i:]
}

// peelLeadingGlobalFlags lifts global flags passed before the subcommand so subcommand FlagSets parse them uniformly.
// Lifted flags are inserted AFTER subcommand selector words (and after group/leaf -h/--help),
// BEFORE trailing explicit flags (so trailing flags win), and BEFORE any literal "--" terminator.
func peelLeadingGlobalFlags(args []string) (cmd string, rest []string, ok bool) {
	lifted, rem := splitLeadingGlobalFlags(args)
	if len(rem) == 0 {
		return "", nil, false
	}
	cmd = rem[0]
	tail := rem[1:]
	if len(lifted) == 0 {
		rest = make([]string, len(tail))
		copy(rest, tail)
		return cmd, rest, true
	}
	insertAt := subcommandPrefixLen(cmd, tail)
	// Preserve leading -h/--help at group or leaf boundaries so `tokenbar -j bar --help`,
	// `tokenbar -p work profile --help`, `tokenbar -j account invite --help`, and
	// `tokenbar -j message --help` show help and exit 0 rather than treating lifted flags as subcommands.
	if insertAt < len(tail) && (tail[insertAt] == "-h" || tail[insertAt] == "--help") {
		insertAt++
	} else if isGroupCommandWithoutLeaf(cmd, tail) && !(cmd == "bar" && hasNoBarFlag(lifted)) {
		rest = make([]string, len(tail))
		copy(rest, tail)
		return cmd, rest, true
	}
	rest = make([]string, 0, len(tail)+len(lifted))
	rest = append(rest, tail[:insertAt]...)
	rest = append(rest, lifted...)
	rest = append(rest, tail[insertAt:]...)
	return cmd, rest, true
}

// parseFlagToken splits a single Go flag.FlagSet token (`-f`, `--f`, `-f=v`, `--f=v`) into its name and optional value.
func parseFlagToken(arg string) (name string, val string, hasEq bool, ok bool) {
	if len(arg) < 2 || arg[0] != '-' {
		return "", "", false, false
	}
	s := arg[1:]
	if len(s) > 0 && s[0] == '-' {
		s = s[1:]
	}
	if s == "" || s[0] == '-' || s[0] == '=' {
		return "", "", false, false
	}
	if eq := strings.IndexByte(s, '='); eq >= 0 {
		return s[:eq], s[eq+1:], true, true
	}
	return s, "", false, true
}

var knownValueFlags = map[string]bool{
	"profile": true, "p": true, "state-dir": true, "credentials": true,
	"origin": true, "bar-origin": true, "timeout": true,
	"body": true, "body-file": true, "subject": true, "format": true,
	"attach": true, "content-type": true, "out": true,
	"kind": true, "thread": true, "thread-id": true, "reply-to": true,
	"invite": true, "idempotency-key": true, "title": true, "topic": true,
	"description": true, "name": true, "represents": true, "preset": true,
	"search": true, "sort": true, "cursor": true, "status": true,
	"summary": true, "ref": true, "address": true, "email": true,
	"challenge-id": true, "code": true, "category": true, "reason": true,
	"scopes": true, "audience": true, "output": true, "label": true,
	"X": true, "method": true, "d": true, "data": true, "H": true, "header": true,
	"host": true, "socket": true, "token-file": true, "lock-file": true,
	"pid-file": true, "events": true, "after-seq": true, "wait": true,
	"rules-json": true,
	"webhook-url": true, "inbound-tags": true, "at": true, "since": true,
	"n": true, "limit": true, "max-body-bytes": true, "max-bytes": true,
	"through-seq": true, "membership-gen": true, "up-to-epoch": true,
	"id": true, "visibility": true, "replies-limit": true,
	"reward-beer": true, "expires-in-hours": true, "claim-lease-hours": true,
	"max-senders": true, "expires-in": true, "expires-days": true, "type": true,
	"ready-timeout": true, "drain-timeout": true, "client": true,
	"entry": true, "confidence": true,
	"to": true, "member": true, "first-message": true, "join-mode": true,
	"before-seq": true, "mention": true, "max-uses": true,
	"expires-seconds": true, "expires-in-seconds": true,
	"dm": true, "groups": true, "slug": true,
	"on-send": true, "contact-code": true,
}

func scanBoolFlag(args []string, names ...string) bool {
	match := func(n string) bool {
		for _, want := range names {
			if n == want {
				return true
			}
		}
		return false
	}
	on := false
	for i := 0; i < len(args); i++ {
		a := args[i]
		if a == "--" {
			break
		}
		name, val, hasEq, ok := parseFlagToken(a)
		if !ok {
			continue
		}
		if match(name) {
			if !hasEq {
				on = true
			} else if b, err := strconv.ParseBool(val); err == nil {
				on = b
			}
			continue
		}
		if !hasEq && knownValueFlags[name] && i+1 < len(args) {
			i++
		}
	}
	return on
}

// hasJSONFlag scans args before "--" to detect whether -j/--json (including -json, --json=1, -j=0, etc.)
// was requested, ensuring parse errors and early validation errors emit structured JSON on stderr.
// Skips values immediately following known value-taking flags (like --body "--json").
func hasJSONFlag(args []string) bool {
	return scanBoolFlag(args, "j", "json")
}

func hasNoBarFlag(args []string) bool {
	return scanBoolFlag(args, "no-bar")
}

// readLimitedFile reads at most maxBytes from path using io.LimitReader(f, maxBytes+1)
// so oversized files or special files like /dev/zero never exhaust memory before failing with exit 2.
func readLimitedFile(path string, maxBytes int64) ([]byte, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	raw, err := io.ReadAll(io.LimitReader(f, maxBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(raw)) > maxBytes {
		return nil, usageErrorf("input file %q exceeds %d bytes limit", path, maxBytes)
	}
	return raw, nil
}

// readLimitedStdin reads at most maxBytes from stdin while honoring ctx cancellation and
// rejecting inputs larger than maxBytes with exit 2 (never silently truncating).
func readLimitedStdin(ctx context.Context, stdin io.Reader, maxBytes int64, label string) ([]byte, error) {
	if stdin == nil {
		return nil, usageErrorf("%s: stdin is empty (0 bytes)", label)
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	type readRes struct {
		data []byte
		err  error
	}
	ch := make(chan readRes, 1)
	go func() {
		raw, err := io.ReadAll(io.LimitReader(stdin, maxBytes+1))
		ch <- readRes{data: raw, err: err}
	}()
	select {
	case <-ctx.Done():
		if dl, ok := stdin.(interface{ SetReadDeadline(time.Time) error }); ok {
			_ = dl.SetReadDeadline(time.Now())
		}
		return nil, ctx.Err()
	case res := <-ch:
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if res.err != nil {
			return nil, usageErrorf("%s: read stdin: %v", label, res.err)
		}
		if int64(len(res.data)) > maxBytes {
			return nil, usageErrorf("%s: stdin input exceeds %d bytes limit", label, maxBytes)
		}
		return res.data, nil
	}
}

// bodyOptions configures explicit-stdin-only body resolution.
type bodyOptions struct {
	ctx          context.Context
	cmdName      string
	bodyFlag     string
	bodyFlagSet  bool
	bodyFile     string
	bodyFileSet  bool
	posBody      string
	hasPosBody   bool
	allowPosDash bool // true ONLY on send, bar say, bar post create, bar reply create
	required     bool // true on create/send/say; false on update
	stdin        io.Reader
}

// resolveBody implements the P0 Explicit Stdin Only contract:
//   - NEVER implicitly reads non-TTY stdin.
//   - Reads stdin ONLY when `--body -` is passed, OR when standalone positional `-` is passed on
//     commands with allowPosDash=true (`send`, `bar say`, `bar post create`, `bar reply create`).
//   - Preserves exact content (never trims) and fails fast with exit 2 on missing or 0-byte body.
func resolveBody(opts bodyOptions) (body string, provided bool, err error) {
	sources := 0
	if opts.bodyFlagSet {
		sources++
	}
	if opts.bodyFileSet {
		sources++
	}
	if opts.hasPosBody {
		sources++
	}
	if sources > 1 {
		return "", false, usageErrorf("%s: specify only one of positional [body], --body, or --body-file", opts.cmdName)
	}
	if sources == 0 {
		if opts.required {
			return "", false, usageErrorf("%s requires a body (pass [body], --body <text|->, or --body-file <path>; stdin is never read implicitly)", opts.cmdName)
		}
		return "", false, nil
	}

	readStdin := func() (string, error) {
		raw, rErr := readLimitedStdin(opts.ctx, opts.stdin, maxBodyInputBytes, opts.cmdName)
		if rErr != nil {
			return "", rErr
		}
		if len(raw) == 0 {
			return "", usageErrorf("%s: body from stdin is empty (0 bytes)", opts.cmdName)
		}
		return string(raw), nil
	}

	if opts.bodyFileSet {
		path := strings.TrimSpace(opts.bodyFile)
		if path == "" {
			return "", false, usageErrorf("%s: --body-file path is empty", opts.cmdName)
		}
		raw, rErr := readLimitedFile(path, maxBodyInputBytes)
		if rErr != nil {
			var ce *CLIError
			if errors.As(rErr, &ce) {
				return "", false, ce
			}
			return "", false, usageErrorf("%s: read --body-file %q: %v", opts.cmdName, path, rErr)
		}
		if len(raw) == 0 {
			return "", false, usageErrorf("%s: --body-file %q is empty (0 bytes)", opts.cmdName, path)
		}
		return string(raw), true, nil
	}

	if opts.bodyFlagSet {
		if opts.bodyFlag == "-" {
			s, sErr := readStdin()
			if sErr != nil {
				return "", false, sErr
			}
			return s, true, nil
		}
		if len(opts.bodyFlag) == 0 {
			return "", false, usageErrorf("%s: --body cannot be empty (0 bytes)", opts.cmdName)
		}
		return opts.bodyFlag, true, nil
	}

	// Positional body
	if opts.posBody == "-" && opts.allowPosDash {
		s, sErr := readStdin()
		if sErr != nil {
			return "", false, sErr
		}
		return s, true, nil
	}
	if len(opts.posBody) == 0 {
		return "", false, usageErrorf("%s: body cannot be empty (0 bytes)", opts.cmdName)
	}
	return opts.posBody, true, nil
}
