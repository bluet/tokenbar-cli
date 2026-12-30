package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/bluet/tokenbar-cli/internal/client"
	"github.com/bluet/tokenbar-cli/internal/protocol"
)

// isStdinTTYOverride is an optional test hook to deterministically simulate TTY / non-TTY stdin.
var isStdinTTYOverride *bool

func isReaderTTY(r io.Reader) bool {
	if isStdinTTYOverride != nil {
		return *isStdinTTYOverride
	}
	f, ok := r.(*os.File)
	if !ok {
		return false
	}
	return isFileTTY(f)
}

var reArgvTelegramBotToken = regexp.MustCompile(`[0-9]{6,15}:[A-Za-z0-9_-]{20,}`)

func cmdConnector(ctx context.Context, args []string, stdin io.Reader, stdout, stderr io.Writer) error {
	args, showHelp := resolveGroupHelp(args)
	if len(args) == 0 || showHelp {
		const helpText = `Usage: tokenbar connector <subcommand> [options] [argv]

Manage v0.7c external BYO-bot connectors (Telegram and Discord).
Bot tokens are NEVER accepted as CLI arguments or flags.

Subcommands:
  bind <telegram|discord>   Bind a bot connector (--token-stdin, --takeover)
  list                      List external connector bindings
  unbind <binding_id>       Unbind and tear down a connector binding
  resume <binding_id>       Resume a paused connector binding

Run 'tokenbar connector <subcommand> help' (or -h / --help) for subcommand options.`
		if showHelp {
			fmt.Fprintln(stdout, helpText)
			return nil
		}
		return usageErr("connector requires a subcommand: bind | list | unbind | resume")
	}
	sub := args[0]
	rest := args[1:]

	switch sub {
	case "bind":
		return cmdConnectorBind(ctx, rest, stdin, stdout, stderr)
	case "list":
		return cmdConnectorList(ctx, rest, stdout, stderr)
	case "unbind":
		return cmdConnectorUnbind(ctx, rest, stdout, stderr)
	case "resume":
		return cmdConnectorResume(ctx, rest, stdout, stderr)
	default:
		return usageErrorf("unknown connector subcommand %q (expected bind, list, unbind, resume)", sub)
	}
}

