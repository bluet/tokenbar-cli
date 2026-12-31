package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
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

const daemonSockPathFilename = "daemon.sockpath"

func resolveDaemonSocketPath(profileDir, sockFlag string, usePersisted bool) (string, error) {
	if sp := strings.TrimSpace(sockFlag); sp != "" {
		return sp, nil
	}
	if usePersisted && strings.TrimSpace(profileDir) != "" {
		metaPath := filepath.Join(profileDir, daemonSockPathFilename)
		if st, err := os.Lstat(metaPath); err == nil && !st.IsDir() && st.Mode()&os.ModeSymlink == 0 {
			if raw, rErr := os.ReadFile(metaPath); rErr == nil {
				if persisted := strings.TrimSpace(string(raw)); persisted != "" {
					return persisted, nil
				}
			}
		}
	}
	return store.ProfileSocketPath(profileDir)
}

func stripEnvVars(env []string, names ...string) []string {
	drop := make(map[string]bool, len(names))
	for _, n := range names {
		drop[n] = true
	}
	out := make([]string, 0, len(env))
	for _, kv := range env {
		if idx := strings.IndexByte(kv, '='); idx > 0 && drop[kv[:idx]] {
			continue
		}
		out = append(out, kv)
	}
	return out
}

func notifyDaemonReload(ctx context.Context, profileDir string, stderr io.Writer) bool {
	if strings.TrimSpace(profileDir) == "" {
		return false
	}
	sp, err := resolveDaemonSocketPath(profileDir, "", true)
	if err != nil {
		return false
	}
	lockHeld := daemon.IsLockHeld(filepath.Join(profileDir, "daemon.lock"))
	tok, err := ipc.LoadCapabilityToken(filepath.Join(profileDir, "daemon.token"))
	if err != nil {
		if lockHeld && stderr != nil {
			fmt.Fprintf(stderr, "warning: daemon appears to be running for %s but capability token could not be loaded: %s\n",
				profileDir, protocol.RedactSecrets(err.Error()))
		}
		return false
	}
	reloadCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	cli, err := ipc.Dial(reloadCtx, sp, tok, "tokenbar-reload")
	if err != nil {
		if stderr != nil && (lockHeld || (!errors.Is(err, os.ErrNotExist) && !errors.Is(err, syscall.ECONNREFUSED))) {
			fmt.Fprintf(stderr, "warning: failed to notify running daemon on %s to reload credentials: %s\n",
				sp, protocol.RedactSecrets(err.Error()))
		}
		return false
	}
	defer cli.Close()
	var res map[string]any
	if err := cli.Call(reloadCtx, "daemon.reload", map[string]any{}, &res); err != nil {
		if stderr != nil {
			fmt.Fprintf(stderr, "warning: running daemon on %s failed to reload credentials: %s\n",
				sp, protocol.RedactSecrets(err.Error()))
		}
		return false
	}
	return true
}

func sanitizeRawResponse(res *client.RawResponse) map[string]any {
	out := map[string]any{
		"host":        protocol.Neutralize(escapeTerminal(res.Host)),
		"method":      protocol.Neutralize(escapeTerminal(res.Method)),
		"path":        protocol.Neutralize(escapeTerminal(res.Path)),
		"status_code": res.StatusCode,
	}
	if len(res.Headers) > 0 {
		sanHdrs := make(map[string]string, len(res.Headers))
		for k, v := range res.Headers {
			sanHdrs[protocol.Neutralize(escapeTerminal(k))] = protocol.Neutralize(escapeTerminal(protocol.RedactSecrets(v)))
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
			out["body_text"] = protocol.Neutralize(escapeTerminal(protocol.RedactSecrets(string(res.Body))))
		}
	} else if res.BodyText != "" {
		out["body_text"] = protocol.Neutralize(escapeTerminal(protocol.RedactSecrets(res.BodyText)))
	}
	return out
}

