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
	if ws.btnRecovery.Clicked(gtx) {
		ws.ExecuteCommandByID("file.recovery")
		return
	}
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
	ws.openImportDialog(strings.TrimSpace(path))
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

func (ws *Workstation) defaultSavePath() string {
	if ws.ctrl.DocKind() == appcore.DocFile {
		return ""
	}
	prefix := "chapter-"
	if ws.ctrl.DocKind() == appcore.DocSamplePractice {
		prefix = "sample-practice-"
	}
	return filepath.Join(ws.ctrl.UserDataDir, "saves", prefix+ws.ctrl.DocumentState().ProjectID+".khungthoai")
}

func (ws *Workstation) actionSave(dest string) bool {
	if dest == "" {
		dest = ws.defaultSavePath()
	}
	res, err := ws.ctrl.SaveProject(dest)
	if err != nil {
		ws.statusMsg = ws.t("chapter.save_failed")
		return false
	}
	ws.statusMsg = fmt.Sprintf(ws.t("chapter.saved"), res.Version, filepath.Base(ws.ctrl.ActivePath()))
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
