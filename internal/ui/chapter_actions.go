package ui

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"strings"

	"gioui.org/layout"

	"github.com/wiothemilo-lang/Nixio/internal/appcore"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

func (ws *Workstation) routeChapterClicks(gtx layout.Context) {
	if ws.btnHome.Clicked(gtx) {
		ws.actionCloseToHome()
	}
	if ws.btnSample.Clicked(gtx) {
		ws.actionOpenSample()
	}
	if ws.btnHomeImport.Clicked(gtx) {
		ws.actionImportFromPath(ws.pathEditor.Text())
	}
	if ws.btnHomeOpen.Clicked(gtx) {
		ws.actionOpenFile(ws.pathEditor.Text())
	}
	if ws.btnSave.Clicked(gtx) {
		ws.actionSave("")
	}
	if ws.btnExportOpen.Clicked(gtx) {
		ws.showExportDlg = true
	}
}

func (ws *Workstation) actionOpenSample() {
	if _, err := ws.ctrl.OpenSample(BuildOfflineSampleProject(), false); errors.Is(err, appcore.ErrNeedsConfirmation) {
		ws.statusMsg = ws.t("dialog.close_title")
	} else if err != nil {
		ws.statusMsg = err.Error()
	} else {
		ws.flowStep = 2
		ws.statusMsg = "Loaded offline 2-page sample (practice copy)"
	}
}

func (ws *Workstation) actionOpenFile(path string) {
	path = strings.TrimSpace(path)
	if path == "" {
		ws.statusMsg = "Nhập đường dẫn tệp .khungthoai để mở."
		return
	}
	if _, err := ws.ctrl.OpenFile(path, false); errors.Is(err, appcore.ErrNeedsConfirmation) {
		ws.statusMsg = ws.t("dialog.close_title")
	} else if err != nil {
		ws.statusMsg = "Mở tệp thất bại: " + err.Error()
	} else {
		ws.flowStep = 2
		ws.statusMsg = "Opened: " + filepath.Base(path)
	}
}

func (ws *Workstation) actionImportFromPath(path string) {
	path = strings.TrimSpace(path)
	if path == "" {
		ws.statusMsg = "Nhập đường dẫn thư mục ảnh hoặc tệp ZIP để tạo chương mới."
		return
	}
	plan, err := appcore.PlanSmartImport([]string{path})
	if err != nil {
		ws.statusMsg = err.Error()
		return
	}
	proj, err := appcore.BuildProjectFromImport(plan, "rtl", false)
	if err != nil {
		ws.statusMsg = "Không tìm thấy ảnh hợp lệ: " + err.Error()
		return
	}
	if _, err := ws.ctrl.OpenNewProject(proj, false); errors.Is(err, appcore.ErrNeedsConfirmation) {
		ws.statusMsg = ws.t("dialog.close_title")
	} else if err != nil {
		ws.statusMsg = err.Error()
	} else {
		ws.flowStep = 1
		ws.statusMsg = fmt.Sprintf("Imported %d pages (%d warnings)", len(proj.Pages), len(plan.Warnings))
	}
}

func (ws *Workstation) actionCloseToHome() {
	if _, err := ws.ctrl.CloseDocument(false); errors.Is(err, appcore.ErrNeedsConfirmation) {
		ws.statusMsg = ws.t("dialog.close_title")
	} else if err != nil {
		ws.statusMsg = err.Error()
	} else {
		ws.statusMsg = ""
	}
}

func (ws *Workstation) actionSave(dest string) bool {
	res, err := ws.ctrl.SaveProject(dest)
	if errors.Is(err, appcore.ErrSaveDestinationRequired) {
		// Safe practice/new copy default inside isolated userData exports/projects dir instead of overwriting any existing project A!
		snap := ws.ctrl.Snapshot()
		safeName := "chapter-" + snap.State.ProjectID[:8] + ".khungthoai"
		if ws.ctrl.DocKind() == appcore.DocSamplePractice {
			safeName = "sample-practice-" + snap.State.ProjectID[:8] + ".khungthoai"
		}
		dest = filepath.Join(ws.ctrl.UserDataDir, "saves", safeName)
		res, err = ws.ctrl.SaveProject(dest)
	}
	if err != nil {
		ws.statusMsg = "Save failed: " + err.Error()
		return false
	}
	ws.statusMsg = fmt.Sprintf("Saved v%d: %s", res.Version, filepath.Base(ws.ctrl.ActivePath()))
	return true
}

func (ws *Workstation) actionExportPNG(dest string) {
	snap := ws.ctrl.Snapshot()
	w, h, err := ws.ctrl.ExportPagePNG(snap.Project.CurrentPage, dest, true)
	if err != nil {
		ws.statusMsg = "Export PNG failed: " + err.Error()
		return
	}
	ws.statusMsg = fmt.Sprintf("Exported composited PNG (%dx%d)", w, h)
}

func (ws *Workstation) actionExportZIP(dest string) {
	n, err := ws.ctrl.ExportChapterZIP(context.Background(), dest, domain.DefaultExportProfileID, true, nil)
	if err != nil {
		ws.statusMsg = "Export ZIP failed: " + err.Error()
		return
	}
	ws.statusMsg = fmt.Sprintf("Exported verified composited ZIP (%d pages)", n)
}
