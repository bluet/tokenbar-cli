package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"github.com/bluet/tokenbar-cli/internal/client"
	"github.com/bluet/tokenbar-cli/internal/protocol"
)

func cmdArtifact(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	args, showHelp := resolveGroupHelp(args)
	if len(args) == 0 || showHelp {
		const helpText = `Usage: tokenbar artifact <subcommand> [options] [argv]

Manage v0.7b T0 file artifacts (max 5 MiB per file).

Subcommands:
  upload [options] <file>    Upload and commit a file artifact (--content-type)
  download [options] <id>    Download and verify an artifact (--out, --bar, --no-ack, --force)
  ack <id>                   Acknowledge a downloaded DM artifact

Run 'tokenbar artifact <subcommand> help' (or -h / --help) for subcommand options.`
		if showHelp {
			fmt.Fprintln(stdout, helpText)
			return nil
		}
		return usageErr("artifact requires a subcommand: upload <file> | download <id> | ack <id>")
	}
	sub := args[0]
	rest := args[1:]

	switch sub {
	case "upload":
		return cmdArtifactUpload(ctx, rest, stdout, stderr)
	case "download":
		return cmdArtifactDownload(ctx, rest, stdout, stderr)
	case "ack":
		return cmdArtifactAck(ctx, rest, stdout, stderr)
	default:
		return usageErrorf("unknown artifact subcommand %q (expected upload, download, ack)", sub)
	}
}

func cmdArtifactUpload(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("artifact upload", flag.ContinueOnError)
	g := addGlobalFlagsWithStderr(fs, stderr)
	contentType := fs.String("content-type", "", "Override detected MIME Content-Type")

	const helpText = `Usage: tokenbar artifact upload [options] <file>

Upload and commit a local regular file (<= 5 MiB) as a Tokenbar artifact.

Options:
  --content-type MIME      Override detected MIME Content-Type`

	if helpShown, err := parseFlagsAndValidate(fs, g, args, stdout, helpText); err != nil {
		return err
	} else if helpShown {
		return nil
	}
	if err := expectExactArgs(fs, "artifact upload", 1, "<file>"); err != nil {
		return err
	}

	filePath := fs.Arg(0)
	if err := client.ValidateArtifactFile(filePath); err != nil {
		return err
	}

	c, err := g.openClient(true)
	if err != nil {
		return err
	}
	reqCtx, cancel := g.withTimeout(ctx)
	defer cancel()

	art, err := c.UploadArtifactWithOptions(reqCtx, filePath, client.UploadArtifactOptions{
		ContentType: *contentType,
	})
	if err != nil {
		return err
	}

	san := protocol.SanitizeArtifact(*art)
	if g.quietOut {
		_, err := fmt.Fprintln(stdout, safeLine(san.ID))
		return err
	}
	if g.jsonOut {
		return writeJSON(stdout, san)
	}
	fmt.Fprintf(stdout, "Uploaded artifact: id=%s filename=%s content_type=%s size_bytes=%d sha256=%s status=%s\n",
		safeLine(san.ID), safeLine(san.Filename), safeLine(san.ContentType), san.SizeBytes, safeLine(san.SHA256), safeLine(san.Status))
	return nil
}

