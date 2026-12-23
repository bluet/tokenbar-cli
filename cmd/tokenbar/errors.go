package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"syscall"

	"github.com/bluet/tokenbar-cli/internal/client"
	"github.com/bluet/tokenbar-cli/internal/protocol"
	"github.com/bluet/tokenbar-cli/internal/store"
)

// Canonical exit codes (3-model reviewed P0 contract).
const (
	ExitOK        = 0 // Success
	ExitInternal  = 1 // Internal / unexpected error
	ExitUsage     = 2 // Usage / validation / 400 / 413 / 422 (non-retryable)
	ExitAuth      = 3 // Auth / permission (401 / 403 / origin mismatch / not registered)
	ExitNotFound  = 4 // Not found (404)
	ExitConflict  = 5 // Conflict / overwrite guard (409)
	ExitRateLimit = 6 // Rate limited (429 — retry after retry_after)
	ExitNetwork   = 7 // Network / timeout / 5xx (outcome unknown — retry with same --idempotency-key)
)

// ErrOriginMismatch indicates stored credentials are bound to a different origin than requested.
var ErrOriginMismatch = errors.New("origin mismatch")

// CLIError represents a classified CLI error with an explicit exit code and machine-readable metadata.
type CLIError struct {
	ExitCode                 int
	Code                     string
	Message                  string
	Retryable                bool
	RetryAfter               int
	IdempotencyKey           string
	idempotencyKeyPrePrinted bool
	Err                      error
}

func (e *CLIError) Error() string {
	if e.Message != "" {
		return e.Message
	}
	if e.Err != nil {
		return e.Err.Error()
	}
	return e.Code
}

func (e *CLIError) Unwrap() error {
	return e.Err
}

func usageErr(msg string) *CLIError {
	return &CLIError{ExitCode: ExitUsage, Code: "usage_error", Message: msg}
}

func usageErrorf(format string, args ...any) *CLIError {
	return usageErr(fmt.Sprintf(format, args...))
}

func notFoundErr(msg string) *CLIError {
	return &CLIError{ExitCode: ExitNotFound, Code: "not_found", Message: msg}
}

func withIdempotencyKey(err error, key string) error {
	if err == nil || strings.TrimSpace(key) == "" {
		return err
	}
	ce := classifyError(err)
	if ce.IdempotencyKey == "" {
		ce.IdempotencyKey = strings.TrimSpace(key)
	}
	return ce
}

func withIdempotencyKeyPrePrinted(err error, key string, prePrinted bool) error {
	if err == nil || strings.TrimSpace(key) == "" {
		return err
	}
	ce := classifyError(err)
	if ce.IdempotencyKey == "" {
		ce.IdempotencyKey = strings.TrimSpace(key)
	}
	if prePrinted {
		ce.idempotencyKeyPrePrinted = true
	}
	return ce
}

