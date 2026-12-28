//! Background bridge to the Go core. The UI thread never blocks on IPC.

use nixio_core_client::{Client, CoreLaunch};
use nixio_protocol::{
    CommandDto, DocumentSummary, ExportResult, PageView, PreviewResult, Request, SaveResult,
    SelectionResult,
};
use std::path::PathBuf;
use std::sync::mpsc::{Receiver, Sender};
use std::thread;
use std::sync::{Arc, Mutex};
use std::time::Duration;

const CALL_TIMEOUT: Duration = Duration::from_secs(30);
const EXPORT_TIMEOUT: Duration = Duration::from_secs(120);

#[derive(Debug, Clone)]
pub enum UiCommand {
    OpenSample,
    NewProject,
    OpenFile { path: String },
    SelectPage { index: i32 },
    UpdateText { page: i32, box_id: String, text: String },
    Undo,
    Redo,
    Save { dest: String },
    ExportPng { page: i32, dest: String },
    ExportZip { dest: String },
    Refresh,
}

#[derive(Debug)]
pub enum UiUpdate {
    Status(String),
    Error(String),

}

// State and preview travel atomically; only the newest snapshot is retained.
#[derive(Debug)]
pub struct ViewUpdate {
    pub summary: DocumentSummary,
    pub pages: Vec<PageView>,
    pub png: Option<Vec<u8>>,
}
type LatestView = Arc<Mutex<Option<ViewUpdate>>>;

pub struct WorkerHandle {
    pub commands: Sender<UiCommand>,
    pub updates: Receiver<UiUpdate>,
    pub latest: LatestView,
}

pub fn spawn(core_bin: Option<PathBuf>, profile: PathBuf) -> WorkerHandle {
    let (cmd_tx, cmd_rx) = std::sync::mpsc::channel::<UiCommand>();
    let (upd_tx, upd_rx) = std::sync::mpsc::channel::<UiUpdate>();
    let latest = Arc::new(Mutex::new(None));
    let worker_latest = Arc::clone(&latest);
    thread::Builder::new()
        .name("nixio-core-worker".into())
        .spawn(move || run(core_bin, profile, cmd_rx, upd_tx, worker_latest))
        .expect("spawn core worker");
    WorkerHandle {
        commands: cmd_tx,
        updates: upd_rx,
        latest,
    }
}

fn run(
    core_bin: Option<PathBuf>,
    profile: PathBuf,
    cmd_rx: Receiver<UiCommand>,
    upd_tx: Sender<UiUpdate>,
    latest: LatestView,
) {
    let Some(binary) = core_bin else {
        let _ = upd_tx.send(UiUpdate::Error(
            "Core binary not configured. Start with --core <absolute path to nixio-core>.".into(),
        ));
        return;
    };
    let font_paths = std::env::var_os("NIXIO_FONT_PATHS").map(|v| v.to_string_lossy().to_string());
    let launch = match CoreLaunch::new(binary).map(|l| {
        let l = l
            .arg("--user-data")
            .arg(profile.to_string_lossy().to_string())
            .arg("--disable-ai")
            .arg("--profile")
            .arg("isolated");
        match font_paths {
            Some(value) => l.env("NIXIO_FONT_PATHS", value),
            None => l,
        }
    }) {
        Ok(l) => l,
        Err(e) => {
            let _ = upd_tx.send(UiUpdate::Error(e.to_string()));
            return;
        }
    };
    let mut client = match launch.launch() {
        Ok(c) => c,
        Err(e) => {
            let _ = upd_tx.send(UiUpdate::Error(e.to_string()));
            return;
        }
    };
    match client.handshake(CALL_TIMEOUT) {
        Ok(hs) => {
            let _ = upd_tx.send(UiUpdate::Status(format!(
                "Core {} (protocol {}.{}), worker {}",
                hs.core_version,
                hs.protocol_major,
                hs.protocol_minor,
                if hs.worker.ready { "ready" } else { "not probed" }
            )));
        }
        Err(e) => {
            let _ = upd_tx.send(UiUpdate::Error(e.to_string()));
            return;
        }
    }
    let mut summary: Option<DocumentSummary> = None;
    while let Ok(cmd) = cmd_rx.recv() {
        let result = handle_command(&mut client, &mut summary, cmd, &upd_tx, &latest);
        if let Err(message) = result {
            let _ = upd_tx.send(UiUpdate::Error(message));
            // Refresh after a rejected command so the UI drops stale selection/cursors.
            if let Ok(s) = refresh(&mut client, &latest) {
                summary = Some(s);
            }
        }
    }
    client.shutdown();
}

