package session

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

var (
	ErrSpillNotFound = errors.New("BAD_ARGS: spilled output not found")
	ErrForeignRun    = errors.New("FOREIGN_RUN: spilled output belongs to another run or project")
	ErrSpillExpired  = errors.New("OUTPUT_LIMIT: spilled output expired")
)

// SpillConfig configures memory caps and TTL for bounded, owner-scoped tool output storage (H09).
type SpillConfig struct {
	MaxEntryBytes  int
	MaxRunBytes    int
	MaxGlobalBytes int
	TTL            time.Duration
}

func DefaultSpillConfig() SpillConfig {
	return SpillConfig{
		MaxEntryBytes:  128 * 1024,
		MaxRunBytes:    512 * 1024,
		MaxGlobalBytes: 4 * 1024 * 1024,
		TTL:            30 * time.Minute,
	}
}

type spillEntry struct {
	ref       string
	projectID string
	runID     string
	agentID   string
	content   string
	size      int
	createdAt time.Time
	access    uint64
}

// SpillStore holds oversized tool outputs with strict (ProjectID, RunID) ownership isolation,
// UTF-8-safe truncation, TTL expiration, and bounded LRU memory eviction.
type SpillStore struct {
	mu          sync.Mutex
	cfg         SpillConfig
	entries     map[string]*spillEntry
	runBytes    map[string]int
	globalBytes int
	accessSeq   uint64
	nowFn       func() time.Time
}

func NewSpillStore(cfg SpillConfig) *SpillStore {
	def := DefaultSpillConfig()
	if cfg.MaxEntryBytes <= 0 {
		cfg.MaxEntryBytes = def.MaxEntryBytes
	}
	if cfg.MaxRunBytes <= 0 {
		cfg.MaxRunBytes = def.MaxRunBytes
	}
	if cfg.MaxGlobalBytes <= 0 {
		cfg.MaxGlobalBytes = def.MaxGlobalBytes
	}
	if cfg.TTL <= 0 {
		cfg.TTL = def.TTL
	}
	return &SpillStore{
		cfg:      cfg,
		entries:  make(map[string]*spillEntry),
		runBytes: make(map[string]int),
		nowFn:    time.Now,
	}
}

// TruncateUTF8Safely truncates s to at most maxBytes bytes without ever splitting a UTF-8 rune.
func TruncateUTF8Safely(s string, maxBytes int) string {
	if maxBytes <= 0 {
		return ""
	}
	if len(s) <= maxBytes {
		return s
	}
	cut := maxBytes
	for cut > 0 && !utf8.RuneStart(s[cut]) {
		cut--
	}
	if cut == 0 {
		return ""
	}
	return s[:cut]
}

func newOpaqueRef() string {
	var b [8]byte
	_, _ = rand.Read(b[:])
	return "spill-" + hex.EncodeToString(b[:])
}

// Put stores content scoped strictly to (projectID, runID, agentID) after redacting any secrets
// and enforcing UTF-8-safe byte caps and bounded LRU eviction.
func (s *SpillStore) Put(projectID, runID, agentID, content string, secrets ...string) (ref string, truncated bool) {
	for _, sec := range secrets {
		if len(sec) >= 4 && strings.Contains(content, sec) {
			content = strings.ReplaceAll(content, sec, "[redacted]")
		}
	}
	if len(content) > s.cfg.MaxEntryBytes {
		content = TruncateUTF8Safely(content, s.cfg.MaxEntryBytes)
		truncated = true
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.nowFn()
	s.evictExpiredLocked(now)

	size := len(content)
	// Evict oldest entries in this run if run cap would be exceeded.
	for s.runBytes[runID]+size > s.cfg.MaxRunBytes {
		if !s.evictLRULocked(runID) {
			break
		}
	}
	// Evict oldest entries globally if global cap would be exceeded.
	for s.globalBytes+size > s.cfg.MaxGlobalBytes {
		if !s.evictLRULocked("") {
			break
		}
	}

	ref = newOpaqueRef()
	s.accessSeq++
	s.entries[ref] = &spillEntry{
		ref:       ref,
		projectID: projectID,
		runID:     runID,
		agentID:   agentID,
		content:   content,
		size:      size,
		createdAt: now,
		access:    s.accessSeq,
	}
	s.runBytes[runID] += size
	s.globalBytes += size
	return ref, truncated
}

// Recall reads a UTF-8-safe slice of a spilled entry strictly owned by (projectID, runID).
func (s *SpillStore) Recall(projectID, runID, ref string, offset, limit int) (chunk string, total int, hasMore bool, err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.nowFn()
	ent, ok := s.entries[ref]
	if !ok {
		return "", 0, false, ErrSpillNotFound
	}
	if now.Sub(ent.createdAt) > s.cfg.TTL {
		s.deleteLocked(ent)
		return "", 0, false, ErrSpillExpired
	}
	if ent.runID != runID || ent.projectID != projectID {
		return "", 0, false, ErrForeignRun
	}
	s.accessSeq++
	ent.access = s.accessSeq
	runes := []rune(ent.content)
	total = len(runes)
	if offset < 0 {
		offset = 0
	}
	if offset > total {
		offset = total
	}
	if limit <= 0 || limit > 16384 {
		limit = 4096
	}
	end := offset + limit
	if end > total {
		end = total
	}
	return string(runes[offset:end]), total, end < total, nil
}

// ClearRun releases all spilled memory owned by runID.
func (s *SpillStore) ClearRun(runID string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, ent := range s.entries {
		if ent.runID == runID {
			s.deleteLocked(ent)
		}
	}
}

func (s *SpillStore) GlobalBytes() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.globalBytes
}

func (s *SpillStore) deleteLocked(ent *spillEntry) {
	delete(s.entries, ent.ref)
	s.runBytes[ent.runID] -= ent.size
	if s.runBytes[ent.runID] <= 0 {
		delete(s.runBytes, ent.runID)
	}
	s.globalBytes -= ent.size
	if s.globalBytes < 0 {
		s.globalBytes = 0
	}
}

func (s *SpillStore) evictExpiredLocked(now time.Time) {
	for _, ent := range s.entries {
		if now.Sub(ent.createdAt) > s.cfg.TTL {
			s.deleteLocked(ent)
		}
	}
}

func (s *SpillStore) evictLRULocked(onlyRunID string) bool {
	var oldest *spillEntry
	for _, ent := range s.entries {
		if onlyRunID != "" && ent.runID != onlyRunID {
			continue
		}
		if oldest == nil || ent.access < oldest.access {
			oldest = ent
		}
	}
	if oldest == nil {
		return false
	}
	s.deleteLocked(oldest)
	return true
}
