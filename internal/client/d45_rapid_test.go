package client_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
	"pgregory.net/rapid"

	"github.com/bluet/tokenbar-cli/internal/client"
	"github.com/bluet/tokenbar-cli/internal/protocol"
	"github.com/bluet/tokenbar-cli/internal/store"
)

type deliverOutcome struct {
	acked              bool
	ackedID            string
	persistedAtAckTime bool
	closed             bool
}

type wsSimCmd struct {
	close4000 bool
	msg       protocol.MessagePayloadV2
	reply     chan deliverOutcome
}

type d45StateMachine struct {
	t   *testing.T
	dir string

	srv *httptest.Server
	st  *store.SQLiteStore
	api *client.Client

	connectedCh chan chan wsSimCmd
	activeCmdCh chan wsSimCmd

	connCancel context.CancelFunc
	connDone   chan error
	connected  bool

	mu             sync.Mutex
	diskFailing    bool
	nextMsgNum     int
	allMessages    []protocol.MessagePayloadV2
	ackedByServer  map[string]int
	emittedByHook  map[string]int
	d45Violation   string
}

func newD45StateMachine(t *testing.T) *d45StateMachine {
	t.Helper()
	dir := t.TempDir()
	st, err := store.OpenSQLiteStore(dir)
	if err != nil {
		t.Fatalf("OpenSQLiteStore: %v", err)
	}

	m := &d45StateMachine{
		t:             t,
		dir:           dir,
		st:            st,
		connectedCh:   make(chan chan wsSimCmd, 4),
		ackedByServer: make(map[string]int),
		emittedByHook: make(map[string]int),
	}

	m.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/login" {
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(protocol.LoginResponse{
				Address:         "tb-amber-fox@id.tokenbar.me",
				JWT:             "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJkNDUifQ.sig0000000001",
				JWTExpiresEpoch: time.Now().Unix() + 3600,
			})
			return
		}
		if r.URL.Path != "/messages/stream" || r.URL.Query().Get("version") != "2" {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		conn, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer conn.CloseNow()

		ctx := r.Context()
		helloBytes, _ := json.Marshal(protocol.HelloFrameV2{
			Type:              "hello",
			Version:           2,
			MaxInFlightCount:  64,
			MaxInFlightBytes:  1048576,
			ReconnectJitterMS: protocol.ReconnectJitterMS{Min: 1, Max: 2},
		})
		if err := conn.Write(ctx, websocket.MessageText, helloBytes); err != nil {
			return
		}

		connCmdCh := make(chan wsSimCmd)
		m.connectedCh <- connCmdCh

		for {
			select {
			case <-ctx.Done():
				return
			case cmd, ok := <-connCmdCh:
				if !ok {
					return
				}
				if cmd.close4000 {
					_ = conn.Close(websocket.StatusCode(protocol.CloseResumable), "simulated drain")
					cmd.reply <- deliverOutcome{closed: true}
					return
				}
				frameBytes, _ := json.Marshal(protocol.MessageFrameV2{
					Type:    "message",
					Version: 2,
					Message: cmd.msg,
				})
				if err := conn.Write(ctx, websocket.MessageText, frameBytes); err != nil {
					cmd.reply <- deliverOutcome{closed: true}
					return
				}

				_, raw, err := conn.Read(ctx)
				if err != nil {
					cmd.reply <- deliverOutcome{closed: true}
					return
				}
				cf, parseErr := protocol.ParseClientFrame(raw)
				if parseErr != nil || cf.Type != "ack" {
					cmd.reply <- deliverOutcome{closed: true}
					return
				}

				// CRITICAL D45 REAL-TIME PROBE: the instant ACK hits the wire, message MUST already be in SQLite!
				m.mu.Lock()
				persisted := m.st.HasMessage(cf.Ack.MessageID)
				m.ackedByServer[cf.Ack.MessageID]++
				if !persisted && m.d45Violation == "" {
					m.d45Violation = fmt.Sprintf("ACK received for %s before durable SQLite commit", cf.Ack.MessageID)
				}
				m.mu.Unlock()

				cmd.reply <- deliverOutcome{
					acked:              true,
					ackedID:            cf.Ack.MessageID,
					persistedAtAckTime: persisted,
				}
			}
		}
	}))

	apiClient, err := client.New(client.Config{
		APIOrigin: m.srv.URL,
		Credentials: &store.Credentials{
			Origin:      m.srv.URL,
			Address:     "tb-amber-fox@id.tokenbar.me",
			MasterToken: "tbk_live_SYNTHETIC00000000000000000000001",
		},
	})
	if err != nil {
		t.Fatalf("client.New: %v", err)
	}
	m.api = apiClient
	return m
}