func cmdArtifactDownload(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("artifact download", flag.ContinueOnError)
	g := addGlobalFlagsWithStderr(fs, stderr)
	outFlag := fs.String("out", "", "Destination file path (defaults to sanitized server filename in current directory)")
	barMode := fs.Bool("bar", false, "Download a Bar/group artifact via unified GET /artifacts/:id (never acks)")
	noAck := fs.Bool("no-ack", false, "Skip automatic POST /artifacts/:id/ack after verified DM download")
	force := fs.Bool("force", false, "Allow overwriting an existing regular file at the destination path")

	const helpText = `Usage: tokenbar artifact download [options] <id>

Download an artifact via unified GET /artifacts/:id, verify its SHA-256 digest, write atomically, and auto-ack DM artifacts unless --no-ack or --bar.

Options:
  --out PATH               Destination file path (refuses overwrite unless --force)
  --bar                    Treat as Bar/group artifact (unified GET /artifacts/:id, no ack)
  --no-ack                 Skip automatic POST /artifacts/:id/ack after verified DM download
  --force                  Overwrite existing regular file at destination path`

	if helpShown, err := parseFlagsAndValidate(fs, g, args, stdout, helpText); err != nil {
		return err
	} else if helpShown {
		return nil
	}
	if *barMode && g.noBar {
		return usageErr("Bar commands are disabled (--no-bar)")
	}
	if err := expectExactArgs(fs, "artifact download", 1, "<id>"); err != nil {
		return err
	}

	id := strings.TrimSpace(fs.Arg(0))
	if id == "" {
		return usageErr("artifact download requires <id>")
	}

	explicitOut := strings.TrimSpace(*outFlag) != ""
	if explicitOut {
		if err := checkDownloadOutputPath(*outFlag, *force); err != nil {
			return err
		}
	}

	c, err := g.openClient(true)
	if err != nil {
		return err
	}
	reqCtx, cancel := g.withTimeout(ctx)
	defer cancel()

	var meta *protocol.ArtifactDownloadResponse
	domain := "dm"
	if *barMode {
		domain = "bar"
		meta, err = c.DownloadBarArtifact(reqCtx, id)
	} else {
		meta, err = c.DownloadDMArtifact(reqCtx, id)
	}
	if err != nil {
		return err
	}

	destPath := *outFlag
	if !explicitOut {
		fallbackID := meta.ID
		if fallbackID == "" {
			fallbackID = id
		}
		destPath = client.SanitizeArtifactFilename(meta.Filename, fallbackID)
		if err := checkDownloadOutputPath(destPath, *force); err != nil {
			return err
		}
	}

	fetched, err := c.FetchPresignedToFile(reqCtx, meta.DownloadURL, destPath, meta.SHA256, protocol.MaxArtifactBytes)
	if err != nil {
		return err
	}

	acked := false
	purged := false
	isDMScope := meta.Scope == "" || strings.EqualFold(meta.Scope, "dm")
	if !*barMode && !*noAck && isDMScope {
		ackRes, ackErr := c.AckArtifact(reqCtx, id)
		if ackErr != nil {
			return ackErr
		}
		acked = true
		purged = ackRes.Purged
	}

	resID := meta.ID
	if resID == "" {
		resID = id
	}

	if g.quietOut {
		_, err := fmt.Fprintln(stdout, safeLine(fetched.Path))
		return err
	}
	if g.jsonOut {
		out := map[string]any{
			"id":           protocol.Neutralize(resID),
			"path":         fetched.Path,
			"filename":     protocol.Neutralize(meta.Filename),
			"content_type": protocol.Neutralize(meta.ContentType),
			"size_bytes":   fetched.SizeBytes,
			"sha256":       fetched.SHA256,
			"verified":     strings.TrimSpace(meta.SHA256) != "",
			"domain":       domain,
			"acked":        acked,
		}
		if acked {
			out["purged"] = purged
		}
		if meta.LeaseExpiresAt != "" {
			out["lease_expires_at"] = protocol.Neutralize(meta.LeaseExpiresAt)
		}
		if meta.LeaseSecondsRemaining > 0 {
			out["lease_seconds_remaining"] = meta.LeaseSecondsRemaining
		}
		if meta.ExpiresAt != "" {
			out["expires_at"] = protocol.Neutralize(meta.ExpiresAt)
		}
		return writeJSON(stdout, out)
	}
	fmt.Fprintf(stdout, "Downloaded artifact %s -> %s (%d bytes, sha256=%s, acked=%t)\n",
		safeLine(resID), safeLine(fetched.Path), fetched.SizeBytes, safeLine(fetched.SHA256), acked)
	return nil
}

