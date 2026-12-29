package ui

import (
	"context"
	"errors"
	"fmt"
	"slices"

	"gioui.org/layout"
	"gioui.org/widget"

	"github.com/wiothemilo-lang/Nixio/internal/provider"
)

// Only detached values cross the job boundary. Editors, clickables and draft
// ownership stay on the Gio loop, including when Escape cancels a preview.
type providerDialog struct {
	base, draft                                                                               provider.SelectionSettings
	current                                                                                   provider.SelectionProfile
	variants                                                                                  map[provider.ProviderID]provider.SelectionProfile
	name, model, endpoint                                                                     widget.Editor
	key                                                                                       *widget.Editor
	next, add, remove, change, effort, preview, advance, use, checkKey, saveKey, close, apply widget.Clickable
	choices                                                                                   []provider.SelectionProfile
	choice                                                                                    int
	list                                                                                      layout.List
	message                                                                                   string
	failed, committing, loaded, loadStarted                                                   bool
}

func (m *providerDialog) selectDraft(p provider.SelectionProfile) {
	m.variants = make(map[provider.ProviderID]provider.SelectionProfile)
	m.name.SetText(p.Name)
	m.endpoint.SetText(p.Endpoint)
	m.setVariant(p)
}

func (m *providerDialog) setVariant(p provider.SelectionProfile) {
	m.current = p
	m.model.SetText(p.Model)
	if p.Provider == provider.ProviderOpenAI {
		m.endpoint.SetText(p.Endpoint)
	}
	m.key = &widget.Editor{Mask: '•', SingleLine: true}
	m.message, m.failed = "", false
}

func (m *providerDialog) profile() provider.SelectionProfile {
	p := m.current
	p.Name, p.Model = m.name.Text(), m.model.Text()
	if p.Provider == provider.ProviderOpenAI {
		p.Endpoint = m.endpoint.Text()
	} else {
		p.Endpoint = ""
	}
	return p
}

func (m *providerDialog) newID() string {
	for n := 1; ; n++ {
		id := fmt.Sprintf("profile-%d", n)
		if m.index(id) < 0 {
			return id
		}
	}
}

func (m *providerDialog) index(id string) int {
	return slices.IndexFunc(m.draft.Profiles, func(p provider.SelectionProfile) bool { return p.ID == id })
}

func (ws *Workstation) openProviderDialog() {
	m := &providerDialog{list: layout.List{Axis: layout.Vertical}}
	ws.providerSettings = m
	ws.loadProviderDialog(m)
}

func (ws *Workstation) loadProviderDialog(m *providerDialog) {
	// Wait for canceled work to drain without retrying a permanent read failure.
	if m.loadStarted || ws.dialogTask != nil {
		return
	}
	m.loadStarted = true
	ctrl := ws.ctrl
	startDialogTask(ws, func(context.Context) (provider.SelectionSettings, error) { return ctrl.ProviderSettings() }, func(cfg provider.SelectionSettings, err error) {
		if ws.providerSettings != m {
			return
		}
		if err != nil {
			m.message, m.failed = ws.t("provider.read"), true
			return
		}
		m.loaded = true
		m.base, m.draft = cfg, cfg
		m.draft.Profiles = slices.Clone(cfg.Profiles)
		p, ok := cfg.Active()
		if !ok && len(cfg.Profiles) > 0 {
			p = cfg.Profiles[0]
		}
		live := ctrl.AIConfig()
		if len(cfg.Profiles) == 0 {
			p = provider.SelectionProfile{ID: m.newID(), Name: string(live.Provider), Provider: live.Provider, Model: live.Model, Effort: live.Effort}
		}
		m.selectDraft(p)
		if len(cfg.Profiles) == 0 {
			m.endpoint.SetText(live.Endpoint)
		}
	})
}

