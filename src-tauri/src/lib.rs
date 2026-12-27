/// Application entry point.
///
/// Stage 1 needs no custom Rust commands: geometry and UI stay in the frontend,
/// while native dialogs and file IO are provided by tauri-plugin-dialog and
/// tauri-plugin-fs.
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .run(tauri::generate_context!())
        .expect("error while running GIS Editor");
}