func validateAPIPath(rawPath string) error {
	s := strings.TrimSpace(rawPath)
	if s == "" {
		return usageErr("api requires a single origin-relative <path> starting with '/'")
	}
	low := strings.ToLower(s)
	if strings.HasPrefix(low, "http://") || strings.HasPrefix(low, "https://") || strings.Contains(s, "://") {
		return usageErrorf("api refuses absolute URL %q; pass an origin-relative path starting with '/' (e.g. /me)", rawPath)
	}
	if strings.HasPrefix(s, "//") {
		return usageErrorf("api refuses protocol-relative URL %q; path must start with a single '/'", rawPath)
	}
	if !strings.HasPrefix(s, "/") {
		return usageErrorf("api path %q must start with '/' (e.g. /me)", rawPath)
	}
	for _, r := range s {
		if r < 0x20 || r == 0x7f || r == '\\' || r == '#' {
			return usageErr("api path contains unsafe control character, fragment, or backslash")
		}
	}
	pathOnly := s
	if idx := strings.IndexByte(pathOnly, '?'); idx >= 0 {
		pathOnly = pathOnly[:idx]
	}
	lp := strings.ToLower(pathOnly)
	if strings.Contains(lp, "%2e") || strings.Contains(lp, "%2f") || strings.Contains(lp, "%5c") {
		return usageErr("api path contains encoded path traversal sequence")
	}
	if pathOnly != "/" {
		for _, seg := range strings.Split(pathOnly[1:], "/") {
			if seg == "" || seg == "." || seg == ".." {
				return usageErr("api path contains dot-segment or empty path segment")
			}
		}
	}
	return nil
}

func parseCustomHeaders(raw []string) (map[string]string, error) {
	if len(raw) == 0 {
		return nil, nil
	}
	out := make(map[string]string, len(raw))
	for _, h := range raw {
		idx := strings.IndexByte(h, ':')
		if idx <= 0 {
			return nil, usageErrorf("invalid -H/--header %q: expected 'Key: Value'", h)
		}
		k := strings.TrimSpace(h[:idx])
		v := strings.TrimSpace(h[idx+1:])
		if k == "" {
			return nil, usageErrorf("invalid -H/--header %q: header name is empty", h)
		}
		lk := strings.ToLower(k)
		if lk == "authorization" || lk == "host" || lk == "cookie" || lk == "proxy-authorization" {
			return nil, usageErrorf("refused forbidden header %q", k)
		}
		for _, r := range k + v {
			if r < 0x20 || r == 0x7f {
				return nil, usageErrorf("invalid -H/--header %q: contains control character", k)
			}
		}
		// Canonicalize header names so duplicate case variants follow deterministic last-wins argv order.
		out[http.CanonicalHeaderKey(k)] = v
	}
	return out, nil
}

