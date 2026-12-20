//! Guardko Corner Companion (Tauri v2).
//! Single expandable window: 96x96 fox docked bottom-right, expands to
//! 380x560 drawer. Rust owns: window placement, global shortcuts
//! (Ctrl+Space, Ctrl+Alt+Esc), tray, settings file. JS owns Brain sync/UI.
//! The Brain token lives only in the app-data settings file (per-user
//! Windows profile ACLs); it is never logged or sent anywhere except
//! as the Bearer header to the configured Brain URL by the frontend.
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;
use tauri::{
    menu::{Menu, MenuItem},
    tray::TrayIconBuilder,
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, WebviewWindow,
};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Settings {
    #[serde(default = "default_brain_url")]
    brain_url: String,
    #[serde(default)]
    brain_token: String,
    #[serde(default)]
    silent: bool,
    #[serde(default)]
    low_power: bool,
    #[serde(default = "default_voice_lang")]
    voice_lang: String,
    /// Set by get_settings when the stored Brain URL fails validation,
    /// so the frontend opens Settings instead of connecting anywhere.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    settings_error: Option<String>,
}
fn default_voice_lang() -> String {
    "auto".into()
}
fn default_brain_url() -> String {
    "http://127.0.0.1:8787".into()
}
impl Default for Settings {
    fn default() -> Self {
        Self {
            brain_url: default_brain_url(),
            brain_token: String::new(),
            silent: false,
            low_power: false,
            voice_lang: default_voice_lang(),
            settings_error: None,
        }
    }
}

fn settings_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("settings.json"))
}

fn is_loopback_host(host: &str) -> bool {
    // Mirrors frontend: http loopback limited to CSP-reachable hosts
    // (connect-src cannot express 127.0.0.0/8).
    let h = host.to_ascii_lowercase();
    h == "127.0.0.1" || h == "localhost" || h.ends_with(".localhost") || h == "::1" || h == "[::1]"
}

/// Validate + normalize a Brain base URL, mirroring the frontend
/// validateBrainUrl: https everywhere, http only for loopback, no
/// credentials/query/fragment, path normalized, dot segments rejected.
fn validate_brain_url(raw: &str) -> Result<String, String> {
    let text = raw.trim();
    if text.is_empty() || text.len() > 512 {
        return Err("Brain URL is not a valid URL".into());
    }
    let (scheme, rest) = text
        .split_once("://")
        .ok_or("Brain URL is not a valid URL")?;
    let scheme = scheme.to_ascii_lowercase();
    if scheme != "https" && scheme != "http" {
        return Err("Brain URL must be https (http only for loopback)".into());
    }
    if rest.contains('?') || rest.contains('#') {
        return Err("Brain URL must not contain a query or fragment".into());
    }
    let (authority, path) = match rest.find('/') {
        Some(i) => (&rest[..i], &rest[i..]),
        None => (rest, ""),
    };
    if authority.contains('@') {
        return Err("Brain URL must not contain credentials".into());
    }
    // Split host/port, tolerating [::1]:port.
    let (host, port) = if let Some(end) = authority.strip_prefix('[').and_then(|a| a.find(']')) {
        let host = &authority[..end + 2];
        let tail = &authority[end + 2..];
        if tail.is_empty() {
            (host, None)
        } else if let Some(p) = tail.strip_prefix(':') {
            (host, Some(p))
        } else {
            return Err("Brain URL is not a valid URL".into());
        }
    } else {
        match authority.rsplit_once(':') {
            Some((h, p)) => (h, Some(p)),
            None => (authority, None),
        }
    };
    if host.is_empty() || host.contains(char::is_whitespace) {
        return Err("Brain URL is not a valid URL".into());
    }
    if let Some(p) = port {
        match p.parse::<u32>() {
            Ok(n) if (1..=65535).contains(&n) => {}
            _ => return Err("Brain URL port is invalid".into()),
        }
    }
    if scheme == "http" && !is_loopback_host(host) {
        return Err("Brain URL must be https (http only for loopback)".into());
    }
    let lower_path = path.to_ascii_lowercase();
    if path.contains('\\')
        || path.chars().any(|c| c.is_control())
        || lower_path.contains("%2e")
        || lower_path.contains("%2f")
        || lower_path.contains("%5c")
    {
        return Err("Brain URL path is invalid".into());
    }
    let segments: Vec<&str> = path
        .split('/')
        .filter(|s| !s.is_empty() && *s != ".")
        .collect();
    if segments.iter().any(|s| *s == "..") {
        return Err("Brain URL path is invalid".into());
    }
    let normalized_path = if segments.is_empty() {
        String::new()
    } else {
        format!("/{}", segments.join("/"))
    };
    Ok(format!("{scheme}://{authority}{normalized_path}"))
}

