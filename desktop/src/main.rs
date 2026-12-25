#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
#![deny(unsafe_code)]

mod projects;
mod runtime_stats;
mod sky_bridge;
mod window_frame;

use std::sync::Mutex;

use fleet_updater::{FeedLayout, Track, UpdaterConfig};
use tauri::{AppHandle, Manager, RunEvent};
use tauri_plugin_updater::Update;

const UPDATE_BASE: &str = "SEAM_UPDATE_BASE";
type Offer = Mutex<Option<Update>>;

#[tauri::command]
async fn check_update(app: AppHandle) -> Result<Option<(String, String)>, String> {
    let current = fleet_updater::version(&app);
    if !fleet_updater::enabled(&current, UPDATE_BASE) || !fleet_updater::is_active(app.config()) {
        return Err("Updates are off for this development build.".into());
    }
    if fleet_updater::pubkey(app.config()).is_none_or(|key| key.trim().is_empty()) {
        return Err("Configure the app’s public update key.".into());
    }
    let feed = app
        .config()
        .plugins
        .0
        .get("fleet-updater")
        .ok_or("Configure the app’s update feed.")?;
    let feed_base = feed["feedBase"].as_str().unwrap_or_default();
    if !feed_base.starts_with("https://") && fleet_updater::override_base(UPDATE_BASE).is_none() {
        return Err("Configure the app’s HTTPS update feed.".into());
    }
    let layout = match feed["layout"].as_str() {
        Some("directory") => FeedLayout::Directory,
        Some("github") => FeedLayout::GithubReleases {
            beta_channel: "beta-channel".into(),
        },
        _ => return Err("Choose the directory or github update layout.".into()),
    };
    let config = UpdaterConfig {
        base_env: UPDATE_BASE,
        feed_base: feed_base.to_owned(),
        layout,
        notes_drop_prefixes: &["Install:", "App commit:"],
    };
    let track = Track::resolve(None, &current);
    let found = fleet_updater::check(&app, &config, track, &current).await?;
    let offer = found
        .update
        .as_ref()
        .map(|update| (update.version.clone(), found.notes));
    *app.state::<Offer>().lock().map_err(|e| e.to_string())? = found.update;
    if found.version.is_none() {
        return Err("No update feed is available yet.".into());
    }
    if found.support.is_refused() && offer.is_none() {
        return Err("This build requires an update, but no newer version is available.".into());
    }
    Ok(offer)
}

#[tauri::command]
async fn install_update(app: AppHandle, version: String) -> Result<(), String> {
    let update = app
        .state::<Offer>()
        .lock()
        .map_err(|e| e.to_string())?
        .take_if(|update| update.version == version)
        .ok_or("Check for updates again before installing.")?;
    update
        .download_and_install(|_, _| {}, || {})
        .await
        .map_err(|e| e.to_string())?;
    window_frame::save_now(&app);
    app.restart();
}

#[allow(unsafe_code, reason = "edition 2024 marks environment writes unsafe")]
fn cap_async_workers() {
    if std::env::var_os("TOKIO_WORKER_THREADS").is_none() {
        // SAFETY: main calls this before Tauri or any other code starts a thread, and Windows serializes environment writes.
        unsafe { std::env::set_var("TOKIO_WORKER_THREADS", "2") };
    }
}

#[cfg(windows)]
#[allow(
    unsafe_code,
    reason = "WebView2 sets its memory target only through COM"
)]
fn lower_webview_memory(app: &tauri::App) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW, ICoreWebView2_19,
    };
    use windows_core::Interface;
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.with_webview(|webview| {
            // SAFETY: Tauri runs this on the UI thread that owns the live WebView2 controller, and each call only reads or sets one of its properties.
            let _ = unsafe {
                webview
                    .controller()
                    .CoreWebView2()
                    .and_then(|core| core.cast::<ICoreWebView2_19>())
                    .and_then(|core| {
                        core.SetMemoryUsageTargetLevel(COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW)
                    })
            };
        });
    }
}

fn main() -> tauri::Result<()> {
    cap_async_workers();
    let context = tauri::generate_context!();
    let mut builder = tauri::Builder::default();
    if fleet_updater::is_active(context.config()) {
        builder = builder.plugin(tauri_plugin_updater::Builder::new().build());
    }
    builder
        .manage(Offer::default())
        .manage(runtime_stats::RuntimeMeter::for_current_process())
        .manage(sky_bridge::SkyStreams::default())
        .setup(|app| {
            #[cfg(windows)]
            lower_webview_memory(app);
            window_frame::setup(app);
            Ok(())
        })
        .on_window_event(window_frame::on_window_event)
        .invoke_handler(tauri::generate_handler![
            check_update,
            install_update,
            runtime_stats::runtime_stats,
            projects::seam_projects_list,
            projects::seam_project_get,
            projects::seam_project_save,
            projects::seam_project_delete,
            sky_bridge::seam_sky_config,
            sky_bridge::seam_sky_set_config,
            sky_bridge::seam_sky_launch,
            sky_bridge::seam_sky_probe,
            sky_bridge::seam_sky_attach,
            sky_bridge::seam_sky_detach
        ])
        .build(context)?
        .run(|app, event| {
            if matches!(event, RunEvent::Exit) {
                sky_bridge::stop_all(app);
            }
        });
    Ok(())
}