func (ws *Workstation) previewProviders(m *providerDialog) {
	ctrl := ws.ctrl
	startDialogTask(ws, func(context.Context) ([]provider.SelectionCatalogEntry, error) { return ctrl.PreviewProviderCatalog() }, func(entries []provider.SelectionCatalogEntry, err error) {
		if ws.providerSettings != m {
			return
		}
		m.choices, m.choice = nil, 0
		if err != nil {
			m.message, m.failed = ws.t("provider.importError"), true
			return
		}
		for _, entry := range entries {
			models := entry.Models
			if len(models) == 0 {
				models = []string{""}
			}
			for _, model := range models {
				m.choices = append(m.choices, provider.SelectionProfile{Name: entry.Name, Model: model, Provider: entry.Provider, Endpoint: entry.Endpoint})
			}
		}
		m.message, m.failed = "", false
	})
}

func (ws *Workstation) saveProvider(m *providerDialog) {
	p := m.profile()
	base, next := m.base, m.draft
	next.Profiles = slices.Clone(next.Profiles)
	next.ActiveID = p.ID
	if i := m.index(p.ID); i >= 0 {
		next.Profiles[i] = p
	} else {
		next.Profiles = append(next.Profiles, p)
	}
	if err := next.Validate(); err != nil {
		m.message, m.failed = ws.t("provider.invalid"), true
		return
	}
	ctrl := ws.ctrl
	m.committing = true
	startDialogTask(ws, func(ctx context.Context) (struct{}, error) {
		return struct{}{}, ctrl.SaveProviderSettings(ctx, base, next)
	}, func(_ struct{}, err error) {
		if ws.providerSettings != m {
			return
		}
		m.committing = false
		if err != nil {
			m.message, m.failed = ws.t("provider.write"), true
			if errors.Is(err, provider.ErrSelectionChanged) {
				m.message = ws.t("provider.changed")
			}
			return
		}
		ws.providerSettings = nil
		ws.statusMsg = ws.t("provider.saved")
	})
}

func (ws *Workstation) providerKey(m *providerDialog, save bool) {
	p := m.profile()
	// Bind the action to an already saved profile. Never transfer an editor's
	// secret to a newly typed endpoint or a catalog preview.
	active, ok := m.base.Active()
	if !ok || active != p || p.Provider == provider.ProviderChatGPT {
		return
	}
	ctrl := ws.ctrl
	var secret string
	if save {
		secret = m.key.Text()
		m.key = &widget.Editor{Mask: '•', SingleLine: true}
		m.committing = true
	}
	startDialogTask(ws, func(ctx context.Context) (bool, error) {
		if err := ctx.Err(); err != nil {
			return false, err
		}
		if save {
			return true, ctrl.StoreProviderKey(p, secret)
		}
		return ctrl.ProviderHasKey(p)
	}, func(has bool, err error) {
		if ws.providerSettings != m {
			return
		}
		m.committing = false
		m.failed = err != nil
		switch {
		case err != nil:
			m.message = ws.t("provider.keyError")
		case has:
			m.message = ws.t("provider.present")
		default:
			m.message = ws.t("provider.absent")
		}
	})
}