#[tauri::command]
fn get_settings(app: AppHandle) -> Settings {
    let Ok(path) = settings_path(&app) else {
        return Settings::default();
    };
    let mut settings: Settings = fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default();
    // Validate on load too: a tampered/stale file must not send the
    // token to a bad URL. Keep the stored value visible for fixing,
    // annotate the error; the frontend refuses to connect.
    match validate_brain_url(&settings.brain_url) {
        Ok(normalized) => settings.brain_url = normalized,
        Err(e) => settings.settings_error = Some(e),
    }
    if !["auto", "bn-BD", "en-US"].contains(&settings.voice_lang.as_str()) {
        settings.voice_lang = default_voice_lang();
    }
    settings
}

#[tauri::command]
fn save_settings(app: AppHandle, mut settings: Settings) -> Result<(), String> {
    if settings.brain_token.len() > 512 || settings.brain_url.len() > 512 {
        return Err("settings value too long".into());
    }
    settings.brain_url = validate_brain_url(&settings.brain_url)?;
    if !["auto", "bn-BD", "en-US"].contains(&settings.voice_lang.as_str()) {
        return Err("voice language must be auto, bn-BD, or en-US".into());
    }
    settings.settings_error = None;
    let path = settings_path(&app)?;
    let tmp = path.with_extension("json.tmp");
    let raw = serde_json::to_string_pretty(&settings).map_err(|e| e.to_string())?;
    fs::write(&tmp, raw).map_err(|e| e.to_string())?;
    fs::rename(&tmp, &path).map_err(|e| e.to_string())
}

/// Dock bottom-right of the primary monitor (above the taskbar work area
/// approximation: 48px bottom margin), sized for fox or drawer.
fn dock(window: &WebviewWindow, drawer: bool, corner: bool) {
    // Logical (CSS-pixel) size/position throughout: on scaled displays
    // (125%/150%) physical sizing made the fox/drawer shrink and drift.
    // Drawer height is capped to the monitor so the panel (and its Save
    // button) can never extend past the screen on short displays.
    // Resizing keeps the current bottom-right corner anchored, so a
    // window the user dragged stays where they put it instead of
    // snapping back to the corner on every open/close.
    let monitor = window.primary_monitor().ok().flatten();
    let (mut w, mut h): (f64, f64) = if drawer { (380.0, 560.0) } else { (96.0, 96.0) };
    if let Some(m) = &monitor {
        let scale = m.scale_factor();
        let size = m.size().to_logical::<f64>(scale);
        w = w.min((size.width - 24.0).max(96.0));
        h = h.min((size.height - 80.0).max(96.0));
    }
    // Current bottom-right anchor (logical), if readable.
    let anchor = if corner { None } else { window
        .outer_position()
        .ok()
        .zip(window.outer_size().ok())
        .zip(window.scale_factor().ok())
        .map(|((pos, size), scale)| {
            let pos = pos.to_logical::<f64>(scale);
            let size = size.to_logical::<f64>(scale);
            (pos.x + size.width, pos.y + size.height)
        }) };
    let _ = window.set_size(LogicalSize::new(w, h));
    if let Some(m) = &monitor {
        let scale = m.scale_factor();
        let size = m.size().to_logical::<f64>(scale);
        let pos = m.position().to_logical::<f64>(scale);
        let (right, bottom) = anchor.unwrap_or((
            pos.x + size.width - 12.0,
            pos.y + size.height - 56.0,
        ));
        let x = (right - w).clamp(pos.x, (pos.x + size.width - w).max(pos.x));
        let y = (bottom - h).clamp(pos.y, (pos.y + size.height - h).max(pos.y));
        let _ = window.set_position(LogicalPosition::new(x, y));
    }
}

#[tauri::command]
fn set_window_mode(app: AppHandle, drawer: bool) -> Result<(), String> {
    let window = app
        .get_webview_window("main")
        .ok_or("main window missing")?;
    dock(&window, drawer, false);
    let _ = window.set_focus();
    Ok(())
}

struct ShortcutErrors(Mutex<Vec<String>>);

#[tauri::command]
fn shortcut_errors(state: tauri::State<'_, ShortcutErrors>) -> Vec<String> {
    state.0.lock().unwrap_or_else(|e| e.into_inner()).clone()
}

fn talk_shortcut() -> Shortcut {
    Shortcut::new(Some(Modifiers::CONTROL), Code::Space)
}

