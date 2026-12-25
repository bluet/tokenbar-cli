package ipc

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// LoadCapabilityToken reads and trims the 0600 daemon capability token file.
func LoadCapabilityToken(path string) (string, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return "", fmt.Errorf("read capability token: %w", err)
	}
	tok := strings.TrimSpace(string(data))
	if tok == "" {
		return "", errors.New("capability token file is empty")
	}
	return tok, nil
}

// HelloResult holds the decoded auth.hello handshake response from a live daemon.
type HelloResult struct {
	Authenticated   bool   `json:"authenticated"`
	ProtocolVersion string `json:"protocol_version"`
	DaemonVersion   string `json:"daemon_version"`
	Address         string `json:"address"`
	UID             int    `json:"uid"`
	PID             int    `json:"pid"`
}

// Client is an authenticated NDJSON JSON-RPC 2.0 client over the daemon UDS.
type Client struct {
	conn     net.Conn
	reader   *bufio.Reader
	writeMu  sync.Mutex
	nextID   atomic.Int64
	callMu   sync.Mutex
	closed   bool
	hello    HelloResult
}

// Hello returns the auth.hello metadata returned by the daemon during Dial.
func (c *Client) Hello() HelloResult { return c.hello }

// dialPeerUID resolves the peer UID of a connected Unix socket (overridable in package tests).
var dialPeerUID = PeerUID

func dialVerifiedUnix(ctx context.Context, socketPath string) (net.Conn, error) {
	if err := verifySocketAndParentDir(socketPath); err != nil {
		return nil, err
	}
	var d net.Dialer
	conn, err := d.DialContext(ctx, "unix", socketPath)
	if err != nil {
		return nil, fmt.Errorf("dial daemon unix socket: %w", err)
	}
	peerUID, err := dialPeerUID(conn)
	if err != nil {
		_ = conn.Close()
		return nil, fmt.Errorf("verify daemon peer UID before auth.hello: %w", err)
	}
	if ownUID := os.Geteuid(); peerUID != ownUID {
		_ = conn.Close()
		return nil, fmt.Errorf("refused daemon connection: peer UID %d does not match current UID %d", peerUID, ownUID)
	}
	return conn, nil
}

// Dial connects to socketPath, verifies socket dir permissions/ownership and peer UID,
// and only then completes the auth.hello capability handshake.
func Dial(ctx context.Context, socketPath, capabilityToken, clientName string) (*Client, error) {
	conn, err := dialVerifiedUnix(ctx, socketPath)
	if err != nil {
		return nil, err
	}
	c := &Client{
		conn:   conn,
		reader: bufio.NewReaderSize(conn, 16*1024),
	}
	if deadline, ok := ctx.Deadline(); ok {
		_ = conn.SetDeadline(deadline)
		defer func() { _ = conn.SetDeadline(time.Time{}) }()
	}
	var helloRes HelloResult
	if err := c.Call(ctx, "auth.hello", map[string]any{
		"token":            capabilityToken,
		"protocol_version": ProtocolVersion,
		"client":           clientName,
	}, &helloRes); err != nil {
		_ = conn.Close()
		return nil, fmt.Errorf("auth.hello handshake failed: %w", err)
	}
	c.hello = helloRes
	return c, nil
}

// Call invokes a single synchronous JSON-RPC 2.0 method and decodes result into out.
// Enforces ctx deadlines/cancellation on socket I/O and strictly matches response IDs.
func (c *Client) Call(ctx context.Context, method string, params any, out any) error {
	c.callMu.Lock()
	defer c.callMu.Unlock()

	if err := ctx.Err(); err != nil {
		return err
	}
	id := c.nextID.Add(1)
	idRaw, _ := json.Marshal(id)

	var paramsRaw json.RawMessage
	if params != nil {
		b, err := json.Marshal(params)
		if err != nil {
			return err
		}
		paramsRaw = b
	}

	line, err := EncodeNDJSON(RPCRequest{
		JSONRPC: "2.0",
		ID:      idRaw,
		Method:  method,
		Params:  paramsRaw,
	})
	if err != nil {
		return err
	}

	if deadline, ok := ctx.Deadline(); ok {
		_ = c.conn.SetDeadline(deadline)
	}
	done := make(chan struct{})
	watchDone := make(chan struct{})
	go func() {
		defer close(watchDone)
		select {
		case <-ctx.Done():
			_ = c.conn.SetDeadline(time.Now())
		case <-done:
		}
	}()
	defer func() {
		close(done)
		<-watchDone
		_ = c.conn.SetDeadline(time.Time{})
	}()

	c.writeMu.Lock()
	_, err = c.conn.Write(line)
	c.writeMu.Unlock()
	if err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return err
	}

	for {
		respLine, err := ReadNDJSONLine(c.reader, MaxOutboundLineBytes)
		if err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			return err
		}
		var env struct {
			JSONRPC string          `json:"jsonrpc"`
			ID      json.RawMessage `json:"id"`
			Method  string          `json:"method"`
			Result  json.RawMessage `json:"result"`
			Error   *RPCError       `json:"error"`
		}
		if err := json.Unmarshal(respLine, &env); err != nil {
			return fmt.Errorf("decode rpc response: %w", err)
		}
		// Skip interleaved push notifications during a synchronous Call.
		if env.Method != "" && len(env.ID) == 0 {
			continue
		}
		trimmedID := bytes.TrimSpace(env.ID)
		if bytes.Equal(trimmedID, []byte("null")) && env.Error != nil {
			return env.Error
		}
		if !bytes.Equal(trimmedID, idRaw) {
			return fmt.Errorf("rpc response id mismatch: got %s, want %s", string(trimmedID), string(idRaw))
		}
		if env.Error != nil {
			return env.Error
		}
		if out != nil && len(env.Result) > 0 {
			if err := json.Unmarshal(env.Result, out); err != nil {
				return fmt.Errorf("decode rpc result: %w", err)
			}
		}
		return nil
	}
}

