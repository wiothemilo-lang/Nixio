//! Nixio experimental native Rust shell (egui + eframe, no web runtime).
//! Presentation only: every document, render, save and export action goes to the Go core.

mod app;
mod worker;

use std::path::PathBuf;

fn parse_args() -> (Option<PathBuf>, Option<PathBuf>) {
    let mut core_bin: Option<PathBuf> = std::env::var_os("NIXIO_CORE_BIN").map(PathBuf::from);
    let mut profile: Option<PathBuf> = std::env::var_os("NIXIO_PROFILE_DIR").map(PathBuf::from);
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--core" => core_bin = args.next().map(PathBuf::from),
            "--profile" => profile = args.next().map(PathBuf::from),
            "--version" => {
                println!("nixio-desktop dev (egui/eframe, protocol desktop-v1, experimental)");
                std::process::exit(0);
            }
            _ => {}
        }
    }
    (core_bin, profile)
}

fn main() -> eframe::Result<()> {
    let (core_bin, profile_override) = parse_args();
    let profile = nixio_platform::profile_dir(profile_override.as_deref(), None);
    let renderer = match std::env::var("NIXIO_RENDERER").as_deref() {
        Ok("wgpu") => eframe::Renderer::Wgpu,
        _ => eframe::Renderer::Glow,
    };
    let options = eframe::NativeOptions {
        renderer,
        viewport: egui::ViewportBuilder::default()
            .with_inner_size([nixio_platform::WindowConfig::default().width, nixio_platform::WindowConfig::default().height])
            .with_min_inner_size([
                nixio_platform::WindowConfig::default().min_width,
                nixio_platform::WindowConfig::default().min_height,
            ])
            .with_title("Nixio — experimental native shell"),
        ..Default::default()
    };
    eframe::run_native(
        "Nixio",
        options,
        Box::new(move |cc| Ok(Box::new(app::NixioApp::new(cc, core_bin, profile)))),
    )
}