/// Global emergency stop: Ctrl+Alt+Escape. Never bare Escape.
fn emergency_stop_shortcut() -> Shortcut {
    Shortcut::new(Some(Modifiers::CONTROL | Modifiers::ALT), Code::Escape)
}

pub fn run() {
    tauri::Builder::default()
        .manage(ShortcutErrors(Mutex::new(Vec::new())))
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, shortcut, event| {
                    if event.state() != ShortcutState::Pressed {
                        return;
                    }
                    if shortcut == &talk_shortcut() {
                        let _ = app.emit("guardko://toggle-listening", ());
                    } else if shortcut == &emergency_stop_shortcut() {
                        let _ = app.emit("guardko://emergency-stop", ());
                    }
                })
                .build(),
        )
        .invoke_handler(tauri::generate_handler![
            get_settings,
            save_settings,
            set_window_mode,
            shortcut_errors
        ])
        .setup(|app| {
            let handle = app.handle().clone();
            if let Some(window) = handle.get_webview_window("main") {
                dock(&window, false, true);
            }
            // Global shortcuts. Bare Escape is deliberately NOT registered:
            // it would swallow Esc in every Windows app. Emergency stop is
            // Ctrl+Alt+Esc globally (Ctrl+Shift+Esc is Task Manager), plus
            // double-Esc handled inside the Guardko webview only.
            let gs = handle.global_shortcut();
            let mut errors = Vec::new();
            if let Err(e) = gs.register(talk_shortcut()) {
                errors.push(format!("Ctrl+Space: {e}"));
            }
            if let Err(e) = gs.register(emergency_stop_shortcut()) {
                errors.push(format!("Ctrl+Alt+Esc: {e}"));
            }
            if !errors.is_empty() {
                *handle
                    .state::<ShortcutErrors>()
                    .0
                    .lock()
                    .unwrap_or_else(|e| e.into_inner()) = errors;
            }

            let show = MenuItem::with_id(app, "show", "Open Guardko", true, None::<&str>)?;
            let silent =
                MenuItem::with_id(app, "silent", "Toggle Silent Mode", true, None::<&str>)?;
            let stop = MenuItem::with_id(app, "stop", "Emergency Stop", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show, &silent, &stop, &quit])?;
            TrayIconBuilder::new()
                .icon(app.default_window_icon().cloned().ok_or("icon missing")?)
                .tooltip("Guardko")
                .menu(&menu)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "show" => {
                        let _ = app.emit("guardko://show", ());
                    }
                    "silent" => {
                        let _ = app.emit("guardko://toggle-silent", ());
                    }
                    "stop" => {
                        let _ = app.emit("guardko://emergency-stop", ());
                    }
                    "quit" => app.exit(0),
                    _ => {}
                })
                .build(app)?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running Guardko desktop");
}

#[cfg(test)]
mod tests {
    use super::{emergency_stop_shortcut, talk_shortcut, validate_brain_url};
    use tauri_plugin_global_shortcut::{Code, Modifiers, Shortcut};

    #[test]
    fn brain_url_validation_mirrors_frontend() {
        assert_eq!(
            validate_brain_url("https://brain.example.com//api/").unwrap(),
            "https://brain.example.com/api"
        );
        assert!(validate_brain_url("http://127.0.0.1:8787").is_ok());
        // 127.0.0.0/8 aliases are not CSP-reachable; rejected to align.
        assert!(validate_brain_url("http://127.0.0.2:8787").is_err());
        assert!(validate_brain_url("http://brain.localhost:8787").is_ok());
        assert!(validate_brain_url("http://[::1]:8787").is_ok());
        assert!(validate_brain_url("http://brain.example.com").is_err());
        assert!(validate_brain_url("http://0.0.0.0:8787").is_err());
        assert!(validate_brain_url("https://brain.example.com/?x=1").is_err());
        assert!(validate_brain_url("https://brain.example.com/#frag").is_err());
        assert!(validate_brain_url("https://user:pass@brain.example.com").is_err());
        assert!(validate_brain_url("https://brain.example.com/a/../b").is_err());
        assert!(validate_brain_url("https://brain.example.com:99999").is_err());
        assert!(validate_brain_url("not a url").is_err());
    }

    #[test]
    fn global_shortcuts_never_use_bare_escape() {
        assert_eq!(
            emergency_stop_shortcut(),
            Shortcut::new(Some(Modifiers::CONTROL | Modifiers::ALT), Code::Escape)
        );
        assert_eq!(
            talk_shortcut(),
            Shortcut::new(Some(Modifiers::CONTROL), Code::Space)
        );
    }
}