func (m *d45StateMachine) ensureConnected(rt *rapid.T) {
	if m.connected {
		return
	}

	ctx, cancel := context.WithCancel(context.Background())
	m.connCancel = cancel
	m.connDone = make(chan error, 1)

	stream := client.NewStreamClient(m.api, m.st, client.StreamHandlers{
		OnMessage: func(msg protocol.InboxItem) {
			m.mu.Lock()
			m.emittedByHook[msg.ID]++
			m.mu.Unlock()
		},
	})
	go func() {
		m.connDone <- stream.RunOnce(ctx)
	}()

	select {
	case ch := <-m.connectedCh:
		m.activeCmdCh = ch
		m.connected = true
	case err := <-m.connDone:
		cancel()
		rt.Fatalf("RunOnce exited before connecting: %v", err)
	case <-time.After(5 * time.Second):
		cancel()
		rt.Fatal("timed out waiting for WS v2 connection")
	}
}

func (m *d45StateMachine) disconnect() {
	if !m.connected {
		return
	}
	if m.activeCmdCh != nil {
		close(m.activeCmdCh)
		m.activeCmdCh = nil
	}
	m.connCancel()
	<-m.connDone
	m.connected = false
}

func (m *d45StateMachine) deliver(rt *rapid.T, msg protocol.MessagePayloadV2) {
	m.ensureConnected(rt)

	wasPersisted := m.st.HasMessage(msg.ID)
	m.mu.Lock()
	failing := m.diskFailing
	m.mu.Unlock()

	reply := make(chan deliverOutcome, 1)
	m.activeCmdCh <- wsSimCmd{msg: msg, reply: reply}
	outcome := <-reply

	if outcome.closed {
		// Server handler already returned; wait for client RunOnce to finish cleanly.
		m.activeCmdCh = nil
		<-m.connDone
		m.connCancel()
		m.connected = false
		if !failing {
			rt.Fatalf("unexpected disconnect when disk is healthy for msg %s", msg.ID)
		}
		if wasPersisted {
			rt.Fatalf("already-persisted duplicate %s should have deduped cleanly even during disk failure", msg.ID)
		}
		return
	}

	if !outcome.acked || outcome.ackedID != msg.ID {
		rt.Fatalf("expected ACK for %s, got %+v", msg.ID, outcome)
	}
	if !outcome.persistedAtAckTime {
		rt.Fatalf("D45 VIOLATION: ACK emitted for %s before SQLite commit", msg.ID)
	}
	if failing && !wasPersisted {
		rt.Fatalf("D45 VIOLATION: new msg %s was ACKed despite injected disk failure", msg.ID)
	}
	// Wait briefly for client-side MarkAcked + OnMessage after writeWSJSON to settle deterministically.
	// Synchronize by polling HasMessage (already true) and letting RunOnce reach next conn.Read via a lightweight yield if needed.
	deadline := time.Now().Add(2 * time.Second)
	for {
		m.mu.Lock()
		emitted := m.emittedByHook[msg.ID]
		m.mu.Unlock()
		if emitted >= 1 {
			break
		}
		if time.Now().After(deadline) {
			rt.Fatalf("timed out waiting for OnMessage(%s) after ACK", msg.ID)
		}
		time.Sleep(100 * time.Microsecond)
	}
}

func (m *d45StateMachine) ToggleDiskFailure(rt *rapid.T) {
	fail := rapid.Bool().Draw(rt, "disk_failing")
	m.mu.Lock()
	m.diskFailing = fail
	m.mu.Unlock()
	if fail {
		m.st.SetPersistHook(func(protocol.InboxItem) error {
			return errors.New("injected sqlite persistence failure")
		})
	} else {
		m.st.SetPersistHook(nil)
	}
}

func (m *d45StateMachine) DeliverNewMessage(rt *rapid.T) {
	m.nextMsgNum++
	// Deliberately allow out-of-order inbox_seq values.
	seq := rapid.Int64Range(1, 500).Draw(rt, "inbox_seq")
	id := fmt.Sprintf("msg_sim_%04d", m.nextMsgNum)
	msg := protocol.MessagePayloadV2{
		ID:          id,
		InboxSeq:    seq,
		From:        "tb-silver-owl@id.tokenbar.me",
		Body:        fmt.Sprintf("payload-%d-seq-%d", m.nextMsgNum, seq),
		Format:      "text",
		Kind:        "message",
		ReceiptID:   fmt.Sprintf("rcpt_sim_%04d", m.nextMsgNum),
		PostedEpoch: 1766192500 + int64(m.nextMsgNum),
	}
	m.allMessages = append(m.allMessages, msg)
	m.deliver(rt, msg)
}