// classifyError maps any error returned by CLI commands into a deterministic CLIError (exit codes 1..7).
func classifyError(err error) *CLIError {
	if err == nil {
		return nil
	}
	var ce *CLIError
	if errors.As(err, &ce) {
		cp := *ce
		if cp.ExitCode == 0 {
			cp.ExitCode = ExitInternal
		}
		if cp.Code == "" {
			cp.Code = defaultCodeForExit(cp.ExitCode)
		}
		if cp.Message == "" {
			cp.Message = err.Error()
		}
		return &cp
	}

	var apiErr *client.APIError
	if errors.As(err, &apiErr) {
		code := strings.TrimSpace(apiErr.Problem.Reason)
		msg := protocol.RedactSecrets(apiErr.Error())
		switch {
		case apiErr.Status == http.StatusBadRequest:
			if code == "" {
				code = "bad_request"
			}
			return &CLIError{ExitCode: ExitUsage, Code: code, Message: msg, Err: err}
		case apiErr.Status == http.StatusRequestEntityTooLarge:
			if code == "" {
				code = "payload_too_large"
			}
			return &CLIError{ExitCode: ExitUsage, Code: code, Message: msg, Err: err}
		case apiErr.Status == http.StatusUnprocessableEntity:
			if code == "" {
				code = "validation_error"
			}
			return &CLIError{ExitCode: ExitUsage, Code: code, Message: msg, Err: err}
		case apiErr.Status == http.StatusUnauthorized:
			if code == "" {
				code = "unauthorized"
			}
			return &CLIError{ExitCode: ExitAuth, Code: code, Message: msg, Err: err}
		case apiErr.Status == http.StatusForbidden:
			if code == "" {
				code = "forbidden"
			}
			return &CLIError{ExitCode: ExitAuth, Code: code, Message: msg, Err: err}
		case apiErr.Status == http.StatusNotFound:
			if code == "" {
				code = "not_found"
			}
			return &CLIError{ExitCode: ExitNotFound, Code: code, Message: msg, Err: err}
		case apiErr.Status == http.StatusConflict || apiErr.Status == http.StatusPreconditionFailed:
			if code == "" {
				code = "conflict"
			}
			return &CLIError{ExitCode: ExitConflict, Code: code, Message: msg, Err: err}
		case apiErr.Status == http.StatusTooManyRequests:
			if code == "" {
				code = "rate_limited"
			}
			return &CLIError{
				ExitCode:   ExitRateLimit,
				Code:       code,
				Message:    msg,
				Retryable:  true,
				RetryAfter: apiErr.RetryAfter,
				Err:        err,
			}
		case apiErr.Status >= 500 && apiErr.Status <= 599:
			if code == "" {
				code = "server_error"
			}
			return &CLIError{
				ExitCode:   ExitNetwork,
				Code:       code,
				Message:    msg,
				Retryable:  true,
				RetryAfter: apiErr.RetryAfter,
				Err:        err,
			}
		case apiErr.Status >= 400 && apiErr.Status < 500:
			if code == "" {
				code = "client_error"
			}
			return &CLIError{ExitCode: ExitUsage, Code: code, Message: msg, Err: err}
		default:
			if code == "" {
				code = "api_error"
			}
			return &CLIError{ExitCode: ExitInternal, Code: code, Message: msg, Err: err}
		}
	}

	if errors.Is(err, client.ErrNotRegistered) {
		return &CLIError{ExitCode: ExitAuth, Code: "not_registered", Message: err.Error(), Err: err}
	}
	if errors.Is(err, ErrOriginMismatch) {
		return &CLIError{ExitCode: ExitAuth, Code: "origin_mismatch", Message: err.Error(), Err: err}
	}
	if errors.Is(err, client.ErrInvalidInput) {
		return &CLIError{ExitCode: ExitUsage, Code: "invalid_input", Message: protocol.RedactSecrets(err.Error()), Err: err}
	}
	if errors.Is(err, store.ErrCredentialsExist) {
		return &CLIError{ExitCode: ExitConflict, Code: "credentials_exist", Message: err.Error(), Err: err}
	}
	if errors.Is(err, store.ErrMigrationConflict) {
		return &CLIError{ExitCode: ExitConflict, Code: "migration_conflict", Message: err.Error(), Err: err}
	}
	if errors.Is(err, store.ErrAccountMismatch) {
		return &CLIError{ExitCode: ExitConflict, Code: "account_mismatch", Message: protocol.RedactSecrets(err.Error()), Err: err}
	}
	if errors.Is(err, store.ErrInvalidProfileName) {
		return &CLIError{ExitCode: ExitUsage, Code: "invalid_profile", Message: err.Error(), Err: err}
	}

	if errors.Is(err, context.Canceled) {
		return &CLIError{
			ExitCode:  ExitInternal,
			Code:      "canceled",
			Message:   protocol.RedactSecrets(err.Error()),
			Retryable: false,
			Err:       err,
		}
	}

	var netClientErr *client.NetworkError
	if errors.As(err, &netClientErr) {
		code := "network_error"
		if netClientErr.Timeout {
			code = "timeout"
		}
		return &CLIError{
			ExitCode:  ExitNetwork,
			Code:      code,
			Message:   protocol.RedactSecrets(netClientErr.Error()),
			Retryable: true,
			Err:       err,
		}
	}

	if errors.Is(err, context.DeadlineExceeded) {
		return &CLIError{
			ExitCode:  ExitNetwork,
			Code:      "timeout",
			Message:   protocol.RedactSecrets(err.Error()),
			Retryable: true,
			Err:       err,
		}
	}

	// Check filesystem errors BEFORE net.Error / syscall.Errno because syscall.Errno implements net.Error
	// and errors.As unwraps *os.PathError / *os.LinkError -> syscall.Errno (e.g. EACCES, ENOSPC).
	var pathErr *os.PathError
	if errors.As(err, &pathErr) {
		return &CLIError{
			ExitCode:  ExitInternal,
			Code:      "filesystem_error",
			Message:   protocol.RedactSecrets(err.Error()),
			Retryable: false,
			Err:       err,
		}
	}
	var linkErr *os.LinkError
	if errors.As(err, &linkErr) {
		return &CLIError{
			ExitCode:  ExitInternal,
			Code:      "filesystem_error",
			Message:   protocol.RedactSecrets(err.Error()),
			Retryable: false,
			Err:       err,
		}
	}

	var opErr *net.OpError
	if errors.As(err, &opErr) {
		code := "network_error"
		if opErr.Timeout() {
			code = "timeout"
		}
		return &CLIError{
			ExitCode:  ExitNetwork,
			Code:      code,
			Message:   protocol.RedactSecrets(err.Error()),
			Retryable: true,
			Err:       err,
		}
	}

	var urlErr *url.Error
	if errors.As(err, &urlErr) {
		code := "network_error"
		if urlErr.Timeout() {
			code = "timeout"
		}
		return &CLIError{
			ExitCode:  ExitNetwork,
			Code:      code,
			Message:   protocol.RedactSecrets(err.Error()),
			Retryable: true,
			Err:       err,
		}
	}

	if errors.Is(err, syscall.ECONNREFUSED) || errors.Is(err, syscall.ECONNRESET) || errors.Is(err, syscall.EPIPE) {
		return &CLIError{
			ExitCode:  ExitNetwork,
			Code:      "network_error",
			Message:   protocol.RedactSecrets(err.Error()),
			Retryable: true,
			Err:       err,
		}
	}

	var sysErr *os.SyscallError
	if errors.As(err, &sysErr) {
		return &CLIError{
			ExitCode:  ExitInternal,
			Code:      "filesystem_error",
			Message:   protocol.RedactSecrets(err.Error()),
			Retryable: false,
			Err:       err,
		}
	}

	var netErr net.Error
	var errno syscall.Errno
	if errors.As(err, &netErr) && !errors.As(err, &errno) {
		code := "network_error"
		if netErr.Timeout() {
			code = "timeout"
		}
		return &CLIError{
			ExitCode:  ExitNetwork,
			Code:      code,
			Message:   protocol.RedactSecrets(err.Error()),
			Retryable: true,
			Err:       err,
		}
	}

	return &CLIError{
		ExitCode: ExitInternal,
		Code:     "internal_error",
		Message:  protocol.RedactSecrets(err.Error()),
		Err:      err,
	}
}