fn refresh(client: &mut Client, latest: &LatestView) -> Result<DocumentSummary, String> {
    let summary: DocumentSummary = client
        .call_ok(Request::new("", "document_summary"), CALL_TIMEOUT)
        .map_err(|e| e.to_string())?;
    let pages: Vec<PageView> = client
        .call_ok(Request::new("", "page_list"), CALL_TIMEOUT)
        .map_err(|e| e.to_string())?;
    let idx = summary.current_page;
    let rendered: Result<Option<Vec<u8>>, String> = if idx >= 0 && (idx as usize) < pages.len() {
        (|| {
            let prev: PreviewResult = client
                .call_ok(
                    Request::new("", "render_preview")
                        .with_cursor(&summary.project_id, summary.generation, summary.revision)
                        .with_args(serde_json::json!({"pageIndex": idx})),
                    EXPORT_TIMEOUT,
                )
                .map_err(|e| e.to_string())?;
            let frame = client.take_binary(&prev.token).ok_or("missing preview attachment")?;
            if frame.data.len() != prev.bytes || frame.header.sha256 != prev.sha256 || frame.header.mime_type != "image/png" {
                return Err("preview metadata mismatch".into());
            }
            Ok(Some(frame.data))
        })()
    } else {
        Ok(None)
    };
    let (png, error) = match rendered {
        Ok(png) => (png, None),
        Err(error) => (None, Some(error)),
    };
    // Drop superseded PNG bytes immediately, even with a stalled UI consumer.
    publish_view(latest, ViewUpdate {
        summary: summary.clone(),
        pages,
        png,
    });
    match error {
        Some(error) => Err(error),
        None => Ok(summary),
    }
}

fn apply_selection(
    client: &mut Client,
    summary: &mut Option<DocumentSummary>,
    latest: &LatestView,
    res: SelectionResult,
) -> Result<(), String> {
    *summary = Some(res.summary);
    refresh(client, latest).map(|_| ())
}