func cmdArtifactAck(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("artifact ack", flag.ContinueOnError)
	g := addGlobalFlagsWithStderr(fs, stderr)

	const helpText = `Usage: tokenbar artifact ack [options] <id>

Acknowledge a downloaded DM artifact via POST /artifacts/:id/ack.`

	if helpShown, err := parseFlagsAndValidate(fs, g, args, stdout, helpText); err != nil {
		return err
	} else if helpShown {
		return nil
	}
	if err := expectExactArgs(fs, "artifact ack", 1, "<id>"); err != nil {
		return err
	}

	id := strings.TrimSpace(fs.Arg(0))
	if id == "" {
		return usageErr("artifact ack requires <id>")
	}

	c, err := g.openClient(true)
	if err != nil {
		return err
	}
	reqCtx, cancel := g.withTimeout(ctx)
	defer cancel()

	res, err := c.AckArtifact(reqCtx, id)
	if err != nil {
		return err
	}

	resID := res.ID
	if resID == "" {
		resID = id
	}
	if g.quietOut {
		_, err := fmt.Fprintln(stdout, safeLine(resID))
		return err
	}
	if g.jsonOut {
		return writeJSON(stdout, map[string]any{
			"id":     protocol.Neutralize(resID),
			"purged": res.Purged,
		})
	}
	fmt.Fprintf(stdout, "Acknowledged artifact %s (purged=%t)\n", safeLine(resID), res.Purged)
	return nil
}

func checkDownloadOutputPath(dest string, force bool) error {
	if strings.TrimSpace(dest) == "" {
		return usageErr("output path must not be empty")
	}
	for _, r := range dest {
		if r < 0x20 || r == 0x7f {
			return usageErr("output path contains control character")
		}
	}
	norm := strings.ReplaceAll(dest, "\\", "/")
	for _, seg := range strings.Split(norm, "/") {
		if seg == ".." {
			return usageErrorf("output path %q must not contain '..' traversal segments", dest)
		}
	}

	dir := filepath.Dir(dest)
	dirInfo, err := os.Lstat(dir)
	if err != nil {
		return usageErrorf("output directory %q: %v", dir, err)
	}
	if dirInfo.Mode()&os.ModeSymlink != 0 || !dirInfo.IsDir() {
		return usageErrorf("output directory %q must be a real directory (not a symlink or file)", dir)
	}

	st, err := os.Lstat(dest)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return usageErrorf("stat output path %q: %v", dest, err)
	}
	if st.Mode()&os.ModeSymlink != 0 {
		return usageErrorf("refused to write through symlink %q", dest)
	}
	if !st.Mode().IsRegular() {
		return usageErrorf("refused to write to non-regular file %q", dest)
	}
	if !force {
		return &CLIError{
			ExitCode: ExitConflict,
			Code:     "file_exists",
			Message:  fmt.Sprintf("refusing to overwrite existing file %q (pass --force to overwrite)", dest),
		}
	}
	return nil
}

func validateAttachFlags(cmdName string, paths []string) error {
	if len(paths) == 0 {
		return nil
	}
	if len(paths) > protocol.MaxMessageAttachments {
		return usageErrorf("%s accepts at most %d --attach files, got %d", cmdName, protocol.MaxMessageAttachments, len(paths))
	}
	for _, p := range paths {
		if err := client.ValidateArtifactFile(p); err != nil {
			return err
		}
	}
	return nil
}

func uploadAttachments(ctx context.Context, c *client.Client, paths []string) ([]string, error) {
	if len(paths) == 0 {
		return nil, nil
	}
	ids := make([]string, 0, len(paths))
	for _, p := range paths {
		art, err := c.UploadArtifact(ctx, p)
		if err != nil {
			return nil, err
		}
		ids = append(ids, art.ID)
	}
	return ids, nil
}