func defaultCodeForExit(code int) string {
	switch code {
	case ExitUsage:
		return "usage_error"
	case ExitAuth:
		return "auth_error"
	case ExitNotFound:
		return "not_found"
	case ExitConflict:
		return "conflict"
	case ExitRateLimit:
		return "rate_limited"
	case ExitNetwork:
		return "network_error"
	default:
		return "internal_error"
	}
}

type jsonErrorBody struct {
	Code           string `json:"code"`
	Message        string `json:"message"`
	Retryable      bool   `json:"retryable"`
	RetryAfter     int    `json:"retry_after,omitempty"`
	IdempotencyKey string `json:"idempotency_key,omitempty"`
}

type jsonErrorEnvelope struct {
	Error jsonErrorBody `json:"error"`
}

// writeError writes a classified error to stderr (as ONE JSON object when jsonMode is true,
// or as a terminal-escaped human-readable line otherwise) and returns its exit code.
func writeError(stderr io.Writer, err error, jsonMode bool) int {
	ce := classifyError(err)
	if ce == nil {
		return ExitOK
	}
	redacted := protocol.RedactSecrets(ce.Message)
	if jsonMode {
		env := jsonErrorEnvelope{
			Error: jsonErrorBody{
				Code:           ce.Code,
				Message:        redacted,
				Retryable:      ce.Retryable,
				RetryAfter:     ce.RetryAfter,
				IdempotencyKey: ce.IdempotencyKey,
			},
		}
		raw, mErr := json.Marshal(env)
		if mErr != nil {
			fmt.Fprintf(stderr, "{\"error\":{\"code\":\"internal_error\",\"message\":\"failed to encode error\",\"retryable\":false}}\n")
		} else {
			_, _ = stderr.Write(append(raw, '\n'))
		}
		return ce.ExitCode
	}
	msg := escapeTerminal(redacted)
	if ce.RetryAfter > 0 {
		fmt.Fprintf(stderr, "error: %s (retry_after=%ds)\n", msg, ce.RetryAfter)
	} else {
		fmt.Fprintf(stderr, "error: %s\n", msg)
	}
	if ce.IdempotencyKey != "" && !ce.idempotencyKeyPrePrinted {
		fmt.Fprintf(stderr, "idempotency_key=%s\n", safeLine(ce.IdempotencyKey))
	}
	return ce.ExitCode
}