fn handle_command(
    client: &mut Client,
    summary: &mut Option<DocumentSummary>,
    cmd: UiCommand,
    upd_tx: &Sender<UiUpdate>,
    latest: &LatestView,
) -> Result<(), String> {
    match cmd {
        UiCommand::OpenSample => {
            let res: SelectionResult = client
                .call_ok(
                    Request::new("", "open_sample").with_args(serde_json::json!({"force": false})),
                    CALL_TIMEOUT,
                )
                .map_err(|e| e.to_string())?;
            *summary = Some(res.summary.clone());
            refresh(client, latest)?;
            let _ = upd_tx.send(UiUpdate::Status("Opened offline sample.".into()));
            Ok(())
        }
        UiCommand::NewProject => {
            let res: SelectionResult = client
                .call_ok(Request::new("", "new_project"), CALL_TIMEOUT)
                .map_err(|e| e.to_string())?;
            *summary = Some(res.summary.clone());
            refresh(client, latest)?;
            let _ = upd_tx.send(UiUpdate::Status("New chapter created.".into()));
            Ok(())
        }
        UiCommand::OpenFile { path } => {
            let res: SelectionResult = client
                .call_ok(
                    Request::new("", "open_file").with_args(serde_json::json!({"path": path, "force": false})),
                    CALL_TIMEOUT,
                )
                .map_err(|e| e.to_string())?;
            *summary = Some(res.summary.clone());
            refresh(client, latest)?;
            let _ = upd_tx.send(UiUpdate::Status("Opened project file.".into()));
            Ok(())
        }
        UiCommand::SelectPage { index } => {
            let cursor = summary.clone().ok_or("no active document")?;
            let res: SelectionResult = client
                .call_ok(
                    Request::new("", "select_page")
                        .with_cursor(&cursor.project_id, cursor.generation, cursor.revision)
                        .with_args(serde_json::json!({"index": index})),
                    CALL_TIMEOUT,
                )
                .map_err(|e| e.to_string())?;
            apply_selection(client, summary, latest, res)
        }
        UiCommand::UpdateText { page, box_id, text } => {
            let cursor = summary.clone().ok_or("no active document")?;
            let command = CommandDto::update_text(page, box_id, text);
            let res: SelectionResult = client
                .call_ok(
                    Request::new("", "apply_command")
                        .with_cursor(&cursor.project_id, cursor.generation, cursor.revision)
                        .with_args(serde_json::json!({ "command": command })),
                    CALL_TIMEOUT,
                )
                .map_err(|e| e.to_string())?;
            if res.no_op {
                let _ = upd_tx.send(UiUpdate::Status("No change to apply.".into()));
                return Ok(());
            }
            apply_selection(client, summary, latest, res)
        }
        UiCommand::Undo | UiCommand::Redo => {
            let cursor = summary.clone().ok_or("no active document")?;
            let method = if matches!(cmd, UiCommand::Undo) { "undo" } else { "redo" };
            let res: SelectionResult = client
                .call_ok(
                    Request::new("", method)
                        .with_cursor(&cursor.project_id, cursor.generation, cursor.revision),
                    CALL_TIMEOUT,
                )
                .map_err(|e| e.to_string())?;
            if !res.changed {
                let _ = upd_tx.send(UiUpdate::Status("Nothing to undo or redo.".into()));
                return Ok(());
            }
            apply_selection(client, summary, latest, res)
        }
        UiCommand::Save { dest } => {
            let cursor = summary.clone().ok_or("no active document")?;
            if dest.trim().is_empty() {
                return Err("Enter a save destination (.khungthoai).".into());
            }
            let res: SaveResult = client
                .call_ok(
                    Request::new("", "save_project")
                        .with_cursor(&cursor.project_id, cursor.generation, cursor.revision)
                        .with_args(serde_json::json!({"dest": dest})),
                    CALL_TIMEOUT,
                )
                .map_err(|e| e.to_string())?;
            *summary = Some(res.summary.clone());
            let _ = upd_tx.send(UiUpdate::Status(format!("Saved {} bytes.", res.bytes)));
            refresh(client, latest).map(|_| ())
        }
        UiCommand::ExportPng { page, dest } => {
            let cursor = summary.clone().ok_or("no active document")?;
            if dest.trim().is_empty() {
                return Err("Enter a PNG export path.".into());
            }
            let res: ExportResult = client
                .call_ok(
                    Request::new("", "export_page_png")
                        .with_cursor(&cursor.project_id, cursor.generation, cursor.revision)
                        .with_args(serde_json::json!({"pageIndex": page, "dest": dest, "strict": false})),
                    EXPORT_TIMEOUT,
                )
                .map_err(|e| e.to_string())?;
            let _ = upd_tx.send(UiUpdate::Status(format!("Exported PNG ({} bytes).", res.bytes)));
            Ok(())
        }
        UiCommand::ExportZip { dest } => {
            let cursor = summary.clone().ok_or("no active document")?;
            if dest.trim().is_empty() {
                return Err("Enter a ZIP export path.".into());
            }
            let job_id = format!("ui-job-{}", client.next_request_id());
            let res: ExportResult = client
                .call_ok(
                    Request::new("", "export_chapter_zip")
                        .with_cursor(&cursor.project_id, cursor.generation, cursor.revision)
                        .with_args(serde_json::json!({"dest": dest, "strict": false, "jobId": job_id})),
                    EXPORT_TIMEOUT,
                )
                .map_err(|e| e.to_string())?;
            let _ = upd_tx.send(UiUpdate::Status(format!("Exported {} pages ({} bytes).", res.pages, res.bytes)));
            Ok(())
        }
        UiCommand::Refresh => {
            refresh(client, latest).map(|s| {
                *summary = Some(s);
            })
        }
    }
}

fn publish_view(latest: &LatestView, view: ViewUpdate) {
    *latest.lock().expect("latest view poisoned") = Some(view);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stalled_consumer_retains_one_atomic_preview_and_latest_cursor() {
        let latest: LatestView = Arc::new(Mutex::new(None));
        for i in 0..50 {
            publish_view(&latest, ViewUpdate {
                summary: DocumentSummary { project_id: "chapter".into(), generation: 1, revision: i.into(), current_page: i, ..Default::default() },
                pages: vec![],
                png: Some(vec![i as u8; 1024]),
            });
        }
        let final_view = latest.lock().unwrap().take().unwrap();
        assert_eq!(final_view.summary.current_page, 49);
        assert_eq!(final_view.summary.revision, 49);
        assert_eq!(final_view.png.unwrap(), vec![49; 1024]);
        publish_view(&latest, ViewUpdate {
            summary: DocumentSummary { generation: 2, current_page: -1, ..Default::default() },
            pages: vec![],
            png: None,
        });
        let closed = latest.lock().unwrap().take().unwrap();
        assert_eq!(closed.summary.generation, 2);
        assert!(closed.png.is_none());
    }
}
