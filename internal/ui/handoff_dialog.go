package ui

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"path/filepath"
	"strings"

	"gioui.org/layout"
	"gioui.org/widget"
	"gioui.org/widget/material"

	"github.com/wiothemilo-lang/Nixio/internal/appcore"
	"github.com/wiothemilo-lang/Nixio/internal/document"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

type handoffDialog struct {
	base                               document.SaveState
	archive, dest, export              widget.Editor
	incoming, outgoing, choose, saveAs widget.Clickable
	verify, save, open, create, close  widget.Clickable
	script, qa, fonts, bundles         widget.Bool
	files, options                     widget.List
	rows, kinds                        []widget.Clickable
	profiles                           []appcore.HandoffSelection
	view                               appcore.HandoffInventory
	selected, profile                  int
	packing, empty, success            bool
	verified, message                  string
}

func (ws *Workstation) openHandoffDialog() {
	m := &handoffDialog{base: ws.ctrl.DocumentState(), profiles: appcore.HandoffProfiles(), selected: -1}
	m.empty = ws.ctrl.DocKind() == appcore.DocNone || ws.ctrl.Resources().Document.Pages == 0
	m.files.Axis, m.options.Axis = layout.Vertical, layout.Vertical
	m.kinds = make([]widget.Clickable, len(m.profiles))
	for i, p := range m.profiles {
		if p.Kind == "translator" {
			m.selectProfile(i)
		}
	}
	if path := strings.TrimSpace(ws.pathEditor.Text()); strings.EqualFold(filepath.Ext(path), ".zip") {
		m.archive.SetText(path)
	}
	ws.handoff, ws.showPalette = m, false
}

func (m *handoffDialog) selectProfile(i int) {
	m.profile = i
	opt := m.profiles[i]
	m.script.Value, m.qa.Value, m.fonts.Value, m.bundles.Value = opt.Script, opt.QA, opt.Fonts, opt.Bundles
}

func (m *handoffDialog) current() bool {
	return m.selected >= 0 && m.selected < len(m.view.Files) && m.verified == strings.TrimSpace(m.archive.Text())
}

func (ws *Workstation) verifyHandoff(m *handoffDialog) {
	path := strings.TrimSpace(m.archive.Text())
	m.selected, m.message, m.success = -1, "", false
	m.view, m.rows = appcore.HandoffInventory{}, nil
	m.dest.SetText("")
	m.files.Position = layout.Position{}
	if path == "" {
		m.message = ws.t("handoff.path")
		return
	}
	startDialogTask(ws, func(ctx context.Context) (appcore.HandoffInventory, error) {
		return appcore.VerifyHandoff(ctx, path)
	}, func(view appcore.HandoffInventory, err error) {
		if ws.handoff != m {
			return
		}
		if err != nil {
			m.message = ws.chapterError(err)
			return
		}
		m.verified, m.view, m.rows = path, view, make([]widget.Clickable, len(view.Files))
		for i, f := range view.Files {
			if filepath.Ext(f.Name) == domain.ProjectExtension {
				m.selected = i
				m.files.ScrollTo(i)
				break
			}
		}
	})
}

func (ws *Workstation) writeHandoff(m *handoffDialog) {
	packing, base := m.packing, m.base
	view := m.view
	var selection appcore.HandoffSelection
	var name, dest string
	if packing {
		selection = appcore.HandoffSelection{Kind: m.profiles[m.profile].Kind, Script: m.script.Value, QA: m.qa.Value, Fonts: m.fonts.Value, Bundles: m.bundles.Value}
		dest = strings.TrimSpace(m.export.Text())
	} else if m.current() {
		name, dest = view.Files[m.selected].Name, strings.TrimSpace(m.dest.Text())
	} else {
		return
	}
	m.message, m.success = "", false
	startDialogTask(ws, func(ctx context.Context) (struct{}, error) {
		if packing {
			return struct{}{}, ws.ctrl.ExportHandoff(ctx, base, dest, selection)
		}
		return struct{}{}, view.SaveEntry(ctx, name, dest)
	}, func(_ struct{}, err error) {
		if ws.handoff != m {
			return
		}
		switch {
		case errors.Is(err, fs.ErrExist):
			m.message = ws.t("handoff.exists")
		case errors.Is(err, appcore.ErrNoBundledFonts):
			m.message = ws.t("handoff.no_fonts")
		case errors.Is(err, appcore.ErrHandoffChanged), errors.Is(err, appcore.ErrInvalidHandoff), errors.Is(err, domain.ErrStaleRevision), errors.Is(err, context.Canceled):
			m.message = ws.chapterError(err)
		case err != nil:
			m.message = ws.t("chapter.save_failed")
		case packing:
			m.packing = false
			m.archive.SetText(dest)
			ws.verifyHandoff(m)
		default:
			m.success, m.message = true, fmt.Sprintf(ws.t("handoff.saved"), filepath.Base(dest))
		}
	})
}

