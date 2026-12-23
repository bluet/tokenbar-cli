package ipc

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
)

const (
	// ProtocolVersion is the ipc-jsonrpc-v1 protocol version string.
	ProtocolVersion = "1.0"

	// MaxLineBytes enforces the inbound NDJSON request frame size ceiling (256 KiB).
	MaxLineBytes = 256 * 1024

	// MaxOutboundLineBytes enforces the outbound daemon->client NDJSON response/notification ceiling (16 MiB).
	MaxOutboundLineBytes = 16 * 1024 * 1024

	// maxFrameDrainBytes bounds how many extra bytes ReadNDJSONLine will drain after a frame exceeds maxBytes.
	maxFrameDrainBytes = 256 * 1024

	// Standard JSON-RPC 2.0 error codes.
	CodeParseError     = -32700
	CodeInvalidRequest = -32600
	CodeMethodNotFound = -32601
	CodeInvalidParams  = -32602
	CodeInternalError  = -32603

	// Tokenbar IPC application error codes (-32001 .. -32007).
	CodeAuthRequired     = -32001
	CodeAuthFailed       = -32002
	CodeNotRegistered    = -32003
	CodeUpstreamAPIError = -32004
	CodeFrameTooLarge    = -32005
	CodeRateLimited      = -32006
	CodeStoreError       = -32007
)

// ErrFrameTooLarge indicates an NDJSON line exceeded its byte ceiling.
var ErrFrameTooLarge = errors.New("ndjson frame exceeds max_line_bytes")

// ErrFrameDrainExceeded indicates an oversized NDJSON line exceeded maxFrameDrainBytes without terminating.
var ErrFrameDrainExceeded = fmt.Errorf("%w: drain limit exceeded", ErrFrameTooLarge)

// RPCRequest represents a JSON-RPC 2.0 request or notification.
type RPCRequest struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params,omitempty"`
}

// RPCError represents a structured JSON-RPC 2.0 error object.
type RPCError struct {
	Code    int            `json:"code"`
	Message string         `json:"message"`
	Data    map[string]any `json:"data,omitempty"`
}

func (e *RPCError) Error() string {
	return fmt.Sprintf("jsonrpc error %d: %s", e.Code, e.Message)
}

// RPCResponse represents a JSON-RPC 2.0 response.
type RPCResponse struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Result  any             `json:"result,omitempty"`
	Error   *RPCError       `json:"error,omitempty"`
}

// RPCNotification represents a daemon->client JSON-RPC 2.0 push notification (no id).
type RPCNotification struct {
	JSONRPC string `json:"jsonrpc"`
	Method  string `json:"method"`
	Params  any    `json:"params"`
}

// ReadNDJSONLine reads a single '\n'-terminated line bounded by maxBytes.
// Returns ErrFrameTooLarge without unbounded allocation if a line exceeds maxBytes.
func ReadNDJSONLine(r *bufio.Reader, maxBytes int) ([]byte, error) {
	if maxBytes <= 0 {
		maxBytes = MaxLineBytes
	}
	var buf []byte
	for {
		frag, isPrefix, err := r.ReadLine()
		if err != nil {
			if errors.Is(err, io.EOF) && len(buf) > 0 {
				return buf, nil
			}
			return nil, err
		}
		if len(buf)+len(frag) > maxBytes {
			// Bound draining of remaining fragments so a malicious peer cannot stream unboundedly.
			drained := len(frag)
			for isPrefix {
				var extra []byte
				extra, isPrefix, err = r.ReadLine()
				drained += len(extra)
				if err != nil {
					break
				}
				if drained > maxFrameDrainBytes {
					return nil, ErrFrameDrainExceeded
				}
			}
			return nil, ErrFrameTooLarge
		}
		buf = append(buf, frag...)
		if !isPrefix {
			return bytes.TrimSuffix(buf, []byte("\r")), nil
		}
	}
}

// EncodeNDJSON marshals v into strict single-line compact JSON terminated by '\n' within MaxLineBytes.
func EncodeNDJSON(v any) ([]byte, error) {
	return EncodeNDJSONWithLimit(v, MaxLineBytes)
}

// EncodeOutboundNDJSON marshals v into strict single-line compact JSON terminated by '\n' within MaxOutboundLineBytes.
func EncodeOutboundNDJSON(v any) ([]byte, error) {
	return EncodeNDJSONWithLimit(v, MaxOutboundLineBytes)
}

// EncodeNDJSONWithLimit marshals v into strict single-line compact JSON terminated by '\n' bounded by maxBytes.
func EncodeNDJSONWithLimit(v any, maxBytes int) ([]byte, error) {
	if maxBytes <= 0 {
		maxBytes = MaxLineBytes
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	raw := buf.Bytes()
	// json.Encoder.Encode appends a single trailing '\n'; verify no embedded newlines exist before it.
	if len(raw) == 0 || raw[len(raw)-1] != '\n' {
		return nil, errors.New("encoded json missing trailing newline")
	}
	body := raw[:len(raw)-1]
	if bytes.IndexByte(body, '\n') >= 0 || bytes.IndexByte(body, '\r') >= 0 {
		return nil, errors.New("encoded json contains embedded newline")
	}
	if len(raw) > maxBytes {
		return nil, ErrFrameTooLarge
	}
	return raw, nil
}
