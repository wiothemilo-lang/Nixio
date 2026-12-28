//! Canvas-first native shell: home actions, pages, inspector edit, preview, save/export.
//! All state shown here comes from Go DTOs; the shell only keeps view state.

use crate::worker::{spawn, UiCommand, UiUpdate, WorkerHandle};
use nixio_protocol::{DocumentSummary, PageView};
use std::path::PathBuf;
use std::sync::mpsc::TryRecvError;

/// Vietnamese-capable UI font paths, tried in order after NIXIO_UI_FONT.
const UI_FONT_CANDIDATES: &[&str] = &[
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    "/usr/share/fonts/TTF/DejaVuSans.ttf",
    "/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf",
    "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
    "/Library/Fonts/Arial Unicode.ttf",
    "/System/Library/Fonts/Supplemental/Arial Unicode.ttf",
    "/System/Library/Fonts/Supplemental/Arial.ttf",
    r"C:\Windows\Fonts\segoeui.ttf",
    r"C:\Windows\Fonts\arial.ttf",
];

/// Adds a fallback font with Vietnamese glyphs. Without one egui draws missing-glyph boxes.
fn install_ui_font(ctx: &egui::Context) {
    let override_path = std::env::var_os("NIXIO_UI_FONT").map(PathBuf::from);
    let candidates = override_path
        .into_iter()
        .chain(UI_FONT_CANDIDATES.iter().map(PathBuf::from));
    for path in candidates {
        let Ok(bytes) = std::fs::read(&path) else {
            continue;
        };
        let mut fonts = egui::FontDefinitions::default();
        fonts.font_data.insert(
            "nixio-ui-fallback".to_owned(),
            std::sync::Arc::new(egui::FontData::from_owned(bytes)),
        );
        for family in [egui::FontFamily::Proportional, egui::FontFamily::Monospace] {
            fonts
                .families
                .entry(family)
                .or_default()
                .push("nixio-ui-fallback".to_owned());
        }
        ctx.set_fonts(fonts);
        return;
    }
}

pub struct NixioApp {
    worker: WorkerHandle,
    summary: Option<DocumentSummary>,
    pages: Vec<PageView>,
    current_page: usize,
    selected_box: Option<String>,
    text_edit: String,
    open_path: String,
    save_path: String,
    png_path: String,
    zip_path: String,
    preview: Option<egui::TextureHandle>,
    preview_pixels: [usize; 2],
    status: String,
    error: Option<String>,
    connected: bool,
}

impl NixioApp {
    pub fn new(cc: &eframe::CreationContext<'_>, core_bin: Option<PathBuf>, profile: PathBuf) -> Self {
        cc.egui_ctx.set_visuals(egui::Visuals::dark());
        install_ui_font(&cc.egui_ctx);
        let worker = spawn(core_bin, profile);
        Self {
            worker,
            summary: None,
            pages: Vec::new(),
            current_page: 0,
            selected_box: None,
            text_edit: String::new(),
            open_path: String::new(),
            save_path: String::new(),
            png_path: String::new(),
            zip_path: String::new(),
            preview: None,
            preview_pixels: [0, 0],
            status: "Starting core…".into(),
            error: None,
            connected: false,
        }
    }

    fn send(&mut self, cmd: UiCommand) {
        if self.worker.commands.send(cmd).is_err() {
            self.error = Some("Core worker stopped.".into());
        }
    }

    /// Clears the previous status/error so a new open or new-chapter action starts clean.
    fn send_document_action(&mut self, cmd: UiCommand) {
        self.status.clear();
        self.error = None;
        self.send(cmd);
    }

    fn poll_updates(&mut self, ctx: &egui::Context) {
        loop {
            match self.worker.updates.try_recv() {
                Ok(UiUpdate::Status(message)) => {
                    self.status = message;
                    self.connected = true;
                }
                Ok(UiUpdate::Error(message)) => self.error = Some(message),
                Err(TryRecvError::Empty) => break,
                Err(TryRecvError::Disconnected) => {
                    self.error = Some("Core worker disconnected.".into());
                    break;
                }
            }
        }
        let view = self.worker.latest.lock().expect("latest view poisoned").take();
        if let Some(view) = view {
            let summary = view.summary;
            let previous = self.summary.as_ref();
            let changed_document = previous.map_or(true, |old| old.project_id != summary.project_id || old.generation != summary.generation);
            let previous_text = self.selected_box.as_ref().and_then(|sel| {
                self.pages
                    .get(self.current_page)?
                    .boxes
                    .iter()
                    .find(|b| &b.id == sel)
                    .map(|b| b.text.clone())
            });
            self.current_page = summary.current_page.max(0) as usize;
            if self.current_page >= view.pages.len() {
                self.current_page = 0;
            }
            if changed_document {
                self.selected_box = None;
                self.text_edit.clear();
            } else if let Some(sel) = &self.selected_box {
                let new_text = view
                    .pages
                    .get(self.current_page)
                    .and_then(|p| p.boxes.iter().find(|b| &b.id == sel))
                    .map(|b| b.text.clone());
                match new_text {
                    Some(text) => {
                        // Resync after undo/redo/apply, but keep an unsaved draft on plain refresh.
                        let model_changed = previous_text.as_deref() != Some(text.as_str());
                        let draft_clean = previous_text.as_deref() == Some(self.text_edit.as_str());
                        if model_changed || draft_clean {
                            self.text_edit = text;
                        }
                    }
                    None => {
                        self.selected_box = None;
                        self.text_edit.clear();
                    }
                }
            }
            self.summary = Some(summary);
            self.pages = view.pages;
            self.preview = None;
            self.preview_pixels = [0, 0];
            if let Some(png) = view.png {
                self.set_preview(ctx, &png);
            }
        }
    }