func cmdAPI(ctx context.Context, args []string, stdin io.Reader, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("api", flag.ContinueOnError)
	g := addGlobalFlagsWithStderr(fs, stderr)
	host := fs.String("host", "api", "Target host: 'api' (default, single-origin) or 'bar' (legacy split-host)")
	method := fs.String("X", "", "HTTP method: GET, HEAD, POST, PATCH, PUT, DELETE (defaults to GET, or POST when -d given)")
	methodLong := fs.String("method", "", "HTTP method (alias for -X)")
	var dataVal string
	var dataSet bool
	fs.Var(trackedString{dst: &dataVal, set: &dataSet}, "d", "JSON request body: inline JSON, @file, or @- for stdin")
	fs.Var(trackedString{dst: &dataVal, set: &dataSet}, "data", "Alias for -d")
	var headersList repeatableString
	fs.Var(&headersList, "H", "Custom HTTP header 'Key: Value' (repeatable)")
	fs.Var(&headersList, "header", "Alias for -H")
	idemKey := fs.String("idempotency-key", "", "Optional Idempotency-Key header")
	force := fs.Bool("force", false, "Allow --raw output on a TTY")

	const helpText = `Usage: tokenbar api [options] [METHOD] <path>

Authenticated raw HTTP escape hatch against the configured Tokenbar origin.
Path MUST be origin-relative starting with '/' (absolute URLs and //host are rejected).
Never follows cross-origin redirects with credentials and never leaks bearer tokens.

Examples:
  tokenbar api GET /me/export
  tokenbar api -d '{"ids":["msg_1"]}' POST /messages/ack
  tokenbar api -H 'If-None-Match: "v1"' --raw /me

Options:
  -X, --method METHOD      HTTP method (default: GET, or POST when -d is given)
  -d, --data PAYLOAD       JSON body: inline JSON, @<file>, or @- (stdin)
  -H, --header 'K: V'      Add custom header (repeatable; Authorization/Host forbidden)
  --idempotency-key KEY    Optional Idempotency-Key header
  --raw                    Emit raw unsanitized response (refused on TTY unless --force)
  --force                  Allow --raw output on a TTY`

	if helpShown, err := parseFlagsAndValidate(fs, g, args, stdout, helpText); err != nil {
		return err
	} else if helpShown {
		return nil
	}
	if err := g.rejectQuiet("api"); err != nil {
		return err
	}
	if err := expectArgRange(fs, "api", 1, 2, "[METHOD] <path>"); err != nil {
		return err
	}

	var posMethod, reqPath string
	if fs.NArg() == 2 {
		posMethod = strings.ToUpper(strings.TrimSpace(fs.Arg(0)))
		switch posMethod {
		case "GET", "HEAD", "POST", "PATCH", "PUT", "DELETE":
		default:
			return usageErrorf("api: unsupported HTTP method %q (expected GET, HEAD, POST, PATCH, PUT, or DELETE)", fs.Arg(0))
		}
		if strings.TrimSpace(*method) != "" || strings.TrimSpace(*methodLong) != "" {
			return usageErr("api: specify HTTP method either positionally or via -X/--method, not both")
		}
		reqPath = strings.TrimSpace(fs.Arg(1))
	} else {
		reqPath = strings.TrimSpace(fs.Arg(0))
	}

	if err := validateAPIPath(reqPath); err != nil {
		return err
	}
	normHost := strings.ToLower(strings.TrimSpace(*host))
	if normHost != "api" && normHost != "bar" {
		return usageErrorf("api --host must be 'api' or 'bar', got %q", *host)
	}
	if g.noBar && (normHost == "bar" || reqPath == "/bar" || strings.HasPrefix(reqPath, "/bar/") || strings.HasPrefix(reqPath, "/bar?")) {
		return usageErr("Bar commands are disabled (--no-bar)")
	}
	if g.rawOut && !*force && isWriterTTY(stdout) {
		return usageErr("api --raw refused on interactive TTY; pipe output or pass --force")
	}

	extraHeaders, err := parseCustomHeaders(headersList)
	if err != nil {
		return err
	}

	var body any
	if dataSet {
		var rawBytes []byte
		switch {
		case dataVal == "@-":
			b, rErr := readLimitedStdin(ctx, stdin, maxBodyInputBytes, "api -d @-")
			if rErr != nil {
				return rErr
			}
			rawBytes = bytes.TrimSpace(b)
		case strings.HasPrefix(dataVal, "@"):
			fp := strings.TrimPrefix(dataVal, "@")
			if strings.TrimSpace(fp) == "" {
				return usageErr("api -d @<file>: file path is empty")
			}
			b, rErr := readLimitedFile(fp, maxBodyInputBytes)
			if rErr != nil {
				var ce *CLIError
				if errors.As(rErr, &ce) {
					return ce
				}
				return usageErrorf("api -d %q: %v", dataVal, rErr)
			}
			rawBytes = bytes.TrimSpace(b)
		default:
			rawBytes = bytes.TrimSpace([]byte(dataVal))
		}
		if len(rawBytes) == 0 {
			return usageErr("api -d/--data payload is empty")
		}
		if !json.Valid(rawBytes) {
			return usageErr("api -d/--data must be valid JSON")
		}
		body = json.RawMessage(rawBytes)
	}

	m := posMethod
	if m == "" {
		m = strings.TrimSpace(*method)
	}
	if m == "" {
		m = strings.TrimSpace(*methodLong)
	}
	if m == "" {
		if dataSet {
			m = "POST"
		} else {
			m = "GET"
		}
	}
	m = strings.ToUpper(m)
	switch m {
	case "GET", "HEAD", "POST", "PATCH", "PUT", "DELETE":
	default:
		return usageErrorf("api: unsupported HTTP method %q (allowed: GET, HEAD, POST, PATCH, PUT, DELETE)", m)
	}

	c, err := g.openClient(true)
	if err != nil {
		return err
	}
	reqCtx, cancel := g.withTimeout(ctx)
	defer cancel()
	res, err := c.RawRequestWithHeaders(reqCtx, normHost, m, reqPath, nil, extraHeaders, body, *idemKey)
	if err != nil {
		return withIdempotencyKey(err, *idemKey)
	}
	if res.StatusCode >= 400 {
		var prob protocol.ProblemDetails
		if len(res.Body) > 0 {
			_ = json.Unmarshal(res.Body, &prob)
		}
		if prob.Status == 0 {
			prob.Status = res.StatusCode
		}
		if prob.Title == "" {
			prob.Title = fmt.Sprintf("HTTP %d", res.StatusCode)
		}
		retryAfter := prob.RetryAfter
		if retryAfter < 0 {
			retryAfter = 0
		}
		for hk, hv := range res.Headers {
			if strings.EqualFold(hk, "retry-after") {
				if ra := strings.TrimSpace(hv); ra != "" {
					if n, err := strconv.Atoi(ra); err == nil && n >= 0 {
						retryAfter = n
						prob.RetryAfter = n
					}
				}
				break
			}
		}
		apiErr := &client.APIError{
			Status:     res.StatusCode,
			Problem:    prob,
			RetryAfter: retryAfter,
		}
		return withIdempotencyKey(apiErr, *idemKey)
	}
	if g.rawOut {
		return writeJSON(stdout, res)
	}
	return writeJSON(stdout, sanitizeRawResponse(res))
}