func readLimitedLine(ctx context.Context, stdin io.Reader, maxBytes int64, label string) ([]byte, error) {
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
		buf := make([]byte, 0, 128)
		var b [1]byte
		for {
			n, err := stdin.Read(b[:])
			if n > 0 {
				if b[0] == '\n' {
					ch <- readRes{data: buf}
					return
				}
				buf = append(buf, b[0])
				if int64(len(buf)) > maxBytes {
					ch <- readRes{data: buf}
					return
				}
			}
			if err != nil {
				if errors.Is(err, io.EOF) {
					ch <- readRes{data: buf}
					return
				}
				ch <- readRes{err: err}
				return
			}
		}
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

func cmdConnectorBind(ctx context.Context, args []string, stdin io.Reader, stdout, stderr io.Writer) error {
	// Explicitly refuse any attempt to pass bot token secrets on argv (leaks in ps)!
	for _, a := range args {
		low := strings.ToLower(strings.TrimLeft(a, "-"))
		if low == "token" || strings.HasPrefix(low, "token=") ||
			low == "bot-token" || strings.HasPrefix(low, "bot-token=") ||
			low == "bot_token" || strings.HasPrefix(low, "bot_token=") ||
			reArgvTelegramBotToken.MatchString(a) {
			return usageErr("refused: bot token must never be passed on argv; use --token-stdin or interactive prompt")
		}
	}

	fs := flag.NewFlagSet("connector bind", flag.ContinueOnError)
	g := addGlobalFlagsWithStderr(fs, stderr)
	tokenStdin := fs.Bool("token-stdin", false, "Read bot token from stdin (argv secrets are forbidden)")
	takeover := fs.Bool("takeover", false, "Replace an existing webhook on this bot (Telegram: getUpdates bots cannot be auto-detected)")

	const helpText = `Usage: tokenbar connector bind [options] <telegram|discord>

Bind a BYO Telegram or Discord bot to the active Tokenbar account.
The bot token is NEVER accepted via CLI arguments or --token flags; pass it via
--token-stdin, piped stdin, or enter it at the hidden interactive prompt.

Options:
  --token-stdin            Read bot token from stdin
  --takeover               Replace an existing webhook configured on the bot
                           (Telegram warning: getUpdates long-polling bots cannot be auto-detected)`

	if helpShown, err := parseFlagsAndValidate(fs, g, args, stdout, helpText); err != nil {
		return err
	} else if helpShown {
		return nil
	}
	if fs.NArg() == 0 {
		return usageErr("connector bind requires <telegram|discord>")
	}
	if fs.NArg() > 1 {
		// Deliberately do NOT echo extra positional args in case the caller mistakenly passed a secret token.
		return usageErr("refused: connector bind accepts only <telegram|discord>; bot token must never be passed on argv (use --token-stdin or interactive prompt)")
	}

	connectorType, err := client.ValidateConnectorType(fs.Arg(0))
	if err != nil {
		return err
	}

	var rawBytes []byte
	switch {
	case *tokenStdin:
		rawBytes, err = readLimitedStdin(ctx, stdin, 4096, "connector bind --token-stdin")
	case isReaderTTY(stdin):
		fmt.Fprintf(stderr, "Enter %s bot token: ", connectorType)
		restore, _ := disableTerminalEcho(stdin)
		var restoreOnce sync.Once
		doRestore := func() { restoreOnce.Do(restore) }
		defer doRestore()
		rawBytes, err = readLimitedLine(ctx, stdin, 4096, "connector bind")
		doRestore()
		fmt.Fprintln(stderr)
	default:
		rawBytes, err = readLimitedStdin(ctx, stdin, 4096, "connector bind")
	}
	if err != nil {
		return err
	}

	if strings.TrimSpace(string(rawBytes)) == "" {
		return usageErr("connector bind: bot token is empty (pass via --token-stdin, piped stdin, or interactive prompt)")
	}
	botToken, err := client.ValidateConnectorBotToken(connectorType, string(rawBytes))
	if err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}

	if connectorType == protocol.ConnectorTypeTelegram && *takeover && !g.jsonOut && !g.quietOut {
		fmt.Fprintln(stderr, "warning: --takeover replaces any existing Telegram webhook; bots using long-polling (getUpdates) cannot be auto-detected and must be stopped manually.")
	}

	c, err := g.openClient(true)
	if err != nil {
		return err
	}
	reqCtx, cancel := g.withTimeout(ctx)
	defer cancel()

	res, err := c.BindConnector(reqCtx, connectorType, botToken, *takeover)
	if err != nil {
		return err
	}

	san := protocol.SanitizeBindConnectorResponse(*res)
	if g.quietOut {
		_, err := fmt.Fprintln(stdout, safeLine(san.BindingID))
		return err
	}
	if g.jsonOut {
		return writeJSON(stdout, san)
	}
	verb := "Bound"
	if san.Rotated {
		verb = "Rotated"
	}
	fmt.Fprintf(stdout, "%s %s connector %s (bot_id=%s, username=%s, status=%s)\n",
		verb,
		safeLine(san.ConnectorType),
		safeLine(san.BindingID),
		safeLine(san.ExternalBotID),
		safeLine(san.ExternalBotUsername),
		safeLine(san.Status),
	)
	return nil
}

func cmdConnectorList(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("connector list", flag.ContinueOnError)
	g := addGlobalFlagsWithStderr(fs, stderr)

	const helpText = `Usage: tokenbar connector list [options]

List external connector bindings for the active account.`

	if helpShown, err := parseFlagsAndValidate(fs, g, args, stdout, helpText); err != nil {
		return err
	} else if helpShown {
		return nil
	}
	if err := expectNoExtraArgs(fs, "connector list"); err != nil {
		return err
	}

	c, err := g.openClient(true)
	if err != nil {
		return err
	}
	reqCtx, cancel := g.withTimeout(ctx)
	defer cancel()

	res, err := c.ListConnectors(reqCtx)
	if err != nil {
		return err
	}

	san := make([]protocol.ConnectorBinding, len(res.Bindings))
	for i, b := range res.Bindings {
		san[i] = protocol.SanitizeConnectorBinding(b)
	}

	if g.quietOut {
		for _, b := range san {
			if _, err := fmt.Fprintln(stdout, safeLine(b.ID)); err != nil {
				return err
			}
		}
		return nil
	}
	if g.jsonOut {
		return writeJSON(stdout, map[string]any{
			"items":    san,
			"bindings": san,
		})
	}
	if len(san) == 0 {
		fmt.Fprintln(stdout, "No connector bindings found.")
		return nil
	}
	for _, b := range san {
		detail := ""
		if b.StatusDetail != nil && strings.TrimSpace(*b.StatusDetail) != "" {
			detail = "\tdetail=" + safeLine(*b.StatusDetail)
		}
		fmt.Fprintf(stdout, "%s\t%s\tbot_id=%s\tusername=%s\tstatus=%s%s\tcreated_at=%s\tupdated_at=%s\n",
			safeLine(b.ID),
			safeLine(b.ConnectorType),
			safeLine(b.ExternalBotID),
			safeLine(b.ExternalBotUsername),
			safeLine(b.Status),
			detail,
			safeLine(b.CreatedAt),
			safeLine(b.UpdatedAt),
		)
	}
	return nil
}

