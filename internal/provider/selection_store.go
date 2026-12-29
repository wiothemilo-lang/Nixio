package provider

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"unicode"
	"unicode/utf8"
)

const (
	SelectionVersion       = 1
	SelectionProfileLimit  = 12
	SelectionNameLimit     = 48
	SelectionIDLimit       = 64
	SelectionModelLimit    = 128
	electronVersion        = 1
	electronIDLimit        = 40
	electronProviderLimit  = 16
	electronModelLimit     = 40
	selectionEndpointLimit = 512
	selectionFile          = "native-provider-selection.json"
	electronFile           = "model-config.json"
	selectionBytes         = 256 * 1024
)

var (
	ErrSelectionMissing = errors.New("ERR_SELECTION_MISSING")
	ErrSelectionInvalid = errors.New("ERR_SELECTION_INVALID")
	ErrSelectionVersion = errors.New("ERR_SELECTION_VERSION")
	ErrSelectionLimit   = errors.New("ERR_SELECTION_LIMIT")
	ErrSelectionUnsafe  = errors.New("ERR_SELECTION_UNSAFE")
	ErrSelectionRead    = errors.New("ERR_SELECTION_READ")
	ErrSelectionWrite   = errors.New("ERR_SELECTION_WRITE")
	ErrSelectionChanged = errors.New("ERR_SELECTION_CHANGED")
)

// SelectionProfile contains only public picker values. Credential scopes are
// derived by the transport and are never part of this document.
type SelectionProfile struct {
	ID       string     `json:"id"`
	Name     string     `json:"name"`
	Provider ProviderID `json:"provider"`
	Model    string     `json:"model"`
	Effort   string     `json:"effort,omitempty"`
	Endpoint string     `json:"endpoint,omitempty"`
}
type SelectionSettings struct {
	Version  int                `json:"version"`
	ActiveID string             `json:"activeId"`
	Profiles []SelectionProfile `json:"profiles"`
}
type SelectionStatus string

const (
	SelectionReady             SelectionStatus = "ready"
	SelectionUnknownModel      SelectionStatus = "unknown_model"
	SelectionUnsupportedEffort SelectionStatus = "unsupported_effort"
	SelectionUnsupportedAgent  SelectionStatus = "unsupported_agent"
	SelectionInvalid           SelectionStatus = "invalid"
)