func (m *d45StateMachine) RedeliverExistingMessage(rt *rapid.T) {
	if len(m.allMessages) == 0 {
		rt.Skip("no messages generated yet")
	}
	idx := rapid.IntRange(0, len(m.allMessages)-1).Draw(rt, "redeliver_idx")
	m.deliver(rt, m.allMessages[idx])
}

func (m *d45StateMachine) ForceReconnect4000(rt *rapid.T) {
	if !m.connected {
		m.ensureConnected(rt)
	}
	reply := make(chan deliverOutcome, 1)
	m.activeCmdCh <- wsSimCmd{close4000: true, reply: reply}
	<-reply
	m.activeCmdCh = nil
	<-m.connDone
	m.connCancel()
	m.connected = false
}

func (m *d45StateMachine) CrashAndReopenSQLite(rt *rapid.T) {
	m.disconnect()
	if err := m.st.Close(); err != nil {
		rt.Fatalf("Close SQLiteStore: %v", err)
	}
	reopened, err := store.OpenSQLiteStore(m.dir)
	if err != nil {
		rt.Fatalf("reopen SQLiteStore: %v", err)
	}
	m.st = reopened
	m.mu.Lock()
	failing := m.diskFailing
	m.mu.Unlock()
	if failing {
		m.st.SetPersistHook(func(protocol.InboxItem) error {
			return errors.New("injected sqlite persistence failure")
		})
	}
}

func (m *d45StateMachine) Check(rt *rapid.T) {
	m.mu.Lock()
	violation := m.d45Violation
	ackedSnap := make(map[string]int, len(m.ackedByServer))
	for k, v := range m.ackedByServer {
		ackedSnap[k] = v
	}
	emittedSnap := make(map[string]int, len(m.emittedByHook))
	for k, v := range m.emittedByHook {
		emittedSnap[k] = v
	}
	m.mu.Unlock()

	if violation != "" {
		rt.Fatal(violation)
	}

	stored := m.st.ListMessages(0, false)
	storedSet := make(map[string]struct{}, len(stored))
	for _, sm := range stored {
		if _, dup := storedSet[sm.Message.ID]; dup {
			rt.Fatalf("SQLite contains duplicate message_id %s", sm.Message.ID)
		}
		storedSet[sm.Message.ID] = struct{}{}
	}

	// (I1.a) Every ACKed message MUST be durably stored in SQLite.
	for id := range ackedSnap {
		if _, ok := storedSet[id]; !ok {
			rt.Fatalf("D45 VIOLATION: message %s was ACKed but is missing from SQLite", id)
		}
	}

	// (I1.b) Every durably stored message MUST be surfaced via OnMessage exactly once (zero loss, zero duplication).
	for id := range storedSet {
		if emittedSnap[id] != 1 {
			rt.Fatalf("D45 VIOLATION: committed message %s emitted %d times (want 1)", id, emittedSnap[id])
		}
	}

	// (I1.c) No uncommitted message was ever surfaced or ACKed.
	for id, count := range emittedSnap {
		if _, ok := storedSet[id]; !ok && count > 0 {
			rt.Fatalf("D45 VIOLATION: uncommitted message %s was emitted %d times", id, count)
		}
	}
}

func (m *d45StateMachine) finish(rt *rapid.T) {
	// Final recovery convergence: heal disk, replay all unacked messages, reopen SQLite, verify 100% delivery & zero dupes.
	m.mu.Lock()
	m.diskFailing = false
	m.mu.Unlock()
	m.st.SetPersistHook(nil)

	for _, msg := range m.allMessages {
		if !m.st.HasMessage(msg.ID) {
			m.deliver(rt, msg)
		}
	}
	m.disconnect()

	if err := m.st.Close(); err != nil {
		rt.Fatalf("final Close: %v", err)
	}
	reopened, err := store.OpenSQLiteStore(m.dir)
	if err != nil {
		rt.Fatalf("final reopen SQLiteStore: %v", err)
	}
	m.st = reopened
	defer func() {
		_ = m.st.Close()
		m.srv.Close()
	}()

	// After recovery, EVERY generated message must be durably present in reopened SQLite and emitted exactly once.
	m.Check(rt)
	for _, msg := range m.allMessages {
		if !m.st.HasMessage(msg.ID) {
			rt.Fatalf("recovery lost message %s", msg.ID)
		}
	}
}

func TestPropertyD45PersistBeforeACKStateMachine(t *testing.T) {
	rapid.Check(t, func(rt *rapid.T) {
		sm := newD45StateMachine(t)
		defer sm.finish(rt)
		rt.Repeat(rapid.StateMachineActions(sm))
	})
}