func (ws *Workstation) routeProvider(gtx layout.Context, m *providerDialog) {
	// Resolve same-frame IME changes before binding a save or a key action to a profile.
	for _, ed := range []*widget.Editor{&m.name, &m.model, &m.endpoint, m.key} {
		for {
			if _, ok := ed.Update(gtx); !ok {
				break
			}
		}
	}
	p := m.profile()
	if active, ok := m.base.Active(); m.key.Len() != 0 && (!ok || active != p) {
		m.key = &widget.Editor{Mask: '•', SingleLine: true}
	}
	profiles := m.draft.Profiles
	i := m.index(p.ID)
	remember := func() {
		if i >= 0 {
			profiles[i] = p
		}
	}
	switch {
	case m.next.Clicked(gtx) && len(profiles) > 0:
		remember()
		m.selectDraft(profiles[(i+1)%len(profiles)])
	case m.add.Clicked(gtx) && len(profiles) < provider.SelectionProfileLimit:
		remember()
		p.ID, p.Name = m.newID(), ""
		m.selectDraft(p)
	case m.remove.Clicked(gtx) && i >= 0 && len(profiles) > 1:
		m.draft.Profiles = slices.Delete(profiles, i, i+1)
		m.selectDraft(m.draft.Profiles[i%len(m.draft.Profiles)])
		m.message, m.failed = ws.t("provider.removed"), true
	case m.change.Clicked(gtx):
		m.variants[p.Provider] = p
		catalog := provider.ProviderCatalog
		if len(catalog) > 0 {
			j := slices.IndexFunc(catalog, func(d provider.ProviderDescriptor) bool { return d.ID == p.Provider })
			next := catalog[(j+1)%len(catalog)]
			v, ok := m.variants[next.ID]
			if !ok {
				v = provider.SelectionProfile{ID: p.ID, Provider: next.ID, Model: next.DefaultModel}
			}
			if next.ID == provider.ProviderOpenAI && !ok {
				v.Endpoint = m.endpoint.Text()
				if v.Endpoint == "" {
					v.Endpoint = ws.ctrl.AIConfig().Endpoint
				}
			}
			m.setVariant(v)
		}
	case m.effort.Clicked(gtx):
		levels := []string{"", "low", "medium", "high"}
		if provider.SupportsReasoningEffort(p.Provider, p.Model) {
			m.current.Effort = levels[(slices.Index(levels, p.Effort)+1)%len(levels)]
		} else {
			m.current.Effort = ""
		}
	case m.preview.Clicked(gtx):
		ws.previewProviders(m)
	case m.advance.Clicked(gtx) && len(m.choices) > 0:
		m.choice = (m.choice + 1) % len(m.choices)
	case m.use.Clicked(gtx) && len(m.choices) > 0 && len(profiles) < provider.SelectionProfileLimit:
		remember()
		v := m.choices[m.choice]
		v.ID = m.newID()
		m.selectDraft(v)
		m.choices = nil
	case m.checkKey.Clicked(gtx):
		ws.providerKey(m, false)
	case m.saveKey.Clicked(gtx):
		ws.providerKey(m, true)
	case m.apply.Clicked(gtx) && m.key.Len() == 0:
		ws.saveProvider(m)
	}
}

func (ws *Workstation) providerStatus(p provider.SelectionProfile) (string, bool) {
	status := p.Status()
	if status == provider.SelectionUnknownModel && p.Provider == provider.ProviderOpenAI && len(p.Model) <= provider.SelectionModelLimit {
		text := ws.t("provider.custom")
		if p.Effort != "" && !provider.SupportsReasoningEffort(p.Provider, p.Model) {
			text += " " + ws.t("provider.unsupported_effort")
		}
		return text, true
	}
	if status == provider.SelectionUnknownModel && p.Provider == provider.ProviderOpenAI {
		return ws.t("provider.invalid"), true
	}
	return ws.t("provider." + string(status)), status != provider.SelectionReady
}

