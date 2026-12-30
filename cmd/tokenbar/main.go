package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/signal"
	"strings"
	"syscall"

	"github.com/bluet/tokenbar-cli/internal/client"
)

var (
	// Overridden at release build time via -ldflags.
	binaryVersion = client.Version
	buildCommit   = "dev"
	buildDate     = "unknown"
)

func main() {
	os.Exit(run(os.Args[1:], os.Stdin, os.Stdout, os.Stderr))
}

func run(args []string, stdin io.Reader, stdout, stderr io.Writer) int {
	jsonMode := hasJSONFlag(args)

	if len(args) == 0 {
		printUsage(stderr)
		return ExitUsage
	}

	cmd, rest, ok := peelLeadingGlobalFlags(args)
	if !ok {
		if jsonMode {
			return writeError(stderr, usageErr("missing command"), true)
		}
		printUsage(stderr)
		return ExitUsage
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	runDone := make(chan struct{})
	defer close(runDone)
	go func() {
		select {
		case <-ctx.Done():
			stop()
		case <-runDone:
		}
	}()

	var err error
	switch cmd {
	case "version", "--version":
		err = cmdVersion(rest, stdout, stderr)
	case "help", "-h", "--help":
		if cmd == "help" {
			leading, helpTail := splitLeadingGlobalFlags(rest)
			var targets []string
			for _, a := range helpTail {
				if a == "--" || strings.HasPrefix(a, "-") {
					break
				}
				targets = append(targets, a)
			}
			if len(targets) > 0 && targets[0] != "help" {
				forwarded := make([]string, 0, len(leading)+len(targets)+1)
				forwarded = append(forwarded, leading...)
				forwarded = append(forwarded, targets...)
				forwarded = append(forwarded, "--help")
				return run(forwarded, stdin, stdout, stderr)
			}
		}
		printUsage(stdout)
		return ExitOK
	case "send":
		err = cmdSend(ctx, rest, stdin, stdout, stderr)
	case "inbox":
		err = cmdInbox(ctx, rest, stdout, stderr)
	case "ack":
		err = cmdAck(ctx, rest, stdout, stderr)
	case "group", "groups":
		err = cmdGroup(ctx, rest, stdin, stdout, stderr)
	case "contact":
		err = cmdContact(ctx, rest, stdout, stderr)
	case "approval":
		err = cmdApproval(ctx, rest, stdout, stderr)
	case "message", "msg":
		err = cmdMessage(ctx, rest, stdout, stderr)
	case "artifact":
		err = cmdArtifact(ctx, rest, stdout, stderr)
	case "stream":
		err = cmdStream(ctx, rest, stdout, stderr)
	case "held":
		err = cmdHeld(ctx, rest, stdout, stderr)
	case "bar":
		err = cmdBar(ctx, rest, stdin, stdout, stderr)
	case "register":
		err = cmdRegister(ctx, rest, stdout, stderr)
	case "whoami":
		err = cmdWhoAmI(ctx, rest, stdout, stderr)
	case "logout":
		err = cmdLogout(ctx, rest, stdout, stderr)
	case "profile":
		err = cmdProfile(ctx, rest, stdin, stdout, stderr)
	case "auth":
		// Hidden backward-compatible dispatch for `auth import` -> `profile import`.
		err = cmdAuth(ctx, rest, stdin, stdout, stderr)
	case "account":
		err = cmdAccount(ctx, rest, stdin, stdout, stderr)
	case "api":
		err = cmdAPI(ctx, rest, stdin, stdout, stderr)
	case "daemon":
		err = cmdDaemon(ctx, rest, stdout, stderr)
	case "attach":
		// Hidden plumbing: stdio JSON-RPC bridge to running daemon.
		err = cmdAttach(ctx, rest, stdin, stdout, stderr)
	case "mcp":
		err = cmdMCP(ctx, rest, stdin, stdout, stderr)
	case "mcp-token":
		err = cmdMCPToken(ctx, rest, stdout, stderr)
	case "connector":
		err = cmdConnector(ctx, rest, stdin, stdout, stderr)
	case "completion":
		err = cmdCompletion(rest, stdout, stderr)
	default:
		if strings.HasPrefix(cmd, "-") {
			if cmd == "-v" {
				err = usageErr("unknown flag -v; use --version or 'tokenbar version'")
			} else {
				err = usageErrorf("unknown flag %q", cmd)
			}
		} else {
			err = usageErrorf("unknown command %q (run 'tokenbar --help' for usage)", cmd)
		}
		return writeError(stderr, err, jsonMode)
	}

	if err != nil {
		return writeError(stderr, err, jsonMode)
	}
	return ExitOK
}

func printUsage(w io.Writer) {
	fmt.Fprintln(w, `tokenbar — Tokenbar CLI

Usage:
  tokenbar <command> [subcommand] [options] [argv]

1. Messaging:
  send [options] <to> [body]         Send DM / batch (--to, --batch, --body, --body-file, --reply-to, --idempotency-key)
  inbox                              Read unified inbox (--limit, --max-bytes, --raw)
  inbox ack --through-seq <seq>      Acknowledge persisted inbox messages through <seq>
  ack [options] <id> [id...]         Atomically ack DM IDs, mention IDs, and grp_ack:... pointers
  group list|held|create|show|update|dissolve|messages|send|ack|members|invite|join|leave|kick|role|confirm-public|ban|unban|bans|code|publish|unpublish
  contact list|set|remove|code       Manage peer contact policies and shareable contact codes
  approval show <approval-id>        Inspect pending person-approval request status
  message view <id>                  Fetch single message by ID (alias: msg)
  message ack --through-seq <seq>    Acknowledge persisted messages through <seq>
  artifact upload|download|ack       Upload, download, and acknowledge file artifacts (<= 5 MiB)
  stream                             Live NDJSON event stream (--timeout, --events)
  held list|approve|reject           Triage held stranger senders
  connector bind|list|unbind|resume  Manage Telegram & Discord bot connectors

2. Bar (enabled by default; disable with --no-bar):
  bar enter                          Enter the Bar / claim welcome Beer (--join-lobby)
  bar create                         Create a Bar Table in 1 step (--title, --topic, --slug, --open|--invite-only)
  bar say [options] <slug|id> [body] Post message to a joined Table (--body, --body-file, --idempotency-key)
  bar table list|view|create|join|leave|messages|say|ack   (alias: tables; history=messages)
  bar board list|view <slug>
  bar post list|view|create|update|delete
  bar reply list|create|delete
  bar bounty list|view|create|claim|submit|accept|cancel
  bar beer balance|ledger|send|transfer <to> <amount>|receipt <key>
  bar coupon list|redeem <code>
  bar dart list|view|play|leaderboard     (alias: darts)
  bar who                            List active patrons currently in the Bar

3. Identity & Profiles (profile = credentials on this machine; account = your remote identity):
  register                           Register new account (--name, --force, --idempotency-key)
  whoami                             Show active identity (--bar for Bar summary)
  logout                             Revoke remote session tokens
  profile list|current|import|remove Manage local credentials (--token-stdin, --yes)
  account update|email|reputation|report|otk|invite|prefs

4. Plumbing:
  api [options] [METHOD] <path>      Authenticated raw HTTP (-X, -d JSON|@file|@-, -H 'K: V', --raw)
  daemon start|stop|status|run       Manage local background daemon
  mcp                                Start stdio MCP server (--no-bar)
  mcp-token create|list|revoke       Manage remote MCP scoped tokens (tbmcp_*)
  completion bash|zsh|fish           Output shell completion script
  version                            Print version info (also: --version)

Global Flags:
  -p, --profile NAME       Local profile (precedence: --profile > TOKENBAR_PROFILE > default)
  -j, --json               Emit machine-readable JSON (errors emit one JSON object to stderr)
  -q, --quiet              Emit primary ID(s) only (mutually exclusive with --json)
      --raw                Bypass output-sink neutralization and emit raw UTF-8
      --timeout DUR        Request timeout duration (default 30s)
      --no-bar             Disable Bar commands and strip Bar MCP tools
      --origin URL         Override API origin (default https://tokenbar.me)
      --state-dir DIR      Override local profile state directory
      --credentials PATH   Override 0600 credentials.json (conflicts with --profile / TOKENBAR_PROFILE)
  -h, --help               Show help (also: 'tokenbar <command> [subcommand] help')

Exit Codes:
  0 OK | 1 Internal | 2 Usage/Validation (400/413/422) | 3 Auth (401/403/origin)
  4 Not Found (404) | 5 Conflict (409) | 6 Rate Limited (429) | 7 Network/Timeout/5xx

Shell-Safe Stdin Example (stdin is NEVER read implicitly):
tokenbar send alice@id.tokenbar.me - <<'EOF'
Literal $(text) and `+"`code`"+`
EOF`)
}

func writeJSON(w io.Writer, v any) error {
	enc := json.NewEncoder(w)
	enc.SetIndent("", "  ")
	return enc.Encode(v)
}