// Close closes the UDS connection.
func (c *Client) Close() error {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	if c.closed {
		return nil
	}
	c.closed = true
	return c.conn.Close()
}

// AttachBridge connects to the daemon UDS, verifies socket dir + peer UID, completes auth.hello automatically,
// and bridges NDJSON JSON-RPC 2.0 frames bidirectionally between stdin/stdout and the daemon socket.
// Ideal for ultra-thin host plugins (Hermes, OpenClaw, Claude Code).
func AttachBridge(ctx context.Context, socketPath, capabilityToken, clientName string, stdin io.Reader, stdout io.Writer) error {
	conn, err := dialVerifiedUnix(ctx, socketPath)
	if err != nil {
		return err
	}
	defer conn.Close()

	sockReader := bufio.NewReaderSize(conn, 16*1024)

	// Complete auth.hello handshake transparently before bridging host stdio.
	helloLine, err := EncodeNDJSON(RPCRequest{
		JSONRPC: "2.0",
		ID:      json.RawMessage(`"attach-hello"`),
		Method:  "auth.hello",
		Params: mustMarshal(map[string]any{
			"token":            capabilityToken,
			"protocol_version": ProtocolVersion,
			"client":           clientName,
		}),
	})
	if err != nil {
		return err
	}
	if _, err := conn.Write(helloLine); err != nil {
		return fmt.Errorf("send auth.hello: %w", err)
	}
	helloRespLine, err := ReadNDJSONLine(sockReader, MaxLineBytes)
	if err != nil {
		return fmt.Errorf("read auth.hello response: %w", err)
	}
	var helloResp struct {
		Error *RPCError `json:"error"`
	}
	if err := json.Unmarshal(helloRespLine, &helloResp); err != nil {
		return fmt.Errorf("invalid auth.hello response: %w", err)
	}
	if helloResp.Error != nil {
		return helloResp.Error
	}

	ctx, cancel := context.WithCancel(ctx)
	defer cancel()

	errCh := make(chan error, 2)

	// Daemon UDS -> stdout (responses + push notifications, up to MaxOutboundLineBytes).
	go func() {
		for {
			line, err := ReadNDJSONLine(sockReader, MaxOutboundLineBytes)
			if err != nil {
				if errors.Is(err, io.EOF) || errors.Is(err, net.ErrClosed) {
					errCh <- nil
					return
				}
				errCh <- err
				return
			}
			if _, err := stdout.Write(append(line, '\n')); err != nil {
				errCh <- err
				return
			}
		}
	}()

	// stdin -> Daemon UDS (host JSON-RPC requests).
	go func() {
		inReader := bufio.NewReaderSize(stdin, 16*1024)
		for {
			line, err := ReadNDJSONLine(inReader, MaxLineBytes)
			if err != nil {
				if errors.Is(err, io.EOF) {
					// Half-close the write side so the daemon finishes any in-flight RPCs,
					// flushes their responses to stdout, and then closes the socket cleanly.
					if cw, ok := conn.(interface{ CloseWrite() error }); ok {
						_ = cw.CloseWrite()
						return
					}
					errCh <- nil
					return
				}
				if errors.Is(err, ErrFrameTooLarge) {
					errResp, _ := EncodeOutboundNDJSON(RPCResponse{
						JSONRPC: "2.0",
						ID:      json.RawMessage("null"),
						Error:   &RPCError{Code: CodeFrameTooLarge, Message: "stdin NDJSON frame exceeds max_line_bytes"},
					})
					_, _ = stdout.Write(errResp)
					if errors.Is(err, ErrFrameDrainExceeded) {
						errCh <- err
						return
					}
					continue
				}
				errCh <- err
				return
			}
			if len(strings.TrimSpace(string(line))) == 0 {
				continue
			}
			if _, err := conn.Write(append(line, '\n')); err != nil {
				errCh <- err
				return
			}
		}
	}()

	select {
	case <-ctx.Done():
		_ = conn.Close()
		return nil
	case err := <-errCh:
		_ = conn.Close()
		return err
	}
}

func mustMarshal(v any) json.RawMessage {
	b, _ := json.Marshal(v)
	return b
}