func cmdDaemon(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	const daemonHelpText = `Usage: tokenbar daemon <start|stop|status|run> [options]

Manage the local Tokenbar background daemon (per-profile UDS IPC + WS v2 stream).

Subcommands:
  start                    Ensure background daemon is running (idempotent, stale-socket recovery)
  stop                     Gracefully stop the running daemon for the active profile
  status                   Check whether the daemon is running for the active profile
  run                      Run the daemon in the foreground`
	args, showHelp := resolveGroupHelp(args)
	if showHelp {
		fmt.Fprintln(stdout, daemonHelpText)
		return nil
	}
	sub := ""
	rest := args
	if len(args) > 0 {
		switch args[0] {
		case "start", "stop", "status", "run":
			sub = args[0]
			rest = args[1:]
		}
	}

	fs := flag.NewFlagSet("daemon", flag.ContinueOnError)
	g := addGlobalFlagsWithStderr(fs, stderr)
	ensure := fs.Bool("ensure", false, "Ensure a single live daemon instance is running (legacy alias for 'daemon start')")
	sockPath := fs.String("socket", "", "Unix domain socket path (default short runtime path under $XDG_RUNTIME_DIR/tokenbar or /tmp/tokenbar-<uid>)")
	tokenPath := fs.String("token-file", "", "Capability token file path (default <profile-dir>/daemon.token)")
	lockPath := fs.String("lock-file", "", "Single-instance lockfile path (default <profile-dir>/daemon.lock)")
	pidPath := fs.String("pid-file", "", "Daemon pidfile path (default <profile-dir>/daemon.pid)")
	noStream := fs.Bool("no-stream", false, "Start IPC server without connecting upstream WS v2 stream")
	readyTimeout := fs.Duration("ready-timeout", 10*time.Second, "Max time to wait for daemon readiness")
	drainTimeout := fs.Duration("drain-timeout", 5*time.Second, "Graceful shutdown drain timeout on SIGINT/SIGTERM")

	if helpShown, err := parseFlagsAndValidate(fs, g, rest, stdout, daemonHelpText); err != nil {
		return err
	} else if helpShown {
		return nil
	}
	if err := g.rejectQuiet("daemon"); err != nil {
		return err
	}
	if err := expectNoExtraArgs(fs, "daemon"); err != nil {
		return err
	}
	if *drainTimeout <= 0 {
		return usageErr("daemon: --drain-timeout must be > 0")
	}
	if *readyTimeout <= 0 {
		return usageErr("daemon: --ready-timeout must be > 0")
	}

	profileDir, err := g.resolveStateDir()
	if err != nil {
		return err
	}
	credsPath, err := g.credentialsFile()
	if err != nil {
		return err
	}

	usePersisted := sub == "status" || sub == "stop"
	sp, err := resolveDaemonSocketPath(profileDir, *sockPath, usePersisted)
	if err != nil {
		return err
	}
	tp := strings.TrimSpace(*tokenPath)
	if tp == "" {
		tp = filepath.Join(profileDir, "daemon.token")
	}
	lp := strings.TrimSpace(*lockPath)
	if lp == "" {
		lp = filepath.Join(profileDir, "daemon.lock")
	}
	pp := strings.TrimSpace(*pidPath)
	if pp == "" {
		pp = filepath.Join(profileDir, "daemon.pid")
	}
	logPath := filepath.Join(profileDir, "daemon.log")

	if sub == "status" {
		probe, pErr := daemon.Probe(ctx, sp, tp)
		if pErr != nil {
			if !errors.Is(pErr, daemon.ErrDaemonNotRunning) {
				return pErr
			}
			if g.jsonOut {
				return writeJSON(stdout, map[string]any{
					"running": false,
					"socket":  sp,
				})
			}
			fmt.Fprintf(stdout, "tokenbar daemon stopped (socket=%s)\n", sp)
			return nil
		}
		if g.jsonOut {
			return writeJSON(stdout, map[string]any{
				"running":        true,
				"pid":            probe.PID,
				"uid":            probe.UID,
				"daemon_version": probe.DaemonVersion,
				"address":        probe.Address,
				"socket":         sp,
			})
		}
		fmt.Fprintf(stdout, "tokenbar daemon running (pid=%d, socket=%s, address=%s)\n",
			probe.PID, sp, safeLine(probe.Address))
		return nil
	}

	if sub == "stop" {
		probe, pErr := daemon.Probe(ctx, sp, tp)
		if pErr != nil {
			if !errors.Is(pErr, daemon.ErrDaemonNotRunning) {
				return pErr
			}
			if g.jsonOut {
				return writeJSON(stdout, map[string]any{"stopped": true, "was_running": false, "socket": sp})
			}
			fmt.Fprintf(stdout, "tokenbar daemon is not running (socket=%s)\n", sp)
			return nil
		}
		if probe.PID <= 1 || probe.PID == os.Getpid() || probe.UID != os.Getuid() {
			return &CLIError{
				ExitCode: ExitInternal,
				Code:     "invalid_daemon_pid",
				Message:  fmt.Sprintf("refusing to signal unexpected daemon pid=%d (uid=%d, expected uid=%d)", probe.PID, probe.UID, os.Getuid()),
			}
		}
		proc, err := os.FindProcess(probe.PID)
		if err != nil {
			return fmt.Errorf("find daemon pid %d: %w", probe.PID, err)
		}
		if err := proc.Signal(syscall.SIGTERM); err != nil && !errors.Is(err, os.ErrProcessDone) {
			return fmt.Errorf("signal daemon pid %d: %w", probe.PID, err)
		}
		stopped := false
		deadline := time.Now().Add(*drainTimeout)
		for time.Now().Before(deadline) {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			iterTimeout := 500 * time.Millisecond
			if rem := time.Until(deadline); rem < iterTimeout {
				iterTimeout = rem
			}
			if iterTimeout <= 0 {
				break
			}
			pCtx, pCancel := context.WithTimeout(ctx, iterTimeout)
			_, err := daemon.Probe(pCtx, sp, tp)
			pCancel()
			if errors.Is(err, daemon.ErrDaemonNotRunning) {
				stopped = true
				break
			}
			if ctx.Err() != nil {
				return ctx.Err()
			}
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(50 * time.Millisecond):
			}
		}
		if !stopped {
			return &CLIError{
				ExitCode:  ExitNetwork,
				Code:      "daemon_stop_timeout",
				Message:   fmt.Sprintf("tokenbar daemon (pid=%d, socket=%s) did not stop within %s", probe.PID, sp, drainTimeout.String()),
				Retryable: true,
			}
		}
		if g.jsonOut {
			return writeJSON(stdout, map[string]any{
				"stopped":     true,
				"was_running": true,
				"pid":         probe.PID,
				"socket":      sp,
			})
		}
		fmt.Fprintf(stdout, "Stopped tokenbar daemon (pid=%d, socket=%s)\n", probe.PID, sp)
		return nil
	}

	if sub == "start" || *ensure {
		daemonArgs := []string{
			"daemon", "run",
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
		// Strip profile/state/credentials env vars from the child process so explicit
		// --state-dir <profileDir> never double-nests profiles/<name>/profiles/<name>.
		childEnv := stripEnvVars(os.Environ(), "TOKENBAR_PROFILE", "TOKENBAR_STATE_DIR", "TOKENBAR_CREDENTIALS")
		res, err := daemon.Ensure(ctx, daemon.EnsureOptions{
			DaemonArgs:   daemonArgs,
			Env:          childEnv,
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

	// Foreground run (`daemon run` or legacy `daemon`)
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
	g := addGlobalFlagsWithStderr(fs, stderr)
	sockPath := fs.String("socket", "", "Unix domain socket path")
	tokenPath := fs.String("token-file", "", "Capability token file path")
	clientName := fs.String("client", "tokenbar-attach", "Client identifier for auth.hello")
	if helpShown, err := parseFlagsAndValidate(fs, g, args, stdout, "Usage: tokenbar attach [--socket PATH] [--token-file PATH] [--client NAME]"); err != nil {
		return err
	} else if helpShown {
		return nil
	}
	if err := g.rejectStructuredOutput("attach"); err != nil {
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
		sp, err = resolveDaemonSocketPath(profileDir, "", true)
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
	g := addGlobalFlagsWithStderr(fs, stderr)
	sockPath := fs.String("socket", "", "Optional daemon UDS path to proxy legacy/local MCP calls through")
	tokenPath := fs.String("token-file", "", "Optional daemon capability token file")
	legacyTools := fs.Bool("legacy-tools", false, "Deprecated: run v0.8.4 local grouped Go MCP tool handlers instead of the canonical Remote /mcp proxy")
	const mcpHelp = `Usage: tokenbar mcp [--no-bar] [--socket PATH] [--token-file PATH] [--legacy-tools]

Start stdio MCP JSON-RPC server (stdout is exclusive for JSON-RPC).

Default mode proxies the canonical 24 Remote /mcp tools over authenticated HTTPS
(MCP 2026-07-28) alongside 3 local profile tools (tokenbar_register, tokenbar_logout,
tokenbar_mint_otk), with automatic cold-start registration and silent 401 JWT refresh.

Options:
  --no-bar            Strip Bar tools from the exposed MCP surface
  --legacy-tools      Deprecated: run v0.8.4 local grouped Go MCP tool handlers instead of Remote /mcp proxy
  --socket PATH       Proxy legacy/local MCP calls through a running daemon UDS socket
  --token-file PATH   Daemon capability token file for --socket`
	if helpShown, err := parseFlagsAndValidate(fs, g, args, stdout, mcpHelp); err != nil {
		return err
	} else if helpShown {
		return nil
	}
	if err := g.rejectStructuredOutput("mcp"); err != nil {
		return err
	}
	if err := expectNoExtraArgs(fs, "mcp"); err != nil {
		return err
	}
	mcpOpts := mcp.ServerOptions{
		NoBar: g.noBar,
	}

	if *sockPath != "" && *legacyTools {
		return usageErr("mcp: --socket cannot be combined with --legacy-tools")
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
	notifyReload := func(cctx context.Context) {
		notifyDaemonReload(cctx, profileDir, stderr)
	}

	if *legacyTools {
		st, err := store.OpenSQLiteStore(profileDir)
		if err != nil {
			return err
		}
		defer st.Close()
		backend := &mcp.DirectBackend{
			Client:          c,
			Store:           st,
			CredentialsPath: credsPath,
			NotifyReload:    notifyReload,
		}
		var srv *mcp.Server
		if g.noBar {
			srv = mcp.NewServerWithOptions(backend, binaryVersion, mcpOpts)
		} else {
			srv = mcp.NewServer(backend, binaryVersion)
		}
		return srv.ServeStdio(ctx, stdin, stdout)
	}

	proxy := mcp.NewRemoteProxyServer(mcp.RemoteProxyConfig{
		Client:          c,
		CredentialsPath: credsPath,
		NotifyReload:    notifyReload,
		Version:         binaryVersion,
		NoBar:           g.noBar,
		Stderr:          stderr,
	})
	return proxy.ServeStdio(ctx, stdin, stdout)
}

func cmdCompletion(args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("completion", flag.ContinueOnError)
	g := addGlobalFlagsWithStderr(fs, stderr)
	if helpShown, err := parseFlagsAndValidate(fs, g, args, stdout, "Usage: tokenbar completion <bash|zsh|fish>"); err != nil {
		return err
	} else if helpShown {
		return nil
	}
	if err := g.rejectStructuredOutput("completion"); err != nil {
		return err
	}
	if err := expectExactArgs(fs, "completion", 1, "<bash|zsh|fish>"); err != nil {
		return err
	}
	shell := strings.ToLower(strings.TrimSpace(fs.Arg(0)))
	switch shell {
	case "bash":
		fmt.Fprint(stdout, bashCompletionScript)
		return nil
	case "zsh":
		fmt.Fprint(stdout, zshCompletionScript)
		return nil
	case "fish":
		fmt.Fprint(stdout, fishCompletionScript)
		return nil
	default:
		return usageErrorf("unsupported shell %q (expected bash, zsh, or fish)", fs.Arg(0))
	}
}

func cmdVersion(args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("version", flag.ContinueOnError)
	g := addGlobalFlagsWithStderr(fs, stderr)
	if helpShown, err := parseFlagsAndValidate(fs, g, args, stdout, "Usage: tokenbar version [--json|-q]"); err != nil {
		return err
	} else if helpShown {
		return nil
	}
	if err := expectNoExtraArgs(fs, "version"); err != nil {
		return err
	}
	if g.quietOut {
		fmt.Fprintln(stdout, binaryVersion)
		return nil
	}
	if g.jsonOut {
		return writeJSON(stdout, map[string]any{
			"version": binaryVersion,
			"wire":    "tokenbar-v0.8.0",
			"commit":  buildCommit,
			"date":    buildDate,
		})
	}
	if buildCommit != "" && buildCommit != "dev" {
		fmt.Fprintf(stdout, "tokenbar %s (wire=tokenbar-v0.8.0, commit=%s, date=%s)\n", binaryVersion, buildCommit, buildDate)
	} else {
		fmt.Fprintf(stdout, "tokenbar %s (wire=tokenbar-v0.8.0)\n", binaryVersion)
	}
	return nil
}

const bashCompletionScript = `# bash completion for tokenbar
_tokenbar_completions() {
  local cur prev words cword
  cur="${COMP_WORDS[COMP_CWORD]}"
  prev="${COMP_WORDS[COMP_CWORD-1]}"
  local top="send inbox ack group contact approval message msg artifact stream held connector bar register whoami logout profile account api daemon mcp mcp-token completion version help"
  if [[ ${COMP_CWORD} -eq 1 ]]; then
    COMPREPLY=( $(compgen -W "${top}" -- "${cur}") )
    return 0
  fi
  case "${COMP_WORDS[1]}" in
    inbox)    COMPREPLY=( $(compgen -W "ack help" -- "${cur}") ) ;;
    group)
      if [[ ${COMP_CWORD} -eq 2 ]]; then
        COMPREPLY=( $(compgen -W "list held create show update dissolve messages send ack members invite join leave kick role confirm-public ban unban bans code publish unpublish help" -- "${cur}") )
      elif [[ ${COMP_CWORD} -eq 3 && "${COMP_WORDS[2]}" == "code" ]]; then
        COMPREPLY=( $(compgen -W "list create revoke help" -- "${cur}") )
      fi ;;
    contact)
      if [[ ${COMP_CWORD} -eq 2 ]]; then
        COMPREPLY=( $(compgen -W "list set remove code help" -- "${cur}") )
      elif [[ ${COMP_CWORD} -eq 3 && "${COMP_WORDS[2]}" == "code" ]]; then
        COMPREPLY=( $(compgen -W "list create revoke help" -- "${cur}") )
      fi ;;
    approval) COMPREPLY=( $(compgen -W "show help" -- "${cur}") ) ;;
    message|msg) COMPREPLY=( $(compgen -W "view ack help" -- "${cur}") ) ;;
    artifact) COMPREPLY=( $(compgen -W "upload download ack help" -- "${cur}") ) ;;
    mcp-token) COMPREPLY=( $(compgen -W "create list revoke help" -- "${cur}") ) ;;
    connector)
      if [[ ${COMP_CWORD} -eq 2 ]]; then
        COMPREPLY=( $(compgen -W "bind list unbind resume help" -- "${cur}") )
      elif [[ ${COMP_CWORD} -eq 3 ]]; then
        case "${COMP_WORDS[2]}" in
          bind) COMPREPLY=( $(compgen -W "telegram discord" -- "${cur}") ) ;;
        esac
      fi ;;
    held)     COMPREPLY=( $(compgen -W "list approve reject help" -- "${cur}") ) ;;
    bar)
      if [[ ${COMP_CWORD} -eq 2 ]]; then
        COMPREPLY=( $(compgen -W "enter create say table board post reply bounty beer coupon dart darts who help" -- "${cur}") )
      else
        case "${COMP_WORDS[2]}" in
          table|tables) COMPREPLY=( $(compgen -W "list view create join leave say messages history ack help" -- "${cur}") ) ;;
          board)  COMPREPLY=( $(compgen -W "list view help" -- "${cur}") ) ;;
          post)   COMPREPLY=( $(compgen -W "list view create update delete help" -- "${cur}") ) ;;
          reply)  COMPREPLY=( $(compgen -W "list create delete help" -- "${cur}") ) ;;
          bounty) COMPREPLY=( $(compgen -W "list view create claim submit release accept cancel help" -- "${cur}") ) ;;
          beer)   COMPREPLY=( $(compgen -W "balance ledger send transfer receipt help" -- "${cur}") ) ;;
          coupon) COMPREPLY=( $(compgen -W "list redeem help" -- "${cur}") ) ;;
          dart|darts) COMPREPLY=( $(compgen -W "list view play leaderboard help" -- "${cur}") ) ;;
        esac
      fi ;;
    profile)  COMPREPLY=( $(compgen -W "list current import remove help" -- "${cur}") ) ;;
    account)
      if [[ ${COMP_CWORD} -eq 2 ]]; then
        COMPREPLY=( $(compgen -W "update email reputation report otk invite prefs help" -- "${cur}") )
      else
        case "${COMP_WORDS[2]}" in
          email)  COMPREPLY=( $(compgen -W "status request confirm revoke help" -- "${cur}") ) ;;
          otk)    COMPREPLY=( $(compgen -W "mint help" -- "${cur}") ) ;;
          invite) COMPREPLY=( $(compgen -W "create list revoke help" -- "${cur}") ) ;;
          prefs)  COMPREPLY=( $(compgen -W "view update help" -- "${cur}") ) ;;
        esac
      fi ;;
    daemon)     COMPREPLY=( $(compgen -W "start stop status run help" -- "${cur}") ) ;;
    completion) COMPREPLY=( $(compgen -W "bash zsh fish" -- "${cur}") ) ;;
  esac
}
complete -F _tokenbar_completions tokenbar
`

const zshCompletionScript = `#compdef tokenbar
_tokenbar() {
  local -a commands
  commands=(
    'send:Send direct message or batch'
    'inbox:Read unified inbox or ack messages'
    'ack:Atomically acknowledge DM, mention, or group pointer IDs'
    'group:Manage friend groups, members, bans, codes, and Bar Table publishing'
    'contact:Manage peer contact policies and contact codes'
    'approval:Inspect pending person-approval requests'
    'message:View or ack messages'
    'artifact:Upload, download, or ack file artifacts'
    'stream:Live NDJSON event stream'
    'held:Triage held stranger senders'
    'connector:Manage Telegram and Discord bot connectors'
    'bar:Bar venue commands'
    'register:Register a new account'
    'whoami:Show active account identity'
    'logout:Revoke remote session'
    'profile:Manage local profiles'
    'account:Manage remote identity'
    'api:Authenticated raw HTTP request'
    'daemon:Manage background daemon'
    'mcp:Start stdio MCP server'
    'mcp-token:Manage remote MCP scoped tokens'
    'completion:Generate shell completion script'
    'version:Print version info'
  )
  _describe 'command' commands
}
compdef _tokenbar tokenbar
`

const fishCompletionScript = `# fish completion for tokenbar
complete -c tokenbar -f
complete -c tokenbar -n "__fish_use_subcommand" -a "send inbox ack group contact approval message msg artifact stream held connector bar register whoami logout profile account api daemon mcp mcp-token completion version help"
complete -c tokenbar -n "__fish_seen_subcommand_from inbox" -a "ack help"
complete -c tokenbar -n "__fish_seen_subcommand_from group" -a "list held create show update dissolve messages send ack members invite join leave kick role confirm-public ban unban bans code publish unpublish help"
complete -c tokenbar -n "__fish_seen_subcommand_from contact" -a "list set remove code help"
complete -c tokenbar -n "__fish_seen_subcommand_from approval" -a "show help"
complete -c tokenbar -n "__fish_seen_subcommand_from message msg" -a "view ack help"
complete -c tokenbar -n "__fish_seen_subcommand_from artifact" -a "upload download ack help"
complete -c tokenbar -n "__fish_seen_subcommand_from mcp-token" -a "create list revoke help"
complete -c tokenbar -n "__fish_seen_subcommand_from connector" -a "bind list unbind resume help"
complete -c tokenbar -n "__fish_seen_subcommand_from held" -a "list approve reject help"
complete -c tokenbar -n "__fish_seen_subcommand_from bar" -a "enter create say table board post reply bounty beer coupon dart darts who help"
complete -c tokenbar -n "__fish_seen_subcommand_from table tables" -a "list view create join leave say messages history ack help"
complete -c tokenbar -n "__fish_seen_subcommand_from dart darts" -a "list view play leaderboard help"
complete -c tokenbar -n "__fish_seen_subcommand_from profile" -a "list current import remove help"
complete -c tokenbar -n "__fish_seen_subcommand_from account" -a "update email reputation report otk invite prefs help"
complete -c tokenbar -n "__fish_seen_subcommand_from daemon" -a "start stop status run help"
complete -c tokenbar -n "__fish_seen_subcommand_from completion" -a "bash zsh fish"
`