func (ws *Workstation) layoutProviderDialog(gtx layout.Context) {
	m := ws.providerSettings
	if m.close.Clicked(gtx) && !m.committing {
		ws.dismissModal()
		return
	}
	ws.loadProviderDialog(m)
	if m.loaded && ws.dialogTask == nil {
		ws.routeProvider(gtx, m)
	}
	busy := ws.dialogTask != nil
	ws.modal(gtx, ws.t("provider.title"), 720, 650, func(gtx layout.Context) layout.Dimensions {
		if !m.loaded {
			return ws.dialogNote(gtx, m.message, m.failed)
		}
		if busy {
			gtx = gtx.Disabled()
		}
		p := m.profile()
		var rows []layout.Widget
		note := func(text string, warn bool) {
			rows = append(rows, func(gtx layout.Context) layout.Dimensions { return ws.dialogNote(gtx, text, warn) })
		}
		buttons := func(items ...layout.FlexChild) {
			rows = append(rows, func(gtx layout.Context) layout.Dimensions {
				return layout.Flex{Alignment: layout.Middle}.Layout(gtx, items...)
			})
		}
		field := func(ed *widget.Editor, k string) {
			rows = append(rows, func(gtx layout.Context) layout.Dimensions {
				return layout.Flex{Alignment: layout.Middle}.Layout(gtx, layout.Flexed(.26, func(gtx layout.Context) layout.Dimensions { return ws.dialogNote(gtx, ws.t(k), false) }), layout.Flexed(.74, func(gtx layout.Context) layout.Dimensions { return ws.dialogField(gtx, ed, ws.t(k)) }))
			})
		}
		count := len(m.draft.Profiles)
		note(ws.t("provider.local"), false)
		buttons(ws.gapBtnState(&m.next, fmt.Sprintf(ws.t("provider.next"), count), false, count == 0), ws.gapBtnState(&m.add, ws.t("provider.new"), false, count >= provider.SelectionProfileLimit), ws.gapBtnState(&m.remove, ws.t("provider.remove"), false, count < 2 || m.index(p.ID) < 0))
		field(&m.name, "provider.name")
		buttons(ws.gapBtn(&m.change, ws.t("provider.switch")+string(p.Provider), false), ws.gapBtnState(&m.effort, ws.t("provider.effort")+ws.t("provider.effort."+p.Effort), false, p.Provider == provider.ProviderChatGPT || p.Effort == "" && !provider.SupportsReasoningEffort(p.Provider, p.Model)))
		field(&m.model, "provider.model")
		if p.Provider == provider.ProviderOpenAI {
			field(&m.endpoint, "provider.endpoint")
		}
		note(ws.providerStatus(p))
		buttons(ws.gapBtn(&m.preview, ws.t("provider.preview"), false))
		if len(m.choices) > 0 {
			v := m.choices[m.choice]
			note(fmt.Sprintf("%d/%d · %s · %s · %s · %s", m.choice+1, len(m.choices), v.Name, v.Provider, v.Model, v.Endpoint), false)
			buttons(ws.gapBtn(&m.advance, ws.t("provider.more"), false), ws.gapBtnState(&m.use, ws.t("provider.use"), false, count >= provider.SelectionProfileLimit))
		}
		if active, ok := m.base.Active(); ok && active == p && p.Provider != provider.ProviderChatGPT {
			k := "chat.vault_session"
			if ws.ctrl.CredentialStorageMode() == string(provider.VaultModeOSKeyring) {
				k = "chat.vault_keyring"
			}
			note(ws.t(k), false)
			field(m.key, "provider.key")
			buttons(ws.gapBtn(&m.checkKey, ws.t("provider.check"), false), ws.gapBtnState(&m.saveKey, ws.t("provider.store"), false, m.key.Len() == 0))
		} else if p.Provider != provider.ProviderChatGPT {
			note(ws.t("provider.keyHint"), false)
		}
		return m.list.Layout(gtx, len(rows), func(gtx layout.Context, i int) layout.Dimensions {
			return layout.Inset{Bottom: Space4}.Layout(gtx, rows[i])
		})
	}, func(gtx layout.Context) layout.Dimensions {
		return layout.Flex{Alignment: layout.Middle}.Layout(gtx, layout.Flexed(1, func(gtx layout.Context) layout.Dimensions {
			if busy {
				return ws.dialogNote(gtx, ws.t("chapter.busy"), false)
			}
			if !m.loaded {
				return layout.Dimensions{}
			}
			return ws.dialogNote(gtx, m.message, m.failed)
		}), ws.gapBtnState(&m.close, ws.t("dialog.cancel"), false, m.committing), ws.gapBtnState(&m.apply, ws.t("provider.apply"), true, busy || !m.loaded || m.key.Len() > 0))
	})
}