var (
	profileID = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.-]*$`)
	// Defense against accidentally pasting credentials into public text fields.
	credentialText = regexp.MustCompile(`(?i)(?:\b(?:bearer|basic)\s+|(?:^|[^a-z0-9])(?:sk-|AIza|ya29\.|gh[pousr]_|github_pat_|xox[baprs]-|eyJ[a-z0-9_-]+\.)|\b(?:api[-_ ]?key|(?:access[-_ ]?)?token|secret|password|authorization)\s*[:=/])`)
)

func publicField(v string, limit int) bool {
	if v == "" || len(v) > limit*utf8.UTFMax || utf8.RuneCountInString(v) > limit || strings.TrimSpace(v) != v {
		return false
	}
	if strings.ContainsAny(v, "?#@\\=") || strings.Contains(v, "://") || credentialText.MatchString(v) {
		return false
	}
	// encoding/json replaces unpaired UTF-16 surrogate escapes with RuneError.
	// Refuse that marker rather than silently changing a stored model or ID.
	return strings.IndexFunc(v, func(r rune) bool { return r == utf8.RuneError || unicode.IsControl(r) || unicode.Is(unicode.Cf, r) }) < 0
}

func validProfileHeader(p SelectionProfile) bool {
	if !publicField(p.ID, SelectionIDLimit) || !profileID.MatchString(p.ID) || !publicField(p.Name, SelectionNameLimit) {
		return false
	}
	switch p.Provider {
	case ProviderOpenAI:
		// Reject encoded separators, empty queries and embedded tokens before
		// canonicalization. Preserve the exact endpoint used for credential lookup.
		if len(p.Endpoint) > selectionEndpointLimit || strings.TrimSpace(p.Endpoint) != p.Endpoint || strings.ContainsAny(p.Endpoint, "?#%\\= \t\r\n") || credentialText.MatchString(p.Endpoint) {
			return false
		}
		ep, err := CanonicalizeEndpoint(p.Endpoint)
		if err != nil || ep.Host == "" || ep.RawURL != strings.TrimRight(p.Endpoint, "/") {
			return false
		}
		u, err := url.Parse(ep.RawURL)
		if err != nil || strings.HasSuffix(u.Host, ":") {
			return false
		}
		if port := u.Port(); port != "" {
			n, err := strconv.ParseUint(port, 10, 16)
			return err == nil && n > 0
		}
		return true
	case ProviderGemini, ProviderAnthropic, ProviderChatGPT:
		return p.Endpoint == ""
	default:
		return false
	}
}

func (p SelectionProfile) valid() bool {
	return validProfileHeader(p) && publicField(p.Model, SelectionModelLimit) && len(p.Effort) <= len("medium") && NormalizeEffort(p.Effort) == p.Effort
}

// Status is derived at use time. Unlisted selections survive a round trip;
// callers must not silently upgrade them to the catalogue default.
func (p SelectionProfile) Status() SelectionStatus {
	if !p.valid() {
		return SelectionInvalid
	}
	if p.Provider == ProviderChatGPT {
		return SelectionUnsupportedAgent
	}
	caps := ResolveModelCapabilities(p.Provider, p.Model)
	if !caps.Known {
		return SelectionUnknownModel
	}
	if p.Effort != "" && !caps.SupportsEffort {
		return SelectionUnsupportedEffort
	}
	return SelectionReady
}

func (cfg SelectionSettings) Validate() error {
	if cfg.Version != SelectionVersion {
		return ErrSelectionVersion
	}
	if len(cfg.Profiles) > SelectionProfileLimit {
		return ErrSelectionLimit
	}
	if cfg.Profiles == nil || len(cfg.ActiveID) > SelectionIDLimit {
		return ErrSelectionInvalid
	}
	ids := map[string]bool{}
	names := map[string]bool{}
	for _, p := range cfg.Profiles {
		if !p.valid() || ids[p.ID] || names[strings.ToLower(p.Name)] {
			return ErrSelectionInvalid
		}
		ids[p.ID] = true
		names[strings.ToLower(p.Name)] = true
	}
	if cfg.ActiveID != "" && !ids[cfg.ActiveID] {
		return ErrSelectionInvalid
	}
	return nil
}

// Active returns a copy, including an unavailable selection. No default is inferred.
func (cfg SelectionSettings) Active() (SelectionProfile, bool) {
	for _, p := range cfg.Profiles {
		if p.ID == cfg.ActiveID && p.ID != "" {
			return p, true
		}
	}
	return SelectionProfile{}, false
}

// SelectionStore uses an existing, trusted, application-owned userData directory.
// All filenames are fixed. The controller owns the store, never the renderer.
type SelectionStore struct{ dir string }

func NewSelectionStore(userData string) *SelectionStore { return &SelectionStore{dir: userData} }

// The native file is tiny. Serialize local writers even across store instances.
var selectionLock sync.RWMutex

func (s *SelectionStore) checkDir(write bool) error {
	if s == nil || !filepath.IsAbs(s.dir) || strings.HasPrefix(s.dir, `\\`) || strings.HasPrefix(s.dir, "//") {
		return ErrSelectionUnsafe
	}
	info, err := os.Lstat(filepath.Clean(s.dir))
	if err != nil {
		return ErrSelectionRead
	}
	if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return ErrSelectionUnsafe
	}
	if write && info.Mode().Perm()&0200 == 0 {
		return ErrSelectionWrite
	}
	return nil
}

func (s *SelectionStore) read(name string) ([]byte, error) {
	if err := s.checkDir(false); err != nil {
		return nil, err
	}
	path := filepath.Join(s.dir, name)
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, ErrSelectionMissing
	}
	if err != nil {
		return nil, ErrSelectionRead
	}
	if !info.Mode().IsRegular() {
		return nil, ErrSelectionUnsafe
	}
	if info.Size() > selectionBytes {
		return nil, ErrSelectionLimit
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, ErrSelectionRead
	}
	defer f.Close()
	opened, err := f.Stat()
	if err != nil || !os.SameFile(info, opened) {
		return nil, ErrSelectionUnsafe
	}
	raw, err := io.ReadAll(io.LimitReader(f, selectionBytes+1))
	if err != nil {
		return nil, ErrSelectionRead
	}
	if len(raw) > selectionBytes {
		return nil, ErrSelectionLimit
	}
	return raw, nil
}

// The standard struct decoder accepts duplicate and case-insensitive keys.
// Decode an exact field set so a newer document can never be rewritten lossy.
func selectionObject(raw []byte, fields map[string]any) error {
	if !utf8.Valid(raw) {
		return ErrSelectionInvalid
	}
	d := json.NewDecoder(bytes.NewReader(raw))
	if tok, err := d.Token(); err != nil || tok != json.Delim('{') {
		return ErrSelectionInvalid
	}
	for d.More() {
		tok, err := d.Token()
		key, ok := tok.(string)
		if err != nil || !ok || fields[key] == nil {
			return ErrSelectionInvalid
		}
		var value json.RawMessage
		if d.Decode(&value) != nil || string(value) == "null" || json.Unmarshal(value, fields[key]) != nil {
			return ErrSelectionInvalid
		}
		delete(fields, key)
	}
	if end, err := d.Token(); err != nil || end != json.Delim('}') || d.Decode(new(json.RawMessage)) != io.EOF {
		return ErrSelectionInvalid
	}
	return nil
}

func decodeSelection(raw []byte) (SelectionSettings, error) {
	var cfg SelectionSettings
	var profiles []json.RawMessage
	fields := map[string]any{"version": &cfg.Version, "activeId": &cfg.ActiveID, "profiles": &profiles}
	if selectionObject(raw, fields) != nil || fields["version"] != nil {
		return SelectionSettings{}, ErrSelectionInvalid
	}
	if cfg.Version != SelectionVersion {
		return SelectionSettings{}, ErrSelectionVersion
	}
	if len(fields) != 0 {
		return SelectionSettings{}, ErrSelectionInvalid
	}
	if len(profiles) > SelectionProfileLimit {
		return SelectionSettings{}, ErrSelectionLimit
	}
	cfg.Profiles = make([]SelectionProfile, len(profiles))
	for i, v := range profiles {
		p := &cfg.Profiles[i]
		if err := selectionObject(v, map[string]any{"id": &p.ID, "name": &p.Name, "provider": &p.Provider, "model": &p.Model, "effort": &p.Effort, "endpoint": &p.Endpoint}); err != nil {
			return SelectionSettings{}, err
		}
	}
	if err := cfg.Validate(); err != nil {
		return SelectionSettings{}, err
	}
	return cfg, nil
}

func (s *SelectionStore) Load() (SelectionSettings, error) {
	selectionLock.RLock()
	defer selectionLock.RUnlock()
	raw, err := s.read(selectionFile)
	if err != nil {
		return SelectionSettings{}, err
	}
	return decodeSelection(raw)
}

func (s *SelectionStore) writableSnapshot() ([]byte, error) {
	if err := s.checkDir(true); err != nil {
		return nil, err
	}
	prior, err := s.read(selectionFile)
	if err == ErrSelectionMissing {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if _, err = decodeSelection(prior); err != nil {
		return nil, err
	}
	info, err := os.Lstat(filepath.Join(s.dir, selectionFile))
	if err != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0600 != 0600 {
		return nil, ErrSelectionWrite
	}
	return prior, nil
}

// Save replaces the entire validated native document, never the Electron file.
func (s *SelectionStore) Save(cfg SelectionSettings) error {
	return s.save(cfg, os.Rename)
}

func (s *SelectionStore) save(cfg SelectionSettings, rename func(string, string) error) error {
	if err := cfg.Validate(); err != nil {
		return err
	}
	raw, err := json.Marshal(cfg)
	if err != nil {
		return ErrSelectionInvalid
	}
	if len(raw) > selectionBytes {
		return ErrSelectionLimit
	}
	selectionLock.Lock()
	defer selectionLock.Unlock()
	before, err := s.writableSnapshot()
	if err != nil {
		return err
	}
	f, err := os.CreateTemp(filepath.Clean(s.dir), ".selection-*")
	if err != nil {
		return ErrSelectionWrite
	}
	committed := false
	defer func() {
		if !committed {
			_ = os.Remove(f.Name())
		}
	}()
	_, err = f.Write(raw)
	if err == nil {
		err = f.Sync()
	}
	if f.Close() != nil || err != nil {
		return ErrSelectionWrite
	}
	current, err := s.writableSnapshot()
	if err != nil {
		return err
	}
	if !bytes.Equal(before, current) {
		return ErrSelectionChanged
	}
	if rename(f.Name(), filepath.Join(s.dir, selectionFile)) != nil {
		return ErrSelectionWrite
	}
	committed = true
	return nil
}

// SelectionCatalogEntry describes a picker, not an active profile. In particular
// a provider with no models (e.g. LM Studio) has no implied model or effort.
type SelectionCatalogEntry struct {
	ID, Name               string
	Provider               ProviderID
	Endpoint, DefaultModel string
	Models                 []string
}

// ReadElectronCatalog is an explicit import preview. Only the public v1
// model-config.json shape is accepted; no OpenCode or credential imports.
func (s *SelectionStore) ReadElectronCatalog() ([]SelectionCatalogEntry, error) {
	raw, err := s.read(electronFile)
	if err != nil {
		return nil, err
	}
	var version int
	var providers []json.RawMessage
	if err := selectionObject(raw, map[string]any{"version": &version, "providers": &providers}); err != nil {
		return nil, err
	}
	if version != electronVersion {
		return nil, ErrSelectionVersion
	}
	if len(providers) == 0 {
		return nil, ErrSelectionInvalid
	}
	if len(providers) > electronProviderLimit {
		return nil, ErrSelectionLimit
	}
	out := make([]SelectionCatalogEntry, 0, len(providers))
	ids := map[string]bool{}
	for _, v := range providers {
		var entry SelectionCatalogEntry
		var models []json.RawMessage
		err := selectionObject(v, map[string]any{"id": &entry.ID, "label": &entry.Name, "type": &entry.Provider, "baseUrl": &entry.Endpoint, "defaultModel": &entry.DefaultModel, "models": &models})
		if err != nil || models == nil || ids[entry.ID] || len(entry.ID) > electronIDLimit || entry.Provider != ProviderGemini && entry.Provider != ProviderOpenAI {
			return nil, ErrSelectionInvalid
		}
		header := SelectionProfile{ID: entry.ID, Name: entry.Name, Provider: entry.Provider, Endpoint: entry.Endpoint}
		if !validProfileHeader(header) {
			return nil, ErrSelectionInvalid
		}
		ids[entry.ID] = true
		if len(models) > electronModelLimit {
			return nil, ErrSelectionLimit
		}
		for _, item := range models {
			var model string
			if len(item) > 0 && item[0] == '{' {
				fields := map[string]any{"id": &model, "name": &model, "model": &model}
				if selectionObject(item, fields) != nil || len(fields) != 2 {
					return nil, ErrSelectionInvalid
				}
			} else if json.Unmarshal(item, &model) != nil {
				return nil, ErrSelectionInvalid
			}
			if !publicField(model, SelectionModelLimit) {
				return nil, ErrSelectionInvalid
			}
			if !slices.Contains(entry.Models, model) {
				entry.Models = append(entry.Models, model)
			}
		}
		if entry.DefaultModel != "" && !slices.Contains(entry.Models, entry.DefaultModel) {
			return nil, ErrSelectionInvalid
		}
		out = append(out, entry)
	}
	return out, nil
}