    fn set_preview(&mut self, ctx: &egui::Context, png: &[u8]) {
        let reader = || image::ImageReader::with_format(std::io::Cursor::new(png), image::ImageFormat::Png);
        let Ok((width, height)) = reader().into_dimensions() else {
            self.error = Some("Invalid preview dimensions.".into());
            return;
        };
        if width == 0 || height == 0 || u64::from(width) * u64::from(height) > 25_000_000 {
            self.error = Some("Preview exceeds pixel budget.".into());
            return;
        }
        let decoded = reader().decode();
        let Ok(img) = decoded else {
            self.error = Some("Preview PNG could not be decoded.".into());
            return;
        };
        let rgba = img.to_rgba8();
        let size = [rgba.width() as usize, rgba.height() as usize];
        let color = egui::ColorImage::from_rgba_unmultiplied(size, rgba.as_raw());
        self.preview = Some(ctx.load_texture("page-preview", color, egui::TextureOptions::LINEAR));
        self.preview_pixels = size;
    }

    fn top_bar(&mut self, ui: &mut egui::Ui) {
        egui::Panel::top("topbar").show(ui, |ui| {
            ui.horizontal_wrapped(|ui| {
                ui.heading("Nixio");
                if let Some(sum) = &self.summary {
                    ui.separator();
                    ui.label(if sum.title.is_empty() { "Untitled" } else { &sum.title });
                    let save_state = if sum.kind == "none" {
                        "No document"
                    } else if sum.dirty {
                        "Unsaved changes"
                    } else {
                        "Saved"
                    };
                    ui.label(save_state);
                    let can_undo = sum.can_undo;
                    let can_redo = sum.can_redo;
                    if ui.add_enabled(can_undo, egui::Button::new("Undo")).clicked() {
                        self.send(UiCommand::Undo);
                    }
                    if ui.add_enabled(can_redo, egui::Button::new("Redo")).clicked() {
                        self.send(UiCommand::Redo);
                    }
                }
                if ui.button("Sample").clicked() {
                    self.send_document_action(UiCommand::OpenSample);
                }
                if ui.button("New chapter").clicked() {
                    self.send_document_action(UiCommand::NewProject);
                }
                if ui.button("Refresh").clicked() {
                    self.send(UiCommand::Refresh);
                }
            });
        });
    }

    fn left_panel(&mut self, ui: &mut egui::Ui) {
        egui::Panel::left("pages").resizable(true).default_size(180.0).show(ui, |ui| {
            ui.heading("Pages");
            if self.pages.is_empty() {
                ui.label("No pages yet.");
            }
            let mut select_page: Option<i32> = None;
            for page in &self.pages {
                let label = format!("{}. {}", page.index + 1, page.name);
                if ui.selectable_label(page.index == self.current_page, label).clicked() {
                    select_page = Some(page.index as i32);
                }
            }
            if let Some(index) = select_page {
                self.selected_box = None;
                self.text_edit.clear();
                self.send(UiCommand::SelectPage { index });
            }
            ui.separator();
            if let Some(page) = self.pages.get(self.current_page) {
                ui.heading("Layers");
                for layer in &page.layers {
                    ui.label(format!(
                        "{} {}",
                        if layer.visible { "◉" } else { "○" },
                        layer.name
                    ));
                }
            }
        });
    }