func (ws *Workstation) routeHandoff(gtx layout.Context, m *handoffDialog) {
	// Capture pending form input before an action snapshots values and disables it.
	for _, ed := range []*widget.Editor{&m.archive, &m.dest, &m.export} {
		for {
			if _, ok := ed.Update(gtx); !ok {
				break
			}
		}
	}
	for _, option := range []*widget.Bool{&m.script, &m.qa, &m.fonts, &m.bundles} {
		option.Update(gtx)
	}
	if m.incoming.Clicked(gtx) || m.outgoing.Clicked(gtx) {
		m.packing, m.message, m.success = !m.packing, "", false
		return
	}
	if m.packing {
		for i := range m.kinds {
			if m.kinds[i].Clicked(gtx) {
				m.selectProfile(i)
				m.message = ""
			}
		}
		if m.create.Clicked(gtx) && !m.empty {
			ws.writeHandoff(m)
		}
		return
	}
	switch {
	case m.verify.Clicked(gtx):
		ws.verifyHandoff(m)
	case m.open.Clicked(gtx) && m.current():
		m.success = false
		load, err := ws.ctrl.RequestHandoffCopy(m.base, m.view)
		if errors.Is(err, appcore.ErrNeedsConfirmation) {
			ws.transitionError = ""
		} else if err != nil {
			m.message = ws.chapterError(err)
		} else {
			ws.loadChapter(load)
		}
	case m.save.Clicked(gtx) && m.current():
		ws.writeHandoff(m)
	}
}

func (ws *Workstation) handoffPath(gtx layout.Context, m *handoffDialog, ed *widget.Editor, ext string, save bool) layout.Dimensions {
	btn, hint := &m.choose, ws.t("handoff.path")
	if save {
		btn, hint = &m.saveAs, fmt.Sprintf(ws.t("handoff.dest"), ext)
	}
	row := []layout.FlexChild{layout.Flexed(1, func(gtx layout.Context) layout.Dimensions {
		return layout.Inset{Right: Space8}.Layout(gtx, func(gtx layout.Context) layout.Dimensions { return ws.dialogField(gtx, ed, hint) })
	})}
	if ws.nativeOwner != 0 {
		if btn.Clicked(gtx) && ws.dialogTask == nil {
			ws.browse(fileDialogOptions{title: ws.t("handoff.title"), pattern: "*" + ext, extension: strings.TrimPrefix(ext, "."), save: save}, func(paths []string) {
				if ws.handoff == m {
					ed.SetText(paths[0])
					if !save {
						ws.verifyHandoff(m)
					}
				}
			}, func(msg string) { m.message, m.success = msg, false })
		}
		row = append(row, ws.gapBtn(btn, ws.t("chapter.browse"), false))
	}
	if !save {
		row = append(row, ws.gapBtn(&m.verify, ws.t("handoff.verify"), true))
	}
	return layout.Flex{Alignment: layout.Middle}.Layout(gtx, row...)
}