func cmdConnectorUnbind(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("connector unbind", flag.ContinueOnError)
	g := addGlobalFlagsWithStderr(fs, stderr)

	const helpText = `Usage: tokenbar connector unbind [options] <binding_id>

Unbind and tear down an external connector binding via DELETE /me/connectors/<binding_id>.`

	if helpShown, err := parseFlagsAndValidate(fs, g, args, stdout, helpText); err != nil {
		return err
	} else if helpShown {
		return nil
	}
	if err := expectExactArgs(fs, "connector unbind", 1, "<binding_id>"); err != nil {
		return err
	}

	bindingID, err := client.ValidateConnectorBindingID(fs.Arg(0))
	if err != nil {
		return err
	}

	c, err := g.openClient(true)
	if err != nil {
		return err
	}
	reqCtx, cancel := g.withTimeout(ctx)
	defer cancel()

	res, err := c.UnbindConnector(reqCtx, bindingID)
	if err != nil {
		return err
	}

	san := protocol.SanitizeUnbindConnectorResponse(*res)
	if san.ID == "" {
		san.ID = protocol.Neutralize(bindingID)
	}
	if g.quietOut {
		_, err := fmt.Fprintln(stdout, safeLine(san.ID))
		return err
	}
	if g.jsonOut {
		return writeJSON(stdout, san)
	}
	prefix := ""
	if san.ConnectorType != "" {
		prefix = safeLine(san.ConnectorType) + " "
	}
	if san.AlreadyDeleted {
		fmt.Fprintf(stdout, "Already unbound %sconnector %s (status=%s)\n", prefix, safeLine(san.ID), safeLine(san.Status))
		return nil
	}
	fmt.Fprintf(stdout, "Unbinding %sconnector %s (status=%s, revoked_grants=%d, cancelled_jobs=%d)\n",
		prefix, safeLine(san.ID), safeLine(san.Status), san.RevokedGrants, san.CancelledJobs)
	return nil
}

func cmdConnectorResume(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("connector resume", flag.ContinueOnError)
	g := addGlobalFlagsWithStderr(fs, stderr)

	const helpText = `Usage: tokenbar connector resume [options] <binding_id>

Resume a paused external connector binding via POST /me/connectors/<binding_id>/resume.`

	if helpShown, err := parseFlagsAndValidate(fs, g, args, stdout, helpText); err != nil {
		return err
	} else if helpShown {
		return nil
	}
	if err := expectExactArgs(fs, "connector resume", 1, "<binding_id>"); err != nil {
		return err
	}

	bindingID, err := client.ValidateConnectorBindingID(fs.Arg(0))
	if err != nil {
		return err
	}

	c, err := g.openClient(true)
	if err != nil {
		return err
	}
	reqCtx, cancel := g.withTimeout(ctx)
	defer cancel()

	res, err := c.ResumeConnector(reqCtx, bindingID)
	if err != nil {
		return err
	}

	san := protocol.SanitizeResumeConnectorResponse(*res)
	if san.ID == "" {
		san.ID = protocol.Neutralize(bindingID)
	}
	if g.quietOut {
		_, err := fmt.Fprintln(stdout, safeLine(san.ID))
		return err
	}
	if g.jsonOut {
		return writeJSON(stdout, san)
	}
	prefix := ""
	if san.ConnectorType != "" {
		prefix = safeLine(san.ConnectorType) + " "
	}
	if san.Resumed {
		fmt.Fprintf(stdout, "Resumed %sconnector %s (status=%s, generation=%d)\n", prefix, safeLine(san.ID), safeLine(san.Status), san.Generation)
		return nil
	}
	fmt.Fprintf(stdout, "No change for %sconnector %s (status=%s, generation=%d, resumed=false)\n", prefix, safeLine(san.ID), safeLine(san.Status), san.Generation)
	return nil
}