    fn right_panel(&mut self, ui: &mut egui::Ui) {
        egui::Panel::right("inspector").resizable(true).default_size(280.0).show(ui, |ui| {
            ui.heading("Inspector");
            if let Some(page) = self.pages.get(self.current_page).cloned() {
                ui.label("Dialogue boxes");
                for bx in &page.boxes {
                    let selected = self.selected_box.as_deref() == Some(bx.id.as_str());
                    let label = if bx.text.is_empty() { "(empty)" } else { bx.text.as_str() };
                    if ui.selectable_label(selected, label).clicked() {
                        self.selected_box = Some(bx.id.clone());
                        self.text_edit = bx.text.clone();
                    }
                }
                ui.separator();
                if let Some(sel) = self.selected_box.clone() {
                    if let Some(bx) = page.boxes.iter().find(|b| b.id == sel) {
                        ui.label(format!("Font: {} · {:.0}px · {}", bx.font, bx.font_size, bx.align));
                        ui.label("Text (vi / en / ja)");
                        ui.add(
                            egui::TextEdit::multiline(&mut self.text_edit)
                                .desired_rows(5)
                                .desired_width(f32::INFINITY),
                        );
                        let can_apply = self.summary.as_ref().map(|s| s.dirty || self.text_edit != bx.text).unwrap_or(false);
                        if ui.add_enabled(can_apply, egui::Button::new("Apply text")).clicked() {
                            self.send(UiCommand::UpdateText {
                                page: self.current_page as i32,
                                box_id: bx.id.clone(),
                                text: self.text_edit.clone(),
                            });
                        }
                        if let Some(src) = &bx.source {
                            ui.separator();
                            ui.label("Source");
                            ui.label(src);
                        }
                        if let Some(speaker) = &bx.speaker {
                            ui.label(format!("Speaker: {speaker}"));
                        }
                    }
                }
            } else {
                ui.label("Open a chapter to edit lettering.");
            }
            ui.separator();
            ui.label("Open project file");
            ui.text_edit_singleline(&mut self.open_path);
            if ui.add_enabled(!self.open_path.trim().is_empty(), egui::Button::new("Open")).clicked() {
                self.send_document_action(UiCommand::OpenFile { path: self.open_path.trim().to_string() });
            }
        });
    }

    fn canvas(&mut self, ui: &mut egui::Ui) {
        egui::CentralPanel::default_margins().show(ui, |ui| {
            if self.pages.is_empty() {
                ui.vertical_centered(|ui| {
                    ui.add_space(80.0);
                    ui.heading("Start a chapter");
                    ui.label("Open a project, create a new chapter, or practice on the offline sample.");
                    ui.add_space(12.0);
                    if ui.button("Sample practice").clicked() {
                        self.send_document_action(UiCommand::OpenSample);
                    }
                    if ui.button("New chapter").clicked() {
                        self.send_document_action(UiCommand::NewProject);
                    }
                    ui.add_space(12.0);
                    ui.label("Core binary path is read from --core or NIXIO_CORE_BIN (absolute only).");
                });
                return;
            }
            let avail = ui.available_size();
            if let Some(tex) = &self.preview {
                let [w, h] = self.preview_pixels;
                if w > 0 && h > 0 {
                    let scale = (avail.x / w as f32).min(avail.y / h as f32).max(0.05);
                    let size = egui::vec2(w as f32 * scale, h as f32 * scale);
                    ui.centered_and_justified(|ui| {
                        ui.image(egui::load::SizedTexture::new(tex.id(), size));
                    });
                }
            } else {
                ui.centered_and_justified(|ui| {
                    ui.label("No preview yet.");
                });
            }
        });
    }

    fn bottom_bar(&mut self, ui: &mut egui::Ui) {
        egui::Panel::bottom("statusbar").show(ui, |ui| {
            ui.horizontal_wrapped(|ui| {
                ui.label(&self.status);
                if let Some(err) = &self.error {
                    ui.separator();
                    ui.colored_label(egui::Color32::from_rgb(240, 120, 110), err);
                }
            });
            ui.horizontal_wrapped(|ui| {
                ui.label("Save:");
                ui.add(egui::TextEdit::singleline(&mut self.save_path).desired_width(240.0).hint_text("/path/chapter.khungthoai"));
                if ui.button("Save").clicked() {
                    self.send(UiCommand::Save { dest: self.save_path.trim().to_string() });
                }
                ui.separator();
                ui.label("PNG:");
                ui.add(egui::TextEdit::singleline(&mut self.png_path).desired_width(180.0).hint_text("/path/page.png"));
                if ui.button("Export PNG").clicked() {
                    self.send(UiCommand::ExportPng {
                        page: self.current_page as i32,
                        dest: self.png_path.trim().to_string(),
                    });
                }
                ui.separator();
                ui.label("ZIP:");
                ui.add(egui::TextEdit::singleline(&mut self.zip_path).desired_width(180.0).hint_text("/path/chapter.zip"));
                if ui.button("Export ZIP").clicked() {
                    self.send(UiCommand::ExportZip { dest: self.zip_path.trim().to_string() });
                }
            });
        });
    }
}

impl eframe::App for NixioApp {
    fn ui(&mut self, root: &mut egui::Ui, _frame: &mut eframe::Frame) {
        let ctx = root.ctx().clone();
        self.poll_updates(&ctx);
        self.top_bar(root);
        self.bottom_bar(root);
        self.left_panel(root);
        self.right_panel(root);
        self.canvas(root);
        ctx.request_repaint_after(std::time::Duration::from_millis(100));
    }
}