func (ws *Workstation) layoutHandoffDialog(gtx layout.Context) {
	m := ws.handoff
	if m.close.Clicked(gtx) {
		ws.dismissModal()
		return
	}
	if ws.dialogTask == nil {
		ws.routeHandoff(gtx, m)
	}
	busy := ws.dialogTask != nil
	ws.modal(gtx, ws.t("handoff.title"), 800, 560, func(gtx layout.Context) layout.Dimensions {
		if busy {
			gtx = gtx.Disabled()
		}
		return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
			layout.Rigid(func(gtx layout.Context) layout.Dimensions {
				return layout.Inset{Bottom: Space8}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
					return layout.Flex{}.Layout(gtx, ws.gapBtnState(&m.incoming, ws.t("handoff.incoming"), !m.packing, !m.packing), ws.gapBtnState(&m.outgoing, ws.t("handoff.outgoing"), m.packing, m.packing))
				})
			}),
			layout.Flexed(1, func(gtx layout.Context) layout.Dimensions {
				if m.packing {
					return ws.handoffPack(gtx, m)
				}
				return ws.handoffReceive(gtx, m)
			}),
			layout.Rigid(func(gtx layout.Context) layout.Dimensions {
				if busy {
					return ws.dialogNote(gtx, ws.t("chapter.busy"), false)
				}
				if m.message == "" {
					return layout.Dimensions{}
				}
				return ws.dialogNote(gtx, m.message, !m.success)
			}),
		)
	}, func(gtx layout.Context) layout.Dimensions {
		row := []layout.FlexChild{ws.gapBtn(&m.close, ws.t("dialog.cancel"), false), layout.Flexed(1, layout.Spacer{}.Layout)}
		if m.packing && !m.empty {
			row = append(row, ws.gapBtnState(&m.create, ws.t("handoff.pack"), true, busy || !strings.EqualFold(filepath.Ext(strings.TrimSpace(m.export.Text())), ".zip")))
		} else if !m.packing && m.current() {
			ext := filepath.Ext(m.view.Files[m.selected].Name)
			row = append(row, ws.gapBtnState(&m.save, ws.t("handoff.save"), false, busy || !strings.EqualFold(filepath.Ext(strings.TrimSpace(m.dest.Text())), ext)), ws.gapBtnState(&m.open, ws.t("handoff.copy"), true, busy || m.view.Pages == 0))
		}
		return layout.Flex{Alignment: layout.Middle}.Layout(gtx, row...)
	})
}

func (ws *Workstation) handoffReceive(gtx layout.Context, m *handoffDialog) layout.Dimensions {
	return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
		layout.Rigid(func(gtx layout.Context) layout.Dimensions { return ws.handoffPath(gtx, m, &m.archive, ".zip", false) }),
		layout.Rigid(func(gtx layout.Context) layout.Dimensions {
			if !m.current() {
				return ws.dialogNote(gtx, ws.t("handoff.help"), false)
			}
			return ws.dialogNote(gtx, fmt.Sprintf(ws.t("handoff.verified"), ws.t("handoff."+m.view.Kind), m.view.Pages, len(m.view.Files)), false)
		}),
		layout.Flexed(1, func(gtx layout.Context) layout.Dimensions {
			if !m.current() {
				return layout.Dimensions{}
			}
			return material.List(ws.theme, &m.files).Layout(gtx, len(m.rows), func(gtx layout.Context, i int) layout.Dimensions {
				if m.rows[i].Clicked(gtx) && ws.dialogTask == nil {
					m.selected, m.message = i, ""
					m.dest.SetText("")
				}
				f := m.view.Files[i]
				return layout.Inset{Bottom: Space4}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
					gtx.Constraints.Min.X = gtx.Constraints.Max.X
					return ws.smallBtn(gtx, &m.rows[i], fmt.Sprintf("%s · %d B", f.Name, f.Size), i == m.selected)
				})
			})
		}),
		layout.Rigid(func(gtx layout.Context) layout.Dimensions {
			if !m.current() {
				return layout.Dimensions{}
			}
			f := m.view.Files[m.selected]
			return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
				layout.Rigid(material.Caption(ws.theme, f.Name+" · SHA-256\n"+f.SHA256).Layout),
				layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					return ws.handoffPath(gtx, m, &m.dest, filepath.Ext(f.Name), true)
				}),
			)
		}),
	)
}

func (ws *Workstation) handoffPack(gtx layout.Context, m *handoffDialog) layout.Dimensions {
	if m.empty {
		return ws.dialogNote(gtx, ws.t("handoff.empty"), false)
	}
	return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
		layout.Rigid(func(gtx layout.Context) layout.Dimensions {
			var row []layout.FlexChild
			for i, p := range m.profiles {
				row = append(row, ws.gapBtn(&m.kinds[i], ws.t("handoff."+p.Kind), i == m.profile))
			}
			return layout.Flex{}.Layout(gtx, row...)
		}),
		layout.Flexed(1, func(gtx layout.Context) layout.Dimensions {
			checks := []struct {
				value *widget.Bool
				key   string
			}{{&m.script, "script"}, {&m.qa, "qa"}, {&m.fonts, "fonts"}, {&m.bundles, "bundles"}}
			return material.List(ws.theme, &m.options).Layout(gtx, len(checks)+1, func(gtx layout.Context, i int) layout.Dimensions {
				if i == 0 {
					return ws.dialogNote(gtx, ws.t("handoff.options"), false)
				}
				check := checks[i-1]
				return material.CheckBox(ws.theme, check.value, ws.t("handoff."+check.key)).Layout(gtx)
			})
		}),
		layout.Rigid(func(gtx layout.Context) layout.Dimensions { return ws.handoffPath(gtx, m, &m.export, ".zip", true) }),
	)
}
