package orchestrator

import (
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/wiothemilo-lang/Nixio/internal/agent"
)

// MessageKind classifies typed inter-agent communication (M04).
type MessageKind string

const (
	MsgTask          MessageKind = "task"
	MsgClarification MessageKind = "clarification"
	MsgProgress      MessageKind = "progress"
	MsgResult        MessageKind = "result"
	MsgReviewRequest MessageKind = "review_request"
	MsgSteer         MessageKind = "steer"
)

// AgentMessage is a bounded, sequence-numbered, run-scoped message between agents.
// All child messages are strictly treated as untrusted data (never system instructions or approvals).
type AgentMessage struct {
	Seq       int64       `json:"seq"`
	RunID     string      `json:"runId"`
	From      string      `json:"from"`
	To        string      `json:"to"`
	Kind      MessageKind `json:"kind"`
	Body      string      `json:"body"` // Escaped via FormatUntrustedDataBlock when consumed by models
	Untrusted bool        `json:"untrusted"`
	SentAt    time.Time   `json:"sentAt"`
	ExpiresAt time.Time   `json:"expiresAt"`
}

// Mailbox manages bounded, run-isolated inter-agent message queues with TTL and anti-injection framing (M04).
type Mailbox struct {
	mu           sync.Mutex
	runID        string
	maxPerAgent  int
	maxBodyChars int
	ttl          time.Duration
	seq          int64
	participants map[string]bool
	queues       map[string][]AgentMessage
	nowFn        func() time.Time
}

func NewMailbox(runID string, maxPerAgent int, ttl time.Duration) *Mailbox {
	if maxPerAgent <= 0 {
		maxPerAgent = 32
	}
	if ttl <= 0 {
		ttl = 10 * time.Minute
	}
	return &Mailbox{
		runID:        runID,
		maxPerAgent:  maxPerAgent,
		maxBodyChars: 4000,
		ttl:          ttl,
		participants: map[string]bool{"user": true, "coordinator": true},
		queues:       make(map[string][]AgentMessage),
		nowFn:        time.Now,
	}
}

// RegisterAgent registers a valid agent ID belonging to this run.
func (m *Mailbox) RegisterAgent(agentID string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.participants[agentID] = true
}

// Send delivers a typed message strictly within the owning RunID.
// Rejects cross-run delivery (ErrForeignRun), unknown recipient, or full queue (ErrMailboxFull).
func (m *Mailbox) Send(runID, from, to string, kind MessageKind, body string) (AgentMessage, error) {
	if runID != m.runID {
		return AgentMessage{}, ErrForeignRun
	}
	body = strings.TrimSpace(body)
	if body == "" {
		return AgentMessage{}, fmt.Errorf("%w: empty message body", ErrInvalidTransition)
	}
	runes := []rune(body)
	if len(runes) > m.maxBodyChars {
		body = string(runes[:m.maxBodyChars])
	}

	m.mu.Lock()
	defer m.mu.Unlock()
	if !m.participants[from] || !m.participants[to] {
		return AgentMessage{}, ErrForeignRun
	}
	now := m.nowFn()
	// Evict expired messages before checking cap.
	q := m.queues[to]
	live := q[:0]
	for _, existing := range q {
		if now.Before(existing.ExpiresAt) {
			live = append(live, existing)
		}
	}
	m.queues[to] = live
	if len(live) >= m.maxPerAgent {
		return AgentMessage{}, ErrMailboxFull
	}

	m.seq++
	// Any message originating from a child/peer agent is strictly flagged Untrusted=true and escaped when read.
	untrusted := from != "user"
	safeBody := body
	if untrusted {
		safeBody = agent.FormatUntrustedDataBlock("agent_msg_"+from, body, m.maxBodyChars)
	}
	msg := AgentMessage{
		Seq:       m.seq,
		RunID:     m.runID,
		From:      from,
		To:        to,
		Kind:      kind,
		Body:      safeBody,
		Untrusted: untrusted,
		SentAt:    now,
		ExpiresAt: now.Add(m.ttl),
	}
	m.queues[to] = append(m.queues[to], msg)
	return msg, nil
}

// Drain returns and removes all unexpired messages for agentID in sequence order.
func (m *Mailbox) Drain(runID, agentID string) ([]AgentMessage, error) {
	if runID != m.runID {
		return nil, ErrForeignRun
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if !m.participants[agentID] {
		return nil, ErrForeignRun
	}
	now := m.nowFn()
	q := m.queues[agentID]
	delete(m.queues, agentID)
	var out []AgentMessage
	for _, msg := range q {
		if now.Before(msg.ExpiresAt) {
			out = append(out, msg)
		}
	}
	return out, nil
}
